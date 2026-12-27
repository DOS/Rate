import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import {
  MAX_ORIGIN_LOOKUP_RESPONSE_BYTES,
  ORIGIN_LOOKUP_REQUEST_TIMEOUT_MS,
  fetchOriginCatalogLookup,
  parseOriginLookupPayload,
  sanitizeOriginLookupExternalUrl,
  sanitizeOriginLookupHref,
  sanitizeOriginLookupImageUrl,
} from '../origin-catalog-lookup';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = join(TEST_DIR, '..', 'origin-catalog-lookup.ts');
const VALID_GTIN = '8934588012112';

function makeValidMatchPayload(
  overrides?: Record<string, unknown>
): Record<string, unknown> {
  return {
    ok: true,
    data: {
      matched: true,
      schemaReady: true,
      match: {
        masterProductId: 'mp-wave152-1',
        slug: 'vietnam-coffee-500g',
        name: 'Vietnam Coffee 500g',
        brand: 'RateRoast',
        categorySlug: 'coffee',
        href: '/coffee/vietnam-coffee-500g',
        thumbnailUrl: 'https://cdn.rate.vn/coffee.webp',
        userRating5: 4.7,
        expertRating5: 4.4,
        totalReviews: 12,
        minPriceVnd: 150_000,
        merchantCount: 3,
        matchedIdentifier: null,
        certifications: [],
        ...overrides,
      },
    },
  };
}

function jsonResponse(
  status: number,
  body: unknown,
  headers?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
    },
  });
}

