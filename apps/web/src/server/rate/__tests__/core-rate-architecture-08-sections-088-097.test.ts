import assert from 'node:assert/strict';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { normalizeRateLocale } from '../../../lib/rate-i18n';
import { evaluateExtensionPriceVerdict } from '../extension';
import { installCssStub } from './core-rate-architecture-helpers';

// Sections 88 to 97 of the former core-rate-architecture.test.ts, from "The review risk backfill scores sellers as the web does (#691)" to "Navigation, MerchantDirectory, Hero Suggestions & Rate i18n Bounds (#8".
async function runPart08() {
  console.log('🧪 Rate Core Architecture suite: sections 88 to 97');
  await installCssStub();

  // 8. DESIGN.md v2.0 & Unprefixed Locale Routing (localePrefix: "never") + Live Middleware Regression Suite
  const fs = require('node:fs') as typeof import('node:fs');

  const path = require('node:path') as typeof import('node:path');

  const repoRoot = path.resolve(__dirname, '../../../../../..');

  // 37. Radar is a product property: per-product signal is independent of feed truncation (#106)
  const dealsMod = require('../deals') as typeof import('../deals');

  // /api/health reads the database (#829): stub PostgREST and the public env.
  const healthMod = require('../../health') as typeof import('../../health');

  const rateApiMod829 =
    require('../../../lib/rate-api') as typeof import('../../../lib/rate-api');

  const withHealthDatabase = async <T>(
    respond: (url: string, init?: RequestInit) => Promise<Response>,
    run: () => Promise<T>
  ): Promise<T> => {
    const urlEnv = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');
    const anonEnv = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');
    const prevUrl = process.env[urlEnv];
    const prevAnon = process.env[anonEnv];
    const prevFetch = globalThis.fetch;
    process.env[urlEnv] = prevUrl || 'https://stub.supabase.test';
    process.env[anonEnv] = prevAnon || 'stub-public-token';
    healthMod.resetHealthCacheForTests();
    // The client is cached; it must not outlive the stub env and point later
    // guards at the stub host.
    rateApiMod829.resetRateClientForTests();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      respond(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
        init
      )) as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env[urlEnv];
      else process.env[urlEnv] = prevUrl;
      if (prevAnon === undefined) delete process.env[anonEnv];
      else process.env[anonEnv] = prevAnon;
      healthMod.resetHealthCacheForTests();
      rateApiMod829.resetRateClientForTests();
    }
  };

  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');

  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');

  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';

  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';

  // =========================================================================
  // 88. The review risk backfill scores sellers as the web does (#691)
  // =========================================================================
  {
    const { computeDynamicReviewRisk } = await import('@/lib/rate-api');
    // Paths in variables: the web typecheck does not compile importer sources.
    const importerRoot = '../../../../../importer/src/shopee';
    const jobModule = `${importerRoot}/jobs/backfill-review-risk`;
    const analyzerModule = `${importerRoot}/ai-review-analyzer`;
    const { scoreMerchants } = (await import(jobModule)) as {
      scoreMerchants: (...args: unknown[]) => Array<{
        risk: { risk_score: number };
      }>;
    };
    const { AiReviewAnalyzer } = (await import(analyzerModule)) as {
      AiReviewAnalyzer: new () => unknown;
    };
    const analyzer = new AiReviewAnalyzer();
    // Review shapes stored in rate.review_flags, with stars and text.
    const kinds = [
      {
        verdict: 'authentic',
        flag_category: 'authentic',
        include_in_rating: true,
      },
      {
        verdict: 'fake',
        flag_category: 'seeding_fake',
        include_in_rating: false,
      },
      {
        verdict: 'suspicious',
        flag_category: 'low_value_coin_spam',
        include_in_rating: false,
      },
      {
        verdict: 'fake',
        flag_category: 'competitor_sabotage',
        include_in_rating: false,
      },
      {
        verdict: 'fake',
        flag_category: 'review_bombing',
        include_in_rating: false,
      },
      { verdict: 'fake', flag_category: 'authentic', include_in_rating: false },
      { verdict: 'fake', flag_category: 'authentic', include_in_rating: true },
      null,
    ];
    const texts = [
      'Máy lỗi màn hình',
      '',
      'Rất không hài lòng',
      'Pin tốt, máy mượt',
    ];
    const sellers = [
      { platform: 'shopee', is_official: false, follower_count: 0 },
      { platform: 'shopee', is_official: true, follower_count: 0 },
      { platform: 'facebook', is_official: false, follower_count: 60000 },
    ];
    let seed = 7;
    const rand = (n: number) => {
      // Park-Miller: products stay below 2^53, so every value is exact.
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    for (let round = 0; round < 300; round++) {
      const seller = sellers[round % sellers.length]!;
      const count = 1 + rand(12);
      const rows = Array.from({ length: count }, (_, i) => ({
        id: `r${i}`,
        product_id: 'p',
        rating_star: 1 + rand(5),
        comment: texts[rand(texts.length)]!,
        review_flags: kinds[rand(kinds.length)] ?? null,
      }));
      const [job] = scoreMerchants(
        analyzer,
        [{ id: 'm', review_risk_score: 0, ...seller }],
        [
          {
            id: 'p',
            merchant_id: 'm',
            cluster_id: null,
            price_current: 1_000_000,
          },
        ],
        rows,
        new Map()
      );
      // The web's list mapping (getMerchantsList) of the same rows.
      const items = rows.map((r) => {
        const vf = r.review_flags;
        const verdict = vf?.verdict ?? null;
        const flag_category =
          vf?.flag_category ||
          (verdict === 'fake'
            ? 'seeding_fake'
            : verdict === 'suspicious'
              ? 'low_value_coin_spam'
              : 'authentic');
        return {
          rating_star: Number(r.rating_star || 5),
          comment: r.comment || '',
          verdict,
          flag_category,
          include_in_rating: Boolean(
            vf?.include_in_rating ??
            (flag_category === 'authentic' && verdict !== 'fake')
          ),
        };
      }) as never;
      const web = computeDynamicReviewRisk(items, {
        isOfficial: seller.is_official,
        platform: seller.platform,
        followerCount: seller.follower_count,
      });
      assert.equal(
        job!.risk.risk_score,
        web.reviewRiskScore,
        `round ${round}: backfill and web agree (#691)`
      );
    }
  }

  console.log(
    '  ✅ [88/88] The review risk backfill scores sellers as the web does (#691) passed'
  );

  // =========================================================================
  // 87. Merchant pages and offers read the persisted review risk (#684)
  // =========================================================================
  {
    const src = fs.readFileSync(
      path.join(repoRoot, 'apps/web/src/lib/rate-api.ts'),
      'utf8'
    );
    // List and profile selects; anon can read both columns (offer reads now
    // fail closed on v_products_with_merchant_trust for DOSafe provenance, #4817).
    const selects = src.match(
      /risk_score, review_risk_score, review_risk_breakdown, metadata/g
    );
    assert.equal(
      selects?.length,
      2,
      'merchant list and profile select the persisted review risk (#684, #4817)'
    );
    // The column defaults to 0 / {}: a bare 0 there must not hide a
    // metadata-only score, and a scored column wins.
    const { persistedReviewRiskOf } = await import('@/lib/rate-api');
    assert.equal(
      persistedReviewRiskOf({
        review_risk_score: 0,
        review_risk_breakdown: {},
      }),
      0,
      'never scored'
    );
    assert.equal(
      persistedReviewRiskOf({
        review_risk_score: 0,
        review_risk_breakdown: {},
        metadata: { review_risk_score: 37 },
      }),
      37,
      'metadata-only scored seller keeps its score'
    );
    assert.equal(
      persistedReviewRiskOf({
        review_risk_score: 52,
        review_risk_breakdown: { total_reviews: 9 },
        metadata: { review_risk_score: 10 },
      }),
      52,
      'column score wins'
    );
    assert.equal(
      persistedReviewRiskOf({
        review_risk_score: 0,
        review_risk_breakdown: { total_reviews: 30 },
      }),
      0,
      'a scored 0 (official store) stays 0'
    );
    // A stored score (column or metadata) is shown instead of one computed
    // from the reviews a page reads, even without a breakdown.
    const { hasStoredReviewRisk } = await import('@/lib/rate-api');
    assert.equal(
      hasStoredReviewRisk({ review_risk_score: 0, review_risk_breakdown: {} }),
      false
    );
    assert.equal(
      hasStoredReviewRisk({ review_risk_score: 25, review_risk_breakdown: {} }),
      true,
      'column score without a breakdown'
    );
    assert.equal(
      hasStoredReviewRisk({
        review_risk_score: 0,
        review_risk_breakdown: {},
        metadata: { review_risk_score: 30 },
      }),
      true,
      'metadata-only score'
    );
    assert.equal(
      hasStoredReviewRisk({
        review_risk_score: 0,
        review_risk_breakdown: { total_reviews: 3 },
      }),
      true,
      'scored 0 with a breakdown'
    );
    // Both merchant pages use it to prefer the stored score.
    assert.equal(
      (src.match(/persistedBreakdown \|\| hasStoredReviewRisk\(/g) ?? [])
        .length,
      2,
      'list and profile prefer the stored review risk (#684)'
    );
  }

  console.log(
    '  ✅ [87/87] Merchant pages read the persisted review risk (#684) passed'
  );

  // =========================================================================
  // 88. Shopper-facing messages do not shout in capitals (#706)
  // =========================================================================
  {
    // Short acronyms (ID, CPU, RAM) are fine; a run of all-caps words with a
    // longer one, or a long all-caps label before a colon, is shouting.
    // Brand names and long acronyms keep their capitals.
    const capsAllowed = new Set(['ASUS', 'LDAC', 'JSON', 'OLED', 'REST']);
    const capsRun =
      /(?<![\p{L}\p{N}])\p{Lu}{2,}(?:\s+\p{Lu}{2,})+(?![\p{L}\p{N}])/gu;
    const capsLabel = /(?<![\p{L}\p{N}])(\p{Lu}{4,})\s*:/gu;
    const isShout = (w: string) => w.length >= 4 && !capsAllowed.has(w);
    const shouts = (s: string) => {
      const text = s.replace(/\{[^}]+\}/g, '');
      return (
        (text.match(capsRun) ?? []).some((run) =>
          run.split(/\s+/).some(isShout)
        ) || [...text.matchAll(capsLabel)].some((m) => isShout(m[1]!))
      );
    };
    const offenders: string[] = [];
    const walk = (node: unknown, key: string, locale: string) => {
      if (typeof node === 'string') {
        if (shouts(node)) offenders.push(`${locale}.${key}: ${node}`);
      } else if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node))
          walk(v, key ? `${key}.${k}` : k, locale);
      }
    };
    for (const [locale, messages] of Object.entries({
      vi: viMessages,
      en: enMessages,
    })) {
      for (const [ns, node] of Object.entries(messages)) {
        if (ns !== 'developers') walk(node, ns, locale);
      }
    }
    assert.deepEqual(
      offenders,
      [],
      'shopper-facing messages must not shout in capitals (#706)'
    );
  }

  console.log(
    '  ✅ [88/88] Shopper-facing messages do not shout in capitals (#706) passed'
  );

  // =========================================================================
  // 89. Vercel installs exactly what pnpm-lock.yaml pins (#734)
  // =========================================================================
  {
    const vercel = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'vercel.json'), 'utf8')
    ) as { installCommand?: string };
    const install = vercel.installCommand ?? '';
    assert.ok(
      /\binstall\b/.test(install) &&
        install.includes('--frozen-lockfile') &&
        !install.includes('--no-frozen-lockfile'),
      `vercel.json installCommand must use --frozen-lockfile (#734), got: ${install}`
    );
  }

  console.log(
    '  ✅ [89/89] Vercel installs exactly what pnpm-lock.yaml pins (#734) passed'
  );

  // =========================================================================
  // 90. The sitemap reads through the tagged Data Cache (#742)
  // =========================================================================
  {
    const sitemapSrc = fs.readFileSync(
      path.join(repoRoot, 'apps/web/src/app/sitemap.ts'),
      'utf8'
    );
    const serverRateSrc = fs.readFileSync(
      path.join(repoRoot, 'apps/web/src/server/rate/index.ts'),
      'utf8'
    );
    assert.ok(
      sitemapSrc.includes('getCachedSitemapRows()') &&
        sitemapSrc.includes('getCachedMasterProducts(') &&
        !/\bgetSitemapRows\(/.test(sitemapSrc),
      'sitemap.ts must read through the cached, tagged helpers (#742)'
    );
    const block = serverRateSrc.slice(
      serverRateSrc.indexOf('_getCachedSitemapRowsData')
    );
    assert.ok(
      block.includes("['rate-sitemap-rows']") &&
        block.includes('RATE_CACHE_TAGS.PRODUCTS') &&
        block.includes('RATE_CACHE_TAGS.MERCHANTS') &&
        block.includes('RATE_CACHE_TAGS.CATEGORIES'),
      'sitemap rows must carry the products, merchants and categories tags (#742)'
    );
  }

  console.log(
    '  ✅ [90/90] The sitemap reads through the tagged Data Cache (#742) passed'
  );

  // =========================================================================
  // 92. A listing of a draft model gets no product and no catalogue guess (#769)
  // =========================================================================
  {
    const { lookupExtensionProduct } = await import('@/server/rate/extension');
    const { inspectProductOrShopUrl } = await import('@/lib/rate-api');
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const publishedProMax = {
      id: 'mp-769-pro-max',
      slug: 'apple-iphone-17-pro-max-256gb',
      name: 'Apple iPhone 17 Pro Max 256GB',
      brand: 'Apple',
      model: 'iPhone 17 Pro Max',
      model_key: 'apple:iphone-17-pro-max:256gb',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      min_price: 34990000,
      max_price: 36990000,
      merchant_count: 1,
      status: 'published',
      specifications: { category_slug: 'smartphones' },
      key_specs: {},
      metadata: {},
      images: [],
    };
    const draftPro = {
      ...publishedProMax,
      id: 'mp-769-draft-pro',
      slug: 'apple-iphone-17-pro-256gb',
      name: 'Apple iPhone 17 Pro 256GB',
      model: 'iPhone 17 Pro',
      status: 'draft',
    };
    const origFetch769 = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = decodeURIComponent(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        );
        if (
          url.includes('/rest/v1/products') &&
          url.includes('cluster_id=is.null')
        ) {
          return json([]);
        }
        if (
          url.includes('/rest/v1/products') &&
          url.includes('platform_item_id=in.') &&
          url.includes('769000')
        ) {
          const row = {
            id: 'offer-769',
            cluster_id: draftPro.id,
            merchant_id: 'merch-769',
            platform_item_id: '769000',
          };
          // inspect reads one row, the extension a list.
          return json(url.includes('cluster_id=not.is.null') ? [row] : row);
        }
        if (
          url.includes('/rest/v1/products') &&
          url.includes('platform_item_id=in.')
        ) {
          return json(url.includes('cluster_id=not.is.null') ? [] : null);
        }
        if (
          url.includes(`/rest/v1/master_products`) &&
          url.includes(`id=eq.${draftPro.id}`)
        ) {
          // The draft is returned only to a read without the published filter.
          return json(url.includes('status=eq.published') ? null : draftPro);
        }
        if (url.includes('/rest/v1/merchants') && url.includes('merch-769')) {
          return json([
            {
              id: 'merch-769',
              platform: 'shopee',
              platform_shop_id: '7690',
              name: 'Draft Model Store',
              slug: 'draft-model-store',
              is_official: false,
              metadata: {},
            },
          ]);
        }
        if (url.includes('/rest/v1/rpc/search_master_products')) {
          return json([publishedProMax]);
        }
        if (url.includes('/rest/v1/master_products')) {
          return json([publishedProMax]);
        }
        return json([]);
      }) as typeof fetch;

      // Control: an unknown listing of the same title does take the catalogue
      // guess, so the assertion below is not vacuous.
      const unknownListing = await lookupExtensionProduct({
        platform: 'shopee',
        externalId: '7690_123456',
        title: 'Apple iPhone 17 Pro 256GB',
        mode: 'pill',
      });
      assert.equal(
        unknownListing.masterProduct?.slug,
        publishedProMax.slug,
        'control: an unknown listing falls back to the catalogue match (#769)'
      );

      const draftListing = await lookupExtensionProduct({
        platform: 'shopee',
        externalId: '7690_769000',
        title: 'Apple iPhone 17 Pro 256GB',
        mode: 'pill',
      });
      assert.equal(
        draftListing.matchStatus,
        'not_found',
        'the extension must not guess a catalogue model for a listing of a draft model (#769)'
      );
      assert.equal(draftListing.masterProduct, null);
      assert.equal(draftListing.productDetailUrl, null);

      const inspected = await inspectProductOrShopUrl(
        'https://shopee.vn/Apple-iPhone-17-Pro-256GB-i.7690.769000'
      );
      assert.equal(
        inspected.matchedType,
        'merchant',
        'inspect must answer with the listing store, not a guessed model, for a draft model (#769)'
      );
      assert.equal(inspected.masterProduct, null);
      assert.equal(inspected.merchantProfile?.id, 'merch-769');
    } finally {
      globalThis.fetch = origFetch769;
    }
  }

  console.log(
    '  ✅ [92/92] A listing of a draft model gets no product and no catalogue guess (#769) passed'
  );

  // 93. A bait price is never endorsed by the extension or the radar (#797)
  {
    const mkOffer797 = (id: string, price: number, platform = 'shopee') =>
      ({
        id,
        platform,
        url: 'https://example.test/797/' + id,
        price_current: price,
        price_original: null,
        merchant: {
          id: 'm-' + id,
          name: 'Shop ' + id,
          risk_score: 5,
          is_official: true,
        },
      }) as never;
    const offers797 = [
      mkOffer797('bait', 723269, 'shopee'),
      mkOffer797('fpt', 3032000, 'fptshop'),
      mkOffer797('tgdd', 3140000, 'tgdd'),
      mkOffer797('cps', 3690000, 'cellphones'),
    ];
    const verdict797 = evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 723269,
      observedOriginalPrice: null,
      offers: offers797,
      priceHistory: null,
    });
    assert.notEqual(verdict797.verdict, 'genuine_deal');
    assert.equal(verdict797.badgeLabel, 'Giá thấp bất thường');
    assert.equal(verdict797.cheaperOfferCount, 0);
    const fair797 = evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 3032000,
      observedOriginalPrice: null,
      offers: offers797,
      priceHistory: null,
    });
    assert.notEqual(fair797.badgeLabel, 'Giá thấp bất thường');
    assert.equal(fair797.implausiblyLow, undefined);

    // The bait listing's own page: judged against the other listings.
    const own797 = evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 723269,
      observedOriginalPrice: null,
      offers: offers797,
      observedOfferId: 'bait',
      priceHistory: null,
    });
    assert.equal(own797.implausiblyLow, true);
    // "Cheaper elsewhere" never counts the bait listing.
    const tgdd797 = evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 3140000,
      observedOriginalPrice: null,
      offers: offers797,
      observedOfferId: 'tgdd',
      priceHistory: null,
    });
    assert.equal(tgdd797.cheaperOfferCount, 1);
    // A second-tier listing the table leaves unlabelled (the page's "from"
    // price) is not flagged on its own page either.
    const tiered797 = [623, 993, 1171, 2794, 3169, 3328, 3629].map((p) =>
      mkOffer797('t' + p, p)
    );
    const fromPrice797 = evaluateExtensionPriceVerdict({
      isAccessory: false,
      accessoryReason: null,
      isAmbiguousVariant: false,
      observedPrice: 1171,
      observedOriginalPrice: null,
      offers: tiered797,
      observedOfferId: 't1171',
      priceHistory: null,
    });
    assert.equal(fromPrice797.implausiblyLow, undefined);

    const radar797 = dealsMod.computeCrossPlatformDealRadarFromData(
      [
        {
          master: {
            id: 'id-797',
            slug: 'buds-797',
            name: 'Buds 797',
            brand: 'Brand',
            category: 'earbuds',
            min_price: 723269,
            max_price: 3690000,
          },
          offers: offers797,
        },
      ] as never,
      { categorySlug: 'all', limit: 10 }
    );
    for (const item of [...radar797.genuineDeals, ...radar797.fakeSaleTraps]) {
      assert.notEqual(item.priceCurrent, 723269);
      assert.equal(item.marketMinPrice, 3032000);
    }
    assert.ok(radar797.priceSpreadLeaders.length > 0);
    for (const item of radar797.priceSpreadLeaders) {
      assert.equal(item.minPrice, 3032000);
    }
  }

  console.log(
    '  ✅ [93/93] A bait price is never endorsed by the extension or the radar (#797) passed'
  );

  // 94. /api/health reports a database the app cannot read (#829)
  {
    const route829 = await import('../../../app/api/health/route');
    type Health829 = {
      status: string;
      service: string;
      checks: { database: string };
    };
    let probes829 = 0;
    const json829 = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    // OK: one small read of the rate schema with the app's client.
    await withHealthDatabase(
      async (url) => {
        probes829++;
        assert.match(url, /\/rest\/v1\/categories\?select=id&limit=1$/);
        return json829(200, [{ id: 'cat-1' }]);
      },
      async () => {
        const res = await route829.GET();
        assert.equal(res.status, 200);
        const body = (await res.json()) as Health829;
        assert.equal(body.status, 'ok');
        assert.deepEqual(body.checks, { database: 'ok' });
        assert.equal(res.headers.get('Cache-Control'), 'no-store, max-age=0');
      }
    );
    assert.equal(probes829, 1);

    // The 2026-10-24 outage: PostgREST refuses the key. 503, no detail.
    const outage829 = async (run: () => Promise<void>) =>
      withHealthDatabase(async () => {
        probes829++;
        return json829(401, {
          message: 'Legacy API keys are disabled',
          hint: 'stub',
        });
      }, run);
    probes829 = 0;
    await outage829(async () => {
      const res = await route829.GET();
      assert.equal(res.status, 503);
      const text = await res.text();
      assert.ok(!text.includes('Legacy API keys'), 'the cause is not returned');
      const body = JSON.parse(text) as Health829;
      assert.equal(body.status, 'degraded');
      assert.equal(body.service, 'rate-web');
      assert.deepEqual(body.checks, { database: 'error' });
      assert.equal(res.headers.get('Cache-Control'), 'no-store, max-age=0');
      // Within the TTL the result is reused: no second probe.
      assert.equal((await route829.GET()).status, 503);
      assert.equal(probes829, 1);
      // After the TTL the database is probed again.
      assert.equal(
        await healthMod.checkDatabase(
          Date.now() + healthMod.DATABASE_CHECK_TTL_MS + 1
        ),
        'error'
      );
      assert.equal(probes829, 2);
    });

    // Concurrent requests share one probe.
    probes829 = 0;
    await withHealthDatabase(
      async () => {
        probes829++;
        await new Promise((r) => setTimeout(r, 20));
        return json829(200, []);
      },
      async () => {
        const all = await Promise.all([
          route829.GET(),
          route829.GET(),
          route829.GET(),
        ]);
        assert.deepEqual(
          all.map((r) => r.status),
          [200, 200, 200]
        );
        assert.equal(probes829, 1);
      }
    );

    // A network failure is an error, not a crash. postgrest-js retries it
    // until the timeout aborts the probe, so this also takes about 3 s.
    await withHealthDatabase(
      async () => {
        throw new TypeError('fetch failed');
      },
      async () => {
        assert.equal((await route829.GET()).status, 503);
      }
    );

    // A database that never answers fails at the timeout. The probe's own timer
    // is unref'd (it must not hold a server open), so with a stub that never
    // settles nothing else keeps the event loop alive and Node would exit with
    // code 0 before the assertions run (DOS/Rate#2909): hold it open here.
    const keepAlive = setInterval(() => undefined, 1_000);
    try {
      await withHealthDatabase(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            );
          }),
        async () => {
          const started = Date.now();
          const res = await route829.GET();
          const took = Date.now() - started;
          assert.equal(res.status, 503);
          assert.ok(
            took >= healthMod.DATABASE_CHECK_TIMEOUT_MS - 50 &&
              took < healthMod.DATABASE_CHECK_TIMEOUT_MS + 2000,
            `timed out after ${took} ms`
          );
        }
      );
    } finally {
      clearInterval(keepAlive);
    }
  }

  console.log(
    '  ✅ [94/94] /api/health reports a database the app cannot read (#829) passed'
  );

  // 95. cache-tags revalidation targets, api-handler bounds & cookie token parsing (#842)
  {
    const { canonicalizeCacheParams, resolveRevalidationTargets } =
      await import('../cache-tags');
    const { BoundedSlidingWindowRateLimiter, parseBoundedStringParam } =
      await import('../api-handler');
    const { readBearerToken, readCookieAccessToken } =
      await import('../request-auth');

    const sharedSub = { a: 1 };
    const cyclicCacheObj: Record<string, unknown> = {
      first: sharedSub,
      second: sharedSub,
      nanVal: Number.NaN,
    };
    cyclicCacheObj.self = cyclicCacheObj;
    const serialized = canonicalizeCacheParams(cyclicCacheObj);
    assert.equal(serialized.includes('"[Circular]"'), true);
    assert.equal(serialized.includes('"nanVal":null'), true);

    const targets = resolveRevalidationTargets({
      tags: ['  RATE:PRODUCTS  ', 'arbitrary-tag', 'rate:bad space'],
      slugs: ['iphone-16-pro', '../bad/slug', 'a'.repeat(130)],
      categories: ['smartphones', 'bad/category'],
      merchants: ['m-123', 'shopee:88201679', 'bad merchant id'],
      paths: ['/smartphones/iphone-16-pro', '//evil.com'],
    });
    assert.equal(targets.tags.includes('rate:products'), true);
    assert.equal(targets.tags.includes('arbitrary-tag'), false);
    assert.equal(targets.tags.includes('rate:product:iphone-16-pro'), true);
    assert.equal(targets.tags.includes('rate:category:smartphones'), true);
    assert.equal(targets.tags.includes('rate:merchant:m-123'), true);
    assert.equal(targets.tags.includes('rate:merchant:shopee:88201679'), true);
    assert.deepEqual(targets.paths, ['/smartphones/iphone-16-pro']);

    assert.equal(
      parseBoundedStringParam('  hello\u0000\u0007world     ', 11),
      'hello world',
      'parseBoundedStringParam must strip control chars and trim after slicing'
    );
    assert.equal(
      parseBoundedStringParam('\u0000\u0007   ', 20),
      null,
      'parseBoundedStringParam must return null when only control/whitespace chars remain'
    );

    const nanLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: Number.NaN,
      maxRequests: Number.NaN,
      maxBuckets: Number.NaN,
    });
    assert.equal(nanLimiter.allow('ip-842', 1000), true);

    assert.equal(
      readBearerToken(
        new Request('https://rate.vn/api', {
          headers: { Authorization: 'Bearer tok\u0007en' },
        })
      ),
      '',
      'readBearerToken must reject tokens containing control characters'
    );
    assert.equal(
      await readCookieAccessToken([
        {
          name: 'sb-ref-auth-token',
          value: JSON.stringify({ access_token: 'bad\u0000token' }),
        },
      ]),
      null,
      'readCookieAccessToken must reject tokens containing control characters'
    );
    assert.equal(
      await readCookieAccessToken([
        {
          name: 'sb-ref-auth-token',
          value: JSON.stringify({ access_token: 't'.repeat(5000) }),
        },
      ]),
      null,
      'readCookieAccessToken must reject oversized access tokens > 4096 chars'
    );
  }

  console.log(
    '  ✅ [95/95] cache-tags revalidation targets, api-handler bounds & cookie token parsing (#842) passed'
  );

  // =========================================================================
  // 96. Extension Server URL Credential/Length & Crowd Ingest Bounds (#844)
  // =========================================================================
  {
    const {
      canonicalizeProductUrl,
      detectPlatformFromInput,
      ingestExtensionCrowdSignal,
    } = await import('../extension');

    assert.equal(
      canonicalizeProductUrl('https://user:pass@shopee.vn/product/123/456'),
      null,
      'canonicalizeProductUrl must reject embedded URL credentials'
    );
    assert.equal(
      canonicalizeProductUrl(
        `https://shopee.vn/product/123/${'a'.repeat(2100)}`
      ),
      null,
      'canonicalizeProductUrl must reject URLs > 2048 chars'
    );
    assert.equal(
      detectPlatformFromInput(
        null,
        'https://user:pass@shopee.vn/product/123/456'
      ),
      null,
      'detectPlatformFromInput must reject embedded URL credentials'
    );

    let capturedRpcArgs: Record<string, unknown> | null = null;
    const ingestRes844 = await ingestExtensionCrowdSignal({
      platform: 'shopee',
      externalItemId: '  18093055535\u0007 ',
      externalShopId: '  88201679\u0000 ',
      url: 'https://shopee.vn/Apple-iPhone-15-128GB-i.88201679.18093055535',
      title: '  Apple\u0000   iPhone 15 128GB Chính Hãng  ',
      selectedVariant: '  128GB\u0007   Đen  ',
      price: 18_990_000,
      userConsentOptIn: true,
      rateClient: {
        rpc: async (_fn, args) => {
          capturedRpcArgs = args as unknown as Record<string, unknown>;
          return {
            data: [{ job_id: 'job-844', state: 'enqueued' }],
            error: null,
          };
        },
      },
    });
    assert.equal(ingestRes844.accepted, true);
    assert.equal(
      (capturedRpcArgs as unknown as { p_platform_item_id: string })
        ?.p_platform_item_id,
      '88201679_18093055535'
    );
    const payload844 = (
      capturedRpcArgs as unknown as {
        p_payload: { observed_title: string; selected_variant: string };
      }
    )?.p_payload;
    assert.equal(
      payload844?.observed_title,
      'Apple iPhone 15 128GB Chính Hãng'
    );
    assert.equal(payload844?.selected_variant, '128GB Đen');
    console.log(
      '  ✅ [96/97] Extension server URL credential/length & crowd ingest bounds (#844) passed'
    );
  }

  // =========================================================================
  // 97. Navigation, MerchantDirectory, Hero Suggestions & Rate i18n Bounds (#856)
  // =========================================================================
  {
    const { formatHref, isAppLink } = await import('../../../lib/navigation');
    const { merchantDirectoryFilterParams, summarizeMerchantDirectory } =
      await import('../../../lib/merchant-directory');
    const { MAX_HERO_MERCHANTS, toHeroMerchantSuggestions } =
      await import('../../../lib/hero-merchants');
    const { MAX_HERO_PRODUCTS, toHeroProductSuggestions } =
      await import('../../../lib/hero-products');

    assert.equal(formatHref('javascript:alert(1)'), '#');
    assert.equal(formatHref('data:text/html,<script>alert(1)</script>'), '#');
    assert.equal(formatHref('//evil.example/phish'), '#');
    assert.equal(formatHref('/\\evil.example/phish'), '#');
    assert.equal(formatHref('https://user:pass@rate.vn/deals'), '#');
    assert.equal(formatHref('httpfoo:bar'), '#');
    assert.equal(formatHref(`https://rate.vn/${'a'.repeat(2100)}`), '#');
    assert.equal(formatHref('products/iphone-16\u0000'), '/products/iphone-16');
    assert.equal(formatHref('#reviews\u0007'), '#reviews');
    assert.equal(
      formatHref('mailto:support@rate.vn'),
      'mailto:support@rate.vn'
    );
    assert.equal(formatHref('mailto:bad address@rate.vn'), '#');

    assert.equal(isAppLink('https://rate.vn/smartphones'), true);
    assert.equal(isAppLink('/smartphones/iphone-16'), true);
    assert.equal(isAppLink('//evil.example/phish'), false);
    assert.equal(isAppLink('javascript:alert(1)'), false);
    assert.equal(isAppLink('https://user:pass@rate.vn/smartphones'), false);

    const summary856 = summarizeMerchantDirectory([
      {
        id: 'm1',
        name: 'Shop 1',
        platform: 'constructor',
        platform_shop_id: 's1',
        is_official: true,
        trust_score: 90,
        dosafe_risk_score: 10,
      } as never,
      {
        id: 'm2',
        name: 'Shop 2',
        platform: '  Shopee\u0000 ',
        platform_shop_id: 's2',
        is_official: false,
        trust_score: 70,
        dosafe_risk_score: 20,
      } as never,
    ]);
    assert.equal(summary856.platformCounts.shopee, 1);
    assert.equal(
      Object.hasOwn(summary856.platformCounts, 'constructor'),
      false,
      'summarizeMerchantDirectory must not collide with Object.prototype.constructor'
    );

    const filterParams856 = merchantDirectoryFilterParams({
      query: `  apple\u0000   store   ${'x'.repeat(200)}`,
      platform: 'bad/platform',
      officialOnly: true,
      riskTier: 'safe',
      seedingTier: 'low',
      sortBy: 'products_desc',
    });
    assert.equal(filterParams856.get('q')?.length, 160);
    assert.equal(filterParams856.get('platform'), null);
    assert.equal(filterParams856.get('official'), 'true');

    const heroMerchants856 = toHeroMerchantSuggestions(
      Array.from({ length: MAX_HERO_MERCHANTS + 10 }, (_, idx) => ({
        id: `m-${idx}\u0000`,
        name: `  Store ${idx}\u0007 `,
        platform: 'shopee',
        platform_shop_id: `shop-${idx}`,
        is_official: true,
        trust_score: 150,
        dosafe_risk_score: -10,
      }))
    );
    assert.equal(heroMerchants856.length, MAX_HERO_MERCHANTS);
    assert.equal(heroMerchants856[0]?.id, 'm-0');
    assert.equal(heroMerchants856[0]?.name, 'Store 0');
    assert.equal(heroMerchants856[0]?.trust_score, 100);
    assert.equal(heroMerchants856[0]?.dosafe_risk_score, 0);
    // A store with no DOSafe score stays unknown in the hero dropdown, never 0
    // (DOS/Rate#1479); a known 0 stays 0.
    const heroUnknown1479 = toHeroMerchantSuggestions([
      {
        id: 'm-unknown',
        name: 'No DOSafe',
        platform: 'shopee',
        platform_shop_id: 'shop-unknown',
        is_official: false,
        trust_score: 80,
        dosafe_risk_score: 0,
        dosafe_risk_known: false,
      },
      {
        id: 'm-null',
        name: 'Null DOSafe',
        platform: 'shopee',
        platform_shop_id: 'shop-null',
        is_official: false,
        trust_score: 80,
        dosafe_risk_score: null,
      },
      {
        id: 'm-zero',
        name: 'Clean',
        platform: 'shopee',
        platform_shop_id: 'shop-zero',
        is_official: false,
        trust_score: 80,
        dosafe_risk_score: 0,
        dosafe_risk_known: true,
      },
    ]);
    assert.deepEqual(
      heroUnknown1479.map((m) => m.dosafe_risk_score),
      [null, null, 0]
    );
    assert.equal('dosafe_risk_known' in heroUnknown1479[0]!, false);

    const heroProducts856 = toHeroProductSuggestions(
      Array.from({ length: MAX_HERO_PRODUCTS + 5 }, (_, idx) => ({
        id: `p-${idx}`,
        slug: `slug-${idx}`,
        name: `Product ${idx}`,
        brand: 'Apple',
        model: 'iPhone',
        model_key: `apple:iphone:${idx}`,
        variant_name: '128GB',
        key_specs: {
          chip: '  A18\u0000 Pro  ',
          screen: '\u0007   ',
        },
        storage_gb: 128,
        images: ['img1.jpg', 'img2.jpg'],
        thumbnail: 'thumb.jpg',
        min_price: 20_000_000,
        merchant_count: 3,
        user_rating_weighted: 4.8,
        average_rating: 4.7,
        category_id: 'cat-1',
        metadata: { category_slug: '  smartphones\u0000 ', extra: 1 } as never,
        specifications: { category_slug: '\u0000  ' } as never,
      }))
    );
    assert.equal(heroProducts856.length, MAX_HERO_PRODUCTS);
    assert.equal(heroProducts856[0]?.key_specs?.chip, 'A18 Pro');
    assert.equal(heroProducts856[0]?.key_specs?.screen, undefined);
    assert.deepEqual(heroProducts856[0]?.metadata, {
      category_slug: 'smartphones',
    });
    assert.deepEqual(heroProducts856[0]?.specifications, {});

    assert.equal(normalizeRateLocale(' EN-US '), 'en');
    assert.equal(normalizeRateLocale('cs_CZ\u0000'), 'vi');
    assert.equal(normalizeRateLocale('vi-VN'), 'vi');
    assert.equal(normalizeRateLocale('fr-FR'), 'vi');
    console.log(
      '  ✅ [97/98] Navigation, MerchantDirectory, Hero Suggestions & Rate i18n Bounds (#856) passed'
    );
  }

  console.log('🎉 Core Architecture suite passed: sections 88 to 97');
}

runPart08();
