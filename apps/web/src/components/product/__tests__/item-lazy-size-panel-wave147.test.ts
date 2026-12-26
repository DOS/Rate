import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ItemSizePanelData } from '@/lib/item-size-panel';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const panelPath = path.join(testDir, '..', 'item/ItemLazySizePanel.tsx');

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

async function loadPanelModule() {
  stubCssExtension();
  return import('../item/ItemLazySizePanel');
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeValidData(slug = 'iphone-16-256gb'): ItemSizePanelData {
  return {
    product: {
      id: 'id-1',
      slug,
      name: 'iPhone 16 256GB',
      brand: 'Apple',
      model_key: 'apple:iphone-16:256gb',
      image: null,
    },
    stats: { minPrice: 20_000_000, maxPrice: 22_000_000, sellerCount: 3 },
    offers: [
      {
        id: 'offer-1',
        retailer: 'CellphoneS',
        price: 20_000_000,
      } as unknown as ItemSizePanelData['offers'][number],
    ],
    priceHistory: {
      currentMinPrice: 20_000_000,
      lowestEverPrice: 19_500_000,
      byOffer: {},
    } as unknown as ItemSizePanelData['priceHistory'],
    radarSignal: null as unknown as ItemSizePanelData['radarSignal'],
    saleState: 'in_stock' as ItemSizePanelData['saleState'],
    saleStateKey: null,
  };
}

function makeStream(
  chunks: readonly Uint8Array[],
  hooks?: { onCancel?: () => void; onPull?: (index: number) => void }
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      hooks?.onPull?.(index);
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      hooks?.onCancel?.();
    },
  });
}

