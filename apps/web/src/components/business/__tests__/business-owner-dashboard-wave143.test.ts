import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MAX_BUSINESS_JSON_BYTES,
  abortTrackedMutationControllers,
  createTrackedMutationController,
  executeBusinessListingsFetch,
  parseBusinessMutationResponse,
  readJsonPayloadSafely,
  resolveBusinessWorkspaceResponse,
  type BusinessWorkspaceApiPayload,
} from '../BusinessOwnerDashboard';
import type {
  OwnerBusinessListing,
  OwnerBusinessSummary,
} from '@/lib/business-directory';

const here = dirname(fileURLToPath(import.meta.url));
const dashboardPath = join(here, '..', 'BusinessOwnerDashboard.tsx');

const SAMPLE_BUSINESS: OwnerBusinessSummary = {
  id: '11111111-1111-4111-8111-111111115310',
  slug: 'cellphones-com-vn',
  name: 'CellphoneS Vietnam',
  legal_name: 'Cong ty TNHH Dieu Phuc',
  primary_type: 'seller',
  business_roles: ['seller', 'service_provider'],
  country_code: 'VN',
  website_url: 'https://cellphones.com.vn',
  primary_domain: 'cellphones.com.vn',
  additional_domains: [],
  logo_url: null,
  description: 'Authorized electronics retailer.',
  contact_email: 'support@cellphones.com.vn',
  contact_phone: '18002097',
  tax_id: '0316172372',
  verification_status: 'verified',
  domain_verified_at: '2026-12-01T00:00:00.000Z',
  verified_at: '2026-12-01T00:00:00.000Z',
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
  member_role: 'owner',
  listing_counts: {
    total: 1,
    draft: 0,
    pending_review: 0,
    approved: 1,
    rejected: 0,
    archived: 0,
  },
};

const SAMPLE_LISTING: OwnerBusinessListing = {
  id: '22222222-2222-4222-8222-222222225310',
  business_id: SAMPLE_BUSINESS.id,
  item_id: '33333333-3333-4333-8333-333333335310',
  master_product_id: null,
  merchant_id: null,
  claim_id: null,
  listing_kind: 'product',
  relationship_role: 'seller',
  title: 'iPhone 16 Pro Max 256GB',
  category_slug: 'smartphones',
  summary: 'Official VN/A stock.',
  website_url: 'https://cellphones.com.vn/iphone-16-pro-max',
  address: null,
  province: 'Ho Chi Minh City',
  price_vnd: 33990000,
  status: 'approved',
  moderation_note: null,
  reviewed_at: '2026-12-02T00:00:00.000Z',
  item_slug: 'iphone-16-pro-max-256gb',
  item_name: 'iPhone 16 Pro Max 256GB',
  item_entity_type: 'product',
  item_category_slug: 'smartphones',
  item_thumbnail: null,
  average_rating: 4.8,
  user_rating_weighted: 4.8,
  authentic_review_count: 12,
  total_reviews: 12,
  min_price: 33990000,
  public_href: '/smartphones/iphone-16-pro-max-256gb',
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:00.000Z',
};

function createTrackedLegacyMock(options: {
  readonly status: number;
  readonly ok: boolean;
  readonly contentType?: string | null;
  readonly contentLength?: string | null;
  readonly jsonValue?: unknown;
  readonly jsonFn?: () => Promise<unknown>;
}) {
  let cancelCalls = 0;
  let jsonCalls = 0;
  const response = {
    status: options.status,
    ok: options.ok,
    headers: {
      get(name: string) {
        const lower = name.toLowerCase();
        if (lower === 'content-type') {
          return options.contentType ?? null;
        }
        if (lower === 'content-length') {
          return options.contentLength ?? null;
        }
        return null;
      },
    },
    body: {
      cancel() {
        cancelCalls += 1;
        return Promise.resolve();
      },
    },
    async json() {
      jsonCalls += 1;
      if (options.jsonFn) {
        return options.jsonFn();
      }
      return options.jsonValue;
    },
  } as unknown as Response;

  return {
    response,
    getCancelCalls: () => cancelCalls,
    getJsonCalls: () => jsonCalls,
  };
}

