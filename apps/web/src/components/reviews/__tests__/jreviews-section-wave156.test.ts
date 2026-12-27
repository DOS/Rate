import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import type { ReviewItem } from '../../../lib/review-scoring';
import {
  MY_REVIEW_IDS_MAX_IDS,
  MY_REVIEW_VALUES_MAX_IDS,
} from '../../../lib/review-value-display';
import {
  isJsonResponseContentType,
  isValidReviewVoteSuccessPayload,
  JREVIEWS_FETCH_TIMEOUT_MS,
  loadMyReviewHints,
  MAX_JREVIEWS_RESPONSE_BYTES,
  parseReviewListFetchResponse,
  parseReviewMutationFetchResponse,
  parseReviewVoteFetchResponse,
  readJsonOrCancelBody,
  settleReviewMutationResponse,
  settleReviewVoteResponse,
  type ReviewFetchResponseLike,
} from '../JReviewsSection';

const jreviewsSrc = readFileSync(
  new URL('../JReviewsSection.tsx', import.meta.url),
  'utf8'
);

const VALID_REVIEW: ReviewItem = {
  id: '11111111-1111-4111-8111-111111111111',
  author_name: 'Verified Buyer',
  rating_star: 5,
  comment: 'Bright OLED screen and steady battery life all week.',
  variation: '256GB',
  created_at: '2026-12-20T10:00:00Z',
  reviewer_type: 'user',
  origin: 'community',
  upvotes: 3,
  downvotes: 0,
  report_count: 0,
  helpfulness_weight: 1.15,
  criteria_ratings: { display: 5, battery: 5 },
  verdict: 'authentic',
  fake_probability: 0.04,
  flag_category: 'authentic',
  reason: null,
  signals: null,
  include_in_rating: true,
};

const VALID_VOTE_PAYLOAD = {
  ok: true,
  upvotes: 4,
  downvotes: 1,
  reports: 0,
  helpfulnessWeight: 1.25,
};

function makeStreamResponse(
  rawText: string,
  options?: {
    readonly status?: number;
    readonly contentType?: string | null;
    readonly contentLength?: string | null;
    readonly chunkSize?: number;
  }
): {
  readonly response: ReviewFetchResponseLike;
  readonly getCancelCalls: () => number;
} {
  const status = options?.status ?? 200;
  const bytes = new TextEncoder().encode(rawText);
  const chunkSize = options?.chunkSize ?? Math.max(1, bytes.byteLength);
  let cancelCalls = 0;
  let offset = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const next = bytes.subarray(offset, offset + chunkSize);
      offset += next.byteLength;
      controller.enqueue(next);
    },
    cancel() {
      cancelCalls += 1;
    },
  });

  const headers = new Headers();
  if (options?.contentType !== null) {
    headers.set('content-type', options?.contentType ?? 'application/json');
  }
  if (options?.contentLength !== undefined && options.contentLength !== null) {
    headers.set('content-length', options.contentLength);
  }

  const res = new Response(stream, { status, headers });
  return {
    response: res as unknown as ReviewFetchResponseLike,
    getCancelCalls: () => cancelCalls,
  };
}

function makeSyntheticResponse(options: {
  readonly ok?: unknown;
  readonly status?: unknown;
  readonly type?: unknown;
  readonly bodyUsed?: boolean;
  readonly contentType?: unknown;
  readonly contentLength?: unknown;
  readonly headersThrow?: boolean;
  readonly lockedStream?: boolean;
  readonly jsonValue?: unknown;
  readonly jsonThrows?: unknown;
  readonly onJson?: () => Promise<unknown>;
  readonly textValue?: unknown;
  readonly onText?: () => Promise<unknown>;
}): {
  readonly response: ReviewFetchResponseLike;
  readonly getJsonCalls: () => number;
  readonly getTextCalls: () => number;
  readonly getCancelCalls: () => number;
  readonly getReaderCalls: () => number;
} {
  let jsonCalls = 0;
  let textCalls = 0;
  let cancelCalls = 0;
  let readerCalls = 0;

  const headers = options.headersThrow
    ? {
        get: () => {
          throw new Error('headers read failure');
        },
      }
    : {
        get: (name: string) => {
          const lower = name.toLowerCase();
          if (lower === 'content-type') {
            return (options.contentType ?? 'application/json') as string | null;
          }
          if (lower === 'content-length') {
            return (options.contentLength ?? null) as string | null;
          }
          return null;
        },
      };

  const body = options.lockedStream
    ? {
        locked: true,
        getReader: () => {
          readerCalls += 1;
          throw new TypeError('ReadableStream is locked');
        },
        cancel: () => {
          cancelCalls += 1;
          return Promise.resolve();
        },
      }
    : {
        cancel: () => {
          cancelCalls += 1;
          return Promise.resolve();
        },
      };

  const response: Record<string, unknown> = {
    ok: options.ok !== undefined ? options.ok : true,
    status: options.status !== undefined ? options.status : 200,
    ...(options.type !== undefined ? { type: options.type } : {}),
    ...(options.bodyUsed !== undefined ? { bodyUsed: options.bodyUsed } : {}),
    headers,
    body,
  };

  if (options.onText || options.textValue !== undefined) {
    response.text = async () => {
      textCalls += 1;
      if (options.onText) return options.onText();
      return options.textValue;
    };
  } else {
    response.json = async () => {
      jsonCalls += 1;
      if (options.onJson) return options.onJson();
      if (options.jsonThrows !== undefined) {
        throw options.jsonThrows;
      }
      return options.jsonValue;
    };
  }

  return {
    response: response as unknown as ReviewFetchResponseLike,
    getJsonCalls: () => jsonCalls,
    getTextCalls: () => textCalls,
    getCancelCalls: () => cancelCalls,
    getReaderCalls: () => readerCalls,
  };
}

