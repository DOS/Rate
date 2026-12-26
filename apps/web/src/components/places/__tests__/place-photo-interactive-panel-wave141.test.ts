import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MAX_PLACE_PHOTOS,
  MAX_PLACE_PHOTO_JSON_BYTES,
  abortPlacePhotoMutationSlot,
  acquirePlacePhotoMutationSlot,
  createPlacePhotoMutationSlot,
  executePlaceClaimSubmit,
  executePlaceClaimVerifyDns,
  executePlacePhotoDelete,
  executePlacePhotoReport,
  executePlacePhotoSetPrimary,
  executePlacePhotoUploadBatch,
  parsePlaceClaimStatusResponse,
  parsePlaceClaimSubmitResponse,
  parsePlacePhotosListResponse,
  readPlacePhotoJsonRecord,
  validatePlacePhotoArray,
  type PlacePhotoFetchResponseLike,
} from '../PlacePhotoInteractivePanel';
import type { PlacePhotoItem } from '@/lib/place-photo-urls';

const here = dirname(fileURLToPath(import.meta.url));
const panelPath = join(here, '..', 'PlacePhotoInteractivePanel.tsx');

const PLACE_ID = '11111111-1111-4111-8111-111111115283';
const PHOTO_ID_A = '22222222-2222-4222-8222-222222225283';
const PHOTO_ID_B = '33333333-3333-4333-8333-333333335283';

