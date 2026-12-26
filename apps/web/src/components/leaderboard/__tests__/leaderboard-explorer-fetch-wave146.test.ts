import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, test } from 'node:test';

function stubCssExtension(): void {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
}

async function loadExplorerHelpers() {
  stubCssExtension();
  return import('../LeaderboardExplorer');
}

function makeStream(
  chunks: readonly Uint8Array[],
  onCancel?: () => void
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
}

function makeCallbacks(
  events: string[],
  overrides?: {
    isMounted?: () => boolean;
    isLocaleCurrent?: (expectedLocale: string) => boolean;
    onLoadedPayload?: (payload: unknown) => void;
  }
) {
  return {
    isMounted: overrides?.isMounted ?? (() => true),
    isLocaleCurrent: overrides?.isLocaleCurrent ?? (() => true),
    onLoading: (cat: string) => events.push(`loading:${cat}`),
    onLoaded: (cat: string, payload: unknown) => {
      events.push(`loaded:${cat}`);
      overrides?.onLoadedPayload?.(payload);
    },
    onClearLoading: (cat: string) => events.push(`clear:${cat}`),
    onError: (cat: string) => events.push(`error:${cat}`),
  };
}

describe('LeaderboardExplorer fetch hardening (Wave 146, DOS/Rate#5349)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('rejects HTTP 204, 205, non-2xx, opaque, and redirected responses and cancels unread bodies', async () => {
    const { startLeaderboardCategoryFetch } = await loadExplorerHelpers();

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly makeRes: (markCancelled: () => void) => Response;
    }> = [
      {
        name: '204 No Content',
        makeRes: (markCancelled) =>
          ({
            ok: true,
            status: 204,
            type: 'basic',
            redirected: false,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
      {
        name: '205 Reset Content',
        makeRes: (markCancelled) =>
          ({
            ok: true,
            status: 205,
            type: 'basic',
            redirected: false,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
      {
        name: '302 non-2xx even if ok mocked true',
        makeRes: (markCancelled) =>
          ({
            ok: true,
            status: 302,
            type: 'basic',
            redirected: false,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
      {
        name: '429 rate limited',
        makeRes: (markCancelled) =>
          ({
            ok: false,
            status: 429,
            type: 'basic',
            redirected: false,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
      {
        name: 'opaque response type',
        makeRes: (markCancelled) =>
          ({
            ok: true,
            status: 200,
            type: 'opaque',
            redirected: false,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
      {
        name: 'redirected response',
        makeRes: (markCancelled) =>
          ({
            ok: true,
            status: 200,
            type: 'basic',
            redirected: true,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
      {
        name: 'throwing status getter',
        makeRes: (markCancelled) =>
          ({
            ok: true,
            get status() {
              throw new Error('status getter exploded');
            },
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
    ];

    for (const c of cases) {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];
      let cancelled = false;

      globalThis.fetch = (async () =>
        c.makeRes(() => {
          cancelled = true;
        })) as typeof fetch;

      await startLeaderboardCategoryFetch(
        'earbuds',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      assert.equal(cancelled, true, `${c.name}: must cancel unread body`);
      assert.deepEqual(
        events,
        ['loading:earbuds', 'error:earbuds'],
        `${c.name}: must call onError`
      );
      assert.equal(controllers.size, 0, `${c.name}: controllers cleaned`);
      assert.equal(inFlight.size, 0, `${c.name}: inFlight cleaned`);
    }
  });

  test('rejects explicit non-JSON Content-Type and oversize or invalid Content-Length', async () => {
    const {
      MAX_LEADERBOARD_CATEGORY_RESPONSE_BYTES,
      startLeaderboardCategoryFetch,
    } = await loadExplorerHelpers();

    const headerCases: ReadonlyArray<{
      readonly name: string;
      readonly headers: unknown;
    }> = [
      {
        name: 'text/html',
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      },
      {
        name: 'text/plain',
        headers: new Headers({ 'content-type': 'text/plain' }),
      },
      {
        name: 'comma-joined content-type',
        headers: new Headers({
          'content-type': 'application/json, text/html',
        }),
      },
      {
        name: 'oversize content-length',
        headers: new Headers({
          'content-type': 'application/json',
          'content-length': String(MAX_LEADERBOARD_CATEGORY_RESPONSE_BYTES + 1),
        }),
      },
      {
        name: 'non-numeric content-length',
        headers: new Headers({
          'content-type': 'application/json',
          'content-length': '1024bytes',
        }),
      },
      {
        name: 'throwing headers.get',
        headers: {
          get() {
            throw new Error('headers broken');
          },
        },
      },
    ];

    for (const c of headerCases) {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];
      let cancelled = false;
      let readAttempted = false;

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: c.headers,
          body: {
            getReader() {
              readAttempted = true;
              throw new Error('should not read body');
            },
            cancel() {
              cancelled = true;
              return Promise.resolve();
            },
          },
        }) as unknown as Response) as typeof fetch;

      await startLeaderboardCategoryFetch(
        'laptops',
        'en',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      assert.equal(
        readAttempted,
        false,
        `${c.name}: must reject before reading body`
      );
      assert.equal(cancelled, true, `${c.name}: must cancel unread body`);
      assert.deepEqual(
        events,
        ['loading:laptops', 'error:laptops'],
        `${c.name}: must call onError`
      );
      assert.equal(controllers.size, 0);
      assert.equal(inFlight.size, 0);
    }
  });

  test('streams ReadableStream with byte cap and AbortSignal support', async () => {
    const {
      MAX_LEADERBOARD_CATEGORY_RESPONSE_BYTES,
      startLeaderboardCategoryFetch,
    } = await loadExplorerHelpers();

    // 1. Valid chunked UTF-8 ReadableStream succeeds.
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];
      let loadedPayload: unknown = null;
      const encoded = new TextEncoder().encode(
        JSON.stringify({
          category: 'earbuds',
          rows: [{ id: 'p1', slug: 'sony-xm6', name: 'Sony XM6' }],
          filteredReviewCounts: { p1: 4 },
        })
      );
      const mid = Math.floor(encoded.byteLength / 2);
      const stream = makeStream([
        encoded.subarray(0, mid),
        encoded.subarray(mid),
      ]);

      globalThis.fetch = (async () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })) as typeof fetch;

      await startLeaderboardCategoryFetch(
        'earbuds',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events, {
          onLoadedPayload: (p) => {
            loadedPayload = p;
          },
        })
      );

      assert.deepEqual(events, ['loading:earbuds', 'loaded:earbuds']);
      assert.deepEqual(loadedPayload, {
        rows: [{ id: 'p1', slug: 'sony-xm6', name: 'Sony XM6' }],
        filteredReviewCounts: { p1: 4 },
      });
      assert.equal(controllers.size, 0);
      assert.equal(inFlight.size, 0);
    }

    // 2. Oversize ReadableStream cancels reader and sets error.
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];
      let streamCancelled = false;
      const chunkSize = 512 * 1024;
      let pulls = 0;
      const oversizedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(chunkSize).fill(65));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      assert.ok(chunkSize * 5 > MAX_LEADERBOARD_CATEGORY_RESPONSE_BYTES);

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: oversizedStream,
        }) as unknown as Response) as typeof fetch;

      await startLeaderboardCategoryFetch(
        'earbuds',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      assert.equal(streamCancelled, true);
      assert.ok(
        pulls <= 6,
        `stream must stop pulling once byte cap is exceeded (pulled ${pulls})`
      );
      assert.deepEqual(events, ['loading:earbuds', 'error:earbuds']);
      assert.equal(controllers.size, 0);
      assert.equal(inFlight.size, 0);
    }

    // 3. Stalled ReadableStream aborts cleanly via AbortSignal without calling onError.
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];
      let readerCancelled = false;

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            getReader() {
              return {
                read: () => new Promise(() => {}),
                cancel: () => {
                  readerCancelled = true;
                  return Promise.resolve();
                },
                releaseLock: () => {},
              };
            },
            cancel: () => {
              readerCancelled = true;
              return Promise.resolve();
            },
          },
        }) as unknown as Response) as typeof fetch;

      const pending = startLeaderboardCategoryFetch(
        'earbuds',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      await new Promise<void>((resolve) => setImmediate(resolve));
      const activeController = controllers.get('vi:earbuds');
      assert.ok(activeController instanceof AbortController);
      activeController.abort();

      await pending;
      assert.equal(readerCancelled, true);
      assert.deepEqual(events, ['loading:earbuds', 'clear:earbuds']);
      assert.equal(controllers.size, 0);
      assert.equal(inFlight.size, 0);
    }
  });

  test('enforces bounded text() fallback and restricts json() fallback to minimal legacy mocks', async () => {
    const {
      MAX_LEADERBOARD_CATEGORY_RESPONSE_BYTES,
      startLeaderboardCategoryFetch,
    } = await loadExplorerHelpers();

    // 1. Valid text() fallback succeeds without calling json().
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];
      let jsonCalled = false;

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: async () =>
            JSON.stringify({
              rows: [{ id: 'p1' }],
              filteredReviewCounts: { p1: 2 },
            }),
          json: async () => {
            jsonCalled = true;
            return { rows: [] };
          },
        }) as unknown as Response) as typeof fetch;

      await startLeaderboardCategoryFetch(
        'monitors',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      assert.equal(jsonCalled, false);
      assert.deepEqual(events, ['loading:monitors', 'loaded:monitors']);
    }

    // 2. Oversize multi-byte UTF-8 text() fails closed.
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];
      // U+20AB is 3 bytes in UTF-8: string length < cap, UTF-8 byteLength > cap.
      const charCount =
        Math.floor(MAX_LEADERBOARD_CATEGORY_RESPONSE_BYTES / 3) + 100;
      const hugePayload = JSON.stringify({
        rows: [{ id: 'p1', name: '\u20ab'.repeat(charCount) }],
      });
      assert.ok(hugePayload.length < MAX_LEADERBOARD_CATEGORY_RESPONSE_BYTES);
      assert.ok(
        new TextEncoder().encode(hugePayload).byteLength >
          MAX_LEADERBOARD_CATEGORY_RESPONSE_BYTES
      );

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: async () => hugePayload,
        }) as unknown as Response) as typeof fetch;

      await startLeaderboardCategoryFetch(
        'monitors',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      assert.deepEqual(events, ['loading:monitors', 'error:monitors']);
    }

    // 2b. Stalled text() aborts cleanly via AbortSignal without calling onError.
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: () => new Promise<string>(() => {}),
        }) as unknown as Response) as typeof fetch;

      const pending = startLeaderboardCategoryFetch(
        'monitors',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      await new Promise<void>((resolve) => setImmediate(resolve));
      const activeController = controllers.get('vi:monitors');
      assert.ok(activeController instanceof AbortController);
      activeController.abort();

      await pending;
      assert.deepEqual(events, ['loading:monitors', 'clear:monitors']);
      assert.equal(controllers.size, 0);
      assert.equal(inFlight.size, 0);
    }

    // 3. Non-minimal mock with status/headers but missing body & text does NOT fall back to res.json().
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];
      let jsonCalled = false;

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          json: async () => {
            jsonCalled = true;
            return { rows: [] };
          },
        }) as unknown as Response) as typeof fetch;

      await startLeaderboardCategoryFetch(
        'monitors',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      assert.equal(jsonCalled, false);
      assert.deepEqual(events, ['loading:monitors', 'error:monitors']);
    }

    // 4. Minimal legacy mock omitting status/headers/body/text still works.
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];
      let loadedPayload: unknown = null;

      globalThis.fetch = (async () =>
        ({
          ok: true,
          json: async () => ({ rows: [], filteredReviewCounts: { p1: 3 } }),
        }) as unknown as Response) as typeof fetch;

      await startLeaderboardCategoryFetch(
        'earbuds',
        'en',
        controllers,
        inFlight,
        makeCallbacks(events, {
          onLoadedPayload: (p) => {
            loadedPayload = p;
          },
        })
      );

      assert.deepEqual(events, ['loading:earbuds', 'loaded:earbuds']);
      assert.deepEqual(loadedPayload, {
        rows: [],
        filteredReviewCounts: { p1: 3 },
      });
    }
  });

  test('rejects malformed and prototype-polluting payloads with onError instead of caching empty tabs', async () => {
    const {
      startLeaderboardCategoryFetch,
      validateLeaderboardCategoryPayload,
    } = await loadExplorerHelpers();

    const sparseRows = new Array(2);
    sparseRows[1] = { id: 'p2' };

    const invalidPayloads: ReadonlyArray<{
      readonly name: string;
      readonly value: unknown;
    }> = [
      { name: 'null', value: null },
      { name: 'primitive string', value: 'bad' },
      { name: 'primitive number', value: 42 },
      { name: 'top-level array', value: [] },
      { name: 'empty object without rows', value: {} },
      { name: 'error envelope { ok: false }', value: { ok: false } },
      { name: 'error envelope with rows', value: { ok: false, rows: [] } },
      { name: 'non-array rows', value: { rows: 'bad' } },
      { name: 'null row entry', value: { rows: [null] } },
      { name: 'primitive row entry', value: { rows: ['row'] } },
      { name: 'array row entry', value: { rows: [[]] } },
      { name: 'sparse rows array', value: { rows: sparseRows } },
      {
        name: 'top-level __proto__',
        value: JSON.parse('{"__proto__":{"polluted":true},"rows":[]}'),
      },
      {
        name: 'row-level __proto__',
        value: JSON.parse('{"rows":[{"__proto__":{"polluted":true}}]}'),
      },
      {
        name: 'row-level constructor',
        value: { rows: [{ constructor: {} }] },
      },
      {
        name: 'filteredReviewCounts __proto__',
        value: JSON.parse('{"rows":[],"filteredReviewCounts":{"__proto__":1}}'),
      },
      {
        name: 'filteredReviewCounts constructor',
        value: { rows: [], filteredReviewCounts: { constructor: 1 } },
      },
      {
        name: 'filteredReviewCounts null',
        value: { rows: [], filteredReviewCounts: null },
      },
      {
        name: 'filteredReviewCounts array',
        value: { rows: [], filteredReviewCounts: [1] },
      },
      {
        name: 'filteredReviewCounts negative value',
        value: { rows: [], filteredReviewCounts: { p1: -1 } },
      },
      {
        name: 'filteredReviewCounts non-number value',
        value: { rows: [], filteredReviewCounts: { p1: '3' } },
      },
      {
        name: 'category mismatch',
        value: { category: 'laptops', rows: [] },
      },
    ];

    for (const item of invalidPayloads) {
      assert.equal(
        validateLeaderboardCategoryPayload(item.value, 'earbuds'),
        null,
        `validateLeaderboardCategoryPayload should reject ${item.name}`
      );
    }

    // Verify end-to-end through startLeaderboardCategoryFetch via real JSON Response.
    for (const rawJson of [
      'null',
      '"primitive"',
      '[]',
      '{"ok":false}',
      '{"rows":"bad"}',
      '{"__proto__":{"polluted":true},"rows":[]}',
      '{"rows":[],"filteredReviewCounts":{"__proto__":5}}',
    ]) {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];

      globalThis.fetch = (async () =>
        new Response(rawJson, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;

      await startLeaderboardCategoryFetch(
        'earbuds',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      assert.deepEqual(
        events,
        ['loading:earbuds', 'error:earbuds'],
        `raw JSON ${rawJson} must trigger onError and never onLoaded`
      );
      assert.equal(controllers.size, 0);
      assert.equal(inFlight.size, 0);
    }

    // Verify -0 count normalization and prototype safety on valid payload.
    const normalized = validateLeaderboardCategoryPayload(
      { rows: [{ id: 'p1' }], filteredReviewCounts: { p1: -0, p2: 7 } },
      'earbuds'
    );
    assert.ok(normalized);
    assert.equal(Object.is(normalized.filteredReviewCounts?.p1, 0), true);
    assert.equal(normalized.filteredReviewCounts?.p2, 7);
  });

  test('aborts pre-existing controller at requestKey and prevents superseded requests from clearing loading state', async () => {
    const { startLeaderboardCategoryFetch } = await loadExplorerHelpers();

    const controllers = new Map<string, AbortController>();
    const inFlight = new Set<string>();
    const events: string[] = [];

    let rejectFirst!: (err: unknown) => void;
    let resolveSecond!: (res: Response) => void;
    const signals: AbortSignal[] = [];

    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      if (signals.length === 1) {
        return new Promise<Response>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise<Response>((resolve) => {
        resolveSecond = resolve;
      });
    }) as typeof fetch;

    const firstPromise = startLeaderboardCategoryFetch(
      'earbuds',
      'vi',
      controllers,
      inFlight,
      makeCallbacks(events)
    );
    const firstController = controllers.get('vi:earbuds');
    assert.ok(firstController instanceof AbortController);

    // Start a second fetch for the exact same requestKey while first is still in-flight.
    const secondPromise = startLeaderboardCategoryFetch(
      'earbuds',
      'vi',
      controllers,
      inFlight,
      makeCallbacks(events)
    );
    const secondController = controllers.get('vi:earbuds');
    assert.ok(secondController instanceof AbortController);
    assert.notEqual(secondController, firstController);
    assert.equal(
      firstController.signal.aborted,
      true,
      'pre-existing controller must be aborted before replacement'
    );
    assert.equal(secondController.signal.aborted, false);
    assert.equal(inFlight.has('vi:earbuds'), true);

    // Even if first rejects with a non-abort network error, it must NOT clear loading or set error or drop tracking.
    rejectFirst(new Error('late network error on superseded request'));
    await firstPromise;

    assert.equal(
      controllers.get('vi:earbuds'),
      secondController,
      'superseded request must not remove newer controller'
    );
    assert.equal(inFlight.has('vi:earbuds'), true);
    assert.deepEqual(
      events,
      ['loading:earbuds', 'loading:earbuds'],
      'superseded request must not call onClearLoading or onError'
    );

    // Second request resolves cleanly and commits.
    resolveSecond(
      new Response(
        JSON.stringify({ rows: [{ id: 'p2' }], filteredReviewCounts: {} }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      )
    );
    await secondPromise;

    assert.deepEqual(events, [
      'loading:earbuds',
      'loading:earbuds',
      'loaded:earbuds',
    ]);
    assert.equal(controllers.size, 0);
    assert.equal(inFlight.size, 0);
  });

  test('catches synchronous fetch() throws without leaking controllers or inFlight', async () => {
    const { startLeaderboardCategoryFetch } = await loadExplorerHelpers();

    // 1. Synchronous non-abort error calls onError and cleans up tracking.
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];

      globalThis.fetch = (() => {
        throw new TypeError('sync fetch failure');
      }) as unknown as typeof fetch;

      await assert.doesNotReject(async () => {
        await startLeaderboardCategoryFetch(
          'cameras',
          'vi',
          controllers,
          inFlight,
          makeCallbacks(events)
        );
      });

      assert.deepEqual(events, ['loading:cameras', 'error:cameras']);
      assert.equal(controllers.size, 0);
      assert.equal(inFlight.size, 0);
    }

    // 2. Synchronous AbortError calls onClearLoading and cleans up tracking.
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];

      globalThis.fetch = (() => {
        const err = new Error('sync abort');
        err.name = 'AbortError';
        throw err;
      }) as unknown as typeof fetch;

      await startLeaderboardCategoryFetch(
        'cameras',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      assert.deepEqual(events, ['loading:cameras', 'clear:cameras']);
      assert.equal(controllers.size, 0);
      assert.equal(inFlight.size, 0);
    }
  });

  test('guards isAbortError against throwing .name getters and abortCategoryControllers against throwing abort()', async () => {
    const {
      abortCategoryControllers,
      isAbortError,
      startLeaderboardCategoryFetch,
    } = await loadExplorerHelpers();

    // 1. Direct isAbortError checks.
    const throwingNameErr = {};
    Object.defineProperty(throwingNameErr, 'name', {
      get() {
        throw new Error('name getter blew up');
      },
    });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    assert.equal(isAbortError(throwingNameErr), false);
    assert.equal(isAbortError(revoked.proxy), false);
    assert.equal(isAbortError(null), false);
    assert.equal(isAbortError('AbortError'), false);
    assert.equal(isAbortError({ name: 'AbortError' }), true);

    // 2. Rejected throwing .name error inside startLeaderboardCategoryFetch calls onError cleanly.
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>();
      const events: string[] = [];

      globalThis.fetch = (async () => {
        throw throwingNameErr;
      }) as typeof fetch;

      await startLeaderboardCategoryFetch(
        'earbuds',
        'vi',
        controllers,
        inFlight,
        makeCallbacks(events)
      );

      assert.deepEqual(events, ['loading:earbuds', 'error:earbuds']);
      assert.equal(controllers.size, 0);
      assert.equal(inFlight.size, 0);
    }

    // 3. abortCategoryControllers swallows throwing abort() and still aborts remaining controllers and clears maps.
    {
      const controllers = new Map<string, AbortController>();
      const inFlight = new Set<string>([
        'vi:earbuds',
        'vi:laptops',
        'vi:cameras',
      ]);
      let thirdAborted = false;

      const throwingController = {
        abort() {
          throw new Error('abort exploded');
        },
      } as unknown as AbortController;
      const realController = new AbortController();
      const trackingController = {
        abort() {
          thirdAborted = true;
        },
      } as unknown as AbortController;

      controllers.set('vi:earbuds', throwingController);
      controllers.set('vi:laptops', realController);
      controllers.set('vi:cameras', trackingController);

      assert.doesNotThrow(() =>
        abortCategoryControllers(controllers, inFlight)
      );
      assert.equal(realController.signal.aborted, true);
      assert.equal(thirdAborted, true);
      assert.equal(controllers.size, 0);
      assert.equal(inFlight.size, 0);
    }
  });
});
