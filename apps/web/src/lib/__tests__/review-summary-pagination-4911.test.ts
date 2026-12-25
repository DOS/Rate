import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getMasterProductReviewSummary,
  RateDataUnavailableError,
  resetRateClientForTests,
} from '../rate-api';

interface AnalysisRecord {
  product_id: string;
  total_reviews_analyzed: number;
  authenticity_score: number;
  ai_summary: string | null;
  pros: string[];
  cons: string[];
  analyzed_at: string;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseRange(
  url: URL,
  init?: RequestInit
): { offset: number; limit: number } {
  const headers = new Headers(init?.headers);
  const rangeHeader = headers.get('range') ?? '';
  const parts = rangeHeader.split('-');
  const offset = Number(parts[0] || url.searchParams.get('offset') || 0);
  const fromRangeLimit =
    parts.length === 2 && parts[1] !== ''
      ? Number(parts[1]) - Number(parts[0]) + 1
      : 0;
  const limit = Math.min(
    1_000,
    fromRangeLimit || Number(url.searchParams.get('limit') || 1_000)
  );
  return { offset, limit };
}

function parseInFilterValues(param: string | null): string[] {
  if (!param) return [];
  const match = /^in\.\((.*)\)$/.exec(param);
  if (!match || !match[1]) return [];
  return match[1]
    .split(',')
    .map((v) => v.replace(/^"|"$/g, '').trim())
    .filter(Boolean);
}

async function withStubbedEnv<T>(
  fetchImpl: typeof fetch,
  run: () => Promise<T>
): Promise<T> {
  const urlEnv = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');
  const anonEnv = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');
  const prevUrl = process.env[urlEnv];
  const prevAnon = process.env[anonEnv];
  const prevFetch = globalThis.fetch;

  process.env[urlEnv] = prevUrl || 'https://stub.supabase.test';
  process.env[anonEnv] = prevAnon || 'stub-public-token';
  resetRateClientForTests();
  globalThis.fetch = fetchImpl;

  try {
    return await run();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env[urlEnv];
    else process.env[urlEnv] = prevUrl;
    if (prevAnon === undefined) delete process.env[anonEnv];
    else process.env[anonEnv] = prevAnon;
    resetRateClientForTests();
  }
}

test('getMasterProductReviewSummary chunks >150 product IDs to <=100 and paginates >1,000 rows per chunk deterministically (DOS/Rate#4911)', async () => {
  const listingIds = Array.from(
    { length: 235 },
    (_, i) => `prod-${String(i + 1).padStart(4, '0')}`
  );

  // Build 1,250 rows matching chunk 1 (prod-0001..prod-0100) so chunk 1 spans 2 pages,
  // plus 20 rows in chunk 2 and 15 rows in chunk 3 (1,285 rows total).
  const allRows: AnalysisRecord[] = [];
  for (let i = 0; i < 1_250; i += 1) {
    const prodIdx = (i % 100) + 1;
    allRows.push({
      product_id: `prod-${String(prodIdx).padStart(4, '0')}`,
      total_reviews_analyzed: 2,
      authenticity_score: 90,
      // Two rows share the newest analyzed_at timestamp to verify deterministic product_id ASC tie-break.
      ai_summary:
        i === 0
          ? 'Tie newest from prod-0001: battery lasts all day.'
          : i === 1
            ? 'Tie newest from prod-0002: display is bright.'
            : null,
      pros: i === 1_249 ? ['Tail row pro preserved past 1000'] : [],
      cons: i === 1_249 ? ['Tail row con preserved past 1000'] : [],
      analyzed_at: i <= 1 ? '2026-12-25T12:00:00Z' : '2026-12-20T00:00:00Z',
    });
  }
  for (let i = 101; i <= 120; i += 1) {
    allRows.push({
      product_id: `prod-${String(i).padStart(4, '0')}`,
      total_reviews_analyzed: 3,
      authenticity_score: 80,
      ai_summary: null,
      pros: ['Chunk 2 pro'],
      cons: [],
      analyzed_at: '2026-12-19T00:00:00Z',
    });
  }
  for (let i = 201; i <= 215; i += 1) {
    allRows.push({
      product_id: `prod-${String(i).padStart(4, '0')}`,
      total_reviews_analyzed: 4,
      authenticity_score: 85,
      ai_summary: null,
      pros: ['Chunk 3 pro'],
      cons: [],
      analyzed_at: '2026-12-18T00:00:00Z',
    });
  }

  // Shuffle rows so the mock proves deterministic ordering is applied.
  const shuffledRows = [...allRows].reverse();

  const seenRequests: Array<{
    chunkSize: number;
    offset: number;
    limit: number;
    order: string;
  }> = [];

  await withStubbedEnv(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const { offset, limit } = parseRange(url, init);

      if (url.pathname === '/rest/v1/products') {
        const slice = listingIds
          .slice(offset, offset + limit)
          .map((id) => ({ id }));
        return new Response(JSON.stringify(slice), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Range':
              slice.length > 0
                ? `${offset}-${offset + slice.length - 1}/${listingIds.length}`
                : `*/${listingIds.length}`,
          },
        });
      }

      if (url.pathname === '/rest/v1/review_analysis') {
        const ids = parseInFilterValues(url.searchParams.get('product_id'));
        const order = url.searchParams.get('order') ?? '';
        seenRequests.push({ chunkSize: ids.length, offset, limit, order });

        const idSet = new Set(ids);
        const matched = shuffledRows
          .filter((row) => idSet.has(row.product_id))
          .sort((a, b) => {
            if (a.analyzed_at !== b.analyzed_at) {
              return a.analyzed_at > b.analyzed_at ? -1 : 1;
            }
            return a.product_id < b.product_id
              ? -1
              : a.product_id > b.product_id
                ? 1
                : 0;
          });
        return jsonResponse(200, matched.slice(offset, offset + limit));
      }

      return jsonResponse(200, []);
    }) as typeof fetch,
    async () => {
      const summary = await getMasterProductReviewSummary(
        'master-4911-multi-page',
        []
      );

      // Every .in() chunk must stay <= 100 IDs.
      assert.ok(seenRequests.length > 0);
      for (const req of seenRequests) {
        assert.ok(
          req.chunkSize <= 100,
          `expected chunkSize <= 100, got ${req.chunkSize}`
        );
        assert.match(req.order, /analyzed_at\.desc/);
        assert.match(req.order, /product_id\.asc/);
      }

      // Chunk 1 (100 IDs) must issue 2 pages (offset 0 and offset 1000),
      // chunk 2 (100 IDs) 1 page, chunk 3 (35 IDs) 1 page.
      assert.deepEqual(
        seenRequests.map((r) => [r.chunkSize, r.offset]),
        [
          [100, 0],
          [100, 1000],
          [100, 0],
          [35, 0],
        ]
      );

      // Zero lost rows: 1,250*2 + 20*3 + 15*4 = 2,500 + 60 + 60 = 2,620.
      assert.equal(summary.total_analyzed, 2_620);
      assert.ok(summary.pros.includes('Tail row pro preserved past 1000'));
      assert.ok(summary.cons.includes('Tail row con preserved past 1000'));
      assert.ok(summary.pros.includes('Chunk 2 pro'));
      assert.ok(summary.pros.includes('Chunk 3 pro'));
      // Deterministic tie-break: prod-0001 wins over prod-0002 at identical analyzed_at.
      assert.match(summary.ai_summary ?? '', /Tie newest from prod-0001/);
    }
  );
});

