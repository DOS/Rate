import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_INGEST_RESPONSE_BYTES,
  outcomeFromJobState,
  parseQuarantineIngestResponse,
  readBoundedJsonResponse,
  submitCommunityQuarantine,
  type QuarantineIngestPayload,
  type SubmitResult,
} from '../CommunityQuarantineSubmitForm';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const formSourcePath = path.resolve(
  testDir,
  '../CommunityQuarantineSubmitForm.tsx'
);

const SAMPLE_PAYLOAD: QuarantineIngestPayload = {
  url: 'https://shopee.vn/product-i.123.456',
  title: 'Sample Smartphone 256GB',
  price: 15_990_000,
  originalPrice: 18_990_000,
  selectedVariant: '256GB Black',
  userConsentOptIn: true,
};

const FAILED_RESULT: SubmitResult = {
  accepted: false,
  outcome: 'failed',
  jobId: null,
};

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(
  keys: readonly string[],
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error(`hostile getter: ${key}`);
      },
    });
  }
  return obj;
}

describe('CommunityQuarantineSubmitForm Wave 142 - synchronous inFlightRef lock', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('blocks rapid double-submit without aborting the first POST or sending duplicate mutations', async () => {
    const submitAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const inFlightRef = { current: false };
    const results: SubmitResult[] = [];
    let cleared = 0;
    let fetchCalls = 0;
    let firstSignal: AbortSignal | undefined;
    let resolveFirstFetch!: (res: Response) => void;

    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      fetchCalls += 1;
      firstSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFirstFetch = resolve;
      });
    }) as typeof fetch;

    const p1 = submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => true,
        onResult: (r) => results.push(r),
        onClearSubmitting: () => {
          cleared += 1;
        },
      },
      inFlightRef
    );

    assert.equal(inFlightRef.current, true);
    assert.equal(fetchCalls, 1);
    assert.equal(firstSignal?.aborted, false);

    // Second submit while first is in flight must return immediately.
    await submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => true,
        onResult: (r) => results.push(r),
        onClearSubmitting: () => {
          cleared += 1;
        },
      },
      inFlightRef
    );

    assert.equal(fetchCalls, 1);
    assert.equal(firstSignal?.aborted, false);
    assert.equal(inFlightRef.current, true);
    assert.equal(cleared, 0);
    assert.equal(results.length, 0);

    resolveFirstFetch(
      new Response(
        JSON.stringify({
          ok: true,
          data: { accepted: true, jobState: 'queued', jobId: 'job-first' },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      )
    );
    await p1;

    assert.equal(inFlightRef.current, false);
    assert.equal(submitAbortRef.current, null);
    assert.equal(cleared, 1);
    assert.deepEqual(results, [
      { accepted: true, outcome: 'accepted', jobId: 'job-first' },
    ]);

    // After release, a subsequent submit proceeds normally.
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          ok: true,
          data: { accepted: true, jobState: 'queued', jobId: 'job-second' },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    }) as typeof fetch;

    await submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => true,
        onResult: (r) => results.push(r),
        onClearSubmitting: () => {
          cleared += 1;
        },
      },
      inFlightRef
    );

    assert.equal(fetchCalls, 2);
    assert.equal(inFlightRef.current, false);
    assert.equal(cleared, 2);
    assert.deepEqual(results[1], {
      accepted: true,
      outcome: 'accepted',
      jobId: 'job-second',
    });
  });

  test('releases inFlightRef in finally when fetch rejects or throws synchronously', async () => {
    const submitAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const inFlightRef = { current: false };
    const results: SubmitResult[] = [];
    let cleared = 0;

    globalThis.fetch = (() => {
      throw new Error('sync fetch failure');
    }) as typeof fetch;

    await submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => true,
        onResult: (r) => results.push(r),
        onClearSubmitting: () => {
          cleared += 1;
        },
      },
      inFlightRef
    );

    assert.equal(inFlightRef.current, false);
    assert.equal(submitAbortRef.current, null);
    assert.equal(cleared, 1);
    assert.deepEqual(results, [FAILED_RESULT]);
  });

  test('superseded request never releases newer owner lock or invokes onClearSubmitting', async () => {
    const submitAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const inFlightRef = { current: false };
    const events: string[] = [];
    let resolveFirst!: (res: Response) => void;
    let resolveSecond!: (res: Response) => void;
    let call = 0;

    globalThis.fetch = (() => {
      call += 1;
      if (call === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        resolveSecond = resolve;
      });
    }) as typeof fetch;

    const p1 = submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => true,
        onResult: (r) => events.push(`r1:${r.outcome}`),
        onClearSubmitting: () => events.push('clear1'),
      },
      inFlightRef
    );

    // Simulate an external reset that allows a second owner to claim submitAbortRef + inFlightRef.
    inFlightRef.current = false;
    const p2 = submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => true,
        onResult: (r) => events.push(`r2:${r.outcome}:${r.jobId}`),
        onClearSubmitting: () => events.push('clear2'),
      },
      inFlightRef
    );

    let firstBodyCancelled = false;
    resolveFirst({
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          firstBodyCancelled = true;
          return Promise.resolve();
        },
      },
      text: async () => '{"ok":true,"data":{"accepted":true,"jobId":"stale"}}',
    } as unknown as Response);

    await p1;

    // Stale p1 must leave p2's lock and controller intact and never call clear1.
    assert.equal(firstBodyCancelled, true);
    assert.equal(inFlightRef.current, true);
    assert.ok(submitAbortRef.current !== null);
    assert.deepEqual(events, []);

    resolveSecond(
      new Response(
        JSON.stringify({
          ok: true,
          data: { accepted: true, jobState: 'queued', jobId: 'fresh-2' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    await p2;

    assert.equal(inFlightRef.current, false);
    assert.equal(submitAbortRef.current, null);
    assert.deepEqual(events, ['r2:accepted:fresh-2', 'clear2']);
  });

  test('does not fire fetch or acquire lock when already unmounted at entry', async () => {
    const submitAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const inFlightRef = { current: false };
    let fetchCalls = 0;
    let resultCalls = 0;
    let clearCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    await submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => false,
        onResult: () => {
          resultCalls += 1;
        },
        onClearSubmitting: () => {
          clearCalls += 1;
        },
      },
      inFlightRef
    );

    assert.equal(fetchCalls, 0);
    assert.equal(inFlightRef.current, false);
    assert.equal(submitAbortRef.current, null);
    assert.equal(resultCalls, 0);
    assert.equal(clearCalls, 0);
  });

  test('unmount while fetch is hung unblocks cleanly, cancels late response, and never calls onClearSubmitting', async () => {
    const submitAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const inFlightRef = { current: false };
    let mounted = true;
    let resultCalls = 0;
    let clearCalls = 0;
    let resolveLateFetch!: (res: Response) => void;

    // Fetch ignores AbortSignal and only resolves after unmount.
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveLateFetch = resolve;
      })) as typeof fetch;

    const pending = submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => mounted,
        onResult: () => {
          resultCalls += 1;
        },
        onClearSubmitting: () => {
          clearCalls += 1;
        },
      },
      inFlightRef
    );

    mounted = false;
    submitAbortRef.current?.abort();
    submitAbortRef.current = null;

    await pending;
    assert.equal(inFlightRef.current, false);
    assert.equal(resultCalls, 0);
    assert.equal(clearCalls, 0);

    let lateCancelled = false;
    resolveLateFetch({
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          lateCancelled = true;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(lateCancelled, true);
    assert.equal(resultCalls, 0);
    assert.equal(clearCalls, 0);
  });

  test('backward-compatible 3-argument caller supersedes stale request cleanly', async () => {
    const submitAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const events: string[] = [];
    let resolveFirst!: (res: Response) => void;
    let call = 0;

    globalThis.fetch = (() => {
      call += 1;
      if (call === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            data: { accepted: true, jobState: 'queued', jobId: 'second' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
    }) as typeof fetch;

    const p1 = submitCommunityQuarantine(SAMPLE_PAYLOAD, submitAbortRef, {
      isMounted: () => true,
      onResult: (r) => events.push(`r1:${r.jobId}`),
      onClearSubmitting: () => events.push('clear1'),
    });

    const p2 = submitCommunityQuarantine(SAMPLE_PAYLOAD, submitAbortRef, {
      isMounted: () => true,
      onResult: (r) => events.push(`r2:${r.jobId}`),
      onClearSubmitting: () => events.push('clear2'),
    });

    resolveFirst(
      new Response(
        JSON.stringify({
          ok: true,
          data: { accepted: true, jobState: 'queued', jobId: 'first' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    await Promise.all([p1, p2]);
    assert.deepEqual(events, ['r2:second', 'clear2']);
    assert.equal(submitAbortRef.current, null);
  });
});

describe('CommunityQuarantineSubmitForm Wave 142 - 204/205 and hostile responses', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('HTTP 204 and 205 cancel unread body and fail closed without reading body', async () => {
    for (const status of [204, 205] as const) {
      let bodyCancelled = false;
      let getReaderCalled = false;
      let textCalled = false;
      let jsonCalled = false;
      const results: SubmitResult[] = [];
      let cleared = 0;

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status,
          type: 'basic',
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            cancel: () => {
              bodyCancelled = true;
              return Promise.resolve();
            },
            getReader: () => {
              getReaderCalled = true;
              throw new Error('must not read 204/205 body');
            },
          },
          text: async () => {
            textCalled = true;
            return '{"ok":true,"data":{"accepted":true}}';
          },
          json: async () => {
            jsonCalled = true;
            return { ok: true, data: { accepted: true } };
          },
        }) as unknown as Response) as typeof fetch;

      await submitCommunityQuarantine(
        SAMPLE_PAYLOAD,
        { current: null },
        {
          isMounted: () => true,
          onResult: (r) => results.push(r),
          onClearSubmitting: () => {
            cleared += 1;
          },
        }
      );

      assert.equal(bodyCancelled, true, `status ${status} must cancel body`);
      assert.equal(getReaderCalled, false, `status ${status} must not stream`);
      assert.equal(textCalled, false, `status ${status} must not call text()`);
      assert.equal(jsonCalled, false, `status ${status} must not call json()`);
      assert.equal(cleared, 1);
      assert.deepEqual(results, [FAILED_RESULT]);
    }

    // Real Response(null, { status: 204 }) also fails closed cleanly.
    const realResults: SubmitResult[] = [];
    globalThis.fetch = (async () =>
      new Response(null, { status: 204 })) as typeof fetch;
    await submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      { current: null },
      {
        isMounted: () => true,
        onResult: (r) => realResults.push(r),
        onClearSubmitting: () => {},
      }
    );
    assert.deepEqual(realResults, [FAILED_RESULT]);
  });

  test('fails closed on null, primitive, and revoked Proxy fetch returns', async () => {
    const hostileResponses: unknown[] = [
      null,
      undefined,
      'ok',
      200,
      true,
      Symbol('res'),
      makeRevokedProxy({ ok: true, status: 200 }),
    ];

    for (const hostile of hostileResponses) {
      const results: SubmitResult[] = [];
      let cleared = 0;
      globalThis.fetch = (async () => hostile as Response) as typeof fetch;

      await submitCommunityQuarantine(
        SAMPLE_PAYLOAD,
        { current: null },
        {
          isMounted: () => true,
          onResult: (r) => results.push(r),
          onClearSubmitting: () => {
            cleared += 1;
          },
        }
      );

      assert.equal(cleared, 1);
      assert.deepEqual(results, [FAILED_RESULT]);
    }
  });

  test('fails closed and cancels body on throwing res.ok, res.status, or res.type getters', async () => {
    for (const prop of ['ok', 'status', 'type'] as const) {
      let bodyCancelled = false;
      const results: SubmitResult[] = [];
      const base: Record<string, unknown> = {
        ok: true,
        status: 200,
        type: 'basic',
        body: {
          cancel: () => {
            bodyCancelled = true;
            return Promise.resolve();
          },
        },
      };
      delete base[prop];
      const hostile = makeThrowingGetterObject([prop], base);

      globalThis.fetch = (async () =>
        hostile as unknown as Response) as typeof fetch;

      await submitCommunityQuarantine(
        SAMPLE_PAYLOAD,
        { current: null },
        {
          isMounted: () => true,
          onResult: (r) => results.push(r),
          onClearSubmitting: () => {},
        }
      );

      assert.equal(bodyCancelled, true, `throwing ${prop} must cancel body`);
      assert.deepEqual(results, [FAILED_RESULT]);
    }
  });

  test('rejects opaque, opaqueredirect, error, and invalid res.type values without reading body', async () => {
    for (const badType of [
      'opaque',
      'opaqueredirect',
      'error',
      'OPAQUE',
      '',
      123,
    ]) {
      let bodyCancelled = false;
      let textCalled = false;
      const results: SubmitResult[] = [];

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          type: badType,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            cancel: () => {
              bodyCancelled = true;
              return Promise.resolve();
            },
          },
          text: async () => {
            textCalled = true;
            return '{"ok":true,"data":{"accepted":true}}';
          },
        }) as unknown as Response) as typeof fetch;

      await submitCommunityQuarantine(
        SAMPLE_PAYLOAD,
        { current: null },
        {
          isMounted: () => true,
          onResult: (r) => results.push(r),
          onClearSubmitting: () => {},
        }
      );

      assert.equal(bodyCancelled, true, `bad res.type=${String(badType)}`);
      assert.equal(textCalled, false);
      assert.deepEqual(results, [FAILED_RESULT]);
    }
  });

  test('rejects inconsistent ok/status combinations and out-of-range statuses', async () => {
    const cases: Array<Record<string, unknown>> = [
      { ok: true, status: 302 },
      { ok: true, status: 500 },
      { ok: true, status: 101 },
      { ok: true, status: 0 },
      { ok: true, status: 600 },
      { ok: true, status: 200.5 },
      { ok: true, status: Number.NaN },
      { ok: true, status: '200' },
      { ok: 'true', status: 200 },
    ];

    for (const badRes of cases) {
      let bodyCancelled = false;
      const results: SubmitResult[] = [];
      globalThis.fetch = (async () =>
        ({
          ...badRes,
          body: {
            cancel: () => {
              bodyCancelled = true;
              return Promise.resolve();
            },
          },
        }) as unknown as Response) as typeof fetch;

      await submitCommunityQuarantine(
        SAMPLE_PAYLOAD,
        { current: null },
        {
          isMounted: () => true,
          onResult: (r) => results.push(r),
          onClearSubmitting: () => {},
        }
      );

      assert.equal(bodyCancelled, true);
      assert.deepEqual(results, [FAILED_RESULT]);
    }
  });
});