describe('origin-catalog-lookup Wave 152 bounded reads, statuses, and Content-Type (DOS/Rate#5428)', () => {
  it('accepts valid 200 and 206 JSON responses including +json media types', async () => {
    const payload = makeValidMatchPayload();
    for (const [status, contentType] of [
      [200, 'application/json'],
      [200, 'application/json; charset=utf-8'],
      [206, 'application/vnd.rate+json; charset=utf-8'],
    ] as const) {
      const outcome = await fetchOriginCatalogLookup(VALID_GTIN, {
        fetchImpl: (async () =>
          new Response(JSON.stringify(payload), {
            status,
            headers: { 'Content-Type': contentType },
          })) as typeof fetch,
      });
      assert.equal(outcome?.status, 'matched');
    }
  });

  it('fails closed and cancels unread body on 204, 205, non-200/206 2xx, and opaque responses', async () => {
    for (const status of [201, 202, 204, 205, 500]) {
      let cancelled = false;
      const fakeRes = {
        ok: status >= 200 && status < 300,
        status,
        type: 'basic',
        headers: new Headers({ 'Content-Type': 'application/json' }),
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
          getReader: () => {
            throw new Error('must not read body on rejected status');
          },
        },
      } as unknown as Response;

      const outcome = await fetchOriginCatalogLookup(VALID_GTIN, {
        fetchImpl: (async () => fakeRes) as typeof fetch,
      });
      assert.deepEqual(
        outcome,
        { status: 'error', gtin: VALID_GTIN },
        `status ${status} must fail closed`
      );
      assert.equal(cancelled, true, `status ${status} must cancel unread body`);
    }

    for (const type of ['opaque', 'opaqueredirect', 'error']) {
      let cancelled = false;
      const opaqueRes = {
        ok: true,
        status: 200,
        type,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
      } as unknown as Response;

      const outcome = await fetchOriginCatalogLookup(VALID_GTIN, {
        fetchImpl: (async () => opaqueRes) as typeof fetch,
      });
      assert.deepEqual(outcome, { status: 'error', gtin: VALID_GTIN });
      assert.equal(cancelled, true);
    }
  });

  it('handles 429 rate-limited cleanly even with non-JSON WAF body and rejects forged ok:true 429', async () => {
    let cancelled = false;
    const waf429 = {
      ok: false,
      status: 429,
      type: 'basic',
      headers: new Headers({ 'Content-Type': 'text/plain' }),
      body: {
        cancel: () => {
          cancelled = true;
          return Promise.resolve();
        },
      },
    } as unknown as Response;

    const rateLimited = await fetchOriginCatalogLookup(VALID_GTIN, {
      fetchImpl: (async () => waf429) as typeof fetch,
    });
    assert.deepEqual(rateLimited, {
      status: 'rate_limited',
      gtin: VALID_GTIN,
    });
    assert.equal(cancelled, true);

    const forged429 = {
      ok: true,
      status: 429,
      type: 'basic',
      headers: new Headers({ 'Content-Type': 'application/json' }),
      body: null,
    } as unknown as Response;
    const forgedOutcome = await fetchOriginCatalogLookup(VALID_GTIN, {
      fetchImpl: (async () => forged429) as typeof fetch,
    });
    assert.deepEqual(forgedOutcome, { status: 'error', gtin: VALID_GTIN });
  });

  it('rejects non-JSON, missing, comma-joined, overlong, surrogate, or throwing Content-Type headers', async () => {
    const badHeadersList: Array<Headers | { get: () => unknown }> = [
      new Headers(),
      new Headers({ 'Content-Type': 'text/html; charset=utf-8' }),
      new Headers({ 'Content-Type': 'text/plain' }),
      new Headers({ 'Content-Type': 'application/json, text/html' }),
      new Headers({
        'Content-Type': `application/json; p=${'a'.repeat(520)}`,
      }),
      {
        get: () => 'application/json\u0000',
      },
      {
        get: () => 'application/json; x=\uD800',
      },
      {
        get: () => {
          throw new Error('header getter failed');
        },
      },
    ];

    for (const headers of badHeadersList) {
      let cancelled = false;
      const res = {
        ok: true,
        status: 200,
        type: 'basic',
        headers,
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
          getReader: () => {
            throw new Error('must not read body with invalid Content-Type');
          },
        },
      } as unknown as Response;

      const outcome = await fetchOriginCatalogLookup(VALID_GTIN, {
        fetchImpl: (async () => res) as typeof fetch,
      });
      assert.deepEqual(outcome, { status: 'error', gtin: VALID_GTIN });
      assert.equal(cancelled, true);
    }
  });

  it('fails closed on invalid or throwing res.status / res.ok / null responses', async () => {
    const badResponses: unknown[] = [
      null,
      undefined,
      {
        get ok() {
          throw new Error('boom ok');
        },
        status: 200,
      },
      {
        ok: true,
        get status() {
          throw new Error('boom status');
        },
      },
      {
        ok: true,
        status: Number.NaN,
      },
      {
        ok: true,
        status: 99,
      },
      {
        ok: true,
        status: 600,
      },
      {
        ok: 'true',
        status: 200,
      },
      {
        ok: false,
        status: 200,
      },
    ];

    for (const bad of badResponses) {
      const outcome = await fetchOriginCatalogLookup(VALID_GTIN, {
        fetchImpl: (async () => bad as Response) as typeof fetch,
      });
      assert.deepEqual(outcome, { status: 'error', gtin: VALID_GTIN });
    }
  });

  it('rejects oversized declared Content-Length and oversized streaming bodies while cancelling the stream', async () => {
    let declaredCancelled = false;
    const oversizedHeaderRes = {
      ok: true,
      status: 200,
      type: 'basic',
      headers: new Headers({
        'Content-Type': 'application/json',
        'Content-Length': String(MAX_ORIGIN_LOOKUP_RESPONSE_BYTES + 1),
      }),
      body: {
        cancel: () => {
          declaredCancelled = true;
          return Promise.resolve();
        },
        getReader: () => {
          throw new Error(
            'must not read stream when Content-Length exceeds cap'
          );
        },
      },
    } as unknown as Response;

    const declaredOutcome = await fetchOriginCatalogLookup(VALID_GTIN, {
      fetchImpl: (async () => oversizedHeaderRes) as typeof fetch,
    });
    assert.deepEqual(declaredOutcome, { status: 'error', gtin: VALID_GTIN });
    assert.equal(declaredCancelled, true);

    // Malformed Content-Length header
    const malformedClRes = {
      ok: true,
      status: 200,
      type: 'basic',
      headers: new Headers({
        'Content-Type': 'application/json',
        'Content-Length': '10, 999999',
      }),
      body: null,
      text: async () => JSON.stringify(makeValidMatchPayload()),
    } as unknown as Response;
    const malformedClOutcome = await fetchOriginCatalogLookup(VALID_GTIN, {
      fetchImpl: (async () => malformedClRes) as typeof fetch,
    });
    assert.deepEqual(malformedClOutcome, { status: 'error', gtin: VALID_GTIN });

    // Streaming body exceeding maxBytes with no Content-Length header
    let streamCancelled = false;
    let reads = 0;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        controller.enqueue(encoder.encode('x'.repeat(128)));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const streamRes = new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

    const streamOutcome = await fetchOriginCatalogLookup(VALID_GTIN, {
      maxBytes: 200,
      fetchImpl: (async () => streamRes) as typeof fetch,
    });
    assert.deepEqual(streamOutcome, { status: 'error', gtin: VALID_GTIN });
    assert.equal(streamCancelled, true);
    assert.ok(reads <= 3, `expected bounded stream reads, got ${reads}`);
  });
});