function createTrackedStreamResponse(options: {
  readonly status: number;
  readonly ok: boolean;
  readonly headers?: Record<string, string>;
  readonly chunks?: readonly Uint8Array[];
  readonly stallAfterFirstChunk?: boolean;
}) {
  let bodyCancelCalls = 0;
  let readerCancelCalls = 0;
  let getReaderCalls = 0;
  let jsonCalls = 0;
  let chunkIndex = 0;
  const chunks = options.chunks ?? [];
  const headerMap = new Map<string, string>();
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    headerMap.set(key.toLowerCase(), value);
  }

  const response = {
    status: options.status,
    ok: options.ok,
    headers: {
      get(name: string) {
        return headerMap.get(name.toLowerCase()) ?? null;
      },
    },
    body: {
      cancel() {
        bodyCancelCalls += 1;
        return Promise.resolve();
      },
      getReader() {
        getReaderCalls += 1;
        return {
          read() {
            if (chunkIndex < chunks.length) {
              const value = chunks[chunkIndex]!;
              chunkIndex += 1;
              return Promise.resolve({ done: false, value });
            }
            if (options.stallAfterFirstChunk) {
              return new Promise<ReadableStreamReadResult<Uint8Array>>(
                () => {}
              );
            }
            return Promise.resolve({ done: true, value: undefined });
          },
          cancel() {
            readerCancelCalls += 1;
            return Promise.resolve();
          },
          releaseLock() {},
        };
      },
    },
    async json() {
      jsonCalls += 1;
      throw new Error('json() must not be called on streamable Response');
    },
  } as unknown as Response;

  return {
    response,
    getBodyCancelCalls: () => bodyCancelCalls,
    getReaderCancelCalls: () => readerCancelCalls,
    getReaderCalls: () => getReaderCalls,
    getJsonCalls: () => jsonCalls,
  };
}

