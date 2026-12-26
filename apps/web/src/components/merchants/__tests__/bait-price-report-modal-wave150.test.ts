import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BaitReportReason } from '@/lib/merchant-bait-signals';
import { baitReport as baitReportEn } from '../bait-report-locale-en';
import {
  BAIT_REPORT_PREFETCH_TIMEOUT_MS,
  BAIT_REPORT_SUBMIT_TIMEOUT_MS,
  BaitPriceReportDialog,
  MAX_BAIT_REPORT_RESPONSE_BYTES,
  executeBaitReportPrefetch,
  executeBaitReportSubmit,
  isJsonContentType,
  mapBaitReportSubmitOutcome,
  parseExistingBaitReportResponse,
  resolveBaitReportSubmitResponse,
  runBaitReportSubmit,
  startBaitReportPrefetch,
  type BaitReportRequestRefs,
  type BaitReportResponseLike,
  type ExistingReportState,
} from '../BaitPriceReportModal';

const here = dirname(fileURLToPath(import.meta.url));
const modalPath = join(here, '..', 'BaitPriceReportModal.tsx');

const MERCHANT_ID = '22222222-2222-4222-8222-222222222222';
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333';

const ACTIVE_REPORT_ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  merchant_id: MERCHANT_ID,
  product_id: PRODUCT_ID,
  status: 'active',
  reason: 'quoted_higher_price',
  quoted_price_vnd: 19_500_000,
} as const;

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStreamingResponse(options: {
  readonly status?: number;
  readonly ok?: boolean;
  readonly contentType?: string | null;
  readonly contentLength?: string | null;
  readonly chunks: readonly Uint8Array[];
  readonly stallAfterChunks?: boolean;
}): {
  readonly response: BaitReportResponseLike;
  readonly getCancelCalls: () => number;
  readonly getReaderCancelCalls: () => number;
  readonly getReads: () => number;
} {
  let cancelCalls = 0;
  let readerCancelCalls = 0;
  let reads = 0;
  let idx = 0;

  const response: BaitReportResponseLike = {
    ok:
      options.ok ??
      ((options.status ?? 200) >= 200 && (options.status ?? 200) <= 299),
    status: options.status ?? 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase();
        if (lower === 'content-type') {
          return options.contentType === undefined
            ? 'application/json; charset=utf-8'
            : options.contentType;
        }
        if (lower === 'content-length') {
          return options.contentLength ?? null;
        }
        return null;
      },
    },
    body: {
      cancel: async () => {
        cancelCalls += 1;
      },
      getReader: () => ({
        read: () => {
          reads += 1;
          if (idx < options.chunks.length) {
            const value = options.chunks[idx]!;
            idx += 1;
            return Promise.resolve({ done: false, value });
          }
          if (options.stallAfterChunks) {
            return new Promise(() => {});
          }
          return Promise.resolve({ done: true, value: undefined });
        },
        cancel: async () => {
          readerCancelCalls += 1;
        },
        releaseLock: () => {},
      }),
    },
  };

  return {
    response,
    getCancelCalls: () => cancelCalls,
    getReaderCancelCalls: () => readerCancelCalls,
    getReads: () => reads,
  };
}

function makeHarness() {
  const refs: BaitReportRequestRefs = {
    mountedRef: { current: true },
    prefetchAbortRef: { current: null },
    submitAbortRef: { current: null },
    submittingRef: { current: false },
    prefetchResolvedRef: { current: false },
    targetSeqRef: { current: 1 },
    requestSeqRef: { current: 0 },
  };

  let existing: ExistingReportState | null = null;
  let reason: BaitReportReason = 'messaged_out_of_stock';
  let quotedPriceInput = '';
  let note = '';
  let submitting = false;
  let feedback: { kind: 'success' | 'error' | 'auth'; message: string } | null =
    null;

  let setSubmittingCalls = 0;
  let setFeedbackCalls = 0;
  let setExistingCalls = 0;
  let setReasonCalls = 0;
  let setQuotedPriceInputCalls = 0;

  return {
    refs,
    getState: () => ({
      existing,
      reason,
      quotedPriceInput,
      note,
      submitting,
      feedback,
    }),
    getCounts: () => ({
      setSubmittingCalls,
      setFeedbackCalls,
      setExistingCalls,
      setReasonCalls,
      setQuotedPriceInputCalls,
    }),
    editUserInputs: (next: {
      reason?: BaitReportReason;
      quotedPriceInput?: string;
      note?: string;
    }) => {
      if (next.reason !== undefined) reason = next.reason;
      if (next.quotedPriceInput !== undefined) {
        quotedPriceInput = next.quotedPriceInput;
      }
      if (next.note !== undefined) note = next.note;
    },
    setExisting: (
      next:
        | ExistingReportState
        | null
        | ((prev: ExistingReportState | null) => ExistingReportState | null)
    ) => {
      setExistingCalls += 1;
      existing = typeof next === 'function' ? next(existing) : next;
    },
    setReason: (next: BaitReportReason) => {
      setReasonCalls += 1;
      reason = next;
    },
    setQuotedPriceInput: (next: string) => {
      setQuotedPriceInputCalls += 1;
      quotedPriceInput = next;
    },
    setSubmitting: (next: boolean) => {
      setSubmittingCalls += 1;
      submitting = next;
    },
    setFeedback: (
      next: { kind: 'success' | 'error' | 'auth'; message: string } | null
    ) => {
      setFeedbackCalls += 1;
      feedback = next;
    },
    t: (key: string) => `t:${key}`,
  };
}

