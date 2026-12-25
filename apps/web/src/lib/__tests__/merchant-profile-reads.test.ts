import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A merchant profile on a cold render must not wait on one database round trip
// after another: it reads its listings while the merchant loads, and its
// discount analysis is added outside its cache entry from the readers it is
// given, so the product pages' cached entries are reused (DOS/Rate#1217).

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'stub-anon-key';

const MERCHANT_ID = '00000000-0000-4000-8000-000000001217';
const MASTER_ID = '00000000-0000-4000-9000-000000001217';
const LISTING_ID = '00000000-0000-4000-a000-000000001217';
const SECOND_LISTING_ID = '00000000-0000-4000-a000-000000001240';
const UNCLUSTERED_LISTING_ID = '00000000-0000-4000-a000-000000001241';
const OTHER_LISTING_ID = '00000000-0000-4000-a000-0000000000ff';

const merchantRow = {
  id: MERCHANT_ID,
  platform: 'shopee',
  platform_shop_id: '1217',
  name: 'Shop 1217',
  slug: 'shop-1217',
  is_official: false,
  risk_score: 10,
  review_risk_score: 5,
  metadata: {},
};
const listingRow = {
  id: LISTING_ID,
  merchant_id: MERCHANT_ID,
  platform: 'shopee',
  platform_item_id: '1',
  title: 'Phone 1217',
  price_current: 9_000_000,
  price_original: 12_000_000,
  stock: 3,
  historical_sold: 1,
  rating_star: 5,
  rating_count: 1,
  images: [],
  url: 'https://shopee.vn/product/1217/1',
  cluster_id: MASTER_ID,
};

const listingUrls: string[] = [];
const reviewQueries: string[] = [];

type Route = 'merchant' | 'merchantBySlug' | 'listings' | 'other';

interface Recorded {
  route: string;
  query: string;
  start: number;
  end: number;
}

function routeOf(url: URL): string {
  const table = url.pathname.replace('/rest/v1/', '');
  const query = decodeURIComponent(url.search);
  if (table === 'merchants' && query.includes('id=eq.')) return 'merchant';
  if (table === 'merchants' && query.includes('or=')) return 'merchantBySlug';
  if (table === 'products' && query.includes('merchant_id=eq.'))
    return 'listings';
  return table;
}

function installFetch(options: {
  merchantFound?: (route: Route | string) => boolean;
  listingsFail?: boolean;
  /** Listings of MERCHANT_ID; any other merchant id lists OTHER_LISTING_ID. */
  listings?: unknown[];
  /** Verified DOSafe threat_intel rows returned for the provenance probe (#4817). */
  dosafeProvenanceRows?: unknown[];
  delayMs?: number;
}) {
  const calls: Recorded[] = [];
  let clock = 0;
  const delay = options.delayMs ?? 20;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    );
    const route = routeOf(url);
    const query = decodeURIComponent(url.search);
    if (route === 'listings') listingUrls.push(url.search);
    if (route === 'reviews') reviewQueries.push(query);
    const entry: Recorded = { route, query, start: clock++, end: -1 };
    calls.push(entry);
    await new Promise((resolve) => setTimeout(resolve, delay));
    entry.end = clock++;
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (route === 'listings' && options.listingsFail) {
      return new Response(JSON.stringify({ message: 'listings down' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    let body: unknown = [];
    if (route === 'merchant' || route === 'merchantBySlug') {
      body = options.merchantFound?.(route) === false ? [] : [merchantRow];
    } else if (route === 'v_products_with_merchant_trust') {
      body = options.dosafeProvenanceRows ?? [];
    } else if (route === 'listings') {
      const ownListings = decodeURIComponent(url.search).includes(
        `merchant_id=eq.${MERCHANT_ID}`
      );
      body =
        offset > 0
          ? []
          : ownListings
            ? (options.listings ?? [listingRow])
            : [{ ...listingRow, id: OTHER_LISTING_ID }];
    } else if (route === 'master_products') {
      body = [
        {
          id: MASTER_ID,
          slug: 'phone-1217',
          name: 'Phone 1217',
          brand: 'X',
          category_id: null,
          metadata: { category_slug: 'smartphones' },
          min_price: 9_000_000,
          max_price: 9_000_000,
          merchant_count: 1,
        },
      ];
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'content-range': '0-0/*',
      },
    });
  }) as typeof fetch;
  return calls;
}

/** Error-level log lines written while `run` runs. */
async function captureErrorLogs(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    await run();
  } finally {
    console.error = original;
  }
  return lines;
}