describe('origin-catalog-lookup Wave 152 timeouts, AbortSignal linking, and error safety (DOS/Rate#5428)', () => {
  it('returns error on per-request timeout during stalled fetch and clears timeout', async () => {
    let forwardedSignal: AbortSignal | undefined;
    let lateBodyCancelled = false;
    const lateFetchRef: { resolve?: (res: Response) => void } = {};

    const outcome = await fetchOriginCatalogLookup(VALID_GTIN, {
      timeoutMs: 20,
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => {
        forwardedSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          lateFetchRef.resolve = resolve;
        });
      }) as typeof fetch,
    });

    assert.ok(forwardedSignal, 'must forward linked AbortSignal to fetch');
    assert.equal(forwardedSignal?.aborted, true);
    assert.deepEqual(outcome, { status: 'error', gtin: VALID_GTIN });

    // Late resolution after timeout must cancel unread response body without unhandled rejection
    lateFetchRef.resolve?.({
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          lateBodyCancelled = true;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateBodyCancelled, true);
  });

  it('returns error on per-request timeout during stalled response body stream', async () => {
    let streamCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueues or closes.
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const res = new Response(stalledStream, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

    const outcome = await fetchOriginCatalogLookup(VALID_GTIN, {
      timeoutMs: 25,
      fetchImpl: (async () => res) as typeof fetch,
    });
    assert.deepEqual(outcome, { status: 'error', gtin: VALID_GTIN });
    assert.equal(streamCancelled, true);
  });

  it('returns null ONLY on caller-initiated options.signal abort (mid-fetch and mid-stream)', async () => {
    // 1. Mid-fetch caller abort
    const midFetchController = new AbortController();
    let forwardedSignal: AbortSignal | undefined;
    const midFetchPromise = fetchOriginCatalogLookup(VALID_GTIN, {
      signal: midFetchController.signal,
      timeoutMs: 5_000,
      fetchImpl: ((_input: RequestInfo | URL, init?: RequestInit) => {
        forwardedSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {
          // Stalled fetch
        });
      }) as typeof fetch,
    });
    await new Promise((r) => setTimeout(r, 5));
    midFetchController.abort();
    const midFetchOutcome = await midFetchPromise;
    assert.equal(midFetchOutcome, null);
    assert.equal(forwardedSignal?.aborted, true);

    // 2. Mid-stream caller abort
    const midStreamController = new AbortController();
    let streamCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      start() {
        // Never closes
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const midStreamPromise = fetchOriginCatalogLookup(VALID_GTIN, {
      signal: midStreamController.signal,
      timeoutMs: 5_000,
      fetchImpl: (async () =>
        new Response(stalledStream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    await new Promise((r) => setTimeout(r, 10));
    midStreamController.abort();
    const midStreamOutcome = await midStreamPromise;
    assert.equal(midStreamOutcome, null);
    assert.equal(streamCancelled, true);
  });

  it('returns error (not null) on unsolicited network AbortError when caller signal is absent or not aborted', async () => {
    const unsolicitedDomAbort = await fetchOriginCatalogLookup(VALID_GTIN, {
      fetchImpl: (async () => {
        throw new DOMException('Network aborted unexpectedly', 'AbortError');
      }) as typeof fetch,
    });
    assert.deepEqual(unsolicitedDomAbort, {
      status: 'error',
      gtin: VALID_GTIN,
    });

    const callerController = new AbortController();
    const unsolicitedWithLiveCaller = await fetchOriginCatalogLookup(
      VALID_GTIN,
      {
        signal: callerController.signal,
        fetchImpl: (async () => {
          const err = new Error('upstream aborted');
          err.name = 'AbortError';
          throw err;
        }) as typeof fetch,
      }
    );
    assert.equal(callerController.signal.aborted, false);
    assert.deepEqual(unsolicitedWithLiveCaller, {
      status: 'error',
      gtin: VALID_GTIN,
    });
  });

  it('safely handles thrown primitives and revoked/throwing Proxies without throwing', async () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const throwingProxy = new Proxy(
      {},
      {
        has() {
          throw new Error('trap has');
        },
        get() {
          throw new Error('trap get');
        },
      }
    );

    for (const thrown of [
      'string error',
      42,
      null,
      undefined,
      revocable.proxy,
      throwingProxy,
    ]) {
      const outcome = await fetchOriginCatalogLookup(VALID_GTIN, {
        fetchImpl: (async () => {
          throw thrown;
        }) as typeof fetch,
      });
      assert.deepEqual(outcome, { status: 'error', gtin: VALID_GTIN });
    }
  });

  it('always invokes clearTimeout in finally on success, 429, error, and caller abort', async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const created = new Set<ReturnType<typeof setTimeout>>();
    const cleared = new Set<ReturnType<typeof setTimeout>>();

    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const id = origSetTimeout(fn, ms, ...args);
      created.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      cleared.add(id);
      origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      await fetchOriginCatalogLookup(VALID_GTIN, {
        fetchImpl: (async () =>
          jsonResponse(200, makeValidMatchPayload())) as typeof fetch,
      });
      await fetchOriginCatalogLookup(VALID_GTIN, {
        fetchImpl: (async () =>
          jsonResponse(429, { ok: false })) as typeof fetch,
      });
      await fetchOriginCatalogLookup(VALID_GTIN, {
        fetchImpl: (async () => {
          throw new Error('boom');
        }) as typeof fetch,
      });
      const ctrl = new AbortController();
      const pending = fetchOriginCatalogLookup(VALID_GTIN, {
        signal: ctrl.signal,
        fetchImpl: (() => new Promise<Response>(() => {})) as typeof fetch,
      });
      ctrl.abort();
      await pending;
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }

    assert.equal(created.size, 4);
    for (const id of created) {
      assert.equal(
        cleared.has(id),
        true,
        'every created timer must be cleared'
      );
    }
  });
});

