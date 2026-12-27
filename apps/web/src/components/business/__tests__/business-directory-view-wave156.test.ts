import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import {
  BUSINESS_DIRECTORY_FETCH_TIMEOUT_MS,
  MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES,
  buildBusinessDirectoryApiUrl,
  parseBusinessDirectoryEnvelope,
  requestBusinessDirectory,
  runBusinessDirectoryFetch,
  type BusinessDirectoryFetchControllerState,
} from '../BusinessDirectoryView';

const here = dirname(fileURLToPath(import.meta.url));
const componentSourcePath = join(here, '..', 'BusinessDirectoryView.tsx');

const SAMPLE_BUSINESS: PublicBusinessProfile = {
  id: '11111111-1111-4111-8111-111111115481',
  slug: 'cellphones-com-vn',
  name: 'CellphoneS Vietnam',
  legal_name: 'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor', 'service_provider'],
  country_code: 'VN',
  website_url: 'https://cellphones.com.vn',
  primary_domain: 'cellphones.com.vn',
  additional_domains: ['cellphones.vn'],
  logo_url: null,
  description: 'Authorized electronics retailer and warranty network.',
  verification_status: 'verified',
  domain_verified_at: '2026-12-01T00:00:00.000Z',
  verified_at: '2026-12-01T00:00:00.000Z',
  approved_listing_count: 14,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
};

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createStreamingResponse(
  chunks: readonly Uint8Array[],
  options?: {
    readonly status?: number;
    readonly headers?: Record<string, string>;
    readonly onCancel?: () => void;
    readonly hangAfterChunk?: number;
  }
): Response {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (
        options?.hangAfterChunk !== undefined &&
        index >= options.hangAfterChunk
      ) {
        return;
      }
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      options?.onCancel?.();
    },
  });
  return new Response(stream, {
    status: options?.status ?? 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(options?.headers ?? {}),
    },
  });
}

function createSyntheticJsonResponse(
  payloadOrImpl: unknown,
  options?: {
    readonly status?: number;
    readonly ok?: unknown;
    readonly type?: unknown;
    readonly contentType?: string | null;
    readonly contentLength?: string | null;
    readonly bodyUsed?: boolean;
    readonly onCancel?: () => void;
    readonly omitBody?: boolean;
  }
): Response {
  const headersMap = new Map<string, string | null>([
    [
      'content-type',
      options?.contentType !== undefined
        ? options.contentType
        : 'application/json; charset=utf-8',
    ],
    [
      'content-length',
      options?.contentLength !== undefined ? options.contentLength : null,
    ],
  ]);

  const res: Record<string, unknown> = {
    ok: options?.ok !== undefined ? options.ok : true,
    status: options?.status !== undefined ? options.status : 200,
    headers: {
      get: (name: string) => headersMap.get(name.toLowerCase()) ?? null,
    },
    json:
      typeof payloadOrImpl === 'function'
        ? payloadOrImpl
        : async () => payloadOrImpl,
  };

  if (options?.type !== undefined) {
    res.type = options.type;
  }
  if (options?.bodyUsed !== undefined) {
    res.bodyUsed = options.bodyUsed;
  }
  if (!options?.omitBody) {
    res.body = {
      cancel: () => {
        options?.onCancel?.();
        return Promise.resolve();
      },
    };
  }

  return res as unknown as Response;
}

describe('BusinessDirectoryView Wave 156 constants and URL limit sanitization (DOS/Rate#5481)', () => {
  it('exports exact bounded response size and fetch timeout constants', () => {
    assert.equal(MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES, 256 * 1024);
    assert.equal(BUSINESS_DIRECTORY_FETCH_TIMEOUT_MS, 10_000);
  });

  it('sanitizes finite integer limits in buildBusinessDirectoryApiUrl', () => {
    const cases: ReadonlyArray<[number | undefined, string]> = [
      [undefined, '36'],
      [1, '1'],
      [24, '24'],
      [36, '36'],
      [500, '500'],
      [12.9, '12'],
      [99999, '500'],
      [0, '36'],
      [-0, '36'],
      [-5, '36'],
      [0.5, '36'],
      [Number.NaN, '36'],
      [Number.POSITIVE_INFINITY, '36'],
      [Number.NEGATIVE_INFINITY, '36'],
      ['24' as unknown as number, '36'],
      [null as unknown as number, '36'],
    ];

    for (const [rawLimit, expected] of cases) {
      const url = new URL(
        buildBusinessDirectoryApiUrl(
          'cellphones',
          'seller_distributor',
          rawLimit
        ),
        'https://rate.vn'
      );
      assert.equal(
        url.searchParams.get('limit'),
        expected,
        `limit=${String(rawLimit)} must serialize to ${expected}`
      );
      assert.equal(url.searchParams.get('q'), 'cellphones');
      assert.deepEqual(url.searchParams.getAll('role'), [
        'seller',
        'distributor',
      ]);
    }
  });
});