describe('CommunityQuarantineSubmitForm Wave 142 - bounded streaming readBoundedJsonResponse', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('streams multi-chunk UTF-8 JSON within 64 KB budget without invoking res.text()', async () => {
    const encoder = new TextEncoder();
    const payloadJson = JSON.stringify({
      ok: true,
      data: {
        accepted: true,
        jobState: 'queued',
        jobId: 'job-vietnamese-tieng-viet',
        note: 'Dien thoai chinh hang',
      },
    });
    const fullBytes = encoder.encode(payloadJson);
    const mid = Math.floor(fullBytes.byteLength / 2);
    const chunks = [fullBytes.slice(0, mid), fullBytes.slice(mid)];
    let chunkIdx = 0;
    let textCalled = false;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkIdx < chunks.length) {
          controller.enqueue(chunks[chunkIdx++]!);
        } else {
          controller.close();
        }
      },
    });

    const mockRes = {
      ok: true,
      status: 200,
      headers: new Headers({
        'content-type': 'application/json; charset=utf-8',
      }),
      body: stream,
      text: async () => {
        textCalled = true;
        throw new Error(
          'must not buffer via res.text() when body.getReader exists'
        );
      },
    } as unknown as Response;

    const parsed = await readBoundedJsonResponse(mockRes);
    assert.equal(textCalled, false);
    assert.deepEqual(parseQuarantineIngestResponse(parsed), {
      accepted: true,
      outcome: 'accepted',
      jobId: 'job-vietnamese-tieng-viet',
    });
  });

  test('cancels reader immediately upon exceeding 64 KB UTF-8 byte budget without pulling extra chunks', async () => {
    let reads = 0;
    let readerCancelled = false;
    let lockReleased = false;
    let textCalled = false;
    const chunk32k = new Uint8Array(32_768).fill(0x61); // 'a'
    const chunk1Byte = new Uint8Array(1).fill(0x61);

    const mockRes = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader: () => ({
          read: async () => {
            reads += 1;
            if (reads === 1) return { done: false, value: chunk32k };
            if (reads === 2) return { done: false, value: chunk32k };
            if (reads === 3) return { done: false, value: chunk1Byte };
            throw new Error('must not read beyond breaching chunk');
          },
          cancel: () => {
            readerCancelled = true;
            return Promise.resolve();
          },
          releaseLock: () => {
            lockReleased = true;
          },
        }),
      },
      text: async () => {
        textCalled = true;
        return '{}';
      },
    } as unknown as Response;

    const parsed = await readBoundedJsonResponse(mockRes);
    assert.equal(parsed, null);
    assert.equal(reads, 3);
    assert.equal(readerCancelled, true);
    assert.equal(lockReleased, true);
    assert.equal(textCalled, false);
  });

  test('accepts exact 65536-byte streaming JSON and rejects 65537-byte multi-byte UTF-8 text fallback', async () => {
    const prefix = '{"ok":true,"data":{"accepted":true,"jobId":"j"},"p":"';
    const suffix = '"}';
    const exactPadLen =
      MAX_INGEST_RESPONSE_BYTES - prefix.length - suffix.length;
    const exactJson = `${prefix}${'a'.repeat(exactPadLen)}${suffix}`;
    assert.equal(
      new TextEncoder().encode(exactJson).byteLength,
      MAX_INGEST_RESPONSE_BYTES
    );

    const exactRes = new Response(exactJson, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const exactParsed = await readBoundedJsonResponse(exactRes);
    assert.deepEqual(parseQuarantineIngestResponse(exactParsed), {
      accepted: true,
      outcome: 'accepted',
      jobId: 'j',
    });

    // Multi-byte UTF-8 text fallback: 25,000 3-byte chars = 75,000 UTF-8 bytes > 65,536
    // even though rawText.length (25,060) is below 65,536!
    const multiByteRes = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => `{"ok":true,"p":"${'\u20ac'.repeat(25_000)}"}`,
    } as unknown as Response;
    assert.equal(await readBoundedJsonResponse(multiByteRes), null);
  });

  test('aborts stalled ReadableStream mid-read on unmount and never invokes callbacks', async () => {
    let readerCancelled = false;
    let mounted = true;
    const results: SubmitResult[] = [];
    let cleared = 0;
    const submitAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const inFlightRef = { current: false };

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          getReader: () => ({
            read: () => new Promise(() => {}),
            cancel: () => {
              readerCancelled = true;
              return Promise.resolve();
            },
            releaseLock: () => {},
          }),
        },
      }) as unknown as Response) as typeof fetch;

    const pending = submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => mounted,
        onResult: (r) => results.push(r),
        onClearSubmitting: () => {
          cleared += 1;
        },
      },
      inFlightRef
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    mounted = false;
    submitAbortRef.current?.abort();
    submitAbortRef.current = null;
    await pending;

    assert.equal(readerCancelled, true);
    assert.equal(inFlightRef.current, false);
    assert.deepEqual(results, []);
    assert.equal(cleared, 0);
  });

  test('guards throwing res.body, res.text, res.json, and res.headers getters and preserves mock text/json fallbacks', async () => {
    for (const prop of ['body', 'text', 'json', 'headers'] as const) {
      const base: Record<string, unknown> = {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: null,
        text: async () => '{"ok":true,"data":{"accepted":true,"jobId":"ok"}}',
        json: async () => ({ ok: true, data: { accepted: true, jobId: 'ok' } }),
      };
      delete base[prop];
      const hostile = makeThrowingGetterObject([prop], base);
      assert.equal(
        await readBoundedJsonResponse(hostile as unknown as Response),
        null,
        `throwing ${prop} getter must fail closed`
      );
    }

    // Throwing body.getReader getter also fails closed.
    let readerHostileCancelled = false;
    const readerHostile = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: makeThrowingGetterObject(['getReader'], {
        cancel: () => {
          readerHostileCancelled = true;
          return Promise.resolve();
        },
      }),
    } as unknown as Response;
    assert.equal(await readBoundedJsonResponse(readerHostile), null);
    assert.equal(readerHostileCancelled, true);

    // Mock Response with json() fallback only (no body, no text) works cleanly.
    const jsonOnlyMock = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/problem+json' }),
      json: async () => ({
        ok: true,
        data: { accepted: true, jobState: 'queued', jobId: 'json-mock' },
      }),
    } as unknown as Response;
    assert.deepEqual(
      parseQuarantineIngestResponse(
        await readBoundedJsonResponse(jsonOnlyMock)
      ),
      { accepted: true, outcome: 'accepted', jobId: 'json-mock' }
    );
  });

  test('rejects spoofed content-type and hostile content-length headers before reading body', async () => {
    const badHeaders: Array<Record<string, string>> = [
      { 'content-type': 'text/plain; charset=application/json' },
      { 'content-type': 'application/json, text/html' },
      { 'content-type': '' },
      { 'content-type': `application/json; p=${'x'.repeat(600)}` },
      {
        'content-type': 'application/json',
        'content-length': String(MAX_INGEST_RESPONSE_BYTES + 1),
      },
      { 'content-type': 'application/json', 'content-length': '-1' },
      { 'content-type': 'application/json', 'content-length': '0x20' },
      { 'content-type': 'application/json', 'content-length': '12, 12' },
    ];

    for (const hdrs of badHeaders) {
      let cancelled = false;
      let textCalled = false;
      const res = {
        ok: true,
        status: 200,
        headers: new Headers(hdrs),
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
        text: async () => {
          textCalled = true;
          return '{"ok":true,"data":{"accepted":true}}';
        },
      } as unknown as Response;

      assert.equal(await readBoundedJsonResponse(res), null);
      assert.equal(cancelled, true);
      assert.equal(textCalled, false);
    }
  });
});