describe('ItemLazySizePanel hardening (Wave 147, DOS/Rate#5362)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('preserves source invariants: no AbortController, single redirect:error fetch, CAS eviction, and clean dashes', () => {
    const source = fs.readFileSync(panelPath, 'utf8');
    const testSource = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');

    assert.doesNotMatch(
      source,
      /AbortController/,
      'ItemLazySizePanel.tsx must never reference AbortController'
    );
    assert.match(source, /cancelUnreadResponseBody\(res\)/);
    assert.match(
      source,
      /let live = true;[\s\S]*return \(\) => \{\s*live = false;\s*\};/
    );
    assert.match(source, /if \(inFlight\.get\(key\) === load\)/);
    assert.match(source, /MAX_SIZE_PANEL_IN_FLIGHT/);
    assert.match(source, /MAX_SIZE_PANEL_RESPONSE_BYTES/);
    assert.match(source, /SIZE_PANEL_FETCH_TIMEOUT_MS/);
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(source),
      false,
      'ItemLazySizePanel.tsx must contain zero em-dashes or en-dashes'
    );
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(testSource),
      false,
      'wave147 test must contain zero em-dashes or en-dashes'
    );
  });

  test('rejects HTTP 204, 205, non-2xx, opaque, and redirected responses while cancelling unread bodies', async () => {
    const { loadSize } = await loadPanelModule();

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly expectedRejection: number | RegExp;
      readonly makeRes: (markCancelled: () => void) => Response;
    }> = [
      {
        label: '204 No Content',
        expectedRejection: 204,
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
        label: '205 Reset Content',
        expectedRejection: 205,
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
        label: '100 Continue even if ok is mocked true',
        expectedRejection: 100,
        makeRes: (markCancelled) =>
          ({
            ok: true,
            status: 100,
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
        label: '302 Found even if ok is mocked true',
        expectedRejection: 302,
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
        label: '503 non-OK preserves numeric status',
        expectedRejection: 503,
        makeRes: (markCancelled) =>
          ({
            ok: false,
            status: 503,
            type: 'basic',
            redirected: false,
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
      {
        label: 'opaque response type',
        expectedRejection: /invalid response type/,
        makeRes: (markCancelled) =>
          ({
            ok: true,
            status: 200,
            type: 'opaque',
            redirected: false,
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
      {
        label: 'opaqueredirect response type',
        expectedRejection: /invalid response type/,
        makeRes: (markCancelled) =>
          ({
            ok: true,
            status: 200,
            type: 'opaqueredirect',
            redirected: false,
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
      {
        label: 'error response type',
        expectedRejection: /invalid response type/,
        makeRes: (markCancelled) =>
          ({
            ok: true,
            status: 200,
            type: 'error',
            redirected: false,
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
      {
        label: 'redirected response',
        expectedRejection: /unexpected redirect/,
        makeRes: (markCancelled) =>
          ({
            ok: true,
            status: 200,
            type: 'basic',
            redirected: true,
            body: {
              cancel: () => {
                markCancelled();
                return Promise.resolve();
              },
            },
          }) as unknown as Response,
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      let cancelled = false;
      let capturedInit: RequestInit | undefined;
      globalThis.fetch = (async (
        _url: string | URL | Request,
        init?: RequestInit
      ) => {
        capturedInit = init;
        return c.makeRes(() => {
          cancelled = true;
        });
      }) as typeof fetch;

      await assert.rejects(
        loadSize(`status-case-${i}`, 'vi'),
        (err: unknown) => {
          if (typeof c.expectedRejection === 'number') {
            return err === c.expectedRejection;
          }
          return typeof err === 'string' && c.expectedRejection.test(err);
        },
        `expected rejection for ${c.label}`
      );
      assert.equal(capturedInit?.redirect, 'error', c.label);
      assert.equal(capturedInit?.signal, undefined, c.label);
      assert.equal(cancelled, true, `expected body cancel for ${c.label}`);
    }
  });

  test('safely handles throwing response getters and hostile response objects', async () => {
    const { loadSize } = await loadPanelModule();

    const makeThrowingGetterRes = (
      prop: 'ok' | 'status' | 'type' | 'redirected' | 'headers' | 'body',
      markCancelled: () => void
    ): Response => {
      const base: Record<string, unknown> = {
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            markCancelled();
            return Promise.resolve();
          },
        },
      };
      Object.defineProperty(base, prop, {
        enumerable: true,
        get() {
          throw new Error(`boom ${prop}`);
        },
      });
      return base as unknown as Response;
    };

    const props: ReadonlyArray<
      'ok' | 'status' | 'type' | 'redirected' | 'headers' | 'body'
    > = ['ok', 'status', 'type', 'redirected', 'headers', 'body'];

    for (const prop of props) {
      let cancelled = false;
      globalThis.fetch = (async () =>
        makeThrowingGetterRes(prop, () => {
          cancelled = true;
        })) as typeof fetch;

      await assert.rejects(
        loadSize(`throwing-getter-${prop}`, 'vi'),
        /bad response/
      );
      if (prop !== 'body') {
        assert.equal(
          cancelled,
          true,
          `expected body cancel on throwing ${prop}`
        );
      }
    }

    // Null, undefined, and primitive responses fail closed with /bad response/.
    for (const [idx, hostile] of [null, undefined, 'str'].entries()) {
      globalThis.fetch = (async () =>
        hostile as unknown as Response) as typeof fetch;
      await assert.rejects(
        loadSize(`hostile-res-${idx}`, 'vi'),
        /bad response/
      );
    }

    // Revoked Proxy returned from fetch fails closed cleanly without hanging.
    globalThis.fetch = (async () =>
      makeRevokedProxy() as Response) as typeof fetch;
    await assert.rejects(
      loadSize('hostile-res-revoked-proxy', 'vi'),
      TypeError
    );

    // Proxy that passes thenable resolution then revokes on response inspection fails closed.
    const { proxy: lateRevoked, revoke: revokeLate } = Proxy.revocable(
      {} as Record<string, unknown>,
      {
        get(_target, prop) {
          if (prop === 'then') return undefined;
          revokeLate();
          throw new Error('unexpected trap');
        },
      }
    );
    globalThis.fetch = (async () =>
      lateRevoked as unknown as Response) as typeof fetch;
    await assert.rejects(
      loadSize('hostile-res-late-revoked', 'vi'),
      /bad response/
    );

    // Throwing headers.get() cancels body and rejects cleanly.
    let headersCancel = false;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: {
          get() {
            throw new Error('boom headers.get');
          },
        },
        body: {
          cancel: () => {
            headersCancel = true;
            return Promise.resolve();
          },
        },
      }) as unknown as Response) as typeof fetch;

    await assert.rejects(
      loadSize('throwing-headers-get', 'vi'),
      /invalid_content_type/
    );
    assert.equal(headersCancel, true);
  });

  test('rejects explicit non-JSON content-type and accepts JSON media types', async () => {
    const { loadSize } = await loadPanelModule();

    const badContentTypes = [
      'text/html',
      'text/html; charset=utf-8',
      'text/plain',
      'application/octet-stream',
      'application/xml',
      'application/json, text/html',
      'application/json\u0000',
      'application/json\uD800',
      `application/json; ${'x'.repeat(520)}`,
    ];

    for (let i = 0; i < badContentTypes.length; i += 1) {
      let cancelled = false;
      const ct = badContentTypes[i]!;
      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'content-type' ? ct : null,
          },
          body: {
            cancel: () => {
              cancelled = true;
              return Promise.resolve();
            },
          },
        }) as unknown as Response) as typeof fetch;

      await assert.rejects(
        loadSize(`bad-ct-${i}`, 'vi'),
        /invalid_content_type/
      );
      assert.equal(cancelled, true, `expected body cancel for ct=${ct}`);
    }

    const goodContentTypes = [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/JSON; charset=UTF-8',
      'application/problem+json',
    ];

    for (let i = 0; i < goodContentTypes.length; i += 1) {
      const slug = `good-ct-${i}`;
      const expected = makeValidData(slug);
      const bodyBytes = new TextEncoder().encode(
        JSON.stringify({ ok: true, data: expected })
      );
      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: new Headers({
            'content-type': goodContentTypes[i]!,
            'content-length': String(bodyBytes.byteLength),
          }),
          body: makeStream([bodyBytes]),
        }) as unknown as Response) as typeof fetch;

      const result = await loadSize(slug, 'en');
      assert.deepEqual(result, expected);
    }
  });

  test('enforces Content-Length, streaming getReader() + reader.cancel(), and UTF-8 byte caps on text() and json()', async () => {
    const { loadSize, MAX_SIZE_PANEL_RESPONSE_BYTES } = await loadPanelModule();

    // 1. Oversize and malformed Content-Length rejected before reading body.
    const badLengths = [
      String(MAX_SIZE_PANEL_RESPONSE_BYTES + 1),
      '-1',
      'abc',
      '100, 200',
      '1.5',
      '0x10',
      '9007199254740992',
    ];
    for (let i = 0; i < badLengths.length; i += 1) {
      let cancelled = false;
      let getReaderCalled = false;
      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'content-length'
                ? badLengths[i]!
                : 'application/json',
          },
          body: {
            getReader() {
              getReaderCalled = true;
              throw new Error('must not read body');
            },
            cancel() {
              cancelled = true;
              return Promise.resolve();
            },
          },
        }) as unknown as Response) as typeof fetch;

      await assert.rejects(loadSize(`bad-cl-${i}`, 'vi'), /too_large/);
      assert.equal(getReaderCalled, false);
      assert.equal(cancelled, true);
    }

    // 2. Streaming body exceeding cap cancels reader immediately and stops pulling.
    let streamCancelled = false;
    let pullCount = 0;
    const chunks = Array.from({ length: 6 }, () =>
      new Uint8Array(600).fill(0x20)
    );
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: makeStream(chunks, {
          onCancel: () => {
            streamCancelled = true;
          },
          onPull: () => {
            pullCount += 1;
          },
        }),
      }) as unknown as Response) as typeof fetch;

    await assert.rejects(
      loadSize('stream-oversize', 'vi', { maxBytes: 1_000 }),
      /too_large/
    );
    assert.equal(streamCancelled, true);
    assert.ok(
      pullCount <= 3,
      `expected early stop pullCount <= 3, got ${pullCount}`
    );

    // 2b. Non-Uint8Array stream chunk cancels reader and rejects cleanly.
    let badChunkCancelled = false;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          getReader: () => ({
            read: async () => ({ done: false, value: 'not-a-uint8array' }),
            cancel: () => {
              badChunkCancelled = true;
              return Promise.resolve();
            },
            releaseLock: () => {},
          }),
        },
      }) as unknown as Response) as typeof fetch;

    await assert.rejects(loadSize('stream-bad-chunk', 'vi'), /stream_error/);
    assert.equal(badChunkCancelled, true);

    // 3. Exact maxBytes streaming boundary passes.
    const exactSlug = 'stream-exact-bound';
    const exactData = makeValidData(exactSlug);
    const exactJson = JSON.stringify({ ok: true, data: exactData });
    const exactBytes = new TextEncoder().encode(exactJson);
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({
          'content-type': 'application/json',
          'content-length': String(exactBytes.byteLength),
        }),
        body: makeStream([exactBytes.subarray(0, 64), exactBytes.subarray(64)]),
      }) as unknown as Response) as typeof fetch;

    const exactResult = await loadSize(exactSlug, 'vi', {
      maxBytes: exactBytes.byteLength,
    });
    assert.deepEqual(exactResult, exactData);

    // 4. Multi-byte UTF-8 text() where UTF-16 length <= maxBytes but UTF-8 bytes > maxBytes is rejected.
    const vietnameseChar = 'ệ'; // 1 UTF-16 code unit, 3 UTF-8 bytes
    const multiByteData = makeValidData('utf8-text-trap');
    multiByteData.product.name = vietnameseChar.repeat(400);
    const multiByteText = JSON.stringify({ ok: true, data: multiByteData });
    const utf8Len = new TextEncoder().encode(multiByteText).byteLength;
    assert.ok(multiByteText.length < utf8Len);
    const textCap = multiByteText.length + 10;
    assert.ok(multiByteText.length <= textCap);
    assert.ok(utf8Len > textCap);

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: null,
        text: async () => multiByteText,
      }) as unknown as Response) as typeof fetch;

    await assert.rejects(
      loadSize('utf8-text-trap', 'vi', { maxBytes: textCap }),
      /too_large/
    );

    // 5. Minimal { ok: true, json } fallback still works within bounds and rejects oversize UTF-8.
    const minimalData = makeValidData('minimal-json-ok');
    globalThis.fetch = (async () =>
      ({
        ok: true,
        json: async () => ({ ok: true, data: minimalData }),
      }) as unknown as Response) as typeof fetch;

    const minimalResult = await loadSize('minimal-json-ok', 'vi');
    assert.deepEqual(minimalResult, minimalData);

    globalThis.fetch = (async () =>
      ({
        ok: true,
        json: async () => ({ ok: true, data: multiByteData }),
      }) as unknown as Response) as typeof fetch;

    await assert.rejects(
      loadSize('minimal-json-oversize', 'vi', { maxBytes: textCap }),
      /too_large/
    );
  });

  test('times out hung fetches without AbortController, cancels late unread body, and allows immediate retry', async () => {
    const { loadSize } = await loadPanelModule();

    let resolveLateFetch!: (res: Response) => void;
    let lateCancelled = false;
    let fetchCalls = 0;

    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      fetchCalls += 1;
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.signal, undefined);
      if (fetchCalls === 1) {
        return new Promise<Response>((resolve) => {
          resolveLateFetch = resolve;
        });
      }
      const data = makeValidData('hung-fetch-slug');
      return Promise.resolve({
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: makeStream([
          new TextEncoder().encode(JSON.stringify({ ok: true, data })),
        ]),
      } as unknown as Response);
    }) as typeof fetch;

    await assert.rejects(
      loadSize('hung-fetch-slug', 'vi', { timeoutMs: 25 }),
      /timeout/
    );
    assert.equal(fetchCalls, 1);

    // Immediate retry succeeds because CAS evicted the timed-out inFlight entry.
    const retried = await loadSize('hung-fetch-slug', 'vi', { timeoutMs: 500 });
    assert.equal(fetchCalls, 2);
    assert.equal(retried.product.slug, 'hung-fetch-slug');

    // Late resolution of the original hung fetch must cancel its unread body.
    resolveLateFetch({
      ok: true,
      status: 200,
      type: 'basic',
      redirected: false,
      body: {
        cancel: () => {
          lateCancelled = true;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(lateCancelled, true);
  });

  test('times out stalled ReadableStream reader, cancels reader, and allows retry', async () => {
    const { loadSize } = await loadPanelModule();

    let readerCancelled = false;
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        const stalledStream = new ReadableStream<Uint8Array>({
          pull() {
            return new Promise(() => {
              // Intentionally stalled mid-stream.
            });
          },
          cancel() {
            readerCancelled = true;
          },
        });
        return {
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: stalledStream,
        } as unknown as Response;
      }
      const data = makeValidData('stalled-stream-slug');
      return {
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: makeStream([
          new TextEncoder().encode(JSON.stringify({ ok: true, data })),
        ]),
      } as unknown as Response;
    }) as typeof fetch;

    await assert.rejects(
      loadSize('stalled-stream-slug', 'vi', { timeoutMs: 30 }),
      /timeout/
    );
    assert.equal(readerCancelled, true);

    const retried = await loadSize('stalled-stream-slug', 'vi', {
      timeoutMs: 500,
    });
    assert.equal(fetchCalls, 2);
    assert.equal(retried.product.slug, 'stalled-stream-slug');
  });

  test('bounds inFlight map size and uses CAS eviction so late settlement never deletes a newer entry', async () => {
    const { loadSize, MAX_SIZE_PANEL_IN_FLIGHT } = await loadPanelModule();

    const resolvers = new Map<string, Array<(res: Response) => void>>();
    let fetchCount = 0;

    globalThis.fetch = ((url: string | URL | Request) => {
      fetchCount += 1;
      const key = String(url);
      return new Promise<Response>((resolve) => {
        const list = resolvers.get(key) ?? [];
        list.push(resolve);
        resolvers.set(key, list);
      });
    }) as typeof fetch;

    const pending: Array<Promise<unknown>> = [];
    const firstSlug = 'cap-slug-0';
    const pFirst = loadSize(firstSlug, 'vi', { timeoutMs: 5_000 });
    pending.push(pFirst);

    // Fill up to MAX_SIZE_PANEL_IN_FLIGHT entries.
    for (let i = 1; i < MAX_SIZE_PANEL_IN_FLIGHT; i += 1) {
      pending.push(loadSize(`cap-slug-${i}`, 'vi', { timeoutMs: 5_000 }));
    }
    assert.equal(fetchCount, MAX_SIZE_PANEL_IN_FLIGHT);
    // While still at capacity, firstSlug is still deduplicated.
    assert.equal(loadSize(firstSlug, 'vi', { timeoutMs: 5_000 }), pFirst);

    // Adding one more entry evicts the oldest entry (firstSlug).
    pending.push(
      loadSize(`cap-slug-${MAX_SIZE_PANEL_IN_FLIGHT}`, 'vi', {
        timeoutMs: 5_000,
      })
    );
    assert.equal(fetchCount, MAX_SIZE_PANEL_IN_FLIGHT + 1);

    // Requesting firstSlug again now starts a fresh request (new promise).
    const pSecond = loadSize(firstSlug, 'vi', { timeoutMs: 5_000 });
    assert.notEqual(pSecond, pFirst);
    assert.equal(fetchCount, MAX_SIZE_PANEL_IN_FLIGHT + 2);

    // Settle the evicted first promise; CAS must NOT delete pSecond from inFlight.
    const firstUrlKey = `/api/v1/rate/item-size/${firstSlug}?locale=vi`;
    const firstResolvers = resolvers.get(firstUrlKey)!;
    assert.equal(firstResolvers.length, 2);
    firstResolvers[0]!({
      ok: false,
      status: 500,
    } as unknown as Response);
    await assert.rejects(pFirst, (err) => err === 500);

    // pSecond must still be the active inFlight entry for firstSlug.
    assert.equal(loadSize(firstSlug, 'vi', { timeoutMs: 5_000 }), pSecond);

    // Cleanly settle all remaining pending fetches so no timers remain open.
    for (const [urlKey, list] of resolvers.entries()) {
      const slugMatch = /\/item-size\/([^?]+)/.exec(urlKey);
      const slug = slugMatch?.[1] ?? 'cap-slug-0';
      const data = makeValidData(slug);
      const bytes = new TextEncoder().encode(
        JSON.stringify({ ok: true, data })
      );
      for (const resolve of list) {
        resolve({
          ok: true,
          status: 200,
          type: 'basic',
          redirected: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: makeStream([bytes]),
        } as unknown as Response);
      }
    }

    const secondResult = await pSecond;
    assert.equal(secondResult.product.slug, firstSlug);
    await Promise.allSettled(pending);
  });

  test('resolveSizePanelState resets stale error UI to loading state on Retry attempt increment', async () => {
    const { resolveSizePanelState } = await loadPanelModule();
    const validData = makeValidData('retry-slug');

    // Initial state before any fetch settles -> loading (data: null, failed: false).
    assert.deepEqual(
      resolveSizePanelState(
        { data: null, failed: false },
        'retry-slug',
        'vi',
        0
      ),
      { data: null, failed: false }
    );

    // Attempt 0 fails -> error banner shown.
    const failedAttempt0 = {
      slug: 'retry-slug',
      locale: 'vi' as const,
      attempt: 0,
      data: null,
      failed: true,
    };
    assert.deepEqual(
      resolveSizePanelState(failedAttempt0, 'retry-slug', 'vi', 0),
      { data: null, failed: true }
    );

    // User clicks Retry (attempt increments 0 -> 1): stale error immediately clears to loading state.
    assert.deepEqual(
      resolveSizePanelState(failedAttempt0, 'retry-slug', 'vi', 1),
      { data: null, failed: false }
    );

    // Attempt 1 succeeds -> panel data shown.
    const loadedAttempt1 = {
      slug: 'retry-slug',
      locale: 'vi' as const,
      attempt: 1,
      data: validData,
      failed: false,
    };
    assert.deepEqual(
      resolveSizePanelState(loadedAttempt1, 'retry-slug', 'vi', 1),
      { data: validData, failed: false }
    );

    // Switching locale or slug resets to loading state.
    assert.deepEqual(
      resolveSizePanelState(loadedAttempt1, 'retry-slug', 'en', 1),
      { data: null, failed: false }
    );
    assert.deepEqual(
      resolveSizePanelState(loadedAttempt1, 'other-slug', 'vi', 1),
      { data: null, failed: false }
    );
  });

  test('parseSizePanelPayload rejects sparse/non-plain offers, unsafe keys, and negative finite stats', async () => {
    const { parseSizePanelPayload } = await loadPanelModule();
    const base = makeValidData('valid-payload-slug');

    // Baseline valid payload preserves object identity.
    assert.equal(parseSizePanelPayload({ ok: true, data: base }), base);

    // Zero and -0 stats remain accepted.
    const zeroStatsData = {
      ...base,
      stats: { minPrice: 0, maxPrice: -0, sellerCount: 0 },
    };
    assert.equal(
      parseSizePanelPayload({ ok: true, data: zeroStatsData }),
      zeroStatsData
    );

    // Sparse offers array rejected.
    const sparseOffers = new Array(2);
    sparseOffers[1] = { id: 'o-1', retailer: 'Shop', price: 100 };
    assert.equal(
      parseSizePanelPayload({
        ok: true,
        data: { ...base, offers: sparseOffers },
      }),
      null
    );

    // Non-plain offers entries rejected.
    class CustomOffer {
      id = 'o-custom';
    }
    const badOfferEntries: unknown[] = [
      null,
      undefined,
      'offer',
      42,
      [],
      new Date(),
      new CustomOffer(),
      makeRevokedProxy(),
      JSON.parse('{"__proto__":{"polluted":true}}'),
    ];
    for (let i = 0; i < badOfferEntries.length; i += 1) {
      assert.equal(
        parseSizePanelPayload({
          ok: true,
          data: { ...base, offers: [badOfferEntries[i]] },
        }),
        null,
        `expected reject for non-plain offer at index ${i}`
      );
    }

    // Throwing getter inside offers array rejected.
    const throwingOffers: unknown[] = [];
    Object.defineProperty(throwingOffers, 0, {
      enumerable: true,
      get() {
        throw new Error('boom offer');
      },
    });
    assert.equal(
      parseSizePanelPayload({
        ok: true,
        data: { ...base, offers: throwingOffers },
      }),
      null
    );

    // Negative finite numbers in stats rejected.
    const negativeStatsCases = [
      { minPrice: -1, maxPrice: 100, sellerCount: 1 },
      { minPrice: -0.01, maxPrice: 100, sellerCount: 1 },
      { minPrice: 100, maxPrice: -1, sellerCount: 1 },
      { minPrice: 100, maxPrice: 200, sellerCount: -1 },
      { minPrice: -100, maxPrice: -50, sellerCount: -2 },
    ];
    for (const stats of negativeStatsCases) {
      assert.equal(
        parseSizePanelPayload({
          ok: true,
          data: { ...base, stats },
        }),
        null,
        `expected reject for negative stats ${JSON.stringify(stats)}`
      );
    }

    // Unsafe own keys on envelope/data/product/stats/priceHistory rejected.
    const pollutedEnvelope = JSON.parse(
      '{"ok":true,"__proto__":{"x":1},"data":{}}'
    );
    pollutedEnvelope.data = base;
    assert.equal(parseSizePanelPayload(pollutedEnvelope), null);
  });
});