describe('BusinessDirectoryView Wave 156 bounded UTF-8 JSON reading (DOS/Rate#5481)', () => {
  it('reads valid streaming Response bodies within 256 KiB via readBoundedJsonResponse', async () => {
    const encoder = new TextEncoder();
    const json = JSON.stringify({
      ok: true,
      data: {
        businesses: [SAMPLE_BUSINESS],
        total: 1,
      },
    });
    const encoded = encoder.encode(json);
    const midpoint = Math.floor(encoded.byteLength / 2);

    const result = await requestBusinessDirectory(
      'cellphones',
      'all',
      36,
      undefined,
      async () =>
        createStreamingResponse([
          encoded.slice(0, midpoint),
          encoded.slice(midpoint),
        ])
    );

    assert.deepEqual(result, {
      ok: true,
      businesses: [SAMPLE_BUSINESS],
      total: 1,
    });
  });

  it('rejects streaming responses exceeding 256 KiB UTF-8 and cancels the stream reader', async () => {
    const encoder = new TextEncoder();
    let cancelCount = 0;
    const filler = 'ế'.repeat(110_000); // 3 bytes per char = 330,000 bytes > 256 KiB (multiple unread chunks remain)
    const payload = JSON.stringify({
      ok: true,
      data: {
        businesses: [{ ...SAMPLE_BUSINESS, description: filler }],
        total: 1,
      },
    });
    const encoded = encoder.encode(payload);
    assert.ok(encoded.byteLength > MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES);

    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < encoded.byteLength; offset += 32 * 1024) {
      chunks.push(encoded.slice(offset, offset + 32 * 1024));
    }

    const result = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createStreamingResponse(chunks, {
          onCancel: () => {
            cancelCount += 1;
          },
        })
    );

    assert.deepEqual(result, { ok: false });
    await Promise.resolve();
    assert.equal(cancelCount, 1);
  });

  it('enforces strict Content-Length pre-check before reading body and cancels unread bodies', async () => {
    const badContentLengths: ReadonlyArray<[string, string]> = [
      ['exceeds 256 KiB', String(MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES + 1)],
      ['negative', '-1'],
      ['hex', '0x100'],
      ['scientific', '1e3'],
      ['fractional', '12.5'],
      ['comma-joined', '100, 100'],
      ['garbage', 'abc'],
      ['control char', '100\r\nX-Injected: 1'],
      ['lone surrogate', '100\uD800'],
      ['overlong', '9'.repeat(65)],
    ];

    for (const [label, contentLength] of badContentLengths) {
      let cancelCount = 0;
      let jsonCalls = 0;
      const result = await requestBusinessDirectory(
        '',
        'all',
        36,
        undefined,
        async () =>
          createSyntheticJsonResponse(
            async () => {
              jsonCalls += 1;
              return { ok: true, data: { businesses: [], total: 0 } };
            },
            {
              contentLength,
              onCancel: () => {
                cancelCount += 1;
              },
            }
          )
      );

      assert.deepEqual(result, { ok: false }, `${label}: must fail closed`);
      assert.equal(cancelCount, 1, `${label}: must cancel unread body`);
      assert.equal(jsonCalls, 0, `${label}: must not read body`);
    }
  });

  it('rejects bodyUsed=true, locked streams, non-object bodies, and non-function getReader', async () => {
    // 1. bodyUsed === true
    let bodyUsedCancel = 0;
    let bodyUsedJsonCalls = 0;
    const bodyUsedRes = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createSyntheticJsonResponse(
          async () => {
            bodyUsedJsonCalls += 1;
            return { ok: true, data: { businesses: [], total: 0 } };
          },
          {
            bodyUsed: true,
            onCancel: () => {
              bodyUsedCancel += 1;
            },
          }
        )
    );
    assert.deepEqual(bodyUsedRes, { ok: false });
    assert.equal(bodyUsedCancel, 1);
    assert.equal(bodyUsedJsonCalls, 0);

    // 2. Locked ReadableStream
    const lockedResponse = new Response(
      JSON.stringify({ ok: true, data: { businesses: [], total: 0 } }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }
    );
    const lockHolder = lockedResponse.body!.getReader();
    try {
      const lockedResult = await requestBusinessDirectory(
        '',
        'all',
        36,
        undefined,
        async () => lockedResponse
      );
      assert.deepEqual(lockedResult, { ok: false });
    } finally {
      lockHolder.releaseLock();
      await lockedResponse.body?.cancel().catch(() => {});
    }

    // 3. Non-object body
    const nonObjectBodyRes = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: 'not-a-stream',
          json: async () => ({ ok: true, data: { businesses: [], total: 0 } }),
        }) as unknown as Response
    );
    assert.deepEqual(nonObjectBodyRes, { ok: false });

    // 4. Non-function getReader
    let badReaderCancel = 0;
    const badReaderRes = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            getReader: 'invalid',
            cancel: () => {
              badReaderCancel += 1;
            },
          },
          json: async () => ({ ok: true, data: { businesses: [], total: 0 } }),
        }) as unknown as Response
    );
    assert.deepEqual(badReaderRes, { ok: false });
    assert.equal(badReaderCancel, 1);
  });

  it('bounds both text() and synthetic json()-only fallbacks without streams', async () => {
    // 1. body: null + text() within limit succeeds
    const validTextResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: async () =>
            JSON.stringify({
              ok: true,
              data: { businesses: [SAMPLE_BUSINESS], total: 1 },
            }),
        }) as unknown as Response
    );
    assert.deepEqual(validTextResult, {
      ok: true,
      businesses: [SAMPLE_BUSINESS],
      total: 1,
    });

    // 2. body: { cancel } + text() exceeding UTF-8 byte cap fails closed
    let oversizedTextCancel = 0;
    const oversizedTextResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            cancel: () => {
              oversizedTextCancel += 1;
            },
          },
          text: async () =>
            JSON.stringify({
              ok: true,
              data: {
                businesses: [
                  { ...SAMPLE_BUSINESS, description: 'đ'.repeat(150_000) },
                ],
                total: 1,
              },
            }),
        }) as unknown as Response
    );
    assert.deepEqual(oversizedTextResult, { ok: false });
    assert.equal(oversizedTextCancel, 1);

    // 3. Synthetic json()-only fallback without body succeeds within cap
    const validSynthetic = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createSyntheticJsonResponse(
          {
            ok: true,
            data: { businesses: [SAMPLE_BUSINESS], total: 1 },
          },
          { omitBody: true }
        )
    );
    assert.deepEqual(validSynthetic, {
      ok: true,
      businesses: [SAMPLE_BUSINESS],
      total: 1,
    });

    // 4. Synthetic json()-only fallback rejects oversized payload, circular ref, and deep nesting
    let oversizedSyntheticCancel = 0;
    const oversizedSynthetic = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createSyntheticJsonResponse(
          {
            ok: true,
            data: {
              businesses: [
                {
                  ...SAMPLE_BUSINESS,
                  description: 'a'.repeat(
                    MAX_BUSINESS_DIRECTORY_RESPONSE_BYTES
                  ),
                },
              ],
              total: 1,
            },
          },
          {
            onCancel: () => {
              oversizedSyntheticCancel += 1;
            },
          }
        )
    );
    assert.deepEqual(oversizedSynthetic, { ok: false });
    assert.equal(oversizedSyntheticCancel, 1);

    const cyclic: Record<string, unknown> = {
      ok: true,
      data: { businesses: [], total: 0 },
    };
    cyclic.self = cyclic;
    const cyclicResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () => createSyntheticJsonResponse(cyclic)
    );
    assert.deepEqual(cyclicResult, { ok: false });

    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i += 1) {
      deep = { child: deep };
    }
    const deepResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () =>
        createSyntheticJsonResponse({
          ok: true,
          data: { businesses: [], total: 0 },
          extra: deep,
        })
    );
    assert.deepEqual(deepResult, { ok: false });
  });
});