const SAMPLE_PHOTO_A: PlacePhotoItem = {
  id: PHOTO_ID_A,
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
  created_at: '2026-12-26T00:00:00.000Z',
  is_own: true,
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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockResponse(options: {
  readonly status: number;
  readonly ok: boolean;
  readonly contentType?: string | null;
  readonly contentLength?: string | null;
  readonly throwHeaders?: boolean;
  readonly textValue?: string;
  readonly textError?: Error;
  readonly textPromise?: Promise<string>;
  readonly jsonValue?: unknown;
  readonly jsonError?: Error;
  readonly jsonPromise?: Promise<unknown>;
}) {
  let cancelCalls = 0;
  let textCalls = 0;
  let jsonCalls = 0;

  const hasText =
    options.textValue !== undefined ||
    options.textError !== undefined ||
    options.textPromise !== undefined;

  const response: PlacePhotoFetchResponseLike = {
    status: options.status,
    ok: options.ok,
    headers: {
      get(name: string) {
        if (options.throwHeaders) {
          throw new Error('Header access failed');
        }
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
    ...(hasText
      ? {
          async text() {
            textCalls += 1;
            if (options.textPromise) return options.textPromise;
            if (options.textError) throw options.textError;
            return options.textValue ?? '';
          },
        }
      : {}),
    async json() {
      jsonCalls += 1;
      if (options.jsonPromise) return options.jsonPromise;
      if (options.jsonError) throw options.jsonError;
      return options.jsonValue;
    },
  };

  return {
    response,
    getCancelCalls: () => cancelCalls,
    getTextCalls: () => textCalls,
    getJsonCalls: () => jsonCalls,
  };
}

describe('PlacePhotoInteractivePanel mutation guards, locks, aborts, and bounded parsing (DOS/Rate#5283)', () => {
  it('enforces Content-Length cap, bounded text() / stream reads, own __proto__ rejection, and body cancellation in readPlacePhotoJsonRecord', async () => {
    // 1. Oversized or malformed Content-Length cancels unread body without calling text() or json()
    for (const badLength of [
      String(MAX_PLACE_PHOTO_JSON_BYTES + 1),
      '99999999999999999',
      '-10',
      '128abc',
      `64, ${MAX_PLACE_PHOTO_JSON_BYTES + 1}`,
    ]) {
      const tracked = createMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        contentLength: badLength,
        textValue: '{"ok":true}',
        jsonValue: { ok: true },
      });
      const parsed = await readPlacePhotoJsonRecord(tracked.response);
      assert.equal(parsed, null, `must reject content-length: ${badLength}`);
      assert.equal(tracked.getTextCalls(), 0);
      assert.equal(tracked.getJsonCalls(), 0);
      assert.equal(tracked.getCancelCalls(), 1);
    }

    // 2. Throwing headers.get fails closed and cancels body
    const throwingHeaders = createMockResponse({
      status: 200,
      ok: true,
      throwHeaders: true,
      textValue: '{"ok":true}',
    });
    assert.equal(
      await readPlacePhotoJsonRecord(throwingHeaders.response),
      null
    );
    assert.equal(throwingHeaders.getTextCalls(), 0);
    assert.equal(throwingHeaders.getCancelCalls(), 1);

    // 3. Spoofed Content-Type values fail closed and cancel body
    for (const spoofedCt of [
      'text/html; param=application/json',
      'application/json, text/html',
      'application/json\r\nX-Injected: 1',
      `application/json; pad=${'a'.repeat(600)}`,
    ]) {
      const tracked = createMockResponse({
        status: 200,
        ok: true,
        contentType: spoofedCt,
        textValue: '{"ok":true}',
      });
      assert.equal(await readPlacePhotoJsonRecord(tracked.response), null);
      assert.equal(tracked.getTextCalls(), 0);
      assert.equal(tracked.getCancelCalls(), 1);
    }

    // 4. Oversized res.text() payload (ASCII > cap) is rejected and body cancelled
    const oversizedAscii = `{"ok":true,"pad":"${'a'.repeat(MAX_PLACE_PHOTO_JSON_BYTES)}"}`;
    const trackedOversizedAscii = createMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      textValue: oversizedAscii,
      jsonValue: { ok: true },
    });
    assert.equal(
      await readPlacePhotoJsonRecord(trackedOversizedAscii.response),
      null
    );
    assert.equal(trackedOversizedAscii.getTextCalls(), 1);
    assert.equal(trackedOversizedAscii.getJsonCalls(), 0);
    assert.equal(trackedOversizedAscii.getCancelCalls(), 1);

    // 5. Oversized multi-byte UTF-8 res.text() payload (code units <= cap, UTF-8 bytes > cap)
    const multiByteCharCount = Math.floor(MAX_PLACE_PHOTO_JSON_BYTES / 2);
    const oversizedUtf8 = `{"ok":true,"v":"${'\u1ec7'.repeat(multiByteCharCount)}"}`;
    assert.ok(oversizedUtf8.length <= MAX_PLACE_PHOTO_JSON_BYTES);
    const trackedOversizedUtf8 = createMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      textValue: oversizedUtf8,
    });
    assert.equal(
      await readPlacePhotoJsonRecord(trackedOversizedUtf8.response),
      null
    );
    assert.equal(trackedOversizedUtf8.getCancelCalls(), 1);

    // 6. Real ReadableStream Response exceeding cap cancels mid-stream without consuming later chunks
    let streamPulls = 0;
    let streamCancelled = false;
    const chunkBytes = new Uint8Array(
      Math.ceil(MAX_PLACE_PHOTO_JSON_BYTES / 2) + 64
    );
    chunkBytes.fill(0x61);
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        streamPulls += 1;
        if (streamPulls <= 5) {
          controller.enqueue(chunkBytes);
        } else {
          controller.close();
        }
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const streamRes = new Response(hugeStream, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(await readPlacePhotoJsonRecord(streamRes), null);
    assert.equal(streamCancelled, true);
    assert.ok(
      streamPulls <= 3,
      `expected early stream stop, got ${streamPulls} pulls`
    );

    // 7. Rejects own __proto__ via res.text(), streaming Response, and res.json() fallback
    const protoText = createMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      textValue: '{"__proto__":{"polluted":true},"ok":true}',
    });
    assert.equal(await readPlacePhotoJsonRecord(protoText.response), null);
    assert.equal(protoText.getCancelCalls(), 1);

    const protoStreamRes = new Response(
      '{"__proto__":{"polluted":true},"ok":true}',
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
    assert.equal(await readPlacePhotoJsonRecord(protoStreamRes), null);

    const protoJsonObj = JSON.parse(
      '{"__proto__":{"polluted":true},"ok":true}'
    );
    const protoJsonMock = createMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: protoJsonObj,
    });
    assert.equal(await readPlacePhotoJsonRecord(protoJsonMock.response), null);
    assert.equal(protoJsonMock.getCancelCalls(), 1);

    // 8. Cancels unread response bodies on non-plain payloads
    for (const nonPlain of [
      null,
      'text',
      123,
      [],
      Object.create({ ok: true }),
    ]) {
      const tracked = createMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        jsonValue: nonPlain,
      });
      assert.equal(await readPlacePhotoJsonRecord(tracked.response), null);
      assert.equal(tracked.getCancelCalls(), 1);
    }

    // 9. Valid bounded payloads succeed across text(), streaming Response, and json() fallback
    const validText = createMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json; charset=utf-8',
      contentLength: '11',
      textValue: '{"ok":true}',
    });
    assert.deepEqual(await readPlacePhotoJsonRecord(validText.response), {
      ok: true,
    });
    assert.equal(validText.getTextCalls(), 1);
    assert.equal(validText.getJsonCalls(), 0);

    const validStreamRes = new Response('{"ok":true,"n":1}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    assert.deepEqual(await readPlacePhotoJsonRecord(validStreamRes), {
      ok: true,
      n: 1,
    });

    // 10. Abort signal short-circuits pending text() and json() reads and cancels body
    const textDeferred = createDeferred<string>();
    const abortCtrl = new AbortController();
    const pendingText = createMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      textPromise: textDeferred.promise,
    });
    const readPromise = readPlacePhotoJsonRecord(
      pendingText.response,
      abortCtrl.signal
    );
    abortCtrl.abort();
    assert.equal(await readPromise, null);
    assert.equal(pendingText.getCancelCalls(), 1);
    textDeferred.reject(new Error('late rejection after abort'));
  });

  it('hardens validatePlacePhotoArray against non-Array.prototype, own __proto__, sparse arrays, and MAX_PLACE_PHOTOS cap', async () => {
    // Valid array up to MAX_PLACE_PHOTOS
    const atLimit = Array.from({ length: MAX_PLACE_PHOTOS }, (_, idx) => ({
      ...SAMPLE_PHOTO_A,
      id: `photo-${idx}`,
    }));
    const validResult = validatePlacePhotoArray(atLimit);
    assert.ok(validResult !== null);
    assert.equal(validResult.length, MAX_PLACE_PHOTOS);

    // Over MAX_PLACE_PHOTOS rejected
    const overLimit = [...atLimit, { ...SAMPLE_PHOTO_A, id: 'photo-overflow' }];
    assert.equal(validatePlacePhotoArray(overLimit), null);

    // Subclassed array (prototype !== Array.prototype) rejected
    class SubPhotoArray extends Array<PlacePhotoItem> {}
    const subArr = new SubPhotoArray();
    subArr.push(SAMPLE_PHOTO_A);
    assert.equal(validatePlacePhotoArray(subArr), null);

    // Mutated prototype array rejected
    const customProtoArr = [SAMPLE_PHOTO_A];
    Object.setPrototypeOf(customProtoArr, Object.create(Array.prototype));
    assert.equal(validatePlacePhotoArray(customProtoArr), null);

    // Array with own __proto__ property rejected
    const protoArray = [SAMPLE_PHOTO_A];
    Object.defineProperty(protoArray, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    assert.equal(validatePlacePhotoArray(protoArray), null);

    // Sparse array rejected
    const sparse = new Array<PlacePhotoItem>(2);
    sparse[1] = SAMPLE_PHOTO_A;
    assert.equal(validatePlacePhotoArray(sparse), null);

    // Photo entry with own __proto__ rejected
    const poisonedPhoto = JSON.parse(
      JSON.stringify(SAMPLE_PHOTO_A).replace(
        '{',
        '{"__proto__":{"polluted":true},'
      )
    );
    assert.equal(validatePlacePhotoArray([poisonedPhoto]), null);

    // Nested data object with own __proto__ rejected in list/claim parsers
    const poisonedDataRes = createMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      textValue: '{"ok":true,"data":{"__proto__":{"x":1},"photos":[]}}',
    });
    const listOutcome = await parsePlacePhotosListResponse(
      poisonedDataRes.response,
      MESSAGES.genericError
    );
    assert.equal(listOutcome.kind, 'error');

    const poisonedClaimRes = createMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      textValue:
        '{"ok":true,"data":{"has_verified_owner":false,"is_verified_owner":false,"my_claim":{"__proto__":{"x":1},"id":"c1","verification_method":"dns_txt","status":"pending","created_at":"2026-12-26T00:00:00Z"}}}',
    });
    const claimOutcome = await parsePlaceClaimStatusResponse(
      poisonedClaimRes.response,
      MESSAGES.genericError
    );
    assert.equal(claimOutcome.kind, 'error');

    const poisonedSubmitRes = createMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      textValue:
        '{"ok":true,"data":{"__proto__":{"x":1},"dns_txt_record":"rate-verify=abc"}}',
    });
    const submitOutcome = await parsePlaceClaimSubmitResponse(
      poisonedSubmitRes.response,
      {
        signInRequired: MESSAGES.signInRequired,
        genericError: MESSAGES.genericError,
      }
    );
    assert.deepEqual(submitOutcome, { kind: 'ok', dnsTxtRecord: null });
  });

  it('enforces synchronous double-submit locks and safe release/abort isolation in PlacePhotoMutationSlot', () => {
    const slot = createPlacePhotoMutationSlot();

    // Context already stale refuses acquisition without locking
    assert.equal(
      acquirePlacePhotoMutationSlot(slot, () => true),
      null
    );
    assert.equal(slot.inFlight, false);

    // First click acquires synchronously; rapid second click before React re-render is rejected
    const attempt1 = acquirePlacePhotoMutationSlot(slot);
    assert.ok(attempt1 !== null);
    assert.equal(slot.inFlight, true);
    assert.equal(attempt1.isStale(), false);
    assert.equal(acquirePlacePhotoMutationSlot(slot), null);

    // Releasing attempt1 unlocks for a subsequent call
    attempt1.release();
    assert.equal(slot.inFlight, false);
    assert.equal(slot.controller, null);

    // Abort (unmount / placeId switch / report switch) aborts controller, marks attempt2 stale,
    // unlocks for attempt3, and prevents late attempt2.release() from unlocking attempt3
    const attempt2 = acquirePlacePhotoMutationSlot(slot);
    assert.ok(attempt2 !== null);
    abortPlacePhotoMutationSlot(slot);
    assert.equal(attempt2.controller.signal.aborted, true);
    assert.equal(attempt2.isStale(), true);
    assert.equal(slot.inFlight, false);

    const attempt3 = acquirePlacePhotoMutationSlot(slot);
    assert.ok(attempt3 !== null);
    assert.equal(slot.inFlight, true);
    assert.equal(attempt3.isStale(), false);

    // Late finally release from aborted attempt2 must NOT unlock or clear attempt3
    attempt2.release();
    assert.equal(slot.inFlight, true);
    assert.equal(slot.controller, attempt3.controller);
    assert.equal(acquirePlacePhotoMutationSlot(slot), null);

    attempt3.release();
    assert.equal(slot.inFlight, false);
    assert.equal(slot.controller, null);
  });

  it('guards all 5 single-request mutation runners against aborts, unmount/placeId staleness, and unread body leaks', async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly expectedMethod: string;
      readonly expectedUrlFragment: string;
      readonly run: (args: {
        readonly controller: AbortController;
        readonly isStale: () => boolean;
        readonly fetchFn: typeof fetch;
      }) => Promise<{ readonly kind: string; readonly message?: string }>;
    }> = [
      {
        name: 'executePlaceClaimSubmit',
        expectedMethod: 'POST',
        expectedUrlFragment: `/api/v1/rate/places/${PLACE_ID}/claim`,
        run: ({ controller, isStale, fetchFn }) =>
          executePlaceClaimSubmit({
            placeId: PLACE_ID,
            verificationMethod: 'dns_txt',
            businessEmail: ' owner@example.vn ',
            evidenceNote: '  Founder  ',
            controller,
            isStale,
            messages: {
              signInRequired: MESSAGES.signInRequired,
              genericError: MESSAGES.genericError,
            },
            fetchFn,
          }),
      },
      {
        name: 'executePlaceClaimVerifyDns',
        expectedMethod: 'PATCH',
        expectedUrlFragment: `/api/v1/rate/places/${PLACE_ID}/claim`,
        run: ({ controller, isStale, fetchFn }) =>
          executePlaceClaimVerifyDns({
            placeId: PLACE_ID,
            controller,
            isStale,
            messages: {
              authExpired: MESSAGES.authExpired,
              dnsNotVerified: MESSAGES.dnsNotVerified,
              genericError: MESSAGES.genericError,
            },
            fetchFn,
          }),
      },
      {
        name: 'executePlacePhotoSetPrimary',
        expectedMethod: 'PATCH',
        expectedUrlFragment: `/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID_A}`,
        run: ({ controller, isStale, fetchFn }) =>
          executePlacePhotoSetPrimary({
            placeId: PLACE_ID,
            photoId: PHOTO_ID_A,
            controller,
            isStale,
            messages: {
              signInRequired: MESSAGES.signInRequired,
              genericError: MESSAGES.genericError,
            },
            fetchFn,
          }),
      },
      {
        name: 'executePlacePhotoDelete',
        expectedMethod: 'DELETE',
        expectedUrlFragment: `/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID_A}`,
        run: ({ controller, isStale, fetchFn }) =>
          executePlacePhotoDelete({
            placeId: PLACE_ID,
            photoId: PHOTO_ID_A,
            controller,
            isStale,
            messages: {
              signInRequired: MESSAGES.signInRequired,
              genericError: MESSAGES.genericError,
            },
            fetchFn,
          }),
      },
      {
        name: 'executePlacePhotoReport',
        expectedMethod: 'POST',
        expectedUrlFragment: `/api/v1/rate/places/${PLACE_ID}/photos/${PHOTO_ID_A}/report`,
        run: ({ controller, isStale, fetchFn }) =>
          executePlacePhotoReport({
            placeId: PLACE_ID,
            photoId: PHOTO_ID_A,
            reason: 'wrong_place',
            note: '  Different cafe  ',
            controller,
            isStale,
            messages: {
              signInRequired: MESSAGES.signInRequired,
              alreadyReported: MESSAGES.alreadyReported,
              genericError: MESSAGES.genericError,
            },
            fetchFn,
          }),
      },
    ];

    for (const c of cases) {
      // A. Pre-aborted / stale short-circuits with zero fetch calls
      let preFetchCalls = 0;
      const preCtrl = new AbortController();
      preCtrl.abort();
      const preOutcome = await c.run({
        controller: preCtrl,
        isStale: () => false,
        fetchFn: () => {
          preFetchCalls += 1;
          return Promise.reject(new Error('should not be called'));
        },
      });
      assert.deepEqual(preOutcome, { kind: 'stale' }, `${c.name}: pre-aborted`);
      assert.equal(preFetchCalls, 0);

      // B. Valid request passes signal, cache: no-store, credentials: include, redirect: error
      let seenUrl = '';
      let seenInit: RequestInit | undefined;
      const okCtrl = new AbortController();
      const okOutcome = await c.run({
        controller: okCtrl,
        isStale: () => false,
        fetchFn: (url, init) => {
          seenUrl = String(url);
          seenInit = init;
          return Promise.resolve(
            createMockResponse({
              status: 200,
              ok: true,
              contentType: 'application/json',
              textValue:
                '{"ok":true,"data":{"dns_txt_record":"rate-verify=1"}}',
            }).response as unknown as Response
          );
        },
      });
      assert.equal(okOutcome.kind, 'ok', `${c.name}: ok outcome`);
      assert.equal(seenUrl, c.expectedUrlFragment);
      assert.equal(seenInit?.method, c.expectedMethod);
      assert.equal(seenInit?.cache, 'no-store');
      assert.equal(seenInit?.credentials, 'include');
      assert.equal(seenInit?.redirect, 'error');
      assert.equal(seenInit?.signal, okCtrl.signal);

      // C. Mid-flight unmount / placeId change cancels unread response body and returns stale
      const fetchDeferred = createDeferred<Response>();
      const midCtrl = new AbortController();
      let stale = false;
      const midPromise = c.run({
        controller: midCtrl,
        isStale: () => stale,
        fetchFn: () => fetchDeferred.promise,
      });
      stale = true;
      midCtrl.abort();
      const lateRes = createMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        textValue: '{"ok":true}',
      });
      fetchDeferred.resolve(lateRes.response as unknown as Response);
      assert.deepEqual(
        await midPromise,
        { kind: 'stale' },
        `${c.name}: late response stale`
      );
      assert.equal(lateRes.getTextCalls(), 0);
      assert.equal(lateRes.getJsonCalls(), 0);
      assert.equal(lateRes.getCancelCalls(), 1);

      // D. Mid-flight abort while body read is pending resolves stale immediately and cancels body
      const bodyDeferred = createDeferred<string>();
      const bodyCtrl = new AbortController();
      const pendingBodyRes = createMockResponse({
        status: 200,
        ok: true,
        contentType: 'application/json',
        textPromise: bodyDeferred.promise,
      });
      const bodyPromise = c.run({
        controller: bodyCtrl,
        isStale: () => bodyCtrl.signal.aborted,
        fetchFn: () =>
          Promise.resolve(pendingBodyRes.response as unknown as Response),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(
        pendingBodyRes.getTextCalls(),
        1,
        `${c.name}: text() started`
      );
      bodyCtrl.abort();
      assert.deepEqual(
        await bodyPromise,
        { kind: 'stale' },
        `${c.name}: abort during body read`
      );
      assert.equal(pendingBodyRes.getCancelCalls(), 1);
      bodyDeferred.reject(new Error('late body error'));
      await new Promise((resolve) => setTimeout(resolve, 0));

      // E. Fetch rejection when aborted returns stale, not generic error
      const rejCtrl = new AbortController();
      rejCtrl.abort();
      const rejNonAbortedCtrl = new AbortController();
      const rejDeferred = createDeferred<Response>();
      const rejPromise = c.run({
        controller: rejNonAbortedCtrl,
        isStale: () => rejNonAbortedCtrl.signal.aborted,
        fetchFn: () => rejDeferred.promise,
      });
      rejNonAbortedCtrl.abort();
      rejDeferred.reject(new DOMException('Aborted', 'AbortError'));
      assert.deepEqual(
        await rejPromise,
        { kind: 'stale' },
        `${c.name}: aborted reject -> stale`
      );

      // F. Unaborted network failure still returns generic error
      const errCtrl = new AbortController();
      const errOutcome = await c.run({
        controller: errCtrl,
        isStale: () => false,
        fetchFn: () => Promise.reject(new TypeError('Network failure')),
      });
      assert.deepEqual(
        errOutcome,
        { kind: 'error', message: MESSAGES.genericError },
        `${c.name}: network error`
      );
    }
  });

  it('aborts and ignores stale report responses when closing or switching report-modal photo', async () => {
    const reportSlot = createPlacePhotoMutationSlot();
    let activeReportPhotoId: string | null = PHOTO_ID_A;

    const attemptA = acquirePlacePhotoMutationSlot(
      reportSlot,
      () => activeReportPhotoId !== PHOTO_ID_A
    );
    assert.ok(attemptA !== null);

    const photoADeferred = createDeferred<Response>();
    const reportAPromise = executePlacePhotoReport({
      placeId: PLACE_ID,
      photoId: PHOTO_ID_A,
      reason: 'spam',
      controller: attemptA.controller,
      isStale: attemptA.isStale,
      messages: {
        signInRequired: MESSAGES.signInRequired,
        alreadyReported: MESSAGES.alreadyReported,
        genericError: MESSAGES.genericError,
      },
      fetchFn: () => photoADeferred.promise,
    });

    // User switches report modal from photo A to photo B before photo A finishes
    abortPlacePhotoMutationSlot(reportSlot);
    activeReportPhotoId = PHOTO_ID_B;
    assert.equal(attemptA.controller.signal.aborted, true);
    assert.equal(attemptA.isStale(), true);

    const attemptB = acquirePlacePhotoMutationSlot(
      reportSlot,
      () => activeReportPhotoId !== PHOTO_ID_B
    );
    assert.ok(attemptB !== null);
    const reportBOutcome = await executePlacePhotoReport({
      placeId: PLACE_ID,
      photoId: PHOTO_ID_B,
      reason: 'copyright',
      controller: attemptB.controller,
      isStale: attemptB.isStale,
      messages: {
        signInRequired: MESSAGES.signInRequired,
        alreadyReported: MESSAGES.alreadyReported,
        genericError: MESSAGES.genericError,
      },
      fetchFn: () =>
        Promise.resolve(
          createMockResponse({
            status: 200,
            ok: true,
            contentType: 'application/json',
            textValue: '{"ok":true}',
          }).response as unknown as Response
        ),
    });
    attemptB.release();
    assert.deepEqual(reportBOutcome, { kind: 'ok' });

    // Photo A's late 409/200 response settles after photo B completed: must be ignored and body cancelled
    const latePhotoARes = createMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      textValue: '{"ok":true}',
    });
    photoADeferred.resolve(latePhotoARes.response as unknown as Response);
    const reportAOutcome = await reportAPromise;
    attemptA.release();

    assert.deepEqual(reportAOutcome, { kind: 'stale' });
    assert.equal(latePhotoARes.getTextCalls(), 0);
    assert.equal(latePhotoARes.getCancelCalls(), 1);
    assert.equal(reportSlot.inFlight, false);
  });

  it('stops remaining uploads, cancels unread response bodies, and skips stale refreshPhotos on mid-batch abort in executePlacePhotoUploadBatch', async () => {
    const file1 = new File([new Uint8Array([1, 2])], 'one.png', {
      type: 'image/png',
    });
    const file2 = new File([new Uint8Array([3, 4])], 'two.png', {
      type: 'image/png',
    });
    const file3 = new File([new Uint8Array([5, 6])], 'three.png', {
      type: 'image/png',
    });

    // 1. Pre-aborted signal makes zero fetch calls
    const preCtrl = new AbortController();
    preCtrl.abort();
    let preCalls = 0;
    const preResult = await executePlacePhotoUploadBatch({
      placeId: PLACE_ID,
      files: [file1, file2],
      source: 'review',
      messages: MESSAGES,
      signal: preCtrl.signal,
      fetchFn: () => {
        preCalls += 1;
        return Promise.reject(new Error('should not be called'));
      },
    });
    assert.equal(preCalls, 0);
    assert.equal(preResult.stale, true);
    assert.equal(preResult.shouldRefreshPhotos, false);
    assert.equal(preResult.uploadedCount, 0);
    assert.equal(preResult.completedAll, false);

    // 2. Abort after file 1 succeeds while file 2's fetch is in flight -> cancels file 2 body, never uploads file 3, shouldRefreshPhotos is false
    const midCtrl = new AbortController();
    let staleFlag = false;
    const file2Deferred = createDeferred<Response>();
    const uploadedNames: string[] = [];
    const seenSignals: Array<AbortSignal | null | undefined> = [];

    const batchPromise = executePlacePhotoUploadBatch({
      placeId: PLACE_ID,
      files: [file1, file2, file3],
      source: 'owner',
      messages: MESSAGES,
      signal: midCtrl.signal,
      isStale: () => staleFlag,
      fetchFn: (_url, init) => {
        seenSignals.push(init?.signal);
        const body = init?.body;
        if (body instanceof FormData) {
          const f = body.get('file');
          if (f instanceof File) uploadedNames.push(f.name);
        }
        if (uploadedNames.length === 1) {
          return Promise.resolve(
            createMockResponse({
              status: 201,
              ok: true,
              contentType: 'application/json',
              textValue: '{"ok":true}',
            }).response as unknown as Response
          );
        }
        return file2Deferred.promise;
      },
    });

    // Wait for file 1 to finish and file 2 fetch to start
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(uploadedNames, ['one.png', 'two.png']);

    // Simulate unmount / placeId switch mid-batch
    staleFlag = true;
    midCtrl.abort();

    const lateFile2Res = createMockResponse({
      status: 201,
      ok: true,
      contentType: 'application/json',
      textValue: '{"ok":true}',
    });
    file2Deferred.resolve(lateFile2Res.response as unknown as Response);

    const midResult = await batchPromise;
    assert.equal(midResult.stale, true);
    assert.equal(midResult.shouldRefreshPhotos, false);
    assert.equal(midResult.completedAll, false);
    assert.equal(midResult.uploadedCount, 1);
    assert.deepEqual(
      midResult.remainingFiles.map((f) => f.name),
      ['two.png', 'three.png']
    );
    assert.deepEqual(uploadedNames, ['one.png', 'two.png']);
    assert.equal(lateFile2Res.getTextCalls(), 0);
    assert.equal(lateFile2Res.getCancelCalls(), 1);
    assert.equal(seenSignals[0], midCtrl.signal);
    assert.equal(seenSignals[1], midCtrl.signal);

    // 3. Abort triggering fetch rejection mid-batch returns stale with shouldRefreshPhotos: false
    const rejCtrl = new AbortController();
    let rejCalls = 0;
    const rejResult = await executePlacePhotoUploadBatch({
      placeId: PLACE_ID,
      files: [file1, file2],
      source: 'review',
      messages: MESSAGES,
      signal: rejCtrl.signal,
      fetchFn: () => {
        rejCalls += 1;
        if (rejCalls === 1) {
          return Promise.resolve(
            createMockResponse({
              status: 201,
              ok: true,
              contentType: 'application/json',
              textValue: '{"ok":true}',
            }).response as unknown as Response
          );
        }
        rejCtrl.abort();
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      },
    });
    assert.equal(rejResult.stale, true);
    assert.equal(rejResult.shouldRefreshPhotos, false);
    assert.equal(rejResult.uploadedCount, 1);
  });

  it('wires all 6 mutation slots, shared cleanup effect, report modal abort, and preserves Wave 128 invariants in PlacePhotoInteractivePanel.tsx', () => {
    const src = readFileSync(panelPath, 'utf8');

    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      'PlacePhotoInteractivePanel.tsx must contain zero em/en-dashes'
    );
    assert.equal(
      src.includes('setClaimAuthExpired(false)'),
      false,
      'must never clear claimAuthExpired directly'
    );

    const requiredSymbols = [
      'claimSubmitSlotRef',
      'dnsVerifySlotRef',
      'uploadSlotRef',
      'setPrimarySlotRef',
      'deleteSlotRef',
      'reportSlotRef',
      'abortAllMutations',
      'placeEpochRef',
      'mountedRef',
      'reportingPhotoIdRef',
      'handleCloseReport',
      'executePlaceClaimSubmit',
      'executePlaceClaimVerifyDns',
      'executePlacePhotoUploadBatch',
      'executePlacePhotoSetPrimary',
      'executePlacePhotoDelete',
      'executePlacePhotoReport',
      'MAX_PLACE_PHOTO_JSON_BYTES',
      'MAX_PLACE_PHOTOS',
      'photosRequestSeqRef',
      'photosAbortRef',
      'claimRequestSeqRef',
      'claimAbortRef',
      'applyPlaceClaimStatusOutcome',
      'if (uploadedCount > 0)',
    ];
    for (const sym of requiredSymbols) {
      assert.ok(
        src.includes(sym),
        `PlacePhotoInteractivePanel.tsx must include ${sym}`
      );
    }

    const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(selfSrc),
      false,
      'wave141 test file must contain zero em/en-dashes'
    );
  });
});