describe('BaitPriceReportModal Wave 150 - bounded JSON reads and AbortSignal cancellation (DOS/Rate#5402)', () => {
  it('enforces MAX_BAIT_REPORT_RESPONSE_BYTES on Content-Length and streaming chunks for GET and POST', async () => {
    const encoder = new TextEncoder();

    // 1. Oversized declared Content-Length fails closed before reading any stream chunk
    const oversizedHeaderGet = makeStreamingResponse({
      status: 200,
      contentLength: String(MAX_BAIT_REPORT_RESPONSE_BYTES + 1),
      chunks: [
        encoder.encode(
          JSON.stringify({ ok: true, data: { report: ACTIVE_REPORT_ROW } })
        ),
      ],
    });
    assert.deepEqual(
      await parseExistingBaitReportResponse(oversizedHeaderGet.response),
      { ok: false }
    );
    assert.equal(oversizedHeaderGet.getReads(), 0);
    assert.equal(oversizedHeaderGet.getCancelCalls(), 1);

    // 2. Malformed Content-Length values fail closed before reading
    for (const badLength of ['abc', '-1', '100, 100', '12.5', '0x10', '1e3']) {
      const badClPost = makeStreamingResponse({
        status: 200,
        contentLength: badLength,
        chunks: [
          encoder.encode(
            JSON.stringify({
              ok: true,
              data: { status: 'active', report: ACTIVE_REPORT_ROW },
            })
          ),
        ],
      });
      assert.deepEqual(
        await resolveBaitReportSubmitResponse(badClPost.response, 'report'),
        { kind: 'error', messageKey: 'baitReportGenericError' },
        `malformed Content-Length "${badLength}" must fail closed`
      );
      assert.equal(badClPost.getReads(), 0);
      assert.equal(badClPost.getCancelCalls(), 1);
    }

    // 3. Oversized streaming body without Content-Length cancels reader immediately
    const bigChunk = new Uint8Array(MAX_BAIT_REPORT_RESPONSE_BYTES + 128);
    bigChunk.fill(0x20);
    const oversizedStreamGet = makeStreamingResponse({
      status: 200,
      chunks: [
        encoder.encode('{"ok":true,"data":{"report":null},"pad":"'),
        bigChunk,
      ],
    });
    assert.deepEqual(
      await parseExistingBaitReportResponse(oversizedStreamGet.response),
      { ok: false }
    );
    assert.ok(oversizedStreamGet.getReaderCancelCalls() >= 1);

    // 4. Oversized streaming body on HTTP 403 fails closed to generic error without trusting code
    const oversized403 = makeStreamingResponse({
      status: 403,
      ok: false,
      contentLength: '20', // spoofed small Content-Length
      chunks: [
        encoder.encode('{"ok":false,"code":"REPORT_DISMISSED","pad":"'),
        bigChunk,
        encoder.encode('"}'),
      ],
    });
    assert.deepEqual(
      await resolveBaitReportSubmitResponse(oversized403.response, 'report'),
      { kind: 'error', messageKey: 'baitReportGenericError' }
    );
    assert.ok(oversized403.getReaderCancelCalls() >= 1);

    // 5. Exact MAX_BAIT_REPORT_RESPONSE_BYTES JSON payload succeeds cleanly
    const prefix = '{"ok":true,"data":{"report":null},"pad":"';
    const suffix = '"}';
    const padLen =
      MAX_BAIT_REPORT_RESPONSE_BYTES -
      encoder.encode(prefix).byteLength -
      encoder.encode(suffix).byteLength;
    const exactJson = `${prefix}${'a'.repeat(padLen)}${suffix}`;
    assert.equal(
      encoder.encode(exactJson).byteLength,
      MAX_BAIT_REPORT_RESPONSE_BYTES
    );
    const exactRes = new Response(exactJson, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    assert.deepEqual(await parseExistingBaitReportResponse(exactRes), {
      ok: true,
      report: null,
    });

    // 6. Multi-byte UTF-8 body exceeding byte cap (fewer UTF-16 chars than maxBytes) fails closed
    const multiByteBody = `{"ok":true,"data":{"report":null},"pad":"${'\u0111'.repeat(
      Math.floor(MAX_BAIT_REPORT_RESPONSE_BYTES / 2) + 32
    )}"}`;
    assert.ok(multiByteBody.length < MAX_BAIT_REPORT_RESPONSE_BYTES);
    assert.ok(
      encoder.encode(multiByteBody).byteLength > MAX_BAIT_REPORT_RESPONSE_BYTES
    );
    const multiByteTextMock: BaitReportResponseLike = {
      ok: true,
      status: 200,
      headers: {
        get: (n) => (n === 'content-type' ? 'application/json' : null),
      },
      body: null,
      text: async () => multiByteBody,
    };
    assert.deepEqual(await parseExistingBaitReportResponse(multiByteTextMock), {
      ok: false,
    });

    // 7. Real null-body Response with 200 fails closed cleanly
    const nullBodyRes = new Response(null, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    assert.deepEqual(await parseExistingBaitReportResponse(nullBodyRes), {
      ok: false,
    });

    // 8. Broken non-null body with invalid getReader fails closed and cancels body
    let brokenCancel = 0;
    const brokenBodyRes = {
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type' ? 'application/json' : null,
      },
      body: {
        getReader: 'not-a-function',
        cancel: async () => {
          brokenCancel += 1;
        },
      },
      json: async () => ({ ok: true, data: { report: null } }),
    } as unknown as BaitReportResponseLike;
    assert.deepEqual(await parseExistingBaitReportResponse(brokenBodyRes), {
      ok: false,
    });
    assert.equal(brokenCancel, 1);
  });

  it('aborts stalled response streams immediately when AbortSignal fires on GET and POST', async () => {
    const encoder = new TextEncoder();

    // Direct parseExistingBaitReportResponse with stalled stream + abort
    const getController = new AbortController();
    const stalledGet = makeStreamingResponse({
      status: 200,
      chunks: [encoder.encode('{"ok":true,')],
      stallAfterChunks: true,
    });
    const getPromise = parseExistingBaitReportResponse(
      stalledGet.response,
      getController.signal
    );
    setTimeout(() => getController.abort(), 15);
    assert.deepEqual(await getPromise, { ok: false });
    assert.ok(stalledGet.getReaderCancelCalls() >= 1);

    // Direct resolveBaitReportSubmitResponse with stalled stream + abort
    const postController = new AbortController();
    const stalledPost = makeStreamingResponse({
      status: 200,
      chunks: [encoder.encode('{"ok":true,')],
      stallAfterChunks: true,
    });
    const postPromise = resolveBaitReportSubmitResponse(
      stalledPost.response,
      'report',
      postController.signal
    );
    setTimeout(() => postController.abort(), 15);
    assert.deepEqual(await postPromise, {
      kind: 'error',
      messageKey: 'baitReportGenericError',
    });
    assert.ok(stalledPost.getReaderCancelCalls() >= 1);

    // executeBaitReportPrefetch forwards options.signal into body read
    const execGetAbort = new AbortController();
    const execStalledGet = makeStreamingResponse({
      status: 200,
      chunks: [encoder.encode('{"ok":true,')],
      stallAfterChunks: true,
    });
    const execGetPromise = executeBaitReportPrefetch({
      merchantId: MERCHANT_ID,
      productId: PRODUCT_ID,
      signal: execGetAbort.signal,
      fetchImpl: (async () =>
        execStalledGet.response as unknown as Response) as typeof fetch,
    });
    setTimeout(() => execGetAbort.abort(), 15);
    assert.equal(await execGetPromise, null);
    assert.ok(execStalledGet.getReaderCancelCalls() >= 1);

    // executeBaitReportSubmit forwards options.signal into body read
    const execPostAbort = new AbortController();
    const execStalledPost = makeStreamingResponse({
      status: 200,
      chunks: [encoder.encode('{"ok":true,')],
      stallAfterChunks: true,
    });
    const execPostPromise = executeBaitReportSubmit({
      merchantId: MERCHANT_ID,
      action: 'report',
      body: { action: 'report', productId: PRODUCT_ID },
      signal: execPostAbort.signal,
      fetchImpl: (async () =>
        execStalledPost.response as unknown as Response) as typeof fetch,
    });
    setTimeout(() => execPostAbort.abort(), 15);
    assert.equal(await execPostPromise, null);
    assert.ok(execStalledPost.getReaderCancelCalls() >= 1);
  });
});

describe('BaitPriceReportModal Wave 150 - safe getters, strict status codes, and Content-Type guards (DOS/Rate#5402)', () => {
  it('handles throwing Response getters (ok, status, headers, body, text, json) without throwing', async () => {
    let cancelCount = 0;
    let getterThrows = 0;
    const makeCancelableBody = () => ({
      cancel: async () => {
        cancelCount += 1;
      },
    });
    const jsonOnlyHeaders = {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/json' : null,
    };

    const hostileResponses: ReadonlyArray<{
      readonly label: string;
      readonly res: BaitReportResponseLike;
      readonly expectCancel: boolean;
    }> = [
      {
        label: 'throwing ok getter',
        res: {
          get ok(): boolean {
            getterThrows += 1;
            throw new Error('ok boom');
          },
          status: 200,
          headers: jsonOnlyHeaders,
          body: makeCancelableBody(),
        },
        expectCancel: true,
      },
      {
        label: 'throwing status getter',
        res: {
          ok: true,
          get status(): number {
            getterThrows += 1;
            throw new Error('status boom');
          },
          headers: jsonOnlyHeaders,
          body: makeCancelableBody(),
        },
        expectCancel: true,
      },
      {
        label: 'throwing headers getter',
        res: {
          ok: true,
          status: 200,
          get headers(): null {
            getterThrows += 1;
            throw new Error('headers boom');
          },
          body: makeCancelableBody(),
        },
        expectCancel: true,
      },
      {
        label: 'throwing body getter',
        res: {
          ok: true,
          status: 200,
          headers: jsonOnlyHeaders,
          get body(): null {
            getterThrows += 1;
            throw new Error('body boom');
          },
        },
        expectCancel: false,
      },
      {
        label: 'throwing text getter',
        res: {
          ok: true,
          status: 200,
          headers: jsonOnlyHeaders,
          body: makeCancelableBody(),
          get text(): undefined {
            getterThrows += 1;
            throw new Error('text boom');
          },
        },
        expectCancel: true,
      },
      {
        label: 'throwing json getter',
        res: {
          ok: true,
          status: 200,
          headers: jsonOnlyHeaders,
          body: makeCancelableBody(),
          get json(): undefined {
            getterThrows += 1;
            throw new Error('json boom');
          },
        },
        expectCancel: true,
      },
    ];

    for (const item of hostileResponses) {
      const beforeGet = cancelCount;
      const beforeGetThrows = getterThrows;
      assert.deepEqual(
        await parseExistingBaitReportResponse(item.res),
        { ok: false },
        `GET ${item.label} must fail closed`
      );
      assert.ok(
        getterThrows > beforeGetThrows,
        `GET ${item.label} must actually reach the throwing getter`
      );
      if (item.expectCancel) {
        assert.equal(
          cancelCount,
          beforeGet + 1,
          `GET ${item.label} must cancel unread body`
        );
      }

      const beforePost = cancelCount;
      const beforePostThrows = getterThrows;
      assert.deepEqual(
        await resolveBaitReportSubmitResponse(item.res, 'report'),
        { kind: 'error', messageKey: 'baitReportGenericError' },
        `POST ${item.label} must fail closed`
      );
      assert.ok(
        getterThrows > beforePostThrows,
        `POST ${item.label} must actually reach the throwing getter`
      );
      if (item.expectCancel) {
        assert.equal(
          cancelCount,
          beforePost + 1,
          `POST ${item.label} must cancel unread body`
        );
      }
    }

    // Null / undefined response handled gracefully
    assert.deepEqual(
      await parseExistingBaitReportResponse(
        null as unknown as BaitReportResponseLike
      ),
      { ok: false }
    );
    assert.deepEqual(
      await resolveBaitReportSubmitResponse(
        undefined as unknown as BaitReportResponseLike,
        'report'
      ),
      { kind: 'error', messageKey: 'baitReportGenericError' }
    );
  });

  it('enforces integer 200..299 (excluding 204/205) for success paths and cancels rejected bodies', async () => {
    const encoder = new TextEncoder();
    const validGetChunk = encoder.encode(
      JSON.stringify({ ok: true, data: { report: ACTIVE_REPORT_ROW } })
    );
    const validPostChunk = encoder.encode(
      JSON.stringify({
        ok: true,
        data: { status: 'active', report: ACTIVE_REPORT_ROW },
      })
    );

    const rejectedStatuses: ReadonlyArray<{
      readonly label: string;
      readonly ok: boolean;
      readonly status: number;
    }> = [
      { label: '100 continue with ok:true', ok: true, status: 100 },
      { label: '102 processing with ok:true', ok: true, status: 102 },
      { label: '204 no content', ok: true, status: 204 },
      { label: '205 reset content', ok: true, status: 205 },
      { label: '302 redirect with spoofed ok:true', ok: true, status: 302 },
      { label: '304 not modified with spoofed ok:true', ok: true, status: 304 },
      { label: '400 bad request with spoofed ok:true', ok: true, status: 400 },
      { label: '401 with spoofed ok:true', ok: true, status: 401 },
      { label: '403 with spoofed ok:true', ok: true, status: 403 },
      { label: '429 with spoofed ok:true', ok: true, status: 429 },
      { label: '500 with spoofed ok:true', ok: true, status: 500 },
      { label: '200 with ok:false', ok: false, status: 200 },
      { label: 'non-integer 200.5', ok: true, status: 200.5 },
      { label: 'NaN status', ok: true, status: Number.NaN },
      { label: 'Infinity status', ok: true, status: Number.POSITIVE_INFINITY },
      { label: 'out-of-range 99', ok: true, status: 99 },
      { label: 'out-of-range 600', ok: true, status: 600 },
      { label: 'string status', ok: true, status: '200' as unknown as number },
    ];

    for (const item of rejectedStatuses) {
      const getMock = makeStreamingResponse({
        ok: item.ok,
        status: item.status,
        chunks: [validGetChunk],
      });
      assert.deepEqual(
        await parseExistingBaitReportResponse(getMock.response),
        { ok: false },
        `GET must reject ${item.label}`
      );
      assert.equal(getMock.getReads(), 0, `GET must not read ${item.label}`);
      assert.equal(
        getMock.getCancelCalls(),
        1,
        `GET must cancel ${item.label}`
      );

      const postMock = makeStreamingResponse({
        ok: item.ok,
        status: item.status,
        chunks: [validPostChunk],
      });
      assert.deepEqual(
        await resolveBaitReportSubmitResponse(postMock.response, 'report'),
        { kind: 'error', messageKey: 'baitReportGenericError' },
        `POST must reject ${item.label}`
      );
      assert.equal(postMock.getReads(), 0, `POST must not read ${item.label}`);
      assert.equal(
        postMock.getCancelCalls(),
        1,
        `POST must cancel ${item.label}`
      );

      assert.deepEqual(
        mapBaitReportSubmitOutcome(item.status, item.ok, 'report', {
          ok: true,
          data: { status: 'active', report: ACTIVE_REPORT_ROW },
        }),
        { kind: 'error', messageKey: 'baitReportGenericError' },
        `mapBaitReportSubmitOutcome must reject ${item.label}`
      );
    }

    // Valid 201 Created succeeds cleanly on both GET and POST
    const createdPost = new Response(
      JSON.stringify({
        ok: true,
        data: { status: 'active', report: ACTIVE_REPORT_ROW },
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } }
    );
    assert.deepEqual(
      await resolveBaitReportSubmitResponse(createdPost, 'report'),
      {
        kind: 'success',
        messageKey: 'baitReportSubmittedSuccess',
        report: {
          status: 'active',
          reason: 'quoted_higher_price',
          quoted_price_vnd: 19_500_000,
        },
      }
    );
  });

  it('hardens isJsonContentType against overlong, comma-joined, control-char, and lone-surrogate headers', async () => {
    const encoder = new TextEncoder();
    const validChunk = encoder.encode(
      JSON.stringify({ ok: true, data: { report: null } })
    );

    for (const validCt of [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/JSON; charset=UTF-8',
      'application/problem+json',
      'application/vnd.api+json; charset=utf-8',
    ]) {
      assert.equal(
        isJsonContentType({
          ok: true,
          status: 200,
          headers: { get: () => validCt },
        }),
        true,
        `must accept valid content-type "${validCt}"`
      );
    }

    const rejectedContentTypes: ReadonlyArray<{
      readonly label: string;
      readonly value: string | null;
    }> = [
      { label: 'empty string', value: '' },
      { label: 'whitespace only', value: '   ' },
      {
        label: 'overlong header (>512 chars)',
        value: `application/json; p=${'a'.repeat(512)}`,
      },
      {
        label: 'comma-joined html',
        value: 'application/json, text/html',
      },
      {
        label: 'comma-joined duplicate json',
        value: 'application/json; charset=utf-8, application/json',
      },
      {
        label: 'CRLF control chars',
        value: 'application/json\r\nX-Evil: 1',
      },
      {
        label: 'NUL control char',
        value: 'application/json\u0000; charset=utf-8',
      },
      {
        label: 'DEL control char',
        value: 'application/json; p=\u007f',
      },
      {
        label: 'lone high surrogate',
        value: 'application/json; p=\uD800',
      },
      {
        label: 'lone low surrogate',
        value: 'application/json; p=\uDC00',
      },
      {
        label: 'non-application +json suffix',
        value: 'text/html+json',
      },
      {
        label: 'missing subtype before +json',
        value: 'application/+json',
      },
      {
        label: 'bare +json',
        value: '+json',
      },
      {
        label: 'null content-type',
        value: null,
      },
    ];

    for (const item of rejectedContentTypes) {
      const mock = makeStreamingResponse({
        status: 200,
        contentType: item.value,
        chunks: [validChunk],
      });
      assert.equal(
        isJsonContentType(mock.response),
        false,
        `isJsonContentType must reject ${item.label}`
      );
      assert.deepEqual(
        await parseExistingBaitReportResponse(mock.response),
        { ok: false },
        `GET must reject ${item.label}`
      );
      assert.equal(mock.getReads(), 0);
      assert.equal(mock.getCancelCalls(), 1);
    }
  });
});

describe('BaitPriceReportModal Wave 150 - request timeouts, cleanup, and abort distinction (DOS/Rate#5402)', () => {
  it('times out hung prefetch fetches and stalled prefetch streams while cleaning up refs and late bodies', async () => {
    // 1. Hung fetch on startBaitReportPrefetch aborts fetch signal, cancels late body, leaves prefetchResolvedRef false
    const h = makeHarness();
    const deferred = createDeferred<Response>();
    let observedSignal: AbortSignal | undefined;
    let lateCancelCount = 0;

    const prefetch = startBaitReportPrefetch({
      refs: h.refs,
      merchantId: MERCHANT_ID,
      productId: PRODUCT_ID,
      targetSeq: 1,
      hydrateForm: true,
      setExisting: h.setExisting,
      setReason: h.setReason,
      setQuotedPriceInput: h.setQuotedPriceInput,
      timeoutMs: 25,
      fetchImpl: (async (_input, init) => {
        observedSignal = init?.signal ?? undefined;
        return deferred.promise;
      }) as typeof fetch,
    });

    await prefetch.promise;
    assert.equal(observedSignal?.aborted, true);
    assert.equal(h.refs.prefetchAbortRef.current, null);
    assert.equal(h.refs.prefetchResolvedRef.current, false);
    assert.equal(h.getState().existing, null);

    // Late resolution after timeout cancels unread body once
    deferred.resolve({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      body: {
        cancel: async () => {
          lateCancelCount += 1;
        },
      },
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateCancelCount, 1);

    // 2. Stalled response body stream on prefetch times out and cancels stream reader
    const encoder = new TextEncoder();
    const stalledStream = makeStreamingResponse({
      status: 200,
      chunks: [encoder.encode('{"ok":true,')],
      stallAfterChunks: true,
    });
    const result = await executeBaitReportPrefetch({
      merchantId: MERCHANT_ID,
      productId: PRODUCT_ID,
      timeoutMs: 25,
      fetchImpl: (async () =>
        stalledStream.response as unknown as Response) as typeof fetch,
    });
    assert.equal(result, null);
    assert.ok(stalledStream.getReaderCancelCalls() >= 1);
  });

  it('distinguishes submit timeout from unmount/target-change aborts, releases submittingRef, surfaces generic error, and keeps retry working', async () => {
    // Subcase A: Hung submit POST times out -> surfaces baitReportGenericError, releases lock, restarts unresolved prefetch, retry succeeds
    {
      const h = makeHarness();
      h.editUserInputs({
        reason: 'quoted_higher_price',
        quotedPriceInput: '21000000',
        note: 'Store quoted 21M on chat',
      });
      const hungPostDeferred = createDeferred<Response>();
      let postCalls = 0;
      let getCalls = 0;
      let latePostBodyCancelled = 0;
      let firstPostSignal: AbortSignal | undefined;

      const fetchImpl = (async (_input, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCalls += 1;
          return new Response(
            JSON.stringify({ ok: true, data: { report: null } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        postCalls += 1;
        if (postCalls === 1) {
          firstPostSignal = init?.signal ?? undefined;
          return hungPostDeferred.promise;
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: { status: 'active', report: ACTIVE_REPORT_ROW },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      const firstRun = await runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: 18_000_000,
        action: 'report',
        reason: h.getState().reason,
        quotedPriceInput: h.getState().quotedPriceInput,
        note: h.getState().note,
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        timeoutMs: 25,
        fetchImpl,
      });

      assert.equal(firstPostSignal?.aborted, true);
      assert.equal(h.refs.submittingRef.current, false);
      assert.equal(h.refs.submitAbortRef.current, null);
      assert.equal(h.getState().submitting, false);
      assert.deepEqual(h.getState().feedback, {
        kind: 'error',
        message: 't:baitReportGenericError',
      });
      assert.ok(
        firstRun.restartedPrefetch,
        'timeout with unresolved prefetch must restart existing-only prefetch'
      );
      await firstRun.restartedPrefetch.promise;
      assert.equal(getCalls, 1);
      // User inputs and error feedback preserved
      assert.equal(h.getState().reason, 'quoted_higher_price');
      assert.equal(h.getState().quotedPriceInput, '21000000');
      assert.equal(h.getState().note, 'Store quoted 21M on chat');

      // Late resolution of timed-out POST cancels unread body cleanly
      hungPostDeferred.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        body: {
          cancel: async () => {
            latePostBodyCancelled += 1;
          },
        },
      } as unknown as Response);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(latePostBodyCancelled, 1);

      // Retry works immediately because submittingRef was cleanly released
      const retryRun = await runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: 18_000_000,
        action: 'report',
        reason: h.getState().reason,
        quotedPriceInput: h.getState().quotedPriceInput,
        note: h.getState().note,
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        timeoutMs: 500,
        fetchImpl,
      });

      assert.equal(retryRun.restartedPrefetch, null);
      assert.equal(postCalls, 2);
      assert.equal(h.refs.submittingRef.current, false);
      assert.equal(h.getState().submitting, false);
      assert.equal(h.getState().existing?.status, 'active');
      assert.deepEqual(h.getState().feedback, {
        kind: 'success',
        message: 't:baitReportSubmittedSuccess',
      });
    }

    // Subcase B: Retract POST stalled stream times out -> preserves existing active state, surfaces generic error, retry works
    {
      const h = makeHarness();
      h.refs.prefetchResolvedRef.current = true;
      h.setExisting({
        status: 'active',
        reason: 'quoted_higher_price',
        quoted_price_vnd: 19_500_000,
      });
      const encoder = new TextEncoder();
      const stalledRetract = makeStreamingResponse({
        status: 200,
        chunks: [encoder.encode('{"ok":true,')],
        stallAfterChunks: true,
      });

      await runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: null,
        action: 'retract',
        reason: 'quoted_higher_price',
        quotedPriceInput: '',
        note: '',
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        timeoutMs: 25,
        fetchImpl: (async () =>
          stalledRetract.response as unknown as Response) as typeof fetch,
      });

      assert.ok(stalledRetract.getReaderCancelCalls() >= 1);
      assert.equal(h.refs.submittingRef.current, false);
      assert.equal(h.getState().submitting, false);
      assert.equal(h.getState().existing?.status, 'active');
      assert.deepEqual(h.getState().feedback, {
        kind: 'error',
        message: 't:baitReportGenericError',
      });
    }

    // Subcase C: Unmount abort during in-flight submit returns cleanly with zero error feedback and zero prefetch restart
    {
      const h = makeHarness();
      let getCalls = 0;
      const postPromise = runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: null,
        action: 'report',
        reason: 'messaged_out_of_stock',
        quotedPriceInput: '',
        note: '',
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        timeoutMs: 500,
        fetchImpl: (async (_input, init) => {
          if ((init?.method ?? 'GET') === 'GET') {
            getCalls += 1;
            return new Response(
              JSON.stringify({ ok: true, data: { report: null } }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }
            );
          }
          return new Promise<Response>(() => {});
        }) as typeof fetch,
      });

      // Simulate unmount before timeout fires
      h.refs.mountedRef.current = false;
      h.refs.submitAbortRef.current?.abort();
      h.refs.submitAbortRef.current = null;
      h.refs.submittingRef.current = false;

      const { restartedPrefetch } = await postPromise;
      assert.equal(restartedPrefetch, null);
      assert.equal(getCalls, 0);
      assert.equal(h.getState().feedback, null);
    }

    // Subcase D: Target change abort during in-flight submit drops result silently without error feedback
    {
      const h = makeHarness();
      const postPromise = runBaitReportSubmit({
        refs: h.refs,
        merchantId: MERCHANT_ID,
        productId: PRODUCT_ID,
        listedPriceVnd: null,
        action: 'report',
        reason: 'messaged_out_of_stock',
        quotedPriceInput: '',
        note: '',
        t: h.t,
        setSubmitting: h.setSubmitting,
        setFeedback: h.setFeedback,
        setExisting: h.setExisting,
        setReason: h.setReason,
        setQuotedPriceInput: h.setQuotedPriceInput,
        timeoutMs: 500,
        fetchImpl: (async () =>
          new Promise<Response>(() => {})) as typeof fetch,
      });

      h.refs.targetSeqRef.current += 1;
      h.refs.submitAbortRef.current?.abort();
      h.refs.submitAbortRef.current = null;
      h.refs.submittingRef.current = false;

      const { restartedPrefetch } = await postPromise;
      assert.equal(restartedPrefetch, null);
      assert.equal(h.getState().feedback, null);
    }
  });

  it('clears timeout timers in finally on fast success, network error, external abort, and timeout', async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();

    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const id = originalSetTimeout(
        (...innerArgs: unknown[]) => {
          activeTimers.delete(id);
          fn(...innerArgs);
        },
        ms,
        ...args
      );
      activeTimers.add(id);
      return id;
    }) as typeof setTimeout;

    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) {
        activeTimers.delete(id);
      }
      originalClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      // Fast GET success clears timer
      await executeBaitReportPrefetch({
        merchantId: MERCHANT_ID,
        timeoutMs: 5_000,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, data: { report: null } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch,
      });
      assert.equal(activeTimers.size, 0);

      // Fast POST network error clears timer
      await executeBaitReportSubmit({
        merchantId: MERCHANT_ID,
        action: 'report',
        body: { action: 'report' },
        timeoutMs: 5_000,
        fetchImpl: (async () => {
          throw new TypeError('network down');
        }) as typeof fetch,
      });
      assert.equal(activeTimers.size, 0);

      // External abort clears timer immediately
      const abortCtrl = new AbortController();
      const abortedPromise = executeBaitReportSubmit({
        merchantId: MERCHANT_ID,
        action: 'report',
        body: { action: 'report' },
        signal: abortCtrl.signal,
        timeoutMs: 5_000,
        fetchImpl: (async () =>
          new Promise<Response>(() => {})) as typeof fetch,
      });
      abortCtrl.abort();
      assert.equal(await abortedPromise, null);
      assert.equal(activeTimers.size, 0);

      // Timeout fires and leaves zero active timers
      const timedOutOutcome = await executeBaitReportSubmit({
        merchantId: MERCHANT_ID,
        action: 'report',
        body: { action: 'report' },
        timeoutMs: 15,
        fetchImpl: (async () =>
          new Promise<Response>(() => {})) as typeof fetch,
      });
      assert.deepEqual(timedOutOutcome, {
        kind: 'error',
        messageKey: 'baitReportGenericError',
      });
      assert.equal(activeTimers.size, 0);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });
});