describe('BusinessDirectoryView Wave 156 linked timeout AbortController & strict Response/fetch guards (DOS/Rate#5481)', () => {
  it('wires a linked AbortController, separates internal timeout from caller abort, and cancels late bodies', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    // 1. Timeout during hanging fetch returns { ok: false } (not aborted), aborts linked signal, cancels late response
    const callerController = new AbortController();
    const pendingFetch = createDeferred<Response>();
    let passedSignal: AbortSignal | undefined;
    let lateCancelCount = 0;

    const timeoutPromise = requestBusinessDirectory(
      'cellphones',
      'all',
      36,
      callerController.signal,
      async (_input, init) => {
        passedSignal = init?.signal ?? undefined;
        return pendingFetch.promise;
      },
      250
    );

    await Promise.resolve();
    assert.ok(passedSignal instanceof AbortSignal);
    assert.notEqual(passedSignal, callerController.signal);
    assert.equal(passedSignal.aborted, false);

    t.mock.timers.tick(250);
    const timeoutResult = await timeoutPromise;
    assert.deepEqual(timeoutResult, { ok: false });
    assert.equal(passedSignal.aborted, true);
    assert.equal(callerController.signal.aborted, false);

    // Late-resolving fetch response body must still be cancelled once
    pendingFetch.resolve(
      createSyntheticJsonResponse(
        { ok: true, data: { businesses: [], total: 0 } },
        {
          onCancel: () => {
            lateCancelCount += 1;
          },
        }
      )
    );
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(lateCancelCount, 1);

    // 2. Timeout during stalled streaming body read cancels stream and returns { ok: false }
    let stalledStreamCancelled = 0;
    const encoder = new TextEncoder();
    const stalledReadPromise = requestBusinessDirectory(
      'vinfast',
      'all',
      36,
      undefined,
      async () =>
        createStreamingResponse([encoder.encode('{"ok":true,')], {
          hangAfterChunk: 1,
          onCancel: () => {
            stalledStreamCancelled += 1;
          },
        }),
      200
    );

    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(200);
    const stalledReadResult = await stalledReadPromise;
    assert.deepEqual(stalledReadResult, { ok: false });
    await Promise.resolve();
    assert.equal(stalledStreamCancelled, 1);

    // 3. Invalid timeoutMs falls back to 10_000ms and > 60_000ms clamps to 60_000ms
    let invalidTimeoutSignal: AbortSignal | undefined;
    const fallbackTimeoutPromise = requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async (_input, init) => {
        invalidTimeoutSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
      -5
    );
    await Promise.resolve();
    t.mock.timers.tick(BUSINESS_DIRECTORY_FETCH_TIMEOUT_MS - 1);
    assert.equal(invalidTimeoutSignal?.aborted, false);
    t.mock.timers.tick(1);
    assert.deepEqual(await fallbackTimeoutPromise, { ok: false });
    assert.equal(invalidTimeoutSignal?.aborted, true);

    let clampedTimeoutSignal: AbortSignal | undefined;
    const clampedTimeoutPromise = requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async (_input, init) => {
        clampedTimeoutSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
      120_000
    );
    await Promise.resolve();
    t.mock.timers.tick(59_999);
    assert.equal(clampedTimeoutSignal?.aborted, false);
    t.mock.timers.tick(1);
    assert.deepEqual(await clampedTimeoutPromise, { ok: false });
    assert.equal(clampedTimeoutSignal?.aborted, true);
  });

  it('deterministically cleans up caller abort listeners and handles unsolicited AbortErrors', async () => {
    let addCount = 0;
    let removeCount = 0;
    const customSignal = {
      aborted: false,
      addEventListener(type: string, listener: EventListener) {
        if (type === 'abort' && typeof listener === 'function') {
          addCount += 1;
        }
      },
      removeEventListener(type: string, listener: EventListener) {
        if (type === 'abort' && typeof listener === 'function') {
          removeCount += 1;
        }
      },
    } as unknown as AbortSignal;

    // 1. Successful fetch detaches abort listener in finally
    const okResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      customSignal,
      async () =>
        createSyntheticJsonResponse({
          ok: true,
          data: { businesses: [SAMPLE_BUSINESS], total: 1 },
        })
    );
    assert.equal(okResult.ok, true);
    assert.equal(addCount, 1);
    assert.equal(removeCount, 1);

    // 2. Unsolicited AbortError from fetch while caller signal is NOT aborted -> { ok: false } (not aborted)
    const unsolicitedFetchAbort = await requestBusinessDirectory(
      '',
      'all',
      36,
      customSignal,
      async () => {
        throw new DOMException('Aborted', 'AbortError');
      }
    );
    assert.deepEqual(unsolicitedFetchAbort, { ok: false });
    assert.equal(addCount, 2);
    assert.equal(removeCount, 2);

    // 3. Unsolicited AbortError from json() while caller signal is NOT aborted -> { ok: false }
    let cancelOnUnsolicitedJsonAbort = 0;
    const unsolicitedJsonAbort = await requestBusinessDirectory(
      '',
      'all',
      36,
      customSignal,
      async () =>
        createSyntheticJsonResponse(
          async () => {
            throw new DOMException('Aborted', 'AbortError');
          },
          {
            onCancel: () => {
              cancelOnUnsolicitedJsonAbort += 1;
            },
          }
        )
    );
    assert.deepEqual(unsolicitedJsonAbort, { ok: false });
    assert.equal(cancelOnUnsolicitedJsonAbort, 1);
    assert.equal(addCount, 3);
    assert.equal(removeCount, 3);

    // 4. Signal whose addEventListener throws fails closed before invoking fetch
    let fetchCalled = 0;
    const throwingAddSignal = {
      aborted: false,
      addEventListener() {
        throw new Error('listener registration boom');
      },
      removeEventListener() {},
    } as unknown as AbortSignal;
    const failedAttach = await requestBusinessDirectory(
      '',
      'all',
      36,
      throwingAddSignal,
      async () => {
        fetchCalled += 1;
        return createSyntheticJsonResponse({
          ok: true,
          data: { businesses: [], total: 0 },
        });
      }
    );
    assert.deepEqual(failedAttach, { ok: false, aborted: true });
    assert.equal(fetchCalled, 0);

    // 5. Signal whose removeEventListener throws does not mask a valid result
    const throwingRemoveSignal = {
      aborted: false,
      addEventListener() {},
      removeEventListener() {
        throw new Error('cleanup boom');
      },
    } as unknown as AbortSignal;
    const resilientResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      throwingRemoveSignal,
      async () =>
        createSyntheticJsonResponse({
          ok: true,
          data: { businesses: [], total: 0 },
        })
    );
    assert.deepEqual(resilientResult, { ok: true, businesses: [], total: 0 });
  });

  it('enforces strict response.ok === true, non--0 integer 2xx status, response.type, and typeof activeFetch === function', async () => {
    // 1. Non-function fetchImpl fails closed
    for (const badFetch of [null, 42, 'fetch', {}]) {
      const res = await requestBusinessDirectory(
        '',
        'all',
        36,
        undefined,
        badFetch as unknown as typeof fetch
      );
      assert.deepEqual(res, { ok: false });
    }

    // 2. Missing global fetch when fetchImpl is omitted fails closed
    const originalFetch = globalThis.fetch;
    try {
      (globalThis as unknown as { fetch: unknown }).fetch = undefined;
      const noGlobalFetchResult = await requestBusinessDirectory('', 'all', 36);
      assert.deepEqual(noGlobalFetchResult, { ok: false });
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 3. Truthy non-boolean response.ok rejected
    for (const fakeOk of [1, 'true', {}, []]) {
      let cancelCount = 0;
      const res = await requestBusinessDirectory(
        '',
        'all',
        36,
        undefined,
        async () =>
          createSyntheticJsonResponse(
            { ok: true, data: { businesses: [], total: 0 } },
            {
              ok: fakeOk,
              onCancel: () => {
                cancelCount += 1;
              },
            }
          )
      );
      assert.deepEqual(res, { ok: false });
      assert.equal(cancelCount, 1);
    }

    // 4. Status -0, string "200", 204, 205 rejected
    for (const badStatus of [-0, '200' as unknown as number, 204, 205]) {
      let cancelCount = 0;
      const res = await requestBusinessDirectory(
        '',
        'all',
        36,
        undefined,
        async () =>
          createSyntheticJsonResponse(
            { ok: true, data: { businesses: [], total: 0 } },
            {
              status: badStatus,
              onCancel: () => {
                cancelCount += 1;
              },
            }
          )
      );
      assert.deepEqual(res, { ok: false });
      assert.equal(cancelCount, 1);
    }

    // 5. Opaque / error / non-string response.type rejected
    for (const badType of ['opaque', 'opaqueredirect', 'error', 123, null]) {
      let cancelCount = 0;
      const res = await requestBusinessDirectory(
        '',
        'all',
        36,
        undefined,
        async () =>
          createSyntheticJsonResponse(
            { ok: true, data: { businesses: [], total: 0 } },
            {
              type: badType,
              onCancel: () => {
                cancelCount += 1;
              },
            }
          )
      );
      assert.deepEqual(res, { ok: false });
      assert.equal(cancelCount, 1);
    }

    // 6. Function-typed Response rejected
    const fnResponse = Object.assign(() => {}, {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true, data: { businesses: [], total: 0 } }),
    });
    const fnResResult = await requestBusinessDirectory(
      '',
      'all',
      36,
      undefined,
      async () => fnResponse as unknown as Response
    );
    assert.deepEqual(fnResResult, { ok: false });
  });

  it('enforces strict isSignalAborted(controller?.signal) gating in runBusinessDirectoryFetch', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());

    // 1. Unsolicited { ok: false, aborted: true } while controller.signal is NOT aborted must surface errorLabel
    const errors: Array<string | null> = [];
    const loading: boolean[] = [];
    const state: BusinessDirectoryFetchControllerState = {
      requestSeq: 0,
      abortController: null,
      pendingLiveSync: true,
    };

    await runBusinessDirectoryFetch({
      query: 'cellphones',
      group: 'all',
      errorLabel: 'Load failed',
      state,
      setLoading: (v) => loading.push(v),
      setErrorMessage: (v) => errors.push(v),
      setBusinesses: () => {},
      setTotal: () => {},
      requestImpl: async () => ({ ok: false, aborted: true }),
    });

    assert.deepEqual(errors, [null, 'Load failed']);
    assert.deepEqual(loading, [true, false]);
    assert.equal(state.pendingLiveSync, false);

    // 2. Internal timeout via runBusinessDirectoryFetch surfaces errorLabel and clears loading
    const timeoutErrors: Array<string | null> = [];
    const timeoutLoading: boolean[] = [];
    const timeoutRun = runBusinessDirectoryFetch({
      query: 'vinfast',
      group: 'all',
      errorLabel: 'Timed out',
      timeoutMs: 150,
      state,
      setLoading: (v) => timeoutLoading.push(v),
      setErrorMessage: (v) => timeoutErrors.push(v),
      setBusinesses: () => {},
      setTotal: () => {},
      fetchImpl: async () => new Promise<Response>(() => {}),
    });

    await Promise.resolve();
    t.mock.timers.tick(150);
    await timeoutRun;

    assert.deepEqual(timeoutErrors, [null, 'Timed out']);
    assert.deepEqual(timeoutLoading, [true, false]);

    // 3. Throwing previous state.abortController.abort() never breaks the next fetch
    state.abortController = {
      abort() {
        throw new Error('custom abort boom');
      },
    } as unknown as AbortController;
    const recoveredBusinesses: PublicBusinessProfile[][] = [];
    await runBusinessDirectoryFetch({
      query: '',
      group: 'all',
      errorLabel: 'Load failed',
      state,
      setLoading: () => {},
      setErrorMessage: () => {},
      setBusinesses: (list) => recoveredBusinesses.push([...list]),
      setTotal: () => {},
      fetchImpl: async () =>
        createSyntheticJsonResponse({
          ok: true,
          data: { businesses: [SAMPLE_BUSINESS], total: 1 },
        }),
    });
    assert.equal(recoveredBusinesses.length, 1);
    assert.equal(recoveredBusinesses[0]?.[0]?.slug, 'cellphones-com-vn');
  });
});