async function main() {
  console.warn('🧪 merchant profile reads suite (DOS/Rate#1217)');
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
  const {
    attachMerchantDiscountAnalysis,
    getMerchantProfileBase,
    getMerchantProfileById,
  } = await import('../rate-api');
  const unhandled: unknown[] = [];
  process.on('unhandledRejection', (reason) => unhandled.push(reason));

  const analysis = {
    product_id: LISTING_ID,
    merchant_name: 'Shop 1217',
    platform: 'shopee',
    price_current: 9_000_000,
    price_original: 12_000_000,
    claimed_discount_pct: 25,
    real_discount_vs_median_pct: 0,
    historical_min_price: 9_000_000,
    historical_max_price: 9_000_000,
    historical_median_price: 9_000_000,
    observation_count: 1,
    verdict: 'fake_discount' as const,
    badge_label: 'x',
    explanation: 'x',
  };
  const emptyHistory = {
    points: [],
    lowestEverPrice: null,
    lowestEverDate: null,
    lowestEverMerchant: null,
    highestEverPrice: null,
    currentMinPrice: null,
    fakeDiscountCount: 1,
    genuineDealCount: 0,
  };

  // 1. The base profile reads no offers or price history and carries no
  //    analysis; it records each listing's master instead.
  {
    const calls = installFetch({});
    const base = await getMerchantProfileBase(MERCHANT_ID);
    assert.ok(base);
    assert.deepEqual(base.listingMasterIds, { [LISTING_ID]: MASTER_ID });
    assert.equal(base.profile.listings[0]?.discount_analysis, null);
    assert.equal(base.profile.listings[0]?.master_product?.slug, 'phone-1217');
    const routes = calls.map((c) => c.route);
    assert.ok(
      !routes.includes('price_history'),
      'the base profile must not read price_history'
    );
    const trustViewCalls = calls.filter(
      (c) => c.route === 'v_products_with_merchant_trust'
    );
    assert.ok(
      trustViewCalls.every(
        (c) =>
          c.query.includes('threat_source=not.is.null') &&
          !c.query.includes('cluster_id=')
      ),
      'the base profile may only issue a single-row DOSafe threat_source provenance probe, never per-master offers'
    );

    // 2. The listings read starts before the merchant read has answered.
    const merchant = calls.find((c) => c.route === 'merchant');
    const firstListings = calls.find((c) => c.route === 'listings');
    assert.ok(merchant && firstListings);
    assert.ok(
      firstListings.start < merchant.end,
      'listings must be read while the merchant row loads'
    );
    assert.equal(
      routes.filter((r) => r === 'merchant').length,
      1,
      'the merchant row is read once'
    );

    // 3. The analysis comes from the readers, once per master.
    const readerCalls: string[] = [];
    const profile = await attachMerchantDiscountAnalysis(base, {
      offers: async (id) => {
        readerCalls.push(`offers:${id}`);
        return [];
      },
      priceHistory: async (id, offers) => {
        readerCalls.push(`history:${id}:${offers.length}`);
        return { ...emptyHistory, byOffer: { [LISTING_ID]: analysis } };
      },
    });
    assert.deepEqual(readerCalls, [
      `offers:${MASTER_ID}`,
      `history:${MASTER_ID}:0`,
    ]);
    assert.equal(
      profile.listings[0]?.discount_analysis?.verdict,
      'fake_discount'
    );
    assert.equal(
      base.profile.listings[0]?.discount_analysis,
      null,
      'the cached base is not mutated'
    );
  }

  // 4. A failed reader fails the profile: it is never served without its
  //    analysis (DOS/Rate#329).
  {
    installFetch({});
    const base = await getMerchantProfileBase(MERCHANT_ID);
    assert.ok(base);
    await assert.rejects(
      attachMerchantDiscountAnalysis(base, {
        offers: async () => {
          throw new Error('offers unavailable');
        },
        priceHistory: async () => ({ ...emptyHistory, byOffer: {} }),
      }),
      /offers unavailable/
    );
  }

  // 5. A UUID that is not a merchant id falls back to the slug lookup, and
  //    the listings are read again for the merchant actually found.
  {
    const calls = installFetch({
      merchantFound: (route) => route !== 'merchant',
    });
    const base = await getMerchantProfileBase(
      '00000000-0000-4000-8000-0000000000aa'
    );
    assert.ok(base);
    assert.equal(base.profile.id, MERCHANT_ID);
    const listingReads = calls.filter((c) => c.route === 'listings');
    // Page and end-of-list read for the guessed id, then for the real one.
    assert.equal(listingReads.length, 4);
    assert.ok(
      decodeURIComponent(listingUrls.at(-1) ?? '').includes(
        `merchant_id=eq.${MERCHANT_ID}`
      ),
      'the listings used are read for the merchant found'
    );
    assert.deepEqual(
      base.profile.listings.map((l) => l.id),
      [LISTING_ID],
      'the guessed id listings are discarded'
    );
  }

  // 5b. Offers reach the price-history reader; two listings of one master
  //     read it once; an unclustered listing has no master and no analysis;
  //     a listing takes its price from the offers its verdict used (#1240).
  {
    installFetch({
      listings: [
        listingRow,
        { ...listingRow, id: SECOND_LISTING_ID, price_current: 9_500_000 },
        {
          ...listingRow,
          id: UNCLUSTERED_LISTING_ID,
          price_current: 20_000_000,
          cluster_id: null,
        },
      ],
    });
    const base = await getMerchantProfileBase(MERCHANT_ID);
    assert.ok(base);
    assert.deepEqual(base.listingMasterIds, {
      [LISTING_ID]: MASTER_ID,
      [SECOND_LISTING_ID]: MASTER_ID,
    });
    const offer = {
      id: LISTING_ID,
      platform: 'shopee',
      title: 'Phone 1217',
      price_current: 8_500_000,
      price_original: 12_000_000,
      stock: 3,
      rating_star: 5,
      rating_count: 1,
      url: 'https://shopee.vn/product/1217/1',
      merchant: {
        id: MERCHANT_ID,
        name: 'Shop 1217',
        platform: 'shopee',
        is_official: false,
        rating_star: null,
        follower_count: 0,
        location: null,
        risk_score: 10,
        dosafe_risk_score: 10,
        review_risk_score: 5,
        review_risk_breakdown: null,
      },
    } as unknown as Parameters<
      Parameters<typeof attachMerchantDiscountAnalysis>[1]['priceHistory']
    >[1][number];
    let offersCalls = 0;
    const seenOffers: string[][] = [];
    const profile = await attachMerchantDiscountAnalysis(base, {
      offers: async () => {
        offersCalls += 1;
        return [offer];
      },
      priceHistory: async (_id, offers) => {
        seenOffers.push(offers.map((o) => o.id));
        // The price rose to 10.0M since the profile read 9.0M.
        return {
          ...emptyHistory,
          byOffer: {
            [LISTING_ID]: {
              ...analysis,
              price_current: 10_000_000,
              price_original: 13_000_000,
            },
          },
        };
      },
    });
    assert.equal(offersCalls, 1, 'one read per master, not per listing');
    assert.deepEqual(seenOffers, [[LISTING_ID]]);
    const byId = new Map(profile.listings.map((l) => [l.id, l]));
    assert.equal(byId.get(LISTING_ID)?.price_current, 10_000_000);
    assert.equal(byId.get(LISTING_ID)?.price_original, 13_000_000);
    // No verdict: the profile's own price stays.
    assert.equal(byId.get(SECOND_LISTING_ID)?.price_current, 9_500_000);
    assert.equal(byId.get(SECOND_LISTING_ID)?.discount_analysis, null);
    assert.equal(byId.get(UNCLUSTERED_LISTING_ID)?.discount_analysis, null);
    assert.deepEqual(
      profile.listings.map((l) => l.id),
      [SECOND_LISTING_ID, LISTING_ID, UNCLUSTERED_LISTING_ID],
      'listings stay sorted by the price shown'
    );
    assert.equal(profile.min_price, 9_500_000);
    assert.equal(profile.max_price, 20_000_000);
  }

  // 5c. The server layer attaches the analysis outside the profile's cache
  //     entry: a nested unstable_cache skips its cache read, so the product
  //     pages' entries would never be reused (DOS/Rate#1217). A source check,
  //     a tripwire against moving the call back inside: a reflow or rename
  //     breaks it, and it does not prove the call is outside every cache.
  {
    const source = readFileSync(
      join(__dirname, '../../server/rate/index.ts'),
      'utf8'
    );
    const baseEntry = source.match(
      /withRateDataCache\(\s*_getMerchantProfileBase,[\s\S]*?\)\(cleanId\)/
    );
    assert.ok(baseEntry, 'the base profile is a cache entry of its own');
    assert.ok(
      !baseEntry[0].includes('_attachMerchantDiscountAnalysis'),
      'the analysis must not run inside the profile cache entry'
    );
    assert.match(
      source,
      /await _getCachedMerchantProfileBaseByKey\(cleanId\);[\s\S]*?_attachMerchantDiscountAnalysis\(\s*base,\s*CACHED_MASTER_READERS,\s*options\s*\)/,
      'getCachedMerchantProfileById attaches the analysis after the cache read'
    );
  }

  // 5d. A sold-out listing carries its availability, is listed after the
  //     buyable ones, gets no verdict and is out of the store's price range
  //     (DOS/Rate#1248).
  {
    installFetch({
      listings: [
        {
          ...listingRow,
          availability: 'out_of_stock',
          price_current: 2_694_000,
        },
        {
          ...listingRow,
          id: SECOND_LISTING_ID,
          price_current: 9_500_000,
          availability: 'in_stock',
        },
        {
          ...listingRow,
          id: UNCLUSTERED_LISTING_ID,
          price_current: 20_000_000,
          cluster_id: null,
          availability: null,
        },
      ],
    });
    const base = await getMerchantProfileBase(MERCHANT_ID);
    assert.ok(base);
    assert.deepEqual(
      base.profile.listings.map((l) => [l.id, l.availability]),
      [
        [SECOND_LISTING_ID, 'in_stock'],
        [UNCLUSTERED_LISTING_ID, null],
        [LISTING_ID, 'out_of_stock'],
      ]
    );
    assert.equal(base.profile.min_price, 9_500_000);
    const profile = await attachMerchantDiscountAnalysis(base, {
      offers: async () => [],
      priceHistory: async () => ({
        ...emptyHistory,
        byOffer: {
          [LISTING_ID]: { ...analysis, verdict: 'genuine_deal' as const },
          [SECOND_LISTING_ID]: {
            ...analysis,
            product_id: SECOND_LISTING_ID,
            price_current: 9_500_000,
          },
        },
      }),
    });
    const soldOut = profile.listings.find((l) => l.id === LISTING_ID);
    assert.equal(soldOut?.discount_analysis, null, 'no verdict when sold out');
    assert.equal(
      profile.listings.find((l) => l.id === SECOND_LISTING_ID)
        ?.discount_analysis?.verdict,
      'fake_discount',
      'an in-stock listing keeps its verdict'
    );
    assert.equal(soldOut?.price_current, 2_694_000);
    assert.equal(profile.listings.at(-1)?.id, LISTING_ID);
    assert.equal(profile.min_price, 9_500_000);
    assert.equal(profile.max_price, 20_000_000);
  }

  // 6. An unknown merchant is null, even when the early listings read fails.
  {
    installFetch({ merchantFound: () => false });
    assert.equal(
      await getMerchantProfileById('00000000-0000-4000-8000-0000000000bb'),
      null
    );
    installFetch({ merchantFound: () => false, listingsFail: true });
    const errors = await captureErrorLogs(async () => {
      assert.equal(
        await getMerchantProfileBase('00000000-0000-4000-8000-0000000000cc'),
        null
      );
    });
    assert.deepEqual(
      errors,
      [],
      'a discarded speculative read logs nothing (#1240)'
    );
  }

  // 7. A failed listings read for the merchant found fails the profile, and
  //    is logged once.
  {
    installFetch({ listingsFail: true });
    const errors = await captureErrorLogs(async () => {
      await assert.rejects(getMerchantProfileBase(MERCHANT_ID));
    });
    assert.equal(
      errors.filter((line) => line.includes('merchant listings')).length,
      1
    );
  }

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(unhandled, [], 'no read may fail unhandled');

  // 6. Reviews of a listing whose product is not published stay out of the
  //    profile; an unclustered listing's reviews are read (DOS/Rate#1309).
  {
    const DRAFT_LISTING_ID = '00000000-0000-4000-a000-000000001309';
    installFetch({
      listings: [
        listingRow,
        {
          ...listingRow,
          id: DRAFT_LISTING_ID,
          cluster_id: '00000000-0000-4000-9000-000000001309',
        },
        { ...listingRow, id: UNCLUSTERED_LISTING_ID, cluster_id: null },
      ],
    });
    reviewQueries.length = 0;
    const base = await getMerchantProfileBase(MERCHANT_ID);
    assert.ok(base);
    const read = reviewQueries.join(' ');
    assert.ok(read.includes(LISTING_ID), 'a published listing is read');
    assert.ok(read.includes(UNCLUSTERED_LISTING_ID), 'an unclustered one too');
    assert.ok(
      !read.includes(DRAFT_LISTING_ID),
      'a listing of an unpublished product has no review read'
    );
  }

  // A store with neither a DOSafe score (column default 0, no metadata score)
  // nor an analysed review has no trust score, not 100/100 (DOS/Rate#1484).
  {
    const saved = { ...merchantRow };
    Object.assign(merchantRow, {
      risk_score: 0,
      review_risk_score: 0,
      metadata: {},
    });
    try {
      installFetch({});
      const base = await getMerchantProfileBase(MERCHANT_ID);
      assert.ok(base);
      assert.equal(base.profile.dosafe_risk_known, false);
      assert.equal(base.profile.trust_score, null);
      assert.equal(base.profile.risk_score, null);
      // A stored combined score alone keeps the store scored, as before.
      Object.assign(merchantRow, { metadata: { combined_risk_score: 42 } });
      installFetch({});
      const combined = await getMerchantProfileBase(MERCHANT_ID);
      assert.ok(combined);
      assert.equal(combined.profile.risk_score, 42);
      assert.equal(combined.profile.trust_score, 58);
      // metadata.dosafe_risk_score without verified DOSafe threat_source provenance
      // must NOT score the store as DOSafe (DOS/Rate#4817).
      Object.assign(merchantRow, { metadata: { dosafe_risk_score: 4 } });
      installFetch({});
      const unverified = await getMerchantProfileBase(MERCHANT_ID);
      assert.ok(unverified);
      assert.equal(unverified.profile.dosafe_risk_known, false);
      assert.equal(unverified.profile.dosafe_risk_score, null);
      assert.equal(unverified.profile.trust_score, null);
      // A verified DOSafe threat_intel provenance row scores the store again.
      installFetch({
        dosafeProvenanceRows: [
          {
            merchant_id: MERCHANT_ID,
            threat_source: 'dosafe_registry',
            dosafe_risk_score: 4,
          },
        ],
      });
      const scored = await getMerchantProfileBase(MERCHANT_ID);
      assert.ok(scored);
      assert.equal(scored.profile.dosafe_risk_known, true);
      assert.equal(scored.profile.dosafe_risk_score, 4);
      assert.equal(typeof scored.profile.trust_score, 'number');
      assert.ok((scored.profile.trust_score ?? 100) < 100);
    } finally {
      Object.assign(merchantRow, saved);
    }
  }

  // Offer cards: a seller with no DOSafe provenance and no stored review score
  // has no combined risk and no trust, never "trust 100%" from an Official
  // Mall's 0 baseline (DOS/Rate#1484, #4817).
  {
    const { mapTrustViewRowToMerchantOffer, mapOfferRowToMerchantOffer } =
      await import('../rate-api');
    const { offerTrustScore } =
      await import('../../components/leaderboard/ProductOffersExplorer');
    const viewRisk = (extra: Record<string, unknown>) =>
      mapTrustViewRowToMerchantOffer({
        id: 'o',
        merchant_id: 'm',
        platform: 'shopee',
        title: 't',
        price_current: 1_000_000,
        url: 'https://shopee.vn/p',
        review_risk_score: 0,
        ...extra,
      } as never).merchant.risk_score;
    assert.equal(viewRisk({ merchant_is_official: true }), null);
    assert.equal(viewRisk({}), null);
    assert.equal(
      viewRisk({
        merchant_is_official: true,
        threat_source: 'dosafe',
        dosafe_risk_score: 5,
      }),
      5
    );
    assert.equal(viewRisk({ review_risk_score: 42 }), 42);
    // Without threat_source, view threat_risk_score alone never counts as DOSafe,
    // and even WITH threat_source we ignore leaky threat_risk_score (which can
    // carry stale merchants.risk_score) and trust only dosafe_risk_score (#4817).
    assert.equal(viewRisk({ threat_risk_score: 30 }), null);
    assert.equal(
      viewRisk({
        threat_source: 'dosafe',
        dosafe_risk_score: 0,
        threat_risk_score: 30,
      }),
      15
    );
    assert.equal(
      viewRisk({ threat_source: 'dosafe', dosafe_risk_score: 30 }),
      30
    );
    const rawRisk = (merchants: Record<string, unknown>) =>
      mapOfferRowToMerchantOffer({
        id: 'o',
        platform: 'lazada',
        title: 't',
        price_current: 1_000_000,
        url: 'https://www.lazada.vn/p',
        merchants: { id: 'm', name: 'Shop', platform: 'lazada', ...merchants },
      } as never).merchant.risk_score;
    assert.equal(rawRisk({ is_official: true }), null);
    assert.equal(
      rawRisk({ review_risk_score: 0, review_risk_breakdown: {} }),
      null
    );
    // metadata.dosafe_risk_score without threat_source must NOT populate risk_score (#4817).
    assert.equal(rawRisk({ metadata: { dosafe_risk_score: 4 } }), null);
    assert.equal(
      rawRisk({ threat_source: 'dosafe', dosafe_risk_score: 4 }),
      15
    );
    assert.equal(rawRisk({ metadata: { review_risk_score: 33 } }), 33);
    // No score is no trust, never 100.
    assert.equal(offerTrustScore(null), null);
    assert.equal(offerTrustScore(undefined), null);
    assert.equal(offerTrustScore(0), 100);
    assert.equal(offerTrustScore(18), 82);
  }

  // A stored importer score whose breakdown has no count is still review
  // evidence: the store keeps its score (DOS/Rate#1484 review).
  {
    const saved = { ...merchantRow };
    Object.assign(merchantRow, {
      risk_score: 0,
      review_risk_score: 68,
      review_risk_breakdown: { review_risk_score: 68 },
      metadata: {},
    });
    try {
      installFetch({});
      const base = await getMerchantProfileBase(MERCHANT_ID);
      assert.ok(base);
      assert.equal(base.profile.risk_score, 68);
      assert.equal(base.profile.trust_score, 32);
    } finally {
      for (const key of Object.keys(merchantRow)) {
        if (!(key in saved))
          delete (merchantRow as Record<string, unknown>)[key];
      }
      Object.assign(merchantRow, saved);
    }
  }

  // Dotted merchant slugs and TikTok Shop handles preserve literal `.` inside
  // double-quoted PostgREST `.or(...)` values without colliding with dotless
  // stores, while rejecting PostgREST operator injection and keeping
  // `sanitizePostgrestFilterToken` strict for `.ilike()` callers (DOS/Rate#1686).
  {
    const { sanitizePostgrestFilterToken } = await import('../rate-api');
    assert.equal(
      sanitizePostgrestFilterToken('anker.vn,id.eq.1()'),
      'ankervnideq1',
      'sanitizePostgrestFilterToken stays strict for .ilike() callers'
    );

    const DOTTED_MERCHANT_ID = '00000000-0000-4000-8000-000000001686';
    const DOTLESS_MERCHANT_ID = '00000000-0000-4000-8000-000000001687';
    const TIKTOK_MERCHANT_ID = '00000000-0000-4000-8000-000000001688';
    const BOUNDARY_MERCHANT_ID = '00000000-0000-4000-8000-000000001689';
    const maxLenSlug = `${'a'.repeat(117)}.vn`;
    assert.equal(maxLenSlug.length, 120);

    const merchantStore = [
      {
        ...merchantRow,
        id: DOTLESS_MERCHANT_ID,
        slug: 'ankervn',
        platform_shop_id: 'ankervn',
        name: 'Dotless Decoy Store',
      },
      {
        ...merchantRow,
        id: DOTTED_MERCHANT_ID,
        slug: 'anker.vn',
        platform_shop_id: '88001686',
        name: 'Anker Vietnam Official',
      },
      {
        ...merchantRow,
        id: TIKTOK_MERCHANT_ID,
        platform: 'tiktok',
        slug: 'viettel-official',
        platform_shop_id: 'viettel.store',
        name: 'Viettel Store TikTok',
      },
      {
        ...merchantRow,
        id: BOUNDARY_MERCHANT_ID,
        slug: maxLenSlug,
        platform_shop_id: 'a',
        name: 'Boundary Slug Store',
      },
    ];

    const seenOrParams: string[] = [];
    let activeStore = merchantStore;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const table = url.pathname.replace('/rest/v1/', '');
      const offset = Number(url.searchParams.get('offset') ?? 0);
      if (table === 'merchants') {
        const orParam = url.searchParams.get('or') ?? '';
        seenOrParams.push(orParam);
        const match = orParam.match(
          /^\(slug\.eq\."([^"\\]*)",platform_shop_id\.eq\."([^"\\]*)"\)$/
        );
        const matched = match
          ? activeStore.filter(
              (m) => m.slug === match[1] || m.platform_shop_id === match[2]
            )
          : [];
        return new Response(JSON.stringify(matched.slice(0, 1)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (table === 'products') {
        return new Response(JSON.stringify(offset > 0 ? [] : []), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/*',
          },
        });
      }
      return new Response('[]', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const ankerBase = await getMerchantProfileBase('  anker.vn  ');
    assert.ok(ankerBase);
    assert.equal(ankerBase.profile.id, DOTTED_MERCHANT_ID);
    assert.equal(
      seenOrParams.at(-1),
      '(slug.eq."anker.vn",platform_shop_id.eq."anker.vn")'
    );

    const tiktokBase = await getMerchantProfileBase('viettel.store');
    assert.ok(tiktokBase);
    assert.equal(tiktokBase.profile.id, TIKTOK_MERCHANT_ID);
    assert.equal(
      seenOrParams.at(-1),
      '(slug.eq."viettel.store",platform_shop_id.eq."viettel.store")'
    );

    // Boundary lengths: 1-char and 120-char identifiers pass.
    const singleCharBase = await getMerchantProfileBase('a');
    assert.ok(singleCharBase);
    assert.equal(singleCharBase.profile.id, BOUNDARY_MERCHANT_ID);
    const maxLenBase = await getMerchantProfileBase(maxLenSlug);
    assert.ok(maxLenBase);
    assert.equal(maxLenBase.profile.id, BOUNDARY_MERCHANT_ID);

    // When `anker.vn` does not exist, looking up `anker.vn` must return null
    // and never collide with dot-stripped `ankervn`.
    activeStore = merchantStore.filter((m) => m.id !== DOTTED_MERCHANT_ID);
    assert.equal(await getMerchantProfileBase('anker.vn'), null);

    // Malformed / injection inputs are rejected before issuing any PostgREST query.
    seenOrParams.length = 0;
    const rejectedInputs = [
      '',
      '   ',
      '.',
      '..',
      '.anker.vn',
      'anker.vn.',
      'anker..vn',
      '-anker',
      '---',
      '_anker',
      '__proto__',
      'anker.vn,id.eq.1',
      'anker.vn,platform_shop_id.neq.0',
      'anker(1)',
      'or(id.eq.1)',
      'anker"vn',
      'anker.vn",id.eq."1',
      "anker'vn",
      'anker\\vn',
      'anker/vn',
      'anker vn',
      'anker\tvn',
      'anker\nvn',
      'anker\u0000.vn',
      'a'.repeat(121),
      `${maxLenSlug}x`,
      '0',
      'null',
      'undefined',
      'NaN',
      'none',
      'na',
      'true',
      'false',
    ];
    for (const bad of rejectedInputs) {
      assert.equal(
        await getMerchantProfileBase(bad),
        null,
        `expected null for invalid merchant identifier: ${JSON.stringify(bad)}`
      );
    }
    assert.deepEqual(
      seenOrParams,
      [],
      'invalid merchant identifiers must not issue PostgREST queries'
    );
  }

  // 8. Under RATE_ITEM_MODEL, /merchants/[id] resolves variant slugs from
  //    listings, recent reviews, and radar entries to canonical Item URLs via
  //    getItemSlugsFor, and unmeasured baseline review_risk_score resolves to
  //    null for audit exports (DOS/Rate#1821).
  {
    const prevFlag = process.env.RATE_ITEM_MODEL;
    process.env.RATE_ITEM_MODEL = 'item';
    const ITEM_ID = '00000000-0000-4000-b000-000000001821';
    const VARIANT_SLUG = 'phone-1217-256gb';
    const CANONICAL_ITEM_SLUG = 'phone-1217';
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url
        );
        const table = url.pathname.replace('/rest/v1/', '');
        const query = decodeURIComponent(url.search);
        const offset = Number(url.searchParams.get('offset') ?? 0);
        if (offset > 0) {
          return new Response('[]', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        let body: unknown = [];
        if (table === 'merchants') {
          body = [{ ...merchantRow, review_risk_score: 5, metadata: {} }];
        } else if (table === 'products') {
          body = [listingRow];
        } else if (table === 'master_products') {
          body = query.includes('item_id')
            ? [{ slug: VARIANT_SLUG, item_id: ITEM_ID }]
            : [
                {
                  id: MASTER_ID,
                  slug: VARIANT_SLUG,
                  name: 'Phone 1217 256GB',
                  brand: 'X',
                  category_id: null,
                  metadata: { category_slug: 'smartphones' },
                  min_price: 9_000_000,
                  max_price: 9_000_000,
                  merchant_count: 1,
                },
              ];
        } else if (table === 'items') {
          body = [{ id: ITEM_ID, slug: CANONICAL_ITEM_SLUG }];
        } else if (table === 'reviews') {
          body = [];
        }
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/*',
          },
        });
      }) as typeof fetch;

      const { getItemSlugsFor } =
        await import('../../server/rate/item-directory');
      const {
        collectMerchantPageProductSlugs,
        resolveMerchantProductHref,
        resolveMerchantReviewRiskScore,
      } = await import('../../app/[locale]/merchants/[id]/page');
      const { buildMerchantAuditCsv, buildMerchantAuditJson } =
        await import('../../components/merchants/MerchantShareAuditButton');

      const base = await getMerchantProfileBase(MERCHANT_ID);
      assert.ok(base);
      assert.equal(
        base.profile.listings[0]?.master_product?.slug,
        VARIANT_SLUG
      );
      assert.equal(
        resolveMerchantReviewRiskScore(base.profile),
        null,
        'unmeasured store (total_reviews === 0) resolves reviewRiskScore to null despite baseline 5'
      );

      const auditProps = {
        merchantName: base.profile.name,
        platform: base.profile.platform,
        platformShopId: base.profile.platform_shop_id,
        isOfficial: base.profile.is_official,
        trustScore: base.profile.trust_score,
        trustLevelLabel: 'Trusted',
        dosafeRiskScore: base.profile.dosafe_risk_score,
        reviewSeedingRiskScore: resolveMerchantReviewRiskScore(base.profile),
        authenticReviews: base.profile.review_risk_breakdown.authentic_count,
        totalReviews: base.profile.review_risk_breakdown.total_reviews,
        flaggedReviews: 0,
        productCount: base.profile.product_count,
      };
      assert.equal(
        buildMerchantAuditJson(auditProps).merchant.reviewSeedingRiskScore,
        null
      );
      const csvLines = buildMerchantAuditCsv(auditProps)
        .replace(/^\uFEFF/, '')
        .split('\n');
      const headers = csvLines[0]!.split(',');
      const cells = csvLines[1]!.split(',');
      assert.equal(cells[headers.indexOf('SeedingRisk(/100)')], '');

      const slugs = collectMerchantPageProductSlugs(
        {
          ...base.profile,
          recent_reviews: [{ master_slug: VARIANT_SLUG }] as never,
        },
        [
          {
            productSlug: VARIANT_SLUG,
            productHref: `/smartphones/${VARIANT_SLUG}`,
          },
        ]
      );
      const itemSlugBySlug = await getItemSlugsFor(slugs);
      assert.deepEqual(itemSlugBySlug, { [VARIANT_SLUG]: CANONICAL_ITEM_SLUG });
      assert.equal(
        resolveMerchantProductHref({
          categorySlug: 'smartphones',
          productSlug: VARIANT_SLUG,
          itemSlugBySlug,
        }),
        `/smartphones/${CANONICAL_ITEM_SLUG}`
      );
      assert.equal(
        resolveMerchantProductHref({
          categorySlug: 'smartphones',
          productSlug: VARIANT_SLUG,
          hash: '#jreviews-section',
          itemSlugBySlug,
        }),
        `/smartphones/${CANONICAL_ITEM_SLUG}#jreviews-section`
      );
    } finally {
      if (prevFlag === undefined) {
        delete process.env.RATE_ITEM_MODEL;
      } else {
        process.env.RATE_ITEM_MODEL = prevFlag;
      }
    }
  }

  // 9. Windowed discount analysis & sold-out-only master skipping (DOS/Rate#4302, #4309, #4322):
  //    only buyable listings in [offset, offset + limit) trigger per-master reads,
  //    page boundaries stay anchored to stored price order, out-of-window rows
  //    explicitly carry `discount_analysis: null`, merchant-level min/max price
  //    spans all valid buyable listings (analyzed inside window, stored outside),
  //    and #329/#1240/#1248 guarantees hold.
  {
    const makeUuid = (prefix: string, idx: number) =>
      `00000000-0000-4000-${prefix}-${String(idx).padStart(12, '0')}`;
    const totalBuyable = 22;
    const soldOutOnlyMasterId = makeUuid('9430', 999);
    const soldOutOnlyListingId = makeUuid('a430', 999);
    const multiListings = Array.from({ length: totalBuyable }, (_, i) => ({
      ...listingRow,
      id: makeUuid('a430', i + 1),
      title: `Phone #${i + 1}`,
      price_current: (i + 1) * 1_000_000,
      price_original: (i + 1) * 1_200_000,
      availability: 'in_stock',
      cluster_id: makeUuid('9430', i + 1),
    }));
    multiListings.push({
      ...listingRow,
      id: soldOutOnlyListingId,
      title: 'Sold Out Phone',
      price_current: 500_000,
      price_original: 900_000,
      availability: 'out_of_stock',
      cluster_id: soldOutOnlyMasterId,
    });
    installFetch({ listings: multiListings });
    const base = await getMerchantProfileBase(MERCHANT_ID);
    assert.ok(base);
    assert.equal(base.profile.listings.length, totalBuyable + 1);
    assert.equal(base.profile.listings.at(-1)?.id, soldOutOnlyListingId);

    // 9a. Window [0, 10) reads ONLY the first 10 masters, preserves page boundary
    //     even when a verdict raises listing #1's price past listing #11, keeps
    //     #1240 verdict-price consistency, and computes min/max across all valid
    //     merchant listings (analyzed inside window + stored outside, excluding sold-out).
    const page1Masters: string[] = [];
    const page1Profile = await attachMerchantDiscountAnalysis(
      base,
      {
        offers: async (masterId) => {
          page1Masters.push(masterId);
          return [];
        },
        priceHistory: async (masterId) => {
          const idx = Number(masterId.slice(-12));
          const listingId = makeUuid('a430', idx);
          // Listing #1 jumps to 15M (above listing #11's 11M); must stay in page 1!
          const updatedPrice = idx === 1 ? 15_000_000 : idx * 1_000_000;
          return {
            ...emptyHistory,
            byOffer: {
              [listingId]: {
                ...analysis,
                product_id: listingId,
                price_current: updatedPrice,
                price_original: updatedPrice + 2_000_000,
                verdict: idx === 1 ? 'fake_discount' : 'genuine_deal',
              },
            },
          };
        },
      },
      { window: { offset: 0, limit: 10 } }
    );
    assert.equal(
      page1Masters.length,
      10,
      'window [0, 10) must read only 10 masters, not all 23'
    );
    assert.deepEqual(
      page1Masters.slice().sort(),
      Array.from({ length: 10 }, (_, i) => makeUuid('9430', i + 1)).sort()
    );
    assert.equal(page1Profile.listings.length, totalBuyable + 1);
    // Page 1 rows stay inside [0, 10), sorted by their displayed prices (#1 jumped to end of page 1).
    assert.equal(page1Profile.listings[0]?.id, makeUuid('a430', 2));
    assert.equal(page1Profile.listings[9]?.id, makeUuid('a430', 1));
    assert.equal(page1Profile.listings[9]?.price_current, 15_000_000);
    assert.equal(page1Profile.listings[9]?.price_original, 17_000_000);
    assert.equal(
      page1Profile.listings[9]?.discount_analysis?.verdict,
      'fake_discount'
    );
    // Page 2 starts cleanly at listing #11 with untouched stored price and explicit own null analysis.
    assert.equal(page1Profile.listings[10]?.id, makeUuid('a430', 11));
    assert.equal(page1Profile.listings[10]?.price_current, 11_000_000);
    assert.equal(
      Object.hasOwn(page1Profile.listings[10]!, 'discount_analysis'),
      true
    );
    assert.equal(page1Profile.listings[10]?.discount_analysis, null);
    assert.notEqual(page1Profile.listings[10], base.profile.listings[10]);
    // Whole-merchant min/max spans all valid buyable listings: #1 jumped to 15M
    // inside the window so #2 (2M) is the effective min, while #22 (22M) outside
    // the window remains the merchant max and sold-out #999 (500k) is excluded.
    assert.equal(page1Profile.min_price, 2_000_000);
    assert.equal(page1Profile.max_price, 22_000_000);
    // Base profile remains unmutated.
    assert.equal(base.profile.listings[0]?.discount_analysis, null);
    assert.equal(base.profile.listings[0]?.price_current, 1_000_000);

    // 9b. Overflow window [10, 20) reads ONLY masters 11..20 and attaches verdicts to slice.
    const page2Masters: string[] = [];
    const page2Profile = await attachMerchantDiscountAnalysis(
      base,
      {
        offers: async (masterId) => {
          page2Masters.push(masterId);
          return [];
        },
        priceHistory: async (masterId) => {
          const idx = Number(masterId.slice(-12));
          const listingId = makeUuid('a430', idx);
          return {
            ...emptyHistory,
            byOffer: {
              [listingId]: {
                ...analysis,
                product_id: listingId,
                price_current: idx * 1_000_000,
                price_original: idx * 1_200_000,
                verdict: 'genuine_deal',
              },
            },
          };
        },
      },
      { window: { offset: 10, limit: 10 } }
    );
    assert.equal(page2Masters.length, 10);
    assert.deepEqual(
      page2Masters.slice().sort(),
      Array.from({ length: 10 }, (_, i) => makeUuid('9430', i + 11)).sort()
    );
    assert.equal(
      Object.hasOwn(page2Profile.listings[0]!, 'discount_analysis'),
      true
    );
    assert.equal(page2Profile.listings[0]?.discount_analysis, null);
    assert.equal(
      page2Profile.listings[10]?.discount_analysis?.verdict,
      'genuine_deal'
    );
    assert.equal(
      page2Profile.listings[19]?.discount_analysis?.verdict,
      'genuine_deal'
    );
    assert.equal(
      Object.hasOwn(page2Profile.listings[20]!, 'discount_analysis'),
      true
    );
    assert.equal(page2Profile.listings[20]?.discount_analysis, null);
    // Page 2 still reports the consistent whole-merchant price range (1M from #1
    // up to 22M from #22, excluding sold-out #999 at 500k) while reading only 10 masters.
    assert.equal(page2Profile.min_price, 1_000_000);
    assert.equal(page2Profile.max_price, 22_000_000);

    // 9b1. Paginated page 1 and page 2 report identical merchant-wide min/max when
    //      analyzed prices match stored prices, and reflect analyzed prices inside
    //      the window when they extend beyond out-of-window stored bounds (DOS/Rate#4322).
    {
      const consistentPage1Masters: string[] = [];
      const consistentPage1 = await attachMerchantDiscountAnalysis(
        base,
        {
          offers: async (masterId) => {
            consistentPage1Masters.push(masterId);
            return [];
          },
          priceHistory: async (masterId) => {
            const idx = Number(masterId.slice(-12));
            const listingId = makeUuid('a430', idx);
            return {
              ...emptyHistory,
              byOffer: {
                [listingId]: {
                  ...analysis,
                  product_id: listingId,
                  price_current: idx * 1_000_000,
                  price_original: idx * 1_200_000,
                  verdict: 'genuine_deal',
                },
              },
            };
          },
        },
        { window: { offset: 0, limit: 10 } }
      );
      assert.equal(consistentPage1Masters.length, 10);
      assert.equal(consistentPage1.min_price, page2Profile.min_price);
      assert.equal(consistentPage1.max_price, page2Profile.max_price);
      assert.equal(consistentPage1.min_price, 1_000_000);
      assert.equal(consistentPage1.max_price, 22_000_000);

      const extendedMasters: string[] = [];
      const extendedPage1 = await attachMerchantDiscountAnalysis(
        base,
        {
          offers: async (masterId) => {
            extendedMasters.push(masterId);
            return [];
          },
          priceHistory: async (masterId) => {
            const idx = Number(masterId.slice(-12));
            const listingId = makeUuid('a430', idx);
            const effectivePrice =
              idx === 2 ? 750_000 : idx === 3 ? 25_000_000 : idx * 1_000_000;
            return {
              ...emptyHistory,
              byOffer: {
                [listingId]: {
                  ...analysis,
                  product_id: listingId,
                  price_current: effectivePrice,
                  price_original: effectivePrice + 1_000_000,
                  verdict: 'genuine_deal',
                },
              },
            };
          },
        },
        { window: { offset: 0, limit: 10 } }
      );
      assert.equal(extendedMasters.length, 10);
      assert.equal(extendedPage1.min_price, 750_000);
      assert.equal(extendedPage1.max_price, 25_000_000);
    }

    // 9b2. Out-of-window base listings lacking a `discount_analysis` key are explicitly mapped
    //      to `{ ...l, discount_analysis: null }` (DOS/Rate#4309).
    {
      const strippedListings = base.profile.listings.map((listing) => {
        const copy = { ...listing } as Record<string, unknown>;
        delete copy.discount_analysis;
        return copy as unknown as (typeof base.profile.listings)[number];
      });
      const strippedBase = {
        ...base,
        profile: {
          ...base.profile,
          listings: strippedListings,
        },
      };
      const windowed = await attachMerchantDiscountAnalysis(
        strippedBase,
        {
          offers: async () => [],
          priceHistory: async () => ({ ...emptyHistory, byOffer: {} }),
        },
        { window: { offset: 5, limit: 3 } }
      );
      for (const idx of [0, 4, 8, strippedListings.length - 1]) {
        const row = windowed.listings[idx]!;
        assert.equal(
          Object.hasOwn(row, 'discount_analysis'),
          true,
          `out-of-window listing #${idx} must have own discount_analysis property`
        );
        assert.equal(row.discount_analysis, null);
        assert.equal(
          Object.hasOwn(strippedListings[idx]!, 'discount_analysis'),
          false,
          'stripped base listing must remain unmutated'
        );
      }
      assert.equal(windowed.min_price, 1_000_000);
      assert.equal(windowed.max_price, 22_000_000);
    }

    // 9c. Sold-out-only master is skipped in BOTH windowed and full modes (#1248).
    const tailMasters: string[] = [];
    const tailProfile = await attachMerchantDiscountAnalysis(
      base,
      {
        offers: async (masterId) => {
          tailMasters.push(masterId);
          return [];
        },
        priceHistory: async () => ({ ...emptyHistory, byOffer: {} }),
      },
      { window: { offset: 20, limit: 10 } }
    );
    assert.deepEqual(tailMasters.slice().sort(), [
      makeUuid('9430', 21),
      makeUuid('9430', 22),
    ]);
    assert.equal(
      tailMasters.includes(soldOutOnlyMasterId),
      false,
      'sold-out-only master must not be read in windowed mode'
    );
    assert.equal(tailProfile.listings.at(-1)?.discount_analysis, null);

    const fullMasters: string[] = [];
    await attachMerchantDiscountAnalysis(base, {
      offers: async (masterId) => {
        fullMasters.push(masterId);
        return [];
      },
      priceHistory: async () => ({ ...emptyHistory, byOffer: {} }),
    });
    assert.equal(fullMasters.length, totalBuyable);
    assert.equal(
      fullMasters.includes(soldOutOnlyMasterId),
      false,
      'sold-out-only master must not be read in full mode'
    );

    // 9d. Empty / out-of-range windows make zero reader calls while preserving
    //     merchant-wide stored min/max (null only when no buyable listings exist);
    //     window read errors throw (#329, #4309, #4322).
    let zeroReads = 0;
    const outOfRangeProfile = await attachMerchantDiscountAnalysis(
      base,
      {
        offers: async () => {
          zeroReads += 1;
          return [];
        },
        priceHistory: async () => ({ ...emptyHistory, byOffer: {} }),
      },
      { window: { offset: 100, limit: 10 } }
    );
    const zeroLimitProfile = await attachMerchantDiscountAnalysis(
      base,
      {
        offers: async () => {
          zeroReads += 1;
          return [];
        },
        priceHistory: async () => ({ ...emptyHistory, byOffer: {} }),
      },
      { window: { offset: 0, limit: 0 } }
    );
    assert.equal(zeroReads, 0);
    assert.equal(outOfRangeProfile.min_price, 1_000_000);
    assert.equal(outOfRangeProfile.max_price, 22_000_000);
    assert.equal(zeroLimitProfile.min_price, 1_000_000);
    assert.equal(zeroLimitProfile.max_price, 22_000_000);

    const allSoldOutBase = {
      ...base,
      profile: {
        ...base.profile,
        listings: [base.profile.listings.at(-1)!],
      },
    };
    const allSoldOutProfile = await attachMerchantDiscountAnalysis(
      allSoldOutBase,
      {
        offers: async () => {
          zeroReads += 1;
          return [];
        },
        priceHistory: async () => ({ ...emptyHistory, byOffer: {} }),
      },
      { window: { offset: 0, limit: 10 } }
    );
    assert.equal(zeroReads, 0);
    assert.equal(allSoldOutProfile.min_price, null);
    assert.equal(allSoldOutProfile.max_price, null);

    await assert.rejects(
      attachMerchantDiscountAnalysis(
        base,
        {
          offers: async () => {
            throw new Error('window offers unavailable');
          },
          priceHistory: async () => ({ ...emptyHistory, byOffer: {} }),
        },
        { window: { offset: 0, limit: 10 } }
      ),
      /window offers unavailable/
    );

    // 9e. End-to-end overflow API (?offset=10&limit=10) reads offers/price_history
    //     ONLY for the 10 masters in the requested page and returns accurate
    //     discount_analysis verdicts for that slice (DOS/Rate#4302).
    {
      const queriedTrustClusterIds = new Set<string>();
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url
        );
        const table = url.pathname.replace('/rest/v1/', '');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        let body: unknown = [];
        if (table === 'merchants') {
          body = [merchantRow];
        } else if (table === 'products') {
          body = offset > 0 ? [] : multiListings;
        } else if (table === 'master_products') {
          body = Array.from({ length: totalBuyable }, (_, i) => ({
            id: makeUuid('9430', i + 1),
            slug: `phone-4302-${i + 1}`,
            name: `Phone #${i + 1}`,
            brand: 'X',
            category_id: null,
            metadata: { category_slug: 'smartphones' },
            min_price: (i + 1) * 1_000_000,
            max_price: (i + 1) * 1_000_000,
            merchant_count: 1,
          }));
        } else if (table === 'v_products_with_merchant_trust') {
          const clusterParam = url.searchParams.get('cluster_id') ?? '';
          const clusterId = clusterParam.replace(/^eq\./, '');
          if (clusterId) queriedTrustClusterIds.add(clusterId);
          const matched = multiListings.filter(
            (row) => row.cluster_id === clusterId
          );
          body =
            offset > 0
              ? []
              : matched.map((row) => ({
                  id: row.id,
                  merchant_id: MERCHANT_ID,
                  platform: 'shopee',
                  title: row.title,
                  price_current: row.price_current,
                  price_original: row.price_original,
                  currency: 'VND',
                  stock: row.stock,
                  historical_sold: row.historical_sold,
                  rating_star: row.rating_star,
                  rating_count: row.rating_count,
                  url: row.url,
                  cluster_id: row.cluster_id,
                  merchant_name: merchantRow.name,
                  merchant_slug: merchantRow.slug,
                  merchant_is_official: merchantRow.is_official,
                  merchant_rating_star: 4.8,
                  merchant_location: null,
                  threat_risk_score: 10,
                  review_risk_score: 5,
                  review_risk_breakdown: null,
                }));
        } else if (table === 'price_history') {
          const prodIn = url.searchParams.get('product_id') ?? '';
          const ids = prodIn
            .replace(/^in\.\(/, '')
            .replace(/\)$/, '')
            .split(',')
            .filter(Boolean);
          body = ids.flatMap((pid) => {
            const matched = multiListings.find((row) => row.id === pid);
            if (!matched) return [];
            const basePrice = matched.price_current;
            return [
              {
                id: `${pid}-ph-1`,
                product_id: pid,
                price: basePrice,
                price_original: matched.price_original,
                recorded_at: '2026-12-10T00:00:00Z',
                source: 'crawler',
              },
              {
                id: `${pid}-ph-2`,
                product_id: pid,
                price: Math.round(basePrice * 1.25),
                price_original: Math.round(basePrice * 1.3),
                recorded_at: '2026-11-20T00:00:00Z',
                source: 'crawler',
              },
              {
                id: `${pid}-ph-3`,
                product_id: pid,
                price: Math.round(basePrice * 1.25),
                price_original: Math.round(basePrice * 1.3),
                recorded_at: '2026-11-01T00:00:00Z',
                source: 'crawler',
              },
            ];
          });
        }
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-range': '0-0/*',
          },
        });
      }) as typeof fetch;

      const merchantRoute =
        await import('../../app/api/v1/rate/merchants/[id]/route');
      const res = await merchantRoute.GET(
        new Request(
          `https://rate.vn/api/v1/rate/merchants/${MERCHANT_ID}?locale=en&offset=10&limit=10`
        ),
        { params: Promise.resolve({ id: MERCHANT_ID }) }
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        data: {
          product_count: number;
          min_price: number | null;
          max_price: number | null;
          listings: Array<{
            id: string;
            discount_analysis: { verdict?: string } | null;
          }>;
        };
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.product_count, totalBuyable + 1);
      // Paginated API still reports the full merchant-wide price range (1M..22M)
      // while running discount analysis only on the requested [10, 20) window.
      assert.equal(body.data.min_price, 1_000_000);
      assert.equal(body.data.max_price, 22_000_000);
      assert.equal(body.data.listings.length, 10);
      assert.deepEqual(
        Array.from(queriedTrustClusterIds).sort(),
        Array.from({ length: 10 }, (_, i) => makeUuid('9430', i + 11)).sort(),
        'overflow API must query offers/price history ONLY for masters in [10, 20)'
      );
      for (let i = 0; i < 10; i += 1) {
        const listing = body.data.listings[i]!;
        assert.equal(listing.id, makeUuid('a430', i + 11));
        assert.ok(
          listing.discount_analysis && listing.discount_analysis.verdict,
          `overflow listing #${i + 11} must carry a computed discount verdict`
        );
      }
    }

    // 9f. Full-merchant offer audit (`auditMerchantProfileOffers`) evaluates
    //     strikethrough discounts outside the 10-row display window so clean
    //     official stores with a discounted listing at index 12 still qualify
    //     for verified_safe while out-of-window fake discounts are caught, and
    //     stale `observed_at` listings are excluded from activeOfferCount.
    {
      const { auditMerchantProfileOffers } = await import('../rate-api');
      const { evaluateMerchantTrustBadge } =
        await import('../merchant-trust-badge');
      const freshIso = new Date().toISOString();
      const staleIso = '2024-01-01T00:00:00.000Z';

      const makeBase = (
        overrides: Partial<{
          outOfWindowVerdict: 'genuine_deal' | 'fake_discount' | null;
          allStale: boolean;
        }> = {}
      ) => {
        const listingMasterIds: Record<string, string> = {};
        const listings = Array.from({ length: 14 }, (_, idx) => {
          const id = makeUuid('b481', idx + 1);
          const masterId = makeUuid('c481', idx + 1);
          listingMasterIds[id] = masterId;
          const isDiscountedOutOfWindow = idx === 12;
          return {
            id,
            platform: 'shopee',
            platform_item_id: `item-${idx + 1}`,
            title: `Phone #${idx + 1}`,
            price_current: (idx + 1) * 1_000_000,
            price_original: isDiscountedOutOfWindow
              ? (idx + 1) * 1_000_000 + 2_000_000
              : null,
            currency: 'VND' as const,
            stock: 10,
            historical_sold: 5,
            historical_sold_display: null,
            rating_star: 4.9,
            rating_count: 20,
            url: `https://shopee.vn/p-i.1.${idx + 1}`,
            image: null,
            availability: 'in_stock' as const,
            observed_at: overrides.allStale ? staleIso : freshIso,
            master_product: null,
            discount_analysis: null,
          };
        });
        const baseForAudit = {
          profile: {
            ...base.profile,
            listings,
          },
          listingMasterIds,
        };
        const auditedMasters: string[] = [];
        const readers = {
          offers: async (masterId: string) => {
            auditedMasters.push(masterId);
            return [];
          },
          priceHistory: async (masterId: string) => {
            const targetId = makeUuid('b481', 13);
            if (
              masterId === makeUuid('c481', 13) &&
              overrides.outOfWindowVerdict
            ) {
              return {
                ...emptyHistory,
                byOffer: {
                  [targetId]: {
                    product_id: targetId,
                    merchant_name: 'Shop',
                    platform: 'shopee',
                    price_current: 13_000_000,
                    price_original: 15_000_000,
                    claimed_discount_pct: 13.3,
                    real_discount_vs_median_pct: 10,
                    historical_min_price: 13_000_000,
                    historical_max_price: 15_000_000,
                    historical_median_price: 14_500_000,
                    observation_count: 5,
                    verdict: overrides.outOfWindowVerdict,
                    badge_label: overrides.outOfWindowVerdict,
                    explanation: 'audited',
                  },
                },
              };
            }
            return { ...emptyHistory, byOffer: {} };
          },
        };
        return { baseForAudit, readers, auditedMasters };
      };

      // Clean out-of-window discounted listing (index 12) audits ONLY master #13
      // and allows verified_safe to pass.
      const cleanCase = makeBase({ outOfWindowVerdict: 'genuine_deal' });
      const cleanAudit = await auditMerchantProfileOffers(
        cleanCase.baseForAudit,
        cleanCase.readers
      );
      assert.deepEqual(cleanCase.auditedMasters, [makeUuid('c481', 13)]);
      assert.deepEqual(cleanAudit, {
        activeOfferCount: 14,
        fakeDiscountCount: 0,
        hasUnauditedDiscount: false,
      });
      const cleanBadge = evaluateMerchantTrustBadge({
        dosafe_risk_score: 5,
        dosafe_risk_known: true,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 20 },
        pricing_risk_score: 5,
        trust_score: 95,
        is_official: true,
        offerCount: cleanAudit.activeOfferCount,
        activeFakeDiscountCount: 0,
      });
      assert.equal(cleanBadge.verifiedSafe, true);

      // Fake discount outside the 10-row window is caught.
      const fakeCase = makeBase({ outOfWindowVerdict: 'fake_discount' });
      const fakeAudit = await auditMerchantProfileOffers(
        fakeCase.baseForAudit,
        fakeCase.readers
      );
      assert.equal(fakeAudit.fakeDiscountCount, 1);
      assert.equal(fakeAudit.hasUnauditedDiscount, false);

      // Stale observed_at listings are excluded from activeOfferCount.
      const staleCase = makeBase({
        outOfWindowVerdict: 'genuine_deal',
        allStale: true,
      });
      const staleAudit = await auditMerchantProfileOffers(
        staleCase.baseForAudit,
        staleCase.readers
      );
      assert.equal(staleAudit.activeOfferCount, 0);
      assert.equal(staleCase.auditedMasters.length, 0);

      // Throwing reader on one master must not fail the audit and must fail
      // closed (`hasUnauditedDiscount = true`).
      const throwingCase = makeBase({ outOfWindowVerdict: 'genuine_deal' });
      const throwingAudit = await auditMerchantProfileOffers(
        throwingCase.baseForAudit,
        {
          offers: async () => {
            throw new Error('transient DB timeout');
          },
          priceHistory: throwingCase.readers.priceHistory,
        }
      );
      assert.equal(throwingAudit.activeOfferCount, 14);
      assert.equal(throwingAudit.fakeDiscountCount, 0);
      assert.equal(throwingAudit.hasUnauditedDiscount, true);

      // Merchant exceeding maxMasters cap audits at most `maxMasters` masters
      // and marks `hasUnauditedDiscount = true` without unbounded fan-out.
      const overCapBase = makeBase({ outOfWindowVerdict: 'genuine_deal' });
      for (let i = 0; i < 6; i += 1) {
        const l = overCapBase.baseForAudit.profile.listings[i]!;
        l.price_original = l.price_current + 1_000_000;
      }
      const overCapAudit = await auditMerchantProfileOffers(
        overCapBase.baseForAudit,
        overCapBase.readers,
        { maxMasters: 3 }
      );
      assert.equal(overCapBase.auditedMasters.length, 3);
      assert.equal(overCapAudit.hasUnauditedDiscount, true);

      // Activated / non-new listing with a strikethrough price must not force
      // `hasUnauditedDiscount = true` for an otherwise clean merchant.
      const nonNewDiscountCase = makeBase({
        outOfWindowVerdict: 'genuine_deal',
      });
      nonNewDiscountCase.baseForAudit.profile.listings[12]!.title =
        '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng';
      const nonNewDiscountAudit = await auditMerchantProfileOffers(
        nonNewDiscountCase.baseForAudit,
        nonNewDiscountCase.readers
      );
      assert.equal(nonNewDiscountCase.auditedMasters.length, 0);
      assert.equal(nonNewDiscountAudit.hasUnauditedDiscount, false);

      // Hanging in-flight reader must be bounded by `timeoutMs` and fail closed
      // (`hasUnauditedDiscount = true`) without blocking SSR.
      const hangingCase = makeBase({ outOfWindowVerdict: 'genuine_deal' });
      const startedAt = Date.now();
      const timedOutAudit = await auditMerchantProfileOffers(
        hangingCase.baseForAudit,
        {
          offers: () => new Promise(() => undefined),
          priceHistory: hangingCase.readers.priceHistory,
        },
        { timeoutMs: 25 }
      );
      const elapsedMs = Date.now() - startedAt;
      assert.equal(timedOutAudit.hasUnauditedDiscount, true);
      assert.ok(
        elapsedMs < 500,
        `expected timeout-bounded audit (<500ms), got ${elapsedMs}ms`
      );
    }
  }

  console.warn('  ✅ merchant profile reads suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
