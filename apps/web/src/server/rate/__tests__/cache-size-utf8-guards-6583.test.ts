import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';

Object.assign(globalThis, { AsyncLocalStorage });

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const INSPECT_CACHE_MAX_BYTES = 1_500_000;
const MASTER_ID = '11111111-1111-4111-8111-111111116583';
const PRODUCT_ID = '22222222-2222-4222-8222-222222226583';
const SLUG = 'vietnamese-utf8-cache-guard-6583';

// 'ế' (U+1EBF): 1 UTF-16 code unit, 3 UTF-8 bytes.
// 600,000 repetitions => ~600 KB in UTF-16 .length (< 1.5 MB),
// ~1.8 MB in UTF-8 Buffer.byteLength (> 1.5 MB).
const MULTIBYTE_VI_SUMMARY = 'ế'.repeat(600_000);
const ASCII_CONTROL_SUMMARY = 'a'.repeat(600_000);

let currentSummary = MULTIBYTE_VI_SUMMARY;

function jsonResponse(body: unknown): Response {
  const payload = JSON.stringify(body);
  return new Response(payload, {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'content-range': Array.isArray(body)
        ? `0-${Math.max(0, body.length - 1)}/${body.length}`
        : '0-0/1',
    },
  });
}

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const rawUrl =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const parsed = new URL(rawUrl);

  if (parsed.pathname.endsWith('/rest/v1/master_products')) {
    const slugFilter = parsed.searchParams.get('slug') ?? '';
    if (slugFilter === `eq.${SLUG}`) {
      return jsonResponse({
        id: MASTER_ID,
        slug: SLUG,
        name: 'Dien thoai kiem tra bo nho dem UTF-8',
        brand: 'TestBrand',
        category_id: null,
        status: 'published',
        overall_rating: 4.5,
        rating_count: 1,
        metadata: null,
        specifications: null,
      });
    }
    return jsonResponse([]);
  }

  if (parsed.pathname.endsWith('/rest/v1/products')) {
    const clusterFilter = parsed.searchParams.get('cluster_id') ?? '';
    if (clusterFilter === `eq.${MASTER_ID}`) {
      return jsonResponse([{ id: PRODUCT_ID }]);
    }
    return jsonResponse([]);
  }

  if (parsed.pathname.endsWith('/rest/v1/review_analysis')) {
    return jsonResponse([
      {
        product_id: PRODUCT_ID,
        total_reviews_analyzed: 5,
        authenticity_score: 92,
        ai_summary: null,
        pros: [currentSummary],
        cons: [],
        analyzed_at: '2026-12-29T00:00:00Z',
      },
    ]);
  }

  return jsonResponse([]);
}) as typeof fetch;

interface CachedEntry {
  cacheKey: string;
  body: unknown;
}

async function withStubIncrementalCache(
  fn: (writes: CachedEntry[]) => Promise<void>
): Promise<void> {
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(
    globalRecord,
    '__incrementalCache'
  );
  const previous = globalRecord.__incrementalCache;
  const store = new Map<string, string>();
  const writes: CachedEntry[] = [];

  globalRecord.__incrementalCache = {
    isOnDemandRevalidate: false,
    async generateSimpleCacheKey(invocationKey: string): Promise<string> {
      return invocationKey;
    },
    async get(cacheKey: string): Promise<unknown> {
      const raw = store.get(cacheKey);
      if (raw === undefined) return null;
      return {
        isStale: false,
        value: {
          kind: 'FETCH',
          data: {
            body: raw,
          },
        },
      };
    },
    async set(
      cacheKey: string,
      data: { body?: string; data?: { body?: string } }
    ): Promise<void> {
      const rawBody =
        typeof data?.body === 'string'
          ? data.body
          : typeof data?.data?.body === 'string'
            ? data.data.body
            : null;
      if (rawBody !== null) {
        store.set(cacheKey, rawBody);
        writes.push({ cacheKey, body: JSON.parse(rawBody) });
      }
    },
  };

  try {
    await fn(writes);
  } finally {
    if (hadOwn) {
      globalRecord.__incrementalCache = previous;
    } else {
      delete globalRecord.__incrementalCache;
    }
  }
}

async function main(): Promise<void> {
  const { getCachedInspectProductOrShopUrl } = await import('../index');

  assert.ok(
    MULTIBYTE_VI_SUMMARY.length < INSPECT_CACHE_MAX_BYTES,
    'fixture UTF-16 length must stay below INSPECT_CACHE_MAX_BYTES'
  );
  assert.ok(
    Buffer.byteLength(MULTIBYTE_VI_SUMMARY, 'utf8') > INSPECT_CACHE_MAX_BYTES,
    'fixture UTF-8 byte length must exceed INSPECT_CACHE_MAX_BYTES'
  );

  // 1. Multibyte Vietnamese payload whose JSON .length < 1.5 MB but UTF-8 byteLength > 1.5 MB
  //    must be stored as { tooLarge: true } and re-read uncached.
  currentSummary = MULTIBYTE_VI_SUMMARY;
  await withStubIncrementalCache(async (writes) => {
    const result = await getCachedInspectProductOrShopUrl(SLUG);
    assert.equal(result.matchedType, 'master_product');
    assert.ok(result.reviewSummary?.pros?.includes(MULTIBYTE_VI_SUMMARY));

    const serialized = JSON.stringify(result);
    assert.ok(
      serialized.length < INSPECT_CACHE_MAX_BYTES,
      `expected serialized UTF-16 length < ${INSPECT_CACHE_MAX_BYTES}, got ${serialized.length}`
    );
    assert.ok(
      Buffer.byteLength(serialized, 'utf8') > INSPECT_CACHE_MAX_BYTES,
      `expected serialized UTF-8 byteLength > ${INSPECT_CACHE_MAX_BYTES}, got ${Buffer.byteLength(serialized, 'utf8')}`
    );

    const inspectWrites = writes.filter((w) =>
      w.cacheKey.includes('rate-inspect-v2')
    );
    assert.equal(
      inspectWrites.length,
      1,
      'expected exactly one rate-inspect-v2 cache write'
    );
    assert.deepEqual(
      inspectWrites[0]?.body,
      { tooLarge: true },
      'multibyte Vietnamese payload over 1.5 MB UTF-8 must write { tooLarge: true } marker'
    );
  });

  // 2. ASCII payload with the same UTF-16 length stays well below 1.5 MB UTF-8
  //    and must be cached directly without the marker.
  currentSummary = ASCII_CONTROL_SUMMARY;
  await withStubIncrementalCache(async (writes) => {
    const result = await getCachedInspectProductOrShopUrl(SLUG);
    assert.equal(result.matchedType, 'master_product');
    assert.ok(result.reviewSummary?.pros?.includes(ASCII_CONTROL_SUMMARY));

    const serialized = JSON.stringify(result);
    assert.ok(serialized.length < INSPECT_CACHE_MAX_BYTES);
    assert.ok(Buffer.byteLength(serialized, 'utf8') < INSPECT_CACHE_MAX_BYTES);

    const inspectWrites = writes.filter((w) =>
      w.cacheKey.includes('rate-inspect-v2')
    );
    assert.equal(inspectWrites.length, 1);
    assert.notDeepEqual(inspectWrites[0]?.body, { tooLarge: true });
    assert.equal(
      (inspectWrites[0]?.body as { matchedType?: string })?.matchedType,
      'master_product'
    );
  });

  console.warn('All cache size UTF-8 guard tests passed (#6583)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
