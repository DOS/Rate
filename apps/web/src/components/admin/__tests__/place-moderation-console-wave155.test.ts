import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  AdminBusinessListingRow,
  AdminBusinessRow,
} from '../../../lib/business-directory';
import {
  ADMIN_MODERATION_MUTATION_TIMEOUT_MS,
  ADMIN_MODERATION_QUEUE_TIMEOUT_MS,
  MAX_ADMIN_MODERATION_MUTATION_RESPONSE_BYTES,
  MAX_ADMIN_MODERATION_QUEUE_RESPONSE_BYTES,
  executeAdminBusinessListingModerationPatch,
  executeAdminBusinessModerationPatch,
  executeAdminClaimModerationPatch,
  executeAdminModerationQueueFetch,
  executeAdminModerationSingleMutation,
  executeAdminPhotoModerationPatch,
  parseAdminBusinessesQueueResponse,
  parseAdminModerationMutationResponse,
  parseAdminModerationQueueResponse,
  type AdminModerationNotice,
  type AdminModerationResponseLike,
  type AdminPlaceClaim,
  type AdminPlacePhoto,
  type ModerationQueueScope,
} from '../PlaceModerationConsole';

const testDir = dirname(fileURLToPath(import.meta.url));
const consolePath = join(testDir, '..', 'PlaceModerationConsole.tsx');

const MESSAGES = {
  unauthorizedError: 'Invalid or unauthorized moderation secret (401).',
  notConfiguredError:
    'Moderation secret is not configured on the server (503).',
  genericError: 'Could not complete the request. Please try again.',
  businessDomainConflictError:
    'This website domain is already verified for another business (409 DOMAIN_ALREADY_VERIFIED).',
  listingExclusiveRoleConflictError:
    'Another verified business already holds this exclusive role on the same item (409 EXCLUSIVE_ROLE_CONFLICT).',
  claimDnsNotVerifiedError:
    'Required DNS TXT record was not found for this domain (409 DNS_TXT_NOT_VERIFIED).',
  claimAlreadyVerifiedError:
    'Another verified owner claim already exists for this place (409 ALREADY_VERIFIED).',
  claimInvalidTransitionError:
    'Cannot transition this claim from its current state (409 INVALID_STATE_TRANSITION).',
  claimStateConflictError:
    'This claim changed concurrently (409). Refresh and try again.',
} as const;

const SAMPLE_BUSINESS: AdminBusinessRow = {
  id: 'biz-155',
  slug: 'acme-coffee',
  name: 'Acme Coffee',
  legal_name: 'Acme Coffee LLC',
  primary_type: 'place_operator',
  business_roles: ['place_operator'],
  country_code: 'VN',
  website_url: 'https://acme-coffee.vn',
  primary_domain: 'acme-coffee.vn',
  contact_email: 'owner@acme-coffee.vn',
  contact_phone: null,
  tax_id: null,
  description: null,
  verification_status: 'pending',
  domain_verified_at: null,
  verified_at: null,
  verified_by: null,
  created_by: 'user-1',
  created_at: '2026-12-27T00:00:00Z',
  updated_at: '2026-12-27T00:00:00Z',
};

const SAMPLE_LISTING: AdminBusinessListingRow = {
  id: 'listing-155',
  business_id: 'biz-155',
  business_name: 'Acme Coffee',
  business_domain: 'acme-coffee.vn',
  item_id: null,
  master_product_id: null,
  merchant_id: null,
  claim_id: null,
  listing_kind: 'place',
  relationship_role: 'owner',
  title: 'Acme Coffee District 1',
  category_slug: 'am-thuc-ca-phe',
  summary: null,
  website_url: null,
  address: null,
  province: 'Ho Chi Minh',
  price_vnd: null,
  status: 'pending_review',
  moderation_note: null,
  reviewed_by: null,
  reviewed_at: null,
  created_by: 'user-1',
  created_at: '2026-12-27T00:00:00Z',
  updated_at: '2026-12-27T00:00:00Z',
};

const SAMPLE_PHOTO: AdminPlacePhoto = {
  id: 'photo-155',
  place_id: 'place-155',
  place_title: 'Acme Coffee',
  place_slug: 'acme-coffee',
  uploader_display_name: 'Minh An',
  source: 'owner',
  review_id: null,
  url: 'https://cdn.rate.vn/place-photos/place-155/1.jpg',
  thumb_url: 'https://cdn.rate.vn/place-photos/place-155/1-thumb.jpg',
  width: 1200,
  height: 800,
  status: 'pending',
  is_primary: false,
  moderation_reason: null,
  report_count: 0,
  created_at: '2026-12-27T00:00:00Z',
};

const SAMPLE_CLAIM: AdminPlaceClaim = {
  id: 'claim-155',
  item_id: 'item-155',
  place_title: 'Acme Coffee',
  place_slug: 'acme-coffee',
  merchant_id: null,
  claimant_user_id: 'user-1',
  business_email: 'owner@acme-coffee.vn',
  verification_method: 'dns_txt',
  status: 'pending',
  verified_at: null,
  revoked_at: null,
  reviewed_by: null,
  metadata: null,
  created_at: '2026-12-27T00:00:00Z',
  updated_at: '2026-12-27T00:00:00Z',
};

