import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  buildAlphanumericSearchVariants,
  buildMillimeterScopePinSuffix,
  candidateMatchesMillimeterFallback,
  extractMillimeterCaseSizeFallback,
  filterOffersForMillimeterFallback,
  matchesAlphanumericSearchQuery,
  normalizeAlphanumericSearchText,
  parseMillimeterScopePin,
  sanitizeBoundedSearchText,
} from '@/lib/alphanumeric-search';
import { selectEffectivePriceBaseOffers } from '@/lib/effective-price';
import {
  getMasterProductOffers,
  getMasterProducts,
  resetRateClientForTests,
} from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  extractMcpPayloadFreshness,
} from '@/server/rate/agent-telemetry';
import { NextRequest } from 'next/server';
import {
  BoundedSlidingWindowRateLimiter,
  productsCatalogRateLimiter,
} from '@/server/rate/api-handler';
import { executeComboCartOptimization } from '@/server/rate/combo-cart';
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
    // Non-stem camelCase model series ("RedmiK80", "ThinkPadX1") split before lowercase folding.
    assert.equal(
      matchesAlphanumericSearchQuery('Xiaomi Redmi K80', [
        'Xiaomi',
        'Xiaomi RedmiK80 5G 256GB',
      ]),
      true
    );
    assert.equal(
      matchesAlphanumericSearchQuery('Lenovo ThinkPad X1 Carbon', [
        'Lenovo',
        'Lenovo ThinkPadX1 Carbon Gen 12',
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
    assert.deepEqual(
      extractMillimeterCaseSizeFallback('Samsung Galaxy Watch 8 44mm LTE'),
      {
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
      }
    );
    assert.deepEqual(
      extractMillimeterCaseSizeFallback('Samsung Galaxy Watch 8 44mm 4 G'),
      {
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
      }
    );
    assert.equal(
      buildMillimeterScopePinSuffix(['44'], 'Samsung Galaxy Watch 8 44mm'),
      '44mm'
    );
    assert.equal(
      buildMillimeterScopePinSuffix(['44'], 'Samsung Galaxy Watch 8 44mm LTE'),
      '44mm-lte'
    );
    assert.deepEqual(
      parseMillimeterScopePin('samsung-galaxy-watch8-32gb@44mm-lte'),
      {
        baseSlug: 'samsung-galaxy-watch8-32gb',
        pin: '44mm-lte',
        mmSize: '44',
        cellular: true,
        excludeCellular: false,
      }
    );
    assert.equal(
      parseMillimeterScopePin('apple-iphone-16-pro-max@256gb'),
      null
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

    // Neutral query rejects explicit LTE watch SKUs, accepts 5G when user did not exclude cellular,
    // and rejects 5G when user explicitly requested GPS/Bluetooth-only.
    const watch44ProductWithMm = {
      ...watch8Master,
      name: 'Samsung Galaxy Watch8 44mm',
      slug: 'samsung-galaxy-watch8-44mm',
    };
    const neutral5gScope = filterOffersForMillimeterFallback({
      fullQuery: 'Samsung Galaxy Watch 8 44mm',
      baseQuery: 'Samsung Galaxy Watch 8',
      requiredMmSizes: ['44'],
      product: watch44ProductWithMm,
      offers: [
        { id: 'lte', title: 'Samsung Galaxy Watch8 44mm LTE' },
        { id: 'gps', title: 'Samsung Galaxy Watch8 44mm GPS' },
        { id: '5g', title: 'Samsung Galaxy Watch8 44mm 5G' },
      ],
    });
    assert.equal(neutral5gScope.matches, true);
    assert.deepEqual(
      neutral5gScope.scopedOffers.map((o) => o.id),
      ['gps', '5g']
    );
    const gpsOnlyScope = filterOffersForMillimeterFallback({
      fullQuery: 'Samsung Galaxy Watch 8 44mm GPS',
      baseQuery: 'Samsung Galaxy Watch 8',
      requiredMmSizes: ['44'],
      product: watch44ProductWithMm,
      offers: [
        { id: 'lte', title: 'Samsung Galaxy Watch8 44mm LTE' },
        { id: 'gps', title: 'Samsung Galaxy Watch8 44mm GPS' },
        { id: '5g', title: 'Samsung Galaxy Watch8 44mm 5G' },
      ],
    });
    assert.equal(gpsOnlyScope.matches, true);
    assert.deepEqual(
      gpsOnlyScope.scopedOffers.map((o) => o.id),
      ['gps']
    );

    // Rejects conflicting case size on the master product itself (42mm query vs 46mm product).
    assert.equal(
      candidateMatchesMillimeterFallback({
        fullQuery: 'Apple Watch Series 11 42mm GPS',
        baseQuery: 'Apple Watch Series 11',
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

    // Cellular query resolves neutral parent cluster ONLY when an offer explicitly confirms cellular,
    // and rejects Bluetooth/GPS-only offers even under a cellular master product.
    assert.equal(
      candidateMatchesMillimeterFallback({
        fullQuery: 'Samsung Galaxy Watch 8 44mm LTE',
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
        product: watch8Master,
        plausibleOffers: [
          { title: 'Đồng hồ thông minh Samsung Galaxy Watch8 44mm LTE' },
        ],
      }),
      true
    );
    assert.equal(
      candidateMatchesMillimeterFallback({
        fullQuery: 'Samsung Galaxy Watch 8 44mm LTE',
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
        product: watch8Master,
        plausibleOffers: [
          { title: 'Đồng hồ thông minh Samsung Galaxy Watch8 44mm Bluetooth' },
        ],
      }),
      false
    );
    const bluetoothFilteredUnderLteMaster = filterOffersForMillimeterFallback({
      fullQuery: 'Samsung Galaxy Watch 8 44mm LTE',
      baseQuery: 'Samsung Galaxy Watch 8',
      requiredMmSizes: ['44'],
      product: {
        ...watch8Master,
        name: 'Samsung Galaxy Watch8 44mm LTE',
        slug: 'samsung-galaxy-watch8-44mm-lte',
      },
      offers: [
        { title: 'Samsung Galaxy Watch8 44mm Bluetooth' },
        { title: 'Samsung Galaxy Watch8 44mm LTE Chính hãng' },
      ],
    });
    assert.equal(bluetoothFilteredUnderLteMaster.matches, true);
    assert.equal(bluetoothFilteredUnderLteMaster.scopedOffers.length, 1);
    assert.equal(
      bluetoothFilteredUnderLteMaster.scopedOffers[0]!.title,
      'Samsung Galaxy Watch8 44mm LTE Chính hãng'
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

    for (const input of adversarialInputs) {
      const sanitized = sanitizeBoundedSearchText(input);
      assert.ok(sanitized.length > 0 && sanitized.length <= 256);
      const normalized = normalizeAlphanumericSearchText(input);
      assert.ok(normalized.length > 0 && normalized.length <= 4096);
      const variants = buildAlphanumericSearchVariants(input, 8);
      assert.ok(variants.length >= 1 && variants.length <= 8);
      extractMillimeterCaseSizeFallback(input);
      assert.equal(
        typeof matchesAlphanumericSearchQuery(input, [input]),
        'boolean'
      );
      assert.equal(parseMillimeterScopePin(input), null);
    }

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
        {
          matches: false,
          scopedOffers: [],
          requiresOfferVerification: false,
          requiresScopePin: false,
        }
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
      created_at: '2026-12-01T00:00:00.000Z',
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
    const buds3SpacedFeRow = {
      ...buds3Row,
      id: '55555555-5555-4555-8555-555555554165',
      slug: 'samsung-galaxy-buds-3-fe',
      name: 'Samsung Galaxy Buds 3 FE',
      model: 'Galaxy Buds 3 FE',
      model_key: modelSlug('samsung-galaxy-buds-3-fe'),
      min_price: 1_990_000,
    };
    const buds32BogusRow = {
      ...buds3Row,
      id: '66666666-6666-4666-8666-666666664165',
      slug: 'samsung-galaxy-buds32',
      name: 'Samsung Galaxy Buds32',
      model: 'Galaxy Buds32',
      model_key: modelSlug('samsung-galaxy-buds32'),
      min_price: 990_000,
    };
    const macbookRow = {
      ...buds3Row,
      id: '77777777-7777-4777-8777-777777774165',
      slug: 'apple-macbook-pro-14',
      name: 'Apple MacBook Pro',
      brand: 'Apple',
      model: 'MacBook Pro',
      model_key: modelSlug('apple-macbook-pro'),
      category_id: 'cat-tablets',
      min_price: 39_990_000,
    };

    const catalogRows = [
      buds3Row,
      buds3BaseRow,
      buds3SpacedFeRow,
      buds32BogusRow,
      tabS10Row,
      watch6Row,
      macbookRow,
    ];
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

      // Paginated SQL RPC merges both spaced ("Buds 3 FE") and concatenated ("Buds3", "Buds3 Pro")
      // rows while rejecting substring false-positives ("Buds32") and keeping global rank order stable across pages.
      const fullBuds = await getMasterProducts({
        search: 'Samsung Galaxy Buds 3',
        limit: 5,
        offset: 0,
      });
      assert.deepEqual(
        fullBuds.map((p) => p.slug),
        [
          'samsung-galaxy-buds3',
          'samsung-galaxy-buds3-pro',
          'samsung-galaxy-buds-3-fe',
        ]
      );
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
      const page3Buds = await getMasterProducts({
        search: 'Samsung Galaxy Buds 3',
        limit: 1,
        offset: 2,
      });
      assert.equal(page1Buds[0]!.slug, fullBuds[0]!.slug);
      assert.equal(page2Buds[0]!.slug, fullBuds[1]!.slug);
      assert.equal(page3Buds[0]!.slug, fullBuds[2]!.slug);

      // Single-variant non-alphanumeric query takes the single-RPC fast path (1 RPC call).
      rpcSearchCalls.length = 0;
      const directMacbook = await getMasterProducts({
        search: 'Apple MacBook Pro',
        limit: 5,
      });
      assert.equal(directMacbook.length, 1);
      assert.deepEqual(rpcSearchCalls, ['Apple MacBook Pro']);

      // Multi-variant RPC pagination scales beyond 200 rows (offset = 205).
      const largeCatalogSaved = [...catalogRows];
      for (let idx = 1; idx <= 210; idx += 1) {
        catalogRows.push({
          ...buds3Row,
          id: `88888888-8888-4888-8888-${String(idx).padStart(12, '0')}`,
          slug: `samsung-galaxy-buds3-edition-${idx}`,
          name:
            idx % 2 === 0
              ? `Samsung Galaxy Buds3 Edition ${idx}`
              : `Samsung Galaxy Buds 3 Edition ${idx}`,
          model: `Galaxy Buds3 Edition ${idx}`,
          model_key: modelSlug(`samsung-galaxy-buds3-ed-${idx}`),
          merchant_count: 1,
          rating_score: 4.0,
        });
      }
      const deepOffsetPage = await getMasterProducts({
        search: 'Samsung Galaxy Buds 3',
        limit: 5,
        offset: 205,
      });
      assert.equal(deepOffsetPage.length, 5);
      catalogRows.length = 0;
      catalogRows.push(...largeCatalogSaved);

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
    assert.equal(
      watch44Search.items[0]!.slug,
      'samsung-galaxy-watch8-32gb@44mm'
    );
    assert.equal(watch44Search.items[0]!.verified_min_price_vnd, 5_490_000);
    assert.equal(watch44Search.items[0]!.verified_max_price_vnd, 5_490_000);
    assert.equal(watch44Search.items[0]!.in_stock_offer_count, 1);

    // Cellular "Samsung Galaxy Watch 8 44mm LTE" resolves the neutral parent Watch8 cluster with @44mm-lte scope pin.
    const watch44LteSearch = await callSearch(
      'Samsung Galaxy Watch 8 44mm LTE',
      'smartwatches'
    );
    assert.equal(watch44LteSearch.items.length, 1);
    assert.equal(
      watch44LteSearch.items[0]!.slug,
      'samsung-galaxy-watch8-32gb@44mm-lte'
    );
    assert.equal(watch44LteSearch.items[0]!.verified_min_price_vnd, 6_490_000);
    assert.equal(watch44LteSearch.items[0]!.verified_max_price_vnd, 6_590_000);
    assert.equal(watch44LteSearch.items[0]!.in_stock_offer_count, 2);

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
      // Offer 5: updated_at only (no last_crawled_at / observed_at / price_history) -> falls back to updated_at.
      {
        id: 'off-updated-fallback',
        platform: 'fptshop',
        title: 'Apple iPhone 16 128GB VN/A Official',
        price_current: 20_190_000,
        price_original: 22_990_000,
        currency: 'VND',
        stock: 4,
        availability: 'in_stock',
        updated_at: newestUpdatedIso,
        url: 'https://fptshop.com.vn/dien-thoai/iphone-16-vna',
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
    // Offer 2 has last_crawled_at (4h ago) + newer row updated_at (1h ago): explicit crawl timestamp wins over row updated_at!
    assert.equal(byId.get('off-updated')?.price_observed_at, productUpdatedIso);
    assert.equal(byId.get('off-updated')?.observed_at, productUpdatedIso);
    // Offer 5 has no crawl/price observation timestamp, so it falls back to its own row updated_at (1h ago).
    assert.equal(
      byId.get('off-updated-fallback')?.price_observed_at,
      newestUpdatedIso
    );
    assert.equal(
      byId.get('off-updated-fallback')?.observed_at,
      newestUpdatedIso
    );
    assert.equal(
      byId.get('off-price-changed')?.price_observed_at,
      newerPriceHistoryIso
    );
    // Unverified offer must NEVER inherit parent product.updated_at or sibling timestamps!
    assert.equal(byId.get('off-unverified')?.price_observed_at, null);
    assert.equal(byId.get('off-unverified')?.observed_at, null);

    // 2. When unchanged-price re-crawls are newer than all price_history points, freshness_source is 'offer_verification'
    // and row updated_at on off-updated (1h ago) does NOT override explicit crawl timestamps (freshCrawlIso 2h ago).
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
    assert.equal(recrawlRes.headers.get(DATA_FRESHNESS_HEADER), freshCrawlIso);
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
      freshCrawlIso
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

    // 3b. Product WITH updated_at but ONLY unverified offers -> price_observed_at stays null
    // (product.updated_at is not a price observation), while observed_at + X-Rate-Data-Freshness reflect product_updated_at.
    const productUpdatedOnlyReaders = {
      ...baseReaders,
      getCachedMasterProductBySlug: async () => phoneMaster as never,
      getCachedMasterProductOffers: async () => [offers[3]!] as never,
      getCachedMasterProductPriceHistory: async () => ({
        points: [],
        byOffer: {},
      }),
    } as unknown as McpDataReaders;
    const productUpdatedOnlyRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'offers-product-updated-only',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: phoneMaster.slug, limit: 10 },
        },
      }),
      {
        readers: productUpdatedOnlyReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    assert.equal(productUpdatedOnlyRes.status, 200);
    assert.equal(
      productUpdatedOnlyRes.headers.get(DATA_FRESHNESS_HEADER),
      productUpdatedIso
    );
    const productUpdatedOnlyBody = (await productUpdatedOnlyRes.json()) as {
      result: {
        structuredContent: {
          observed_at: string;
          price_observed_at: string | null;
          freshness_source: string;
        };
      };
    };
    assert.equal(
      productUpdatedOnlyBody.result.structuredContent.observed_at,
      productUpdatedIso
    );
    assert.equal(
      productUpdatedOnlyBody.result.structuredContent.price_observed_at,
      null
    );
    assert.equal(
      productUpdatedOnlyBody.result.structuredContent.freshness_source,
      'product_updated_at'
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

    // 7. price_history recorded_at with a DIFFERENT historical price must NOT advance price_observed_at for an offer at a new/different price.
    const mismatchedHistoryReaders = {
      ...baseReaders,
      getCachedMasterProductOffers: async () => [offers[0]!] as never,
      getCachedMasterProductPriceHistory: async () => ({
        lowestEverPrice: 19_290_000,
        lowestEverDate: olderPriceHistoryIso,
        highestEverPrice: 22_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 1,
        byOffer: {},
        points: [
          {
            id: 909,
            product_id: 'off-recrawled',
            recorded_at: newerPriceHistoryIso,
            price: 20_990_000, // Mismatched price vs off-recrawled current 19_490_000
          },
        ],
      }),
    } as unknown as McpDataReaders;
    const mismatchedHistRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'offers-mismatched-price-history',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: phoneMaster.slug, limit: 10 },
        },
      }),
      {
        readers: mismatchedHistoryReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    assert.equal(
      mismatchedHistRes.headers.get(DATA_FRESHNESS_HEADER),
      freshCrawlIso
    );
    const mismatchedHistBody = (await mismatchedHistRes.json()) as {
      result: {
        structuredContent: {
          price_observed_at: string | null;
          freshness_source: string;
          offers: Array<{ id: string; price_observed_at: string | null }>;
        };
      };
    };
    assert.equal(
      mismatchedHistBody.result.structuredContent.price_observed_at,
      freshCrawlIso
    );
    assert.equal(
      mismatchedHistBody.result.structuredContent.freshness_source,
      'offer_verification'
    );
    assert.equal(
      mismatchedHistBody.result.structuredContent.offers[0]?.price_observed_at,
      freshCrawlIso
    );
  });

  test('millimeter variant scope pins (@44mm / @44mm-lte), >128 offer scans, pre-plausibility scoping, minPriceVnd deferral, and optimize_combo_cart offer freshness work end-to-end across MCP tools', async () => {
    const nowMs = Date.now();
    const snapshotIso = new Date(nowMs).toISOString();
    const watchOfferCrawlIso = new Date(nowMs - 45 * 60_000).toISOString();
    const budsOfferCrawlIso = new Date(nowMs - 90 * 60_000).toISOString();

    const watch8Parent = {
      id: 'prod-watch8-parent',
      slug: 'samsung-galaxy-watch8-32gb',
      name: 'Samsung Galaxy Watch8',
      brand: 'Samsung',
      model: 'Galaxy Watch8',
      model_key: modelSlug('samsung-galaxy-watch8'),
      variant_name: '32GB',
      status: 'published',
      // Stored parent min_price reflects the cheaper 40mm offer (4.79M).
      min_price: 4_790_000,
      max_price: 14_990_000,
      merchant_count: 3,
      rating_score: 4.65,
      user_rating_weighted: 4.65,
      expert_rating: 8.8,
      authentic_review_count: 16,
      updated_at: undefined,
      metadata: { category_slug: 'smartwatches' },
      specifications: { category_slug: 'smartwatches' },
      key_specs: {},
    };
    const watch8Direct44Mixed = {
      ...watch8Parent,
      id: 'prod-watch8-direct-44',
      slug: 'samsung-galaxy-watch8-44mm',
      name: 'Samsung Galaxy Watch8 44mm',
      model: 'Galaxy Watch8 44mm',
      model_key: modelSlug('samsung-galaxy-watch8-44mm'),
      variant_name: '44mm',
      min_price: 4_190_000,
    };
    const appleWatch46 = {
      ...watch8Parent,
      id: 'prod-aw11-46',
      slug: 'apple-watch-series-11-46mm-gps-64gb',
      name: 'Apple Watch Series 11 46mm GPS 64GB',
      brand: 'Apple',
      model: 'Watch Series 11',
      model_key: modelSlug('apple-watch-series-11-46mm-gps'),
      variant_name: '46mm GPS',
      min_price: 11_490_000,
      max_price: 11_990_000,
    };
    const buds3Pro = {
      id: 'prod-buds3-combo',
      slug: 'samsung-galaxy-buds3-pro',
      name: 'Samsung Galaxy Buds3 Pro',
      brand: 'Samsung',
      model: 'Galaxy Buds3 Pro',
      model_key: modelSlug('samsung-galaxy-buds3-pro'),
      status: 'published',
      min_price: 3_490_000,
      max_price: 4_490_000,
      merchant_count: 2,
      rating_score: 4.7,
      authentic_review_count: 22,
      updated_at: undefined,
      metadata: { category_slug: 'earbuds' },
      specifications: { category_slug: 'earbuds' },
      key_specs: {},
    };

    // Build >130 cheaper 40mm offers BEFORE the 44mm offer AND 6 high-priced LTE offers (14.99M)
    // that would push an unscoped median to 4.79M or (when 40mm is single against 6 LTE offers) 14.99M.
    const watch8Offers: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 135; i += 1) {
      watch8Offers.push({
        id: `off-w8-40-${i}`,
        platform: i % 2 === 0 ? 'shopee' : 'cellphones',
        title: `Đồng hồ Samsung Galaxy Watch8 40mm Bluetooth #${i}`,
        price_current: 4_790_000 + ((i - 1) % 5) * 10_000,
        price_original: 5_990_000,
        currency: 'VND',
        stock: 5,
        availability: 'in_stock',
        last_crawled_at: watchOfferCrawlIso,
        url: `https://cellphones.com.vn/watch8-40mm-${i}.html`,
        merchant: {
          id: 'm-cps-combo',
          name: 'CellphoneS Official',
          platform: 'cellphones',
          is_official: true,
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 20 },
        },
      });
    }
    watch8Offers.push({
      id: 'off-w8-44-cps',
      platform: 'cellphones',
      title: 'Đồng hồ thông minh Samsung Galaxy Watch8 44mm Chính hãng VN/A',
      price_current: 5_490_000,
      price_original: 6_490_000,
      currency: 'VND',
      stock: 6,
      availability: 'in_stock',
      last_crawled_at: watchOfferCrawlIso,
      url: 'https://cellphones.com.vn/samsung-galaxy-watch8-44mm.html',
      merchant: {
        id: 'm-cps-combo',
        name: 'CellphoneS Official',
        platform: 'cellphones',
        is_official: true,
        risk_score: 5,
        dosafe_risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 20 },
      },
    });
    for (let i = 1; i <= 6; i += 1) {
      watch8Offers.push({
        id: `off-w8-44-lte-${i}`,
        platform: 'fptshop',
        title: `Samsung Galaxy Watch8 44mm LTE Titanium Edition #${i}`,
        price_current: 14_990_000,
        price_original: 15_990_000,
        currency: 'VND',
        stock: 3,
        availability: 'in_stock',
        last_crawled_at: watchOfferCrawlIso,
        url: `https://fptshop.com.vn/watch8-44mm-lte-${i}`,
        merchant: {
          id: 'm-fpt-combo',
          name: 'FPT Shop',
          platform: 'fptshop',
          is_official: true,
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 15 },
        },
      });
    }

    // Separate cluster where a single 40mm offer (4.79M) sits alongside 5 expensive 44mm LTE offers (14.99M):
    // 4.79M < 40% of 14.99M (5.996M), so pre-plausibility variant scoping MUST run first!
    const single40WithExpensiveLteOffers = [
      watch8Offers[0]!,
      ...watch8Offers
        .filter((o) => String(o.id).startsWith('off-w8-44-lte-'))
        .map((o) => ({
          ...o,
          title: String(o.title).replace('Titanium ', ''),
        })),
    ];

    const catalogBySlug = new Map<string, Record<string, unknown>>([
      [watch8Parent.slug, watch8Parent],
      [appleWatch46.slug, appleWatch46],
      [buds3Pro.slug, buds3Pro],
    ]);

    const offersByProductId = new Map<string, Array<Record<string, unknown>>>([
      [watch8Parent.id, watch8Offers],
      [
        watch8Direct44Mixed.id,
        [
          {
            ...watch8Offers[0]!,
            id: 'off-direct-stray-40',
            price_current: 4_190_000,
          },
          watch8Offers.find((o) => o.id === 'off-w8-44-cps')!,
        ],
      ],
      [
        appleWatch46.id,
        [
          {
            id: 'off-aw11-46-main',
            platform: 'topzone',
            title: 'Apple Watch Series 11 46mm GPS',
            price_current: 11_490_000,
            price_original: 11_990_000,
            currency: 'VND',
            stock: 4,
            availability: 'in_stock',
            last_crawled_at: watchOfferCrawlIso,
            url: 'https://www.topzone.vn/apple-watch/series-11-46mm',
            merchant: {
              id: 'm-tz-combo',
              name: 'TopZone',
              platform: 'topzone',
              is_official: true,
              risk_score: 4,
              dosafe_risk_score: 4,
              review_risk_score: 4,
              review_risk_breakdown: { total_reviews: 12 },
            },
          },
        ],
      ],
      [
        buds3Pro.id,
        [
          {
            id: 'off-buds3-cps-combo',
            platform: 'cellphones',
            title: 'Tai nghe Samsung Galaxy Buds3 Pro Chính hãng',
            price_current: 3_490_000,
            price_original: 4_990_000,
            currency: 'VND',
            stock: 9,
            availability: 'in_stock',
            last_crawled_at: budsOfferCrawlIso,
            url: 'https://cellphones.com.vn/samsung-galaxy-buds-3-pro.html',
            merchant: {
              id: 'm-cps-combo',
              name: 'CellphoneS Official',
              platform: 'cellphones',
              is_official: true,
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
          },
        ],
      ],
    ]);

    const limiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });
    const auditLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });

    const makeReaders = (
      activeCatalog: ReadonlyArray<Record<string, unknown>>,
      overrideOffers?: ReadonlyMap<string, Array<Record<string, unknown>>>
    ): McpDataReaders =>
      ({
        nowIso: () => snapshotIso,
        resolveCompareTokenTarget: async (rawToken: string) => {
          if (rawToken.includes('@')) {
            return { variantSlug: null, itemId: null };
          }
          const lower = rawToken.trim().toLowerCase();
          return catalogBySlug.has(lower)
            ? { variantSlug: lower, itemId: null }
            : { variantSlug: null, itemId: null };
        },
        resolveWatchlistSlug: async () => null,
        getCachedMasterProducts: async (params: {
          categorySlug?: string;
          search?: string;
          minPrice?: number;
          maxPrice?: number;
          limit?: number;
        }) => {
          const q = (params.search ?? '').trim().toLowerCase();
          return activeCatalog
            .filter((item) => {
              const cat = (item.metadata as { category_slug?: string })
                ?.category_slug;
              if (
                params.categorySlug &&
                params.categorySlug !== 'all' &&
                cat !== params.categorySlug
              ) {
                return false;
              }
              if (
                params.minPrice !== undefined &&
                Number(item.min_price ?? 0) < params.minPrice
              ) {
                return false;
              }
              if (
                params.maxPrice !== undefined &&
                Number(item.min_price ?? 0) > params.maxPrice
              ) {
                return false;
              }
              if (!q) return true;
              return `${String(item.brand)} ${String(item.name)} ${String(item.model)}`
                .toLowerCase()
                .includes(q);
            })
            .slice(0, params.limit ?? 10) as never;
        },
        getCachedMasterProductBySlug: async (slug: string) =>
          (catalogBySlug.get(slug.toLowerCase()) ?? null) as never,
        getCachedCompareMasterProducts: async (slugsCsv: string) =>
          slugsCsv
            .split(',')
            .map((s) => catalogBySlug.get(s.trim().toLowerCase()))
            .filter(Boolean) as never,
        getCachedFilteredReviewCountsByMaster: async () => ({}),
        getCachedMasterProductOffers: async (id: string) =>
          ((overrideOffers ?? offersByProductId).get(id) ?? []) as never,
        getCachedMasterProductReviews: async () => [],
        getCachedMasterProductReviewSummary: async () => ({
          total_analyzed: 5,
          authentic_pct: 92,
          suspicious_pct: 4,
          fake_pct: 4,
          pros: ['Accurate GPS'],
          cons: [],
          ai_summary: 'Reliable smartwatch.',
        }),
        getCachedMasterProductPriceHistory: async () => ({
          points: [],
          byOffer: {},
        }),
        getCachedMerchantProfileById: async () => null,
        getCachedCategorySlugById: async () =>
          new Map([
            ['cat-smartwatches', 'smartwatches'],
            ['cat-earbuds', 'earbuds'],
          ]),
      }) as unknown as McpDataReaders;

    // 1. search_verified_catalog with >130 40mm offers AND minPriceVnd: 5_000_000 (above parent's 4.79M stored min_price)
    // finds the 44mm offer at index 135 and emits slug "samsung-galaxy-watch8-32gb@44mm".
    const parentReaders = makeReaders([watch8Parent, appleWatch46, buds3Pro]);
    const search44MinPriceRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'search-44-minprice',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            query: 'Samsung Galaxy Watch 8 44mm',
            category: 'smartwatches',
            minPriceVnd: 5_000_000,
          },
        },
      }),
      {
        readers: parentReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const search44MinPriceBody = (await search44MinPriceRes.json()) as {
      result: {
        structuredContent: {
          items: Array<{
            slug: string;
            verified_min_price_vnd: number | null;
            in_stock_offer_count: number;
            canonical_citation_url: string;
          }>;
        };
      };
    };
    assert.equal(search44MinPriceBody.result.structuredContent.items.length, 1);
    const pinnedWatchSlug =
      search44MinPriceBody.result.structuredContent.items[0]!.slug;
    assert.equal(pinnedWatchSlug, 'samsung-galaxy-watch8-32gb@44mm');
    assert.equal(
      search44MinPriceBody.result.structuredContent.items[0]!
        .verified_min_price_vnd,
      5_490_000
    );
    assert.equal(
      search44MinPriceBody.result.structuredContent.items[0]!
        .canonical_citation_url,
      'https://rate.vn/smartwatches/samsung-galaxy-watch8-32gb'
    );

    // 2. Pre-plausibility scoping: 40mm offer (4.79M) is NOT falsely dropped as <40% bait by 14.99M LTE siblings.
    const skewedOffersMap = new Map(offersByProductId);
    skewedOffersMap.set(watch8Parent.id, single40WithExpensiveLteOffers);
    const skewedReaders = makeReaders([watch8Parent], skewedOffersMap);
    const search40SkewedRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'search-40-skewed',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            query: 'Samsung Galaxy Watch 8 40mm',
            category: 'smartwatches',
          },
        },
      }),
      {
        readers: skewedReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const search40SkewedBody = (await search40SkewedRes.json()) as {
      result: {
        structuredContent: {
          items: Array<{
            slug: string;
            verified_min_price_vnd: number | null;
            excluded_bait_offer_count: number;
          }>;
        };
      };
    };
    assert.equal(search40SkewedBody.result.structuredContent.items.length, 1);
    assert.equal(
      search40SkewedBody.result.structuredContent.items[0]!
        .verified_min_price_vnd,
      4_790_000
    );
    assert.equal(
      search40SkewedBody.result.structuredContent.items[0]!
        .excluded_bait_offer_count,
      0
    );

    // 3. Direct "Samsung Galaxy Watch8 44mm" master row with a stray 40mm offer scopes out the 40mm price.
    const directMixedReaders = makeReaders([watch8Direct44Mixed]);
    const directMixedRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'search-direct-44-mixed',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            query: 'Samsung Galaxy Watch 8 44mm',
            category: 'smartwatches',
          },
        },
      }),
      {
        readers: directMixedReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const directMixedBody = (await directMixedRes.json()) as {
      result: {
        structuredContent: {
          items: Array<{
            slug: string;
            verified_min_price_vnd: number | null;
            in_stock_offer_count: number;
          }>;
        };
      };
    };
    assert.equal(directMixedBody.result.structuredContent.items.length, 1);
    assert.equal(
      directMixedBody.result.structuredContent.items[0]!.slug,
      'samsung-galaxy-watch8-44mm@44mm'
    );
    assert.equal(
      directMixedBody.result.structuredContent.items[0]!.verified_min_price_vnd,
      5_490_000
    );
    assert.equal(
      directMixedBody.result.structuredContent.items[0]!.in_stock_offer_count,
      1
    );

    // 4. Handoff pinnedWatchSlug ("samsung-galaxy-watch8-32gb@44mm") to get_22_store_offers_and_price_truth:
    // even with 135 cheaper 40mm offers and limit=10, returns ONLY the 44mm non-cellular offer (5.49M).
    const storeOffersPinnedRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'offers-pinned-44',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: pinnedWatchSlug, limit: 10 },
        },
      }),
      {
        readers: parentReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const storeOffersPinnedBody = (await storeOffersPinnedRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          price_truth: { verified_min_price_vnd: number | null };
          offers: Array<{ id: string; price_current_vnd: number }>;
        };
      };
    };
    assert.equal(storeOffersPinnedBody.result.structuredContent.ok, true);
    assert.equal(
      storeOffersPinnedBody.result.structuredContent.price_truth
        .verified_min_price_vnd,
      5_490_000
    );
    assert.deepEqual(
      storeOffersPinnedBody.result.structuredContent.offers.map((o) => o.id),
      ['off-w8-44-cps']
    );

    // Unmatched @42mm pin returns not-found error instead of leaking 40mm/44mm offers.
    const storeOffersUnmatchedRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'offers-pinned-42-miss',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: 'samsung-galaxy-watch8-32gb@42mm', limit: 10 },
        },
      }),
      {
        readers: parentReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const storeOffersUnmatchedBody = (await storeOffersUnmatchedRes.json()) as {
      result: { isError?: boolean; structuredContent: { ok: boolean } };
    };
    assert.equal(storeOffersUnmatchedBody.result.isError, true);
    assert.equal(storeOffersUnmatchedBody.result.structuredContent.ok, false);

    // 5. Handoff pinnedWatchSlug to calculate_effective_price: uses 5.49M (44mm), NOT 4.79M (40mm).
    const effPinnedRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'eff-pinned-44',
        method: 'tools/call',
        params: {
          name: 'calculate_effective_price',
          arguments: {
            slug: pinnedWatchSlug,
            discountMode: 'fixed',
            discountAmountVnd: 200_000,
          },
        },
      }),
      {
        readers: parentReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const effPinnedBody = (await effPinnedRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          best_plausible_offer: {
            id: string;
            price_current_vnd: number;
          } | null;
          best_plausible_effective_price: {
            base_price_vnd: number;
            net_cash_payable_vnd: number;
          };
        };
      };
    };
    assert.equal(effPinnedBody.result.structuredContent.ok, true);
    assert.equal(
      effPinnedBody.result.structuredContent.best_plausible_offer?.id,
      'off-w8-44-cps'
    );
    assert.equal(
      effPinnedBody.result.structuredContent.best_plausible_effective_price
        .base_price_vnd,
      5_490_000
    );
    assert.equal(
      effPinnedBody.result.structuredContent.best_plausible_effective_price
        .net_cash_payable_vnd,
      5_290_000
    );

    // 6. Handoff pinnedWatchSlug to compare_devices_by_use_case: uses 5.49M (44mm), NOT 4.79M (40mm).
    const comparePinnedRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'compare-pinned-44',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [pinnedWatchSlug, appleWatch46.slug],
          },
        },
      }),
      {
        readers: parentReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const comparePinnedBody = (await comparePinnedRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          canonical_citation_url: string;
          devices: Array<{
            slug: string;
            verified_min_price_vnd: number | null;
            in_stock_offer_count: number;
          }>;
        };
      };
    };
    assert.equal(comparePinnedBody.result.structuredContent.ok, true);
    assert.ok(
      !comparePinnedBody.result.structuredContent.canonical_citation_url.includes(
        '@'
      )
    );
    const comparedWatch =
      comparePinnedBody.result.structuredContent.devices.find(
        (d) => d.slug === pinnedWatchSlug
      );
    assert.ok(comparedWatch);
    assert.equal(comparedWatch.verified_min_price_vnd, 5_490_000);
    assert.equal(comparedWatch.in_stock_offer_count, 1);

    // 7. Handoff pinnedWatchSlug to optimize_combo_cart: allocates 44mm (5.49M, NOT 40mm 4.79M) AND surfaces
    // selected-offer price_observed_at + freshness_source: 'offer_verification' even without master.updated_at.
    const comboPinnedRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'combo-pinned-44',
        method: 'tools/call',
        params: {
          name: 'optimize_combo_cart',
          arguments: {
            items: [pinnedWatchSlug, buds3Pro.slug],
          },
        },
      }),
      {
        readers: parentReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    assert.equal(
      comboPinnedRes.headers.get(DATA_FRESHNESS_HEADER),
      watchOfferCrawlIso
    );
    const comboPinnedBody = (await comboPinnedRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          canonical_citation_url: string;
          price_observed_at: string | null;
          freshness_source: string;
          items: Array<{
            requested_slug: string;
            price_observed_at: string | null;
            freshness_source: string;
          }>;
          single_store_best: {
            items_subtotal_vnd: number;
            allocations: Array<{
              item_slug: string;
              offer_id: string;
              price_vnd: number;
              price_observed_at: string | null;
              observed_at: string | null;
            }>;
          } | null;
        };
      };
    };
    assert.equal(comboPinnedBody.result.structuredContent.ok, true);
    assert.equal(
      comboPinnedBody.result.structuredContent.price_observed_at,
      watchOfferCrawlIso
    );
    assert.equal(
      comboPinnedBody.result.structuredContent.freshness_source,
      'offer_verification'
    );
    assert.equal(
      comboPinnedBody.result.structuredContent.single_store_best
        ?.items_subtotal_vnd,
      5_490_000 + 3_490_000
    );
    const watchAlloc =
      comboPinnedBody.result.structuredContent.single_store_best?.allocations.find(
        (a) => a.item_slug === pinnedWatchSlug
      );
    assert.ok(watchAlloc);
    assert.equal(watchAlloc.offer_id, 'off-w8-44-cps');
    assert.equal(watchAlloc.price_vnd, 5_490_000);
    assert.equal(watchAlloc.price_observed_at, watchOfferCrawlIso);
    assert.equal(watchAlloc.observed_at, watchOfferCrawlIso);

    // 8. Mixed combo cart with zero offer observations where one item has product_updated_at
    // and the other item is cache_snapshot -> aggregate combo price_observed_at stays null
    // and combo freshness_source stays 'cache_snapshot' rather than misrepresenting partial product_updated_at.
    const unverifiedWatchNoUpdated = {
      ...watch8Parent,
      updated_at: undefined,
    };
    const budsWithUpdatedOnly = {
      ...buds3Pro,
      updated_at: new Date(nowMs - 5 * 60 * 60 * 1000).toISOString(),
    };
    const watch44BaseOffer = watch8Offers.find(
      (o) => o.id === 'off-w8-44-cps'
    )!;
    const budsBaseOffer = offersByProductId.get(buds3Pro.id)![0]!;
    const partialComboReaders = {
      ...parentReaders,
      getCachedMasterProductBySlug: async (slug: string) => {
        if (slug === watch8Parent.slug) {
          return unverifiedWatchNoUpdated as never;
        }
        if (slug === buds3Pro.slug) return budsWithUpdatedOnly as never;
        return null;
      },
      getCachedMasterProductOffers: async (id: string) => {
        if (id === watch8Parent.id) {
          return [
            {
              ...watch44BaseOffer,
              observed_at: undefined,
              last_crawled_at: undefined,
              price_observed_at: undefined,
              updated_at: undefined,
            },
          ] as never;
        }
        if (id === buds3Pro.id) {
          return [
            {
              ...budsBaseOffer,
              observed_at: undefined,
              last_crawled_at: undefined,
              price_observed_at: undefined,
              updated_at: undefined,
            },
          ] as never;
        }
        return [] as never;
      },
    } as unknown as McpDataReaders;

    const partialComboRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'combo-partial-product-updated',
        method: 'tools/call',
        params: {
          name: 'optimize_combo_cart',
          arguments: {
            items: [pinnedWatchSlug, buds3Pro.slug],
          },
        },
      }),
      {
        readers: partialComboReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const partialComboBody = (await partialComboRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          price_observed_at: string | null;
          freshness_source: string;
        };
      };
    };
    assert.equal(partialComboBody.result.structuredContent.ok, true);
    assert.equal(
      partialComboBody.result.structuredContent.price_observed_at,
      null
    );
    assert.equal(
      partialComboBody.result.structuredContent.freshness_source,
      'cache_snapshot'
    );
    assert.equal(
      comboPinnedBody.result.structuredContent.canonical_citation_url.includes(
        '@'
      ),
      false
    );
    assert.equal(
      comboPinnedBody.result.structuredContent.canonical_citation_url
        .toLowerCase()
        .includes('%40'),
      false
    );
  });

  test('production @-splitting resolvers preserve @44mm scoping, live getMasterProductOffers projects updated_at without polluting isOfferCurrent staleness, non-smartwatch 50mm queries pass cleanly, and parenthesized (44mm) extracts', async () => {
    // 1. Parenthesized / punctuated millimeter case-size extraction ([P2-2]).
    assert.deepEqual(
      extractMillimeterCaseSizeFallback('Samsung Galaxy Watch 8 (44mm)'),
      {
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
      }
    );
    assert.deepEqual(
      extractMillimeterCaseSizeFallback('Samsung Galaxy Watch 8 (44mm) (LTE)'),
      {
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
      }
    );

    // 2. Live getMasterProductOffers maps updated_at on both v_products_with_merchant_trust
    // and OFFER_FALLBACK_SELECT while keeping observed_at strictly bound to last_crawled_at ([P0-2]).
    const originalFetch = globalThis.fetch;
    const origSupaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const origSupaKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const nowMs = Date.now();
    const twentyDaysAgoIso = new Date(
      nowMs - 20 * 24 * 3600 * 1000
    ).toISOString();
    const twentyFiveDaysAgoIso = new Date(
      nowMs - 25 * 24 * 3600 * 1000
    ).toISOString();
    const oneHourAgoIso = new Date(nowMs - 3600 * 1000).toISOString();
    const masterUuid = '11111111-2222-4333-8444-555555554165';
    const merchantUuidA = 'aaaaaaaa-2222-4333-8444-555555554165';
    const merchantUuidB = 'bbbbbbbb-2222-4333-8444-555555554165';

    let forceTrustViewFailure = false;
    try {
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub-4165.supabase.co';
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'stub-public-anon-token';
      resetRateClientForTests();

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url
        );
        const offset = Number(url.searchParams.get('offset') ?? 0);
        if (offset > 0) return jsonStubResponse(200, [], 2);

        if (url.pathname.endsWith('/v_products_with_merchant_trust')) {
          if (forceTrustViewFailure) {
            return jsonStubResponse(500, { message: 'trust view offline' });
          }
          const selectParam = url.searchParams.get('select') ?? '';
          assert.ok(
            selectParam
              .split(',')
              .map((s) => s.trim())
              .includes('updated_at'),
            `TRUST_VIEW_SELECT must request updated_at: ${selectParam}`
          );
          return jsonStubResponse(
            200,
            [
              {
                id: 'off-uncrawled-old-updated',
                cluster_id: masterUuid,
                merchant_id: merchantUuidA,
                platform: 'shopee',
                title: 'Samsung Galaxy Buds3 Pro Official',
                price_current: 3_490_000,
                price_original: 4_990_000,
                currency: 'VND',
                stock: 8,
                rating_star: 4.9,
                rating_count: 40,
                url: 'https://shopee.vn/product/100/416501',
                updated_at: twentyDaysAgoIso,
                merchant_name: 'Samsung Official Mall',
                merchant_is_official: true,
                merchant_location: 'TP.HCM',
                threat_risk_score: 5,
                threat_source: 'dosafe',
                dosafe_risk_score: 5,
                review_risk_score: 5,
                review_risk_breakdown: { total_reviews: 20 },
              },
              {
                id: 'off-stale-crawl-fresh-updated',
                cluster_id: masterUuid,
                merchant_id: merchantUuidB,
                platform: 'lazada',
                title: 'Samsung Galaxy Buds3 Pro Stale Listing',
                price_current: 2_990_000,
                price_original: 4_990_000,
                currency: 'VND',
                stock: 3,
                rating_star: 4.8,
                rating_count: 15,
                url: 'https://www.lazada.vn/products/buds3-pro-i416502.html',
                updated_at: oneHourAgoIso,
                merchant_name: 'Lazada Reseller',
                merchant_is_official: false,
                merchant_location: 'Ha Noi',
                threat_risk_score: 12,
                threat_source: 'dosafe',
                dosafe_risk_score: 12,
                review_risk_score: 12,
                review_risk_breakdown: { total_reviews: 10 },
              },
            ],
            2
          );
        }

        if (url.pathname.endsWith('/products')) {
          const selectParam = url.searchParams.get('select') ?? '';
          if (selectParam === 'id,availability,last_crawled_at') {
            return jsonStubResponse(
              200,
              [
                {
                  id: 'off-uncrawled-old-updated',
                  availability: 'in_stock',
                  last_crawled_at: null,
                },
                {
                  id: 'off-stale-crawl-fresh-updated',
                  availability: 'in_stock',
                  last_crawled_at: twentyFiveDaysAgoIso,
                },
              ],
              2
            );
          }
          // OFFER_FALLBACK_SELECT path
          return jsonStubResponse(
            200,
            [
              {
                id: 'off-uncrawled-old-updated',
                cluster_id: masterUuid,
                platform: 'shopee',
                title: 'Samsung Galaxy Buds3 Pro Official',
                price_current: 3_490_000,
                price_original: 4_990_000,
                currency: 'VND',
                stock: 8,
                rating_star: 4.9,
                rating_count: 40,
                url: 'https://shopee.vn/product/100/416501',
                last_crawled_at: null,
                updated_at: twentyDaysAgoIso,
                merchants: {
                  id: merchantUuidA,
                  name: 'Samsung Official Mall',
                  platform: 'shopee',
                  is_official: true,
                  rating_star: 4.9,
                  follower_count: 10_000,
                  location: 'TP.HCM',
                  risk_score: 5,
                  review_risk_score: 5,
                  review_risk_breakdown: { total_reviews: 20 },
                  metadata: {},
                },
              },
              {
                id: 'off-stale-crawl-fresh-updated',
                cluster_id: masterUuid,
                platform: 'lazada',
                title: 'Samsung Galaxy Buds3 Pro Stale Listing',
                price_current: 2_990_000,
                price_original: 4_990_000,
                currency: 'VND',
                stock: 3,
                rating_star: 4.8,
                rating_count: 15,
                url: 'https://www.lazada.vn/products/buds3-pro-i416502.html',
                last_crawled_at: twentyFiveDaysAgoIso,
                updated_at: oneHourAgoIso,
                merchants: {
                  id: merchantUuidB,
                  name: 'Lazada Reseller',
                  platform: 'lazada',
                  is_official: false,
                  rating_star: 4.8,
                  follower_count: 1_200,
                  location: 'Ha Noi',
                  risk_score: 12,
                  review_risk_score: 12,
                  review_risk_breakdown: { total_reviews: 10 },
                  metadata: {},
                },
              },
            ],
            2
          );
        }

        return jsonStubResponse(200, [], 0);
      }) as typeof globalThis.fetch;

      const trustViewOffers = await getMasterProductOffers(masterUuid);
      // Fail-closed DOSafe provenance gate (#4817): a 500 on
      // v_products_with_merchant_trust must reject instead of silently
      // falling back to products without threat_source.
      forceTrustViewFailure = true;
      await assert.rejects(
        () => getMasterProductOffers(masterUuid),
        /failed to look up v_products_with_merchant_trust/i
      );

      // Direct raw offer mapper still projects updated_at while keeping
      // observed_at strictly bound to last_crawled_at ([P0-2]).
      const { mapOfferRowToMerchantOffer } = await import('@/lib/rate-api');
      const rawOffers = [
        mapOfferRowToMerchantOffer({
          id: 'off-uncrawled-old-updated',
          platform: 'shopee',
          title: 'Samsung Galaxy Buds3 Pro Official',
          price_current: 3_490_000,
          price_original: 4_990_000,
          currency: 'VND',
          stock: 8,
          rating_star: 4.9,
          rating_count: 40,
          url: 'https://shopee.vn/product/100/416501',
          last_crawled_at: null,
          updated_at: twentyDaysAgoIso,
          merchants: {
            id: merchantUuidA,
            name: 'Samsung Official Mall',
            platform: 'shopee',
            is_official: true,
            rating_star: 4.9,
            follower_count: 10_000,
            location: 'TP.HCM',
            risk_score: 5,
            review_risk_score: 5,
            review_risk_breakdown: { total_reviews: 20 },
            metadata: {},
          },
        }),
        mapOfferRowToMerchantOffer({
          id: 'off-stale-crawl-fresh-updated',
          platform: 'lazada',
          title: 'Samsung Galaxy Buds3 Pro Stale Listing',
          price_current: 2_990_000,
          price_original: 4_990_000,
          currency: 'VND',
          stock: 3,
          rating_star: 4.8,
          rating_count: 15,
          url: 'https://www.lazada.vn/products/buds3-pro-i416502.html',
          last_crawled_at: twentyFiveDaysAgoIso,
          updated_at: oneHourAgoIso,
          merchants: {
            id: merchantUuidB,
            name: 'Lazada Reseller',
            platform: 'lazada',
            is_official: false,
            rating_star: 4.8,
            follower_count: 1_200,
            location: 'Ha Noi',
            risk_score: 12,
            review_risk_score: 12,
            review_risk_breakdown: { total_reviews: 10 },
            metadata: {},
          },
        }),
      ];

      for (const loadedOffers of [trustViewOffers, rawOffers]) {
        assert.equal(loadedOffers.length, 2);
        const uncrawled = loadedOffers.find(
          (o) => o.id === 'off-uncrawled-old-updated'
        );
        const staleCrawl = loadedOffers.find(
          (o) => o.id === 'off-stale-crawl-fresh-updated'
        );
        assert.ok(uncrawled);
        assert.ok(staleCrawl);
        assert.equal(uncrawled.observed_at ?? null, null);
        assert.equal(uncrawled.updated_at, twentyDaysAgoIso);
        assert.equal(staleCrawl.observed_at, twentyFiveDaysAgoIso);
        assert.equal(staleCrawl.updated_at, oneHourAgoIso);

        // Effective-price selection keeps uncrawled (20d updated_at) in-stock
        // while excluding genuinely stale crawl (25d last_crawled_at despite 1h updated_at).
        const effSel = selectEffectivePriceBaseOffers(loadedOffers, 0);
        assert.equal(effSel.bestPlausiblePriceVnd, 3_490_000);
        assert.equal(
          effSel.bestPlausibleOffer?.offer.id,
          'off-uncrawled-old-updated'
        );
      }

      // Verify MCP get_22_store_offers_and_price_truth also keeps uncrawled offer A
      // (surfacing twentyDaysAgoIso as price_observed_at) while excluding stale offer B.
      const limiter = new BoundedSlidingWindowRateLimiter({
        maxRequests: 100,
        windowMs: 60_000,
      });
      const auditLimiter = new BoundedSlidingWindowRateLimiter({
        maxRequests: 100,
        windowMs: 60_000,
      });
      const budsProduct = {
        id: masterUuid,
        slug: 'samsung-galaxy-buds3-pro',
        name: 'Samsung Galaxy Buds3 Pro',
        brand: 'Samsung',
        model: 'Galaxy Buds3 Pro',
        model_key: modelSlug('samsung-galaxy-buds3-pro'),
        category_id: 'cat-earbuds',
        status: 'published',
        min_price: 3_490_000,
        max_price: 3_490_000,
        merchant_count: 1,
        rating_score: 4.8,
        user_rating_weighted: 4.8,
        average_rating: 4.8,
        total_reviews: 25,
        authentic_review_count: 25,
        updated_at: new Date(nowMs - 30 * 24 * 3600 * 1000).toISOString(),
        metadata: { category_slug: 'earbuds' },
        specifications: { category_slug: 'earbuds' },
        key_specs: {},
        images: [],
      };
      const stalenessReaders = {
        nowIso: () => new Date(nowMs).toISOString(),
        getCachedMasterProductBySlug: async (s: string) =>
          s === budsProduct.slug ? (budsProduct as never) : null,
        getCachedMasterProductOffers: async () => trustViewOffers as never,
        getCachedMasterProductReviews: async () => [],
        getCachedMasterProductReviewSummary: async () => null,
        getCachedMasterProductPriceHistory: async () => ({
          points: [],
          byOffer: {},
        }),
      } as unknown as McpDataReaders;

      const mcpOffersRes = await handleMcpHttpPost(
        makeMcpPostRequest({
          jsonrpc: '2.0',
          id: 'live-updated-at-staleness-decoupled',
          method: 'tools/call',
          params: {
            name: 'get_22_store_offers_and_price_truth',
            arguments: { slug: budsProduct.slug, limit: 10 },
          },
        }),
        {
          readers: stalenessReaders,
          rateLimiter: limiter,
          auditUrlRateLimiter: auditLimiter,
        }
      );
      const mcpOffersBody = (await mcpOffersRes.json()) as {
        result: {
          structuredContent: {
            ok: boolean;
            price_observed_at: string | null;
            freshness_source: string;
            returned_offer_count: number;
            offers: Array<{
              id: string;
              price_current_vnd: number;
              price_observed_at: string | null;
            }>;
          };
        };
      };
      assert.equal(mcpOffersBody.result.structuredContent.ok, true);
      assert.equal(
        mcpOffersBody.result.structuredContent.returned_offer_count,
        1
      );
      assert.equal(
        mcpOffersBody.result.structuredContent.offers[0]!.id,
        'off-uncrawled-old-updated'
      );
      assert.equal(
        mcpOffersBody.result.structuredContent.offers[0]!.price_observed_at,
        twentyDaysAgoIso
      );
      assert.equal(
        mcpOffersBody.result.structuredContent.price_observed_at,
        twentyDaysAgoIso
      );
      assert.equal(
        mcpOffersBody.result.structuredContent.freshness_source,
        'offer_verification'
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (origSupaUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = origSupaUrl;
      }
      if (origSupaKey === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origSupaKey;
      }
      resetRateClientForTests();
    }

    // 3. Production @-splitting resolveCompareTokenTarget & resolveWatchlistSlug ([P0-1] & [P1-1])
    // AND non-smartwatch "Sony 50mm" camera query ([P1-2]).
    const snapshotIso = new Date(nowMs).toISOString();
    const watchOfferIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
    const watchMasterUpdatedIso = new Date(
      nowMs - 4 * 60 * 60 * 1000
    ).toISOString();
    const sonyMasterUpdatedIso = new Date(
      nowMs - 2 * 60 * 60 * 1000
    ).toISOString();
    const watchCluster = {
      id: 'w8-prod-split',
      slug: 'samsung-galaxy-watch8-32gb',
      name: 'Samsung Galaxy Watch8',
      brand: 'Samsung',
      model: 'Galaxy Watch8',
      model_key: modelSlug('samsung-galaxy-watch8'),
      category_id: 'cat-smartwatches',
      status: 'published',
      min_price: 4_790_000,
      max_price: 6_990_000,
      merchant_count: 3,
      rating_score: 4.7,
      user_rating_weighted: 4.7,
      average_rating: 4.7,
      expert_rating: 8.6,
      total_reviews: 20,
      authentic_review_count: 20,
      criteria_scores: { battery: 4.5, screen: 4.8 },
      updated_at: watchMasterUpdatedIso,
      metadata: { category_slug: 'smartwatches' },
      specifications: { category_slug: 'smartwatches' },
      key_specs: {},
      images: [],
    };
    const garminPeer = {
      id: 'garmin-265-peer',
      slug: 'garmin-forerunner-265',
      name: 'Garmin Forerunner 265',
      brand: 'Garmin',
      model: 'Forerunner 265',
      model_key: modelSlug('garmin-forerunner-265'),
      category_id: 'cat-smartwatches',
      status: 'published',
      min_price: 9_990_000,
      max_price: 9_990_000,
      merchant_count: 1,
      rating_score: 4.8,
      user_rating_weighted: 4.8,
      average_rating: 4.8,
      expert_rating: 8.9,
      total_reviews: 30,
      authentic_review_count: 30,
      criteria_scores: { battery: 4.9, screen: 4.7 },
      updated_at: watchMasterUpdatedIso,
      metadata: { category_slug: 'smartwatches' },
      specifications: { category_slug: 'smartwatches' },
      key_specs: {},
      images: [],
    };
    const sonyLens = {
      id: 'sony-fe-50mm-lens',
      slug: 'sony-fe-50mm-f1-8',
      name: 'Sony FE 50mm F1.8',
      brand: 'Sony',
      model: 'FE 50mm F1.8',
      model_key: modelSlug('sony-fe-50mm-f1-8'),
      category_id: 'cat-cameras',
      status: 'published',
      min_price: 4_990_000,
      max_price: 4_990_000,
      merchant_count: 1,
      rating_score: 4.7,
      user_rating_weighted: 4.7,
      average_rating: 4.7,
      total_reviews: 15,
      authentic_review_count: 15,
      updated_at: sonyMasterUpdatedIso,
      metadata: { category_slug: 'cameras' },
      specifications: { category_slug: 'cameras' },
      key_specs: {},
      images: [],
    };
    const sonyTv = {
      id: 'sony-bravia-tv',
      slug: 'sony-bravia-xr-55x90l',
      name: 'Sony Bravia XR 55X90L',
      brand: 'Sony',
      model: 'Bravia XR 55X90L',
      model_key: modelSlug('sony-bravia-xr-55x90l'),
      category_id: 'cat-tvs',
      status: 'published',
      min_price: 22_990_000,
      max_price: 22_990_000,
      merchant_count: 1,
      rating_score: 4.8,
      user_rating_weighted: 4.8,
      average_rating: 4.8,
      total_reviews: 18,
      authentic_review_count: 18,
      updated_at: sonyMasterUpdatedIso,
      metadata: { category_slug: 'tvs' },
      specifications: { category_slug: 'tvs' },
      key_specs: {},
      images: [],
    };

    const allCatalog = [watchCluster, garminPeer, sonyLens, sonyTv];
    const bySlug = new Map(allCatalog.map((p) => [p.slug, p]));
    const offersById = new Map<string, Array<Record<string, unknown>>>([
      [
        watchCluster.id,
        [
          {
            id: 'w8-40mm',
            platform: 'shopee',
            title: 'Samsung Galaxy Watch8 40mm Bluetooth',
            price_current: 4_790_000,
            price_original: 6_990_000,
            availability: 'in_stock',
            stock: 10,
            rating_star: 4.9,
            rating_count: 12,
            url: 'https://shopee.vn/product/1/40',
            observed_at: watchOfferIso,
            merchant: {
              id: '00000000-0000-4000-8000-000000004165',
              name: 'Samsung Mall',
              platform: 'shopee',
              is_official: true,
              rating_star: 4.9,
              follower_count: 50_000,
              location: 'TP.HCM',
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
          },
          {
            id: 'w8-44mm-bt',
            platform: 'shopee',
            title: 'Samsung Galaxy Watch8 44mm Bluetooth',
            price_current: 5_490_000,
            price_original: 7_490_000,
            availability: 'in_stock',
            stock: 10,
            rating_star: 4.9,
            rating_count: 18,
            url: 'https://shopee.vn/product/1/44',
            observed_at: watchOfferIso,
            merchant: {
              id: '00000000-0000-4000-8000-000000004165',
              name: 'Samsung Mall',
              platform: 'shopee',
              is_official: true,
              rating_star: 4.9,
              follower_count: 50_000,
              location: 'TP.HCM',
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
          },
          {
            id: 'w8-44mm-lte',
            platform: 'shopee',
            title: 'Samsung Galaxy Watch8 44mm LTE eSIM',
            price_current: 6_990_000,
            price_original: 8_990_000,
            availability: 'in_stock',
            stock: 6,
            rating_star: 4.9,
            rating_count: 8,
            url: 'https://shopee.vn/product/1/449',
            observed_at: watchOfferIso,
            merchant: {
              id: '00000000-0000-4000-8000-000000004165',
              name: 'Samsung Mall',
              platform: 'shopee',
              is_official: true,
              rating_star: 4.9,
              follower_count: 50_000,
              location: 'TP.HCM',
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
          },
        ],
      ],
      [
        garminPeer.id,
        [
          {
            id: 'garmin-265-off',
            platform: 'shopee',
            title: 'Garmin Forerunner 265 Official',
            price_current: 9_990_000,
            price_original: 11_690_000,
            availability: 'in_stock',
            stock: 5,
            rating_star: 4.9,
            rating_count: 25,
            url: 'https://shopee.vn/product/1/265',
            observed_at: watchOfferIso,
            merchant: {
              id: '00000000-0000-4000-8000-000000004165',
              name: 'Samsung Mall',
              platform: 'shopee',
              is_official: true,
              rating_star: 4.9,
              follower_count: 50_000,
              location: 'TP.HCM',
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
          },
        ],
      ],
      [
        sonyLens.id,
        [
          {
            id: 'sony-50mm-off',
            platform: 'shopee',
            title: 'Sony FE 50mm F1.8 Full-Frame Prime Lens',
            price_current: 4_990_000,
            price_original: 5_990_000,
            availability: 'in_stock',
            stock: 7,
            rating_star: 4.9,
            rating_count: 14,
            url: 'https://shopee.vn/product/2/50',
            observed_at: watchOfferIso,
            merchant: {
              id: '00000000-0000-4000-8000-000000004166',
              name: 'Sony Official Store',
              platform: 'shopee',
              is_official: true,
              rating_star: 4.9,
              follower_count: 80_000,
              location: 'TP.HCM',
              risk_score: 4,
              dosafe_risk_score: 4,
              review_risk_score: 4,
              review_risk_breakdown: { total_reviews: 30 },
            },
          },
        ],
      ],
    ]);

    // Mimic real `defaultResolveCompareTokenTarget` (`splitComparePinToken` + `compareTarget`
    // returning the stripped `baseSlug` without `@` even when no `44mm` Item variant exists!).
    const prodSplitReaders = {
      nowIso: () => snapshotIso,
      resolveCompareTokenTarget: async (rawToken: string) => {
        const atIdx = rawToken.indexOf('@');
        const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
          .trim()
          .toLowerCase();
        const hit = bySlug.get(base);
        return hit
          ? { variantSlug: hit.slug, itemId: `item-${hit.id}` }
          : { variantSlug: null, itemId: null };
      },
      resolveWatchlistSlug: async (rawToken: string) => {
        const atIdx = rawToken.indexOf('@');
        const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
          .trim()
          .toLowerCase();
        const hit = bySlug.get(base);
        return hit
          ? ({
              itemId: `item-${hit.id}`,
              itemSlug: hit.slug,
              itemName: hit.name,
              itemBrand: hit.brand,
              itemCategoryId: hit.category_id,
              variantId: hit.id,
              variantSlug: hit.slug,
              variantKey: '32gb',
              variantName: hit.name,
              sizeRequired: false,
            } as never)
          : null;
      },
      getCachedMasterProducts: async (params?: {
        categorySlug?: string;
        search?: string;
      }) => {
        const q = (params?.search ?? '').trim();
        return allCatalog.filter((p) => {
          if (
            params?.categorySlug &&
            params.categorySlug !== 'all' &&
            p.metadata.category_slug !== params.categorySlug
          ) {
            return false;
          }
          if (!q) return true;
          return matchesAlphanumericSearchQuery(q, [p.brand, p.name]);
        }) as never;
      },
      getCachedMasterProductBySlug: async (s: string) =>
        (bySlug.get(s.toLowerCase()) as never) ?? null,
      getCachedCompareMasterProducts: async (csv: string) =>
        csv
          .split(',')
          .map((s) => bySlug.get(s.trim().toLowerCase()))
          .filter(Boolean) as never,
      getCachedMasterProductOffers: async (id: string) =>
        (offersById.get(id) as never) ?? [],
      getCachedMasterProductReviews: async () => [],
      getCachedMasterProductReviewSummary: async () => null,
      getCachedMasterProductPriceHistory: async () => ({
        points: [],
        byOffer: {},
      }),
      getCachedFilteredReviewCountsByMaster: async () => ({}),
      getCachedInspectProductOrShopUrl: async () => null as never,
      getCrossPlatformDealRadar: async () => null as never,
    } as unknown as McpDataReaders;

    const limiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });
    const auditLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });

    // 3a. get_22_store_offers_and_price_truth with @-splitting resolver STILL scopes strictly to 44mm Bluetooth (5.49M).
    const store44Res = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'prod-split-store-44',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: 'samsung-galaxy-watch8-32gb@44mm', limit: 10 },
        },
      }),
      {
        readers: prodSplitReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const store44Body = (await store44Res.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          returned_offer_count: number;
          offers: Array<{ id: string; price_current_vnd: number }>;
        };
      };
    };
    assert.equal(store44Body.result.structuredContent.ok, true);
    assert.equal(store44Body.result.structuredContent.returned_offer_count, 1);
    assert.equal(
      store44Body.result.structuredContent.offers[0]!.id,
      'w8-44mm-bt'
    );
    assert.equal(
      store44Body.result.structuredContent.offers[0]!.price_current_vnd,
      5_490_000
    );

    // 3b. compare_devices_by_use_case with @-splitting resolver STILL scopes Watch8 to 44mm (5.49M, not 40mm 4.79M).
    const cmp44Res = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'prod-split-cmp-44',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: ['samsung-galaxy-watch8-32gb@44mm', 'garmin-forerunner-265'],
          },
        },
      }),
      {
        readers: prodSplitReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const cmp44Body = (await cmp44Res.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          devices: Array<{
            slug: string;
            verified_min_price_vnd: number | null;
          }>;
        };
      };
    };
    assert.equal(cmp44Body.result.structuredContent.ok, true);
    const cmpWatch = cmp44Body.result.structuredContent.devices.find((d) =>
      d.slug.startsWith('samsung-galaxy-watch8-32gb')
    );
    assert.ok(cmpWatch);
    assert.equal(cmpWatch.slug, 'samsung-galaxy-watch8-32gb@44mm');
    assert.equal(cmpWatch.verified_min_price_vnd, 5_490_000);

    // 3c. calculate_effective_price with @-splitting resolver STILL scopes Watch8 to 5.49M.
    const eff44Res = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'prod-split-eff-44',
        method: 'tools/call',
        params: {
          name: 'calculate_effective_price',
          arguments: { slug: 'samsung-galaxy-watch8-32gb@44mm' },
        },
      }),
      {
        readers: prodSplitReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const eff44Body = (await eff44Res.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          best_plausible_offer: {
            id: string;
            price_current_vnd: number;
          } | null;
        };
      };
    };
    assert.equal(eff44Body.result.structuredContent.ok, true);
    assert.equal(
      eff44Body.result.structuredContent.best_plausible_offer?.id,
      'w8-44mm-bt'
    );
    assert.equal(
      eff44Body.result.structuredContent.best_plausible_offer
        ?.price_current_vnd,
      5_490_000
    );

    // 3d. optimize_combo_cart with @-splitting resolveWatchlistSlug scopes Watch8 to 5.49M
    // AND emits canonical_citation_url without @ or %40 ([P0-1] + [P1-1]).
    const combo44Res = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'prod-split-combo-44',
        method: 'tools/call',
        params: {
          name: 'optimize_combo_cart',
          arguments: {
            items: ['samsung-galaxy-watch8-32gb@44mm', 'garmin-forerunner-265'],
          },
        },
      }),
      {
        readers: prodSplitReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const combo44Body = (await combo44Res.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          canonical_citation_url: string;
          single_store_best: { items_subtotal_vnd: number } | null;
        };
      };
    };
    assert.equal(combo44Body.result.structuredContent.ok, true);
    assert.equal(
      combo44Body.result.structuredContent.single_store_best
        ?.items_subtotal_vnd,
      5_490_000 + 9_990_000
    );
    assert.equal(
      combo44Body.result.structuredContent.canonical_citation_url,
      'https://rate.vn/watchlist?items=samsung-galaxy-watch8-32gb,garmin-forerunner-265'
    );

    // 3e. Non-smartwatch "Sony 50mm" in `cameras` and `all` returns Sony FE 50mm F1.8
    // without smartwatch 'fe' tier rejection, without @50mm pin, and without pulling Sony TVs ([P1-2]).
    for (const cat of ['cameras', 'all'] as const) {
      const lensRes = await handleMcpHttpPost(
        makeMcpPostRequest({
          jsonrpc: '2.0',
          id: `sony-50mm-${cat}`,
          method: 'tools/call',
          params: {
            name: 'search_verified_catalog',
            arguments: { query: 'Sony 50mm', category: cat, limit: 10 },
          },
        }),
        {
          readers: prodSplitReaders,
          rateLimiter: limiter,
          auditUrlRateLimiter: auditLimiter,
        }
      );
      const lensBody = (await lensRes.json()) as {
        result: {
          structuredContent: {
            ok: boolean;
            items: Array<{
              slug: string;
              verified_min_price_vnd: number | null;
            }>;
          };
        };
      };
      assert.equal(lensBody.result.structuredContent.ok, true);
      assert.deepEqual(
        lensBody.result.structuredContent.items.map((it) => it.slug),
        ['sony-fe-50mm-f1-8']
      );
      assert.equal(
        lensBody.result.structuredContent.items[0]!.verified_min_price_vnd,
        4_990_000
      );
    }
  });

  test('size-bearing masters preserve @<mm>-gps connectivity pins across tools, and multi-variant catalog search enforces one 300-row shared window plus /api/v1/rate/products rate limiting', async () => {
    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 20 * 60_000).toISOString();
    const snapshotIso = new Date(nowMs).toISOString();

    // 1. Master already carries "44mm" in its title/slug, with BOTH GPS (5.49M) and 5G/LTE (8.99M / 14.99M) offers.
    const watch8SizeMaster = {
      id: 'prod-watch8-44mm-mixed-conn',
      slug: 'samsung-galaxy-watch8-44mm',
      name: 'Samsung Galaxy Watch8 44mm',
      brand: 'Samsung',
      model: 'Galaxy Watch8 44mm',
      model_key: modelSlug('samsung-galaxy-watch8-44mm'),
      status: 'published',
      category_id: 'cat-smartwatches',
      min_price: 5_490_000,
      max_price: 14_990_000,
      merchant_count: 3,
      rating_score: 4.7,
      authentic_review_count: 14,
      updated_at: recentIso,
      metadata: { category_slug: 'smartwatches' },
    };
    const pureGpsMaster = {
      id: 'prod-aw11-46mm-gps-pure',
      slug: 'apple-watch-series-11-46mm-gps-64gb',
      name: 'Apple Watch Series 11 46mm GPS',
      brand: 'Apple',
      model: 'Apple Watch Series 11 46mm GPS',
      model_key: modelSlug('apple-watch-series-11-46mm-gps'),
      status: 'published',
      category_id: 'cat-smartwatches',
      min_price: 11_490_000,
      max_price: 11_490_000,
      merchant_count: 1,
      rating_score: 4.8,
      authentic_review_count: 22,
      updated_at: recentIso,
      metadata: { category_slug: 'smartwatches' },
    };
    const cellularOnlySizeMaster = {
      id: 'prod-watch8-44mm-only-5g',
      slug: 'samsung-galaxy-watch8-44mm-5g-cluster',
      name: 'Samsung Galaxy Watch8 44mm',
      brand: 'Samsung',
      model: 'Galaxy Watch8 44mm',
      model_key: modelSlug('samsung-galaxy-watch8-44mm-5g-cluster'),
      status: 'published',
      category_id: 'cat-smartwatches',
      min_price: 8_990_000,
      max_price: 8_990_000,
      merchant_count: 1,
      rating_score: 4.5,
      authentic_review_count: 6,
      updated_at: recentIso,
      metadata: { category_slug: 'smartwatches' },
    };

    const bySlug = new Map<string, typeof watch8SizeMaster>([
      [watch8SizeMaster.slug, watch8SizeMaster],
      [pureGpsMaster.slug, pureGpsMaster],
      [cellularOnlySizeMaster.slug, cellularOnlySizeMaster],
    ]);

    const offersMap = new Map<string, Array<Record<string, unknown>>>([
      [
        watch8SizeMaster.id,
        [
          {
            id: 'w8-44-gps-offer',
            platform: 'cellphones',
            title: 'Đồng hồ Samsung Galaxy Watch8 44mm GPS Chính hãng',
            price_current: 5_490_000,
            price_original: 6_490_000,
            currency: 'VND',
            stock: 5,
            availability: 'in_stock',
            last_crawled_at: recentIso,
            url: 'https://cellphones.com.vn/watch8-44mm-gps.html',
            merchant: {
              id: 'm-cps-conn',
              name: 'CellphoneS Official',
              platform: 'cellphones',
              is_official: true,
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 25 },
            },
          },
          {
            id: 'w8-44-5g-cheaper-promo',
            platform: 'cellphones',
            title: 'Đồng hồ Samsung Galaxy Watch8 44mm 5G Promo',
            price_current: 5_190_000,
            price_original: 8_990_000,
            currency: 'VND',
            stock: 4,
            availability: 'in_stock',
            last_crawled_at: recentIso,
            url: 'https://cellphones.com.vn/watch8-44mm-5g.html',
            merchant: {
              id: 'm-cps-conn',
              name: 'CellphoneS Official',
              platform: 'cellphones',
              is_official: true,
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 25 },
            },
          },
          {
            id: 'w8-44-lte-offer',
            platform: 'fptshop',
            title: 'Đồng hồ Samsung Galaxy Watch8 44mm LTE eSIM',
            price_current: 8_990_000,
            price_original: 9_990_000,
            currency: 'VND',
            stock: 3,
            availability: 'in_stock',
            last_crawled_at: recentIso,
            url: 'https://fptshop.com.vn/watch8-44mm-lte',
            merchant: {
              id: 'm-fpt-conn',
              name: 'FPT Shop',
              platform: 'fptshop',
              is_official: true,
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 20 },
            },
          },
        ],
      ],
      [
        pureGpsMaster.id,
        [
          {
            id: 'aw11-46-pure-gps',
            platform: 'cellphones',
            title: 'Apple Watch Series 11 46mm GPS Aluminum',
            price_current: 11_490_000,
            price_original: 11_990_000,
            currency: 'VND',
            stock: 6,
            availability: 'in_stock',
            last_crawled_at: recentIso,
            url: 'https://cellphones.com.vn/apple-watch-s11-46mm-gps.html',
            merchant: {
              id: 'm-cps-conn',
              name: 'CellphoneS Official',
              platform: 'cellphones',
              is_official: true,
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 30 },
            },
          },
        ],
      ],
      [
        cellularOnlySizeMaster.id,
        [
          {
            id: 'w8-44-only-5g',
            platform: 'fptshop',
            title: 'Samsung Galaxy Watch8 44mm 5G Cellular',
            price_current: 8_990_000,
            price_original: 9_490_000,
            currency: 'VND',
            stock: 4,
            availability: 'in_stock',
            last_crawled_at: recentIso,
            url: 'https://fptshop.com.vn/watch8-44mm-only-5g',
            merchant: {
              id: 'm-fpt-conn',
              name: 'FPT Shop',
              platform: 'fptshop',
              is_official: true,
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
              review_risk_breakdown: { total_reviews: 18 },
            },
          },
        ],
      ],
    ]);

    const makeConnReaders = (
      catalogRows: ReadonlyArray<typeof watch8SizeMaster>
    ): McpDataReaders =>
      ({
        nowIso: () => snapshotIso,
        resolveCompareTokenTarget: async (rawToken: string) => {
          const atIdx = rawToken.indexOf('@');
          const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
            .trim()
            .toLowerCase();
          const hit = bySlug.get(base);
          return hit
            ? { variantSlug: hit.slug, itemId: `item-${hit.id}` }
            : { variantSlug: null, itemId: null };
        },
        resolveWatchlistSlug: async (rawToken: string) => {
          const atIdx = rawToken.indexOf('@');
          const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
            .trim()
            .toLowerCase();
          const hit = bySlug.get(base);
          return hit
            ? ({
                itemId: `item-${hit.id}`,
                itemSlug: hit.slug,
                itemName: hit.name,
                itemBrand: hit.brand,
                itemCategoryId: hit.category_id,
                variantId: hit.id,
                variantSlug: hit.slug,
                variantKey: '44mm',
                variantName: hit.name,
                sizeRequired: false,
              } as never)
            : null;
        },
        getCachedMasterProducts: async (params?: {
          categorySlug?: string;
          search?: string;
        }) => {
          const q = (params?.search ?? '').trim();
          return catalogRows.filter((p) => {
            if (!q) return true;
            return matchesAlphanumericSearchQuery(q, [p.brand, p.name]);
          }) as never;
        },
        getCachedMasterProductBySlug: async (s: string) =>
          (bySlug.get(s.toLowerCase()) as never) ?? null,
        getCachedCompareMasterProducts: async (csv: string) =>
          csv
            .split(',')
            .map((s) => bySlug.get(s.trim().toLowerCase()))
            .filter(Boolean) as never,
        getCachedMasterProductOffers: async (id: string) =>
          (offersMap.get(id) as never) ?? [],
        getCachedMasterProductReviews: async () => [],
        getCachedMasterProductReviewSummary: async () => null,
        getCachedMasterProductPriceHistory: async () => ({
          points: [],
          byOffer: {},
        }),
        getCachedFilteredReviewCountsByMaster: async () => ({}),
        getCachedInspectProductOrShopUrl: async () => null as never,
        getCrossPlatformDealRadar: async () => null as never,
      }) as unknown as McpDataReaders;

    const limiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });
    const auditLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });

    // 1a. Searching "Samsung Galaxy Watch 8 44mm GPS" against a size-bearing master with GPS + 5G/LTE offers
    // emits "samsung-galaxy-watch8-44mm@44mm-gps" (filtering out the cheaper 5.19M 5G promo & 8.99M LTE).
    const connReaders = makeConnReaders([watch8SizeMaster, pureGpsMaster]);
    const searchGpsRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'search-size-master-gps',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            query: 'Samsung Galaxy Watch 8 44mm GPS',
            category: 'smartwatches',
          },
        },
      }),
      {
        readers: connReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const searchGpsBody = (await searchGpsRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          items: Array<{
            slug: string;
            verified_min_price_vnd: number | null;
            in_stock_offer_count: number;
          }>;
        };
      };
    };
    assert.equal(searchGpsBody.result.structuredContent.ok, true);
    assert.equal(searchGpsBody.result.structuredContent.items.length, 1);
    const emittedGpsSlug =
      searchGpsBody.result.structuredContent.items[0]!.slug;
    assert.equal(emittedGpsSlug, 'samsung-galaxy-watch8-44mm@44mm-gps');
    assert.equal(
      searchGpsBody.result.structuredContent.items[0]!.verified_min_price_vnd,
      5_490_000
    );
    assert.equal(
      searchGpsBody.result.structuredContent.items[0]!.in_stock_offer_count,
      1
    );

    // 1b. Passing emittedGpsSlug downstream to get_22_store_offers_and_price_truth,
    // calculate_effective_price, and optimize_combo_cart keeps 5G/LTE excluded!
    const storeGpsRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'store-size-master-gps',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: emittedGpsSlug, limit: 10 },
        },
      }),
      {
        readers: connReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const storeGpsBody = (await storeGpsRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          returned_offer_count: number;
          offers: Array<{ id: string; price_current_vnd: number }>;
        };
      };
    };
    assert.equal(storeGpsBody.result.structuredContent.ok, true);
    assert.equal(storeGpsBody.result.structuredContent.returned_offer_count, 1);
    assert.equal(
      storeGpsBody.result.structuredContent.offers[0]!.id,
      'w8-44-gps-offer'
    );

    const effGpsRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'eff-size-master-gps',
        method: 'tools/call',
        params: {
          name: 'calculate_effective_price',
          arguments: { slug: emittedGpsSlug },
        },
      }),
      {
        readers: connReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const effGpsBody = (await effGpsRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          best_plausible_offer: {
            id: string;
            price_current_vnd: number;
          } | null;
        };
      };
    };
    assert.equal(effGpsBody.result.structuredContent.ok, true);
    assert.equal(
      effGpsBody.result.structuredContent.best_plausible_offer?.id,
      'w8-44-gps-offer'
    );
    assert.equal(
      effGpsBody.result.structuredContent.best_plausible_offer
        ?.price_current_vnd,
      5_490_000
    );

    const comboGpsRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'combo-size-master-gps',
        method: 'tools/call',
        params: {
          name: 'optimize_combo_cart',
          arguments: { items: [emittedGpsSlug, pureGpsMaster.slug] },
        },
      }),
      {
        readers: connReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const comboGpsBody = (await comboGpsRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          single_store_best: { items_subtotal_vnd: number } | null;
        };
      };
    };
    assert.equal(comboGpsBody.result.structuredContent.ok, true);
    assert.equal(
      comboGpsBody.result.structuredContent.single_store_best
        ?.items_subtotal_vnd,
      5_490_000 + 11_490_000
    );

    // 1c. Pure GPS master with only GPS offers stays unpinned ("apple-watch-series-11-46mm-gps-64gb"),
    // while a size-bearing master whose offers are ALL 5G cellular is rejected on a GPS query.
    const pureSearchRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'search-pure-gps-master',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            query: 'Apple Watch Series 11 46mm GPS',
            category: 'smartwatches',
          },
        },
      }),
      {
        readers: connReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const pureSearchBody = (await pureSearchRes.json()) as {
      result: { structuredContent: { items: Array<{ slug: string }> } };
    };
    assert.deepEqual(
      pureSearchBody.result.structuredContent.items.map((i) => i.slug),
      ['apple-watch-series-11-46mm-gps-64gb']
    );

    const cellularOnlyReaders = makeConnReaders([cellularOnlySizeMaster]);
    const rejectedGpsRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'search-reject-all-5g-on-gps',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            query: 'Samsung Galaxy Watch 8 44mm GPS',
            category: 'smartwatches',
          },
        },
      }),
      {
        readers: cellularOnlyReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const rejectedGpsBody = (await rejectedGpsRes.json()) as {
      result: { structuredContent: { items: Array<{ slug: string }> } };
    };
    assert.deepEqual(rejectedGpsBody.result.structuredContent.items, []);

    // 1d. Downstream symmetry: cellularOnlySizeMaster@44mm-gps answers not-found in
    // get_22_store_offers_and_price_truth and lands in not_found_slugs in compare_devices_by_use_case,
    // while compare_devices_by_use_case preserves @44mm on watch8SizeMaster when LTE offers were filtered out.
    const rejectedStoreGpsRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'store-reject-all-5g-on-gps',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: {
            slug: 'samsung-galaxy-watch8-44mm-5g-cluster@44mm-gps',
            limit: 10,
          },
        },
      }),
      {
        readers: cellularOnlyReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const rejectedStoreGpsBody = (await rejectedStoreGpsRes.json()) as {
      result: { structuredContent: { ok: boolean } };
    };
    assert.equal(rejectedStoreGpsBody.result.structuredContent.ok, false);

    const cmpMixedAndCellularReaders = makeConnReaders([
      watch8SizeMaster,
      pureGpsMaster,
      cellularOnlySizeMaster,
    ]);
    const cmpSymmetryRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'cmp-symmetry-size-master',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [
              'samsung-galaxy-watch8-44mm@44mm',
              pureGpsMaster.slug,
              'samsung-galaxy-watch8-44mm-5g-cluster@44mm-gps',
            ],
          },
        },
      }),
      {
        readers: cmpMixedAndCellularReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const cmpSymmetryBody = (await cmpSymmetryRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          not_found_slugs: string[];
          devices: Array<{ slug: string }>;
        };
      };
    };
    assert.equal(cmpSymmetryBody.result.structuredContent.ok, true);
    assert.deepEqual(cmpSymmetryBody.result.structuredContent.not_found_slugs, [
      'samsung-galaxy-watch8-44mm-5g-cluster@44mm-gps',
    ]);
    assert.ok(
      cmpSymmetryBody.result.structuredContent.devices.some(
        (d) => d.slug === 'samsung-galaxy-watch8-44mm@44mm'
      )
    );

    // 2. Security: 6-variant adversarial search bounds total RPC calls <= 6 and total
    // materialized rows <= 300 (one shared candidate window), 0 RPC calls for offset >= 300,
    // and GET /api/v1/rate/products enforces 120 req/min per IP.
    const origFetch = globalThis.fetch;
    const origSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const origSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://pilot-sec.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-pilot-sec-key';
    resetRateClientForTests();
    productsCatalogRateLimiter.pruneExpired(Date.now() + 120_000);

    let rpcCallCount = 0;
    let totalRpcRowsMaterialized = 0;

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url =
        typeof input === 'string'
          ? new URL(input)
          : input instanceof URL
            ? input
            : new URL(input.url);
      if (url.pathname.endsWith('/rest/v1/categories')) {
        return new Response(
          JSON.stringify([{ id: 'cat-phones', slug: 'smartphones' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.pathname.endsWith('/rest/v1/rpc/search_master_products')) {
        rpcCallCount += 1;
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const reqLimit = Number(body.p_limit ?? 200);
        // Simulate a hostile DB match where every variant could return 5,000 rows if unbounded.
        const simulatedCount = Math.min(reqLimit, 5_000);
        totalRpcRowsMaterialized += simulatedCount;
        const rows = Array.from({ length: simulatedCount }, (_, idx) => ({
          id: `sec-prod-${rpcCallCount}-${idx}`,
          slug: `samsung-tab-s10-plus-${rpcCallCount}-${idx}`,
          name: `Samsung Tab S10+ Edition ${rpcCallCount}-${idx}`,
          brand: 'Samsung',
          model: 'Tab S10+',
          model_key: modelSlug(`samsung-tab-s10-plus-${rpcCallCount}-${idx}`),
          category_id: 'cat-phones',
          status: 'published',
          min_price: 15_990_000,
          max_price: 16_990_000,
          merchant_count: 2,
          rating_score: 4.6,
          created_at: '2026-12-01T00:00:00.000Z',
          updated_at: recentIso,
        }));
        return new Response(JSON.stringify(rows), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (
        url.pathname.endsWith('/rest/v1/v_products_with_merchant_trust') ||
        url.pathname.endsWith('/rest/v1/products')
      ) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const adversarialQuery = 'Samsung TabS10+';
      const generatedVariants =
        buildAlphanumericSearchVariants(adversarialQuery);
      assert.ok(generatedVariants.length >= 4);

      const singleItemPage = await getMasterProducts({
        search: adversarialQuery,
        limit: 1,
        offset: 0,
      });
      assert.equal(singleItemPage.length, 1);
      assert.ok(
        rpcCallCount <= generatedVariants.length && rpcCallCount <= 6,
        `expected <= 6 RPC calls, got ${rpcCallCount}`
      );
      assert.ok(
        totalRpcRowsMaterialized <= 300,
        `expected <= 300 total materialized rows across all variants, got ${totalRpcRowsMaterialized}`
      );

      rpcCallCount = 0;
      const beyondSharedWindow = await getMasterProducts({
        search: adversarialQuery,
        limit: 10,
        offset: 300,
      });
      assert.deepEqual(beyondSharedWindow, []);
      assert.equal(rpcCallCount, 0);

      // Verify /api/v1/rate/products enforces 120 req/min rate limit per client IP.
      const productsRoute = await import('@/app/api/v1/rate/products/route');
      const attackerIp = '203.0.113.199';
      for (let reqIdx = 0; reqIdx < 120; reqIdx += 1) {
        const okRes = await productsRoute.GET(
          new NextRequest(
            `https://rate.vn/api/v1/rate/products?category=smartphones&limit=1&q=TabS10+${reqIdx}`,
            { headers: { 'x-forwarded-for': attackerIp } }
          )
        );
        assert.equal(okRes.status, 200);
      }
      const throttledRes = await productsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/products?category=smartphones&limit=1&q=TabS10+121',
          { headers: { 'x-forwarded-for': attackerIp } }
        )
      );
      assert.equal(throttledRes.status, 429);
      assert.equal(throttledRes.headers.get('cache-control'), 'no-store');
      assert.equal(
        throttledRes.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.ok(
        (
          throttledRes.headers.get('access-control-expose-headers') ?? ''
        ).includes(DATA_FRESHNESS_HEADER)
      );
      const throttledBody = (await throttledRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(throttledBody.ok, false);
      assert.equal(throttledBody.code, 'RATE_LIMIT_EXCEEDED');
    } finally {
      productsCatalogRateLimiter.pruneExpired(Date.now() + 120_000);
      globalThis.fetch = origFetch;
      if (origSupabaseUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = origSupabaseUrl;
      }
      if (origSupabaseAnonKey === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origSupabaseAnonKey;
      }
      resetRateClientForTests();
    }
  });

  test('Plus->+ variant contraction, 300-row literal top-up pagination, compare pin dedup ordering & retention, combo selected-allocation freshness isolation (>1024 pool), and live 400 rate-limit headers work end-to-end', async () => {
    const nowMs = Date.now();
    const snapshotIso = new Date(nowMs).toISOString();
    const selectedYesterdayIso = new Date(
      nowMs - 24 * 60 * 60 * 1000
    ).toISOString();
    const unselectedTodayIso = new Date(nowMs - 15 * 60 * 1000).toISOString();
    const peerTwoDaysAgoIso = new Date(
      nowMs - 48 * 60 * 60 * 1000
    ).toISOString();

    // 1. Reverse Plus -> + contraction in buildAlphanumericSearchVariants.
    const tabPlusVariants = buildAlphanumericSearchVariants(
      'Samsung Galaxy Tab S10 Plus'
    );
    assert.ok(
      tabPlusVariants.includes('Samsung Galaxy Tab S10+'),
      `expected "Samsung Galaxy Tab S10+" in variants: ${JSON.stringify(tabPlusVariants)}`
    );
    const s25PlusVariants = buildAlphanumericSearchVariants('Galaxy S25 Plus');
    assert.ok(
      s25PlusVariants.includes('Galaxy S25+'),
      `expected "Galaxy S25+" in variants: ${JSON.stringify(s25PlusVariants)}`
    );

    // 2. 151 literal "Samsung Galaxy Buds 3" matches + 0 "Samsung Galaxy Buds3" matches
    // returns the 151st literal row at offset: 150, limit: 1 via top-up within the 300-row cap.
    const origFetch = globalThis.fetch;
    const origSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const origSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://pilot-topup.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-pilot-topup-key';
    resetRateClientForTests();
    productsCatalogRateLimiter.pruneExpired(Date.now() + 120_000);

    const literalPool = Array.from({ length: 151 }, (_, idx) => ({
      id: `literal-buds-${idx}`,
      slug: `samsung-galaxy-buds-3-ed-${idx}`,
      name: `Samsung Galaxy Buds 3 Edition ${idx}`,
      brand: 'Samsung',
      model: `Galaxy Buds 3 ${idx}`,
      model_key: modelSlug(`samsung-galaxy-buds-3-ed-${idx}`),
      category_id: 'cat-earbuds',
      status: 'published',
      min_price: 3_490_000 + idx * 1_000,
      max_price: 3_990_000 + idx * 1_000,
      merchant_count: 2,
      rating_score: 4.5,
      created_at: new Date(nowMs - (idx + 1) * 60_000).toISOString(),
      updated_at: unselectedTodayIso,
    }));
    let totalTopUpMaterialized = 0;

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url =
        typeof input === 'string'
          ? new URL(input)
          : input instanceof URL
            ? input
            : new URL(input.url);
      if (url.pathname.endsWith('/rest/v1/categories')) {
        return new Response(
          JSON.stringify([{ id: 'cat-earbuds', slug: 'earbuds' }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.pathname.endsWith('/rest/v1/rpc/search_master_products')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const q = String(body.p_search ?? '');
        const reqOffset = Number(body.p_offset ?? 0);
        const reqLimit = Number(body.p_limit ?? 200);
        if (q === 'Samsung Galaxy Buds 3') {
          const slice = literalPool.slice(reqOffset, reqOffset + reqLimit);
          totalTopUpMaterialized += slice.length;
          return new Response(JSON.stringify(slice), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const page151 = await getMasterProducts({
        search: 'Samsung Galaxy Buds 3',
        sort: 'newest',
        offset: 150,
        limit: 1,
      });
      assert.equal(page151.length, 1);
      assert.equal(page151[0]!.id, 'literal-buds-150');
      assert.ok(
        totalTopUpMaterialized <= 300,
        `expected <= 300 materialized rows, got ${totalTopUpMaterialized}`
      );

      // 3. /api/v1/rate/products 400 validation errors report live RateLimit-Remaining,
      // while 200 public-cache responses keep static policy headers.
      const productsRoute = await import('@/app/api/v1/rate/products/route');
      const quotaTestIp = '198.51.100.212';
      const err400First = await productsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/products?category=nonexistent-cat',
          { headers: { 'x-forwarded-for': quotaTestIp } }
        )
      );
      assert.equal(err400First.status, 400);
      assert.equal(err400First.headers.get('cache-control'), 'no-store');
      assert.equal(err400First.headers.get('ratelimit-limit'), '120');
      assert.equal(err400First.headers.get('ratelimit-remaining'), '119');

      const err400Second = await productsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/products?category=smartwatches&has5g=1',
          { headers: { 'x-forwarded-for': quotaTestIp } }
        )
      );
      assert.equal(err400Second.status, 400);
      assert.equal(err400Second.headers.get('ratelimit-remaining'), '118');

      const public200Res = await productsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/products?category=earbuds&limit=1',
          { headers: { 'x-forwarded-for': quotaTestIp } }
        )
      );
      assert.equal(public200Res.status, 200);
      assert.equal(
        public200Res.headers.get('ratelimit-remaining'),
        '120',
        'CDN-cached 200 response must keep static public policy RateLimit-Remaining'
      );
    } finally {
      productsCatalogRateLimiter.pruneExpired(Date.now() + 120_000);
      globalThis.fetch = origFetch;
      if (origSupabaseUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = origSupabaseUrl;
      }
      if (origSupabaseAnonKey === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origSupabaseAnonKey;
      }
      resetRateClientForTests();
    }

    // 4. Compare pin ordering & explicit pin retention:
    // - [watch8@42mm, watch8@44mm, garmin] puts unavailable watch8@42mm in not_found_slugs
    //   without blocking watch8@44mm on the same Item, while a trailing watch8@40mm lands in deduplicated_slugs.
    // - Explicit size pin on a size-bearing master whose offers all match (watch8-44mm-pure@44mm)
    //   is preserved in devices[i].slug while canonical_citation_url stays unpinned.
    const watch8Cluster = {
      id: 'w8-cmp-order',
      slug: 'samsung-galaxy-watch8-44mm',
      name: 'Samsung Galaxy Watch8 44mm',
      brand: 'Samsung',
      model: 'Galaxy Watch8 44mm',
      model_key: modelSlug('samsung-galaxy-watch8-44mm'),
      category_id: 'cat-smartwatches',
      status: 'published',
      min_price: 5_490_000,
      max_price: 7_490_000,
      merchant_count: 2,
      rating_score: 4.7,
      user_rating_weighted: 4.7,
      average_rating: 4.7,
      expert_rating: 8.6,
      total_reviews: 20,
      authentic_review_count: 20,
      criteria_scores: { battery: 4.6, screen: 4.8 },
      updated_at: peerTwoDaysAgoIso,
      metadata: { category_slug: 'smartwatches' },
      specifications: { category_slug: 'smartwatches' },
      key_specs: {},
      images: [],
    };
    const garminWatch = {
      id: 'garmin-cmp-order',
      slug: 'garmin-forerunner-265',
      name: 'Garmin Forerunner 265',
      brand: 'Garmin',
      model: 'Forerunner 265',
      model_key: modelSlug('garmin-forerunner-265'),
      category_id: 'cat-smartwatches',
      status: 'published',
      min_price: 9_990_000,
      max_price: 9_990_000,
      merchant_count: 1,
      rating_score: 4.8,
      user_rating_weighted: 4.8,
      average_rating: 4.8,
      expert_rating: 8.9,
      total_reviews: 30,
      authentic_review_count: 30,
      criteria_scores: { battery: 4.9, screen: 4.7 },
      updated_at: peerTwoDaysAgoIso,
      metadata: { category_slug: 'smartwatches' },
      specifications: { category_slug: 'smartwatches' },
      key_specs: {},
      images: [],
    };

    // Build 1,030 offers for watch8Cluster:
    // - Offer 0: cheaper 5.49M 44mm offer verified yesterday (selected by combo optimizer).
    // - Offers 1..1029: more expensive 6.89M 44mm offers, with offer #1029 verified TODAY.
    const largeWatchOffers: Array<Record<string, unknown>> = [
      {
        id: 'w8-cheaper-yesterday',
        platform: 'shopee',
        title: 'Samsung Galaxy Watch8 44mm Bluetooth Official',
        price_current: 5_490_000,
        price_original: 6_990_000,
        currency: 'VND',
        availability: 'in_stock',
        stock: 10,
        url: 'https://shopee.vn/product/10/1',
        observed_at: selectedYesterdayIso,
        merchant: {
          id: '00000000-0000-4000-8000-000000004201',
          name: 'Samsung Official Mall',
          platform: 'shopee',
          is_official: true,
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 25 },
        },
      },
      ...Array.from({ length: 1_029 }, (_, idx) => ({
        id: `w8-expensive-${idx + 1}`,
        platform: 'lazada',
        title: `Samsung Galaxy Watch8 44mm Bluetooth Store ${idx + 1}`,
        price_current: 6_890_000,
        price_original: 7_490_000,
        currency: 'VND',
        availability: 'in_stock',
        stock: 4,
        url: `https://www.lazada.vn/products/w8-${idx + 1}-i${10000 + idx}.html`,
        observed_at: idx === 1_028 ? unselectedTodayIso : selectedYesterdayIso,
        merchant: {
          id: `00000000-0000-4000-8000-${String(5000 + idx).padStart(12, '0')}`,
          name: `Authorized Watch Store ${idx + 1}`,
          platform: 'lazada',
          is_official: true,
          risk_score: 6,
          dosafe_risk_score: 6,
          review_risk_score: 6,
          review_risk_breakdown: { total_reviews: 12 },
        },
      })),
    ];
    const garminOffers: Array<Record<string, unknown>> = [
      {
        id: 'garmin-cheaper-2d',
        platform: 'shopee',
        title: 'Garmin Forerunner 265 Official',
        price_current: 9_990_000,
        price_original: 11_490_000,
        currency: 'VND',
        availability: 'in_stock',
        stock: 6,
        url: 'https://shopee.vn/product/10/265',
        observed_at: peerTwoDaysAgoIso,
        merchant: {
          id: '00000000-0000-4000-8000-000000004201',
          name: 'Samsung Official Mall',
          platform: 'shopee',
          is_official: true,
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 25 },
        },
      },
    ];

    const bySlug = new Map([
      [watch8Cluster.slug, watch8Cluster],
      [garminWatch.slug, garminWatch],
    ]);
    const offersById = new Map([
      [watch8Cluster.id, largeWatchOffers],
      [garminWatch.id, garminOffers],
    ]);

    // 4a. Verify executeComboCartOptimization folds >1,024 plausible offers without truncation.
    const rawComboOpt = await executeComboCartOptimization(
      {
        items: ['samsung-galaxy-watch8-44mm@44mm', garminWatch.slug],
        officialOnly: false,
        minTrust: 0,
        maxStores: 3,
        shippingVnd: 30_000,
        locale: 'en',
      },
      {
        resolveWatchlistSlug: async (rawToken: string) => {
          const atIdx = rawToken.indexOf('@');
          const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
            .trim()
            .toLowerCase();
          const hit = bySlug.get(base);
          return hit
            ? ({
                itemId: `item-${hit.id}`,
                itemSlug: hit.slug,
                itemName: hit.name,
                itemBrand: hit.brand,
                itemCategoryId: hit.category_id,
                variantId: hit.id,
                variantSlug: hit.slug,
                variantKey: '44mm',
                variantName: hit.name,
                sizeRequired: false,
              } as never)
            : null;
        },
        getCachedMasterProductBySlug: async (s: string) =>
          (bySlug.get(s.toLowerCase()) as never) ?? null,
        getMasterProductOffersBatch: async (ids: readonly string[]) => {
          const m = new Map<string, never[]>();
          for (const id of ids) {
            m.set(id, ((offersById.get(id) as never[]) ?? []) as never[]);
          }
          return m;
        },
        getCachedMerchantProfileById: async () => null,
        getCachedCategorySlugById: async () =>
          new Map([['cat-smartwatches', 'smartwatches']]),
        getCategorySlugByIdUncached: async () => 'smartwatches',
      }
    );
    assert.equal(rawComboOpt.ok, true);
    if (rawComboOpt.ok) {
      assert.equal(
        rawComboOpt.itemOfferPriceObservedAtBySlug?.[
          'samsung-galaxy-watch8-44mm@44mm'
        ],
        unselectedTodayIso,
        'folding >1,024 plausible offers must reach offer #1,030 timestamp'
      );
    }

    // 4b. Verify MCP compare_devices_by_use_case & optimize_combo_cart behaviors.
    const crFixReaders = {
      nowIso: () => snapshotIso,
      resolveCompareTokenTarget: async (rawToken: string) => {
        const atIdx = rawToken.indexOf('@');
        const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
          .trim()
          .toLowerCase();
        const hit = bySlug.get(base);
        return hit
          ? { variantSlug: hit.slug, itemId: `item-${hit.id}` }
          : { variantSlug: null, itemId: null };
      },
      resolveWatchlistSlug: async (rawToken: string) => {
        const atIdx = rawToken.indexOf('@');
        const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
          .trim()
          .toLowerCase();
        const hit = bySlug.get(base);
        return hit
          ? ({
              itemId: `item-${hit.id}`,
              itemSlug: hit.slug,
              itemName: hit.name,
              itemBrand: hit.brand,
              itemCategoryId: hit.category_id,
              variantId: hit.id,
              variantSlug: hit.slug,
              variantKey: '44mm',
              variantName: hit.name,
              sizeRequired: false,
            } as never)
          : null;
      },
      getCachedMasterProducts: async () =>
        [watch8Cluster, garminWatch] as never,
      getCachedMasterProductBySlug: async (s: string) =>
        (bySlug.get(s.toLowerCase()) as never) ?? null,
      getCachedCompareMasterProducts: async (csv: string) =>
        csv
          .split(',')
          .map((s) => bySlug.get(s.trim().toLowerCase()))
          .filter(Boolean) as never,
      getCachedMasterProductOffers: async (id: string) =>
        (offersById.get(id) as never) ?? [],
      getCachedMasterProductReviews: async () => [],
      getCachedMasterProductReviewSummary: async () => null,
      getCachedMasterProductPriceHistory: async () => ({
        points: [],
        byOffer: {},
      }),
      getCachedFilteredReviewCountsByMaster: async () => ({}),
      getCachedInspectProductOrShopUrl: async () => null as never,
      getCrossPlatformDealRadar: async () => null as never,
    } as unknown as McpDataReaders;

    const limiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });
    const auditLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });

    const cmpOrderRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'cmp-pin-order-and-retention',
        method: 'tools/call',
        params: {
          name: 'compare_devices_by_use_case',
          arguments: {
            slugs: [
              'samsung-galaxy-watch8-44mm@42mm',
              'samsung-galaxy-watch8-44mm@44mm',
              'samsung-galaxy-watch8-44mm@44mm-gps',
              garminWatch.slug,
            ],
          },
        },
      }),
      {
        readers: crFixReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const cmpOrderBody = (await cmpOrderRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          not_found_slugs: string[];
          deduplicated_slugs: string[];
          canonical_citation_url: string;
          devices: Array<{
            slug: string;
            canonical_citation_url: string;
            verified_min_price_vnd: number | null;
          }>;
        };
      };
    };
    assert.equal(cmpOrderBody.result.structuredContent.ok, true);
    assert.deepEqual(cmpOrderBody.result.structuredContent.not_found_slugs, [
      'samsung-galaxy-watch8-44mm@42mm',
    ]);
    assert.deepEqual(cmpOrderBody.result.structuredContent.deduplicated_slugs, [
      'samsung-galaxy-watch8-44mm@44mm-gps',
    ]);
    const comparedWatch = cmpOrderBody.result.structuredContent.devices.find(
      (d) => d.slug.startsWith('samsung-galaxy-watch8-44mm')
    );
    assert.ok(comparedWatch);
    assert.equal(
      comparedWatch.slug,
      'samsung-galaxy-watch8-44mm@44mm',
      'explicit size pin must be preserved even when all 1,030 offers already match 44mm'
    );
    assert.equal(
      comparedWatch.canonical_citation_url.includes('@'),
      false,
      'device canonical_citation_url must stay unpinned'
    );
    assert.equal(
      cmpOrderBody.result.structuredContent.canonical_citation_url.includes(
        '@'
      ),
      false
    );

    // 4c. optimize_combo_cart selects the cheaper 5.49M offer verified YESTERDAY and must NOT
    // allow unselected 6.89M offer #1,030 verified TODAY to advance cart or item price_observed_at!
    const comboSelectedFreshnessRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'combo-selected-freshness-only',
        method: 'tools/call',
        params: {
          name: 'optimize_combo_cart',
          arguments: {
            items: ['samsung-galaxy-watch8-44mm@44mm', garminWatch.slug],
          },
        },
      }),
      {
        readers: crFixReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    assert.equal(
      comboSelectedFreshnessRes.headers.get(DATA_FRESHNESS_HEADER),
      selectedYesterdayIso,
      'X-Rate-Data-Freshness must reflect selected cart allocations, not unselected newer expensive offers'
    );
    const comboSelectedFreshnessBody =
      (await comboSelectedFreshnessRes.json()) as {
        result: {
          structuredContent: {
            ok: boolean;
            price_observed_at: string | null;
            freshness_source: string;
            items: Array<{
              requested_slug: string;
              price_observed_at: string | null;
              freshness_source: string;
            }>;
          };
        };
      };
    assert.equal(comboSelectedFreshnessBody.result.structuredContent.ok, true);
    assert.equal(
      comboSelectedFreshnessBody.result.structuredContent.price_observed_at,
      selectedYesterdayIso
    );
    assert.equal(
      comboSelectedFreshnessBody.result.structuredContent.freshness_source,
      'offer_verification'
    );
    const allocatedWatchItem =
      comboSelectedFreshnessBody.result.structuredContent.items.find(
        (it) => it.requested_slug === 'samsung-galaxy-watch8-44mm@44mm'
      );
    assert.ok(allocatedWatchItem);
    assert.equal(allocatedWatchItem.price_observed_at, selectedYesterdayIso);
    assert.equal(allocatedWatchItem.freshness_source, 'offer_verification');
  });
});