function extractFunctionBlock(source: string, signature: string): string {
  const start = source.indexOf(signature);
  assert.notEqual(
    start,
    -1,
    `Expected to find ${signature} in JReviewsSection.tsx`
  );
  const openParen = source.indexOf('(', start);
  assert.notEqual(openParen, -1, `Expected parameter list for ${signature}`);
  let parenDepth = 0;
  let afterParams = -1;
  for (let i = openParen; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    else if (source[i] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        afterParams = i + 1;
        break;
      }
    }
  }
  assert.notEqual(afterParams, -1, `Unclosed parameter list for ${signature}`);
  const braceStart = source.indexOf('{', afterParams);
  assert.notEqual(braceStart, -1, `Expected opening brace for ${signature}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && (inSingle || inDouble || inTemplate)) {
      escaped = true;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTemplate && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === '`') {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) {
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  assert.fail(`Unclosed function block for ${signature}`);
}

class CustomReviewArray<T> extends Array<T> {}

describe('Wave 156 exports & hardened isJsonResponseContentType (DOS/Rate#5482)', () => {
  it('exports MAX_JREVIEWS_RESPONSE_BYTES (256 KiB) and JREVIEWS_FETCH_TIMEOUT_MS (10s)', () => {
    assert.equal(MAX_JREVIEWS_RESPONSE_BYTES, 256 * 1024);
    assert.equal(JREVIEWS_FETCH_TIMEOUT_MS, 10_000);
  });

  it('rejects comma-joined, control-char, lone-surrogate, non-string, and null/primitive res in isJsonResponseContentType', () => {
    const badHeaders: unknown[] = [
      'application/json, text/html',
      'application/json, application/json',
      'application/json\r\nX-Evil: 1',
      'application/json\n',
      'application/json\u0000',
      'application/json; charset=\uD800',
      'application/json; charset=\uDFFF',
      '',
      123,
      `application/json; ${'a'.repeat(520)}`,
    ];

    for (const ct of badHeaders) {
      const mock = makeSyntheticResponse({ contentType: ct });
      assert.equal(
        isJsonResponseContentType(mock.response),
        false,
        `expected content-type to fail closed: ${String(ct)}`
      );
    }

    assert.equal(isJsonResponseContentType(null), false);
    assert.equal(isJsonResponseContentType(undefined), false);
    assert.equal(
      isJsonResponseContentType('bad' as unknown as ReviewFetchResponseLike),
      false
    );
    assert.equal(
      isJsonResponseContentType(
        makeSyntheticResponse({ headersThrow: true }).response
      ),
      false
    );
  });
});