function makeQueueRefs() {
  return {
    mountedRef: { current: true },
    sessionGenerationRef: { current: 1 },
    fetchSeqRef: {
      current: {
        photos: 0,
        claims: 0,
        businesses: 0,
        listings: 0,
      } as Record<ModerationQueueScope, number>,
    },
    fetchAbortRef: {
      current: {
        photos: null,
        claims: null,
        businesses: null,
        listings: null,
      } as Record<ModerationQueueScope, AbortController | null>,
    },
  };
}

function makeStreamResponse(options: {
  readonly chunks?: readonly Uint8Array[];
  readonly stall?: boolean;
  readonly status?: number;
  readonly headers?: Record<string, string>;
}) {
  let cancelled = false;
  let chunksRead = 0;
  const encoder = new TextEncoder();
  const list = options.chunks ?? [encoder.encode('{"ok":true}')];

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.stall) {
        return;
      }
      if (chunksRead < list.length) {
        controller.enqueue(list[chunksRead]!);
        chunksRead += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  const response = new Response(stream, {
    status: options.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...(options.headers ?? {}),
    },
  });

  return {
    response,
    wasCancelled: () => cancelled,
    getChunksRead: () => chunksRead,
  };
}

describe('PlaceModerationConsole Wave 155 bounded JSON reads and __proto__ guards', () => {
  test('exports expected byte-cap and timeout constants', () => {
    assert.equal(MAX_ADMIN_MODERATION_QUEUE_RESPONSE_BYTES, 2 * 1024 * 1024);
    assert.equal(MAX_ADMIN_MODERATION_MUTATION_RESPONSE_BYTES, 64 * 1024);
    assert.equal(ADMIN_MODERATION_QUEUE_TIMEOUT_MS, 15_000);
    assert.equal(ADMIN_MODERATION_MUTATION_TIMEOUT_MS, 15_000);
  });

  test('enforces 2 MiB byte cap on GET queue streams, Content-Length headers, and synthetic mocks', async () => {
    const encoder = new TextEncoder();

    // 1. Stream exceeding 2 MiB cancels reader and fails closed with queue_error
    const chunk64k = new Uint8Array(64 * 1024).fill(0x61); // 'a'
    const oversizedChunks: Uint8Array[] = [
      encoder.encode('{"ok":true,"data":{"photos":[{"id":"p1","pad":"'),
    ];
    for (let i = 0; i < 34; i += 1) {
      oversizedChunks.push(chunk64k);
    }
    oversizedChunks.push(encoder.encode('"}]}}'));

    const oversizedStream = makeStreamResponse({ chunks: oversizedChunks });
    const oversizedOutcome = await parseAdminModerationQueueResponse(
      oversizedStream.response,
      'photos',
      MESSAGES
    );
    assert.deepEqual(oversizedOutcome, {
      kind: 'queue_error',
      error: MESSAGES.genericError,
    });
    assert.equal(oversizedStream.wasCancelled(), true);
    assert.ok(oversizedStream.getChunksRead() <= 34);

    // 2. Declared Content-Length > 2 MiB cancels unread body without streaming
    const bigHeaderStream = makeStreamResponse({
      chunks: [encoder.encode('{"ok":true,"data":{"businesses":[]}}')],
      headers: {
        'content-length': String(MAX_ADMIN_MODERATION_QUEUE_RESPONSE_BYTES + 1),
      },
    });
    const bigHeaderOutcome = await parseAdminBusinessesQueueResponse(
      bigHeaderStream.response,
      'businesses',
      MESSAGES
    );
    assert.deepEqual(bigHeaderOutcome, {
      kind: 'queue_error',
      error: MESSAGES.genericError,
    });
    assert.equal(bigHeaderStream.wasCancelled(), true);
    assert.equal(bigHeaderStream.getChunksRead(), 0);

    // 3. Malformed Content-Length headers fail closed and cancel unread body
    for (const badLength of ['-1', 'abc', '10, 10', '10\r\n', '9'.repeat(65)]) {
      let cancelCalls = 0;
      const res: AdminModerationResponseLike = {
        ok: true,
        status: 200,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'content-type'
              ? 'application/json'
              : name.toLowerCase() === 'content-length'
                ? badLength
                : null,
        },
        body: {
          cancel: () => {
            cancelCalls += 1;
          },
        },
        json: async () => ({ ok: true, data: { claims: [] } }),
      };
      const outcome = await parseAdminModerationQueueResponse(
        res,
        'claims',
        MESSAGES
      );
      assert.deepEqual(outcome, {
        kind: 'queue_error',
        error: MESSAGES.genericError,
      });
      assert.equal(cancelCalls, 1);
    }

    // 4. Synthetic json()-only mock exceeding 2 MiB is rejected by bounded fallback
    let jsonCancelCalls = 0;
    const hugeJsonOnlyRes: AdminModerationResponseLike = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          jsonCancelCalls += 1;
        },
      },
      json: async () => ({
        ok: true,
        data: {
          photos: [
            {
              ...SAMPLE_PHOTO,
              moderation_reason: 'x'.repeat(
                MAX_ADMIN_MODERATION_QUEUE_RESPONSE_BYTES
              ),
            },
          ],
        },
      }),
    };
    const hugeJsonOutcome = await parseAdminModerationQueueResponse(
      hugeJsonOnlyRes,
      'photos',
      MESSAGES
    );
    assert.deepEqual(hugeJsonOutcome, {
      kind: 'queue_error',
      error: MESSAGES.genericError,
    });
    assert.equal(jsonCancelCalls, 1);

    // 5. Valid UTF-8 payload well within 2 MiB parses cleanly
    const validRes = new Response(
      JSON.stringify({ ok: true, data: { photos: [SAMPLE_PHOTO] } }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
    const validOutcome =
      await parseAdminModerationQueueResponse<AdminPlacePhoto>(
        validRes,
        'photos',
        MESSAGES
      );
    assert.equal(validOutcome.kind, 'ok');
    if (validOutcome.kind === 'ok') {
      assert.equal(validOutcome.items.length, 1);
      assert.equal(validOutcome.items[0]?.id, SAMPLE_PHOTO.id);
    }
  });

  test('enforces 64 KiB UTF-8 byte cap on PATCH mutation streams, text()-only, and json()-only mocks', async () => {
    const encoder = new TextEncoder();

    // 1. Stream > 64 KiB cancels reader and fails closed
    const oversizedPatchStream = makeStreamResponse({
      chunks: [
        encoder.encode('{"ok":true,"pad":"'),
        new Uint8Array(MAX_ADMIN_MODERATION_MUTATION_RESPONSE_BYTES).fill(0x62),
        encoder.encode('"}'),
      ],
    });
    const streamOutcome = await parseAdminModerationMutationResponse(
      oversizedPatchStream.response,
      MESSAGES
    );
    assert.deepEqual(streamOutcome, {
      ok: false,
      status: 200,
      code: null,
      error: MESSAGES.genericError,
    });
    assert.equal(oversizedPatchStream.wasCancelled(), true);

    // 2. Multi-byte UTF-8 payload whose JS string length < 64 KiB but UTF-8 bytes > 64 KiB
    const multiByteString = 'ệ'.repeat(25_000); // 25k UTF-16 code units, 75k UTF-8 bytes
    const multiByteRes = new Response(
      JSON.stringify({ ok: true, detail: multiByteString }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
    assert.ok(
      multiByteString.length < MAX_ADMIN_MODERATION_MUTATION_RESPONSE_BYTES
    );
    const multiByteOutcome = await parseAdminModerationMutationResponse(
      multiByteRes,
      MESSAGES
    );
    assert.equal(multiByteOutcome.ok, false);

    // 3. Synthetic text()-only mock (with non-stream body) enforces UTF-8 64 KiB cap
    let textCancelCalls = 0;
    const textOnlyRes: AdminModerationResponseLike = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          textCancelCalls += 1;
        },
      },
      text: async () => JSON.stringify({ ok: true, detail: multiByteString }),
      json: async () => ({ ok: true }),
    };
    const textOutcome = await parseAdminModerationMutationResponse(
      textOnlyRes,
      MESSAGES
    );
    assert.equal(textOutcome.ok, false);
    assert.equal(textCancelCalls, 1);

    // 4. Synthetic json()-only mock enforces UTF-8 64 KiB cap
    let jsonOnlyCancelCalls = 0;
    const jsonOnlyRes: AdminModerationResponseLike = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          jsonOnlyCancelCalls += 1;
        },
      },
      json: async () => ({ ok: true, detail: multiByteString }),
    };
    const jsonOnlyOutcome = await parseAdminModerationMutationResponse(
      jsonOnlyRes,
      MESSAGES
    );
    assert.equal(jsonOnlyOutcome.ok, false);
    assert.equal(jsonOnlyCancelCalls, 1);

    // 5. Payload within 64 KiB succeeds
    const validPatchRes = new Response(
      JSON.stringify({ ok: true, detail: 'ok' }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
    assert.deepEqual(
      await parseAdminModerationMutationResponse(validPatchRes, MESSAGES),
      { ok: true }
    );
  });

  test('rejects own __proto__ on parsed envelopes, data, and queue entries across all scopes', async () => {
    // 1. Own __proto__ on GET queue envelope (stream JSON.parse)
    const protoEnvelopeQueueRes = new Response(
      '{"__proto__":{"polluted":true},"ok":true,"data":{"photos":[]}}',
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
    assert.deepEqual(
      await parseAdminModerationQueueResponse(
        protoEnvelopeQueueRes,
        'photos',
        MESSAGES
      ),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );

    // 2. Own __proto__ on 503 envelope must NOT trigger auth_locked
    const proto503Res = new Response(
      '{"__proto__":{"polluted":true},"ok":false,"code":"MODERATION_NOT_CONFIGURED"}',
      { status: 503, headers: { 'content-type': 'application/json' } }
    );
    assert.deepEqual(
      await parseAdminModerationQueueResponse(proto503Res, 'photos', MESSAGES),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );

    // 3. Own __proto__ on PATCH mutation envelope
    const protoMutationRes = new Response(
      '{"__proto__":{"polluted":true},"ok":true}',
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
    assert.deepEqual(
      await parseAdminModerationMutationResponse(protoMutationRes, MESSAGES),
      { ok: false, status: 200, code: null, error: MESSAGES.genericError }
    );

    // 4. Own __proto__ on data object in GET queue
    const protoDataRes = new Response(
      '{"ok":true,"data":{"__proto__":{"polluted":true},"claims":[]}}',
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
    assert.deepEqual(
      await parseAdminModerationQueueResponse(protoDataRes, 'claims', MESSAGES),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );

    // 5. Own __proto__ on queue entries is skipped while clean entries survive
    const mixedEntriesJson =
      '{"ok":true,"data":{"photos":[' +
      '{"__proto__":{"polluted":true},"id":"bad-photo"},' +
      JSON.stringify(SAMPLE_PHOTO) +
      ']}}';
    const mixedRes = new Response(mixedEntriesJson, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const mixedOutcome =
      await parseAdminModerationQueueResponse<AdminPlacePhoto>(
        mixedRes,
        'photos',
        MESSAGES
      );
    assert.equal(mixedOutcome.kind, 'ok');
    if (mixedOutcome.kind === 'ok') {
      assert.equal(mixedOutcome.items.length, 1);
      assert.equal(mixedOutcome.items[0]?.id, SAMPLE_PHOTO.id);
    }

    // 6. Synthetic json()-only mock with non-enumerable own __proto__ on envelope/data/entry
    const badEnvObj: Record<string, unknown> = {
      ok: true,
      data: { businesses: [] },
    };
    Object.defineProperty(badEnvObj, '__proto__', {
      value: { polluted: true },
      enumerable: false,
      configurable: true,
    });
    let cancelCalls = 0;
    const synthBadEnvRes: AdminModerationResponseLike = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          cancelCalls += 1;
        },
      },
      json: async () => badEnvObj,
    };
    assert.deepEqual(
      await parseAdminBusinessesQueueResponse(
        synthBadEnvRes,
        'businesses',
        MESSAGES
      ),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );
    assert.equal(cancelCalls, 1);
  });
});

