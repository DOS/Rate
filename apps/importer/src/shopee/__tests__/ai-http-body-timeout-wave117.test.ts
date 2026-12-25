/**
 * Deterministic HTTP timeout, retry, byte-cap, and stream-cleanup tests for
 * AiReviewAnalyzer and AiSpecEnricher (DOS/Rate#4955).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AiReviewAnalyzer } from '../ai-review-analyzer.js';
import {
  AiSpecEnricher,
  MAX_AI_ERROR_BODY_BYTES,
  MAX_AI_RESPONSE_BYTES,
  ResponseSizeLimitError,
  readResponseJsonBounded,
  readResponseTextBounded,
} from '../ai-spec-enricher.js';

function createStalledStreamResponse(
  status: number,
  initialChunk?: string
): {
  response: Response;
  isCancelled: () => boolean;
} {
  let cancelled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (initialChunk) {
        controller.enqueue(encoder.encode(initialChunk));
      }
      // Intentionally never closes to simulate a stalled HTTP response body.
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, {
      status,
      headers: { 'content-type': 'application/json' },
    }),
    isCancelled: () => cancelled,
  };
}

function createChunkedOversizeResponse(
  status: number,
  chunkSize: number,
  chunkCount: number
): {
  response: Response;
  isCancelled: () => boolean;
  getChunksProduced: () => number;
} {
  let cancelled = false;
  let produced = 0;
  const chunk = new Uint8Array(chunkSize).fill(0x61); // 'a'
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced >= chunkCount) {
        controller.close();
        return;
      }
      produced += 1;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, { status }),
    isCancelled: () => cancelled,
    getChunksProduced: () => produced,
  };
}

function makeValidSpecCompletionResponse(chipset = 'Snapdragon 8 Gen 3'): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              ram_gb: 12,
              storage_gb: 256,
              specifications: {
                hardware: { chipset, ram_gb: 12, storage_gb: 256 },
                display: { size_inch: 6.7, type: 'AMOLED' },
                battery: { capacity_mah: 5000 },
              },
              key_specs: { chip: chipset, screen: '6.7" AMOLED' },
            }),
          },
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 60 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

describe('bounded HTTP body reader helpers (DOS/Rate#4955)', () => {
  it('reads multi-chunk UTF-8 stream under cap without cancelling', async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const parts = [encoder.encode('{"ok":'), encoder.encode('true,"msg":"xin chao"}')];
    let idx = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx < parts.length) {
          controller.enqueue(parts[idx]!);
          idx += 1;
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = new Response(stream, { status: 200 });
    const parsed = await readResponseJsonBounded(res, 1024);
    assert.deepEqual(parsed, { ok: true, msg: 'xin chao' });
    assert.equal(cancelled, false);
  });

  it('rejects declared oversize Content-Length immediately and cancels stream', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":true}'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = new Response(stream, {
      status: 200,
      headers: { 'content-length': '2048' },
    });
    await assert.rejects(readResponseJsonBounded(res, 512), ResponseSizeLimitError);
    assert.equal(cancelled, true);
  });

  it('rejects chunked stream exceeding cap and cancels remaining chunks', async () => {
    const { response, isCancelled, getChunksProduced } = createChunkedOversizeResponse(
      200,
      100,
      20
    );
    await assert.rejects(readResponseTextBounded(response, 350), ResponseSizeLimitError);
    assert.equal(isCancelled(), true);
    assert.ok(getChunksProduced() <= 5, `expected early stop, produced ${getChunksProduced()}`);
  });

  it('truncates cleanly with truncateOnLimit=true and cancels remainder of stream', async () => {
    const { response, isCancelled, getChunksProduced } = createChunkedOversizeResponse(
      502,
      100,
      20
    );
    const text = await readResponseTextBounded(response, 250, undefined, { truncateOnLimit: true });
    assert.equal(text.length, 250);
    assert.equal(isCancelled(), true);
    assert.ok(getChunksProduced() <= 4, `expected early stop, produced ${getChunksProduced()}`);
  });

  it('aborts a stalled body stream when AbortSignal fires', async () => {
    const controller = new AbortController();
    const stalled = createStalledStreamResponse(200, '{"partial":');
    const timer = setTimeout(() => controller.abort(), 25);
    try {
      await assert.rejects(
        readResponseJsonBounded(stalled.response, 1024, controller.signal),
        (err: unknown) => err instanceof Error && err.name === 'AbortError'
      );
      assert.equal(stalled.isCancelled(), true);
    } finally {
      clearTimeout(timer);
    }
  });
});

describe('AiSpecEnricher HTTP body timeout, byte cap, and network retry (DOS/Rate#4955)', () => {
  it('retries attempt 0 transient fetch network error and succeeds on attempt 1', async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;

    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        throw new TypeError('fetch failed: ECONNRESET');
      }
      return makeValidSpecCompletionResponse('Apple A18 Pro');
    }) as typeof fetch;

    try {
      const enricher = new AiSpecEnricher({ provider: 'openai', apiKey: 'test-key' });
      const res = await enricher.fetchSpecsFromAi({
        brand: 'Apple',
        model: 'iPhone 16 Pro',
        storageGb: 256,
        ramGb: 8,
        categorySlug: 'smartphones',
      });
      assert.ok(res, 'expected attempt 1 retry to succeed');
      assert.equal(res.specifications.hardware?.chipset, 'Apple A18 Pro');
      assert.equal(calls, 2);
      assert.equal(enricher.getUsage().calls, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('aborts stalled 200 body under reqTimer on attempt 0, cancels stream, and recovers on attempt 1', async () => {
    const originalFetch = globalThis.fetch;
    const stalled = createStalledStreamResponse(200, '{"choices":[');
    let calls = 0;

    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return stalled.response;
      }
      return makeValidSpecCompletionResponse('Dimensity 9400');
    }) as typeof fetch;

    try {
      const enricher = new AiSpecEnricher({
        provider: 'openai',
        apiKey: 'test-key',
        timeoutMs: 1000,
      });
      const res = await enricher.fetchSpecsFromAi({
        brand: 'Vivo',
        model: 'X200 Pro',
        storageGb: 512,
        ramGb: 16,
        categorySlug: 'smartphones',
      });
      assert.ok(res, 'expected attempt 1 recovery after stalled body timeout');
      assert.equal(res.specifications.hardware?.chipset, 'Dimensity 9400');
      assert.equal(calls, 2);
      assert.equal(stalled.isCancelled(), true, 'stalled body stream must be cancelled on timeout');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('aborts stalled error response body under reqTimer without hanging', async () => {
    const originalFetch = globalThis.fetch;
    const stalled400 = createStalledStreamResponse(400, 'bad request partial');

    globalThis.fetch = (async () => stalled400.response) as typeof fetch;

    try {
      const enricher = new AiSpecEnricher({
        provider: 'openai',
        apiKey: 'test-key',
        timeoutMs: 1000,
      });
      const res = await enricher.fetchSpecsFromAi({
        brand: 'Acme',
        model: 'Phone Stalled400',
        storageGb: 128,
        ramGb: 8,
        categorySlug: 'smartphones',
      });
      assert.equal(res, null);
      assert.equal(stalled400.isCancelled(), true);
      assert.equal(enricher.getUsage().calls, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects oversized 200 body without retrying and cancels stream cleanly', async () => {
    const originalFetch = globalThis.fetch;
    const oversize = createChunkedOversizeResponse(
      200,
      64 * 1024,
      Math.ceil(MAX_AI_RESPONSE_BYTES / (64 * 1024)) + 4
    );
    let calls = 0;

    globalThis.fetch = (async () => {
      calls += 1;
      return oversize.response;
    }) as typeof fetch;

    try {
      const enricher = new AiSpecEnricher({ provider: 'openai', apiKey: 'test-key' });
      const res = await enricher.fetchSpecsFromAi({
        brand: 'Acme',
        model: 'Phone Oversize',
        storageGb: 128,
        ramGb: 8,
        categorySlug: 'smartphones',
      });
      assert.equal(res, null);
      assert.equal(calls, 1, 'oversized JSON body should not waste retries');
      assert.equal(oversize.isCancelled(), true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('caps oversized error body snippet and cancels remainder of stream', async () => {
    const originalFetch = globalThis.fetch;
    const oversizeErr = createChunkedOversizeResponse(
      400,
      4 * 1024,
      Math.ceil(MAX_AI_ERROR_BODY_BYTES / (4 * 1024)) + 8
    );

    globalThis.fetch = (async () => oversizeErr.response) as typeof fetch;

    try {
      const enricher = new AiSpecEnricher({ provider: 'openai', apiKey: 'test-key' });
      const res = await enricher.fetchSpecsFromAi({
        brand: 'Acme',
        model: 'Phone BigErr',
        storageGb: 128,
        ramGb: 8,
        categorySlug: 'smartphones',
      });
      assert.equal(res, null);
      assert.equal(oversizeErr.isCancelled(), true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('AiReviewAnalyzer HTTP body timeout and byte cap (DOS/Rate#4955)', () => {
  it('aborts stalled 200 body under batchTimer, cancels stream, and succeeds on retry', async () => {
    const originalFetch = globalThis.fetch;
    const stalled = createStalledStreamResponse(200, '{"choices":[');
    let calls = 0;

    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return stalled.response;
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  reviews: [
                    {
                      review_id: 'rev-timeout-1',
                      flag_category: 'authentic',
                      verdict: 'authentic',
                      fake_probability: 0.05,
                      reason: 'Verified owner feedback after one week.',
                    },
                  ],
                  pros: ['Good battery'],
                  cons: [],
                  ai_summary: 'Users like the battery life.',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const analyzer = new AiReviewAnalyzer({
        provider: 'openai',
        apiKey: 'test-key',
        timeoutMs: 1000,
      });
      const result = await analyzer.analyzeReviews([
        {
          id: 'rev-timeout-1',
          rating_star: 5,
          comment: 'Pin dung ca ngay van con nhieu, may mat va man hinh dep.',
        },
      ]);
      assert.equal(calls, 2);
      assert.equal(stalled.isCancelled(), true, 'stalled review batch stream must be cancelled');
      assert.equal(result.results[0]?.reason, 'Verified owner feedback after one week.');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects oversized 200 batch body without retrying, cancels stream, and falls back to heuristics', async () => {
    const originalFetch = globalThis.fetch;
    const oversize = createChunkedOversizeResponse(
      200,
      64 * 1024,
      Math.ceil(MAX_AI_RESPONSE_BYTES / (64 * 1024)) + 4
    );
    let calls = 0;

    globalThis.fetch = (async () => {
      calls += 1;
      return oversize.response;
    }) as typeof fetch;

    try {
      const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: 'test-key' });
      const result = await analyzer.analyzeReviews([
        {
          id: 'rev-oversize-1',
          rating_star: 5,
          comment: 'San pham dung on dinh, dong goi can than va giao nhanh.',
        },
      ]);
      assert.equal(calls, 1, 'oversized JSON body must not retry');
      assert.equal(oversize.isCancelled(), true);
      assert.equal(result.results.length, 1);
      assert.equal(result.results[0]?.review_id, 'rev-oversize-1');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