describe('Wave 156 strict Response, ok, and HTTP status guards (DOS/Rate#5482)', () => {
  it('fails closed on null/throwing res, opaque type, 1xx/3xx, non-integer status, and contradictory ok+status across all 4 parsers', async () => {
    const throwingStatusRes = {
      get ok() {
        return true;
      },
      get status() {
        throw new Error('status getter boom');
      },
      headers: { get: () => 'application/json' },
      body: { cancel: () => Promise.resolve() },
      json: async () => ({ ok: true, data: [] }),
    } as unknown as ReviewFetchResponseLike;

    const throwingOkRes = {
      get ok() {
        throw new Error('ok getter boom');
      },
      status: 200,
      headers: { get: () => 'application/json' },
      body: { cancel: () => Promise.resolve() },
      json: async () => ({ ok: true, data: [] }),
    } as unknown as ReviewFetchResponseLike;

    const badMetaSpecs = [
      { ok: true, status: 100 },
      { ok: false, status: 101 },
      { ok: false, status: 199 },
      { ok: false, status: 301 },
      { ok: false, status: 302 },
      { ok: false, status: 304 },
      { ok: true, status: 302 },
      { ok: true, status: 200.5 },
      { ok: true, status: Number.NaN },
      { ok: true, status: Number.POSITIVE_INFINITY },
      { ok: true, status: '200' },
      { ok: false, status: 0 },
      { ok: false, status: 99 },
      { ok: false, status: 600 },
      { ok: true, status: 500 },
      { ok: true, status: 401 },
      { ok: true, status: 429 },
      { ok: false, status: 200 },
      { ok: false, status: 204 },
      { ok: 'true', status: 200 },
      { ok: 1, status: 200 },
      { ok: true, status: 200, type: 'opaque' },
      { ok: true, status: 200, type: 'opaqueredirect' },
      { ok: true, status: 200, type: 'error' },
      { ok: true, status: 204 },
      { ok: true, status: 205 },
    ];

    for (const spec of badMetaSpecs) {
      const m1 = makeSyntheticResponse({
        ...spec,
        jsonValue: { ok: true, data: [VALID_REVIEW], review: VALID_REVIEW },
      });
      assert.equal(await readJsonOrCancelBody(m1.response), null);
      assert.equal(m1.getJsonCalls(), 0);
      assert.equal(m1.getCancelCalls(), 1);

      const m2 = makeSyntheticResponse({
        ...spec,
        jsonValue: { ok: true, data: [VALID_REVIEW] },
      });
      assert.deepEqual(await parseReviewListFetchResponse(m2.response), {
        kind: 'error',
      });
      assert.equal(m2.getJsonCalls(), 0);
      assert.equal(m2.getCancelCalls(), 1);

      const m3 = makeSyntheticResponse({
        ...spec,
        jsonValue: { ok: true, review: VALID_REVIEW },
      });
      assert.deepEqual(
        await parseReviewMutationFetchResponse(m3.response, { mode: 'create' }),
        { kind: 'error', code: null }
      );
      assert.equal(m3.getJsonCalls(), 0);
      assert.equal(m3.getCancelCalls(), 1);

      const m4 = makeSyntheticResponse({
        ...spec,
        jsonValue: VALID_VOTE_PAYLOAD,
      });
      assert.deepEqual(await parseReviewVoteFetchResponse(m4.response), {
        kind: 'error',
        noticeKey: 'voteFailedNotice',
      });
      assert.equal(m4.getJsonCalls(), 0);
      assert.equal(m4.getCancelCalls(), 1);
    }

    for (const hostileRes of [
      null as unknown as ReviewFetchResponseLike,
      undefined as unknown as ReviewFetchResponseLike,
      throwingStatusRes,
      throwingOkRes,
    ]) {
      assert.equal(await readJsonOrCancelBody(hostileRes), null);
      assert.deepEqual(await parseReviewListFetchResponse(hostileRes), {
        kind: 'error',
      });
      assert.deepEqual(
        await parseReviewMutationFetchResponse(hostileRes, { mode: 'edit' }),
        { kind: 'error', code: null }
      );
      assert.deepEqual(await parseReviewVoteFetchResponse(hostileRes), {
        kind: 'error',
        noticeKey: 'voteFailedNotice',
      });
    }
  });
});

