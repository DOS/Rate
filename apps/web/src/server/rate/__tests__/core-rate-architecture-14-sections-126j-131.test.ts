import assert from 'node:assert/strict';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 126j to 131 of the former core-rate-architecture.test.ts, from "View offers select threat_source and read merchants.metadata (#1108)" to "Header and footer links prefetch on intent, not on sight (#1330)".
async function runPart14() {
  console.log('🧪 Rate Core Architecture suite: sections 126j to 131');
  await installCssStub();

  // 8. DESIGN.md v2.0 & Unprefixed Locale Routing (localePrefix: "never") + Live Middleware Regression Suite
  const fs = require('node:fs') as typeof import('node:fs');

  const path = require('node:path') as typeof import('node:path');

  const repoRoot = path.resolve(__dirname, '../../../../../..');

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  // -------------------------------------------------------------------------
  // 126j. View offers select threat_source and strictly gate DOSafe provenance (#1108, #4817)
  // -------------------------------------------------------------------------
  {
    const {
      getMasterProductOffers,
      getMasterProductOffersBatch,
      mapTrustViewRowToMerchantOffer,
    } = await import('@/lib/rate-api');

    const viewMerchant = (extra: Record<string, unknown>) =>
      mapTrustViewRowToMerchantOffer({
        id: 'o',
        merchant_id: 'm',
        platform: 'shopee',
        title: 't',
        price_current: 1_000_000,
        url: 'https://shopee.vn/p',
        review_risk_score: 0,
        review_risk_breakdown: {},
        ...extra,
      } as never).merchant;
    // Strict DOSafe provenance gate (#4817): non-empty threat_source is required.
    assert.equal(
      viewMerchant({ dosafe_risk_score: 0, threat_source: 'dosafe' })
        .dosafe_risk_score,
      0
    );
    assert.equal(
      viewMerchant({ dosafe_risk_score: 0, threat_source: 'dosafe' })
        .risk_score,
      15
    );
    assert.equal(
      viewMerchant({ dosafe_risk_score: 35, threat_source: 'dosafe' })
        .dosafe_risk_score,
      35
    );
    assert.equal(
      viewMerchant({ dosafe_risk_score: 60, threat_source: 'dosafe' })
        .risk_score,
      60
    );
    assert.equal(
      viewMerchant({ dosafe_risk_score: 250, threat_source: 'dosafe' })
        .dosafe_risk_score,
      100
    );
    // Without non-empty threat_source, view scores are rejected (no stale risk_score leak).
    assert.equal(
      viewMerchant({ dosafe_risk_score: 35 }).dosafe_risk_score,
      null
    );
    assert.equal(
      viewMerchant({ dosafe_risk_score: 0, threat_source: '' })
        .dosafe_risk_score,
      null
    );
    assert.equal(
      viewMerchant({ dosafe_risk_score: 0, threat_source: '   ' })
        .dosafe_risk_score,
      null
    );
    assert.equal(
      viewMerchant({ dosafe_risk_score: 0, threat_source: null })
        .dosafe_risk_score,
      null
    );

    const viewRow1108 = (
      id: string,
      merchantId: string,
      dosafe: number,
      threatSource: string | null = null
    ) => ({
      id,
      cluster_id: 'master-1108',
      merchant_id: merchantId,
      platform: 'shopee',
      title: 't',
      price_current: 1_000_000,
      url: 'https://shopee.vn/p',
      threat_risk_score: dosafe,
      threat_source: threatSource,
      dosafe_risk_score: dosafe,
      review_risk_score: 42,
      review_risk_breakdown: { total_reviews: 3 },
    });
    const viewSelects1108: string[] = [];
    const merchantQueries1108: string[] = [];
    const json1108 = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      );
      if (url.pathname.endsWith('/v_products_with_merchant_trust')) {
        viewSelects1108.push(url.searchParams.get('select') ?? '');
        return json1108(
          Number(url.searchParams.get('offset') ?? 0) > 0
            ? []
            : [
                viewRow1108('o1', 'm-meta', 0, null),
                viewRow1108('o2', 'm-scored', 35, 'dosafe'),
              ]
        );
      }
      if (url.pathname.endsWith('/merchants')) {
        const select = url.searchParams.get('select') ?? '';
        merchantQueries1108.push(`${select} | ${url.searchParams.get('id')}`);
        assert.equal(
          select.includes('dosafe_risk_score'),
          false,
          'sellerExtrasForTrustViewRows must never read metadata->dosafe_risk_score (#4817)'
        );
        return json1108([
          {
            id: 'm-meta',
            follower_count: 900,
            metadata: {
              dosafe_risk_score: 32,
              algorithm_meta: { algo: 'merchant_dual_risk_v2' },
              reason_codes: ['ELEVATED_FAKE_SALE_RATIO'],
              fake_sale_ratio_pct: 53.3,
            },
          },
          {
            id: 'm-scored',
            follower_count: 450,
            metadata: {},
          },
        ]);
      }
      return json1108([]);
    }) as typeof fetch;

    const offers1108 = await getMasterProductOffers('master-1108');
    const batch1108 = await getMasterProductOffersBatch(['master-1108']);
    for (const offers of [offers1108, batch1108.get('master-1108') ?? []]) {
      assert.deepEqual(
        offers.map((o) => [
          o.id,
          o.merchant.dosafe_risk_score,
          o.merchant.pricing_risk_score,
        ]),
        [
          ['o1', null, 32],
          ['o2', 35, null],
        ]
      );
      // Follower counts are plumbed for ALL trust-view sellers (including scored sellers, #4818).
      assert.equal(offers[0]?.merchant.follower_count, 900);
      assert.equal(offers[1]?.merchant.follower_count, 450);
    }
    // Without threat_source every view 0 would read as missing (#1099).
    assert.ok(viewSelects1108.length > 0);
    for (const select of viewSelects1108) {
      assert.ok(
        select
          .split(',')
          .map((c) => c.trim())
          .includes('threat_source'),
        `TRUST_VIEW_SELECT must include threat_source: ${select}`
      );
    }
    // Extras read fetches id, follower_count, metadata for pricing_risk parity (#4817)
    // without ever selecting metadata->dosafe_risk_score as DOSafe risk.
    assert.deepEqual(merchantQueries1108, [
      'id,follower_count,metadata | in.(m-meta,m-scored)',
      'id,follower_count,metadata | in.(m-meta,m-scored)',
    ]);

    // An unscored seller reads follower_count only (never metadata->dosafe_risk_score);
    // a row with no seller is not read.
    const unscoredRow1108 = {
      ...viewRow1108('o3', 'm-new', 0, null),
      review_risk_score: 0,
      review_risk_breakdown: {},
    };
    const noSellerRow1108 = {
      ...viewRow1108('o4', '', 0, null),
      merchant_id: '',
    };
    const selectsUnscored: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      );
      if (url.pathname.endsWith('/v_products_with_merchant_trust')) {
        return json1108(
          Number(url.searchParams.get('offset') ?? 0) > 0
            ? []
            : [unscoredRow1108, noSellerRow1108]
        );
      }
      if (url.pathname.endsWith('/merchants')) {
        const select = url.searchParams.get('select') ?? '';
        selectsUnscored.push(`${select} | ${url.searchParams.get('id')}`);
        return json1108([
          {
            id: 'm-new',
            follower_count: 60000,
          },
        ]);
      }
      return json1108([]);
    }) as typeof fetch;
    const unscoredOffers = await getMasterProductOffers('master-1108');
    assert.deepEqual(
      unscoredOffers.map((o) => [
        o.id,
        o.merchant.dosafe_risk_score,
        o.merchant.review_risk_score,
        o.merchant.follower_count,
      ]),
      [
        ['o3', null, 10, 60000],
        ['o4', null, 42, 0],
      ]
    );
    assert.deepEqual(selectsUnscored, [
      'id,follower_count,metadata | in.(m-new)',
    ]);

    console.log(
      '  ✅ [126j/135] View offers select threat_source and strictly gate DOSafe provenance (#1108, #4817) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126k. Batch offers read availability; radar and best offer skip sold-out
  // listings; stock 0 is not sold out (#1170, #1171, #1174)
  // -------------------------------------------------------------------------
  {
    const {
      RateDataUnavailableError,
      getMasterProductOffers,
      getMasterProductOffersBatch,
    } = await import('@/lib/rate-api');
    const { computeCrossPlatformDealRadarFromData } =
      await import('@/server/rate/deals');
    const { selectBestOfferFromListings } =
      await import('@/server/rate/api-handler');

    const origFetch1170 = globalThis.fetch;
    const json1170 = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const viewRow1170 = (id: string, clusterId: string, price: number) => ({
      id,
      cluster_id: clusterId,
      merchant_id: `m-${id}`,
      platform: 'shopee',
      title: 't',
      price_current: price,
      stock: 0,
      url: 'https://shopee.vn/p',
      threat_risk_score: 5,
      threat_source: 'dosafe',
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 3 },
    });
    const availabilityReads1170: string[] = [];
    const mockOffers1170 = (opts: {
      viewFails?: boolean;
      availabilityFails?: boolean;
    }) => {
      availabilityReads1170.length = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        );
        const firstPage = Number(url.searchParams.get('offset') ?? 0) === 0;
        if (url.pathname.endsWith('/v_products_with_merchant_trust')) {
          if (opts.viewFails) return json1170({ message: 'view down' }, 500);
          return json1170(
            firstPage
              ? [
                  viewRow1170('a-sold', 'master-a', 2_694_000),
                  viewRow1170('a-in', 'master-a', 3_140_000),
                  viewRow1170('b-new', 'master-b', 5_000_000),
                ]
              : []
          );
        }
        if (url.pathname.endsWith('/products')) {
          const select = url.searchParams.get('select') ?? '';
          if (select === 'id,availability,last_crawled_at') {
            if (firstPage) {
              availabilityReads1170.push(
                url.searchParams.get('cluster_id') ?? ''
              );
            }
            if (opts.availabilityFails) {
              return json1170(
                { message: 'column products.availability does not exist' },
                400
              );
            }
            return json1170(
              firstPage
                ? [
                    { id: 'a-sold', availability: 'out_of_stock' },
                    { id: 'a-in', availability: 'in_stock' },
                    { id: 'b-new', availability: null },
                  ]
                : []
            );
          }
          // The offer fallback when the trust view fails.
          return json1170(
            firstPage
              ? [
                  {
                    id: 'a-sold',
                    cluster_id: 'master-a',
                    platform: 'fptshop',
                    title: 't',
                    price_current: 2_694_000,
                    stock: 0,
                    url: 'https://fptshop.com.vn/p',
                    merchants: { id: 'm-1', name: 'FPT Shop' },
                  },
                ]
              : []
          );
        }
        return json1170([]);
      }) as typeof fetch;
    };

    // The batch read attaches availability per chunk, like the single read.
    mockOffers1170({});
    const batch1170 = await getMasterProductOffersBatch([
      'master-a',
      'master-b',
    ]);
    assert.deepEqual(availabilityReads1170, ['in.(master-a,master-b)']);
    assert.deepEqual(
      (batch1170.get('master-a') ?? []).map((o) => [o.id, o.availability]),
      [
        ['a-sold', 'out_of_stock'],
        ['a-in', 'in_stock'],
      ]
    );
    assert.deepEqual(
      (batch1170.get('master-b') ?? []).map((o) => [o.id, o.availability]),
      [['b-new', null]]
    );
    // Fail-closed DOSafe provenance gate (#4817): when v_products_with_merchant_trust
    // returns 500, both single and batch offer reads MUST throw RateDataUnavailableError
    // instead of silently falling back to products without threat_source.
    mockOffers1170({ viewFails: true });
    await assert.rejects(
      () => getMasterProductOffers('master-a'),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    await assert.rejects(
      () => getMasterProductOffersBatch(['master-a']),
      (err: unknown) => err instanceof RateDataUnavailableError
    );

    // No missing-column fallback: a failed availability read fails the
    // offer read, single and batch (#1174).
    mockOffers1170({ viewFails: false, availabilityFails: true });
    await assert.rejects(
      () => getMasterProductOffers('master-a'),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    await assert.rejects(
      () => getMasterProductOffersBatch(['master-a']),
      (err: unknown) => err instanceof RateDataUnavailableError
    );

    // The radar never cites a sold-out or discontinued listing (#1170).
    const radarMaster1170 = {
      id: 'master-a',
      slug: 'samsung-galaxy-buds3-pro',
      name: 'Samsung Galaxy Buds3 Pro',
      brand: 'Samsung',
      min_price: 3_140_000,
      max_price: 3_690_000,
    } as unknown as Parameters<
      typeof computeCrossPlatformDealRadarFromData
    >[0][number]['master'];
    const radarOffer1170 = (
      id: string,
      platform: string,
      price: number,
      availability: string | null
    ) =>
      ({
        id,
        platform,
        title: `Offer ${id}`,
        price_current: price,
        price_original: 4_490_000,
        stock: 0,
        url: `https://example.com/${id}`,
        availability,
        merchant: {
          id: `m-${id}`,
          name: `Merchant ${id}`,
          platform,
          is_official: true,
          risk_score: 5,
        },
      }) as never;
    const radar1170 = computeCrossPlatformDealRadarFromData(
      [
        {
          master: radarMaster1170,
          offers: [
            radarOffer1170('fpt-sold', 'fptshop', 2_694_000, 'out_of_stock'),
            radarOffer1170('fpt-gone', 'fptshop', 3_032_000, 'discontinued'),
            radarOffer1170('tgdd', 'tgdd', 3_140_000, 'in_stock'),
            radarOffer1170('cps', 'cellphones', 3_690_000, null),
          ],
        },
      ],
      { categorySlug: 'all', limit: 10 }
    );
    const radarText1170 = JSON.stringify(radar1170);
    assert.ok(radar1170.priceSpreadLeaders.length > 0, radarText1170);
    assert.ok(!radarText1170.includes('fpt-sold'), radarText1170);
    assert.ok(!radarText1170.includes('fpt-gone'), radarText1170);
    assert.ok(!radarText1170.includes('2694000'), radarText1170);
    assert.equal(radar1170.totalOffersAnalyzed, 2);

    // stock 0 means "no count read", not sold out; availability decides (#1171).
    const best1171 = selectBestOfferFromListings([
      {
        id: 'fpt-sold',
        title: 'Buds3 Pro',
        price_current: 2_694_000,
        stock: 0,
        availability: 'out_of_stock',
        url: 'https://fptshop.com.vn/p',
        platform: 'fptshop',
      },
      {
        id: 'fpt-gone',
        title: 'Buds3 Pro',
        price_current: 3_032_000,
        availability: 'discontinued',
        url: 'https://fptshop.com.vn/q',
        platform: 'fptshop',
      },
      {
        id: 'tgdd',
        title: 'Buds3 Pro',
        price_current: 3_140_000,
        stock: 0,
        availability: 'in_stock',
        url: 'https://www.thegioididong.com/p',
        platform: 'tgdd',
      },
      {
        id: 'cps',
        title: 'Buds3 Pro',
        price_current: 3_690_000,
        stock: 0,
        url: 'https://cellphones.com.vn/p',
        platform: 'cellphones',
      },
    ] as unknown as Parameters<typeof selectBestOfferFromListings>[0]);
    assert.equal(best1171.bestOffer?.id, 'tgdd');
    assert.equal(best1171.bestOffer?.price, 3_140_000);
    assert.deepEqual(best1171.offerPlatforms, ['tgdd', 'cellphones']);
    // An unknown availability with stock 0 is still buyable.
    const unknown1171 = selectBestOfferFromListings([
      {
        id: 'only',
        title: 'Buds3 Pro',
        price_current: 3_140_000,
        stock: 0,
        url: 'https://www.thegioididong.com/p',
        platform: 'tgdd',
      },
    ] as unknown as Parameters<typeof selectBestOfferFromListings>[0]);
    assert.equal(unknown1171.bestOffer?.id, 'only');
    globalThis.fetch = origFetch1170;

    console.log(
      '  ✅ [126k/135] Batch offer availability, sold-out radar and best offer, stock 0 (#1170, #1171, #1174) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 126l. Extension verdict, cheaper-elsewhere and fallback match skip
  // sold-out listings (#1177)
  // -------------------------------------------------------------------------
  {
    const { evaluateExtensionPriceVerdict, lookupExtensionProduct } =
      await import('@/server/rate/extension');

    const offer1177 = (
      id: string,
      price: number,
      availability: string | null
    ) =>
      ({
        id,
        platform: 'shopee',
        url: `https://shopee.vn/i.1177.${id}`,
        price_current: price,
        price_original: null,
        availability,
        merchant: {
          id: `m-${id}`,
          name: `Shop ${id}`,
          risk_score: 5,
          is_official: true,
        },
      }) as never;
    const offers1177 = [
      offer1177('fpt-sold', 2_694_000, 'out_of_stock'),
      offer1177('fpt-gone', 3_032_000, 'discontinued'),
      offer1177('tgdd', 3_140_000, 'in_stock'),
      offer1177('cps', 3_690_000, null),
    ];
    const verdict1177 = evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 3_140_000,
      observedOriginalPrice: null,
      offers: offers1177,
      observedOfferId: 'tgdd',
      priceHistory: null,
    });
    assert.equal(verdict1177.marketMinPrice, 3_140_000);
    assert.equal(verdict1177.marketMaxPrice, 3_690_000);
    assert.equal(verdict1177.cheaperOfferCount, 0);
    assert.equal(verdict1177.maxSavingsAmount, 0);
    // A sold-out listing's own page is judged against the in-stock market.
    const ownSold1177 = evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 3_032_000,
      observedOriginalPrice: null,
      offers: offers1177,
      observedOfferId: 'fpt-gone',
      priceHistory: null,
    });
    assert.equal(ownSold1177.marketMinPrice, 3_140_000);
    assert.equal(ownSold1177.cheaperOfferCount, 0);
    assert.notEqual(ownSold1177.badgeLabel, 'Giá thấp bất thường');
    // From the dearest in-stock page, only the in-stock store is cheaper.
    const soldPage1177 = evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 3_690_000,
      observedOriginalPrice: null,
      offers: offers1177,
      observedOfferId: 'cps',
      priceHistory: null,
    });
    assert.equal(soldPage1177.cheaperOfferCount, 1);
    assert.equal(soldPage1177.maxSavingsAmount, 550_000);

    const origFetch1177 = globalThis.fetch;
    const itemIds1177: Record<string, number> = {
      'fpt-sold': 117711,
      'fpt-gone': 117712,
      tgdd: 117713,
      cps: 117714,
    };
    const viewRow1177 = (id: string, price: number) => ({
      id,
      cluster_id: 'master-1177',
      merchant_id: `m-${id}`,
      platform: 'shopee',
      title: 'Samsung Galaxy Buds3 Pro',
      price_current: price,
      stock: 0,
      url: `https://shopee.vn/product-i.1177.${itemIds1177[id]}`,
      threat_risk_score: 5,
      threat_source: 'dosafe',
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 3 },
    });
    const json1177 = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        );
        const firstPage = Number(url.searchParams.get('offset') ?? 0) === 0;
        const select = url.searchParams.get('select') ?? '';
        if (
          url.pathname.endsWith('/products') &&
          url.searchParams.has('platform_item_id')
        ) {
          return json1177([
            { cluster_id: 'master-1177', platform_item_id: '1177_117714' },
          ]);
        }
        if (
          url.pathname.endsWith('/master_products') &&
          url.searchParams.get('id') === 'eq.master-1177'
        ) {
          return json1177({
            id: 'master-1177',
            slug: 'samsung-galaxy-buds3-pro',
            name: 'Samsung Galaxy Buds3 Pro',
            brand: 'Samsung',
            model: 'Galaxy Buds3 Pro',
            images: [],
            key_specs: {},
            specifications: {},
            min_price: 3_140_000,
            max_price: 3_690_000,
            category_id: 'cat-earbuds',
          });
        }
        if (url.pathname.endsWith('/v_products_with_merchant_trust')) {
          return json1177(
            firstPage
              ? [
                  viewRow1177('fpt-sold', 2_694_000),
                  viewRow1177('fpt-gone', 3_032_000),
                  viewRow1177('tgdd', 3_140_000),
                  viewRow1177('cps', 3_690_000),
                ]
              : []
          );
        }
        if (
          url.pathname.endsWith('/products') &&
          select === 'id,availability,last_crawled_at'
        ) {
          return json1177(
            firstPage
              ? [
                  { id: 'fpt-sold', availability: 'out_of_stock' },
                  { id: 'fpt-gone', availability: 'discontinued' },
                  { id: 'tgdd', availability: 'in_stock' },
                  { id: 'cps', availability: 'in_stock' },
                ]
              : []
          );
        }
        return json1177([]);
      }) as typeof fetch;

      // On the CellphoneS listing: the sold-out FPT listings are not cheaper.
      const onCps1177 = await lookupExtensionProduct({
        platform: 'shopee',
        externalId: '1177_117714',
        mode: 'pill',
      });
      assert.equal(onCps1177.masterProduct?.id, 'master-1177');
      assert.equal(onCps1177.matchedOffer?.id, 'cps');
      assert.deepEqual(
        onCps1177.topCheaperOffers.map((o) => o.id),
        ['tgdd']
      );
      assert.equal(onCps1177.priceAssessment!.marketMinPrice, 3_140_000);

      // No listing matches: the fallback is the cheapest in-stock offer.
      const unmatched1177 = await lookupExtensionProduct({
        platform: 'shopee',
        externalId: '1177_117799',
        mode: 'pill',
      });
      assert.equal(unmatched1177.matchedOffer?.id, 'tgdd');
      assert.ok(
        unmatched1177.topCheaperOffers.every(
          (o) => o.id !== 'fpt-sold' && o.id !== 'fpt-gone'
        )
      );
    } finally {
      globalThis.fetch = origFetch1177;
    }

    console.log(
      '  ✅ [126l/135] Extension verdict, cheaper-elsewhere and fallback match skip sold-out listings (#1177) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 127. Rate Server Index & Extension Entity, Slug, and Category Bounds (#1029)
  // -------------------------------------------------------------------------
  {
    const {
      sanitizeCachedEntityId,
      sanitizeCachedProductSlug,
      sanitizeCachedCompareSlugsCsv,
      categorySlugOnly,
    } = await import('../index');
    const { isValidExternalEntityId } = await import('../extension');

    assert.equal(sanitizeCachedEntityId('0'), '');
    assert.equal(sanitizeCachedEntityId('0000'), '');
    assert.equal(sanitizeCachedEntityId('---'), '');
    assert.equal(sanitizeCachedEntityId('_._'), '');
    assert.equal(sanitizeCachedEntityId('null'), '');
    assert.equal(sanitizeCachedEntityId('undefined'), '');
    assert.equal(sanitizeCachedEntityId('NaN'), '');
    assert.equal(sanitizeCachedEntityId('none'), '');
    assert.equal(sanitizeCachedEntityId('true'), '');
    assert.equal(sanitizeCachedEntityId('false'), '');
    assert.equal(sanitizeCachedEntityId('__proto__'), '');
    assert.equal(sanitizeCachedEntityId('constructor'), '');
    assert.equal(sanitizeCachedEntityId('prototype'), '');
    assert.equal(sanitizeCachedEntityId('.lead'), '');
    assert.equal(sanitizeCachedEntityId('trail.'), '');
    assert.equal(sanitizeCachedEntityId('a..b'), '');
    assert.equal(sanitizeCachedEntityId('\u0000m-123 ', 10), 'm-123');

    assert.equal(sanitizeCachedProductSlug('0'), '');
    assert.equal(sanitizeCachedProductSlug('000'), '');
    assert.equal(sanitizeCachedProductSlug('---'), '');
    assert.equal(sanitizeCachedProductSlug('___'), '');
    assert.equal(sanitizeCachedProductSlug('null'), '');
    assert.equal(sanitizeCachedProductSlug('undefined'), '');
    assert.equal(sanitizeCachedProductSlug('nan'), '');
    assert.equal(sanitizeCachedProductSlug('none'), '');
    assert.equal(sanitizeCachedProductSlug('true'), '');
    assert.equal(sanitizeCachedProductSlug('false'), '');
    assert.equal(sanitizeCachedProductSlug('__proto__'), '');
    assert.equal(sanitizeCachedProductSlug('constructor'), '');
    assert.equal(sanitizeCachedProductSlug('prototype'), '');
    assert.equal(
      sanitizeCachedCompareSlugsCsv(
        '000,---,null,__proto__,iphone-16-pro,galaxy-s25'
      ),
      'iphone-16-pro,galaxy-s25'
    );

    assert.equal(categorySlugOnly(null), null);
    assert.equal(
      categorySlugOnly([] as unknown as Record<string, unknown>),
      null
    );
    assert.equal(categorySlugOnly({ category_slug: '---' }), null);
    assert.equal(categorySlugOnly({ category_slug: 'electronics' }), null);
    assert.deepEqual(categorySlugOnly({ category_slug: '  \u0000EARBUDS  ' }), {
      category_slug: 'earbuds',
    });

    assert.equal(isValidExternalEntityId('none'), false);
    assert.equal(isValidExternalEntityId('__proto__'), false);
    assert.equal(isValidExternalEntityId('constructor'), false);
    assert.equal(isValidExternalEntityId('prototype'), false);
    assert.equal(isValidExternalEntityId('123456789'), true);

    console.log(
      '  ✅ [127/128] Rate Server Index & Extension Entity, Slug, and Category Bounds (#1029) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 128. Hero-Products & Hero-Merchants Numeric, Category, and ID Bounds (#1033)
  // -------------------------------------------------------------------------
  {
    const { categorySlugOnly: heroCategorySlugOnly, toHeroProductSuggestions } =
      await import('../../../lib/hero-products');
    const {
      sanitizeMerchantIdentifier,
      clampScore100,
      toHeroMerchantSuggestions,
    } = await import('../../../lib/hero-merchants');

    assert.deepEqual(heroCategorySlugOnly(null), {});
    assert.deepEqual(heroCategorySlugOnly([]), {});
    assert.deepEqual(heroCategorySlugOnly({ category_slug: '---' }), {});
    assert.deepEqual(
      heroCategorySlugOnly({ category_slug: 'electronics' }),
      {}
    );
    assert.deepEqual(
      heroCategorySlugOnly({ category_slug: '  \u0000LAPTOPS  ' }),
      { category_slug: 'laptops' }
    );

    const heroProds = toHeroProductSuggestions([
      [] as unknown as import('../../../lib/hero-products').HeroProductSuggestion,
      {
        id: 'p-1',
        slug: 'macbook-pro-m4',
        name: 'MacBook Pro M4',
        brand: 'Apple',
        model: 'MacBook Pro',
        model_key: 'apple:macbook-pro:512gb',
        variant_name: '512GB',
        key_specs: [] as unknown as Record<string, string>,
        storage_gb: 512,
        images: ['https://cdn.tgdd.vn/Products/Images/44/1/macbook.jpg'],
        thumbnail: 'https://cdn.tgdd.vn/Products/Images/44/1/macbook.jpg',
        min_price: 39_990_000,
        merchant_count: 5,
        user_rating_weighted: 4.9,
        average_rating: 4.8,
        category_id: 'cat-laptops',
        metadata: { category_slug: 'non-canonical' } as never,
        specifications: { category_slug: '  LAPTOPS\u0000 ' } as never,
      },
    ]);
    assert.equal(heroProds.length, 1);
    assert.deepEqual(heroProds[0]?.key_specs, {});
    assert.deepEqual(heroProds[0]?.metadata, {});
    assert.deepEqual(heroProds[0]?.specifications, {
      category_slug: 'laptops',
    });

    assert.equal(sanitizeMerchantIdentifier('0', 128), '');
    assert.equal(sanitizeMerchantIdentifier('0000', 128), '');
    assert.equal(sanitizeMerchantIdentifier('---', 128), '');
    assert.equal(sanitizeMerchantIdentifier('null', 128), '');
    assert.equal(sanitizeMerchantIdentifier('undefined', 128), '');
    assert.equal(sanitizeMerchantIdentifier('__proto__', 128), '');
    assert.equal(sanitizeMerchantIdentifier('constructor', 128), '');
    assert.equal(sanitizeMerchantIdentifier('prototype', 128), '');
    assert.equal(sanitizeMerchantIdentifier('\u0000shop-42 ', 128), 'shop-42');

    assert.equal(clampScore100('0x50'), 0);
    assert.equal(clampScore100('0b1010'), 0);
    assert.equal(clampScore100('0o77'), 0);
    assert.equal(clampScore100('\u000088.5 '), 88.5);
    assert.equal(clampScore100('150'), 100);
    assert.equal(clampScore100('-20'), 0);

    const heroMerchants = toHeroMerchantSuggestions([
      [] as unknown as import('../../../lib/hero-merchants').HeroMerchantSuggestion,
      {
        id: '0000',
        name: 'Shop A',
        platform: 'shopee',
        platform_shop_id: '__proto__',
        is_official: true,
        trust_score: '0x50' as unknown as number,
        dosafe_risk_score: '\u000012.5' as unknown as number,
      },
    ]);
    assert.equal(heroMerchants.length, 1);
    assert.equal(heroMerchants[0]?.id, '');
    assert.equal(heroMerchants[0]?.platform_shop_id, '');
    assert.equal(heroMerchants[0]?.trust_score, 0);
    assert.equal(heroMerchants[0]?.dosafe_risk_score, 12.5);

    console.log(
      '  ✅ [128/128] Hero-Products & Hero-Merchants Numeric, Category, and ID Bounds (#1033) passed'
    );
  }

  // -------------------------------------------------------------------------
  // 129. Rate-Domain & Spec-Localizer Numeric, Key-Spec, and Sentinel Bounds (#1038)
  // -------------------------------------------------------------------------
  {
    const {
      normalizeCompareFiveStarRating,
      resolveCompareDisplaySizeInch,
      resolveCompareRamGb,
      resolveCompareStorageGb,
      resolveCompareBatteryMah,
    } = await import('../../../lib/rate-domain');
    const { localizeSpecValue } = await import('../../../lib/spec-localizer');

    assert.equal(normalizeCompareFiveStarRating('0x4'), 0);
    assert.equal(normalizeCompareFiveStarRating('0b100'), 0);
    assert.equal(normalizeCompareFiveStarRating('0o4'), 0);
    assert.equal(normalizeCompareFiveStarRating('\u00004.5 '), 4.5);

    assert.equal(
      resolveCompareDisplaySizeInch({
        screen_size_inch: '0x6' as unknown as number,
        specifications: {
          display: { size_inch: '0x6' as unknown as number },
        },
        key_specs: { screen: { bad: 1 } as unknown as string },
      }),
      null
    );
    assert.equal(
      resolveCompareDisplaySizeInch({
        screen_size_inch: '\u00006.78 ' as unknown as number,
        specifications: {},
        key_specs: {},
      }),
      6.78
    );

    assert.equal(
      resolveCompareRamGb({
        ram_gb: '0x10' as unknown as number,
        specifications: {},
        key_specs: { ram: '\u000016 GB' },
      }),
      16
    );
    assert.equal(
      resolveCompareStorageGb({
        storage_gb: '0x100' as unknown as number,
        specifications: {},
        key_specs: { storage: '\u0000512 GB' },
      }),
      512
    );
    assert.equal(
      resolveCompareBatteryMah({
        battery_mah: '0x1000' as unknown as number,
        specifications: {},
        key_specs: { battery: '\u00005000 mAh' },
      }),
      5000
    );

    assert.equal(localizeSpecValue({} as unknown as string, 'vi'), '-');
    assert.equal(localizeSpecValue([] as unknown as string, 'en'), '-');
    assert.equal(localizeSpecValue('null', 'vi'), '-');
    assert.equal(localizeSpecValue('undefined', 'en'), '-');
    assert.equal(localizeSpecValue('NaN', 'cs'), '-');
    assert.equal(localizeSpecValue('N/A', 'vi'), '-');
    assert.equal(localizeSpecValue('__proto__', 'en'), '-');
    assert.equal(localizeSpecValue('constructor', 'cs'), '-');
    assert.equal(localizeSpecValue('prototype', 'vi'), '-');
    assert.equal(
      localizeSpecValue('  OLED\u0000   120Hz  ', 'en'),
      'OLED 120Hz'
    );

    console.log(
      '  ✅ [129/129] Rate-Domain & Spec-Localizer Numeric, Key-Spec, and Sentinel Bounds (#1038) passed'
    );
  }

  // 131. Header and footer links prefetch on intent, not on sight (#1330)
  {
    const readWeb1330 = (rel: string) =>
      fs.readFileSync(path.join(repoRoot, 'apps/web/src', rel), 'utf8');
    const intentLinkSrc = readWeb1330('components/elementary/IntentLink.tsx');
    assert.ok(
      intentLinkSrc.includes('prefetch={intent ? null : false}') &&
        /onPointerEnter=/.test(intentLinkSrc) &&
        /onFocus=/.test(intentLinkSrc) &&
        /onTouchStart=/.test(intentLinkSrc),
      'IntentLink prefetches only after pointer, focus or touch intent'
    );
    for (const rel of [
      'app/[locale]/components/navbar/NavbarDarkDynamic.tsx',
      'app/[locale]/components/footer/FooterDynamic.tsx',
      'app/[locale]/components/footer-top.tsx',
    ]) {
      const src = readWeb1330(rel);
      assert.ok(
        src.includes('<IntentLink') && !/<Link[\s>]/.test(src),
        `${rel} renders every link as an IntentLink (viewport prefetch fetched each route on every page view)`
      );
    }
    console.log(
      '  ✅ [131] Header and footer links prefetch on intent, not on sight (#1330) passed'
    );
  }

  console.log('🎉 Core Architecture suite passed: sections 126j to 131');
}

runPart14();
