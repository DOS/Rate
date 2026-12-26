import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const heroSearchPath = path.resolve(testDir, '../HeroSearchInspector.tsx');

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

async function loadHeroModule() {
  stubCssExtension();
  return await import('../HeroSearchInspector');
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

const SAMPLE_MERCHANT_ROW = {
  id: 'shop-148',
  name: 'Cửa hàng Điện thoại Việt',
  platform: 'shopee',
  platform_shop_id: '148001',
  is_official: true,
  trust_score: 94,
  dosafe_risk_score: 5,
};

describe('HeroSearchInspector Wave 148 static source invariants', () => {
  test('uses best-effort stream reader cleanup with zero raw await reader.cancel calls and zero em/en-dashes', () => {
    const src = fs.readFileSync(heroSearchPath, 'utf8');
    assert.match(src, /\bcancelStreamReaderBestEffort\(/);
    assert.match(src, /\breleaseStreamReaderLockBestEffort\(/);
    assert.equal(
      /\bawait\s+[A-Za-z_$][\w$.]*reader\w*\.cancel\s*\(/i.test(src),
      false
    );
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
  });
});

describe('readBoundedHeroJson Wave 148 hardening', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('guards non-object, null, undefined, and revoked Proxy responses', async () => {
    const { readBoundedHeroJson, readSafeResponseHeader } =
      await loadHeroModule();

    for (const bad of [
      null,
      undefined,
      42,
      'json',
      true,
      Symbol('resp'),
      makeRevokedProxy({}),
    ]) {
      assert.equal(await readBoundedHeroJson(bad as unknown as Response), null);
      assert.equal(
        readSafeResponseHeader(bad as unknown as Response, 'content-type'),
        null
      );
    }
  });

  test('fails closed and cancels unread body when resp.status, headers, body, text, or json getters throw', async () => {
    const { readBoundedHeroJson } = await loadHeroModule();

    for (const prop of ['status', 'headers', 'body', 'text', 'json'] as const) {
      let bodyCancelled = false;
      const resp: Record<string, unknown> = {
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body:
          prop === 'body'
            ? undefined
            : {
                cancel: () => {
                  bodyCancelled = true;
                  return Promise.resolve();
                },
              },
        text: prop === 'text' ? undefined : async () => '{"ok":true}',
        json: prop === 'json' ? undefined : async () => ({ ok: true }),
      };

      if (prop === 'json') {
        delete resp.text;
      }

      Object.defineProperty(resp, prop, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`${prop} getter exploded`);
        },
      });

      assert.equal(
        await readBoundedHeroJson(resp as unknown as Response),
        null,
        `throwing ${prop} getter must return null`
      );
      if (prop !== 'body') {
        assert.equal(
          bodyCancelled,
          true,
          `throwing ${prop} getter must cancel unread body`
        );
      }
    }

    // Throwing headers.get() also fails closed and cancels unread body
    let headersGetCancelled = false;
    const throwingHeadersResp = {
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
      text: async () => '{"ok":true}',
    } as unknown as Response;
    assert.equal(await readBoundedHeroJson(throwingHeadersResp), null);
    assert.equal(headersGetCancelled, true);
  });

  test('rejects HTTP 204, 205, 1xx, 3xx, and invalid status values while cancelling unread body', async () => {
    const { readBoundedHeroJson } = await loadHeroModule();

    for (const status of [
      204,
      205,
      100,
      102,
      301,
      302,
      304,
      600,
      Number.NaN,
      '200',
    ]) {
      let cancelled = false;
      let textCalled = false;
      const resp = {
        status,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
        text: async () => {
          textCalled = true;
          return '{"ok":true}';
        },
      } as unknown as Response;

      assert.equal(
        await readBoundedHeroJson(resp),
        null,
        `status ${String(status)} must return null`
      );
      assert.equal(
        cancelled,
        true,
        `status ${String(status)} must cancel unread body`
      );
      assert.equal(
        textCalled,
        false,
        `status ${String(status)} must not read text()`
      );
    }

    // Real Response(null, { status: 204 }) and status 205
    assert.equal(
      await readBoundedHeroJson(new Response(null, { status: 204 })),
      null
    );
    assert.equal(
      await readBoundedHeroJson(new Response(null, { status: 205 })),
      null
    );
  });

  test('still reads 400 and 429 JSON error bodies so HeroInspectPanel structured error extraction stays intact', async () => {
    const { readBoundedHeroJson } = await loadHeroModule();
    const { startHeroUrlLookupFetch } = await loadHeroInspectModule();

    for (const [status, msg] of [
      [400, 'Invalid URL parameter'],
      [429, 'Rate limit exceeded, retry in 30s'],
    ] as const) {
      const realResp = new Response(JSON.stringify({ ok: false, error: msg }), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
      const parsed = await readBoundedHeroJson(realResp);
      assert.deepEqual(parsed, { ok: false, error: msg });

      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const events: string[] = [];
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: false, error: msg }), {
          status,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;

      await startHeroUrlLookupFetch(
        'https://shopee.vn/item-i.1.2',
        'en',
        lookupAbortRef,
        {
          isMounted: () => true,
          onStart: () => events.push('start'),
          onSuccess: () => events.push('success'),
          onError: (errMsg) => events.push(`error:${errMsg}`),
          onClearLoading: () => events.push('clear'),
          fallbackLookupFailedMessage: 'Lookup failed',
          fallbackConnectionMessage: 'Connection error',
        }
      );

      assert.deepEqual(events, ['start', `error:${msg}`, 'clear']);
    }
  });

  test('rejects spoofed content-type and malformed content-length headers', async () => {
    const { readBoundedHeroJson } = await loadHeroModule();

    for (const ct of [
      'text/html',
      'text/html; comment=application/json',
      'application/json, text/html',
      'application/json\u0000',
      'application/json; ' + 'a'.repeat(520),
    ]) {
      let cancelled = false;
      const resp = {
        status: 200,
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
        text: async () => '{"ok":true}',
      } as unknown as Response;
      assert.equal(
        await readBoundedHeroJson(resp),
        null,
        `spoofed content-type ${ct.slice(0, 40)} must fail`
      );
      assert.equal(cancelled, true);
    }

    for (const cl of [
      '-1',
      '12.5',
      '0x10',
      '10, 10',
      '100 bytes',
      '10\u0000',
    ]) {
      let cancelled = false;
      const resp = {
        status: 200,
        headers: {
          get: (name: string) => {
            const lower = name.toLowerCase();
            if (lower === 'content-type') return 'application/json';
            if (lower === 'content-length') return cl;
            return null;
          },
        },
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
        text: async () => '{"ok":true}',
      } as unknown as Response;
      assert.equal(
        await readBoundedHeroJson(resp),
        null,
        `malformed content-length ${cl} must fail`
      );
      assert.equal(cancelled, true);
    }

    // Valid +json media type succeeds
    const problemResp = new Response(
      JSON.stringify({ ok: false, error: 'Quota exceeded' }),
      {
        status: 429,
        headers: { 'content-type': 'application/problem+json; charset=utf-8' },
      }
    );
    assert.deepEqual(await readBoundedHeroJson(problemResp), {
      ok: false,
      error: 'Quota exceeded',
    });
  });

  test('streams via resp.body.getReader() first, decodes multi-byte Vietnamese across chunk splits, and cancels early on UTF-8 byte cap', async () => {
    const { readBoundedHeroJson } = await loadHeroModule();

    // 1. Multi-byte UTF-8 Vietnamese payload split mid-character across chunks
    const vnText = JSON.stringify({
      ok: true,
      label: 'Điện thoại thông minh chính hãng Việt Nam',
    });
    const vnBytes = new TextEncoder().encode(vnText);
    assert.ok(
      vnBytes.byteLength > vnText.length,
      'Vietnamese payload must have more UTF-8 bytes than UTF-16 code units'
    );

    const splitAt = Math.floor(vnBytes.byteLength / 2);
    let textCalled = false;
    let jsonCalled = false;
    let lockReleased = false;
    const splitChunks = [vnBytes.slice(0, splitAt), vnBytes.slice(splitAt)];
    let idx = 0;

    const splitResp = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader() {
          return {
            async read() {
              if (idx < splitChunks.length) {
                return { done: false, value: splitChunks[idx++] };
              }
              return { done: true, value: undefined };
            },
            cancel() {
              return Promise.resolve();
            },
            releaseLock() {
              lockReleased = true;
            },
          };
        },
      },
      text: async () => {
        textCalled = true;
        return vnText;
      },
      json: async () => {
        jsonCalled = true;
        return JSON.parse(vnText);
      },
    } as unknown as Response;

    const parsed = await readBoundedHeroJson(splitResp, vnBytes.byteLength);
    assert.deepEqual(parsed, JSON.parse(vnText));
    assert.equal(lockReleased, true);
    assert.equal(textCalled, false);
    assert.equal(jsonCalled, false);

    // 2. Same Vietnamese payload fails when maxBytes is between UTF-16 length and UTF-8 byteLength
    const capBetweenUtf16AndUtf8 = vnText.length;
    assert.ok(capBetweenUtf16AndUtf8 < vnBytes.byteLength);

    let readsAttempted = 0;
    let cancelCalls = 0;
    let overLockReleased = false;
    const chunkA = vnBytes.slice(0, capBetweenUtf16AndUtf8 - 2);
    const chunkB = vnBytes.slice(capBetweenUtf16AndUtf8 - 2);
    const chunkC = new Uint8Array(64).fill(65);
    const overChunks = [chunkA, chunkB, chunkC];

    const overResp = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader() {
          return {
            async read() {
              const chunk = overChunks[readsAttempted];
              readsAttempted += 1;
              if (chunk) return { done: false, value: chunk };
              return { done: true, value: undefined };
            },
            cancel() {
              cancelCalls += 1;
              // Never-settling promise verifies non-blocking cancelStreamReaderBestEffort
              return new Promise<void>(() => {});
            },
            releaseLock() {
              overLockReleased = true;
            },
          };
        },
      },
    } as unknown as Response;

    assert.equal(
      await readBoundedHeroJson(overResp, capBetweenUtf16AndUtf8),
      null
    );
    assert.equal(readsAttempted, 2, 'must stop before reading third chunk');
    assert.equal(cancelCalls, 1, 'must cancel reader immediately once');
    assert.equal(overLockReleased, true, 'must release reader lock in finally');
  });

  test('cancels reader cleanly on non-Uint8Array chunk, excessive empty chunks, invalid UTF-8, and AbortSignal', async () => {
    const { readBoundedHeroJson } = await loadHeroModule();

    // Non-Uint8Array chunk
    let badChunkCancelled = false;
    let badChunkReleased = false;
    const badChunkResp = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader: () => ({
          read: async () => ({
            done: false,
            value: 'not-bytes' as unknown as Uint8Array,
          }),
          cancel: () => {
            badChunkCancelled = true;
            return Promise.reject(new Error('cancel failed'));
          },
          releaseLock: () => {
            badChunkReleased = true;
          },
        }),
      },
    } as unknown as Response;
    assert.equal(await readBoundedHeroJson(badChunkResp), null);
    assert.equal(badChunkCancelled, true);
    assert.equal(badChunkReleased, true);

    // Infinite empty 0-byte chunk stream is capped and cancelled
    let emptyChunkCancelled = false;
    let emptyReads = 0;
    const emptyLoopResp = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader: () => ({
          read: async () => {
            emptyReads += 1;
            return { done: false, value: new Uint8Array(0) };
          },
          cancel: () => {
            emptyChunkCancelled = true;
            return Promise.resolve();
          },
          releaseLock: () => {},
        }),
      },
    } as unknown as Response;
    assert.equal(await readBoundedHeroJson(emptyLoopResp), null);
    assert.equal(emptyChunkCancelled, true);
    assert.ok(emptyReads <= 70);

    // Invalid UTF-8 bytes fail closed
    const badUtf8Resp = new Response(new Uint8Array([0xff, 0xfe, 0xfd]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(await readBoundedHeroJson(badUtf8Resp), null);

    // Mid-stream abort cancels stalled reader and releases lock without blocking
    const controller = new AbortController();
    let abortCancelled = false;
    let abortReleased = false;
    const stalledResp = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader: () => ({
          read: () => new Promise<never>(() => {}),
          cancel: () => {
            abortCancelled = true;
            return new Promise<void>(() => {});
          },
          releaseLock: () => {
            abortReleased = true;
          },
        }),
      },
    } as unknown as Response;

    const pending = readBoundedHeroJson(stalledResp, 1024, controller.signal);
    controller.abort();
    assert.equal(await pending, null);
    assert.equal(abortCancelled, true);
    assert.equal(abortReleased, true);
  });

  test('enforces UTF-8 byte caps on synthetic resp.text() and resp.json() fallbacks without body.getReader', async () => {
    const { readBoundedHeroJson } = await loadHeroModule();

    // Multi-byte Vietnamese string: UTF-16 length <= 64, UTF-8 bytes > 64
    const vnBody = JSON.stringify({ v: 'ệ'.repeat(30) });
    const utf16Len = vnBody.length;
    const utf8Len = new TextEncoder().encode(vnBody).byteLength;
    assert.ok(utf16Len <= 64 && utf8Len > 64);

    // Fallback to resp.text() rejects UTF-16 bypass when UTF-8 > maxBytes
    const textFallbackResp = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => vnBody,
    } as unknown as Response;
    assert.equal(await readBoundedHeroJson(textFallbackResp, 64), null);
    assert.deepEqual(
      await readBoundedHeroJson(textFallbackResp, utf8Len),
      JSON.parse(vnBody)
    );

    // Fallback to resp.json() enforces UTF-8 serialized byte bound
    const jsonFallbackResp = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ v: 'ệ'.repeat(30) }),
    } as unknown as Response;
    assert.equal(await readBoundedHeroJson(jsonFallbackResp, 64), null);
    assert.deepEqual(await readBoundedHeroJson(jsonFallbackResp, utf8Len), {
      v: 'ệ'.repeat(30),
    });

    // Circular object in resp.json() fails closed cleanly
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const circularResp = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => circular,
    } as unknown as Response;
    assert.equal(await readBoundedHeroJson(circularResp, 1024), null);
  });
});

