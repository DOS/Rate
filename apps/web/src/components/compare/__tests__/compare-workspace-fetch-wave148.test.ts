import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const compareWorkspacePath = path.join(testDir, '..', 'CompareWorkspace.tsx');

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

async function loadCompareHelpers() {
  stubCssExtension();
  return import('../CompareWorkspace');
}

type CancelMode =
  'never_settle' | 'async_reject' | 'non_promise' | 'sync_throw';

const CANCEL_MODES: readonly CancelMode[] = [
  'never_settle',
  'async_reject',
  'non_promise',
  'sync_throw',
];

const SAMPLE_PHONE = {
  id: '11111111-1111-4111-8111-111111115375',
  slug: 'apple-iphone-16-pro-256gb',
  name: 'Apple iPhone 16 Pro 256GB',
  display_name: 'iPhone 16 Pro 256GB',
  brand: 'Apple',
  model: 'iPhone 16 Pro',
  metadata: { category_slug: 'smartphones' },
  specifications: { category_slug: 'smartphones' },
};

const SECOND_PHONE = {
  id: '22222222-2222-4222-8222-222222225375',
  slug: 'samsung-galaxy-s25-ultra-256gb',
  name: 'Samsung Galaxy S25 Ultra 256GB',
  display_name: 'Galaxy S25 Ultra 256GB',
  brand: 'Samsung',
  model: 'Galaxy S25 Ultra',
  metadata: { category_slug: 'smartphones' },
  specifications: { category_slug: 'smartphones' },
};