describe('PlaceModerationConsole Wave 155 hostile Response and AbortSignal guards', () => {
  test('guards throwing res.status, res.ok, res.type, res.headers, res.body, and cancels unread bodies safely', async () => {
    const makeThrowingRes = (
      override: Record<string, unknown>,
      onCancel: () => void
    ): AdminModerationResponseLike => {
      const base: Record<string, unknown> = {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            onCancel();
            return Promise.reject(new Error('cancel failed'));
          },
        },
        json: async () => ({ ok: true, data: { photos: [] } }),
      };
      for (const [k, desc] of Object.entries(
        Object.getOwnPropertyDescriptors(override)
      )) {
        Object.defineProperty(base, k, desc);
      }
      return base as unknown as AdminModerationResponseLike;
    };

    const hostileSpecs: readonly Record<string, unknown>[] = [
      {
        get status(): never {
          throw new Error('status getter exploded');
        },
      },
      {
        get ok(): never {
          throw new Error('ok getter exploded');
        },
      },
      {
        get type(): never {
          throw new Error('type getter exploded');
        },
      },
      { type: 'opaque' },
      { type: 'opaqueredirect' },
      { type: 'error' },
      {
        get headers(): never {
          throw new Error('headers getter exploded');
        },
      },
      {
        body: {
          getReader: 'not-a-function',
          cancel: () => {
            throw new Error('sync cancel throw');
          },
        },
      },
      {
        get text(): never {
          throw new Error('text getter exploded');
        },
      },
      {
        get json(): never {
          throw new Error('json getter exploded');
        },
      },
    ];

    for (const spec of hostileSpecs) {
      let cancelCount = 0;
      const res = makeThrowingRes(spec, () => {
        cancelCount += 1;
      });
      const qOutcome = await parseAdminModerationQueueResponse(
        res,
        'photos',
        MESSAGES
      );
      assert.deepEqual(qOutcome, {
        kind: 'queue_error',
        error: MESSAGES.genericError,
      });

      const mOutcome = await parseAdminModerationMutationResponse(
        res,
        MESSAGES
      );
      assert.equal(mOutcome.ok, false);
      assert.equal(mOutcome.error, MESSAGES.genericError);

      // Every spec without custom body override must have attempted body cancellation
      if (!Object.hasOwn(spec, 'body')) {
        assert.ok(cancelCount >= 2);
      }
    }

    // Nullish/non-object response fails closed cleanly
    assert.deepEqual(
      await parseAdminModerationQueueResponse(
        null as unknown as AdminModerationResponseLike,
        'photos',
        MESSAGES
      ),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );
    assert.deepEqual(
      await parseAdminModerationMutationResponse(
        undefined as unknown as AdminModerationResponseLike,
        MESSAGES
      ),
      { ok: false, status: null, code: null, error: MESSAGES.genericError }
    );

    // Throwing mapError callback falls back cleanly to sanitized error / genericError
    const mapThrowRes = new Response(
      JSON.stringify({ ok: false, code: 'CONFLICT', error: 'Conflict detail' }),
      { status: 409, headers: { 'content-type': 'application/json' } }
    );
    const mapThrowOutcome = await parseAdminModerationMutationResponse(
      mapThrowRes,
      MESSAGES,
      () => {
        throw new Error('mapper crashed');
      }
    );
    assert.deepEqual(mapThrowOutcome, {
      ok: false,
      status: 409,
      code: 'CONFLICT',
      error: 'Conflict detail',
    });
  });

  test('guards throwing signal.aborted, signal.addEventListener, and signal.removeEventListener', async () => {
    // 1. signal.aborted getter throws -> fails closed and cancels unread body
    const throwingAbortedSignal = {
      get aborted(): never {
        throw new Error('aborted getter threw');
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as AbortSignal;

    const s1 = makeStreamResponse({
      chunks: [new TextEncoder().encode('{"ok":true,"data":{"photos":[]}}')],
    });
    assert.deepEqual(
      await parseAdminModerationQueueResponse(
        s1.response,
        'photos',
        MESSAGES,
        throwingAbortedSignal
      ),
      { kind: 'queue_error', error: MESSAGES.genericError }
    );
    assert.equal(s1.wasCancelled(), true);

    const s2 = makeStreamResponse({
      chunks: [new TextEncoder().encode('{"ok":true}')],
    });
    assert.deepEqual(
      await parseAdminModerationMutationResponse(
        s2.response,
        MESSAGES,
        undefined,
        throwingAbortedSignal
      ),
      { ok: false, status: null, code: null, error: MESSAGES.genericError }
    );
    assert.equal(s2.wasCancelled(), true);

    // 2. signal.addEventListener throws -> does not crash bounded read or json()-only fallback
    const throwingAddListenerSignal = {
      aborted: false,
      addEventListener() {
        throw new Error('addEventListener threw');
      },
      removeEventListener() {
        throw new Error('removeEventListener threw');
      },
    } as unknown as AbortSignal;

    const validStreamRes = new Response(
      JSON.stringify({ ok: true, data: { claims: [SAMPLE_CLAIM] } }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
    const addListenerOutcome =
      await parseAdminModerationQueueResponse<AdminPlaceClaim>(
        validStreamRes,
        'claims',
        MESSAGES,
        throwingAddListenerSignal
      );
    assert.equal(addListenerOutcome.kind, 'ok');

    // 3. signal.removeEventListener throws in finally -> swallowed cleanly
    const throwingRemoveListenerSignal = {
      aborted: false,
      addEventListener() {},
      removeEventListener() {
        throw new Error('removeEventListener threw');
      },
    } as unknown as AbortSignal;

    const validMutationRes = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    assert.deepEqual(
      await parseAdminModerationMutationResponse(
        validMutationRes,
        MESSAGES,
        undefined,
        throwingRemoveListenerSignal
      ),
      { ok: true }
    );
  });
});

describe('PlaceModerationConsole Wave 155 queue fetch timeouts and unsolicited AbortError', () => {
  test('times out stalled queue fetch into queue_error (not stale), aborts linked signal, and cancels late response body', async () => {
    const refs = makeQueueRefs();
    const loadingStates: boolean[] = [];
    const queueErrors: Array<{ hasError: boolean; message: string | null }> =
      [];
    const notices: AdminModerationNotice[] = [];
    const lockedMessages: Array<string | null> = [];
    let capturedSignal: AbortSignal | undefined;
    let resolveLate!: (res: Response) => void;

    const outcome = await executeAdminModerationQueueFetch<AdminPlacePhoto>({
      scope: 'photos',
      url: '/api/v1/rate/admin/place-photos?filter=queue&limit=50',
      secret: 'sec-1',
      messages: MESSAGES,
      timeoutMs: 25,
      parseResponse: (res, signal) =>
        parseAdminModerationQueueResponse<AdminPlacePhoto>(
          res,
          'photos',
          MESSAGES,
          signal
        ),
      refs,
      callbacks: {
        setLoading: (v) => loadingStates.push(v),
        setQueueError: (hasError, message) =>
          queueErrors.push({ hasError, message }),
        setItems: () => {},
        pruneSelection: () => {},
        setStatusNotice: (n) => notices.push(n),
        lockWithError: (m) => lockedMessages.push(m),
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return await new Promise<Response>((resolve) => {
          resolveLate = resolve;
        });
      }) as unknown as typeof fetch,
    });

    assert.equal(outcome, 'queue_error');
    assert.ok(capturedSignal instanceof AbortSignal);
    assert.equal(capturedSignal.aborted, true);
    assert.deepEqual(lockedMessages, []);
    assert.deepEqual(loadingStates, [true, false]);
    assert.deepEqual(queueErrors, [
      { hasError: false, message: null },
      { hasError: true, message: MESSAGES.genericError },
    ]);
    assert.deepEqual(notices, [
      { kind: 'error', message: MESSAGES.genericError },
    ]);
    assert.equal(refs.fetchAbortRef.current.photos, null);

    // Late response arriving after timeout must have its unread body cancelled
    const lateStream = makeStreamResponse({
      chunks: [new TextEncoder().encode('{"ok":true,"data":{"photos":[]}}')],
    });
    resolveLate(lateStream.response);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateStream.wasCancelled(), true);
  });

  test('times out stalled queue response stream into queue_error and cancels reader', async () => {
    const refs = makeQueueRefs();
    const stalledStream = makeStreamResponse({ stall: true });
    const notices: AdminModerationNotice[] = [];

    const outcome = await executeAdminModerationQueueFetch<AdminPlaceClaim>({
      scope: 'claims',
      url: '/api/v1/rate/admin/place-claims?status=pending&limit=50',
      secret: 'sec-1',
      messages: MESSAGES,
      timeoutMs: 25,
      suppressErrorNotice: true,
      parseResponse: (res, signal) =>
        parseAdminModerationQueueResponse<AdminPlaceClaim>(
          res,
          'claims',
          MESSAGES,
          signal
        ),
      refs,
      callbacks: {
        setLoading: () => {},
        setQueueError: () => {},
        setItems: () => {},
        pruneSelection: () => {},
        setStatusNotice: (n) => notices.push(n),
        lockWithError: () => {},
      },
      fetchImpl: (async () =>
        stalledStream.response) as unknown as typeof fetch,
    });

    assert.equal(outcome, 'queue_error');
    assert.equal(stalledStream.wasCancelled(), true);
    assert.deepEqual(notices, []);
  });

  test('distinguishes genuine caller abort (stale) from unsolicited AbortError (queue_error)', async () => {
    // 1. Unsolicited DOMException('AbortError') when neither caller nor timeout aborted -> queue_error
    for (const unsolicitedErr of [
      new DOMException('Network aborted unexpectedly', 'AbortError'),
      Object.assign(new Error('Synthetic abort'), { name: 'AbortError' }),
    ]) {
      const refs = makeQueueRefs();
      const queueErrors: Array<{ hasError: boolean; message: string | null }> =
        [];
      const notices: AdminModerationNotice[] = [];
      let loading = false;

      const outcome = await executeAdminModerationQueueFetch<AdminPlacePhoto>({
        scope: 'photos',
        url: '/api/v1/rate/admin/place-photos?filter=pending&limit=50',
        secret: 'sec-1',
        messages: MESSAGES,
        timeoutMs: 5_000,
        parseResponse: (res, signal) =>
          parseAdminModerationQueueResponse<AdminPlacePhoto>(
            res,
            'photos',
            MESSAGES,
            signal
          ),
        refs,
        callbacks: {
          setLoading: (v) => {
            loading = v;
          },
          setQueueError: (hasError, message) =>
            queueErrors.push({ hasError, message }),
          setItems: () => {},
          pruneSelection: () => {},
          setStatusNotice: (n) => notices.push(n),
          lockWithError: () => {},
        },
        fetchImpl: (async () => {
          throw unsolicitedErr;
        }) as unknown as typeof fetch,
      });

      assert.equal(outcome, 'queue_error');
      assert.equal(loading, false);
      assert.deepEqual(queueErrors.at(-1), {
        hasError: true,
        message: MESSAGES.genericError,
      });
      assert.deepEqual(notices, [
        { kind: 'error', message: MESSAGES.genericError },
      ]);
    }

    // 2. Genuine caller abort -> returns 'stale' without surfacing queue_error or statusNotice
    const refs = makeQueueRefs();
    const queueErrors: Array<{ hasError: boolean; message: string | null }> =
      [];
    const notices: AdminModerationNotice[] = [];
    let linkedSignal: AbortSignal | undefined;

    const promise = executeAdminModerationQueueFetch<AdminPlacePhoto>({
      scope: 'photos',
      url: '/api/v1/rate/admin/place-photos?filter=pending&limit=50',
      secret: 'sec-1',
      messages: MESSAGES,
      timeoutMs: 5_000,
      parseResponse: (res, signal) =>
        parseAdminModerationQueueResponse<AdminPlacePhoto>(
          res,
          'photos',
          MESSAGES,
          signal
        ),
      refs,
      callbacks: {
        setLoading: () => {},
        setQueueError: (hasError, message) =>
          queueErrors.push({ hasError, message }),
        setItems: () => {},
        pruneSelection: () => {},
        setStatusNotice: (n) => notices.push(n),
        lockWithError: () => {},
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        linkedSignal = init?.signal ?? undefined;
        return await new Promise<Response>(() => {});
      }) as unknown as typeof fetch,
    });

    refs.fetchAbortRef.current.photos?.abort();
    const callerAbortOutcome = await promise;
    assert.equal(callerAbortOutcome, 'stale');
    assert.equal(linkedSignal?.aborted, true);
    assert.deepEqual(queueErrors, [{ hasError: false, message: null }]);
    assert.deepEqual(notices, []);
  });
});