describe('fetchHeroMerchantSuggestions Wave 148 hardening', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('guards non-object/revoked resp and throwing resp.ok or resp.status getters', async () => {
    const { fetchHeroMerchantSuggestions } = await loadHeroModule();

    for (const bad of [null, undefined, 'bad', 123, makeRevokedProxy({})]) {
      globalThis.fetch = (async () =>
        bad as unknown as Response) as typeof fetch;
      assert.equal(
        await fetchHeroMerchantSuggestions('shop', new AbortController()),
        null
      );
    }

    for (const prop of ['ok', 'status', 'type', 'redirected'] as const) {
      let cancelled = false;
      const throwingResp: Record<string, unknown> = {
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
        text: async () => JSON.stringify({ ok: true, data: [] }),
      };
      Object.defineProperty(throwingResp, prop, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`${prop} getter boom`);
        },
      });
      globalThis.fetch = (async () =>
        throwingResp as unknown as Response) as typeof fetch;
      assert.equal(
        await fetchHeroMerchantSuggestions('shop', new AbortController()),
        null,
        `throwing ${prop} getter must return null`
      );
      assert.equal(cancelled, true);
    }
  });

  test('rejects 204, 205, non-2xx, redirected, and opaque responses with unread body cancel', async () => {
    const { fetchHeroMerchantSuggestions } = await loadHeroModule();

    const rejectedCases: Array<{
      label: string;
      init: Record<string, unknown>;
    }> = [
      { label: '204 No Content', init: { ok: true, status: 204 } },
      { label: '205 Reset Content', init: { ok: true, status: 205 } },
      { label: '100 Continue', init: { ok: true, status: 100 } },
      { label: '302 Redirect', init: { ok: true, status: 302 } },
      { label: '400 Bad Request', init: { ok: false, status: 400 } },
      { label: '429 Rate Limited', init: { ok: false, status: 429 } },
      { label: '500 Server Error', init: { ok: false, status: 500 } },
      { label: 'ok true with status 500', init: { ok: true, status: 500 } },
      { label: 'truthy non-boolean ok', init: { ok: 1, status: 200 } },
      { label: 'missing status', init: { ok: true, status: undefined } },
      {
        label: 'redirected response',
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
      let cancelled = false;
      let textCalled = false;
      globalThis.fetch = (async () =>
        ({
          ...tc.init,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            cancel: () => {
              cancelled = true;
              return Promise.resolve();
            },
          },
          text: async () => {
            textCalled = true;
            return JSON.stringify({ ok: true, data: [SAMPLE_MERCHANT_ROW] });
          },
        }) as unknown as Response) as typeof fetch;

      assert.equal(
        await fetchHeroMerchantSuggestions('shop', new AbortController()),
        null,
        `${tc.label} must return null`
      );
      assert.equal(
        cancelled,
        true,
        `${tc.label} must cancel unread response body`
      );
      assert.equal(textCalled, false, `${tc.label} must not read body`);
    }

    // Real Response(null, { status: 204 }) and status 205
    for (const status of [204, 205] as const) {
      globalThis.fetch = (async () =>
        new Response(null, { status })) as typeof fetch;
      assert.equal(
        await fetchHeroMerchantSuggestions('shop', new AbortController()),
        null
      );
    }
  });

  test('rejects malformed envelopes ({ ok: false }, non-array data, {}, unsafe own keys) with null while accepting valid envelopes and legacy omitted-ok mocks', async () => {
    const { fetchHeroMerchantSuggestions } = await loadHeroModule();

    const badPayloads: Array<{ label: string; rawText: string }> = [
      {
        label: '{ ok: false, data: [] }',
        rawText: JSON.stringify({ ok: false, data: [] }),
      },
      {
        label: '{ ok: false, error: "rate limited" }',
        rawText: JSON.stringify({ ok: false, error: 'rate limited' }),
      },
      {
        label: '{ ok: "true", data: [] }',
        rawText: JSON.stringify({ ok: 'true', data: [] }),
      },
      {
        label: '{ ok: 1, data: [] }',
        rawText: JSON.stringify({ ok: 1, data: [] }),
      },
      {
        label: '{ ok: null, data: [] }',
        rawText: JSON.stringify({ ok: null, data: [] }),
      },
      {
        label: '{ ok: true, data: null }',
        rawText: JSON.stringify({ ok: true, data: null }),
      },
      {
        label: '{ ok: true, data: {} }',
        rawText: JSON.stringify({ ok: true, data: {} }),
      },
      {
        label: '{ ok: true } missing data',
        rawText: JSON.stringify({ ok: true }),
      },
      {
        label: '{ data: null }',
        rawText: JSON.stringify({ data: null }),
      },
      {
        label: '{} empty object',
        rawText: JSON.stringify({}),
      },
      {
        label: '[] top-level array',
        rawText: JSON.stringify([SAMPLE_MERCHANT_ROW]),
      },
      {
        label: 'null JSON',
        rawText: 'null',
      },
      {
        label: 'unsafe __proto__ own key',
        rawText: '{"ok":true,"data":[],"__proto__":{"polluted":true}}',
      },
    ];

    for (const tc of badPayloads) {
      globalThis.fetch = (async () =>
        new Response(tc.rawText, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;

      assert.equal(
        await fetchHeroMerchantSuggestions('shop', new AbortController()),
        null,
        `${tc.label} must return null so caller keeps previous valid suggestions`
      );
    }

    // Explicit own ok: undefined in synthetic resp.json() mock must also be rejected
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ ok: undefined, data: [SAMPLE_MERCHANT_ROW] }),
      }) as unknown as Response) as typeof fetch;
    assert.equal(
      await fetchHeroMerchantSuggestions('shop', new AbortController()),
      null
    );

    // Valid { ok: true, data: [...] } over real ReadableStream Response
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, data: [SAMPLE_MERCHANT_ROW] }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })) as typeof fetch;
    const okList = await fetchHeroMerchantSuggestions(
      'dien thoai',
      new AbortController()
    );
    assert.notEqual(okList, null);
    assert.equal(okList?.length, 1);
    assert.equal(okList?.[0]?.id, 'shop-148');
    assert.equal(okList?.[0]?.name, 'Cửa hàng Điện thoại Việt');

    // Valid empty { ok: true, data: [] } returns [] (distinct from null error)
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    assert.deepEqual(
      await fetchHeroMerchantSuggestions('none', new AbortController()),
      []
    );

    // Legacy omitted-ok { data: [...] } mock continues to be accepted
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ data: [SAMPLE_MERCHANT_ROW] }),
      }) as unknown as Response) as typeof fetch;
    const legacyList = await fetchHeroMerchantSuggestions(
      'shop',
      new AbortController()
    );
    assert.notEqual(legacyList, null);
    assert.equal(legacyList?.length, 1);
    assert.equal(legacyList?.[0]?.id, 'shop-148');
  });
});