describe('origin-catalog-lookup Wave 152 strict payload parsing, prototype safety, and surrogates (DOS/Rate#5428)', () => {
  it('requires strict boolean data.matched and fails closed on missing/non-boolean matched or malformed match', () => {
    const invalidPayloads: unknown[] = [
      null,
      [],
      { ok: true, data: [] },
      { ok: true, data: null },
      { ok: true, data: {} },
      { ok: true, data: { matched: null } },
      { ok: true, data: { matched: 0 } },
      { ok: true, data: { matched: 1 } },
      { ok: true, data: { matched: 'true' } },
      { ok: true, data: { matched: 'false' } },
      { ok: true, data: { matched: true, match: null } },
      { ok: true, data: { matched: true, match: [] } },
      { ok: true, data: { matched: true, match: {} } },
      makeValidMatchPayload({ masterProductId: '' }),
      makeValidMatchPayload({ slug: '   ' }),
      makeValidMatchPayload({ name: '\uD800' }),
      makeValidMatchPayload({ href: '//evil.example/phish' }),
      makeValidMatchPayload({ href: '/\\evil.example/phish' }),
      makeValidMatchPayload({ href: 'https://evil.example/phish' }),
      makeValidMatchPayload({ href: '/coffee/\uD800' }),
    ];

    for (const payload of invalidPayloads) {
      assert.deepEqual(
        parseOriginLookupPayload(VALID_GTIN, payload),
        { status: 'error', gtin: VALID_GTIN },
        `payload must return error: ${JSON.stringify(payload)}`
      );
    }

    assert.deepEqual(
      parseOriginLookupPayload(VALID_GTIN, {
        ok: true,
        data: { matched: false, schemaReady: true },
      }),
      { status: 'unmatched', gtin: VALID_GTIN, schemaReady: true }
    );
  });

  it('rejects own __proto__ properties and non-plain/prototype-delegated records', () => {
    const rootWithOwnProto = JSON.parse(
      '{"__proto__":{"polluted":true},"ok":true,"data":{"matched":false,"schemaReady":true}}'
    ) as unknown;
    assert.deepEqual(parseOriginLookupPayload(VALID_GTIN, rootWithOwnProto), {
      status: 'error',
      gtin: VALID_GTIN,
    });

    const dataWithOwnProto = JSON.parse(
      '{"ok":true,"data":{"__proto__":{"polluted":true},"matched":false,"schemaReady":true}}'
    ) as unknown;
    assert.deepEqual(parseOriginLookupPayload(VALID_GTIN, dataWithOwnProto), {
      status: 'error',
      gtin: VALID_GTIN,
    });

    const matchWithOwnProto = JSON.parse(
      '{"ok":true,"data":{"matched":true,"schemaReady":true,"match":{"__proto__":{"polluted":true},"masterProductId":"mp-1","slug":"a","name":"A","href":"/a"}}}'
    ) as unknown;
    assert.deepEqual(parseOriginLookupPayload(VALID_GTIN, matchWithOwnProto), {
      status: 'error',
      gtin: VALID_GTIN,
    });

    // Prototype-delegated records must be rejected
    const delegatedRoot = Object.create({
      ok: true,
      data: { matched: false, schemaReady: true },
    });
    assert.deepEqual(parseOriginLookupPayload(VALID_GTIN, delegatedRoot), {
      status: 'error',
      gtin: VALID_GTIN,
    });

    const delegatedData = {
      ok: true,
      data: Object.create({ matched: false, schemaReady: true }),
    };
    assert.deepEqual(parseOriginLookupPayload(VALID_GTIN, delegatedData), {
      status: 'error',
      gtin: VALID_GTIN,
    });

    // Nested records with own __proto__ are rejected safely (normalize to null / skipped)
    const nestedPolluted = JSON.parse(
      JSON.stringify(makeValidMatchPayload())
    ) as { data: { match: Record<string, unknown> } };
    nestedPolluted.data.match.matchedIdentifier = JSON.parse(
      '{"__proto__":{},"identifierType":"ean13","identifierValue":"8934588012112"}'
    );
    nestedPolluted.data.match.originProfile = JSON.parse(
      '{"__proto__":{},"originStatus":"resolved","countryOfOrigin":"VN"}'
    );
    nestedPolluted.data.match.displayOrigin = JSON.parse(
      '{"__proto__":{},"status":"resolved","source":"origin_profile","countryOfOrigin":"VN"}'
    );
    nestedPolluted.data.match.certifications = [
      JSON.parse(
        '{"__proto__":{},"id":"c1","certNumber":"123","issuingAuthority":"VFA"}'
      ),
    ];
    nestedPolluted.data.match.attestation = JSON.parse(
      '{"__proto__":{},"attestationUid":"0x' +
        'a'.repeat(64) +
        '","chainId":7979,"schemaUid":"0x' +
        'b'.repeat(64) +
        '","evidenceBundleHash":"0x' +
        'c'.repeat(64) +
        '","txHash":"0x' +
        'd'.repeat(64) +
        '","verifierTier":1,"activeCertCount":1,"status":"active"}'
    );

    const parsedNested = parseOriginLookupPayload(VALID_GTIN, nestedPolluted);
    assert.equal(parsedNested.status, 'matched');
    if (parsedNested.status !== 'matched') throw new Error('expected matched');
    assert.equal(parsedNested.match.matchedIdentifier, null);
    assert.equal(parsedNested.match.originProfile, null);
    assert.equal(parsedNested.match.displayOrigin, null);
    assert.deepEqual(parsedNested.match.certifications, []);
    assert.equal(parsedNested.match.attestation, null);
  });

  it('guards lone UTF-16 surrogates and UTF-16 boundary slicing across text and URL sanitizers', () => {
    const emojiPair = '\uD83D\uDE80';
    const longWithEmojiAtBoundary = `${'a'.repeat(239)}${emojiPair}tail`;
    const parsed = parseOriginLookupPayload(
      VALID_GTIN,
      makeValidMatchPayload({
        name: longWithEmojiAtBoundary,
        brand: `Brand \uD800Clean\uDC00 ${emojiPair}`,
        categorySlug: 'coffee\uD83D',
        matchedIdentifier: {
          identifierType: 'ean13',
          identifierValue: '8934588012112',
          authorizedDistributor: 'Dist \uDC00 Co',
          provenance: 'brand_official',
          sourceUrl: 'https://brand.example/\uD800bad',
        },
      })
    );
    assert.equal(parsed.status, 'matched');
    if (parsed.status !== 'matched') throw new Error('expected matched');
    assert.equal(HAS_LONE_SURROGATE_RE.test(parsed.match.name), false);
    assert.equal(parsed.match.name.length, 239);
    assert.equal(HAS_LONE_SURROGATE_RE.test(parsed.match.brand ?? ''), false);
    assert.equal(parsed.match.brand, `Brand Clean ${emojiPair}`);
    assert.equal(parsed.match.categorySlug, 'coffee');
    assert.equal(
      parsed.match.matchedIdentifier?.authorizedDistributor,
      'Dist  Co'
    );
    assert.equal(parsed.match.matchedIdentifier?.sourceUrl, null);

    assert.equal(sanitizeOriginLookupHref('/valid/path'), '/valid/path');
    assert.equal(sanitizeOriginLookupHref('/bad/\uD800'), null);
    assert.equal(sanitizeOriginLookupHref('/bad/\npath'), null);
    assert.equal(
      sanitizeOriginLookupExternalUrl('https://example.com/\uDC00'),
      null
    );
    assert.equal(
      sanitizeOriginLookupImageUrl('https://cdn.rate.vn/\uD800.png'),
      null
    );
    assert.equal(sanitizeOriginLookupImageUrl('/img/\uDC00.png'), null);
  });

  it('enforces static hardening invariants in origin-catalog-lookup.ts', () => {
    const src = readFileSync(MODULE_PATH, 'utf8');
    assert.equal(
      src.includes('readBoundedJsonResponse'),
      true,
      'must use readBoundedJsonResponse'
    );
    assert.equal(
      src.includes('cancelUnreadResponseBody'),
      true,
      'must use cancelUnreadResponseBody'
    );
    assert.equal(src.includes('isPlainRecord'), true, 'must use isPlainRecord');
    assert.equal(
      src.includes('readSafeOwnProp'),
      true,
      'must use readSafeOwnProp'
    );
    assert.equal(
      /\bres\.json\s*\(/.test(src),
      false,
      'must never call unbounded res.json()'
    );
    assert.equal(
      /'name'\s+in\s+/.test(src),
      false,
      'must never inspect errors with raw `in` operator'
    );
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      'must contain zero Unicode em-dashes or en-dashes'
    );
    assert.ok(MAX_ORIGIN_LOOKUP_RESPONSE_BYTES >= 65_536);
    assert.ok(ORIGIN_LOOKUP_REQUEST_TIMEOUT_MS >= 1_000);
  });
});