const SAMPLE_LAPTOP = {
  id: '33333333-3333-4333-8333-333333335375',
  slug: 'apple-macbook-pro-14',
  name: 'Apple MacBook Pro 14',
  display_name: 'MacBook Pro 14',
  brand: 'Apple',
  model: 'MacBook Pro 14',
  metadata: { category_slug: 'laptops' },
  specifications: { category_slug: 'laptops' },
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

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms: ${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function createTrackedResponse(options: {
  readonly ok?: boolean;
  readonly status?: unknown;
  readonly type?: unknown;
  readonly redirected?: unknown;
  readonly headers?: Record<string, string> | null;
  readonly chunks?: readonly Uint8Array[];
  readonly bodyMode?: 'stream' | 'cancel_only' | 'null' | 'empty_object';
  readonly cancelMode?: CancelMode;
  readonly text?: () => Promise<string>;
  readonly json?: () => Promise<unknown>;
}) {
  let bodyCancelCount = 0;
  let readerCancelCount = 0;
  let readerReleaseCount = 0;
  let getReaderCount = 0;
  let textCount = 0;
  let jsonCount = 0;

  const rawHeaders =
    options.headers === undefined
      ? { 'content-type': 'application/json' }
      : options.headers;
  const headerBag =
    rawHeaders === null
      ? undefined
      : {
          get(name: string) {
            const lower = name.toLowerCase();
            for (const [k, v] of Object.entries(rawHeaders)) {
              if (k.toLowerCase() === lower) return v;
            }
            return null;
          },
        };

  const runCancelMode = (mode?: CancelMode): unknown => {
    if (mode === 'never_settle') {
      return new Promise<void>(() => {});
    }
    if (mode === 'async_reject') {
      return Promise.reject(new Error('simulated async cancel reject'));
    }
    if (mode === 'non_promise') {
      return 42;
    }
    if (mode === 'sync_throw') {
      throw new TypeError('simulated sync cancel throw');
    }
    return Promise.resolve();
  };

  const bodyMode = options.bodyMode ?? 'stream';
  let body: unknown = null;
  if (bodyMode === 'stream') {
    body = {
      cancel() {
        bodyCancelCount += 1;
        return runCancelMode(options.cancelMode);
      },
      getReader() {
        getReaderCount += 1;
        const chunks = options.chunks ?? [
          new TextEncoder().encode(
            JSON.stringify({ ok: true, data: [SAMPLE_PHONE] })
          ),
        ];
        let idx = 0;
        return {
          async read() {
            if (idx < chunks.length) {
              const value = chunks[idx++];
              return { done: false as const, value };
            }
            return { done: true as const, value: undefined };
          },
          cancel() {
            readerCancelCount += 1;
            return runCancelMode(options.cancelMode);
          },
          releaseLock() {
            readerReleaseCount += 1;
          },
        };
      },
    };
  } else if (bodyMode === 'cancel_only') {
    body = {
      cancel() {
        bodyCancelCount += 1;
        return runCancelMode(options.cancelMode);
      },
    };
  } else if (bodyMode === 'empty_object') {
    body = {};
  }

  const response = {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    type: options.type,
    redirected: options.redirected,
    headers: headerBag,
    body,
    text: options.text
      ? async () => {
          textCount += 1;
          return options.text!();
        }
      : undefined,
    json: options.json
      ? async () => {
          jsonCount += 1;
          return options.json!();
        }
      : undefined,
  } as unknown as Response;

  return {
    response,
    getBodyCancelCount: () => bodyCancelCount,
    getReaderCancelCount: () => readerCancelCount,
    getReaderReleaseCount: () => readerReleaseCount,
    getReaderCount: () => getReaderCount,
    getTextCount: () => textCount,
    getJsonCount: () => jsonCount,
  };
}

describe('CompareWorkspace Wave 148 fetch hardening (DOS/Rate#5375)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('source hygiene: zero blocking await reader.cancel and zero em/en-dashes', () => {
    const compareSrc = fs.readFileSync(compareWorkspacePath, 'utf8');
    const selfSrc = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');

    assert.equal(
      /\bawait\s+[A-Za-z_$][\w$.]*reader\w*\.cancel\s*\(/i.test(compareSrc),
      false,
      'CompareWorkspace.tsx must not contain blocking await reader.cancel(...)'
    );
    assert.match(compareSrc, /\bcancelStreamReaderBestEffort\(/);
    assert.match(compareSrc, /\breleaseStreamReaderLockBestEffort\(/);
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(compareSrc),
      false,
      'CompareWorkspace.tsx must contain zero em/en-dashes'
    );
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(selfSrc),
      false,
      'compare-workspace-fetch-wave148.test.ts must contain zero em/en-dashes'
    );
  });

  test('readBoundedCompareJsonResponse rejects 204, 205, non-2xx, opaque, and redirected responses while cancelling unread bodies', async () => {
    const { readBoundedCompareJsonResponse } = await loadCompareHelpers();

    const rejectedCases: ReadonlyArray<{
      readonly label: string;
      readonly opts: Parameters<typeof createTrackedResponse>[0];
    }> = [
      { label: 'HTTP 204', opts: { ok: true, status: 204 } },
      { label: 'HTTP 205', opts: { ok: true, status: 205 } },
      { label: 'HTTP 100', opts: { ok: true, status: 100 } },
      { label: 'HTTP 302', opts: { ok: false, status: 302 } },
      { label: 'HTTP 404', opts: { ok: false, status: 404 } },
      { label: 'HTTP 500', opts: { ok: false, status: 500 } },
      { label: 'HTTP 200 with ok:false', opts: { ok: false, status: 200 } },
      { label: 'non-integer status', opts: { ok: true, status: 200.5 } },
      { label: 'NaN status', opts: { ok: true, status: Number.NaN } },
      {
        label: 'opaque response type',
        opts: { ok: true, status: 200, type: 'opaque' },
      },
      {
        label: 'opaqueredirect response type',
        opts: { ok: true, status: 200, type: 'opaqueredirect' },
      },
      {
        label: 'error response type',
        opts: { ok: true, status: 200, type: 'error' },
      },
      {
        label: 'non-string response type',
        opts: { ok: true, status: 200, type: 123 },
      },
      {
        label: 'redirected:true',
        opts: { ok: true, status: 200, redirected: true },
      },
      {
        label: 'non-boolean redirected',
        opts: { ok: true, status: 200, redirected: 'yes' },
      },
    ];

    for (const tc of rejectedCases) {
      const tracked = createTrackedResponse(tc.opts);
      const result = await readBoundedCompareJsonResponse(tracked.response);
      assert.deepEqual(
        result,
        { ok: false, aborted: false },
        `Expected ${tc.label} to be rejected`
      );
      assert.equal(
        tracked.getBodyCancelCount(),
        1,
        `Expected ${tc.label} to cancel unread body`
      );
      assert.equal(
        tracked.getReaderCount(),
        0,
        `Expected ${tc.label} not to start reading body`
      );
    }

    // Real Response(null, { status: 204 }) and Response(null, { status: 205 })
    assert.deepEqual(
      await readBoundedCompareJsonResponse(new Response(null, { status: 204 })),
      { ok: false, aborted: false }
    );
    assert.deepEqual(
      await readBoundedCompareJsonResponse(new Response(null, { status: 205 })),
      { ok: false, aborted: false }
    );
  });

  test('readBoundedCompareJsonResponse rejects explicit non-JSON Content-Type and invalid or oversized Content-Length before reading body', async () => {
    const { MAX_COMPARE_FETCH_RESPONSE_BYTES, readBoundedCompareJsonResponse } =
      await loadCompareHelpers();

    const badContentTypes = [
      'text/html; charset=utf-8',
      'text/plain',
      'application/xml',
      'application/octet-stream',
      'application/json, text/html',
      'application/json\r\nX-Test: 1',
      'application/json\uD800',
      `application/json; p=${'a'.repeat(600)}`,
    ];

    for (const ct of badContentTypes) {
      const tracked = createTrackedResponse({
        headers: { 'content-type': ct },
      });
      const res = await readBoundedCompareJsonResponse(tracked.response);
      assert.deepEqual(
        res,
        { ok: false, aborted: false },
        `Expected Content-Type "${ct}" to be rejected`
      );
      assert.equal(tracked.getReaderCount(), 0);
      assert.equal(tracked.getBodyCancelCount(), 1);
    }

    // Omitted Content-Type, empty Content-Type, and +json suffix are accepted
    for (const headers of [
      null,
      { 'content-type': '' },
      { 'content-type': 'application/json; charset=utf-8' },
      { 'content-type': 'application/problem+json; charset=utf-8' },
    ]) {
      const tracked = createTrackedResponse({ headers });
      const res = await readBoundedCompareJsonResponse(tracked.response);
      assert.equal(res.ok, true);
    }

    const badContentLengths = [
      String(MAX_COMPARE_FETCH_RESPONSE_BYTES + 1),
      '-10',
      '123abc',
      '1e5',
      '9007199254740993',
      '10\n20',
    ];

    for (const cl of badContentLengths) {
      const tracked = createTrackedResponse({
        headers: {
          'content-type': 'application/json',
          'content-length': cl,
        },
      });
      const res = await readBoundedCompareJsonResponse(tracked.response);
      assert.deepEqual(
        res,
        { ok: false, aborted: false },
        `Expected Content-Length "${cl}" to be rejected`
      );
      assert.equal(tracked.getReaderCount(), 0);
      assert.equal(tracked.getBodyCancelCount(), 1);
    }
  });

  test('readBoundedCompareJsonResponse enforces UTF-8 streaming byte caps, non-blocking cancel/lock teardown, and text()/json() fallbacks', async () => {
    const { readBoundedCompareJsonResponse } = await loadCompareHelpers();
    const encoder = new TextEncoder();

    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1. Multi-byte UTF-8 split mid-character across chunks succeeds at exact byte limit
      const utf8Payload = JSON.stringify({
        ok: true,
        data: [
          { ...SAMPLE_PHONE, display_name: 'Điện thoại thông minh 256GB' },
        ],
      });
      const utf8Bytes = encoder.encode(utf8Payload);
      assert.ok(utf8Bytes.byteLength > utf8Payload.length);
      const splitAt = utf8Bytes.indexOf(0xc4) + 1;
      assert.ok(splitAt > 0 && splitAt < utf8Bytes.byteLength);

      const exactTracked = createTrackedResponse({
        chunks: [utf8Bytes.slice(0, splitAt), utf8Bytes.slice(splitAt)],
      });
      const exactResult = await readBoundedCompareJsonResponse(
        exactTracked.response,
        undefined,
        utf8Bytes.byteLength
      );
      assert.equal(exactResult.ok, true);
      assert.equal(exactTracked.getReaderReleaseCount(), 1);

      // 2. 1 byte over limit cancels reader across all 4 hostile cancel modes without blocking
      for (const cancelMode of CANCEL_MODES) {
        const overTracked = createTrackedResponse({
          headers: {
            'content-type': 'application/json',
            'content-length': '10',
          },
          chunks: [utf8Bytes.slice(0, splitAt), utf8Bytes.slice(splitAt)],
          cancelMode,
        });
        const overResult = await raceWithTimeout(
          readBoundedCompareJsonResponse(
            overTracked.response,
            undefined,
            utf8Bytes.byteLength - 1
          ),
          500,
          `oversized stream ${cancelMode}`
        );
        assert.deepEqual(overResult, { ok: false, aborted: false });
        assert.equal(overTracked.getReaderCancelCount(), 1);
        assert.equal(overTracked.getReaderReleaseCount(), 1);
      }

      // 3. Stalled ReadableStream aborts cleanly via AbortSignal and releases reader lock
      const controller = new AbortController();
      let stalledCancelCount = 0;
      let stalledReleaseCount = 0;
      const stalledRes = {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          getReader() {
            return {
              read: () => new Promise(() => {}),
              cancel() {
                stalledCancelCount += 1;
                return new Promise<void>(() => {});
              },
              releaseLock() {
                stalledReleaseCount += 1;
              },
            };
          },
        },
      } as unknown as Response;

      const stalledPromise = readBoundedCompareJsonResponse(
        stalledRes,
        controller.signal,
        1024
      );
      await Promise.resolve();
      controller.abort();
      const stalledResult = await raceWithTimeout(
        stalledPromise,
        500,
        'stalled stream abort'
      );
      assert.deepEqual(stalledResult, { ok: false, aborted: true });
      assert.equal(stalledCancelCount, 1);
      assert.equal(stalledReleaseCount, 1);

      // 4. Non-Uint8Array stream chunk fails closed and cancels reader
      const nonUint8Tracked = createTrackedResponse({
        chunks: ['not-bytes' as unknown as Uint8Array],
      });
      assert.deepEqual(
        await readBoundedCompareJsonResponse(nonUint8Tracked.response),
        { ok: false, aborted: false }
      );
      assert.equal(nonUint8Tracked.getReaderCancelCount(), 1);
      assert.equal(nonUint8Tracked.getReaderReleaseCount(), 1);

      // 5. Bounded text() fallback enforces UTF-8 byte length (not UTF-16 length)
      const textOverTracked = createTrackedResponse({
        bodyMode: 'null',
        text: async () => utf8Payload,
        json: async () => ({ ok: true, data: [] }),
      });
      assert.deepEqual(
        await readBoundedCompareJsonResponse(
          textOverTracked.response,
          undefined,
          utf8Payload.length
        ),
        { ok: false, aborted: false }
      );
      assert.equal(textOverTracked.getTextCount(), 1);
      assert.equal(textOverTracked.getJsonCount(), 0);

      const textExactTracked = createTrackedResponse({
        bodyMode: 'null',
        text: async () => utf8Payload,
      });
      const textExactRes = await readBoundedCompareJsonResponse(
        textExactTracked.response,
        undefined,
        utf8Bytes.byteLength
      );
      assert.equal(textExactRes.ok, true);

      // 6. Minimal { ok, status, body: { cancel }, json } mock fallback works and enforces size cap
      const minimalOkTracked = createTrackedResponse({
        bodyMode: 'cancel_only',
        headers: null,
        json: async () => ({
          ok: true,
          data: { item: { slug: 'apple-iphone-16-pro' } },
        }),
      });
      const minimalOkRes = await readBoundedCompareJsonResponse(
        minimalOkTracked.response,
        undefined,
        1024
      );
      assert.equal(minimalOkRes.ok, true);
      assert.equal(minimalOkTracked.getJsonCount(), 1);

      const minimalOverTracked = createTrackedResponse({
        bodyMode: 'cancel_only',
        headers: null,
        json: async () => ({
          ok: true,
          data: [{ ...SAMPLE_PHONE, display_name: 'Điện thoại thông minh' }],
        }),
      });
      assert.deepEqual(
        await readBoundedCompareJsonResponse(
          minimalOverTracked.response,
          undefined,
          24
        ),
        { ok: false, aborted: false }
      );
      assert.equal(minimalOverTracked.getBodyCancelCount(), 1);

      const circular: Record<string, unknown> = { ok: true };
      circular.self = circular;
      const circularTracked = createTrackedResponse({
        bodyMode: 'cancel_only',
        headers: null,
        json: async () => circular,
      });
      assert.deepEqual(
        await readBoundedCompareJsonResponse(
          circularTracked.response,
          undefined,
          1024
        ),
        { ok: false, aborted: false }
      );
      assert.equal(circularTracked.getBodyCancelCount(), 1);

      // 7. Hostile non-null body missing both getReader and cancel fails closed before calling json()
      const hostileEmptyBody = createTrackedResponse({
        bodyMode: 'empty_object',
        json: async () => ({ ok: true, data: [] }),
      });
      assert.deepEqual(
        await readBoundedCompareJsonResponse(hostileEmptyBody.response),
        { ok: false, aborted: false }
      );
      assert.equal(hostileEmptyBody.getJsonCount(), 0);

      // 8. Throwing getters on response properties fail closed without throwing
      const throwingResponses: readonly unknown[] = [
        null,
        undefined,
        'not-a-response',
        Object.defineProperty({}, 'ok', {
          get() {
            throw new Error('throwing ok');
          },
        }),
        Object.defineProperty({ ok: true }, 'status', {
          get() {
            throw new Error('throwing status');
          },
        }),
        Object.defineProperty({ ok: true, status: 200 }, 'headers', {
          get() {
            throw new Error('throwing headers');
          },
        }),
        {
          ok: true,
          status: 200,
          headers: {
            get() {
              throw new Error('throwing headers.get');
            },
          },
        },
        Object.defineProperty(
          { ok: true, status: 200, headers: new Headers() },
          'body',
          {
            get() {
              throw new Error('throwing body');
            },
          }
        ),
      ];
      for (const hostile of throwingResponses) {
        assert.deepEqual(await readBoundedCompareJsonResponse(hostile), {
          ok: false,
          aborted: false,
        });
      }

      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(
        unhandledRejections,
        [],
        'Bounded stream cancellation must never emit unhandledRejection'
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('parseCompareItemLookupAnswer and parseCompareAutocompleteAnswer reject non-plain records, missing own ok:true, invalid data, and throwing getters', async () => {
    const {
      parseCompareAutocompleteAnswer,
      parseCompareFullProductAnswer,
      parseCompareItemLookupAnswer,
    } = await loadCompareHelpers();

    // Valid item lookup responses
    assert.equal(
      parseCompareItemLookupAnswer(
        true,
        {
          ok: true,
          data: {
            product: { slug: 'apple-iphone-16-pro-256gb' },
            item: { slug: 'apple-iphone-16-pro' },
          },
        },
        'apple-iphone-16-pro-256gb'
      ),
      'apple-iphone-16-pro'
    );
    assert.equal(
      parseCompareItemLookupAnswer(
        true,
        { ok: true, data: { product: { slug: 'unlinked-256gb' }, item: null } },
        'unlinked-256gb'
      ),
      'unlinked-256gb'
    );

    const throwingOk = Object.defineProperty({}, 'ok', {
      enumerable: true,
      get() {
        throw new Error('boom ok');
      },
    });
    const throwingData = Object.defineProperty({ ok: true }, 'data', {
      enumerable: true,
      get() {
        throw new Error('boom data');
      },
    });
    const throwingItem = {
      ok: true,
      data: Object.defineProperty({}, 'item', {
        enumerable: true,
        get() {
          throw new Error('boom item');
        },
      }),
    };
    const throwingItemSlug = {
      ok: true,
      data: {
        item: Object.defineProperty({}, 'slug', {
          enumerable: true,
          get() {
            throw new Error('boom item.slug');
          },
        }),
      },
    };
    const throwingProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('hostile proxy');
        },
        get() {
          throw new Error('hostile proxy');
        },
      }
    );

    const invalidLookupInputs: readonly unknown[] = [
      null,
      undefined,
      'ok',
      [],
      new Date(),
      Object.create({ ok: true, data: { item: { slug: 'inherited' } } }),
      { ok: false, data: { item: { slug: 'x' } } },
      { ok: 1, data: { item: { slug: 'x' } } },
      { ok: 'true', data: { item: { slug: 'x' } } },
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: 'bad' },
      { ok: true, data: { item: 'not-record' } },
      { ok: true, data: { item: [] } },
      { ok: true, data: { item: Object.create({ slug: 'inherited-item' }) } },
      { ok: true, data: { product: 'not-record' } },
      JSON.parse(
        '{"__proto__":{"polluted":true},"ok":true,"data":{"item":{"slug":"x"}}}'
      ),
      JSON.parse(
        '{"ok":true,"data":{"__proto__":{"polluted":true},"item":{"slug":"x"}}}'
      ),
      throwingOk,
      throwingData,
      throwingItem,
      throwingItemSlug,
      throwingProxy,
    ];

    for (const bad of invalidLookupInputs) {
      assert.equal(
        parseCompareItemLookupAnswer(true, bad, 'apple-iphone-16-pro-256gb'),
        null,
        'Malformed lookup envelope must return null'
      );
    }

    // parseCompareFullProductAnswer rejects unsafe keys and non-plain envelopes
    assert.equal(
      parseCompareFullProductAnswer(
        { ok: true, data: { product: SAMPLE_PHONE } },
        SAMPLE_PHONE.slug
      )?.slug,
      SAMPLE_PHONE.slug
    );
    assert.equal(
      parseCompareFullProductAnswer(
        JSON.parse(
          `{"__proto__":{"p":1},"ok":true,"data":{"product":${JSON.stringify(SAMPLE_PHONE)}}}`
        ),
        SAMPLE_PHONE.slug
      ),
      null
    );
    assert.equal(
      parseCompareFullProductAnswer(throwingData, SAMPLE_PHONE.slug),
      null
    );

    // parseCompareAutocompleteAnswer validates envelope and skips hostile items safely
    const invalidAutocompleteEnvelopes: readonly unknown[] = [
      null,
      undefined,
      [],
      Object.create({ ok: true, data: [SAMPLE_PHONE] }),
      { data: [SAMPLE_PHONE] },
      { ok: false, data: [SAMPLE_PHONE] },
      { ok: 'true', data: [SAMPLE_PHONE] },
      { ok: 1, data: [SAMPLE_PHONE] },
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: {} },
      { ok: true, data: 'not-array' },
      JSON.parse(
        `{"__proto__":{"polluted":true},"ok":true,"data":[${JSON.stringify(SAMPLE_PHONE)}]}`
      ),
      throwingOk,
      throwingData,
      throwingProxy,
    ];

    for (const bad of invalidAutocompleteEnvelopes) {
      assert.equal(
        parseCompareAutocompleteAnswer(bad, 'smartphones', 'en'),
        null,
        'Malformed autocomplete envelope must return null'
      );
    }

    const throwingNestedItem = {
      slug: 'hostile-phone',
      get metadata() {
        throw new Error('throwing metadata getter');
      },
    };
    const throwingDisplayNameItem = {
      slug: 'hostile-name-phone',
      metadata: { category_slug: 'smartphones' },
      get display_name() {
        throw new Error('throwing display_name getter');
      },
    };
    const pollutedItem = JSON.parse(
      `{"__proto__":{"p":1},"slug":"polluted-phone","name":"Polluted","metadata":{"category_slug":"smartphones"}}`
    ) as unknown;
    const sparseArray = new Array(8);
    sparseArray[0] = null;
    sparseArray[1] = 'string-item';
    sparseArray[2] = [];
    sparseArray[3] = Object.create(SAMPLE_PHONE);
    sparseArray[4] = pollutedItem;
    sparseArray[5] = throwingNestedItem;
    sparseArray[6] = throwingDisplayNameItem;
    sparseArray[7] = SAMPLE_PHONE;
    sparseArray.push(SAMPLE_LAPTOP);

    const parsedAutocomplete = parseCompareAutocompleteAnswer(
      { ok: true, data: sparseArray },
      'smartphones',
      'en'
    );
    assert.ok(Array.isArray(parsedAutocomplete));
    assert.equal(parsedAutocomplete.length, 1);
    assert.equal(parsedAutocomplete[0]?.slug, SAMPLE_PHONE.slug);
    assert.equal(parsedAutocomplete[0]?.name, 'iPhone 16 Pro 256GB');

    // Validated top-level json.category matching activeCategory keeps rows that
    // omit metadata.category_slug and specifications.category_slug without
    // overriding explicit conflicting canonical row categories (DOS/Rate#7101).
    const envelopeFallbackRows = parseCompareAutocompleteAnswer(
      {
        ok: true,
        category: 'smartphones',
        data: [
          {
            slug: 'alpha-x1-128gb',
            name: 'Alpha X1 128GB',
          },
          {
            slug: 'gigabyte-gs25f14',
            name: 'Gigabyte GS25F14',
          },
          {
            slug: 'explicit-monitor-row',
            name: 'Explicit Monitor Row',
            metadata: { category_slug: 'monitors' },
          },
          {
            slug: 'explicit-spec-laptop',
            name: 'Explicit Spec Laptop',
            specifications: { category_slug: 'laptops' },
          },
          {
            slug: 'meta-preserved-phone',
            name: 'Meta Preserved Phone',
            metadata: { brand: 'Acme' },
          },
        ],
      },
      'smartphones',
      'en'
    );
    assert.ok(Array.isArray(envelopeFallbackRows));
    assert.deepEqual(
      envelopeFallbackRows.map((row) => row.slug),
      ['alpha-x1-128gb', 'gigabyte-gs25f14', 'meta-preserved-phone']
    );
    for (const row of envelopeFallbackRows) {
      assert.equal(
        (row.metadata as Record<string, unknown> | undefined)?.category_slug,
        'smartphones'
      );
    }
    assert.equal(
      (envelopeFallbackRows[2]?.metadata as Record<string, unknown> | undefined)
        ?.brand,
      'Acme'
    );

    // Mismatched or non-canonical top-level category must not bypass matching.
    const mismatchedEnvelope = parseCompareAutocompleteAnswer(
      {
        ok: true,
        category: 'laptops',
        data: [
          {
            slug: 'ambiguous-monitor-row',
            name: 'Gigabyte GS25F14',
          },
        ],
      },
      'monitors',
      'en'
    );
    assert.deepEqual(mismatchedEnvelope, []);

    // Hostile throwing category getter fails closed with null.
    const throwingCategoryEnvelope = {
      ok: true,
      data: [SAMPLE_PHONE],
      get category(): string {
        throw new Error('throwing category getter');
      },
    };
    assert.equal(
      parseCompareAutocompleteAnswer(
        throwingCategoryEnvelope,
        'smartphones',
        'en'
      ),
      null
    );

    // Hostile nested metadata.category_slug getter skips only that entry.
    const throwingRowCat = {
      slug: 'throwing-row-cat',
      name: 'Throwing Row Cat',
      metadata: {
        get category_slug(): string {
          throw new Error('throwing row category_slug getter');
        },
      },
    };
    const skippedThrowingRowCat = parseCompareAutocompleteAnswer(
      {
        ok: true,
        category: 'smartphones',
        data: [throwingRowCat, { slug: 'ok-phone', name: 'OK Phone' }],
      },
      'smartphones',
      'en'
    );
    assert.deepEqual(
      skippedThrowingRowCat?.map((row) => row.slug),
      ['ok-phone']
    );
  });

  test('startCompareItemLookup and fetchCompareFullProductRow enforce 204/205, opaque, redirected, content-type, and byte caps', async () => {
    const { fetchCompareFullProductRow, startCompareItemLookup } =
      await loadCompareHelpers();

    // startCompareItemLookup rejects 204, 205, opaque, redirected, non-JSON, oversize
    for (const opts of [
      { ok: true, status: 204 },
      { ok: true, status: 205 },
      { ok: true, status: 200, type: 'opaque' },
      { ok: true, status: 200, redirected: true },
      {
        ok: true,
        status: 200,
        headers: { 'content-type': 'text/html' },
      },
      {
        ok: true,
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-length': '99999999',
        },
      },
    ] as ReadonlyArray<Parameters<typeof createTrackedResponse>[0]>) {
      const tracked = createTrackedResponse(opts);
      const pending = new Map<string, AbortController>();
      const settled: Array<{ slug: string; itemSlug: string | null }> = [];

      startCompareItemLookup(
        'bad-item',
        pending,
        (slug, itemSlug) => settled.push({ slug, itemSlug }),
        (async () => tracked.response) as typeof fetch
      );

      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(settled, [{ slug: 'bad-item', itemSlug: null }]);
      assert.equal(tracked.getBodyCancelCount(), 1);
      assert.equal(pending.size, 0);
    }

    // fetchCompareFullProductRow: valid 200 JSON succeeds and passes redirect: 'error'
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        JSON.stringify({ ok: true, data: { product: SAMPLE_PHONE } }),
        {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        }
      );
    }) as typeof fetch;

    const okController = new AbortController();
    const row = await fetchCompareFullProductRow(
      SAMPLE_PHONE.slug,
      'vi',
      okController.signal
    );
    assert.equal(
      capturedUrl,
      `/api/v1/rate/products/${encodeURIComponent(SAMPLE_PHONE.slug)}?locale=vi`
    );
    assert.equal(capturedInit?.redirect, 'error');
    assert.equal(row?.slug, SAMPLE_PHONE.slug);

    // fetchCompareFullProductRow rejects 204 and cancels unread body
    const res204 = createTrackedResponse({ ok: true, status: 204 });
    globalThis.fetch = (async () => res204.response) as typeof fetch;
    const row204 = await fetchCompareFullProductRow(
      SAMPLE_PHONE.slug,
      'vi',
      new AbortController().signal
    );
    assert.equal(row204, null);
    assert.equal(res204.getBodyCancelCount(), 1);
  });

  test('runCompareRemoteAutocompleteSearch guards finally setIsSearching(false) against aborted/superseded searches and unmount', async () => {
    const { runCompareRemoteAutocompleteSearch } = await loadCompareHelpers();

    // 1. Superseded search A settling late (resolve) MUST NOT clear search B's active spinner or overwrite results
    {
      const ownership = {
        mountedRef: { current: true },
        generationRef: { current: 1 },
      };
      const searchingLog: boolean[] = [];
      const resultsLog: string[][] = [];

      const deferredA = createDeferred<Response>();
      const deferredB = createDeferred<Response>();
      const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> =
        [];

      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        fetchCalls.push({ url, init });
        return url.includes('q=ip') && !url.includes('q=iph')
          ? deferredA.promise
          : deferredB.promise;
      }) as typeof fetch;

      const controllerA = new AbortController();
      const promiseA = runCompareRemoteAutocompleteSearch({
        activeCategory: 'smartphones',
        q: 'ip',
        locale: 'en',
        controller: controllerA,
        generation: 1,
        ownership,
        callbacks: {
          setRemoteResults: (rows) => resultsLog.push(rows.map((r) => r.slug)),
          setIsSearching: (s) => searchingLog.push(s),
        },
      });

      assert.deepEqual(searchingLog, [true]);
      assert.equal(fetchCalls[0]?.init?.redirect, 'error');

      // Newer keystroke supersedes search A before search A settles
      controllerA.abort();
      ownership.generationRef.current = 2;

      const controllerB = new AbortController();
      const promiseB = runCompareRemoteAutocompleteSearch({
        activeCategory: 'smartphones',
        q: 'iph',
        locale: 'en',
        controller: controllerB,
        generation: 2,
        ownership,
        callbacks: {
          setRemoteResults: (rows) => resultsLog.push(rows.map((r) => r.slug)),
          setIsSearching: (s) => searchingLog.push(s),
        },
      });

      assert.deepEqual(searchingLog, [true, true]);

      // Search A resolves late -> must cancel unread body, return 'aborted', and NOT emit false to searchingLog
      const lateTrackedA = createTrackedResponse({
        chunks: [
          new TextEncoder().encode(
            JSON.stringify({ ok: true, data: [SECOND_PHONE] })
          ),
        ],
      });
      deferredA.resolve(lateTrackedA.response);
      assert.equal(await promiseA, 'aborted');
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(lateTrackedA.getBodyCancelCount(), 1);
      assert.deepEqual(
        searchingLog,
        [true, true],
        'Aborted search A must never clear active spinner of search B'
      );
      assert.deepEqual(resultsLog, []);

      // Search B resolves -> commits results and clears spinner
      deferredB.resolve(
        new Response(JSON.stringify({ ok: true, data: [SAMPLE_PHONE] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
      assert.equal(await promiseB, 'committed');
      assert.deepEqual(resultsLog, [[SAMPLE_PHONE.slug]]);
      assert.deepEqual(searchingLog, [true, true, false]);
    }

    // 2. Superseded search rejecting with AbortError MUST NOT clear newer search's spinner
    {
      const ownership = {
        mountedRef: { current: true },
        generationRef: { current: 1 },
      };
      const searchingLog: boolean[] = [];
      const deferredA = createDeferred<Response>();

      globalThis.fetch = (() => deferredA.promise) as typeof fetch;

      const controllerA = new AbortController();
      const promiseA = runCompareRemoteAutocompleteSearch({
        activeCategory: 'smartphones',
        q: 'sa',
        locale: 'vi',
        controller: controllerA,
        generation: 1,
        ownership,
        callbacks: {
          setRemoteResults: () => {},
          setIsSearching: (s) => searchingLog.push(s),
        },
      });

      controllerA.abort();
      ownership.generationRef.current = 2;
      deferredA.reject(new DOMException('Aborted', 'AbortError'));
      assert.equal(await promiseA, 'aborted');
      assert.deepEqual(searchingLog, [true]);
    }

    // 3. Unmounted component mid-flight MUST NOT call setRemoteResults or setIsSearching(false)
    {
      const ownership = {
        mountedRef: { current: true },
        generationRef: { current: 1 },
      };
      const searchingLog: boolean[] = [];
      const resultsLog: unknown[] = [];
      const deferred = createDeferred<Response>();

      globalThis.fetch = (() => deferred.promise) as typeof fetch;

      const controller = new AbortController();
      const pending = runCompareRemoteAutocompleteSearch({
        activeCategory: 'smartphones',
        q: 'iphone',
        locale: 'en',
        controller,
        generation: 1,
        ownership,
        callbacks: {
          setRemoteResults: (rows) => resultsLog.push(rows),
          setIsSearching: (s) => searchingLog.push(s),
        },
      });

      ownership.mountedRef.current = false;
      const lateResponse = createTrackedResponse({});
      deferred.resolve(lateResponse.response);

      assert.equal(await pending, 'aborted');
      await Promise.resolve();
      assert.equal(lateResponse.getBodyCancelCount(), 1);
      assert.deepEqual(resultsLog, []);
      assert.deepEqual(searchingLog, [true]);
    }

    // 4. Non-aborted current search failure (204 / network error) STILL clears spinner in finally
    {
      const ownership = {
        mountedRef: { current: true },
        generationRef: { current: 5 },
      };
      const searchingLog: boolean[] = [];
      const res204 = createTrackedResponse({ ok: true, status: 204 });
      globalThis.fetch = (async () => res204.response) as typeof fetch;

      const outcome = await runCompareRemoteAutocompleteSearch({
        activeCategory: 'smartphones',
        q: 'iphone',
        locale: 'en',
        controller: new AbortController(),
        generation: 5,
        ownership,
        callbacks: {
          setRemoteResults: () => {
            throw new Error('should not commit on 204');
          },
          setIsSearching: (s) => searchingLog.push(s),
        },
      });

      assert.equal(outcome, 'error');
      assert.equal(res204.getBodyCancelCount(), 1);
      assert.deepEqual(searchingLog, [true, false]);
    }
  });
});
