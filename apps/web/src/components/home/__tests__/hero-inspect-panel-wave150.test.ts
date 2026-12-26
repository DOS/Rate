import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { UrlInspectionResult } from '@/lib/rate-domain';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const heroInspectPanelPath = path.resolve(testDir, '../HeroInspectPanel.tsx');
const wave150TestPath = fileURLToPath(import.meta.url);

let cssStubbed = false;
function stubCssExtension(): void {
  if (cssStubbed) return;
  cssStubbed = true;
  const moduleWithExtensions = Module as unknown as {
    _extensions?: Record<
      string,
      (mod: { exports: unknown }, filename: string) => void
    >;
  };
  if (moduleWithExtensions._extensions) {
    moduleWithExtensions._extensions['.css'] = (mod) => {
      mod.exports = new Proxy(
        {},
        {
          get: (_target, prop) => (typeof prop === 'string' ? prop : ''),
        }
      );
    };
  }
}

async function loadHeroInspectModule() {
  stubCssExtension();
  return await import('../HeroInspectPanel');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

const VALID_INSPECT_DATA = {
  query: 'https://shopee.vn/item-i.88201679.27110898667',
  parsedUrl: { platform: 'shopee' },
  masterProduct: {
    id: 'mp-5401',
    slug: 'iphone-16-128gb',
    name: 'iPhone 16 128GB',
    brand: 'Apple',
    images: [],
  },
  merchantProfile: null,
  matchedOffer: null,
  allOffers: [],
  discountAnalysis: null,
  priceHistory: null,
  reviewSummary: null,
  radarSignal: null,
};

describe('HeroInspectPanel Wave 150 static source invariants', () => {
  test('enforces signal-aware bounded JSON reads, fetch hardening options, timeout cleanup, Clear-button abort helper, and zero em/en-dashes', () => {
    const src = fs.readFileSync(heroInspectPanelPath, 'utf8');
    const testSrc = fs.readFileSync(wave150TestPath, 'utf8');

    const signalReadMatches = src.match(
      /readBoundedHeroJson\(\s*resp,\s*undefined,\s*controller\.signal\s*\)/g
    );
    assert.ok(
      signalReadMatches && signalReadMatches.length >= 2,
      'HeroInspectPanel must pass controller.signal to readBoundedHeroJson on both error and success paths'
    );
    assert.match(src, /cache:\s*'no-store'/);
    assert.match(src, /credentials:\s*'same-origin'/);
    assert.match(src, /headers:\s*\{\s*Accept:\s*'application\/json'\s*\}/);
    assert.match(src, /redirect:\s*'error'/);
    assert.match(src, /signal:\s*controller\.signal/);
    assert.match(src, /clearTimeout\(timeoutId\)/);
    assert.match(src, /clearHeroUrlInspectionState\(lookupAbortRef,/);

    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(testSrc), false);
  });
});

describe('HeroInspectPanel Wave 150 fetch options and status/content-type hardening', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('sends no-store cache, same-origin credentials, Accept application/json, redirect error, and AbortSignal', async () => {
    const { startHeroUrlLookupFetch } = await loadHeroInspectModule();
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const lookupAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const events: string[] = [];

    globalThis.fetch = (async (
      url: string | URL | Request,
      init?: RequestInit
    ) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(
        JSON.stringify({ ok: true, data: VALID_INSPECT_DATA }),
        {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        }
      );
    }) as typeof fetch;

    await startHeroUrlLookupFetch(
      'https://shopee.vn/item-i.88201679.27110898667',
      'en',
      lookupAbortRef,
      {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: (data) => events.push(`success:${data.masterProduct?.slug}`),
        onError: (msg) => events.push(`error:${msg}`),
        onClearLoading: () => events.push('clearLoading'),
        fallbackLookupFailedMessage: 'Lookup failed',
        fallbackConnectionMessage: 'Connection error',
      }
    );

    assert.equal(
      capturedUrl,
      '/api/v1/rate/lookup?q=https%3A%2F%2Fshopee.vn%2Fitem-i.88201679.27110898667&locale=en'
    );
    assert.equal(capturedInit?.cache, 'no-store');
    assert.equal(capturedInit?.credentials, 'same-origin');
    assert.equal(capturedInit?.redirect, 'error');
    assert.deepEqual(capturedInit?.headers, { Accept: 'application/json' });
    assert.ok(capturedInit?.signal instanceof AbortSignal);
    assert.equal(capturedInit?.signal?.aborted, false);
    assert.equal(lookupAbortRef.current, null);
    assert.deepEqual(events, [
      'start',
      'success:iphone-16-128gb',
      'clearLoading',
    ]);
  });

  test('fails closed on non-object, revoked Proxy, and throwing resp getters while cancelling unread bodies', async () => {
    const { startHeroUrlLookupFetch } = await loadHeroInspectModule();

    for (const [badResp, expectedErr] of [
      [null, 'Lookup failed'],
      [undefined, 'Lookup failed'],
      ['not-a-response', 'Lookup failed'],
      [42, 'Lookup failed'],
      [makeRevokedProxy({}), 'Connection error'],
      [
        {
          ok: true,
          status: 200,
          headers: makeRevokedProxy({}),
          body: makeRevokedProxy({}),
        },
        'Lookup failed',
      ],
    ] as const) {
      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const events: string[] = [];
      globalThis.fetch = (async () =>
        badResp as unknown as Response) as typeof fetch;

      await startHeroUrlLookupFetch(
        'https://shopee.vn/item-i.1.2',
        'vi',
        lookupAbortRef,
        {
          isMounted: () => true,
          onStart: () => events.push('start'),
          onSuccess: () => events.push('success'),
          onError: (msg) => events.push(`error:${msg}`),
          onClearLoading: () => events.push('clearLoading'),
          fallbackLookupFailedMessage: 'Lookup failed',
          fallbackConnectionMessage: 'Connection error',
        }
      );

      assert.deepEqual(events, [
        'start',
        `error:${expectedErr}`,
        'clearLoading',
      ]);
      assert.equal(lookupAbortRef.current, null);
    }

    for (const prop of [
      'ok',
      'status',
      'type',
      'redirected',
      'headers',
    ] as const) {
      let bodyCancelled = false;
      let textCalled = false;
      const throwingResp: Record<string, unknown> = {
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            bodyCancelled = true;
            return Promise.resolve();
          },
        },
        text: async () => {
          textCalled = true;
          return JSON.stringify({ ok: true, data: VALID_INSPECT_DATA });
        },
      };
      Object.defineProperty(throwingResp, prop, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`${prop} getter exploded`);
        },
      });

      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const events: string[] = [];
      globalThis.fetch = (async () =>
        throwingResp as unknown as Response) as typeof fetch;

      await startHeroUrlLookupFetch(
        'https://shopee.vn/item-i.1.2',
        'vi',
        lookupAbortRef,
        {
          isMounted: () => true,
          onStart: () => events.push('start'),
          onSuccess: () => events.push('success'),
          onError: (msg) => events.push(`error:${msg}`),
          onClearLoading: () => events.push('clearLoading'),
          fallbackLookupFailedMessage: 'Lookup failed',
          fallbackConnectionMessage: 'Connection error',
        }
      );

      assert.equal(
        bodyCancelled,
        true,
        `throwing ${prop} getter must cancel unread body`
      );
      assert.equal(textCalled, false);
      assert.deepEqual(events, [
        'start',
        'error:Lookup failed',
        'clearLoading',
      ]);
    }

    // Throwing headers.get() fails closed and cancels unread body
    let headersGetCancelled = false;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: {
          get() {
            throw new Error('headers.get boom');
          },
        },
        body: {
          cancel: () => {
            headersGetCancelled = true;
            return Promise.resolve();
          },
        },
        text: async () =>
          JSON.stringify({ ok: true, data: VALID_INSPECT_DATA }),
      }) as unknown as Response) as typeof fetch;

    const events: string[] = [];
    await startHeroUrlLookupFetch(
      'https://shopee.vn/item-i.1.2',
      'vi',
      { current: null },
      {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: () => events.push('success'),
        onError: (msg) => events.push(`error:${msg}`),
        onClearLoading: () => events.push('clearLoading'),
        fallbackLookupFailedMessage: 'Lookup failed',
        fallbackConnectionMessage: 'Connection error',
      }
    );
    assert.equal(headersGetCancelled, true);
    assert.deepEqual(events, ['start', 'error:Lookup failed', 'clearLoading']);
  });

  test('explicitly rejects 204, 205, 1xx, 3xx, non-200..299, opaque, redirected, and inconsistent ok/status responses with unread body cancel', async () => {
    const { startHeroUrlLookupFetch } = await loadHeroInspectModule();

    const rejectedCases: Array<{
      label: string;
      init: Record<string, unknown>;
    }> = [
      { label: '204 No Content (ok=true)', init: { ok: true, status: 204 } },
      { label: '204 No Content (ok=false)', init: { ok: false, status: 204 } },
      { label: '205 Reset Content (ok=true)', init: { ok: true, status: 205 } },
      {
        label: '205 Reset Content (ok=false)',
        init: { ok: false, status: 205 },
      },
      { label: '100 Continue', init: { ok: true, status: 100 } },
      { label: '102 Processing', init: { ok: false, status: 102 } },
      { label: '301 Redirect', init: { ok: false, status: 301 } },
      { label: '302 Redirect (ok=true)', init: { ok: true, status: 302 } },
      { label: '304 Not Modified', init: { ok: false, status: 304 } },
      { label: '600 Out of Range', init: { ok: false, status: 600 } },
      { label: 'NaN status', init: { ok: true, status: Number.NaN } },
      { label: 'string status', init: { ok: true, status: '200' } },
      { label: 'undefined status', init: { ok: true, status: undefined } },
      { label: 'ok=true with status=500', init: { ok: true, status: 500 } },
      { label: 'ok=false with status=200', init: { ok: false, status: 200 } },
      { label: 'truthy non-boolean ok', init: { ok: 1, status: 200 } },
      {
        label: 'redirected=true',
        init: { ok: true, status: 200, redirected: true },
      },
      {
        label: 'opaque response',
        init: { ok: true, status: 200, type: 'opaque' },
      },
      {
        label: 'opaqueredirect response',
        init: { ok: true, status: 200, type: 'opaqueredirect' },
      },
    ];

    for (const tc of rejectedCases) {
      let bodyCancelled = false;
      let textCalled = false;
      const events: string[] = [];
      globalThis.fetch = (async () =>
        ({
          ...tc.init,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            cancel: () => {
              bodyCancelled = true;
              return Promise.resolve();
            },
          },
          text: async () => {
            textCalled = true;
            return JSON.stringify({ ok: true, data: VALID_INSPECT_DATA });
          },
        }) as unknown as Response) as typeof fetch;

      await startHeroUrlLookupFetch(
        'https://shopee.vn/item-i.1.2',
        'en',
        { current: null },
        {
          isMounted: () => true,
          onStart: () => events.push('start'),
          onSuccess: () => events.push('success'),
          onError: (msg) => events.push(`error:${msg}`),
          onClearLoading: () => events.push('clearLoading'),
          fallbackLookupFailedMessage: 'Lookup failed',
          fallbackConnectionMessage: 'Connection error',
        }
      );

      assert.equal(bodyCancelled, true, `${tc.label} must cancel unread body`);
      assert.equal(textCalled, false, `${tc.label} must not read body`);
      assert.deepEqual(
        events,
        ['start', 'error:Lookup failed', 'clearLoading'],
        `${tc.label} must surface fallbackLookupFailedMessage`
      );
    }

    // Real Fetch API 204 and 205 responses
    for (const status of [204, 205] as const) {
      const events: string[] = [];
      globalThis.fetch = (async () =>
        new Response(null, {
          status,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;

      await startHeroUrlLookupFetch(
        'https://shopee.vn/item-i.1.2',
        'en',
        { current: null },
        {
          isMounted: () => true,
          onStart: () => events.push('start'),
          onSuccess: () => events.push('success'),
          onError: (msg) => events.push(`error:${msg}`),
          onClearLoading: () => events.push('clearLoading'),
          fallbackLookupFailedMessage: 'Lookup failed',
          fallbackConnectionMessage: 'Connection error',
        }
      );
      assert.deepEqual(events, [
        'start',
        'error:Lookup failed',
        'clearLoading',
      ]);
    }
  });

  test('strictly validates JSON Content-Type before reading both error and success bodies', async () => {
    const { startHeroUrlLookupFetch } = await loadHeroInspectModule();

    const invalidContentTypes: Array<string | null> = [
      null,
      '',
      '   ',
      'text/html',
      'text/html; comment=application/json',
      'application/json, text/html',
      'application/json\u0000',
      'application/json\uD800',
      'application/+json',
      'application/json; ' + 'a'.repeat(520),
    ];

    for (const isSuccessPath of [true, false]) {
      for (const ct of invalidContentTypes) {
        let bodyCancelled = false;
        let bodyRead = false;
        const events: string[] = [];
        globalThis.fetch = (async () =>
          ({
            ok: isSuccessPath,
            status: isSuccessPath ? 200 : 429,
            headers: {
              get: (name: string) =>
                name.toLowerCase() === 'content-type' ? ct : null,
            },
            body: {
              cancel: () => {
                bodyCancelled = true;
                return Promise.resolve();
              },
            },
            text: async () => {
              bodyRead = true;
              return JSON.stringify(
                isSuccessPath
                  ? { ok: true, data: VALID_INSPECT_DATA }
                  : { ok: false, error: 'Should never be read' }
              );
            },
          }) as unknown as Response) as typeof fetch;

        await startHeroUrlLookupFetch(
          'https://shopee.vn/item-i.1.2',
          'en',
          { current: null },
          {
            isMounted: () => true,
            onStart: () => events.push('start'),
            onSuccess: () => events.push('success'),
            onError: (msg) => events.push(`error:${msg}`),
            onClearLoading: () => events.push('clearLoading'),
            fallbackLookupFailedMessage: 'Lookup failed',
            fallbackConnectionMessage: 'Connection error',
          }
        );

        assert.equal(
          bodyCancelled,
          true,
          `path=${isSuccessPath ? '200' : '429'} ct=${String(ct).slice(0, 40)} must cancel unread body`
        );
        assert.equal(
          bodyRead,
          false,
          `path=${isSuccessPath ? '200' : '429'} ct=${String(ct).slice(0, 40)} must not read body`
        );
        assert.deepEqual(events, [
          'start',
          'error:Lookup failed',
          'clearLoading',
        ]);
      }
    }

    // Valid +json media type works on both error and success paths
    const errEvents: string[] = [];
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: 'Quota exceeded' }), {
        status: 429,
        headers: { 'content-type': 'application/problem+json; charset=utf-8' },
      })) as typeof fetch;
    await startHeroUrlLookupFetch(
      'https://shopee.vn/item-i.1.2',
      'en',
      { current: null },
      {
        isMounted: () => true,
        onStart: () => errEvents.push('start'),
        onSuccess: () => errEvents.push('success'),
        onError: (msg) => errEvents.push(`error:${msg}`),
        onClearLoading: () => errEvents.push('clearLoading'),
        fallbackLookupFailedMessage: 'Lookup failed',
        fallbackConnectionMessage: 'Connection error',
      }
    );
    assert.deepEqual(errEvents, [
      'start',
      'error:Quota exceeded',
      'clearLoading',
    ]);

    const okEvents: string[] = [];
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, data: VALID_INSPECT_DATA }), {
        status: 200,
        headers: { 'content-type': 'application/vnd.rate+json; charset=utf-8' },
      })) as typeof fetch;
    await startHeroUrlLookupFetch(
      'https://shopee.vn/item-i.1.2',
      'en',
      { current: null },
      {
        isMounted: () => true,
        onStart: () => okEvents.push('start'),
        onSuccess: (d) => okEvents.push(`success:${d.masterProduct?.slug}`),
        onError: (msg) => okEvents.push(`error:${msg}`),
        onClearLoading: () => okEvents.push('clearLoading'),
        fallbackLookupFailedMessage: 'Lookup failed',
        fallbackConnectionMessage: 'Connection error',
      }
    );
    assert.deepEqual(okEvents, [
      'start',
      'success:iphone-16-128gb',
      'clearLoading',
    ]);

    // Unsafe __proto__ own key in top-level JSON envelope fails closed
    const protoEvents: string[] = [];
    globalThis.fetch = (async () =>
      new Response(
        '{"ok":true,"data":{"query":"https://shopee.vn/item-i.1.2"},"__proto__":{"polluted":true}}',
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      )) as typeof fetch;
    await startHeroUrlLookupFetch(
      'https://shopee.vn/item-i.1.2',
      'en',
      { current: null },
      {
        isMounted: () => true,
        onStart: () => protoEvents.push('start'),
        onSuccess: () => protoEvents.push('success'),
        onError: (msg) => protoEvents.push(`error:${msg}`),
        onClearLoading: () => protoEvents.push('clearLoading'),
        fallbackLookupFailedMessage: 'Lookup failed',
        fallbackConnectionMessage: 'Connection error',
      }
    );
    assert.deepEqual(protoEvents, [
      'start',
      'error:Lookup failed',
      'clearLoading',
    ]);
  });
});

