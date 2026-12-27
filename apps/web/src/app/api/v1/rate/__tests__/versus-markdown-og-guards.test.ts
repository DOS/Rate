/**
 * Adversarial guard tests for:
 * - `apps/web/src/app/api/v1/rate/versus/route.ts`
 * - `apps/web/src/app/api/v1/rate/markdown/route.ts`
 * - `apps/web/src/app/api/v1/rate/og/route.ts`
 *
 * Verifies Next.js App Router export hygiene, prototype pollution immunity,
 * revoked Proxy safety, sparse array dense own-index scanning (`createHoleWatch`),
 * `-0`/non-finite number normalization, lone UTF-16 surrogate sanitization,
 * and strict 5-star display compliance.
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import {
  BoundedSlidingWindowRateLimiter,
  SUPPORTED_PLATFORM_SLUGS,
} from '@/server/rate/api-handler';
import { localeProxy } from '@/proxy';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

type Row = Record<string, unknown> & { id: string; slug: string };

let masterRows: Row[] = [];
const merchantRows: Array<Record<string, unknown>> = [];
const reviewNoiseRows: Array<Record<string, unknown>> = [];
const placeDetailRows: Array<Record<string, unknown>> = [];
const itemRelationsByItemId = new Map<string, Record<string, unknown>>();
let failPlaceDetailQueries = false;
let failItemRelationQueries = false;
const failedPlaceDetailMasterIds: string[] = [];
const failedItemRelationItemIds: string[] = [];

const jsonResponse = (status: number, json: unknown) =>
  new Response(JSON.stringify(json), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const parsed = new URL(url);
  if (parsed.origin !== 'https://stub.supabase.test') {
    return originalFetch(input, init);
  }

  if (parsed.pathname === '/rest/v1/master_products') {
    const acceptHeader =
      init?.headers && !Array.isArray(init.headers)
        ? String(
            (init.headers as Record<string, string>)['Accept'] ??
              (init.headers as Record<string, string>)['accept'] ??
              ''
          )
        : '';
    const idFilter = parsed.searchParams.get('id');
    const slugFilter = parsed.searchParams.get('slug');
    const wanted = slugFilter?.startsWith('eq.')
      ? [slugFilter.slice(3)]
      : slugFilter?.startsWith('in.(')
        ? slugFilter
            .slice(4, -1)
            .split(',')
            .map((s) => s.replace(/^"|"$/g, ''))
        : null;
    let matched = masterRows;
    if (idFilter?.startsWith('eq.')) {
      const targetId = idFilter.slice(3);
      matched = matched.filter((row) => row.id === targetId);
    }
    if (wanted) {
      matched = matched.filter((row) => wanted.includes(row.slug));
    }
    if (acceptHeader.includes('application/vnd.pgrst.object+json')) {
      return jsonResponse(200, matched[0] ?? null);
    }
    const offsetParam = Number(parsed.searchParams.get('offset') ?? '0');
    const rangeHeader =
      init?.headers instanceof Headers
        ? (init.headers.get('range') ?? '')
        : init?.headers && !Array.isArray(init.headers)
          ? String(
              (init.headers as Record<string, string>)['Range'] ??
                (init.headers as Record<string, string>)['range'] ??
                ''
            )
          : '';
    const rangeStart = rangeHeader.includes('-')
      ? Number(rangeHeader.split('-')[0])
      : 0;
    const effectiveOffset = Math.max(
      Number.isFinite(offsetParam) ? offsetParam : 0,
      Number.isFinite(rangeStart) ? rangeStart : 0
    );
    return jsonResponse(
      200,
      effectiveOffset > 0 ? matched.slice(effectiveOffset) : matched
    );
  }

  if (parsed.pathname === '/rest/v1/merchants') {
    const idFilter = parsed.searchParams.get('id');
    const slugFilter = parsed.searchParams.get('slug');
    if (idFilter?.startsWith('eq.')) {
      const target = idFilter.slice(3);
      return jsonResponse(
        200,
        merchantRows.filter((m) => m.id === target)
      );
    }
    if (slugFilter?.startsWith('eq.')) {
      const target = slugFilter.slice(3);
      return jsonResponse(
        200,
        merchantRows.filter((m) => m.slug === target)
      );
    }
    return jsonResponse(200, merchantRows);
  }

  if (parsed.pathname === '/rest/v1/reviews') {
    return jsonResponse(200, reviewNoiseRows);
  }

  if (parsed.pathname === '/rest/v1/place_details') {
    const masterIdFilter = parsed.searchParams.get('master_id');
    const requestedMasterId = masterIdFilter?.startsWith('eq.')
      ? masterIdFilter.slice(3)
      : '';
    if (failPlaceDetailQueries) {
      failedPlaceDetailMasterIds.push(requestedMasterId);
      return jsonResponse(500, { message: 'place_details unavailable' });
    }
    const acceptHeader =
      init?.headers && !Array.isArray(init.headers)
        ? String(
            (init.headers as Record<string, string>)['Accept'] ??
              (init.headers as Record<string, string>)['accept'] ??
              ''
          )
        : '';
    const matched = masterIdFilter?.startsWith('eq.')
      ? placeDetailRows.filter((row) => row.master_id === requestedMasterId)
      : placeDetailRows;
    if (acceptHeader.includes('application/vnd.pgrst.object+json')) {
      return jsonResponse(200, matched[0] ?? null);
    }
    return jsonResponse(200, matched);
  }

  if (parsed.pathname === '/rest/v1/rpc/get_item_relations') {
    let bodyObj: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      try {
        bodyObj = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        bodyObj = {};
      }
    }
    const itemId =
      typeof bodyObj.p_item_id === 'string' ? bodyObj.p_item_id : '';
    if (failItemRelationQueries) {
      failedItemRelationItemIds.push(itemId);
      return jsonResponse(500, { message: 'item_relations rpc failed' });
    }
    return jsonResponse(
      200,
      itemRelationsByItemId.get(itemId) ?? { forward: [], reverse: [] }
    );
  }

  return jsonResponse(200, []);
}) as typeof fetch;

let seq = 0;
function makePhone(slug: string, overrides: Partial<Row> = {}): Row {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    slug,
    name: `Phone ${slug}`,
    brand: 'TestBrand',
    model: slug,
    status: 'published',
    category_id: null,
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    expert_rating: 8.4,
    total_reviews: 42,
    authentic_review_count: 42,
    min_price: 15_000_000,
    max_price: 18_000_000,
    merchant_count: 3,
    expert_criteria_scores: {
      screen: 8.5,
      performance: 9.0,
      camera: 8.0,
      battery: 8.2,
      value: 7.8,
    },
    criteria_scores: {},
    metadata: { category_slug: 'smartphones' },
    specifications: { chip: 'Snapdragon 8' },
    key_specs: { ram: '12GB' },
    thumbnail: null,
    images: [],
    ...overrides,
  };
}

function withPollutedObjectPrototype<T>(fn: () => Promise<T>): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = ['__polluted_guard__', 'screen', 'camera', 'get', 'set'];
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    originals.set(key, Object.getOwnPropertyDescriptor(proto, key));
  }
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = 'POLLUTED';
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(proto, '__polluted_guard__', desc);
  Object.defineProperty(proto, 'screen', {
    ...desc,
    value: 999,
  });
  Object.defineProperty(proto, 'camera', {
    ...desc,
    value: 999,
  });

  return fn().finally(() => {
    for (const [key, orig] of originals.entries()) {
      if (orig) {
        Object.defineProperty(proto, key, orig);
      } else {
        delete proto[key];
      }
    }
  });
}

async function run() {
  const [versusMod, markdownMod, ogMod] = await Promise.all([
    import('../versus/route'),
    import('../markdown/route'),
    import('../og/route'),
  ]);

  // -------------------------------------------------------------------------
  // 1. Next.js 16 App Router export hygiene (zero new non-route named exports)
  // -------------------------------------------------------------------------
  assert.deepEqual(
    Object.keys(versusMod).sort(),
    ['GET', 'OPTIONS', 'parseVersusQueryParams', 'revalidate'],
    'versus/route.ts must not add new non-route named exports'
  );
  assert.equal(versusMod.revalidate, 300);

  assert.deepEqual(
    Object.keys(markdownMod).sort(),
    ['GET', 'OPTIONS'],
    'markdown/route.ts must export ONLY valid Next.js route handlers'
  );

  assert.deepEqual(
    Object.keys(ogMod).sort(),
    [
      'GET',
      'OPTIONS',
      'defaultResolveComboTruthCard',
      'defaultResolveProductTruthCard',
      'defaultResolveVersusTruthCard',
      'handleOgTruthCardRequest',
      'ogTruthCardRateLimiter',
      'runtime',
    ],
    'og/route.ts must not add new non-route named exports'
  );
  assert.equal(ogMod.runtime, 'nodejs');

  // -------------------------------------------------------------------------
  // 2. OPTIONS handlers preserve 204 + CORS headers
  // -------------------------------------------------------------------------
  for (const [label, handler] of [
    ['versus', versusMod.OPTIONS],
    ['markdown', markdownMod.OPTIONS],
    ['og', ogMod.OPTIONS],
  ] as const) {
    const res = await handler();
    assert.equal(res.status, 204, `${label} OPTIONS must return 204`);
    assert.equal(
      res.headers.get('access-control-allow-origin'),
      '*',
      `${label} OPTIONS must include CORS header`
    );
  }

  // -------------------------------------------------------------------------
  // 3. versus/route.ts adversarial guard tests
  // -------------------------------------------------------------------------
  {
    // Invalid / prototype-pollution / lone-surrogate pairs -> 400 + no-store
    const badQueries = [
      '',
      '?pair=only-one-slug',
      '?pair=__proto__-vs-constructor',
      '?slugA=prototype&slugB=constructor',
      '?pair=alpha-phone\uD800-vs-beta-phone',
      '?slugA=alpha-phone&slugB=beta\uDC00',
    ];
    for (const q of badQueries) {
      const req = new NextRequest(`https://rate.vn/api/v1/rate/versus${q}`);
      const res = await versusMod.GET(req);
      assert.equal(res.status, 400, `versus should reject ${q} with 400`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }

    // Valid pair with lone surrogates in catalog data, adversarial persona/weights,
    // and Object.prototype pollution
    masterRows = [
      makePhone('guard-phone-a', {
        name: 'Guard Phone A\uD800 Pro',
        brand: 'Brand\uDC00A',
        key_specs: {
          ram: '16GB\uD800',
          __proto__: { polluted: true },
          constructor: 'bad',
        },
        specifications: {
          display: 'OLED\uD83D 120Hz',
          prototype: 'bad',
        },
        min_price: 20_000_000,
      }),
      makePhone('guard-phone-b', {
        name: 'Guard Phone B\uD800 Lite',
        brand: 'BrandB',
        min_price: 20_000_000,
        rating_score: 4.5,
        user_rating_weighted: 4.5,
      }),
    ];

    await withPollutedObjectPrototype(async () => {
      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/versus?pair=guard-phone-a-vs-guard-phone-b&persona=__proto__&w_screen=-0&w_performance=NaN&w_camera=Infinity&w_battery=-10&w_value=500'
      );
      const res = await versusMod.GET(req);
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=300, stale-while-revalidate=600'
      );
      const text = await res.text();
      assert.equal(
        HAS_LONE_SURROGATE_RE.test(text),
        false,
        'versus JSON must not contain lone UTF-16 surrogates'
      );
      const body = JSON.parse(text) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.persona, 'balanced');
      const weights = body.weights as Record<string, number>;
      assert.equal(Object.is(weights.screen, -0), false);
      assert.equal(Number.isFinite(weights.value), true);
      const prodA = body.product_a as Record<string, unknown>;
      assert.equal(prodA.name, 'Guard Phone A Pro');
      assert.equal(prodA.brand, 'BrandA');
      const keySpecs = prodA.key_specs as Record<string, unknown>;
      assert.equal(keySpecs.ram, '16GB');
      assert.equal(Object.hasOwn(keySpecs, 'constructor'), false);
      const specs = prodA.specifications as Record<string, unknown>;
      assert.equal(Object.hasOwn(specs, 'prototype'), false);
    });
  }

  // -------------------------------------------------------------------------
  // 4. markdown/route.ts adversarial guard tests
  // -------------------------------------------------------------------------
  {
    const badMarkdownQueries = [
      '',
      '?path=/__proto__',
      '?path=/constructor/prototype',
      '?path=/smartphones/guard-phone-a\uD800',
      '?path=/compare/guard-phone-a\uDC00-vs-guard-phone-b',
      '?path=/api/v1/rate/versus',
    ];
    for (const q of badMarkdownQueries) {
      const req = new NextRequest(`https://rate.vn/api/v1/rate/markdown${q}`);
      const res = await markdownMod.GET(req);
      assert.equal(res.status, 400, `markdown should reject ${q} with 400`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex');
    }

    // Static route with prototype-pollution locale and lone-surrogate locale
    await withPollutedObjectPrototype(async () => {
      for (const badLocale of ['__proto__', 'constructor', 'en\uD800']) {
        const req = new NextRequest(
          `https://rate.vn/api/v1/rate/markdown?path=/compare&locale=${badLocale}`
        );
        const res = await markdownMod.GET(req);
        assert.equal(res.status, 200);
        assert.equal(
          res.headers.get('content-type'),
          'text/markdown; charset=utf-8'
        );
        const tokens = Number(res.headers.get('x-markdown-tokens'));
        assert.ok(Number.isFinite(tokens) && tokens >= 1);
        const md = await res.text();
        assert.equal(HAS_LONE_SURROGATE_RE.test(md), false);
        assert.equal(
          /\d+(?:[.,]\d+)?\s*\/\s*10\b/.test(md),
          false,
          'markdown output must adhere to 5-star policy (zero /10)'
        );
      }
    });

    // Leaderboard markdown with adversarial cat & criterion + 5-star policy
    {
      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/leaderboard&cat=__proto__&criterion=camera\uD800&locale=en'
      );
      const res = await markdownMod.GET(req);
      assert.equal(res.status, 200);
      const md = await res.text();
      assert.equal(HAS_LONE_SURROGATE_RE.test(md), false);
      assert.equal(
        /\d+(?:[.,]\d+)?\s*\/\s*10\b/.test(md),
        false,
        'leaderboard markdown must not display /10 ratings'
      );
    }

    // Deals markdown forwards validated cat and platform filters and falls back safely to "all"
    {
      const filteredReq = new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/deals&cat=LAPTOPS&platform=SHOPEE&locale=en'
      );
      const filteredRes = await markdownMod.GET(filteredReq);
      assert.equal(filteredRes.status, 200);
      assert.equal(
        filteredRes.headers.get('content-type'),
        'text/markdown; charset=utf-8'
      );
      const filteredMd = await filteredRes.text();
      assert.equal(HAS_LONE_SURROGATE_RE.test(filteredMd), false);
      assert.ok(
        filteredMd.includes('- Category Filter: laptops'),
        'deals markdown must forward validated cat filter'
      );
      assert.ok(
        filteredMd.includes('- Platform Filter: shopee'),
        'deals markdown must forward validated platform filter'
      );
      assert.equal(
        /\d+(?:[.,]\d+)?\s*\/\s*10\b/.test(filteredMd),
        false,
        'deals markdown must not display /10 ratings'
      );

      for (const adversarialDealsQuery of [
        'path=/deals&cat=__proto__&platform=constructor&locale=en',
        'path=/deals&cat=invalid-category&platform=unknown-mall&locale=en',
        'path=/deals&cat=laptops\uD800&platform=shopee\uDC00&locale=en',
        `path=/deals&cat=${'a'.repeat(65)}&platform=${'b'.repeat(65)}&locale=en`,
      ]) {
        const advReq = new NextRequest(
          `https://rate.vn/api/v1/rate/markdown?${adversarialDealsQuery}`
        );
        const advRes = await markdownMod.GET(advReq);
        assert.equal(advRes.status, 200);
        const advMd = await advRes.text();
        assert.equal(HAS_LONE_SURROGATE_RE.test(advMd), false);
        assert.ok(
          advMd.includes('- Category Filter: all'),
          `adversarial deals query (${adversarialDealsQuery}) must fall back to Category Filter: all`
        );
        assert.ok(
          advMd.includes('- Platform Filter: all'),
          `adversarial deals query (${adversarialDealsQuery}) must fall back to Platform Filter: all`
        );
      }

      for (const controlCharDealsQuery of [
        'path=/deals&cat=laptops%0d%0a&platform=shopee%00&locale=en',
        'path=/deals&cat=lap%00tops&platform=sho%00pee&locale=en',
      ]) {
        const ctrlReq = new NextRequest(
          `https://rate.vn/api/v1/rate/markdown?${controlCharDealsQuery}`
        );
        const ctrlRes = await markdownMod.GET(ctrlReq);
        assert.equal(
          ctrlRes.status,
          400,
          `control-char deals query (${controlCharDealsQuery}) must fail fast with 400 INVALID_QUERY`
        );
        assert.equal(ctrlRes.headers.get('cache-control'), 'no-store');
        assert.equal(ctrlRes.headers.get('x-content-type-options'), 'nosniff');
        assert.deepEqual(await ctrlRes.json(), {
          ok: false,
          code: 'INVALID_QUERY',
          error: 'Invalid request query',
        });
      }

      // Repeated cat params use first value; non-retail canonical slugs short-circuit safely to 0 deals.
      {
        const repeatedReq = new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/deals&cat=laptops&cat=smartphones&locale=en'
        );
        const repeatedRes = await markdownMod.GET(repeatedReq);
        assert.equal(repeatedRes.status, 200);
        const repeatedMd = await repeatedRes.text();
        assert.ok(repeatedMd.includes('- Category Filter: laptops'));

        const placeCatReq = new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/deals&cat=restaurants&locale=en'
        );
        const placeCatRes = await markdownMod.GET(placeCatReq);
        assert.equal(placeCatRes.status, 200);
        const placeCatMd = await placeCatRes.text();
        assert.ok(placeCatMd.includes('- Category Filter: restaurants'));
        assert.ok(placeCatMd.includes('- Genuine Deals Found: 0'));
      }

      // Parity guard: proxy /deals forwarding accepts every platform in SUPPORTED_PLATFORM_SLUGS.
      for (const platformSlug of SUPPORTED_PLATFORM_SLUGS) {
        const res = localeProxy(
          new NextRequest(
            `https://rate.vn/deals?platform=${encodeURIComponent(platformSlug)}`,
            {
              headers: {
                host: 'rate.vn',
                'x-forwarded-proto': 'https',
                accept: 'text/markdown',
              },
            }
          )
        );
        assert.equal(
          res.headers.get('x-middleware-rewrite'),
          `https://rate.vn/api/v1/rate/markdown?path=%2Fdeals&locale=vi&platform=${platformSlug}`,
          `proxy must forward supported platform "${platformSlug}" on /deals`
        );
      }
    }

    // Versus markdown route preserves 5-star policy and strips lone surrogates
    {
      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/compare/guard-phone-a-vs-guard-phone-b&locale=en'
      );
      const res = await markdownMod.GET(req);
      assert.equal(res.status, 200);
      const md = await res.text();
      assert.equal(HAS_LONE_SURROGATE_RE.test(md), false);
      assert.equal(
        /\d+(?:[.,]\d+)?\s*\/\s*10\b/.test(md),
        false,
        'versus markdown must not display /10 ratings'
      );
    }

    // Place detail route wires place_details + get_item_relations into Markdown Truth Card without retail boilerplate
    {
      const cafeItemId = '11111111-1111-4111-8111-111111111999';
      const cafeRow = makePhone('guard-cafe-q1', {
        name: 'Guard Cafe Le Loi',
        brand: 'Independent',
        entity_type: 'place',
        item_id: cafeItemId,
        min_price: 45_000,
        max_price: 85_000,
        merchant_count: 0,
        metadata: { category_slug: 'cafes' },
        specifications: {
          category_slug: 'cafes',
          custom_fields: {
            has_wifi: true,
            has_power_outlets: true,
          },
        },
        key_specs: null,
      });
      masterRows = [...masterRows, cafeRow];
      placeDetailRows.push({
        master_id: cafeRow.id,
        place_key: 'guard-cafe-q1',
        branch_group_key: 'guard-cafe',
        address: '123 Le Loi, Ben Thanh Ward',
        province_code: 'hcm',
        district_code: 'q1',
        geo_lat: 10.772109,
        geo_lng: 106.698278,
        geohash7: 'w3gv420',
        price_min: 45_000,
        price_max: 85_000,
        price_tier: '$$',
        price_unit: 'vnd_per_person',
        opening_hours: '07:00 - 22:00',
        phone: '+84 28 3823 6688',
        website: 'https://guardcafe.example.com/',
        cuisine: null,
        star_rating: null,
        overture_confidence: 0.9,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-10T00:00:00.000Z',
      });
      itemRelationsByItemId.set(cafeItemId, {
        forward: [
          {
            relation_type: 'part_of_chain',
            role_label: 'Chain',
            item: {
              id: '22222222-2222-4222-8222-222222222999',
              slug: 'guard-coffee-chain',
              name: 'Guard Coffee Chain',
              category_slug: 'chains',
              entity_type: 'organization',
            },
          },
        ],
        reverse: [],
      });

      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/cafes/guard-cafe-q1&locale=en'
      );
      const res = await markdownMod.GET(req);
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('content-type'),
        'text/markdown; charset=utf-8'
      );
      assert.equal(
        res.headers.get('x-robots-tag'),
        'noindex',
        'direct /api/v1/rate/markdown hits must emit X-Robots-Tag: noindex'
      );
      const md = await res.text();
      assert.equal(HAS_LONE_SURROGATE_RE.test(md), false);
      assert.equal(
        md.includes('\u2014') || md.includes('\u2013'),
        false,
        'place markdown must not contain em/en dashes'
      );
      assert.equal(
        /\d+(?:[.,]\d+)?\s*\/\s*10\b/.test(
          md.replace(/https?:\/\/[^\s)]+/g, '')
        ),
        false,
        'place markdown must strictly use 5-star scale'
      );
      assert.ok(md.includes('## Location & Local Business Truth'));
      assert.ok(
        md.includes(
          '- Chain: [Guard Coffee Chain](https://rate.vn/chains/guard-coffee-chain)'
        ),
        'place markdown route must wire getCachedItemRelations into Chain line'
      );
      assert.equal(
        md.includes('- Brand: Independent'),
        false,
        'Independent brand must be suppressed when chain relation exists'
      );
      assert.ok(md.includes('- Street Address: 123 Le Loi, Ben Thanh Ward'));
      assert.ok(md.includes('- District: District 1'));
      assert.ok(md.includes('- City / Province: Ho Chi Minh City'));
      assert.ok(md.includes('- Phone: +84 28 3823 6688'));
      assert.ok(md.includes('- Website: https://guardcafe.example.com/'));
      assert.ok(md.includes('- Opening Hours: 07:00 - 22:00'));
      assert.ok(md.includes('- Price Tier: $$'));
      assert.equal(md.includes('Brand: N/A'), false);
      assert.equal(md.includes('Sale State:'), false);
      assert.equal(md.includes('## Price Truth & Verified Offers'), false);

      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=300, stale-while-revalidate=3600',
        'healthy place markdown response must remain cacheable'
      );

      // Genuine absence (no place_details row & empty relations, zero errors) stays cacheable
      const sparseCafeRow = makePhone('guard-cafe-sparse', {
        name: 'Guard Cafe Sparse',
        brand: null,
        entity_type: 'place',
        item_id: '33333333-3333-4333-8333-333333333888',
        min_price: null,
        max_price: null,
        merchant_count: 0,
        metadata: { category_slug: 'cafes' },
        specifications: { category_slug: 'cafes' },
        key_specs: null,
      });
      masterRows = [...masterRows, sparseCafeRow];
      const sparseRes = await markdownMod.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/cafes/guard-cafe-sparse&locale=en'
        )
      );
      assert.equal(sparseRes.status, 200);
      assert.equal(
        sparseRes.headers.get('cache-control'),
        'public, s-maxage=300, stale-while-revalidate=3600',
        'successful place lookup with genuine absence must remain cacheable'
      );

      // Graceful fallback when place_details and get_item_relations return 500 errors
      const degradedItemId = '33333333-3333-4333-8333-333333333999';
      const fallbackCafeRow = makePhone('guard-cafe-degraded', {
        name: 'Guard Cafe Degraded',
        brand: null,
        entity_type: 'place',
        item_id: degradedItemId,
        min_price: null,
        max_price: null,
        merchant_count: 0,
        metadata: { category_slug: 'cafes' },
        specifications: { category_slug: 'cafes' },
        key_specs: null,
      });
      masterRows = [...masterRows, fallbackCafeRow];
      failedPlaceDetailMasterIds.length = 0;
      failedItemRelationItemIds.length = 0;
      failPlaceDetailQueries = true;
      failItemRelationQueries = true;
      try {
        const degradedRes = await markdownMod.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/cafes/guard-cafe-degraded&locale=en'
          )
        );
        assert.deepEqual(
          failedPlaceDetailMasterIds,
          [fallbackCafeRow.id],
          'degraded place test must actually hit place_details with the fixture master_id and receive 500'
        );
        assert.deepEqual(
          failedItemRelationItemIds,
          [degradedItemId],
          'degraded place test must actually hit get_item_relations with the fixture item_id and receive 500'
        );
        assert.equal(
          degradedRes.status,
          200,
          'place markdown route must degrade gracefully when place_details/item_relations fail'
        );
        assert.equal(
          degradedRes.headers.get('cache-control'),
          'no-store',
          'failed place enrichment must mark the degraded 200 response as no-store'
        );
        const degradedMd = await degradedRes.text();
        assert.ok(degradedMd.includes('## Ratings (5-Star Scale)'));
        assert.equal(degradedMd.includes('Brand: N/A'), false);
      } finally {
        failPlaceDetailQueries = false;
        failItemRelationQueries = false;
      }

      // Single enrichment failure (place_details 500 only) must also return no-store
      // and must not cache the query error as a missing row.
      failedPlaceDetailMasterIds.length = 0;
      failPlaceDetailQueries = true;
      try {
        const placeDetailOnlyFailRes = await markdownMod.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/cafes/guard-cafe-degraded&locale=en'
          )
        );
        assert.deepEqual(failedPlaceDetailMasterIds, [fallbackCafeRow.id]);
        assert.equal(placeDetailOnlyFailRes.status, 200);
        assert.equal(
          placeDetailOnlyFailRes.headers.get('cache-control'),
          'no-store',
          'place_details failure alone must mark response no-store'
        );
      } finally {
        failPlaceDetailQueries = false;
      }

      // Prototype pollution immunity: polluted Object.prototype.entity_type / item_id
      // must not misclassify a retail product as a place
      const proto = Object.prototype as Record<string, unknown>;
      const prevEntityDesc = Object.getOwnPropertyDescriptor(
        proto,
        'entity_type'
      );
      const prevItemIdDesc = Object.getOwnPropertyDescriptor(proto, 'item_id');
      try {
        proto.entity_type = 'place';
        proto.item_id = cafeItemId;
        const retailRes = await markdownMod.GET(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/smartphones/guard-phone-a&locale=en'
          )
        );
        assert.equal(retailRes.status, 200);
        const retailMd = await retailRes.text();
        assert.ok(retailMd.includes('Brand: BrandA'));
        assert.ok(retailMd.includes('Sale State:'));
        assert.equal(
          retailMd.includes('## Location & Local Business Truth'),
          false
        );
      } finally {
        if (prevEntityDesc) {
          Object.defineProperty(proto, 'entity_type', prevEntityDesc);
        } else {
          delete proto.entity_type;
        }
        if (prevItemIdDesc) {
          Object.defineProperty(proto, 'item_id', prevItemIdDesc);
        } else {
          delete proto.item_id;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. og/route.ts adversarial guard tests
  // -------------------------------------------------------------------------
  {
    const freshLimiter = () =>
      new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 100,
        maxBuckets: 100,
      });

    // Invalid queries, prototype-pollution slugs, lone surrogates -> 400
    const badOgQueries = [
      '',
      '?type=product&slug=__proto__',
      '?type=product&slug=constructor',
      '?type=product&slug=guard-phone-a\uD800',
      '?type=versus&versus=__proto__-vs-constructor',
    ];
    for (const q of badOgQueries) {
      const req = new NextRequest(`https://rate.vn/api/v1/rate/og${q}`);
      const res = await ogMod.handleOgTruthCardRequest(req, {
        resolveProduct: async () => null,
        resolveVersus: async () => null,
        resolveDeals: async () => ({
          type: 'deals',
          genuineDealCount: 0,
          fakeSaleTrapCount: 0,
          totalOffersAnalyzed: 0,
          totalClustersAnalyzed: 0,
          topDeals: [],
        }),
        rateLimiter: freshLimiter(),
      });
      assert.equal(res.status, 400, `og should reject ${q} with 400`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    }

    // Revoked Proxy passed as resolvers falls back cleanly (no uncaught TypeError)
    {
      type ResolversArg = NonNullable<
        Parameters<typeof ogMod.handleOgTruthCardRequest>[1]
      >;
      const revoked = Proxy.revocable({} as unknown as ResolversArg, {});
      revoked.revoke();
      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=product&slug=guard-phone-a&locale=en'
      );
      const res = await ogMod.handleOgTruthCardRequest(req, revoked.proxy);
      assert.equal(res.status, 200);
      const contentType = res.headers.get('content-type') ?? '';
      assert.ok(
        contentType.startsWith('image/'),
        `expected image/* response, got ${contentType}`
      );
      const bodyBytes = await res.arrayBuffer();
      assert.ok(bodyBytes.byteLength > 0);
      if (contentType.includes('svg')) {
        const svg = new TextDecoder().decode(bodyBytes);
        assert.equal(HAS_LONE_SURROGATE_RE.test(svg), false);
        assert.equal(
          /\d+(?:[.,]\d+)?\s*\/\s*10\b/.test(svg),
          false,
          'OG SVG must adhere to 5-star policy (zero /10)'
        );
      }
    }

    // defaultResolveProductTruthCard sanitizes lone surrogates & handles polluted prototype
    await withPollutedObjectPrototype(async () => {
      const card = await ogMod.defaultResolveProductTruthCard(
        'guard-phone-a\uD800',
        null,
        'en\uDC00'
      );
      assert.ok(card, 'product truth card should resolve');
      assert.equal(card.name, 'Guard Phone A Pro');
      assert.equal(card.brand, 'BrandA');
      assert.equal(HAS_LONE_SURROGATE_RE.test(card.name), false);
      assert.equal(Object.is(card.minPriceVnd, -0), false);
      assert.equal(Object.is(card.savingsPct, -0), false);
    });

    // defaultResolveVersusTruthCard with sparse pair wrapped in createHoleWatch
    {
      const watch = createHoleWatch();
      const sparsePair = new Array<string>(10_000_000);
      sparsePair[0] = 'guard-phone-a';
      sparsePair[5_000_000] = 'guard-phone-b';
      const trackedPair = watch.track(sparsePair) as unknown as readonly [
        string,
        string,
      ];
      const card = await ogMod.defaultResolveVersusTruthCard(trackedPair, 'en');
      watch.assertNoHoleScan();
      assert.ok(card, 'versus truth card should resolve from sparse pair');
      assert.equal(card.type, 'versus');
      assert.equal(HAS_LONE_SURROGATE_RE.test(card.itemA.name), false);
      assert.equal(HAS_LONE_SURROGATE_RE.test(card.itemB.name), false);
      assert.equal(
        card.scoreDelta === null ||
          !HAS_LONE_SURROGATE_RE.test(card.scoreDelta),
        true
      );
    }
  }

  console.warn('versus-markdown-og-guards.test.ts passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