describe('Wave 156 bounded reads, Content-Length, locked-stream, and hostile AbortSignal (DOS/Rate#5482)', () => {
  it('reads real ReadableStream responses within 256 KiB and rejects oversized streams (ASCII and multi-byte UTF-8)', async () => {
    const validStream = makeStreamResponse(
      JSON.stringify({
        ok: true,
        data: [VALID_REVIEW],
        nextCursor: 'next-2',
        totalCount: 1,
      }),
      { chunkSize: 32 }
    );
    assert.deepEqual(await parseReviewListFetchResponse(validStream.response), {
      kind: 'ok',
      reviews: [VALID_REVIEW],
      nextCursor: 'next-2',
      totalCount: 1,
    });

    const oversizedAscii = JSON.stringify({
      ok: true,
      data: [
        {
          ...VALID_REVIEW,
          comment: 'a'.repeat(MAX_JREVIEWS_RESPONSE_BYTES + 64),
        },
      ],
    });
    const tooLargeAsciiStream = makeStreamResponse(oversizedAscii, {
      chunkSize: 16 * 1024,
    });
    assert.deepEqual(
      await parseReviewListFetchResponse(tooLargeAsciiStream.response),
      { kind: 'error' }
    );
    assert.ok(tooLargeAsciiStream.getCancelCalls() >= 1);

    // Multi-byte UTF-8: each 3-byte char has length < 256 KiB in UTF-16 code units,
    // but exceeds 256 KiB in UTF-8 bytes.
    const utf8Filler = '\u1EA1'.repeat(
      Math.floor(MAX_JREVIEWS_RESPONSE_BYTES / 2)
    );
    assert.ok(utf8Filler.length < MAX_JREVIEWS_RESPONSE_BYTES);
    assert.ok(
      new TextEncoder().encode(utf8Filler).byteLength >
        MAX_JREVIEWS_RESPONSE_BYTES
    );
    const tooLargeUtf8Stream = makeStreamResponse(
      JSON.stringify({
        ok: true,
        review: { ...VALID_REVIEW, comment: utf8Filler },
      }),
      { chunkSize: 16 * 1024 }
    );
    assert.deepEqual(
      await parseReviewMutationFetchResponse(tooLargeUtf8Stream.response, {
        mode: 'create',
      }),
      { kind: 'error', code: null }
    );
    assert.ok(tooLargeUtf8Stream.getCancelCalls() >= 1);
  });

  it('rejects oversized or malformed Content-Length before reading body or calling json()', async () => {
    const badLengths: unknown[] = [
      String(MAX_JREVIEWS_RESPONSE_BYTES + 1),
      '-1',
      '12.5',
      '0x10',
      '100, 100',
      'not-a-number',
      '100\r\n',
      '100\uD800',
      '9'.repeat(65),
    ];

    for (const cl of badLengths) {
      const mock = makeSyntheticResponse({
        contentLength: cl,
        jsonValue: { ok: true, data: [VALID_REVIEW] },
      });
      assert.deepEqual(await parseReviewListFetchResponse(mock.response), {
        kind: 'error',
      });
      assert.equal(mock.getJsonCalls(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }

    // Exact cap Content-Length succeeds
    const exactCap = makeSyntheticResponse({
      contentLength: String(MAX_JREVIEWS_RESPONSE_BYTES),
      jsonValue: VALID_VOTE_PAYLOAD,
    });
    assert.deepEqual(await parseReviewVoteFetchResponse(exactCap.response), {
      kind: 'ok',
      payload: VALID_VOTE_PAYLOAD,
    });
    assert.equal(exactCap.getJsonCalls(), 1);
  });

  it('guards locked streams and already-used bodies without calling getReader() or json()', async () => {
    const lockedMock = makeSyntheticResponse({
      lockedStream: true,
      jsonValue: { ok: true, data: [VALID_REVIEW] },
    });
    assert.deepEqual(await parseReviewListFetchResponse(lockedMock.response), {
      kind: 'error',
    });
    assert.equal(lockedMock.getReaderCalls(), 0);
    assert.equal(lockedMock.getJsonCalls(), 0);
    assert.equal(lockedMock.getCancelCalls(), 1);

    const usedMock = makeSyntheticResponse({
      bodyUsed: true,
      jsonValue: { ok: true, review: VALID_REVIEW },
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(usedMock.response, {
        mode: 'edit',
      }),
      { kind: 'error', code: null }
    );
    assert.equal(usedMock.getJsonCalls(), 0);
    assert.equal(usedMock.getCancelCalls(), 1);
  });

  it('bounds non-stream text() and synthetic json() fallbacks against oversized payloads, cycles, and deep nesting', async () => {
    const oversizedText = makeSyntheticResponse({
      textValue: JSON.stringify({
        ok: true,
        values: [{ id: VALID_REVIEW.id, score: 90, gaps: [] }],
        pad: 'x'.repeat(MAX_JREVIEWS_RESPONSE_BYTES + 16),
      }),
    });
    assert.equal(await readJsonOrCancelBody(oversizedText.response), null);
    assert.equal(oversizedText.getTextCalls(), 1);
    assert.equal(oversizedText.getCancelCalls(), 1);

    const oversizedSynthetic = makeSyntheticResponse({
      jsonValue: {
        ok: true,
        review: {
          ...VALID_REVIEW,
          comment: 'z'.repeat(MAX_JREVIEWS_RESPONSE_BYTES + 16),
        },
      },
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(oversizedSynthetic.response, {
        mode: 'create',
      }),
      { kind: 'error', code: null }
    );
    assert.equal(oversizedSynthetic.getJsonCalls(), 1);

    const hugeArray = new Array(1_000_000);
    const hugeSynthetic = makeSyntheticResponse({
      jsonValue: { ok: true, data: hugeArray },
    });
    assert.deepEqual(
      await parseReviewListFetchResponse(hugeSynthetic.response),
      {
        kind: 'error',
      }
    );

    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    const cyclicMock = makeSyntheticResponse({ jsonValue: cyclic });
    assert.equal(await readJsonOrCancelBody(cyclicMock.response), null);

    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i += 1) {
      deep = { nested: deep };
    }
    const deepMock = makeSyntheticResponse({
      jsonValue: { ok: true, extra: deep },
    });
    assert.equal(await readJsonOrCancelBody(deepMock.response), null);
  });

  it('handles hostile AbortSignal getters/listeners safely and returns aborted when catch observes an aborted signal', async () => {
    const throwingAbortedSignal = {
      get aborted(): boolean {
        throw new Error('aborted getter threw');
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as AbortSignal;

    const throwingListenerSignal = {
      aborted: false,
      addEventListener() {
        throw new Error('addEventListener threw');
      },
      removeEventListener() {
        throw new Error('removeEventListener threw');
      },
    } as unknown as AbortSignal;

    const m1 = makeSyntheticResponse({
      jsonValue: { ok: true, data: [VALID_REVIEW] },
    });
    assert.deepEqual(
      await parseReviewListFetchResponse(m1.response, throwingAbortedSignal),
      { kind: 'aborted' }
    );
    assert.equal(m1.getJsonCalls(), 0);
    assert.equal(m1.getCancelCalls(), 1);

    const m2 = makeSyntheticResponse({
      jsonValue: { ok: true, data: [VALID_REVIEW] },
    });
    assert.deepEqual(
      await parseReviewListFetchResponse(m2.response, throwingListenerSignal),
      { kind: 'aborted' }
    );
    assert.equal(m2.getJsonCalls(), 0);
    assert.equal(m2.getCancelCalls(), 1);

    const streamMock = makeStreamResponse(
      JSON.stringify({ ok: true, data: [VALID_REVIEW] })
    );
    assert.deepEqual(
      await parseReviewListFetchResponse(
        streamMock.response,
        throwingListenerSignal
      ),
      { kind: 'aborted' }
    );

    // Abort triggered inside json() right before rejection -> must return aborted (ABORTED_JSON_READ), not error
    const catchAbortCtrl = new AbortController();
    const catchAbortMock = makeSyntheticResponse({
      onJson: async () => {
        catchAbortCtrl.abort();
        throw new DOMException('Body read aborted', 'AbortError');
      },
    });
    assert.deepEqual(
      await parseReviewVoteFetchResponse(
        catchAbortMock.response,
        catchAbortCtrl.signal
      ),
      { kind: 'aborted' }
    );
  });
});

describe('Wave 156 own-__proto__, write-only accessor, and dense-plain-array validation (DOS/Rate#5482)', () => {
  it('rejects own __proto__ keys from real JSON streams and synthetic payloads across all parsers', async () => {
    const rawProtoList = '{"ok":true,"__proto__":{"polluted":1},"data":[]}';
    const protoListStream = makeStreamResponse(rawProtoList);
    assert.deepEqual(
      await parseReviewListFetchResponse(protoListStream.response),
      { kind: 'error' }
    );

    const rawNestedProtoReview = `{"ok":true,"review":{"id":"${VALID_REVIEW.id}","__proto__":{"admin":true}}}`;
    const protoMutationStream = makeStreamResponse(rawNestedProtoReview);
    assert.deepEqual(
      await parseReviewMutationFetchResponse(protoMutationStream.response, {
        mode: 'create',
      }),
      { kind: 'error', code: null }
    );

    const rawProtoVote =
      '{"ok":true,"upvotes":1,"downvotes":0,"reports":0,"helpfulnessWeight":1,"__proto__":{"p":1}}';
    const protoVoteStream = makeStreamResponse(rawProtoVote);
    assert.deepEqual(
      await parseReviewVoteFetchResponse(protoVoteStream.response),
      { kind: 'error', noticeKey: 'voteFailedNotice' }
    );

    const protoObj = JSON.parse(rawProtoVote) as unknown;
    assert.equal(isValidReviewVoteSuccessPayload(protoObj), false);
  });

  it('rejects write-only accessors, Array subclasses, sparse arrays, and unsafe fields', async () => {
    const writeOnlyEnvelope: Record<string, unknown> = {
      ok: true,
      data: [VALID_REVIEW],
    };
    Object.defineProperty(writeOnlyEnvelope, 'nextCursor', {
      set() {},
      enumerable: true,
    });
    assert.deepEqual(
      await parseReviewListFetchResponse(
        makeSyntheticResponse({ jsonValue: writeOnlyEnvelope }).response
      ),
      { kind: 'error' }
    );

    const writeOnlyReview: Record<string, unknown> = { ...VALID_REVIEW };
    Object.defineProperty(writeOnlyReview, 'secret', {
      set() {},
      enumerable: false,
    });
    assert.deepEqual(
      await parseReviewMutationFetchResponse(
        makeSyntheticResponse({
          jsonValue: { ok: true, review: writeOnlyReview },
        }).response,
        { mode: 'edit' }
      ),
      { kind: 'error', code: null }
    );

    const writeOnlyVote: Record<string, unknown> = { ...VALID_VOTE_PAYLOAD };
    Object.defineProperty(writeOnlyVote, 'trap', {
      set() {},
      enumerable: false,
    });
    assert.equal(isValidReviewVoteSuccessPayload(writeOnlyVote), false);

    assert.equal(
      isValidReviewVoteSuccessPayload({
        ...VALID_VOTE_PAYLOAD,
        helpfulnessWeight: -0.5,
      }),
      false
    );

    const subArray = new CustomReviewArray<ReviewItem>(VALID_REVIEW);
    assert.deepEqual(
      await parseReviewListFetchResponse(
        makeSyntheticResponse({
          jsonValue: { ok: true, data: subArray },
        }).response
      ),
      { kind: 'error' }
    );

    const writeOnlySlotArray: unknown[] = [VALID_REVIEW];
    Object.defineProperty(writeOnlySlotArray, '0', {
      set() {},
      enumerable: true,
      configurable: true,
    });
    assert.deepEqual(
      await parseReviewListFetchResponse(
        makeSyntheticResponse({
          jsonValue: { ok: true, data: writeOnlySlotArray },
        }).response
      ),
      { kind: 'error' }
    );

    // Control chars / lone surrogates in ReviewItem.id or nextCursor
    assert.deepEqual(
      await parseReviewMutationFetchResponse(
        makeSyntheticResponse({
          jsonValue: {
            ok: true,
            review: { ...VALID_REVIEW, id: 'rev-\u0000-1' },
          },
        }).response,
        { mode: 'create' }
      ),
      { kind: 'error', code: null }
    );
    assert.deepEqual(
      await parseReviewListFetchResponse(
        makeSyntheticResponse({
          jsonValue: {
            ok: true,
            data: [VALID_REVIEW],
            nextCursor: 'bad\uD800cursor',
            totalCount: 1,
          },
        }).response
      ),
      {
        kind: 'ok',
        reviews: [VALID_REVIEW],
        nextCursor: null,
        totalCount: 1,
      }
    );

    // Settle helpers forward abort signal cleanly
    const aborted = new AbortController();
    aborted.abort();
    const voteMock = makeSyntheticResponse({ jsonValue: VALID_VOTE_PAYLOAD });
    let voteCallbacks = 0;
    const voteRes = await settleReviewVoteResponse({
      res: voteMock.response,
      signal: aborted.signal,
      reviewId: VALID_REVIEW.id,
      nextAction: 'up',
      optimisticChoice: 'up',
      accountPrevVote: null,
      storage: null,
      isMounted: () => true,
      guestSimulatedIds: new Set(),
      onSuccess: () => {
        voteCallbacks += 1;
      },
      onAuth: () => {
        voteCallbacks += 1;
      },
      onRollback: () => {
        voteCallbacks += 1;
      },
    });
    assert.equal(voteRes.kind, 'aborted');
    assert.equal(voteCallbacks, 0);
    assert.equal(voteMock.getCancelCalls(), 1);

    const mutMock = makeSyntheticResponse({
      jsonValue: { ok: true, review: VALID_REVIEW },
    });
    let mutErrCode: string | null | undefined;
    const mutRes = await settleReviewMutationResponse({
      res: mutMock.response,
      signal: aborted.signal,
      mode: 'create',
      cacheKey: 'k',
      storage: null,
      isMounted: () => true,
      onAuth: () => {
        assert.fail('onAuth should not run on abort');
      },
      onError: (code) => {
        mutErrCode = code;
      },
      onSuccess: () => {
        assert.fail('onSuccess should not run on abort');
      },
    });
    assert.equal(mutRes.kind, 'aborted');
    assert.equal(mutErrCode, null);
    assert.equal(mutMock.getCancelCalls(), 1);
  });
});

describe('Wave 156 loadMyReviewHints timeouts, abort separation, and indexed bounded loops (DOS/Rate#5482)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('propagates caller abort to linked fetch AbortSignals and skips onApply', async () => {
    const reviewId = '11111111-1111-4111-8111-111111111111';
    const seenSignals: AbortSignal[] = [];

    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      assert.ok(init?.signal instanceof AbortSignal);
      seenSignals.push(init.signal);
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener(
          'abort',
          () => reject(new DOMException('aborted', 'AbortError')),
          { once: true }
        );
      });
    }) as typeof fetch;

    const controller = new AbortController();
    let applyCalls = 0;
    const run = loadMyReviewHints({
      reviewIdsKey: reviewId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => 'token',
      onApply: () => {
        applyCalls += 1;
      },
      timeoutMs: 5_000,
    });

    await Promise.resolve();
    await Promise.resolve();
    assert.equal(seenSignals.length, 2);
    assert.equal(seenSignals[0]!.aborted, false);
    assert.equal(seenSignals[1]!.aborted, false);

    controller.abort();
    await run;

    assert.equal(seenSignals[0]!.aborted, true);
    assert.equal(seenSignals[1]!.aborted, true);
    assert.equal(applyCalls, 0);
  });

  it('aborts stalled fetch on internal timeout, cancels sibling response, and clears hints while caller signal stays unaborted', async () => {
    const reviewId = '22222222-2222-4222-8222-222222222222';
    const idsMock = makeSyntheticResponse({
      jsonValue: { ok: true, ids: [reviewId] },
    });
    let valuesSignal: AbortSignal | undefined;

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      if (String(input).endsWith('/my-values')) {
        valuesSignal = init?.signal ?? undefined;
        // Intentionally ignore signal to verify race guard resolves on timeout.
        return new Promise<Response>(() => {});
      }
      return idsMock.response as unknown as Response;
    }) as typeof fetch;

    const controller = new AbortController();
    let applied:
      | { values: Record<string, unknown>; ownedIds: Set<string> | null }
      | undefined;

    await loadMyReviewHints({
      reviewIdsKey: reviewId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => 'token',
      onApply: (values, ownedIds) => {
        applied = { values, ownedIds };
      },
      timeoutMs: 25,
    });

    assert.equal(controller.signal.aborted, false);
    assert.equal(valuesSignal?.aborted, true);
    assert.equal(idsMock.getCancelCalls(), 1);
    assert.equal(idsMock.getJsonCalls(), 0);
    assert.deepEqual(applied, { values: {}, ownedIds: null });
  });

  it('does not suppress unsolicited AbortError thrown by getToken() when caller did not abort', async () => {
    const reviewId = '33333333-3333-4333-8333-333333333333';
    const controller = new AbortController();
    let applied:
      | { values: Record<string, unknown>; ownedIds: Set<string> | null }
      | undefined;

    await loadMyReviewHints({
      reviewIdsKey: reviewId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => {
        throw new DOMException('Unsolicited abort', 'AbortError');
      },
      onApply: (values, ownedIds) => {
        applied = { values, ownedIds };
      },
    });

    assert.equal(controller.signal.aborted, false);
    assert.deepEqual(applied, { values: {}, ownedIds: null });
  });

  it('uses indexed bounded loops for rawValues and rawIds without invoking Symbol.iterator and rejects subclasses/sparse arrays', async () => {
    const baseId = '44444444-4444-4444-8444-444444444444';
    const valuesArr: Array<{ id: string; score: number; gaps: string[] }> = [];
    for (let i = 0; i < MY_REVIEW_VALUES_MAX_IDS + 20; i += 1) {
      const hex = i.toString(16).padStart(12, '0');
      valuesArr.push({
        id: `44444444-4444-4444-8444-${hex}`,
        score: 80,
        gaps: [],
      });
    }
    let valuesIteratorCalled = false;
    Object.defineProperty(valuesArr, Symbol.iterator, {
      value: () => {
        valuesIteratorCalled = true;
        throw new Error('Symbol.iterator must not be called on values');
      },
    });

    const idsArr: string[] = [];
    for (let i = 0; i < MY_REVIEW_IDS_MAX_IDS + 25; i += 1) {
      const hex = i.toString(16).padStart(12, '0');
      idsArr.push(`55555555-5555-4555-8555-${hex}`);
    }
    let idsIteratorCalled = false;
    Object.defineProperty(idsArr, Symbol.iterator, {
      value: () => {
        idsIteratorCalled = true;
        throw new Error('Symbol.iterator must not be called on ids');
      },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/my-values')) {
        return makeSyntheticResponse({ jsonValue: { values: valuesArr } })
          .response as unknown as Response;
      }
      return makeSyntheticResponse({ jsonValue: { ok: true, ids: idsArr } })
        .response as unknown as Response;
    }) as typeof fetch;

    const controller = new AbortController();
    let applied:
      | { values: Record<string, unknown>; ownedIds: Set<string> | null }
      | undefined;

    await loadMyReviewHints({
      reviewIdsKey: baseId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => 'token',
      onApply: (values, ownedIds) => {
        applied = { values, ownedIds };
      },
    });

    assert.equal(valuesIteratorCalled, false);
    assert.equal(idsIteratorCalled, false);
    assert.equal(
      Object.keys(applied?.values ?? {}).length,
      MY_REVIEW_VALUES_MAX_IDS
    );
    assert.equal(applied?.ownedIds?.size, MY_REVIEW_IDS_MAX_IDS);

    // Sparse arrays and Array subclasses fail closed
    const sparseValues = new Array(2);
    sparseValues[1] = { id: baseId, score: 90, gaps: [] };
    const subIds = new CustomReviewArray<string>(baseId);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/my-values')) {
        return makeSyntheticResponse({ jsonValue: { values: sparseValues } })
          .response as unknown as Response;
      }
      return makeSyntheticResponse({ jsonValue: { ok: true, ids: subIds } })
        .response as unknown as Response;
    }) as typeof fetch;

    let badApplied:
      | { values: Record<string, unknown>; ownedIds: Set<string> | null }
      | undefined;
    await loadMyReviewHints({
      reviewIdsKey: baseId,
      signal: controller.signal,
      hasSession: () => true,
      getToken: async () => 'token',
      onApply: (values, ownedIds) => {
        badApplied = { values, ownedIds };
      },
    });
    assert.deepEqual(badApplied, { values: {}, ownedIds: null });
  });
});

