import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MAX_PLACE_PHOTO_SERVER_ERROR_LENGTH,
  applyPlaceClaimStatusOutcome,
  executePlaceClaimStatusRefresh,
  executePlacePhotoUploadBatch,
  executePlacePhotosRefresh,
  extractPlacePhotoServerError,
  parsePlaceClaimStatusResponse,
  parsePlaceClaimSubmitResponse,
  parsePlaceClaimVerifyDnsResponse,
  parsePlacePhotoDeleteResponse,
  parsePlacePhotoReportResponse,
  parsePlacePhotoSetPrimaryResponse,
  parsePlacePhotoUploadResponse,
  parsePlacePhotosListResponse,
  readPlacePhotoJsonRecord,
  type PlaceClaimStatusViewState,
  type PlacePhotoFetchResponseLike,
} from '../PlacePhotoInteractivePanel';
import type { PlacePhotoItem } from '@/lib/place-photo-urls';

const here = dirname(fileURLToPath(import.meta.url));
const panelPath = join(here, '..', 'PlacePhotoInteractivePanel.tsx');

const PLACE_ID = '11111111-1111-4111-8111-111111115111';

const SAMPLE_PHOTO_A: PlacePhotoItem = {
  id: '22222222-2222-4222-8222-222222225111',
  place_id: PLACE_ID,
  uploader_display_name: 'Minh Anh',
  source: 'review',
  review_id: null,
  url: '/api/v1/rate/places/photos/a.webp',
  thumb_url: '/api/v1/rate/places/photos/a_thumb.webp',
  width: 1200,
  height: 900,
  status: 'approved',
  is_primary: true,
  created_at: '2026-12-20T00:00:00.000Z',
  is_own: true,
};

const SAMPLE_PHOTO_B: PlacePhotoItem = {
  ...SAMPLE_PHOTO_A,
  id: '33333333-3333-4333-8333-333333335111',
  source: 'owner',
  is_primary: false,
  status: 'pending',
};

const MESSAGES = {
  signInRequired: 'Please sign in.',
  authExpired: 'Session expired.',
  dnsNotVerified: 'DNS TXT record not found yet.',
  alreadyReported: 'You have already reported this photo.',
  genericError: 'Could not complete your request.',
  uploadSuccess: (n: number) => `Uploaded ${n} review photos.`,
  ownerUploadSuccess: (n: number) => `Uploaded ${n} owner photos.`,
};