test('getMasterProductReviewSummary handles exact 2,000-row chunk boundary without losing rows or looping', async () => {
  const rows: AnalysisRecord[] = Array.from({ length: 2_000 }, (_, i) => ({
    product_id: 'prod-exact',
    total_reviews_analyzed: 1,
    authenticity_score: 100,
    ai_summary: null,
    pros: i === 1_999 ? ['Exact 2000th row pro'] : [],
    cons: [],
    analyzed_at: '2026-12-25T00:00:00Z',
  }));
  const offsets: number[] = [];

  await withStubbedEnv(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const { offset, limit } = parseRange(url, init);
      if (url.pathname === '/rest/v1/products') {
        const slice = offset === 0 ? [{ id: 'prod-exact' }] : [];
        return new Response(JSON.stringify(slice), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Range': slice.length > 0 ? '0-0/1' : '*/1',
          },
        });
      }
      if (url.pathname === '/rest/v1/review_analysis') {
        offsets.push(offset);
        return jsonResponse(200, rows.slice(offset, offset + limit));
      }
      return jsonResponse(200, []);
    }) as typeof fetch,
    async () => {
      const summary = await getMasterProductReviewSummary(
        'master-4911-exact-2000',
        []
      );
      assert.deepEqual(offsets, [0, 1000, 2000]);
      assert.equal(summary.total_analyzed, 2_000);
      assert.ok(summary.pros.includes('Exact 2000th row pro'));
    }
  );
});

