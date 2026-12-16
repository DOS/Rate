/**
 * Unit tests for two-step newest-60 review lookup in `getRatePlatformStats()`
 * (DOS/Rate#4153).
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

import {
  RateDataUnavailableError,
  getRatePlatformStats,
  resetRateClientForTests,
} from '@/lib/rate-api';

interface CapturedRequest {
  url: URL;
  method: string;
}

const SAMPLE_MASTER = {
  id: 'mp-4153-phone',
  slug: 'samsung-galaxy-s25-ultra',
  name: 'Samsung Galaxy S25 Ultra',
  brand: 'Samsung',
  model: 'Galaxy S25 Ultra',
  category_id: 'cat-smartphones',
  authentic_review_count: 12,
  key_specs: null,
  metadata: { category_slug: 'smartphones' },
  specifications: { category_slug: 'smartphones' },
};

const SAMPLE_CATEGORY = {
  id: 'cat-smartphones',
  parent_id: null,
  name: 'Smartphones',
  slug: 'smartphones',
  icon: 'smartphone',
  display_order: 1,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function headCountResponse(total: number): Response {
  return new Response(null, {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'content-range': `0-0/${total}`,
    },
  });
}

interface MockStatsBackendOptions {
  onReviewsStep1?: (url: URL) => Response;
  onReviewsStep2?: (url: URL) => Response;
  productsRows?: Array<{
    id: string;
    title: string;
    cluster_id: string | null;
  }>;
}

function createStatsFetchMock(options: MockStatsBackendOptions = {}): {
  fetchMock: typeof fetch;
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  let masterPageReturned = false;
  let itemLinkPageReturned = false;

  const fetchMock: typeof fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method });

    if (url.pathname.endsWith('/rest/v1/categories')) {
      return jsonResponse([SAMPLE_CATEGORY]);
    }

    if (url.pathname.endsWith('/rest/v1/master_products')) {
      if ((url.searchParams.get('select') ?? '').includes('item_id')) {
        if (itemLinkPageReturned) {
          return jsonResponse([]);
        }
        itemLinkPageReturned = true;
        return jsonResponse([{ id: SAMPLE_MASTER.id, item_id: null }]);
      }
      if (masterPageReturned) {
        return jsonResponse([]);
      }
      masterPageReturned = true;
      return jsonResponse([SAMPLE_MASTER]);
    }

    if (url.pathname.endsWith('/rest/v1/products') && method === 'HEAD') {
      return headCountResponse(250);
    }
    if (url.pathname.endsWith('/rest/v1/merchants') && method === 'HEAD') {
      return headCountResponse(40);
    }
    if (url.pathname.endsWith('/rest/v1/price_history') && method === 'HEAD') {
      return headCountResponse(5000);
    }
    if (url.pathname.endsWith('/rest/v1/reviews') && method === 'HEAD') {
      return headCountResponse(1200);
    }
    if (url.pathname.endsWith('/rest/v1/review_flags') && method === 'HEAD') {
      return headCountResponse(0);
    }

    if (url.pathname.endsWith('/rest/v1/reviews') && method === 'GET') {
      if (url.searchParams.has('id')) {
        if (options.onReviewsStep2) {
          return options.onReviewsStep2(url);
        }
        return jsonResponse([]);
      }
      if (options.onReviewsStep1) {
        return options.onReviewsStep1(url);
      }
      return jsonResponse([]);
    }

    if (
      url.pathname.endsWith('/rest/v1/products') &&
      method === 'GET' &&
      (url.searchParams.get('id') ?? '').startsWith('in.(')
    ) {
      return jsonResponse(
        options.productsRows ?? [
          {
            id: 'prod-4153-1',
            title: 'Samsung Galaxy S25 Ultra 256GB Official',
            cluster_id: 'mp-4153-phone',
          },
        ]
      );
    }

    return jsonResponse([]);
  };

  return { fetchMock, requests };
}

describe('getRatePlatformStats two-step newest-60 review lookup (#4153)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetRateClientForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetRateClientForTests();
  });

  it('fetches ordered IDs first (created_at DESC, id DESC, limit 60), then REVIEW_SELECT by id IN (...), preserving exact Step 1 order', async () => {
    const { fetchMock, requests } = createStatsFetchMock({
      onReviewsStep1: () =>
        jsonResponse([
          { id: 'rev-tie-z' },
          { id: 'rev-tie-a' },
          // Duplicate and malformed entries must be deduplicated/ignored before Step 2.
          { id: 'rev-tie-a' },
          { id: '   ' },
          { id: '' },
          { id: null },
          { id: 'rev-older' },
        ]),
      onReviewsStep2: () =>
        // Return rows in scrambled order compared to Step 1.
        jsonResponse([
          {
            id: 'rev-older',
            product_id: 'prod-4153-1',
            author_name: 'Lan',
            rating_star: 4,
            comment: 'Solid camera zoom and clean One UI experience.',
            created_at: '2026-12-15T09:00:00.000Z',
            review_flags: {
              verdict: 'authentic',
              fake_probability: 0.05,
              flag_category: 'authentic',
              include_in_rating: true,
              reason: 'Detailed usage feedback',
              signals: {},
            },
            review_points: [
              {
                kind: 'pro',
                criterion_key: 'camera',
                body: 'Sharp 5x telephoto shots',
                method: 'user',
              },
            ],
          },
          {
            id: 'rev-tie-a',
            product_id: 'prod-4153-1',
            author_name: 'Binh',
            rating_star: 5,
            comment: 'Fast Snapdragon chip and bright anti-reflective display.',
            created_at: '2026-12-16T10:00:00.000Z',
            review_flags: [],
            review_points: [],
          },
          {
            id: 'rev-tie-z',
            product_id: 'prod-4153-1',
            author_name: 'Minh',
            rating_star: 5,
            comment: 'Battery easily lasts two full workdays on 5G.',
            created_at: '2026-12-16T10:00:00.000Z',
            review_flags: {
              verdict: 'suspicious',
              fake_probability: 0.72,
              flag_category: 'low_value_coin_spam',
              include_in_rating: false,
              reason: 'Template promotional phrasing',
              signals: { template: true },
            },
            review_points: [],
          },
        ]),
    });
    globalThis.fetch = fetchMock;

    const stats = await getRatePlatformStats();

    const reviewGetReqs = requests.filter(
      (req) =>
        req.url.pathname.endsWith('/rest/v1/reviews') && req.method === 'GET'
    );
    assert.equal(
      reviewGetReqs.length,
      2,
      'must issue exactly two GET queries against reviews'
    );

    const step1 = reviewGetReqs[0]!.url;
    assert.equal(step1.searchParams.get('select'), 'id');
    assert.equal(step1.searchParams.get('order'), 'created_at.desc,id.desc');
    assert.equal(step1.searchParams.get('limit'), '60');
    assert.equal(step1.searchParams.get('id'), null);

    const step2 = reviewGetReqs[1]!.url;
    assert.equal(
      (step2.searchParams.get('select') ?? '').replace(/\s+/g, ''),
      '*,review_flags(*),review_points(kind,criterion_key,body,method)'
    );
    assert.equal(
      step2.searchParams.get('id'),
      'in.(rev-tie-z,rev-tie-a,rev-older)'
    );
    assert.equal(step2.searchParams.get('order'), null);

    // Exact Step 1 order must be restored regardless of Step 2 return order.
    assert.deepEqual(
      stats.recentReviewsSample.map((r) => r.id),
      ['rev-tie-z', 'rev-tie-a', 'rev-older']
    );

    // Embedded review_flags and review_points still map identically.
    assert.equal(stats.recentReviewsSample[0]?.verdict, 'suspicious');
    assert.equal(
      stats.recentReviewsSample[0]?.flag_category,
      'low_value_coin_spam'
    );
    assert.equal(stats.recentReviewsSample[0]?.include_in_rating, false);
    assert.equal(stats.recentReviewsSample[2]?.verdict, 'authentic');
    assert.ok(stats.recentReviewsSample[2]?.trust_assessment);
  });

  it('skips Step 2 and returns empty recentReviewsSample when Step 1 returns no valid IDs', async () => {
    let step2Called = false;
    const { fetchMock, requests } = createStatsFetchMock({
      onReviewsStep1: () => jsonResponse([]),
      onReviewsStep2: () => {
        step2Called = true;
        return jsonResponse([]);
      },
    });
    globalThis.fetch = fetchMock;

    const stats = await getRatePlatformStats();

    assert.equal(
      step2Called,
      false,
      'Step 2 must not run when Step 1 is empty'
    );
    const reviewGetReqs = requests.filter(
      (req) =>
        req.url.pathname.endsWith('/rest/v1/reviews') && req.method === 'GET'
    );
    assert.equal(reviewGetReqs.length, 1);
    assert.deepEqual(stats.recentReviewsSample, []);
    assert.equal(stats.totalReviewsCount, 1200);
    assert.equal(stats.listingsCount, 250);
  });

  it('skips Step 2 when Step 1 returns only blank or non-string IDs', async () => {
    let step2Called = false;
    const { fetchMock } = createStatsFetchMock({
      onReviewsStep1: () =>
        jsonResponse([{ id: '' }, { id: '   ' }, { id: null }, {}]),
      onReviewsStep2: () => {
        step2Called = true;
        return jsonResponse([]);
      },
    });
    globalThis.fetch = fetchMock;

    const stats = await getRatePlatformStats();

    assert.equal(
      step2Called,
      false,
      'Step 2 must not run when no valid string IDs remain'
    );
    assert.deepEqual(stats.recentReviewsSample, []);
  });

  it('throws RateDataUnavailableError when Step 1 fails', async () => {
    let step2Called = false;
    const { fetchMock } = createStatsFetchMock({
      onReviewsStep1: () =>
        jsonResponse(
          { code: '57014', message: 'canceling statement due to timeout' },
          400
        ),
      onReviewsStep2: () => {
        step2Called = true;
        return jsonResponse([]);
      },
    });
    globalThis.fetch = fetchMock;

    await assert.rejects(
      () => getRatePlatformStats(),
      (err: unknown) => {
        assert.ok(err instanceof RateDataUnavailableError);
        assert.match(err.message, /platform stats/);
        return true;
      }
    );
    assert.equal(
      step2Called,
      false,
      'Step 2 must not run after a Step 1 failure'
    );
  });

  it('throws RateDataUnavailableError when Step 2 fails', async () => {
    let step2Called = false;
    const { fetchMock } = createStatsFetchMock({
      onReviewsStep1: () => jsonResponse([{ id: 'rev-1' }, { id: 'rev-2' }]),
      onReviewsStep2: () => {
        step2Called = true;
        return jsonResponse(
          { code: '57014', message: 'canceling statement due to timeout' },
          400
        );
      },
    });
    globalThis.fetch = fetchMock;

    await assert.rejects(
      () => getRatePlatformStats(),
      (err: unknown) => {
        assert.ok(err instanceof RateDataUnavailableError);
        assert.match(err.message, /platform stats/);
        return true;
      }
    );
    assert.equal(step2Called, true);
  });

  it('safely skips an ID deleted concurrently between Step 1 and Step 2 while preserving remaining order', async () => {
    const { fetchMock } = createStatsFetchMock({
      onReviewsStep1: () =>
        jsonResponse([
          { id: 'rev-newest' },
          { id: 'rev-deleted-mid-flight' },
          { id: 'rev-oldest' },
        ]),
      onReviewsStep2: () =>
        jsonResponse([
          {
            id: 'rev-oldest',
            product_id: 'prod-4153-1',
            author_name: 'Khanh',
            rating_star: 4,
            comment: 'Good value after voucher.',
            created_at: '2026-12-14T08:00:00.000Z',
            review_flags: [],
            review_points: [],
          },
          {
            id: 'rev-newest',
            product_id: 'prod-4153-1',
            author_name: 'Trang',
            rating_star: 5,
            comment: 'Great S Pen responsiveness.',
            created_at: '2026-12-16T12:00:00.000Z',
            review_flags: [],
            review_points: [],
          },
        ]),
    });
    globalThis.fetch = fetchMock;

    const stats = await getRatePlatformStats();

    assert.deepEqual(
      stats.recentReviewsSample.map((r) => r.id),
      ['rev-newest', 'rev-oldest']
    );
  });
});