describe('HeroInspectPanel Wave 150 signal reads, timeouts, unsolicited AbortError, and Clear races', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('passes controller.signal into readBoundedHeroJson so abort cancels stalled streams on both 200 and 429 paths', async () => {
    const { startHeroUrlLookupFetch } = await loadHeroInspectModule();

    for (const [status, ok] of [
      [200, true],
      [429, false],
    ] as const) {
      let readerCancelled = false;
      let lockReleased = false;
      let readStarted!: () => void;
      const readStartedPromise = new Promise<void>((resolve) => {
        readStarted = resolve;
      });
      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const events: string[] = [];

      globalThis.fetch = (async () =>
        ({
          ok,
          status,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            getReader: () => ({
              read: () => {
                readStarted();
                return new Promise<never>(() => {});
              },
              cancel: () => {
                readerCancelled = true;
                return new Promise<void>(() => {});
              },
              releaseLock: () => {
                lockReleased = true;
              },
            }),
          },
        }) as unknown as Response) as typeof fetch;

      const pending = startHeroUrlLookupFetch(
        'https://shopee.vn/item-stalled',
        'vi',
        lookupAbortRef,
        {
          isMounted: () => true,
          onStart: () => events.push('start'),
          onSuccess: () => events.push('success'),
          onError: (msg) => events.push(`error:${msg}`),
          onClearLoading: () => events.push('clearLoading'),
          fallbackLookupFailedMessage: 'Lookup failed',
          fallbackConnectionMessage: 'Connection error',
        }
      );

      await readStartedPromise;
      lookupAbortRef.current?.abort();
      await pending;

      assert.equal(
        readerCancelled,
        true,
        `status=${status} stalled stream must be cancelled on abort`
      );
      assert.equal(
        lockReleased,
        true,
        `status=${status} reader lock must be released on abort`
      );
      assert.equal(lookupAbortRef.current, null);
      assert.deepEqual(events, ['start', 'clearLoading']);
    }
  });

  test('times out stalled fetch (both signal-honoring and signal-ignoring) and surfaces fallbackConnectionMessage', async () => {
    const { startHeroUrlLookupFetch } = await loadHeroInspectModule();

    // 1. fetch() honors signal and rejects with AbortError on timeout
    {
      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const events: string[] = [];
      let observedSignal: AbortSignal | undefined;

      globalThis.fetch = ((
        _url: string | URL | Request,
        init?: RequestInit
      ) => {
        observedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Signal aborted by timeout');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }) as typeof fetch;

      await startHeroUrlLookupFetch(
        'https://shopee.vn/item-timeout-1',
        'en',
        lookupAbortRef,
        {
          isMounted: () => true,
          timeoutMs: 25,
          onStart: () => events.push('start'),
          onSuccess: () => events.push('success'),
          onError: (msg) => events.push(`error:${msg}`),
          onClearLoading: () => events.push('clearLoading'),
          fallbackLookupFailedMessage: 'Lookup failed',
          fallbackConnectionMessage: 'Connection error',
        }
      );

      assert.equal(observedSignal?.aborted, true);
      assert.equal(lookupAbortRef.current, null);
      assert.deepEqual(events, [
        'start',
        'error:Connection error',
        'clearLoading',
      ]);
    }

    // 2. fetch() ignores signal and resolves late after timeout: late unread body is cancelled
    {
      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const events: string[] = [];
      let resolveLate!: (resp: Response) => void;
      let lateBodyCancelled = false;

      globalThis.fetch = (() =>
        new Promise<Response>((resolve) => {
          resolveLate = resolve;
        })) as typeof fetch;

      await startHeroUrlLookupFetch(
        'https://shopee.vn/item-timeout-2',
        'en',
        lookupAbortRef,
        {
          isMounted: () => true,
          timeoutMs: 25,
          onStart: () => events.push('start'),
          onSuccess: () => events.push('success'),
          onError: (msg) => events.push(`error:${msg}`),
          onClearLoading: () => events.push('clearLoading'),
          fallbackLookupFailedMessage: 'Lookup failed',
          fallbackConnectionMessage: 'Connection error',
        }
      );

      assert.equal(lookupAbortRef.current, null);
      assert.deepEqual(events, [
        'start',
        'error:Connection error',
        'clearLoading',
      ]);

      resolveLate({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            lateBodyCancelled = true;
            return Promise.resolve();
          },
        },
      } as unknown as Response);
      await Promise.resolve();
      assert.equal(lateBodyCancelled, true);
    }
  });

  test('times out stalled response body streams on both 200 and 429 paths and surfaces fallbackConnectionMessage', async () => {
    const { startHeroUrlLookupFetch } = await loadHeroInspectModule();

    for (const [status, ok] of [
      [200, true],
      [429, false],
    ] as const) {
      let readerCancelled = false;
      let lockReleased = false;
      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const events: string[] = [];

      globalThis.fetch = (async () =>
        ({
          ok,
          status,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            getReader: () => ({
              read: () => new Promise<never>(() => {}),
              cancel: () => {
                readerCancelled = true;
                return Promise.resolve();
              },
              releaseLock: () => {
                lockReleased = true;
              },
            }),
          },
        }) as unknown as Response) as typeof fetch;

      await startHeroUrlLookupFetch(
        'https://shopee.vn/item-stream-timeout',
        'vi',
        lookupAbortRef,
        {
          isMounted: () => true,
          timeoutMs: 25,
          onStart: () => events.push('start'),
          onSuccess: () => events.push('success'),
          onError: (msg) => events.push(`error:${msg}`),
          onClearLoading: () => events.push('clearLoading'),
          fallbackLookupFailedMessage: 'Lookup failed',
          fallbackConnectionMessage: 'Connection error',
        }
      );

      assert.equal(readerCancelled, true);
      assert.equal(lockReleased, true);
      assert.equal(lookupAbortRef.current, null);
      assert.deepEqual(events, [
        'start',
        'error:Connection error',
        'clearLoading',
      ]);
    }
  });

  test('does not swallow unsolicited network AbortError when controller.signal was not aborted', async () => {
    const { startHeroUrlLookupFetch } = await loadHeroInspectModule();

    const errors: unknown[] = [
      Object.assign(new Error('The operation was aborted by upstream'), {
        name: 'AbortError',
      }),
      new DOMException('Network aborted', 'AbortError'),
      new TypeError('Failed to fetch'),
    ];

    for (const err of errors) {
      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const events: string[] = [];
      let capturedSignal: AbortSignal | undefined;

      globalThis.fetch = (async (
        _url: string | URL | Request,
        init?: RequestInit
      ) => {
        capturedSignal = init?.signal ?? undefined;
        throw err;
      }) as typeof fetch;

      await startHeroUrlLookupFetch(
        'https://shopee.vn/item-unsolicited-abort',
        'vi',
        lookupAbortRef,
        {
          isMounted: () => true,
          onStart: () => events.push('start'),
          onSuccess: () => events.push('success'),
          onError: (msg) => events.push(`error:${msg}`),
          onClearLoading: () => events.push('clearLoading'),
          fallbackLookupFailedMessage: 'Lookup failed',
          fallbackConnectionMessage: 'Connection error',
        }
      );

      assert.equal(capturedSignal?.aborted, false);
      assert.equal(lookupAbortRef.current, null);
      assert.deepEqual(events, [
        'start',
        'error:Connection error',
        'clearLoading',
      ]);
    }

    // Unmounted state still suppresses unsolicited AbortError cleanly
    const unmountedEvents: string[] = [];
    let mounted = true;
    globalThis.fetch = (async () => {
      mounted = false;
      const err = new Error('Late network abort after unmount');
      err.name = 'AbortError';
      throw err;
    }) as typeof fetch;

    await startHeroUrlLookupFetch(
      'https://shopee.vn/item-unmounted-abort',
      'vi',
      { current: null },
      {
        isMounted: () => mounted,
        onStart: () => unmountedEvents.push('start'),
        onSuccess: () => unmountedEvents.push('success'),
        onError: (msg) => unmountedEvents.push(`error:${msg}`),
        onClearLoading: () => unmountedEvents.push('clearLoading'),
        fallbackLookupFailedMessage: 'Lookup failed',
        fallbackConnectionMessage: 'Connection error',
      }
    );
    assert.deepEqual(unmountedEvents, ['start']);
  });

  test('clearHeroUrlInspectionState aborts in-flight lookup, clears ref, resets isInspecting, and prevents stale response repopulation', async () => {
    const { clearHeroUrlInspectionState, startHeroUrlLookupFetch } =
      await loadHeroInspectModule();

    // 1. Clear during pending fetch(): late resolved Response cannot repopulate UI
    {
      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      let query = 'https://shopee.vn/item-clear-race';
      let result: UrlInspectionResult | null = null;
      let error: string | null = 'previous error';
      let isInspecting = false;
      let resolveFetch!: (resp: Response) => void;
      let lateBodyCancelled = false;
      let capturedSignal: AbortSignal | undefined;

      globalThis.fetch = ((
        _url: string | URL | Request,
        init?: RequestInit
      ) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      }) as typeof fetch;

      const pending = startHeroUrlLookupFetch(query, 'en', lookupAbortRef, {
        isMounted: () => true,
        onStart: () => {
          isInspecting = true;
          error = null;
        },
        onSuccess: (data) => {
          result = data;
        },
        onError: (msg) => {
          error = msg;
        },
        onClearLoading: () => {
          isInspecting = false;
        },
        fallbackLookupFailedMessage: 'Lookup failed',
        fallbackConnectionMessage: 'Connection error',
      });

      assert.equal(isInspecting, true);
      assert.notEqual(lookupAbortRef.current, null);

      clearHeroUrlInspectionState(lookupAbortRef, {
        onClearQuery: () => {
          query = '';
        },
        onClearResult: () => {
          result = null;
        },
        onClearError: () => {
          error = null;
        },
        onClearLoading: () => {
          isInspecting = false;
        },
      });

      assert.equal(lookupAbortRef.current, null);
      assert.equal(capturedSignal?.aborted, true);
      assert.equal(query, '');
      assert.equal(result, null);
      assert.equal(error, null);
      assert.equal(isInspecting, false);

      resolveFetch({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            lateBodyCancelled = true;
            return Promise.resolve();
          },
        },
        json: async () => ({ ok: true, data: VALID_INSPECT_DATA }),
      } as unknown as Response);

      await pending;

      assert.equal(lateBodyCancelled, true);
      assert.equal(query, '');
      assert.equal(result, null);
      assert.equal(error, null);
      assert.equal(isInspecting, false);
      assert.equal(lookupAbortRef.current, null);
    }

    // 2. Clear during stalled response body read cancels stream and keeps cleared UI empty
    {
      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      let query = 'https://shopee.vn/item-clear-stream';
      let result: UrlInspectionResult | null = null;
      let error: string | null = null;
      let isInspecting = false;
      let readerCancelled = false;
      let lockReleased = false;
      let streamStarted!: () => void;
      const streamStartedPromise = new Promise<void>((resolve) => {
        streamStarted = resolve;
      });

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            getReader: () => ({
              read: () => {
                streamStarted();
                return new Promise<never>(() => {});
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
        }) as unknown as Response) as typeof fetch;

      const pending = startHeroUrlLookupFetch(query, 'en', lookupAbortRef, {
        isMounted: () => true,
        timeoutMs: 50,
        onStart: () => {
          isInspecting = true;
        },
        onSuccess: (data) => {
          result = data;
        },
        onError: (msg) => {
          error = msg;
        },
        onClearLoading: () => {
          isInspecting = false;
        },
        fallbackLookupFailedMessage: 'Lookup failed',
        fallbackConnectionMessage: 'Connection error',
      });

      await streamStartedPromise;

      clearHeroUrlInspectionState(lookupAbortRef, {
        onClearQuery: () => {
          query = '';
        },
        onClearResult: () => {
          result = null;
        },
        onClearError: () => {
          error = null;
        },
        onClearLoading: () => {
          isInspecting = false;
        },
      });

      await pending;

      assert.equal(readerCancelled, true);
      assert.equal(lockReleased, true);
      assert.equal(lookupAbortRef.current, null);
      assert.equal(query, '');
      assert.equal(result, null);
      assert.equal(error, null);
      assert.equal(isInspecting, false);
    }

    // 3. Throwing controller.abort() still clears ref and resets UI callbacks
    {
      const brokenController = {
        abort() {
          throw new Error('abort failed');
        },
      } as unknown as AbortController;
      const lookupAbortRef: { current: AbortController | null } = {
        current: brokenController,
      };
      const cleared: string[] = [];

      clearHeroUrlInspectionState(lookupAbortRef, {
        onClearQuery: () => cleared.push('query'),
        onClearResult: () => cleared.push('result'),
        onClearError: () => cleared.push('error'),
        onClearLoading: () => cleared.push('loading'),
      });

      assert.equal(lookupAbortRef.current, null);
      assert.deepEqual(cleared, ['query', 'result', 'error', 'loading']);
    }
  });
});