describe('Wave 156 source-level hardening invariants (DOS/Rate#5482)', () => {
  it('wires bounded reads, timeout clearTimeout cleanup across all 6 handler groups (8 fetches), and removes isAbortError', () => {
    assert.match(jreviewsSrc, /readBoundedJsonResponse/);
    assert.doesNotMatch(jreviewsSrc, /\bisAbortError\b/);
    assert.doesNotMatch(jreviewsSrc, /[\u2013\u2014]|&mdash;/);

    const fnSignatures = [
      'async function fetchStarSlice(star: ReviewStarTier)',
      'async function handleVote(',
      'async function handleLoadMoreReviews(advanceToPage?: number)',
      'async function handleSubmitCommunityReview(e: React.FormEvent)',
      'async function handleLegacyV1EditSubmit(e: React.FormEvent, rev: ReviewItem)',
      'async function handleConfirmDelete(reviewId: string)',
    ];
    for (const sig of fnSignatures) {
      const block = extractFunctionBlock(jreviewsSrc, sig);
      assert.match(
        block,
        /JREVIEWS_FETCH_TIMEOUT_MS/,
        `${sig} must enforce JREVIEWS_FETCH_TIMEOUT_MS`
      );
      assert.match(
        block,
        /finally\s*\{[\s\S]*?clearTimeout\(/,
        `${sig} must clear its timeout inside finally`
      );
    }

    const loadHintsBlock = extractFunctionBlock(
      jreviewsSrc,
      'export async function loadMyReviewHints('
    );
    assert.match(loadHintsBlock, /createLinkedJReviewsTimeoutGuard/);
    assert.match(loadHintsBlock, /finally\s*\{[\s\S]*?\.cleanup\(\);/);
    assert.doesNotMatch(loadHintsBlock, /\bfor\s*\(\s*const\b[\s\S]*?\bof\b/);
  });
});