describe('PlaceModerationConsole Wave 155 PATCH per-request timeouts and unmount invariant', () => {
  test('all 4 PATCH helpers abort on per-request timeout, cancel late/stalled bodies, and preserve unmount/stale invariant', async () => {
    const patchRunners = [
      {
        name: 'business',
        run: (
          refs: {
            mountedRef: { current: boolean };
            sessionGenerationRef: { current: number };
          },
          fetchImpl: typeof fetch,
          timeoutMs?: number
        ) =>
          executeAdminBusinessModerationPatch({
            secret: 'sec-1',
            business: SAMPLE_BUSINESS,
            nextStatus: 'verified',
            verifyDomain: false,
            messages: MESSAGES,
            refs,
            timeoutMs,
            fetchImpl,
          }),
      },
      {
        name: 'listing',
        run: (
          refs: {
            mountedRef: { current: boolean };
            sessionGenerationRef: { current: number };
          },
          fetchImpl: typeof fetch,
          timeoutMs?: number
        ) =>
          executeAdminBusinessListingModerationPatch({
            secret: 'sec-1',
            listing: SAMPLE_LISTING,
            nextStatus: 'approved',
            resolvedNote: 'looks good',
            itemId: '',
            messages: MESSAGES,
            refs,
            timeoutMs,
            fetchImpl,
          }),
      },
      {
        name: 'photo',
        run: (
          refs: {
            mountedRef: { current: boolean };
            sessionGenerationRef: { current: number };
          },
          fetchImpl: typeof fetch,
          timeoutMs?: number
        ) =>
          executeAdminPhotoModerationPatch({
            secret: 'sec-1',
            photo: SAMPLE_PHOTO,
            action: 'approve',
            resolvedReason: '',
            messages: MESSAGES,
            refs,
            timeoutMs,
            fetchImpl,
          }),
      },
      {
        name: 'claim',
        run: (
          refs: {
            mountedRef: { current: boolean };
            sessionGenerationRef: { current: number };
          },
          fetchImpl: typeof fetch,
          timeoutMs?: number
        ) =>
          executeAdminClaimModerationPatch({
            secret: 'sec-1',
            claim: SAMPLE_CLAIM,
            nextStatus: 'verified',
            resolvedNote: '',
            messages: MESSAGES,
            refs,
            timeoutMs,
            fetchImpl,
          }),
      },
    ] as const;

    for (const runner of patchRunners) {
      // A. Per-request timeout during stalled fetch -> REQUEST_TIMEOUT + cancels late body
      {
        const refs = {
          mountedRef: { current: true },
          sessionGenerationRef: { current: 1 },
        };
        let capturedSignal: AbortSignal | undefined;
        let resolveLate!: (res: Response) => void;

        const outcome = await runner.run(
          refs,
          (async (_url: string | URL | Request, init?: RequestInit) => {
            capturedSignal = init?.signal ?? undefined;
            return await new Promise<Response>((resolve) => {
              resolveLate = resolve;
            });
          }) as unknown as typeof fetch,
          25
        );

        assert.deepEqual(
          outcome,
          {
            ok: false,
            status: null,
            code: 'REQUEST_TIMEOUT',
            error: MESSAGES.genericError,
          },
          `${runner.name}: stalled fetch must time out with REQUEST_TIMEOUT`
        );
        assert.ok(capturedSignal instanceof AbortSignal);
        assert.equal(capturedSignal.aborted, true);

        const lateStream = makeStreamResponse({
          chunks: [new TextEncoder().encode('{"ok":true}')],
        });
        resolveLate(lateStream.response);
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(
          lateStream.wasCancelled(),
          true,
          `${runner.name}: late response after timeout must cancel unread body`
        );
      }

      // B. Per-request timeout during stalled response body stream -> REQUEST_TIMEOUT + cancels stream
      {
        const refs = {
          mountedRef: { current: true },
          sessionGenerationRef: { current: 1 },
        };
        const stalledStream = makeStreamResponse({ stall: true });
        const outcome = await runner.run(
          refs,
          (async () => stalledStream.response) as unknown as typeof fetch,
          25
        );
        assert.deepEqual(
          outcome,
          {
            ok: false,
            status: null,
            code: 'REQUEST_TIMEOUT',
            error: MESSAGES.genericError,
          },
          `${runner.name}: stalled stream must time out with REQUEST_TIMEOUT`
        );
        assert.equal(stalledStream.wasCancelled(), true);
      }

      // C. Unmount invariant: unmount does NOT abort in-flight PATCH; cancels unread body on settlement
      {
        const refs = {
          mountedRef: { current: true },
          sessionGenerationRef: { current: 1 },
        };
        let capturedSignal: AbortSignal | undefined;
        let resolveFetch!: (res: Response) => void;

        const promise = runner.run(
          refs,
          (async (_url: string | URL | Request, init?: RequestInit) => {
            capturedSignal = init?.signal ?? undefined;
            return await new Promise<Response>((resolve) => {
              resolveFetch = resolve;
            });
          }) as unknown as typeof fetch,
          5_000
        );

        refs.mountedRef.current = false;
        assert.ok(capturedSignal instanceof AbortSignal);
        assert.equal(
          capturedSignal.aborted,
          false,
          `${runner.name}: unmount must NOT abort already-dispatched PATCH`
        );

        const settledStream = makeStreamResponse({
          chunks: [new TextEncoder().encode('{"ok":true}')],
        });
        resolveFetch(settledStream.response);
        const outcome = await promise;
        assert.deepEqual(outcome, {
          ok: false,
          status: null,
          code: 'STALE_SESSION',
          error: MESSAGES.genericError,
        });
        assert.equal(settledStream.wasCancelled(), true);
      }

      // D. Session generation bump does NOT abort in-flight PATCH; cancels unread 401 body without authLocked
      {
        const refs = {
          mountedRef: { current: true },
          sessionGenerationRef: { current: 1 },
        };
        let capturedSignal: AbortSignal | undefined;
        let resolveFetch!: (res: Response) => void;

        const promise = runner.run(
          refs,
          (async (_url: string | URL | Request, init?: RequestInit) => {
            capturedSignal = init?.signal ?? undefined;
            return await new Promise<Response>((resolve) => {
              resolveFetch = resolve;
            });
          }) as unknown as typeof fetch,
          5_000
        );

        refs.sessionGenerationRef.current += 1;
        assert.ok(capturedSignal instanceof AbortSignal);
        assert.equal(
          capturedSignal.aborted,
          false,
          `${runner.name}: session lock must NOT abort already-dispatched PATCH`
        );

        const settled401Stream = makeStreamResponse({
          status: 401,
          chunks: [new TextEncoder().encode('{"ok":false}')],
        });
        resolveFetch(settled401Stream.response);
        const outcome = await promise;
        assert.equal(outcome.ok, false);
        assert.equal(outcome.authLocked, undefined);
        assert.equal(outcome.code, 'STALE_SESSION');
        assert.equal(settled401Stream.wasCancelled(), true);
      }

      // E. Unsolicited AbortError when neither stale nor timed out -> NETWORK_ERROR
      {
        const refs = {
          mountedRef: { current: true },
          sessionGenerationRef: { current: 1 },
        };
        const outcome = await runner.run(
          refs,
          (async () => {
            throw new DOMException('Unexpected abort', 'AbortError');
          }) as unknown as typeof fetch,
          5_000
        );
        assert.deepEqual(
          outcome,
          {
            ok: false,
            status: null,
            code: 'NETWORK_ERROR',
            error: MESSAGES.genericError,
          },
          `${runner.name}: unsolicited AbortError must surface NETWORK_ERROR`
        );
      }
    }
  });

  test('executeAdminModerationSingleMutation reconciles queue on REQUEST_TIMEOUT without calling onSuccess and preserves error notice if refresh throws', async () => {
    const mutationRefs = {
      mountedRef: { current: true },
      sessionGenerationRef: { current: 1 },
      busyRef: { current: false },
      batchRunningRef: { current: false },
    };

    // 1. REQUEST_TIMEOUT triggers reconciliation refreshQueue() while keeping error notice
    const notices: Array<AdminModerationNotice | null> = [];
    const busyEvents: Array<string | null> = [];
    let onSuccessCalls = 0;
    let refreshCalls = 0;

    const timeoutOutcome = await executeAdminModerationSingleMutation({
      itemId: 'claim-155',
      activeSecret: 'sec-1',
      batchRunning: false,
      messages: MESSAGES,
      refs: mutationRefs,
      callbacks: {
        setBusyId: (id) => busyEvents.push(id),
        setStatusNotice: (n) => notices.push(n),
        lockWithError: () => {},
        executeRequest: async () => ({
          ok: false,
          status: null,
          code: 'REQUEST_TIMEOUT',
          error: MESSAGES.genericError,
        }),
        onSuccess: () => {
          onSuccessCalls += 1;
        },
        refreshQueue: async () => {
          refreshCalls += 1;
        },
      },
    });

    assert.equal(timeoutOutcome, 'error');
    assert.equal(onSuccessCalls, 0);
    assert.equal(refreshCalls, 1);
    assert.deepEqual(notices.at(-1), {
      kind: 'error',
      message: MESSAGES.genericError,
    });
    assert.equal(mutationRefs.busyRef.current, false);
    assert.deepEqual(busyEvents, ['claim-155', null]);

    // 2. REQUEST_TIMEOUT preserves error notice if reconciliation refreshQueue() throws
    notices.length = 0;
    const throwingRefreshOutcome = await executeAdminModerationSingleMutation({
      itemId: 'claim-156',
      activeSecret: 'sec-1',
      batchRunning: false,
      messages: MESSAGES,
      refs: mutationRefs,
      callbacks: {
        setBusyId: () => {},
        setStatusNotice: (n) => notices.push(n),
        lockWithError: () => {},
        executeRequest: async () => ({
          ok: false,
          status: null,
          code: 'REQUEST_TIMEOUT',
          error: MESSAGES.genericError,
        }),
        onSuccess: () => {
          onSuccessCalls += 1;
        },
        refreshQueue: async () => {
          refreshCalls += 1;
          throw new Error('Refresh crashed');
        },
      },
    });

    assert.equal(throwingRefreshOutcome, 'error');
    assert.equal(onSuccessCalls, 0);
    assert.equal(refreshCalls, 2);
    assert.deepEqual(notices.at(-1), {
      kind: 'error',
      message: MESSAGES.genericError,
    });
    assert.equal(mutationRefs.busyRef.current, false);

    // 3. Non-timeout failure (e.g. NETWORK_ERROR) does not trigger reconciliation refresh
    const networkFailOutcome = await executeAdminModerationSingleMutation({
      itemId: 'claim-157',
      activeSecret: 'sec-1',
      batchRunning: false,
      messages: MESSAGES,
      refs: mutationRefs,
      callbacks: {
        setBusyId: () => {},
        setStatusNotice: () => {},
        lockWithError: () => {},
        executeRequest: async () => ({
          ok: false,
          status: null,
          code: 'NETWORK_ERROR',
          error: MESSAGES.genericError,
        }),
        onSuccess: () => {
          onSuccessCalls += 1;
        },
        refreshQueue: async () => {
          refreshCalls += 1;
        },
      },
    });

    assert.equal(networkFailOutcome, 'error');
    assert.equal(refreshCalls, 2);
  });

  test('PlaceModerationConsole.tsx wires readBoundedJsonResponse and satisfies Wave 155 source invariants', () => {
    const src = readFileSync(consolePath, 'utf8');
    assert.ok(src.includes('readBoundedJsonResponse'));
    assert.ok(src.includes('MAX_ADMIN_MODERATION_QUEUE_RESPONSE_BYTES'));
    assert.ok(src.includes('MAX_ADMIN_MODERATION_MUTATION_RESPONSE_BYTES'));
    assert.ok(src.includes('ADMIN_MODERATION_QUEUE_TIMEOUT_MS'));
    assert.ok(src.includes('ADMIN_MODERATION_MUTATION_TIMEOUT_MS'));
    assert.ok(src.includes('snapshotAdminModerationResponseMeta'));
    assert.ok(src.includes('createLinkedRequestTimeoutGuard'));
    assert.doesNotMatch(src, /\bfunction\s+isAbortError\b/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&[mn]dash;/i);
  });
});