describe('BaitPriceReportModal Wave 150 - source hardening guards and zero UI/copy regressions (DOS/Rate#5402)', () => {
  it('wires readBoundedJsonResponse, bounded timeout constants, clearTimeout cleanup, SSR markup, and zero dashes', () => {
    const source = readFileSync(modalPath, 'utf8');
    const testSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');

    assert.ok(
      MAX_BAIT_REPORT_RESPONSE_BYTES >= 16_384 &&
        MAX_BAIT_REPORT_RESPONSE_BYTES <= 262_144
    );
    assert.ok(
      BAIT_REPORT_PREFETCH_TIMEOUT_MS >= 1_000 &&
        BAIT_REPORT_PREFETCH_TIMEOUT_MS <= 60_000
    );
    assert.ok(
      BAIT_REPORT_SUBMIT_TIMEOUT_MS >= 1_000 &&
        BAIT_REPORT_SUBMIT_TIMEOUT_MS <= 60_000
    );

    assert.match(source, /\breadBoundedJsonResponse\b/);
    assert.doesNotMatch(
      source,
      /\bawait\s+res\.json\s*\(/,
      'BaitPriceReportModal.tsx must not call raw unbounded await res.json()'
    );
    assert.match(source, /\bclearTimeout\s*\(/);
    assert.match(source, /\bHAS_CONTROL_CHAR_RE\b/);
    assert.match(source, /\bHAS_LONE_SURROGATE_RE\b/);

    for (const [label, content] of [
      ['BaitPriceReportModal.tsx', source],
      ['bait-price-report-modal-wave150.test.ts', testSource],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }

    const html = renderToStaticMarkup(
      React.createElement(BaitPriceReportDialog, {
        merchantId: MERCHANT_ID,
        merchantName: 'Alpha Mobile',
        messages: baitReportEn,
        onClose: () => {},
      })
    );
    assert.match(html, /data-testid="bait-report-modal"/);
    assert.match(html, /data-testid="bait-report-submit-btn"/);
  });
});