describe('BusinessOwnerDashboard Wave 143 hardening (DOS/Rate#5310)', () => {
  it('rejects HTTP 204, 205, and 304 in readJsonPayloadSafely without calling json() or getReader() and cancels unread bodies', async () => {
    for (const status of [204, 205, 304] as const) {
      const legacy = createTrackedLegacyMock({
        status,
        ok: status !== 304,
        contentType: 'application/json',
        jsonValue: { ok: true },
      });
      assert.equal(await readJsonPayloadSafely(legacy.response), null);
      assert.equal(legacy.getJsonCalls(), 0);
      assert.equal(legacy.getCancelCalls(), 1);

      const streamed = createTrackedStreamResponse({
        status,
        ok: status !== 304,
        headers: { 'content-type': 'application/json' },
        chunks: [new TextEncoder().encode('{"ok":true}')],
      });
      assert.equal(await readJsonPayloadSafely(streamed.response), null);
      assert.equal(streamed.getReaderCalls(), 0);
      assert.equal(streamed.getJsonCalls(), 0);
      assert.equal(streamed.getBodyCancelCalls(), 1);
    }

    const real204 = new Response(null, { status: 204 });
    assert.equal(await readJsonPayloadSafely(real204), null);
    const real205 = new Response(null, { status: 205 });
    assert.equal(await readJsonPayloadSafely(real205), null);
  });

  it('enforces byte caps, Content-Length validation, null-body handling, and AbortSignal via readBoundedJsonResponse', async () => {
    // 1. Valid streamable Response within cap parses via stream reader without calling json()
    const validStream = createTrackedStreamResponse({
      status: 200,
      ok: true,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      chunks: [new TextEncoder().encode('{"ok":true,"data":{"listings":[]}}')],
    });
    assert.deepEqual(await readJsonPayloadSafely(validStream.response), {
      ok: true,
      data: { listings: [] },
    });
    assert.equal(validStream.getReaderCalls(), 1);
    assert.equal(validStream.getJsonCalls(), 0);

    // 2. Oversized or malformed Content-Length fails closed before reading body
    const badLengths = [
      String(MAX_BUSINESS_JSON_BYTES + 1),
      `64, ${MAX_BUSINESS_JSON_BYTES + 1}`,
      '-1',
      '1e7',
      'not-a-number',
    ];
    for (const badLen of badLengths) {
      const streamRes = createTrackedStreamResponse({
        status: 200,
        ok: true,
        headers: {
          'content-type': 'application/json',
          'content-length': badLen,
        },
        chunks: [new TextEncoder().encode('{"ok":true}')],
      });
      assert.equal(await readJsonPayloadSafely(streamRes.response), null);
      assert.equal(streamRes.getReaderCalls(), 0);
      assert.equal(streamRes.getBodyCancelCalls(), 1);

      const legacyRes = createTrackedLegacyMock({
        status: 200,
        ok: true,
        contentType: 'application/json',
        contentLength: badLen,
        jsonValue: { ok: true },
      });
      assert.equal(await readJsonPayloadSafely(legacyRes.response), null);
      assert.equal(legacyRes.getJsonCalls(), 0);
      assert.equal(legacyRes.getCancelCalls(), 1);
    }

    // 3. Streamed payload exceeding byte cap (no Content-Length) cancels reader and returns null
    const halfPlus = Math.floor(MAX_BUSINESS_JSON_BYTES / 2) + 32;
    const oversizedStream = createTrackedStreamResponse({
      status: 200,
      ok: true,
      headers: { 'content-type': 'application/json' },
      chunks: [
        new TextEncoder().encode(`{"ok":true,"a":"${'x'.repeat(halfPlus)}`),
        new TextEncoder().encode(`${'y'.repeat(halfPlus)}"}`),
      ],
    });
    assert.equal(await readJsonPayloadSafely(oversizedStream.response), null);
    assert.equal(oversizedStream.getReaderCalls(), 1);
    assert.equal(oversizedStream.getReaderCancelCalls(), 1);

    // 4. Multi-byte UTF-8 payload whose char length <= cap but UTF-8 byte length > cap fails closed
    const customCap = 64;
    const multiBytePayload = `{"a":"${'\u00e9'.repeat(32)}"}`; // 32 * 2 = 64 bytes + 8 bytes wrapper = 72 bytes > 64, length = 40 <= 64
    assert.ok(multiBytePayload.length <= customCap);
    assert.ok(
      new TextEncoder().encode(multiBytePayload).byteLength > customCap
    );
    const multiByteResponse = new Response(multiBytePayload, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(
      await readJsonPayloadSafely(multiByteResponse, undefined, customCap),
      null
    );

    // 5. Real null-body Response routes cleanly through readBoundedJsonResponse and returns null
    const nullBodyResponse = new Response(null, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(await readJsonPayloadSafely(nullBodyResponse), null);

    // 6. Invalid maxBytes fails closed
    const badCapRes = createTrackedStreamResponse({
      status: 200,
      ok: true,
      headers: { 'content-type': 'application/json' },
      chunks: [new TextEncoder().encode('{"ok":true}')],
    });
    assert.equal(
      await readJsonPayloadSafely(badCapRes.response, undefined, -1),
      null
    );
    assert.equal(badCapRes.getReaderCalls(), 0);
    assert.equal(badCapRes.getBodyCancelCalls(), 1);

    // 7. Pre-aborted and mid-stream AbortSignal cancel stream reader cleanly
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedRes = createTrackedStreamResponse({
      status: 200,
      ok: true,
      headers: { 'content-type': 'application/json' },
      chunks: [new TextEncoder().encode('{"ok":true}')],
    });
    assert.equal(
      await readJsonPayloadSafely(preAbortedRes.response, preAborted.signal),
      null
    );
    assert.equal(preAbortedRes.getReaderCalls(), 0);
    assert.equal(preAbortedRes.getBodyCancelCalls(), 1);

    const midStreamController = new AbortController();
    const stalledStream = createTrackedStreamResponse({
      status: 200,
      ok: true,
      headers: { 'content-type': 'application/json' },
      chunks: [new TextEncoder().encode('{"ok":')],
      stallAfterFirstChunk: true,
    });
    const stalledPromise = readJsonPayloadSafely(
      stalledStream.response,
      midStreamController.signal
    );
    midStreamController.abort();
    assert.equal(await stalledPromise, null);
    assert.equal(stalledStream.getReaderCalls(), 1);
    assert.equal(stalledStream.getReaderCancelCalls(), 1);

    // 8. Smuggled Content-Type and non-plain / own __proto__ JSON payloads are rejected
    for (const badType of [
      'text/html; note=application/json',
      'application/json, text/html',
      `application/json; pad=${'a'.repeat(520)}`,
      'application/json\r\nX-Injected: 1',
    ]) {
      const badCtRes = createTrackedLegacyMock({
        status: 200,
        ok: true,
        contentType: badType,
        jsonValue: { ok: true },
      });
      assert.equal(await readJsonPayloadSafely(badCtRes.response), null);
      assert.equal(badCtRes.getJsonCalls(), 0);
      assert.equal(badCtRes.getCancelCalls(), 1);
    }

    const protoPollutedStream = new Response(
      '{"__proto__":{"polluted":true},"ok":true}',
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
    assert.equal(await readJsonPayloadSafely(protoPollutedStream), null);

    const nonPlainLegacy = createTrackedLegacyMock({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: Object.create({ ok: true }),
    });
    assert.equal(await readJsonPayloadSafely(nonPlainLegacy.response), null);

    const dateLegacy = createTrackedLegacyMock({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: new Date(),
    });
    assert.equal(await readJsonPayloadSafely(dateLegacy.response), null);

    // 9. Legacy fallback races res.json() against AbortSignal and cancels body on abort
    const legacyAbort = new AbortController();
    const pendingLegacy = createTrackedLegacyMock({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonFn: () => new Promise(() => {}),
    });
    const pendingLegacyPromise = readJsonPayloadSafely(
      pendingLegacy.response,
      legacyAbort.signal
    );
    legacyAbort.abort();
    assert.equal(await pendingLegacyPromise, null);
    assert.equal(pendingLegacy.getJsonCalls(), 1);
    assert.equal(pendingLegacy.getCancelCalls(), 1);
  });

  it('hardens resolveBusinessWorkspaceResponse against 204/205, non-plain envelopes, own __proto__, and non-strict ok', () => {
    const validPayload: BusinessWorkspaceApiPayload = {
      ok: true,
      data: {
        businesses: [SAMPLE_BUSINESS],
        legacy_claims: [],
        reviews: [],
        reviews_degraded: false,
      },
    };

    // 204 and 205 fail closed even if ok === true and a payload was supplied
    assert.deepEqual(
      resolveBusinessWorkspaceResponse(204, true, validPayload),
      {
        kind: 'error',
        status: 204,
        payload: null,
      }
    );
    assert.deepEqual(
      resolveBusinessWorkspaceResponse(205, true, validPayload),
      {
        kind: 'error',
        status: 205,
        payload: null,
      }
    );

    // Inherited ok: true or truthy non-boolean ok fails closed
    const inheritedOk = Object.create({
      ok: true,
      data: { businesses: [SAMPLE_BUSINESS] },
    }) as BusinessWorkspaceApiPayload;
    assert.equal(
      resolveBusinessWorkspaceResponse(200, true, inheritedOk).kind,
      'error'
    );

    for (const nonStrictOk of [1, 'true', {}, []]) {
      const payload = {
        ok: nonStrictOk,
        data: { businesses: [SAMPLE_BUSINESS] },
      } as unknown as BusinessWorkspaceApiPayload;
      assert.equal(
        resolveBusinessWorkspaceResponse(200, true, payload).kind,
        'error'
      );
    }

    // Own __proto__ on payload or data fails closed
    const protoPayload = JSON.parse(
      '{"__proto__":{},"ok":true,"data":{"businesses":[]}}'
    ) as BusinessWorkspaceApiPayload;
    assert.equal(
      resolveBusinessWorkspaceResponse(200, true, protoPayload).kind,
      'error'
    );
    const protoData = {
      ok: true,
      data: JSON.parse('{"__proto__":{},"businesses":[]}'),
    } as BusinessWorkspaceApiPayload;
    assert.equal(
      resolveBusinessWorkspaceResponse(200, true, protoData).kind,
      'error'
    );

    // Inherited code does not spoof truncation cards
    const inheritedCode = Object.create({
      code: 'BUSINESS_LISTINGS_TRUNCATED',
    }) as BusinessWorkspaceApiPayload;
    assert.deepEqual(
      resolveBusinessWorkspaceResponse(503, false, inheritedCode),
      { kind: 'schema_unavailable' }
    );

    // Inherited businesses array on data fails closed
    const inheritedBusinesses = {
      ok: true,
      data: Object.create({ businesses: [SAMPLE_BUSINESS] }),
    } as BusinessWorkspaceApiPayload;
    assert.equal(
      resolveBusinessWorkspaceResponse(200, true, inheritedBusinesses).kind,
      'error'
    );

    // Valid plain envelope succeeds
    const validOutcome = resolveBusinessWorkspaceResponse(
      200,
      true,
      validPayload
    );
    assert.equal(validOutcome.kind, 'authenticated');
    if (validOutcome.kind === 'authenticated') {
      assert.equal(validOutcome.businesses[0]?.id, SAMPLE_BUSINESS.id);
    }
  });

  it('hardens executeBusinessListingsFetch against 204/205, oversized bodies, mid-stream aborts, and non-strict envelopes', async () => {
    // 204 and 205 fail closed without reading body and preserve existing listings
    for (const status of [204, 205] as const) {
      const mock = createTrackedLegacyMock({
        status,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true, data: { listings: [SAMPLE_LISTING] } },
      });
      const outcome = await executeBusinessListingsFetch({
        businessId: SAMPLE_BUSINESS.id,
        statusFilter: 'all',
        controller: new AbortController(),
        isStale: () => false,
        fetchFn: (async () => mock.response) as typeof fetch,
      });
      assert.deepEqual(outcome, {
        kind: 'error',
        status,
        payload: null,
        preserveListings: true,
      });
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }

    // Oversized streamed response fails closed and cancels reader
    const oversized = createTrackedStreamResponse({
      status: 200,
      ok: true,
      headers: {
        'content-type': 'application/json',
        'content-length': String(MAX_BUSINESS_JSON_BYTES + 128),
      },
      chunks: [new TextEncoder().encode('{"ok":true,"data":{"listings":[]}}')],
    });
    const oversizedOutcome = await executeBusinessListingsFetch({
      businessId: SAMPLE_BUSINESS.id,
      statusFilter: 'all',
      controller: new AbortController(),
      isStale: () => false,
      fetchFn: (async () => oversized.response) as typeof fetch,
    });
    assert.deepEqual(oversizedOutcome, {
      kind: 'error',
      status: 200,
      payload: null,
      preserveListings: true,
    });
    assert.equal(oversized.getReaderCalls(), 0);
    assert.ok(oversized.getBodyCancelCalls() >= 1);

    // Mid-stream abort cancels stream reader and returns stale
    const controller = new AbortController();
    const stalled = createTrackedStreamResponse({
      status: 200,
      ok: true,
      headers: { 'content-type': 'application/json' },
      chunks: [new TextEncoder().encode('{"ok":true,"data":')],
      stallAfterFirstChunk: true,
    });
    const fetchPromise = executeBusinessListingsFetch({
      businessId: SAMPLE_BUSINESS.id,
      statusFilter: 'approved',
      controller,
      isStale: () => false,
      fetchFn: (async () => stalled.response) as typeof fetch,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    assert.deepEqual(await fetchPromise, { kind: 'stale' });
    assert.equal(stalled.getReaderCancelCalls(), 1);

    // Non-strict ok: 1 and inherited data/listings fail closed
    for (const badJson of [
      { ok: 1, data: { listings: [SAMPLE_LISTING] } },
      { ok: 'true', data: { listings: [SAMPLE_LISTING] } },
      Object.create({ ok: true, data: { listings: [SAMPLE_LISTING] } }),
      { ok: true, data: Object.create({ listings: [SAMPLE_LISTING] }) },
    ]) {
      const mock = createTrackedLegacyMock({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: badJson,
      });
      const badOutcome = await executeBusinessListingsFetch({
        businessId: SAMPLE_BUSINESS.id,
        statusFilter: 'all',
        controller: new AbortController(),
        isStale: () => false,
        fetchFn: (async () => mock.response) as typeof fetch,
      });
      assert.equal(badOutcome.kind, 'error');
      if (badOutcome.kind === 'error') {
        assert.equal(badOutcome.preserveListings, true);
      }
    }

    // Real streamable Response with valid listings envelope succeeds
    const validRealRes = new Response(
      JSON.stringify({ ok: true, data: { listings: [SAMPLE_LISTING] } }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
    const okOutcome = await executeBusinessListingsFetch({
      businessId: SAMPLE_BUSINESS.id,
      statusFilter: 'approved',
      controller: new AbortController(),
      isStale: () => false,
      fetchFn: (async () => validRealRes) as typeof fetch,
    });
    assert.equal(okOutcome.kind, 'ok');
    if (okOutcome.kind === 'ok') {
      assert.equal(okOutcome.listings.length, 1);
      assert.equal(okOutcome.listings[0]?.id, SAMPLE_LISTING.id);
    }
  });

  it('hardens parseBusinessMutationResponse against 204/205, aborts, oversized bodies, and non-strict envelopes', async () => {
    // 204 and 205 reject and cancel unread body without reading JSON
    for (const status of [204, 205] as const) {
      const mock = createTrackedLegacyMock({
        status,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true },
      });
      assert.deepEqual(await parseBusinessMutationResponse(mock.response), {
        kind: 'error',
        status,
        payload: null,
      });
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }

    // Pre-aborted signal cancels unread body and returns aborted
    const preAbort = new AbortController();
    preAbort.abort();
    const preAbortMock = createTrackedLegacyMock({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: { ok: true },
    });
    assert.deepEqual(
      await parseBusinessMutationResponse(
        preAbortMock.response,
        preAbort.signal
      ),
      { kind: 'aborted' }
    );
    assert.equal(preAbortMock.getJsonCalls(), 0);
    assert.equal(preAbortMock.getCancelCalls(), 1);

    // Mid-stream abort cancels reader and returns aborted
    const midStreamAbort = new AbortController();
    const stalledMutation = createTrackedStreamResponse({
      status: 200,
      ok: true,
      headers: { 'content-type': 'application/json' },
      chunks: [new TextEncoder().encode('{"ok":')],
      stallAfterFirstChunk: true,
    });
    const stalledMutationPromise = parseBusinessMutationResponse(
      stalledMutation.response,
      midStreamAbort.signal
    );
    midStreamAbort.abort();
    assert.deepEqual(await stalledMutationPromise, { kind: 'aborted' });
    assert.equal(stalledMutation.getReaderCancelCalls(), 1);

    // Oversized mutation response fails closed
    const oversizedMutation = createTrackedStreamResponse({
      status: 200,
      ok: true,
      headers: {
        'content-type': 'application/json',
        'content-length': String(MAX_BUSINESS_JSON_BYTES + 1),
      },
      chunks: [new TextEncoder().encode('{"ok":true}')],
    });
    assert.deepEqual(
      await parseBusinessMutationResponse(oversizedMutation.response),
      { kind: 'error', status: 200, payload: null }
    );
    assert.equal(oversizedMutation.getReaderCalls(), 0);
    assert.ok(oversizedMutation.getBodyCancelCalls() >= 1);

    // Strict own-property ok === true check rejects non-boolean and inherited ok
    for (const badPayload of [
      { ok: 1 },
      { ok: 'true' },
      Object.create({ ok: true }),
      JSON.parse('{"__proto__":{},"ok":true}'),
    ]) {
      const mock = createTrackedLegacyMock({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: badPayload,
      });
      const outcome = await parseBusinessMutationResponse(mock.response);
      assert.equal(outcome.kind, 'error');
    }

    // Valid real streamable Response succeeds
    const okReal = new Response(
      JSON.stringify({
        ok: true,
        data: { business: { id: SAMPLE_BUSINESS.id } },
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
    const okOutcome = await parseBusinessMutationResponse<{
      readonly ok?: boolean;
      readonly data?: { readonly business?: { readonly id?: string } };
    }>(okReal);
    assert.equal(okOutcome.kind, 'ok');
    if (okOutcome.kind === 'ok') {
      assert.equal(okOutcome.payload.data?.business?.id, SAMPLE_BUSINESS.id);
    }
  });

  it('tracks and aborts in-flight mutation AbortControllers cleanly on teardown', () => {
    const registry = new Set<AbortController>();
    const first = createTrackedMutationController(registry);
    const second = createTrackedMutationController(registry);
    const third = createTrackedMutationController(registry);

    assert.equal(registry.size, 3);
    first.release();
    assert.equal(registry.size, 2);
    assert.equal(first.controller.signal.aborted, false);

    // Tolerate a throwing abort() without skipping subsequent controllers
    const throwingController = {
      abort() {
        throw new Error('Synthetic abort failure');
      },
    } as unknown as AbortController;
    registry.add(throwingController);

    abortTrackedMutationControllers(registry);
    assert.equal(registry.size, 0);
    assert.equal(first.controller.signal.aborted, false);
    assert.equal(second.controller.signal.aborted, true);
    assert.equal(third.controller.signal.aborted, true);

    // Releasing after teardown is idempotent
    second.release();
    third.release();
    assert.equal(registry.size, 0);
  });

  it('wires synchronous ref locks, tracked AbortControllers, mountedRef guards, and 204/205 guards across all handlers in BusinessOwnerDashboard.tsx', () => {
    const src = readFileSync(dashboardPath, 'utf8');

    // Hygiene invariants
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
    assert.doesNotMatch(
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''),
      /#[0-9a-f]{3,8}/i
    );

    // Uses readBoundedJsonResponse
    assert.match(src, /\breadBoundedJsonResponse\b/);

    // fetchWorkspace checks mountedRef, handles 204/205, and forwards controller.signal
    const wsStart = src.indexOf('const fetchWorkspace =');
    const wsEnd = src.indexOf('const fetchListingsForBusiness =', wsStart);
    assert.ok(wsStart > 0 && wsEnd > wsStart);
    const wsBody = src.slice(wsStart, wsEnd);
    assert.match(wsBody, /!mountedRef\.current/);
    assert.match(wsBody, /res\.status === 204 \|\| res\.status === 205/);
    assert.match(
      wsBody,
      /readJsonPayloadSafely<BusinessWorkspaceApiPayload>\(\s*res,\s*controller\.signal\s*\)/
    );

    // Unmount effect marks unmounted and aborts all tracked mutation controllers
    assert.match(
      src,
      /mountedRef\.current = true;[\s\S]*const trackedMutations = mutationAbortControllersRef\.current;[\s\S]*mountedRef\.current = false;[\s\S]*abortTrackedMutationControllers\(trackedMutations\)/
    );

    // handleSessionExpired aborts tracked mutations and guards unmount
    const expiredStart = src.indexOf('const handleSessionExpired =');
    const expiredEnd = src.indexOf('const canManageBusiness =', expiredStart);
    assert.ok(expiredStart > 0 && expiredEnd > expiredStart);
    const expiredBody = src.slice(expiredStart, expiredEnd);
    assert.match(
      expiredBody,
      /abortTrackedMutationControllers\(mutationAbortControllersRef\.current\)/
    );
    assert.match(expiredBody, /if \(!mountedRef\.current\) return;/);

    // Verify all 5 mutation handlers (6 fetch calls) wire ref locks, signal, abort cleanup, and mountedRef guards
    const handlers: ReadonlyArray<{
      readonly name: string;
      readonly lockRef: string;
      readonly expectedFetches: number;
    }> = [
      {
        name: 'handleSubmitBusiness',
        lockRef: 'bizSubmittingRef',
        expectedFetches: 1,
      },
      {
        name: 'submitListingModal',
        lockRef: 'listingSubmittingRef',
        expectedFetches: 2,
      },
      {
        name: 'handleSubmitLinkItem',
        lockRef: 'linkSubmittingRef',
        expectedFetches: 1,
      },
      {
        name: 'handleListingQuickAction',
        lockRef: 'listingActionBusyRef',
        expectedFetches: 1,
      },
      {
        name: 'handleSubmitReviewReply',
        lockRef: 'replySubmittingRef',
        expectedFetches: 1,
      },
    ];

    for (let i = 0; i < handlers.length; i += 1) {
      const entry = handlers[i]!;
      const start = src.indexOf(`const ${entry.name} =`);
      const next = handlers[i + 1];
      const end = next
        ? src.indexOf(`const ${next.name} =`, start)
        : src.indexOf('const handleTabKeyDown =', start);
      assert.ok(start > 0 && end > start, `Expected ${entry.name} bounds`);
      const body = src.slice(start, end);

      assert.match(
        body,
        new RegExp(`\\b${entry.lockRef}\\.current\\b`),
        `${entry.name} must guard same-tick double-submit with ${entry.lockRef}`
      );
      assert.match(
        body,
        new RegExp(`${entry.lockRef}\\.current = true;`),
        `${entry.name} must acquire ${entry.lockRef} synchronously`
      );
      assert.match(
        body,
        new RegExp(
          `finally\\s*\\{[\\s\\S]*release\\(\\);[\\s\\S]*${entry.lockRef}\\.current = false;[\\s\\S]*if \\(mountedRef\\.current\\)`
        ),
        `${entry.name} must release controller and ${entry.lockRef} in finally and guard state reset with mountedRef`
      );
      assert.match(
        body,
        /createTrackedMutationController\(\s*mutationAbortControllersRef\.current\s*\)/,
        `${entry.name} must register a tracked AbortController`
      );

      const signalCount = [...body.matchAll(/signal:\s*controller\.signal/g)]
        .length;
      assert.equal(
        signalCount,
        entry.expectedFetches,
        `${entry.name} must pass signal: controller.signal to every fetch()`
      );

      const cancelCount = [...body.matchAll(/cancelUnreadResponseBody\(res\)/g)]
        .length;
      assert.equal(
        cancelCount,
        entry.expectedFetches,
        `${entry.name} must cancel unread response bodies when unmounted/aborted after fetch()`
      );

      const abortedCheckCount = [
        ...body.matchAll(/outcome\.kind === 'aborted'/g),
      ].length;
      assert.equal(
        abortedCheckCount,
        entry.expectedFetches,
        `${entry.name} must short-circuit on outcome.kind === 'aborted' after every mutation response`
      );

      assert.match(
        body,
        /catch\s*\{\s*if\s*\(!mountedRef\.current \|\| controller\.signal\.aborted\)\s*\{/,
        `${entry.name} catch block must ignore aborts and post-unmount updates`
      );
    }
  });
});