test('getMasterProductReviewSummary propagates RateDataUnavailableError when page 2 fails', async () => {
  const page1Rows: AnalysisRecord[] = Array.from({ length: 1_000 }, () => ({
    product_id: 'prod-err',
    total_reviews_analyzed: 1,
    authenticity_score: 90,
    ai_summary: null,
    pros: [],
    cons: [],
    analyzed_at: '2026-12-25T00:00:00Z',
  }));

  await withStubbedEnv(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const { offset } = parseRange(url, init);
      if (url.pathname === '/rest/v1/products') {
        return new Response(JSON.stringify([{ id: 'prod-err' }]), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Range': '0-0/1',
          },
        });
      }
      if (url.pathname === '/rest/v1/review_analysis') {
        if (offset > 0) {
          return jsonResponse(500, {
            code: '57014',
            message: 'statement timeout on review_analysis page 2',
          });
        }
        return jsonResponse(200, page1Rows);
      }
      return jsonResponse(200, []);
    }) as typeof fetch,
    async () => {
      await assert.rejects(
        () => getMasterProductReviewSummary('master-4911-page2-error', []),
        (err: unknown) =>
          err instanceof RateDataUnavailableError &&
          /statement timeout on review_analysis page 2/.test(err.message)
      );
    }
  );
});

test('getMasterProductReviewSummary paginates lowered db-max-rows=500 via count=exact and rejects PGRST103 at offset 0', async () => {
  const rows: AnalysisRecord[] = Array.from({ length: 1_250 }, (_, i) => ({
    product_id: 'prod-max500',
    total_reviews_analyzed: 1,
    authenticity_score: 95,
    ai_summary: null,
    pros: i === 1_249 ? ['Row 1250 under max-rows=500'] : [],
    cons: [],
    analyzed_at: '2026-12-25T00:00:00Z',
  }));
  const offsets: number[] = [];
  const prefers: string[] = [];

  await withStubbedEnv(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const { offset } = parseRange(url, init);
      const prefer = new Headers(init?.headers).get('prefer') ?? '';
      if (url.pathname === '/rest/v1/products') {
        // Include duplicate listing ID to verify deduplication before chunking.
        return new Response(
          JSON.stringify([{ id: 'prod-max500' }, { id: 'prod-max500' }]),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Content-Range': '0-1/2',
            },
          }
        );
      }
      if (url.pathname === '/rest/v1/review_analysis') {
        offsets.push(offset);
        prefers.push(prefer);
        // Simulate PostgREST db-max-rows=500 returning 500 rows with Content-Range exact count.
        const slice = rows.slice(offset, offset + 500);
        return new Response(JSON.stringify(slice), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Range':
              slice.length > 0
                ? `${offset}-${offset + slice.length - 1}/${rows.length}`
                : `*/${rows.length}`,
          },
        });
      }
      return jsonResponse(200, []);
    }) as typeof fetch,
    async () => {
      const summary = await getMasterProductReviewSummary(
        'master-4911-max500',
        []
      );
      assert.deepEqual(offsets, [0, 500, 1000]);
      for (const prefer of prefers) {
        assert.match(prefer, /count=exact/);
      }
      assert.equal(summary.total_analyzed, 1_250);
      assert.ok(summary.pros.includes('Row 1250 under max-rows=500'));
    }
  );

  // PGRST103 on offset 0 must fail loudly, not degrade to empty fallback.
  await withStubbedEnv(
    (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      if (url.pathname === '/rest/v1/products') {
        return new Response(JSON.stringify([{ id: 'prod-416' }]), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Range': '0-0/1',
          },
        });
      }
      if (url.pathname === '/rest/v1/review_analysis') {
        return jsonResponse(416, {
          code: 'PGRST103',
          message: 'Requested range not satisfiable',
        });
      }
      return jsonResponse(200, []);
    }) as typeof fetch,
    async () => {
      await assert.rejects(
        () => getMasterProductReviewSummary('master-4911-416-offset0', []),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    }
  );
});