describe('BusinessDirectoryView Wave 156 own __proto__, write-only accessor, sparse array, and Array subclass guards (DOS/Rate#5481)', () => {
  it('rejects own __proto__ across envelope, data, businesses, business entry, business_roles, and additional_domains', () => {
    // 1. Envelope own __proto__ (from JSON.parse)
    const protoEnvelope = JSON.parse(
      '{"ok":true,"__proto__":{"polluted":true},"data":{"businesses":[],"total":0}}'
    ) as unknown;
    assert.equal(parseBusinessDirectoryEnvelope(protoEnvelope), null);

    // 2. Data own __proto__
    const protoData = JSON.parse(
      '{"ok":true,"data":{"__proto__":{"polluted":true},"businesses":[],"total":0}}'
    ) as unknown;
    assert.equal(parseBusinessDirectoryEnvelope(protoData), null);

    // 3. Business entry own __proto__
    const protoEntry = JSON.parse(
      `{"ok":true,"data":{"businesses":[${JSON.stringify(SAMPLE_BUSINESS).slice(0, -1)},"__proto__":{"polluted":true}}],"total":1}}`
    ) as unknown;
    assert.equal(parseBusinessDirectoryEnvelope(protoEntry), null);

    // 4. businesses array own __proto__
    const protoBusinesses: unknown[] = [SAMPLE_BUSINESS];
    Object.defineProperty(protoBusinesses, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: protoBusinesses, total: 1 },
      }),
      null
    );

    // 5. business_roles array own __proto__
    const protoRoles: unknown[] = ['seller'];
    Object.defineProperty(protoRoles, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [{ ...SAMPLE_BUSINESS, business_roles: protoRoles }],
          total: 1,
        },
      }),
      null
    );

    // 6. additional_domains array own __proto__
    const protoDomains: unknown[] = ['cellphones.vn'];
    Object.defineProperty(protoDomains, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [
            { ...SAMPLE_BUSINESS, additional_domains: protoDomains },
          ],
          total: 1,
        },
      }),
      null
    );
  });

  it('rejects write-only accessors across envelope, data, businesses, business entry, business_roles, and additional_domains', () => {
    const withWriteOnly = <T extends object>(target: T, key: string): T => {
      Object.defineProperty(target, key, {
        configurable: true,
        enumerable: true,
        set() {},
      });
      return target;
    };

    // 1. Envelope write-only accessor (unknown key & ok key)
    assert.equal(
      parseBusinessDirectoryEnvelope(
        withWriteOnly({ ok: true, data: { businesses: [], total: 0 } }, 'trap')
      ),
      null
    );

    // 2. Data write-only accessor
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: withWriteOnly({ businesses: [], total: 0 }, 'degraded'),
      }),
      null
    );

    // 3. businesses array write-only accessor (at index & extra key)
    const writeOnlyBusinessesIndex: unknown[] = [SAMPLE_BUSINESS];
    Object.defineProperty(writeOnlyBusinessesIndex, '0', {
      configurable: true,
      enumerable: true,
      set() {},
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: writeOnlyBusinessesIndex, total: 1 },
      }),
      null
    );

    const writeOnlyBusinessesExtra: unknown[] = [SAMPLE_BUSINESS];
    withWriteOnly(writeOnlyBusinessesExtra, 'extra');
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: writeOnlyBusinessesExtra, total: 1 },
      }),
      null
    );

    // 4. Business entry write-only accessor (known & unknown key)
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [withWriteOnly({ ...SAMPLE_BUSINESS }, 'description')],
          total: 1,
        },
      }),
      null
    );
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [withWriteOnly({ ...SAMPLE_BUSINESS }, 'trap')],
          total: 1,
        },
      }),
      null
    );

    // 5. business_roles write-only accessor
    const writeOnlyRoles: unknown[] = ['seller'];
    Object.defineProperty(writeOnlyRoles, '0', {
      configurable: true,
      enumerable: true,
      set() {},
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [{ ...SAMPLE_BUSINESS, business_roles: writeOnlyRoles }],
          total: 1,
        },
      }),
      null
    );

    // 6. additional_domains write-only accessor
    const writeOnlyDomains: unknown[] = ['cellphones.vn'];
    Object.defineProperty(writeOnlyDomains, '0', {
      configurable: true,
      enumerable: true,
      set() {},
    });
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [
            { ...SAMPLE_BUSINESS, additional_domains: writeOnlyDomains },
          ],
          total: 1,
        },
      }),
      null
    );
  });

  it('rejects sparse arrays and non-plain Array subclasses across businesses, business_roles, and additional_domains', () => {
    class CustomArray<T> extends Array<T> {}

    // 1. Non-plain Array subclasses
    const subBusinesses = new CustomArray<PublicBusinessProfile>(
      SAMPLE_BUSINESS
    );
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: subBusinesses, total: 1 },
      }),
      null
    );

    const nullProtoBusinesses = Object.setPrototypeOf([SAMPLE_BUSINESS], null);
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: nullProtoBusinesses, total: 1 },
      }),
      null
    );

    const subRoles = new CustomArray<string>('seller', 'brand');
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [{ ...SAMPLE_BUSINESS, business_roles: subRoles }],
          total: 1,
        },
      }),
      null
    );

    const subDomains = new CustomArray<string>('cellphones.vn');
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [{ ...SAMPLE_BUSINESS, additional_domains: subDomains }],
          total: 1,
        },
      }),
      null
    );

    // 2. Sparse arrays across businesses, business_roles, additional_domains
    const sparseWithExtraKey: unknown[] = [];
    sparseWithExtraKey[1] = SAMPLE_BUSINESS;
    (sparseWithExtraKey as unknown as Record<string, unknown>).extra = 1;
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: { businesses: sparseWithExtraKey, total: 2 },
      }),
      null
    );

    const sparseRoles: unknown[] = ['seller'];
    sparseRoles[2] = 'brand';
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [{ ...SAMPLE_BUSINESS, business_roles: sparseRoles }],
          total: 1,
        },
      }),
      null
    );

    // Sparse hole past MAX_BUSINESS_ROLES (16) must still be rejected
    const sparseRolesBeyondCap: unknown[] = Array.from(
      { length: 16 },
      () => 'seller'
    );
    sparseRolesBeyondCap[17] = 'brand';
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [
            { ...SAMPLE_BUSINESS, business_roles: sparseRolesBeyondCap },
          ],
          total: 1,
        },
      }),
      null
    );

    const sparseDomains: unknown[] = ['cellphones.vn'];
    sparseDomains[2] = 'cellphones.com';
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [
            { ...SAMPLE_BUSINESS, additional_domains: sparseDomains },
          ],
          total: 1,
        },
      }),
      null
    );

    const sparseDomainsBeyondCap: unknown[] = Array.from(
      { length: 32 },
      (_, idx) => `d${idx}.vn`
    );
    sparseDomainsBeyondCap[33] = 'd33.vn';
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [
            {
              ...SAMPLE_BUSINESS,
              additional_domains: sparseDomainsBeyondCap,
            },
          ],
          total: 1,
        },
      }),
      null
    );

    // 3. Revoked Proxy on business_roles / additional_domains fails closed
    const { proxy: revokedRoles, revoke: revokeRoles } = Proxy.revocable(
      [],
      {}
    );
    revokeRoles();
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [{ ...SAMPLE_BUSINESS, business_roles: revokedRoles }],
          total: 1,
        },
      }),
      null
    );

    const { proxy: revokedDomains, revoke: revokeDomains } = Proxy.revocable(
      [],
      {}
    );
    revokeDomains();
    assert.equal(
      parseBusinessDirectoryEnvelope({
        ok: true,
        data: {
          businesses: [
            { ...SAMPLE_BUSINESS, additional_domains: revokedDomains },
          ],
          total: 1,
        },
      }),
      null
    );
  });

  it('preserves source hygiene invariants on BusinessDirectoryView.tsx', () => {
    const src = readFileSync(componentSourcePath, 'utf8');
    assert.match(src, /readBoundedJsonResponse/);
    assert.match(src, /cancelUnreadResponseBody/);
    assert.match(src, /cache:\s*'no-store'/);
    assert.match(src, /redirect:\s*'error'/);
    assert.doesNotMatch(src, /\bconsole\.(?:log|debug|info|warn|error)\b/);
    assert.doesNotMatch(src, /from\s+['"]react-icons/);
    assert.doesNotMatch(src, /from\s+['"]next\/link['"]/);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
    assert.equal(src.includes('\uFFFD'), false);
  });
});
