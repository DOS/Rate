import assert from 'node:assert/strict';
import {
  detectAccessoryOrJunk,
  evaluateExtensionPriceVerdict,
} from '../extension';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 130 to 130 of the former core-rate-architecture.test.ts, from "Every verdict names its text with a message key and the values the" to "Every verdict names its text with a message key and the values the".
async function runPart15() {
  console.log('🧪 Rate.vn Core Architecture suite: sections 130 to 130');
  await installCssStub();

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  // 130. Every verdict names its text with a message key and the values the
  // Vietnamese text interpolates, so the extension can show it in its own
  // language (DOS/Rate#1326).
  {
    const mkOffer1326 = (id: string, price: number) =>
      ({
        id,
        platform: 'shopee',
        url: 'https://example.test/1326/' + id,
        price_current: price,
        price_original: null,
        merchant: {
          id: 'm-' + id,
          name: 'Shop ' + id,
          risk_score: 5,
          is_official: true,
        },
      }) as never;
    const offers1326 = [
      mkOffer1326('a', 20_000_000),
      mkOffer1326('b', 21_000_000),
      mkOffer1326('c', 22_000_000),
    ];
    const judge1326 = (
      overrides: Partial<Parameters<typeof evaluateExtensionPriceVerdict>[0]>
    ) =>
      evaluateExtensionPriceVerdict({
        isAccessory: false,
        accessoryReason: null,
        isAmbiguousVariant: false,
        observedPrice: null,
        observedOriginalPrice: null,
        offers: offers1326,
        priceHistory: null,
        ...overrides,
      });
    const vnd1326 = (n: number) => `${n.toLocaleString('vi-VN')} ₫`;

    const fair = judge1326({ observedPrice: 21_200_000 });
    assert.equal(fair.verdict, 'fair_market_price');
    assert.equal(fair.messageKey, 'fair_market');
    assert.deepEqual(fair.messageParams, {
      effectivePrice: 21_200_000,
      marketMedianPrice: 21_000_000,
    });
    assert.equal(fair.badgeLabel, 'Giá Chuẩn Thị Trường');
    assert.ok(fair.explanation.includes(vnd1326(21_200_000)));

    const deal = judge1326({ observedPrice: 20_000_000 });
    assert.equal(deal.verdict, 'genuine_deal');
    assert.equal(deal.messageKey, 'genuine_deal');
    assert.deepEqual(deal.messageParams, {
      effectivePrice: 20_000_000,
      marketMedianPrice: 21_000_000,
    });

    const above = judge1326({ observedPrice: 23_000_000 });
    assert.equal(above.verdict, 'above_market');
    assert.equal(above.messageKey, 'above_market');
    assert.deepEqual(above.messageParams, {
      effectivePrice: 23_000_000,
      marketMedianPrice: 21_000_000,
      vsMarketMedianPct: 9.5,
    });
    assert.equal(above.badgeLabel, 'Cao hơn thị trường +9,5%');

    const fake = judge1326({
      observedPrice: 21_500_000,
      observedOriginalPrice: 26_000_000,
    });
    assert.equal(fake.verdict, 'inflated_fake_sale');
    assert.equal(fake.messageKey, 'fake_discount');
    assert.deepEqual(fake.messageParams, {
      originalPrice: 26_000_000,
      claimedDiscountPct: 17.3,
      effectivePrice: 21_500_000,
      marketMedianPrice: 21_000_000,
      histMax: 22_000_000,
    });
    assert.ok(fake.explanation.includes('(-17,3%)'));

    const noHistory = judge1326({ observedPrice: 21_000_000, offers: [] });
    assert.equal(noHistory.messageKey, 'insufficient_history');
    assert.deepEqual(noHistory.messageParams, {});
    assert.equal(noHistory.badgeLabel, 'Chưa đủ lịch sử giá');

    const ambiguous = judge1326({
      observedPrice: 21_000_000,
      isAmbiguousVariant: true,
    });
    assert.equal(ambiguous.messageKey, 'ambiguous_variant');
    assert.deepEqual(ambiguous.messageParams, {});

    const bait = judge1326({ observedPrice: 5_000_000 });
    assert.equal(bait.implausiblyLow, true);
    assert.equal(bait.messageKey, 'implausibly_low');
    assert.deepEqual(bait.messageParams, {
      observedPrice: 5_000_000,
      marketMedianPrice: 21_000_000,
    });

    const accessory = judge1326({ isAccessory: true });
    assert.equal(accessory.messageKey, 'accessory');
    assert.deepEqual(accessory.messageParams, {});

    const keywordGate = detectAccessoryOrJunk({
      title: 'Ốp lưng silicon chống sốc cho iPhone 16 Pro Max',
      price: 89_000,
    });
    assert.deepEqual(keywordGate.message, {
      messageKey: 'accessory_keyword',
      messageParams: { keyword: 'ốp lưng' },
    });
    const keywordVerdict = judge1326({
      isAccessory: true,
      accessoryReason: keywordGate.reason,
      accessoryMessage: keywordGate.message,
    });
    assert.equal(keywordVerdict.explanation, keywordGate.reason);
    assert.equal(keywordVerdict.messageKey, 'accessory_keyword');
    assert.deepEqual(keywordVerdict.messageParams, { keyword: 'ốp lưng' });

    const floorGate = detectAccessoryOrJunk({
      title: 'Điện thoại Apple iPhone 16 128GB',
      price: 50_000,
    });
    assert.equal(floorGate.isAccessory, true);
    assert.equal(floorGate.message?.messageKey, 'accessory_price_floor');
    const floorParams = floorGate.message?.messageParams ?? {};
    assert.equal(floorParams.observedPrice, 50_000);
    assert.equal(typeof floorParams.minimumPrice, 'number');
    assert.ok(
      floorGate.reason?.includes(vnd1326(floorParams.minimumPrice as number))
    );

    // A free-text reason has no key: clients show the server's text.
    const freeText = judge1326({
      isAccessory: true,
      accessoryReason: 'Lý do khác.',
    });
    assert.equal(freeText.explanation, 'Lý do khác.');
    assert.equal(freeText.messageKey, undefined);
    assert.equal(freeText.messageParams, undefined);

    assert.deepEqual(
      detectAccessoryOrJunk({
        title: 'Điện thoại Apple iPhone 16 128GB Chính hãng VN/A',
        price: 21_990_000,
      }).message,
      null
    );

    console.log(
      '  ✅ [130] Verdict message keys and params for the extension (#1326) passed'
    );
  }

  // Versus and deals offer a persona only where its criterion has a real
  // score; with none, every persona would rank like the default
  // (DOS/Rate#1556).
  {
    const { availableDealPersonas } =
      await import('../../../components/deals/DealFinderWorkspace');
    const { versusAvailablePersonas } =
      await import('../../../components/compare/VersusInteractiveScoreboard');
    const phone = (slug: string, criteria?: Record<string, number>) =>
      ({
        id: slug,
        slug,
        name: slug,
        brand: 'E2E',
        min_price: 10_000_000,
        user_rating_weighted: 4.5,
        metadata: { category_slug: 'smartphones' },
        expert_criteria_scores: criteria ?? null,
      }) as unknown as import('../../../lib/rate-api').MasterProduct;
    assert.deepEqual(availableDealPersonas([phone('a'), phone('b')], 'all'), [
      'default',
    ]);
    assert.deepEqual(
      availableDealPersonas([phone('a'), phone('b', { camera: 9 })], 'all'),
      ['default', 'photography']
    );
    assert.deepEqual(
      availableDealPersonas([phone('b', { camera: 9 })], 'earbuds'),
      ['default']
    );
    assert.deepEqual(versusAvailablePersonas([]), []);
    const cameraOnly = versusAvailablePersonas(['camera']);
    assert.ok(cameraOnly.includes('default'));
    assert.ok(cameraOnly.includes('photography'));
    assert.ok(!cameraOnly.includes('gaming'));
    assert.ok(!cameraOnly.includes('endurance'));
    console.log('  ✅ Personas need a scored criterion (#1556) passed');
  }

  // Product page pros and cons block from rate.product_points (DOS/Rate#1624).
  {
    const { runProductPointsDisplaySuite } =
      await import('../../../lib/__tests__/product-points-display.test');
    await runProductPointsDisplaySuite();
  }

  // DOS/Rate#1850: All 12 Wave 1-3 retail platforms across web URL parser, lookup candidate IDs, OpenAPI, and SQL-safe crowd ingest boundary
  {
    const {
      EXTENSION_CAPABILITY_MATRIX,
      buildCandidateExternalItemIds,
      detectPlatformFromInput,
      ingestExtensionCrowdSignal,
    } = await import('../extension');
    const { SUPPORTED_PLATFORM_SLUGS } = await import('../api-handler');
    const { extractProductKeywordFromUrl, parseEcommerceUrlOrQuery } =
      await import('../../../lib/rate-domain-core');

    const wave1To3Cases = [
      {
        platform: 'dienmayxanh' as const,
        pdpUrl: 'https://www.dienmayxanh.com/dtdd/iphone-16-pro-max-256gb',
        nonPdpUrl: 'https://www.dienmayxanh.com/dtdd',
        expectedSlug: 'iphone-16-pro-max-256gb',
        expectedPrefixedId: 'dmx-iphone-16-pro-max-256gb',
      },
      {
        platform: 'topzone' as const,
        pdpUrl: 'https://www.topzone.vn/iphone/iphone-16-pro-max-256gb',
        nonPdpUrl: 'https://www.topzone.vn/iphone',
        expectedSlug: 'iphone-16-pro-max-256gb',
        expectedPrefixedId: 'tz-iphone-16-pro-max-256gb',
      },
      {
        platform: 'gearvn' as const,
        pdpUrl: 'https://gearvn.com/products/laptop-asus-rog-strix-g16',
        nonPdpUrl: 'https://gearvn.com/collections/laptop-gaming',
        expectedSlug: 'laptop-asus-rog-strix-g16',
        expectedPrefixedId: 'gearvn-laptop-asus-rog-strix-g16',
      },
      {
        platform: 'nguyenkim' as const,
        pdpUrl: 'https://www.nguyenkim.com/dien-thoai-iphone-16-pro-max.html',
        nonPdpUrl: 'https://www.nguyenkim.com/dien-thoai.c',
        expectedSlug: 'dien-thoai-iphone-16-pro-max',
        expectedPrefixedId: 'nk-dien-thoai-iphone-16-pro-max',
      },
      {
        platform: 'shopdunk' as const,
        pdpUrl: 'https://shopdunk.com/iphone-16-pro-max-256gb',
        nonPdpUrl: 'https://shopdunk.com/iphone',
        expectedSlug: 'iphone-16-pro-max-256gb',
        expectedPrefixedId: 'shopdunk-iphone-16-pro-max-256gb',
      },
      {
        platform: 'hacom' as const,
        pdpUrl: 'https://hacom.vn/laptop-apple-macbook-air-m3-256gb',
        nonPdpUrl: 'https://hacom.vn/laptop-gaming-do-hoa',
        expectedSlug: 'laptop-apple-macbook-air-m3-256gb',
        expectedPrefixedId: 'hacom-laptop-apple-macbook-air-m3-256gb',
      },
      {
        platform: 'clickbuy' as const,
        pdpUrl: 'https://clickbuy.com.vn/iphone-16-pro-max-256gb',
        nonPdpUrl: 'https://clickbuy.com.vn/sua-chua',
        expectedSlug: 'iphone-16-pro-max-256gb',
        expectedPrefixedId: 'cb-iphone-16-pro-max-256gb',
      },
      {
        platform: 'viettelstore' as const,
        pdpUrl:
          'https://viettelstore.vn/dien-thoai/iphone-16-pro-max-pid341920.html',
        nonPdpUrl: 'https://viettelstore.vn/ket-qua-tim-kiem.html',
        expectedSlug: 'iphone-16-pro-max-pid341920',
        expectedPrefixedId: 'vts-iphone-16-pro-max-pid341920',
      },
      {
        platform: 'pico' as const,
        pdpUrl: 'https://pico.vn/45678-dien-thoai-iphone-16-pro-max.html',
        nonPdpUrl: 'https://pico.vn/dien-thoai',
        expectedSlug: '45678-dien-thoai-iphone-16-pro-max',
        expectedPrefixedId: 'pico-45678-dien-thoai-iphone-16-pro-max',
      },
      {
        platform: 'mediamart' as const,
        pdpUrl: 'https://mediamart.vn/smartphones/iphone-16-pro-max-256gb',
        nonPdpUrl: 'https://mediamart.vn/smartphones',
        expectedSlug: 'iphone-16-pro-max-256gb',
        expectedPrefixedId: 'mm-iphone-16-pro-max-256gb',
      },
      {
        platform: 'memoryzone' as const,
        pdpUrl:
          'https://memoryzone.com.vn/products/laptop-apple-macbook-air-m3',
        nonPdpUrl: 'https://memoryzone.com.vn/collections/laptop',
        expectedSlug: 'laptop-apple-macbook-air-m3',
        expectedPrefixedId: 'mz-laptop-apple-macbook-air-m3',
      },
      {
        platform: 'anphatpc' as const,
        pdpUrl:
          'https://www.anphatpc.com.vn/laptop-apple-macbook-air-13.6-inch-m3_id49201.html',
        nonPdpUrl:
          'https://www.anphatpc.com.vn/may-tinh-xach-tay-laptop_dm1005.html',
        expectedSlug: 'laptop-apple-macbook-air-13.6-inch-m3_id49201',
        expectedPrefixedId:
          'ap-laptop-apple-macbook-air-13_2e6-inch-m3_5fid49201',
      },
    ];

    assert.equal(SUPPORTED_PLATFORM_SLUGS.size, 22);

    let rpcInvoked = false;
    const fakeRateClient = {
      rpc: async () => {
        rpcInvoked = true;
        return { data: null, error: null };
      },
    };

    for (const tc of wave1To3Cases) {
      assert.ok(SUPPORTED_PLATFORM_SLUGS.has(tc.platform), tc.platform);
      const cap = EXTENSION_CAPABILITY_MATRIX[tc.platform];
      assert.ok(cap, tc.platform);
      assert.equal(cap.lookup, true, tc.platform);
      assert.equal(cap.exactItemMatch, true, tc.platform);
      assert.equal(cap.crossCatalogMatch, true, tc.platform);
      assert.equal(cap.crowdVerifyQueue, false, tc.platform);

      assert.equal(detectPlatformFromInput(null, tc.pdpUrl), tc.platform);
      assert.equal(detectPlatformFromInput(tc.platform, null), tc.platform);

      const parsedPdp = parseEcommerceUrlOrQuery(tc.pdpUrl);
      assert.equal(parsedPdp.isUrl, true, tc.pdpUrl);
      assert.equal(parsedPdp.platform, tc.platform, tc.pdpUrl);
      assert.equal(parsedPdp.platformItemId, tc.expectedSlug, tc.pdpUrl);

      const parsedNonPdp = parseEcommerceUrlOrQuery(tc.nonPdpUrl);
      assert.equal(parsedNonPdp.isUrl, true, tc.nonPdpUrl);
      assert.equal(parsedNonPdp.platform, tc.platform, tc.nonPdpUrl);
      assert.equal(parsedNonPdp.platformItemId, null, tc.nonPdpUrl);

      const kw = extractProductKeywordFromUrl(tc.pdpUrl);
      assert.ok(kw.length >= 4, `${tc.platform} keyword: "${kw}"`);

      const candidateIds = buildCandidateExternalItemIds({
        externalId: tc.expectedSlug,
        platform: tc.platform,
      });
      assert.ok(
        candidateIds.includes(tc.expectedPrefixedId),
        `${tc.platform} candidates ${JSON.stringify(candidateIds)} missing ${tc.expectedPrefixedId}`
      );

      // Crowd ingest must stop cleanly at capability gate without calling PostgreSQL RPC
      const ingestRes = await ingestExtensionCrowdSignal({
        platform: tc.platform,
        externalItemId: tc.expectedSlug,
        url: tc.pdpUrl,
        title: 'Apple iPhone 16 Pro Max 256GB',
        price: 29_990_000,
        userConsentOptIn: true,
        rateClient: fakeRateClient,
      });
      assert.equal(ingestRes.accepted, false, tc.platform);
      assert.equal(
        ingestRes.jobState,
        'platform_worker_pending_phase_5_1',
        tc.platform
      );
    }
    assert.equal(
      rpcInvoked,
      false,
      'Wave 1-3 crowd ingest must never call enqueue_crowd_verify_signal before DOS-Me migration'
    );

    // Legacy compatibility: older extension clients sending platform=tgdd on topzone.vn / dienmayxanh.com upgrade cleanly
    assert.equal(
      detectPlatformFromInput(
        'tgdd',
        'https://www.topzone.vn/iphone/iphone-16-pro-max'
      ),
      'topzone'
    );
    assert.equal(
      detectPlatformFromInput(
        'tgdd',
        'https://www.dienmayxanh.com/dtdd/iphone-16-pro-max'
      ),
      'dienmayxanh'
    );
    assert.ok(
      buildCandidateExternalItemIds({
        externalId: 'iphone-16-pro-max',
        platform: 'topzone',
      }).includes('tgdd-iphone-16-pro-max')
    );
    assert.ok(
      buildCandidateExternalItemIds({
        externalId: 'iphone-16-pro-max',
        platform: 'dienmayxanh',
      }).includes('tgdd-iphone-16-pro-max')
    );
    assert.equal(
      parseEcommerceUrlOrQuery(
        'https://www.anphatpc.com.vn/apple-ipad-11-inch-ipad-wi-fi-128gb-blue-md4a4za/a.html'
      ).platformItemId,
      'ap-apple-ipad-11-inch-ipad-wi-fi-128gb-blue-md4a4za_2fa'
    );
    assert.ok(
      extractProductKeywordFromUrl(
        'https://www.anphatpc.com.vn/apple-ipad-11-inch-ipad-wi-fi-128gb-blue-md4a4za/a.html'
      ).includes('ipad')
    );
    assert.equal(
      parseEcommerceUrlOrQuery(
        'https://mediamart.vn/tu-van-tieu-dung/top-5-iphone-16'
      ).platformItemId,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery('https://hacom.vn/laptop-asus').platformItemId,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery('https://clickbuy.com.vn/dien-thoai-iphone')
        .platformItemId,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery(
        'https://viettelstore.vn/chuyen-muc-tin/iphone-16'
      ).platformItemId,
      null
    );
    assert.equal(
      extractProductKeywordFromUrl(
        'https://viettelstore.vn/dtdd/apple/iphone-16'
      ),
      ''
    );
    assert.ok(
      extractProductKeywordFromUrl(
        'https://viettelstore.vn/dien-thoai/iphone-16-256gb-pid339615.html'
      ).includes('iphone 16')
    );
    assert.equal(
      parseEcommerceUrlOrQuery('https://hacom.vn/laptop-asus-vivobook')
        .platformItemId,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery(
        'https://hacom.vn/laptop-asus-vivobook-x1407ca-ly008w-ltau1066'
      ).platformItemId,
      'laptop-asus-vivobook-x1407ca-ly008w-ltau1066'
    );
    assert.equal(
      parseEcommerceUrlOrQuery(
        'https://www.anphatpc.com.vn/iphone-16-pro-max_id49201.html'
      ).platformItemId,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery(`https://hacom.vn/${'a'.repeat(121)}`)
        .platformItemId,
      null,
      'web HACOM slug bound must match extension 120-char bound'
    );

    // Legacy tgdd- input on topzone/dienmayxanh generates canonical tz-/dmx- first
    const tzFromLegacy = buildCandidateExternalItemIds({
      externalId: 'tgdd-iphone-16-pro-max',
      platform: 'topzone',
    });
    assert.ok(
      tzFromLegacy.includes('tz-iphone-16-pro-max') &&
        tzFromLegacy.indexOf('tz-iphone-16-pro-max') <
          tzFromLegacy.indexOf('tgdd-iphone-16-pro-max'),
      'canonical tz- candidate must precede legacy tgdd- fallback'
    );

    // Cross-platform guard: a TGDD row (`platform = tgdd`, `tgdd-iphone-16-pro-max`)
    // must NEVER match a TopZone URL, and canonical `tz-` beats same-platform `tgdd-`
    const { inspectProductOrShopUrl, lookupExtensionProduct: lookupExt1850 } =
      await import('../index');
    const origFetch1850 = globalThis.fetch;
    try {
      const tzMaster = {
        id: 'master-tz-1850',
        slug: 'apple-iphone-16-pro-max-256gb-tz',
        brand: 'Apple',
        name: 'Apple iPhone 16 Pro Max 256GB',
        model: 'iPhone 16 Pro Max',
        status: 'published',
        min_price: 29_990_000,
        max_price: 30_990_000,
        merchant_count: 1,
        criteria_scores: {},
        key_specs: {},
        specifications: {},
        spec_provenance: {},
      };
      const tgddWrongMaster = {
        ...tzMaster,
        id: 'master-tgdd-wrong-1850',
        slug: 'wrong-tgdd-cluster-1850',
        name: 'Wrong TGDD Cluster',
      };
      let scenario: 'cross_platform_only' | 'both_same_platform' =
        'cross_platform_only';
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const reqUrl = decodeURIComponent(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        );
        const json1850 = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        if (
          reqUrl.includes('/rest/v1/products') &&
          reqUrl.includes('platform_item_id=in.')
        ) {
          const allRows =
            scenario === 'cross_platform_only'
              ? [
                  {
                    id: 'prod-tgdd-only',
                    cluster_id: tgddWrongMaster.id,
                    merchant_id: 'merch-tgdd',
                    platform: 'tgdd',
                    platform_item_id: 'tgdd-iphone-16-pro-max',
                  },
                ]
              : [
                  {
                    id: 'prod-tz-legacy',
                    cluster_id: tgddWrongMaster.id,
                    merchant_id: 'merch-tz',
                    platform: 'topzone',
                    platform_item_id: 'tgdd-iphone-16-pro-max',
                  },
                  {
                    id: 'prod-tz-canonical',
                    cluster_id: tzMaster.id,
                    merchant_id: 'merch-tz',
                    platform: 'topzone',
                    platform_item_id: 'tz-iphone-16-pro-max',
                  },
                ];
          const filtered = reqUrl.includes('platform=eq.topzone')
            ? allRows.filter((r) => r.platform === 'topzone')
            : allRows;
          return json1850(filtered);
        }
        if (reqUrl.includes(`/rest/v1/master_products`)) {
          if (reqUrl.includes(`id=eq.${tzMaster.id}`))
            return json1850(tzMaster);
          if (reqUrl.includes(`id=eq.${tgddWrongMaster.id}`)) {
            return json1850(tgddWrongMaster);
          }
          return json1850([]);
        }
        if (reqUrl.includes('/rest/v1/merchants')) {
          return json1850([
            {
              id: 'merch-tz',
              platform: 'topzone',
              platform_shop_id: 'tz-mwg-vn',
              name: 'TopZone',
              slug: 'topzone',
              is_official: true,
              metadata: {},
            },
          ]);
        }
        return json1850([]);
      }) as typeof fetch;

      const crossInspected = await inspectProductOrShopUrl(
        'https://www.topzone.vn/iphone/iphone-16-pro-max'
      );
      assert.notEqual(
        crossInspected.masterProduct?.id,
        tgddWrongMaster.id,
        'TopZone URL inspection must never match a TGDD listing row'
      );
      const crossExt = await lookupExt1850({
        platform: 'topzone',
        url: 'https://www.topzone.vn/iphone/iphone-16-pro-max',
        title: 'Unknown Nonmatching Title',
        mode: 'pill',
      });
      assert.notEqual(
        crossExt.masterProduct?.id,
        tgddWrongMaster.id,
        'TopZone extension lookup must never match a TGDD listing row'
      );

      scenario = 'both_same_platform';
      const sameInspected = await inspectProductOrShopUrl(
        'https://www.topzone.vn/iphone/iphone-16-pro-max'
      );
      assert.equal(
        sameInspected.masterProduct?.id,
        tzMaster.id,
        'Canonical tz- listing must take precedence over legacy tgdd- fallback on TopZone'
      );
      const sameExt = await lookupExt1850({
        platform: 'topzone',
        url: 'https://www.topzone.vn/iphone/iphone-16-pro-max',
        title: 'Unknown Nonmatching Title',
        mode: 'pill',
      });
      assert.equal(
        sameExt.masterProduct?.id,
        tzMaster.id,
        'Extension lookup must prefer canonical tz- listing over legacy tgdd- fallback'
      );
    } finally {
      globalThis.fetch = origFetch1850;
    }

    console.log(
      '  ✅ DOS/Rate#1850 Wave 1-3 12 retail platforms web & API parity passed'
    );
  }

  console.log('🎉 Core Architecture suite passed: sections 130 to 130');
}

runPart15();