describe('CommunityQuarantineSubmitForm Wave 142 - parseQuarantineIngestResponse and callback safety', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('maps non-plain, __proto__-polluted, ok:false, and non-string jobState envelopes cleanly to failed', () => {
    const throwingToString = {
      toString() {
        throw new Error('boom toString');
      },
    };
    const protoEnvelope = JSON.parse(
      '{"__proto__":{},"ok":true,"data":{"accepted":true,"jobId":"x"}}'
    ) as unknown;
    const protoData = JSON.parse(
      '{"ok":true,"data":{"__proto__":{},"accepted":true,"jobId":"x"}}'
    ) as unknown;

    const hostileEnvelopes: unknown[] = [
      [],
      new Date(),
      new Map(),
      protoEnvelope,
      protoData,
      {
        ok: false,
        data: { accepted: true, jobState: Symbol('s'), jobId: 'j1' },
      },
      {
        ok: false,
        data: { accepted: false, jobState: throwingToString, jobId: 'j2' },
      },
      {
        ok: true,
        data: { accepted: false, jobState: Symbol('bad'), jobId: 'j3' },
      },
      {
        ok: true,
        data: { accepted: false, jobState: 42, jobId: 'j4' },
      },
      {
        ok: true,
        data: { accepted: false, jobState: throwingToString, jobId: 'j5' },
      },
      {
        ok: true,
        data: { accepted: true, jobState: 'quarantined_dry_run', jobId: 'j6' },
      },
    ];

    for (const env of hostileEnvelopes) {
      assert.deepEqual(parseQuarantineIngestResponse(env), FAILED_RESULT);
    }

    assert.equal(
      outcomeFromJobState(Symbol('x') as unknown as string),
      'failed'
    );
    assert.equal(
      outcomeFromJobState(throwingToString as unknown as string),
      'failed'
    );
    assert.equal(
      outcomeFromJobState(makeRevokedProxy({}) as unknown as string),
      'failed'
    );
  });

  test('throwing onResult does not double-deliver and still releases lock; unmount inside onResult suppresses onClearSubmitting', async () => {
    const submitAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const inFlightRef = { current: false };
    let onResultCalls = 0;
    let clearCalls = 0;

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: { accepted: true, jobState: 'queued', jobId: 'job-throw' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    await submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => true,
        onResult: () => {
          onResultCalls += 1;
          throw new Error('consumer render error');
        },
        onClearSubmitting: () => {
          clearCalls += 1;
        },
      },
      inFlightRef
    );

    assert.equal(onResultCalls, 1);
    assert.equal(clearCalls, 1);
    assert.equal(inFlightRef.current, false);
    assert.equal(submitAbortRef.current, null);

    // Unmount triggered inside onResult must prevent onClearSubmitting.
    let mounted = true;
    let clearAfterUnmount = 0;
    await submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => mounted,
        onResult: () => {
          mounted = false;
        },
        onClearSubmitting: () => {
          clearAfterUnmount += 1;
        },
      },
      inFlightRef
    );
    assert.equal(clearAfterUnmount, 0);
    assert.equal(inFlightRef.current, false);

    // Throwing isMounted fails closed without invoking callbacks.
    let badMountedResults = 0;
    let badMountedClears = 0;
    await submitCommunityQuarantine(
      SAMPLE_PAYLOAD,
      submitAbortRef,
      {
        isMounted: () => {
          throw new Error('isMounted boom');
        },
        onResult: () => {
          badMountedResults += 1;
        },
        onClearSubmitting: () => {
          badMountedClears += 1;
        },
      },
      inFlightRef
    );
    assert.equal(badMountedResults, 0);
    assert.equal(badMountedClears, 0);
    assert.equal(inFlightRef.current, false);
  });
});

describe('CommunityQuarantineSubmitForm Wave 142 - source wiring and ASCII hygiene', () => {
  test('wires inFlightRef lock in component, releases on unmount, and keeps zero em/en-dashes', () => {
    const source = fs.readFileSync(formSourcePath, 'utf8');
    assert.match(source, /inFlightRef\s*=\s*useRef\(false\)/);
    assert.match(source, /inFlightRef\.current\s*=\s*false/);
    assert.match(source, /if\s*\([^)]*inFlightRef\.current/);
    assert.doesNotMatch(source, /[\u2013\u2014]/);

    const selfSource = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
    assert.doesNotMatch(selfSource, /[\u2013\u2014]/);
  });
});