function createTrackedMockResponse(options: {
  readonly status: number;
  readonly ok: boolean;
  readonly contentType?: string | null;
  readonly jsonValue?: unknown;
  readonly jsonError?: Error;
  readonly jsonPromise?: Promise<unknown>;
}) {
  let cancelCalls = 0;
  let jsonCalls = 0;
  const response: PlacePhotoFetchResponseLike = {
    status: options.status,
    ok: options.ok,
    headers: {
      get(name: string) {
        if (name.toLowerCase() === 'content-type') {
          return options.contentType ?? null;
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
      if (options.jsonPromise) {
        return options.jsonPromise;
      }
      if (options.jsonError) {
        throw options.jsonError;
      }
      return options.jsonValue;
    },
  };

  return {
    response,
    getCancelCalls: () => cancelCalls,
    getJsonCalls: () => jsonCalls,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('PlacePhotoInteractivePanel envelope hardening and fetch race guards (DOS/Rate#5111)', () => {
  it('rejects 204/205/304, non-JSON content types, JSON errors, and non-plain records in readPlacePhotoJsonRecord', async () => {
    for (const status of [204, 205, 304]) {
      const tracked = createTrackedMockResponse({
        status,
        ok: status === 204 || status === 205,
        contentType: 'application/json',
        jsonValue: { ok: true },
      });
      const parsed = await readPlacePhotoJsonRecord(tracked.response);
      assert.equal(parsed, null);
      assert.equal(tracked.getJsonCalls(), 0);
      assert.equal(tracked.getCancelCalls(), 1);
    }

    for (const contentType of [
      'text/html; charset=utf-8',
      'text/plain',
      'application/octet-stream',
    ]) {
      const tracked = createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType,
        jsonValue: { ok: true },
      });
      const parsed = await readPlacePhotoJsonRecord(tracked.response);
      assert.equal(parsed, null);
      assert.equal(tracked.getJsonCalls(), 0);
      assert.equal(tracked.getCancelCalls(), 1);
    }

    const brokenJson = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonError: new SyntaxError('Unexpected end of JSON input'),
    });
    assert.equal(await readPlacePhotoJsonRecord(brokenJson.response), null);
    assert.equal(brokenJson.getCancelCalls(), 1);

    const nonRecordPayloads: readonly unknown[] = [
      null,
      undefined,
      'ok',
      42,
      true,
      [],
      [{ ok: true }],
      new Date(),
      Object.create({ ok: true }),
    ];
    for (const value of nonRecordPayloads) {
      const tracked = createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: value,
      });
      assert.equal(await readPlacePhotoJsonRecord(tracked.response), null);
    }

    for (const contentType of [
      'application/json',
      'application/json; charset=utf-8',
      'application/problem+json',
      null,
    ]) {
      const tracked = createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType,
        jsonValue: { ok: true },
      });
      assert.deepEqual(await readPlacePhotoJsonRecord(tracked.response), {
        ok: true,
      });
    }
  });

  it('bounds and sanitizes server error strings and ignores non-string or inherited error properties', () => {
    const longRaw = `  \u0000Line1\n\tLine2\uD800  ${'a'.repeat(400)}`;
    const bounded = extractPlacePhotoServerError(
      { error: longRaw },
      MESSAGES.genericError
    );
    assert.ok(bounded.length <= MAX_PLACE_PHOTO_SERVER_ERROR_LENGTH);
    assert.ok(bounded.startsWith('Line1 Line2 '));
    assert.equal(/\p{Cc}/u.test(bounded), false);

    assert.equal(
      extractPlacePhotoServerError({ error: '   \n\t\x00  ' }, 'Fallback'),
      'Fallback'
    );
    assert.equal(
      extractPlacePhotoServerError({ error: 12345 }, 'Fallback'),
      'Fallback'
    );
    assert.equal(extractPlacePhotoServerError(null, 'Fallback'), 'Fallback');

    const inherited = Object.create({ error: 'Spoofed inherited error' });
    assert.equal(
      extractPlacePhotoServerError(
        inherited as Record<string, unknown>,
        'Fallback'
      ),
      'Fallback'
    );
  });

  it('validates photo list GET responses strictly in parsePlacePhotosListResponse', async () => {
    const valid = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        data: {
          photos: [SAMPLE_PHOTO_A],
          own_photo_count: 1,
          my_photos: [SAMPLE_PHOTO_B],
        },
      },
    });
    const okOutcome = await parsePlacePhotosListResponse(
      valid.response,
      MESSAGES.genericError
    );
    assert.equal(okOutcome.kind, 'ok');
    if (okOutcome.kind === 'ok') {
      assert.equal(okOutcome.photos.length, 1);
      assert.equal(okOutcome.photos[0]?.id, SAMPLE_PHOTO_A.id);
      assert.equal(okOutcome.ownPhotoCount, 1);
      assert.equal(okOutcome.myPhotos?.length, 1);
      assert.equal(okOutcome.myPhotos?.[0]?.id, SAMPLE_PHOTO_B.id);
    }

    const malformedCases = [
      createTrackedMockResponse({ status: 204, ok: true }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'text/html',
        jsonValue: { ok: true, data: { photos: [] } },
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: false, error: 'Database unavailable' },
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: 'true', data: { photos: [] } },
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true, data: null },
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true, data: { photos: 'not-an-array' } },
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true, data: { photos: [null] } },
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true, data: { photos: [], own_photo_count: -1 } },
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true, data: { photos: [], my_photos: 'bad' } },
      }),
      createTrackedMockResponse({
        status: 503,
        ok: false,
        contentType: 'application/json',
        jsonValue: { ok: false, error: 'Service temporarily down' },
      }),
    ];

    for (const testCase of malformedCases) {
      const outcome = await parsePlacePhotosListResponse(
        testCase.response,
        MESSAGES.genericError
      );
      assert.equal(outcome.kind, 'error');
    }
  });

  it('validates claim status GET responses and keeps claimAuthExpired set until a validated ok:true payload arrives', async () => {
    const auth401 = createTrackedMockResponse({
      status: 401,
      ok: false,
      contentType: 'application/json',
      jsonValue: { ok: false, error: 'Unauthorized' },
    });
    const outcome401 = await parsePlaceClaimStatusResponse(
      auth401.response,
      MESSAGES.genericError
    );
    assert.deepEqual(outcome401, { kind: 'auth_expired' });
    assert.equal(auth401.getJsonCalls(), 0);
    assert.equal(auth401.getCancelCalls(), 1);

    let viewState: PlaceClaimStatusViewState = {
      claimState: null,
      claimAuthExpired: false,
    };
    viewState = applyPlaceClaimStatusOutcome(viewState, outcome401);
    assert.equal(viewState.claimAuthExpired, true);
    assert.equal(viewState.claimState, null);

    const invalidClaimResponses = [
      createTrackedMockResponse({ status: 204, ok: true }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'text/html',
        jsonValue: { ok: true, data: {} },
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: [],
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: false, error: 'Claim backend degraded' },
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true, data: null },
      }),
      createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: {
          ok: true,
          data: {
            has_verified_owner: false,
            is_verified_owner: false,
            my_claim: { id: 'c1', status: 'bogus_status' },
          },
        },
      }),
      createTrackedMockResponse({
        status: 500,
        ok: false,
        contentType: 'application/json',
        jsonValue: { ok: false, error: 'Internal server error' },
      }),
    ];

    for (const invalid of invalidClaimResponses) {
      const outcome = await parsePlaceClaimStatusResponse(
        invalid.response,
        MESSAGES.genericError
      );
      assert.equal(outcome.kind, 'error');
      const nextState = applyPlaceClaimStatusOutcome(viewState, outcome);
      assert.equal(
        nextState.claimAuthExpired,
        true,
        'claimAuthExpired must remain true on non-ok or malformed claim responses'
      );
      assert.equal(nextState.claimState, null);
    }

    assert.equal(
      applyPlaceClaimStatusOutcome(viewState, { kind: 'stale' })
        .claimAuthExpired,
      true
    );

    const validClaim = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        data: {
          has_verified_owner: true,
          is_verified_owner: true,
          website_host: 'example.vn',
          my_claim: {
            id: 'claim-1',
            business_email: 'owner@example.vn',
            verification_method: 'dns_txt',
            status: 'verified',
            created_at: '2026-12-20T00:00:00.000Z',
          },
        },
      },
    });
    const okOutcome = await parsePlaceClaimStatusResponse(
      validClaim.response,
      MESSAGES.genericError
    );
    assert.equal(okOutcome.kind, 'ok');
    viewState = applyPlaceClaimStatusOutcome(viewState, okOutcome);
    assert.equal(viewState.claimAuthExpired, false);
    assert.equal(viewState.claimState?.is_verified_owner, true);
    assert.equal(viewState.claimState?.website_host, 'example.vn');
    assert.equal(viewState.claimState?.my_claim?.status, 'verified');
  });

  it('hardens all 6 mutation parsers against 204, non-JSON, non-record, ok!==true 2xx, and bounds non-2xx server errors', async () => {
    const mutationParsers: ReadonlyArray<{
      readonly name: string;
      readonly run: (
        res: PlacePhotoFetchResponseLike
      ) => Promise<{ readonly kind: string; readonly message?: string }>;
      readonly expectedAuthMessage: string;
    }> = [
      {
        name: 'handleSubmitClaim',
        run: (res) =>
          parsePlaceClaimSubmitResponse(res, {
            signInRequired: MESSAGES.signInRequired,
            genericError: MESSAGES.genericError,
          }),
        expectedAuthMessage: MESSAGES.signInRequired,
      },
      {
        name: 'handleVerifyDnsTxt',
        run: (res) =>
          parsePlaceClaimVerifyDnsResponse(res, {
            authExpired: MESSAGES.authExpired,
            dnsNotVerified: MESSAGES.dnsNotVerified,
            genericError: MESSAGES.genericError,
          }),
        expectedAuthMessage: MESSAGES.authExpired,
      },
      {
        name: 'handleUploadSubmit',
        run: (res) =>
          parsePlacePhotoUploadResponse(res, {
            signInRequired: MESSAGES.signInRequired,
            genericError: MESSAGES.genericError,
          }),
        expectedAuthMessage: MESSAGES.signInRequired,
      },
      {
        name: 'handleSetPrimaryPhoto',
        run: (res) =>
          parsePlacePhotoSetPrimaryResponse(res, {
            signInRequired: MESSAGES.signInRequired,
            genericError: MESSAGES.genericError,
          }),
        expectedAuthMessage: MESSAGES.signInRequired,
      },
      {
        name: 'handleDeletePhoto',
        run: (res) =>
          parsePlacePhotoDeleteResponse(res, {
            signInRequired: MESSAGES.signInRequired,
            genericError: MESSAGES.genericError,
          }),
        expectedAuthMessage: MESSAGES.signInRequired,
      },
      {
        name: 'handleSubmitReport',
        run: (res) =>
          parsePlacePhotoReportResponse(res, {
            signInRequired: MESSAGES.signInRequired,
            alreadyReported: MESSAGES.alreadyReported,
            genericError: MESSAGES.genericError,
          }),
        expectedAuthMessage: MESSAGES.signInRequired,
      },
    ];

    for (const parser of mutationParsers) {
      // 401 -> auth, unread body cancelled
      const res401 = createTrackedMockResponse({
        status: 401,
        ok: false,
        contentType: 'application/json',
        jsonValue: { ok: false, error: 'Unauthorized' },
      });
      const out401 = await parser.run(res401.response);
      assert.deepEqual(
        out401,
        { kind: 'auth', message: parser.expectedAuthMessage },
        `${parser.name}: 401 should map to auth`
      );
      assert.equal(res401.getJsonCalls(), 0);
      assert.equal(res401.getCancelCalls(), 1);

      // 204 No Content -> error (never false success)
      const res204 = createTrackedMockResponse({
        status: 204,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true },
      });
      assert.deepEqual(
        await parser.run(res204.response),
        { kind: 'error', message: MESSAGES.genericError },
        `${parser.name}: 204 must be rejected`
      );
      assert.equal(res204.getJsonCalls(), 0);
      assert.equal(res204.getCancelCalls(), 1);

      // 200 text/html -> error
      const resHtml = createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'text/html; charset=utf-8',
        jsonValue: { ok: true },
      });
      assert.deepEqual(
        await parser.run(resHtml.response),
        { kind: 'error', message: MESSAGES.genericError },
        `${parser.name}: HTML 200 must be rejected`
      );
      assert.equal(resHtml.getJsonCalls(), 0);

      // 200 invalid JSON -> error
      const resBadJson = createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonError: new SyntaxError('Bad JSON'),
      });
      assert.deepEqual(
        await parser.run(resBadJson.response),
        { kind: 'error', message: MESSAGES.genericError },
        `${parser.name}: invalid JSON must be rejected`
      );

      // 200 non-record -> error
      for (const nonRecord of [null, 'ok', [], Object.create({ ok: true })]) {
        const resNonRecord = createTrackedMockResponse({
          status: 200,
          ok: true,
          contentType: 'application/json',
          jsonValue: nonRecord,
        });
        assert.deepEqual(
          await parser.run(resNonRecord.response),
          { kind: 'error', message: MESSAGES.genericError },
          `${parser.name}: non-record payload must be rejected`
        );
      }

      // 200 { ok: false } and 200 { ok: 'true' } -> error
      const resOkFalse = createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: false, error: 'Soft failure from upstream' },
      });
      assert.deepEqual(
        await parser.run(resOkFalse.response),
        { kind: 'error', message: 'Soft failure from upstream' },
        `${parser.name}: 200 ok:false must surface error instead of success`
      );

      const resOkString = createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: 'true' },
      });
      assert.deepEqual(
        await parser.run(resOkString.response),
        { kind: 'error', message: MESSAGES.genericError },
        `${parser.name}: 200 ok:'true' must be rejected`
      );

      // Non-2xx surfaces bounded server error (including delete and report)
      const longServerError = `Denied:\n\t${'x'.repeat(350)}`;
      const res403 = createTrackedMockResponse({
        status: 403,
        ok: false,
        contentType: 'application/json',
        jsonValue: { ok: false, error: longServerError },
      });
      const out403 = await parser.run(res403.response);
      assert.equal(out403.kind, 'error');
      assert.ok(out403.message?.startsWith('Denied: xxx'));
      assert.ok(
        (out403.message?.length ?? 0) <= MAX_PLACE_PHOTO_SERVER_ERROR_LENGTH,
        `${parser.name}: non-2xx server error must be bounded`
      );

      // 200 { ok: true } -> ok
      const res200Ok = createTrackedMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true, data: {} },
      });
      const out200 = await parser.run(res200Ok.response);
      assert.equal(out200.kind, 'ok', `${parser.name}: 200 ok:true succeeds`);
    }

    // Specialized behaviors:
    // 1. Submit claim returns sanitized dns_txt_record
    const claimWithDns = createTrackedMockResponse({
      status: 201,
      ok: true,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        data: {
          dns_txt_record: '  rate-site-verification=token-123  ',
        },
      },
    });
    assert.deepEqual(
      await parsePlaceClaimSubmitResponse(claimWithDns.response, {
        signInRequired: MESSAGES.signInRequired,
        genericError: MESSAGES.genericError,
      }),
      { kind: 'ok', dnsTxtRecord: 'rate-site-verification=token-123' }
    );

    // 2. Verify DNS TXT maps DNS_TXT_NOT_VERIFIED to localized copy
    const dnsNotFound = createTrackedMockResponse({
      status: 422,
      ok: false,
      contentType: 'application/json',
      jsonValue: {
        ok: false,
        code: 'DNS_TXT_NOT_VERIFIED',
        error: 'Raw English server message',
      },
    });
    assert.deepEqual(
      await parsePlaceClaimVerifyDnsResponse(dnsNotFound.response, {
        authExpired: MESSAGES.authExpired,
        dnsNotVerified: MESSAGES.dnsNotVerified,
        genericError: MESSAGES.genericError,
      }),
      { kind: 'error', message: MESSAGES.dnsNotVerified }
    );

    // 3. Report 409 maps to localized alreadyReported without parsing JSON
    const report409 = createTrackedMockResponse({
      status: 409,
      ok: false,
      contentType: 'application/json',
      jsonValue: { ok: false, error: 'Already reported' },
    });
    assert.deepEqual(
      await parsePlacePhotoReportResponse(report409.response, {
        signInRequired: MESSAGES.signInRequired,
        alreadyReported: MESSAGES.alreadyReported,
        genericError: MESSAGES.genericError,
      }),
      { kind: 'error', message: MESSAGES.alreadyReported }
    );
    assert.equal(report409.getJsonCalls(), 0);
    assert.equal(report409.getCancelCalls(), 1);
  });

  it('uses cache:no-store, AbortController, and monotonic sequence guards in executePlacePhotosRefresh and executePlaceClaimStatusRefresh', async () => {
    const photoFetchInits: RequestInit[] = [];
    let activePhotosSeq = 0;

    const firstPhotosDeferred = createDeferred<Response>();
    const secondPhotosDeferred = createDeferred<Response>();

    const firstPhotosController = new AbortController();
    const seq1 = ++activePhotosSeq;
    const p1 = executePlacePhotosRefresh({
      placeId: PLACE_ID,
      controller: firstPhotosController,
      isStale: () => seq1 !== activePhotosSeq,
      genericError: MESSAGES.genericError,
      fetchFn: (_url, init) => {
        photoFetchInits.push(init ?? {});
        return firstPhotosDeferred.promise;
      },
    });

    // Supersede first GET with newer post-mutation refresh
    firstPhotosController.abort();
    const secondPhotosController = new AbortController();
    const seq2 = ++activePhotosSeq;
    const p2 = executePlacePhotosRefresh({
      placeId: PLACE_ID,
      controller: secondPhotosController,
      isStale: () => seq2 !== activePhotosSeq,
      genericError: MESSAGES.genericError,
      fetchFn: (_url, init) => {
        photoFetchInits.push(init ?? {});
        return secondPhotosDeferred.promise;
      },
    });

    assert.equal(photoFetchInits.length, 2);
    for (const init of photoFetchInits) {
      assert.equal(init.cache, 'no-store');
      assert.equal(init.credentials, 'include');
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal instanceof AbortSignal);
    }

    const newerRes = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        data: { photos: [SAMPLE_PHOTO_A, SAMPLE_PHOTO_B], own_photo_count: 2 },
      },
    });
    secondPhotosDeferred.resolve(newerRes.response as unknown as Response);
    const out2 = await p2;
    assert.equal(out2.kind, 'ok');
    if (out2.kind === 'ok') {
      assert.equal(out2.photos.length, 2);
    }

    // Even if stale mount GET resolves after newer GET, it must be ignored and body cancelled
    const staleRes = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: {
        ok: true,
        data: { photos: [], own_photo_count: 0 },
      },
    });
    firstPhotosDeferred.resolve(staleRes.response as unknown as Response);
    const out1 = await p1;
    assert.deepEqual(out1, { kind: 'stale' });
    assert.equal(staleRes.getJsonCalls(), 0);
    assert.equal(staleRes.getCancelCalls(), 1);

    // Claim status race: stale 401 or stale 200 after unmount/placeId change must return stale
    const claimFetchInits: RequestInit[] = [];
    let activeClaimSeq = 0;
    const staleClaimJson = createDeferred<unknown>();
    const claimController = new AbortController();
    const claimSeq = ++activeClaimSeq;
    const claimRes = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonPromise: staleClaimJson.promise,
    });

    const claimPromise = executePlaceClaimStatusRefresh({
      placeId: PLACE_ID,
      controller: claimController,
      isStale: () => claimSeq !== activeClaimSeq,
      genericError: MESSAGES.genericError,
      fetchFn: (_url, init) => {
        claimFetchInits.push(init ?? {});
        return Promise.resolve(claimRes.response as unknown as Response);
      },
    });

    // Unmount or placeId change happens while res.json() is still pending
    activeClaimSeq += 1;
    claimController.abort();
    staleClaimJson.resolve({
      ok: true,
      data: {
        has_verified_owner: false,
        is_verified_owner: false,
        website_host: null,
        my_claim: null,
      },
    });

    const claimOut = await claimPromise;
    assert.deepEqual(claimOut, { kind: 'stale' });
    assert.equal(claimFetchInits.length, 1);
    assert.equal(claimFetchInits[0]?.cache, 'no-store');
    assert.equal(claimFetchInits[0]?.credentials, 'include');
    assert.equal(claimFetchInits[0]?.redirect, 'error');
    assert.equal(claimFetchInits[0]?.signal, claimController.signal);
  });

  it('signals refreshPhotos whenever uploadedCount > 0 in executePlacePhotoUploadBatch even if a later file fails', async () => {
    const file1 = new File([new Uint8Array([1, 2, 3])], 'a.png', {
      type: 'image/png',
    });
    const file2 = new File([new Uint8Array([4, 5, 6])], 'b.png', {
      type: 'image/png',
    });

    // Case 1: file 1 succeeds, file 2 returns 500 with server error
    const uploadInits: RequestInit[] = [];
    let callIdx = 0;
    const partialError = await executePlacePhotoUploadBatch({
      placeId: PLACE_ID,
      files: [file1, file2],
      source: 'review',
      messages: MESSAGES,
      fetchFn: (_url, init) => {
        uploadInits.push(init ?? {});
        callIdx += 1;
        if (callIdx === 1) {
          return Promise.resolve(
            createTrackedMockResponse({
              status: 201,
              ok: true,
              contentType: 'application/json',
              jsonValue: { ok: true, data: { photo: SAMPLE_PHOTO_A } },
            }).response as unknown as Response
          );
        }
        return Promise.resolve(
          createTrackedMockResponse({
            status: 500,
            ok: false,
            contentType: 'application/json',
            jsonValue: { ok: false, error: 'Storage quota exceeded' },
          }).response as unknown as Response
        );
      },
    });
    assert.equal(partialError.uploadedCount, 1);
    assert.equal(partialError.completedAll, false);
    assert.equal(partialError.shouldRefreshPhotos, true);
    assert.deepEqual(
      partialError.remainingFiles.map((f) => f.name),
      ['b.png']
    );
    assert.deepEqual(partialError.feedback, {
      kind: 'error',
      message: 'Storage quota exceeded',
    });
    assert.equal(uploadInits.length, 2);
    assert.equal(uploadInits[0]?.cache, 'no-store');
    assert.equal(uploadInits[1]?.cache, 'no-store');

    // Retrying with remainingFiles only uploads b.png (no duplicate a.png upload)
    const retriedFileNames: string[] = [];
    const retryResult = await executePlacePhotoUploadBatch({
      placeId: PLACE_ID,
      files: partialError.remainingFiles,
      source: 'review',
      messages: MESSAGES,
      fetchFn: (_url, init) => {
        const body = init?.body;
        if (body instanceof FormData) {
          const entry = body.get('file');
          if (entry instanceof File) {
            retriedFileNames.push(entry.name);
          }
        }
        return Promise.resolve(
          createTrackedMockResponse({
            status: 201,
            ok: true,
            contentType: 'application/json',
            jsonValue: { ok: true, data: { photo: SAMPLE_PHOTO_B } },
          }).response as unknown as Response
        );
      },
    });
    assert.deepEqual(retriedFileNames, ['b.png']);
    assert.equal(retryResult.completedAll, true);
    assert.deepEqual(retryResult.remainingFiles, []);

    // Case 2: file 1 succeeds, file 2 returns 204 (malformed 2xx)
    let callIdx204 = 0;
    const partial204 = await executePlacePhotoUploadBatch({
      placeId: PLACE_ID,
      files: [file1, file2],
      source: 'owner',
      messages: MESSAGES,
      fetchFn: () => {
        callIdx204 += 1;
        if (callIdx204 === 1) {
          return Promise.resolve(
            createTrackedMockResponse({
              status: 201,
              ok: true,
              contentType: 'application/json',
              jsonValue: { ok: true, data: { photo: SAMPLE_PHOTO_A } },
            }).response as unknown as Response
          );
        }
        return Promise.resolve(
          createTrackedMockResponse({
            status: 204,
            ok: true,
          }).response as unknown as Response
        );
      },
    });
    assert.equal(partial204.uploadedCount, 1);
    assert.equal(partial204.completedAll, false);
    assert.equal(partial204.shouldRefreshPhotos, true);
    assert.deepEqual(partial204.feedback, {
      kind: 'error',
      message: MESSAGES.genericError,
    });

    // Case 3: file 1 succeeds, file 2 returns 401
    let callIdx401 = 0;
    const partial401 = await executePlacePhotoUploadBatch({
      placeId: PLACE_ID,
      files: [file1, file2],
      source: 'review',
      messages: MESSAGES,
      fetchFn: () => {
        callIdx401 += 1;
        if (callIdx401 === 1) {
          return Promise.resolve(
            createTrackedMockResponse({
              status: 201,
              ok: true,
              contentType: 'application/json',
              jsonValue: { ok: true },
            }).response as unknown as Response
          );
        }
        return Promise.resolve(
          createTrackedMockResponse({
            status: 401,
            ok: false,
          }).response as unknown as Response
        );
      },
    });
    assert.equal(partial401.uploadedCount, 1);
    assert.equal(partial401.completedAll, false);
    assert.equal(partial401.shouldRefreshPhotos, true);
    assert.deepEqual(partial401.feedback, {
      kind: 'auth',
      message: MESSAGES.signInRequired,
    });

    // Case 4: file 1 succeeds, file 2 throws network error
    let callIdxThrow = 0;
    const partialThrow = await executePlacePhotoUploadBatch({
      placeId: PLACE_ID,
      files: [file1, file2],
      source: 'review',
      messages: MESSAGES,
      fetchFn: () => {
        callIdxThrow += 1;
        if (callIdxThrow === 1) {
          return Promise.resolve(
            createTrackedMockResponse({
              status: 201,
              ok: true,
              contentType: 'application/json',
              jsonValue: { ok: true },
            }).response as unknown as Response
          );
        }
        return Promise.reject(new TypeError('Failed to fetch'));
      },
    });
    assert.equal(partialThrow.uploadedCount, 1);
    assert.equal(partialThrow.completedAll, false);
    assert.equal(partialThrow.shouldRefreshPhotos, true);
    assert.deepEqual(partialThrow.feedback, {
      kind: 'error',
      message: MESSAGES.genericError,
    });

    // Case 5: first file fails -> shouldRefreshPhotos is false
    const firstFileFails = await executePlacePhotoUploadBatch({
      placeId: PLACE_ID,
      files: [file1, file2],
      source: 'review',
      messages: MESSAGES,
      fetchFn: () =>
        Promise.resolve(
          createTrackedMockResponse({
            status: 400,
            ok: false,
            contentType: 'application/json',
            jsonValue: { ok: false, error: 'Unsupported format' },
          }).response as unknown as Response
        ),
    });
    assert.equal(firstFileFails.uploadedCount, 0);
    assert.equal(firstFileFails.completedAll, false);
    assert.equal(firstFileFails.shouldRefreshPhotos, false);
    assert.deepEqual(firstFileFails.feedback, {
      kind: 'error',
      message: 'Unsupported format',
    });

    // Case 6: all files succeed
    const allSuccess = await executePlacePhotoUploadBatch({
      placeId: PLACE_ID,
      files: [file1, file2],
      source: 'owner',
      messages: MESSAGES,
      fetchFn: () =>
        Promise.resolve(
          createTrackedMockResponse({
            status: 201,
            ok: true,
            contentType: 'application/json',
            jsonValue: { ok: true },
          }).response as unknown as Response
        ),
    });
    assert.equal(allSuccess.uploadedCount, 2);
    assert.equal(allSuccess.completedAll, true);
    assert.equal(allSuccess.shouldRefreshPhotos, true);
    assert.deepEqual(allSuccess.feedback, {
      kind: 'success',
      message: 'Uploaded 2 owner photos.',
    });
  });

  it('wires abort cleanup, sequence refs, partial upload refresh, and zero Unicode dashes in PlacePhotoInteractivePanel.tsx', () => {
    const src = readFileSync(panelPath, 'utf8');

    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      'PlacePhotoInteractivePanel.tsx must not contain em/en-dashes'
    );
    assert.ok(src.includes('photosRequestSeqRef'));
    assert.ok(src.includes('photosAbortRef'));
    assert.ok(src.includes('claimRequestSeqRef'));
    assert.ok(src.includes('claimAbortRef'));
    assert.ok(src.includes('applyPlaceClaimStatusOutcome'));
    assert.ok(src.includes('if (uploadedCount > 0)'));
    assert.equal(
      src.includes('setClaimAuthExpired(false)'),
      false,
      'must not clear claimAuthExpired directly before parsing payload'
    );
  });
});
