import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { UrlInspectionResult } from '../../../lib/rate-domain';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const deepInspectPath = path.resolve(testDir, '../DeepInspectWorkspace.tsx');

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

async function loadDeepInspectModule() {
  stubCssExtension();
  return import('../DeepInspectWorkspace');
}

function makeStreamBody(
  chunks: Uint8Array[],
  hooks?: {
    onCancel?: () => void;
    onReleaseLock?: () => void;
  }
) {
  let index = 0;
  let cancelled = false;
  let released = false;
  const reader = {
    async read() {
      if (cancelled || index >= chunks.length) {
        return { done: true as const, value: undefined };
      }
      const value = chunks[index++];
      return { done: false as const, value };
    },
    cancel() {
      cancelled = true;
      hooks?.onCancel?.();
      return Promise.resolve();
    },
    releaseLock() {
      released = true;
      hooks?.onReleaseLock?.();
    },
  };
  return {
    body: {
      getReader: () => reader,
      cancel: () => {
        cancelled = true;
        hooks?.onCancel?.();
        return Promise.resolve();
      },
    },
    isCancelled: () => cancelled,
    isReleased: () => released,
  };
}

describe('DeepInspectWorkspace Wave 144 hardening', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('isInspectAbortError safely detects AbortError and resists throwing name getters or revoked proxies', async () => {
    const { isInspectAbortError } = await loadDeepInspectModule();

    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    assert.equal(isInspectAbortError(abortErr), true);
    assert.equal(isInspectAbortError({ name: 'AbortError' }), true);
    assert.equal(isInspectAbortError(new Error('Network failure')), false);
    assert.equal(isInspectAbortError(null), false);
    assert.equal(isInspectAbortError(undefined), false);
    assert.equal(isInspectAbortError('AbortError'), false);
    assert.equal(isInspectAbortError(42), false);

    const throwingGetterObj = Object.defineProperty({}, 'name', {
      get() {
        throw new Error('hostile getter');
      },
      enumerable: true,
    });
    assert.equal(isInspectAbortError(throwingGetterObj), false);

    const throwingProxy = new Proxy(
      {},
      {
        get() {
          throw new Error('proxy trap boom');
        },
      }
    );
    assert.equal(isInspectAbortError(throwingProxy), false);

    const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {});
    revoke();
    assert.equal(isInspectAbortError(revokedProxy), false);
  });

  test('rejects 204, 205, non-2xx, opaque, and redirected responses with cancelUnreadResponseBody and onInspectError', async () => {
    const { startDeepInspectionFetch } = await loadDeepInspectModule();

    const cases: Array<{
      name: string;
      response: Record<string, unknown>;
    }> = [
      { name: 'HTTP 204', response: { ok: true, status: 204 } },
      { name: 'HTTP 205', response: { ok: true, status: 205 } },
      { name: 'HTTP 100', response: { ok: true, status: 100 } },
      { name: 'HTTP 302', response: { ok: true, status: 302 } },
      { name: 'HTTP 400', response: { ok: true, status: 400 } },
      { name: 'HTTP 500', response: { ok: true, status: 500 } },
      { name: 'non-integer status', response: { ok: true, status: 200.5 } },
      { name: 'NaN status', response: { ok: true, status: Number.NaN } },
      {
        name: 'opaque response',
        response: { ok: true, status: 200, type: 'opaque' },
      },
      {
        name: 'opaqueredirect response',
        response: { ok: true, status: 200, type: 'opaqueredirect' },
      },
      {
        name: 'error response type',
        response: { ok: true, status: 200, type: 'error' },
      },
      {
        name: 'redirected response',
        response: { ok: true, status: 200, redirected: true },
      },
      {
        name: 'non-boolean redirected',
        response: { ok: true, status: 200, redirected: 'yes' },
      },
    ];

    for (const testCase of cases) {
      const abortRef: { current: AbortController | null } = { current: null };
      const events: string[] = [];
      let bodyCancelled = false;
      let bodyRead = false;

      globalThis.fetch = (async () =>
        ({
          ...testCase.response,
          body: {
            cancel: () => {
              bodyCancelled = true;
              return Promise.resolve();
            },
          },
          text: async () => {
            bodyRead = true;
            return '{"ok":true,"data":{"query":"should-not-read"}}';
          },
          json: async () => {
            bodyRead = true;
            return { ok: true, data: { query: 'should-not-read' } };
          },
        }) as unknown as Response) as typeof fetch;

      await startDeepInspectionFetch('iphone 16', 'vi', abortRef, {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: () => events.push('success'),
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      });

      assert.equal(
        bodyCancelled,
        true,
        `${testCase.name}: expected unread body cancellation`
      );
      assert.equal(
        bodyRead,
        false,
        `${testCase.name}: expected body not to be read`
      );
      assert.equal(abortRef.current, null);
      assert.deepEqual(
        events,
        ['start', 'inspectError', 'clearLoading'],
        `${testCase.name}: expected inspectError, not networkError`
      );
    }
  });

  test('rejects throwing response metadata getters and non-object fetch results with onInspectError', async () => {
    const { startDeepInspectionFetch } = await loadDeepInspectModule();

    const abortRef1: { current: AbortController | null } = { current: null };
    const events1: string[] = [];
    let cancelled = false;
    const hostileResponse = {
      get status() {
        throw new Error('status getter exploded');
      },
      ok: true,
      body: {
        cancel: () => {
          cancelled = true;
          return Promise.resolve();
        },
      },
    };
    globalThis.fetch = (async () =>
      hostileResponse as unknown as Response) as typeof fetch;

    await startDeepInspectionFetch('pixel 9', 'en', abortRef1, {
      isMounted: () => true,
      onStart: () => events1.push('start'),
      onSuccess: () => events1.push('success'),
      onInspectError: () => events1.push('inspectError'),
      onNetworkError: () => events1.push('networkError'),
      onClearLoading: () => events1.push('clearLoading'),
    });

    assert.equal(cancelled, true);
    assert.deepEqual(events1, ['start', 'inspectError', 'clearLoading']);

    const abortRef2: { current: AbortController | null } = { current: null };
    const events2: string[] = [];
    globalThis.fetch = (async () =>
      null as unknown as Response) as typeof fetch;

    await startDeepInspectionFetch('pixel 9', 'en', abortRef2, {
      isMounted: () => true,
      onStart: () => events2.push('start'),
      onSuccess: () => events2.push('success'),
      onInspectError: () => events2.push('inspectError'),
      onNetworkError: () => events2.push('networkError'),
      onClearLoading: () => events2.push('clearLoading'),
    });

    assert.deepEqual(events2, ['start', 'inspectError', 'clearLoading']);
  });

  test('rejects explicit non-JSON content-type and oversize or malformed content-length before reading body', async () => {
    const { MAX_DEEP_INSPECT_RESPONSE_BYTES, startDeepInspectionFetch } =
      await loadDeepInspectModule();

    const badHeaderCases: Array<{
      name: string;
      headers: Record<string, string> | { get: () => string };
    }> = [
      {
        name: 'text/html',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
      {
        name: 'text/plain',
        headers: { 'content-type': 'text/plain' },
      },
      {
        name: 'empty content-type',
        headers: { 'content-type': '' },
      },
      {
        name: 'comma-separated content-type',
        headers: { 'content-type': 'application/json, text/html' },
      },
      {
        name: 'oversize content-type',
        headers: { 'content-type': `application/json; ${'a'.repeat(520)}` },
      },
      {
        name: 'oversize content-length',
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_DEEP_INSPECT_RESPONSE_BYTES + 1),
        },
      },
      {
        name: 'negative content-length',
        headers: {
          'content-type': 'application/json',
          'content-length': '-1',
        },
      },
      {
        name: 'non-numeric content-length',
        headers: {
          'content-type': 'application/json',
          'content-length': '1e6',
        },
      },
      {
        name: 'throwing headers.get',
        headers: {
          get() {
            throw new Error('headers read failed');
          },
        },
      },
    ];

    for (const testCase of badHeaderCases) {
      const abortRef: { current: AbortController | null } = { current: null };
      const events: string[] = [];
      let bodyCancelled = false;
      let textCalled = false;

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          headers:
            'get' in testCase.headers &&
            typeof testCase.headers.get === 'function'
              ? testCase.headers
              : new Headers(testCase.headers as Record<string, string>),
          body: {
            cancel: () => {
              bodyCancelled = true;
              return Promise.resolve();
            },
          },
          text: async () => {
            textCalled = true;
            return '{"ok":true,"data":{"query":"x"}}';
          },
        }) as unknown as Response) as typeof fetch;

      await startDeepInspectionFetch('macbook', 'vi', abortRef, {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: () => events.push('success'),
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      });

      assert.equal(
        bodyCancelled,
        true,
        `${testCase.name}: expected unread body cancellation`
      );
      assert.equal(
        textCalled,
        false,
        `${testCase.name}: expected body read to be skipped`
      );
      assert.deepEqual(events, ['start', 'inspectError', 'clearLoading']);
    }
  });

  test('reads chunked ReadableStream within byte cap, releases lock, and accepts +json media types', async () => {
    const { startDeepInspectionFetch } = await loadDeepInspectModule();

    const abortRef: { current: AbortController | null } = { current: null };
    const events: string[] = [];
    let received = null as UrlInspectionResult | null;
    let textCalled = false;
    let jsonCalled = false;

    const encoded = new TextEncoder().encode(
      JSON.stringify({
        ok: true,
        data: { query: 'https://shopee.vn/stream-ok' },
      })
    );
    const midpoint = Math.floor(encoded.byteLength / 2);
    const stream = makeStreamBody([
      encoded.subarray(0, midpoint),
      encoded.subarray(midpoint),
    ]);

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        type: 'basic',
        redirected: false,
        headers: new Headers({
          'content-type': 'application/vnd.rate+json; charset=utf-8',
          'content-length': String(encoded.byteLength),
        }),
        body: stream.body,
        text: async () => {
          textCalled = true;
          return '';
        },
        json: async () => {
          jsonCalled = true;
          return {};
        },
      }) as unknown as Response) as typeof fetch;

    await startDeepInspectionFetch(
      'https://shopee.vn/stream-ok',
      'vi',
      abortRef,
      {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: (data) => {
          received = data;
          events.push(`success:${data.query}`);
        },
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      }
    );

    assert.equal(stream.isReleased(), true);
    assert.equal(textCalled, false);
    assert.equal(jsonCalled, false);
    assert.equal(received?.query, 'https://shopee.vn/stream-ok');
    assert.deepEqual(events, [
      'start',
      'success:https://shopee.vn/stream-ok',
      'clearLoading',
    ]);
  });

  test('cancels and releases reader on oversize chunked ReadableStream and fails with onInspectError', async () => {
    const { MAX_DEEP_INSPECT_RESPONSE_BYTES, startDeepInspectionFetch } =
      await loadDeepInspectModule();

    const abortRef: { current: AbortController | null } = { current: null };
    const events: string[] = [];
    let textCalled = false;
    let jsonCalled = false;

    const halfOver = Math.floor(MAX_DEEP_INSPECT_RESPONSE_BYTES / 2) + 32;
    const chunkA = new Uint8Array(halfOver).fill(0x20);
    const chunkB = new Uint8Array(halfOver).fill(0x20);
    const stream = makeStreamBody([chunkA, chunkB]);

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: stream.body,
        text: async () => {
          textCalled = true;
          return '{}';
        },
        json: async () => {
          jsonCalled = true;
          return {};
        },
      }) as unknown as Response) as typeof fetch;

    await startDeepInspectionFetch('oversize-stream', 'vi', abortRef, {
      isMounted: () => true,
      onStart: () => events.push('start'),
      onSuccess: () => events.push('success'),
      onInspectError: () => events.push('inspectError'),
      onNetworkError: () => events.push('networkError'),
      onClearLoading: () => events.push('clearLoading'),
    });

    assert.equal(stream.isCancelled(), true);
    assert.equal(stream.isReleased(), true);
    assert.equal(textCalled, false);
    assert.equal(jsonCalled, false);
    assert.deepEqual(events, ['start', 'inspectError', 'clearLoading']);
  });

  test('uses bounded res.text() fallback when body lacks getReader, rejecting oversize ASCII and multi-byte UTF-8', async () => {
    const { MAX_DEEP_INSPECT_RESPONSE_BYTES, startDeepInspectionFetch } =
      await loadDeepInspectModule();

    // 1. Valid bounded res.text() response
    {
      const abortRef: { current: AbortController | null } = { current: null };
      const events: string[] = [];
      let jsonCalled = false;
      let received = null as UrlInspectionResult | null;

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: async () =>
            JSON.stringify({ ok: true, data: { query: 'text-fallback-ok' } }),
          json: async () => {
            jsonCalled = true;
            return {};
          },
        }) as unknown as Response) as typeof fetch;

      await startDeepInspectionFetch('text-fallback-ok', 'vi', abortRef, {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: (data) => {
          received = data;
          events.push('success');
        },
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      });

      assert.equal(jsonCalled, false);
      assert.equal(received?.query, 'text-fallback-ok');
      assert.deepEqual(events, ['start', 'success', 'clearLoading']);
    }

    // 2. Multi-byte UTF-8 string whose .length <= cap but UTF-8 byteLength > cap
    {
      const abortRef: { current: AbortController | null } = { current: null };
      const events: string[] = [];
      let jsonCalled = false;

      const charCount = Math.floor(MAX_DEEP_INSPECT_RESPONSE_BYTES / 2);
      const multiBytePayload = JSON.stringify({
        ok: true,
        data: { query: 'ệ'.repeat(charCount) },
      });
      assert.ok(multiBytePayload.length <= MAX_DEEP_INSPECT_RESPONSE_BYTES);
      assert.ok(
        new TextEncoder().encode(multiBytePayload).byteLength >
          MAX_DEEP_INSPECT_RESPONSE_BYTES
      );

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: async () => multiBytePayload,
          json: async () => {
            jsonCalled = true;
            return {};
          },
        }) as unknown as Response) as typeof fetch;

      await startDeepInspectionFetch('multibyte-over-cap', 'vi', abortRef, {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: () => events.push('success'),
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      });

      assert.equal(jsonCalled, false);
      assert.deepEqual(events, ['start', 'inspectError', 'clearLoading']);
    }

    // 3. Invalid JSON from res.text() fails with onInspectError, not onNetworkError
    {
      const abortRef: { current: AbortController | null } = { current: null };
      const events: string[] = [];

      globalThis.fetch = (async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => '{not-json',
        }) as unknown as Response) as typeof fetch;

      await startDeepInspectionFetch('bad-json', 'vi', abortRef, {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: () => events.push('success'),
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      });

      assert.deepEqual(events, ['start', 'inspectError', 'clearLoading']);
    }
  });

  test('validates plain-record envelope strictly without prototype traversal and preserves data reference equality', async () => {
    const { extractDeepInspectPayloadData, startDeepInspectionFetch } =
      await loadDeepInspectModule();

    const protoInheritedEnvelope = Object.create({
      ok: true,
      data: { query: 'inherited' },
    });
    const protoPollutedEnvelope = JSON.parse(
      '{"__proto__":{"polluted":true},"ok":true,"data":{"query":"polluted"}}'
    ) as unknown;
    const protoPollutedData = JSON.parse(
      '{"ok":true,"data":{"__proto__":{"polluted":true},"query":"polluted"}}'
    ) as unknown;
    const throwingOkEnvelope = Object.defineProperty(
      { data: { query: 'x' } },
      'ok',
      {
        get() {
          throw new Error('hostile ok getter');
        },
        enumerable: true,
      }
    );

    const invalidPayloads: unknown[] = [
      null,
      undefined,
      'string',
      123,
      true,
      [],
      new Date(),
      new Map(),
      { ok: false, data: { query: 'x' } },
      { ok: 'true', data: { query: 'x' } },
      { ok: 1, data: { query: 'x' } },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: 'not-object' },
      { ok: true, data: new Map() },
      protoInheritedEnvelope,
      protoPollutedEnvelope,
      protoPollutedData,
      throwingOkEnvelope,
    ];

    for (const payload of invalidPayloads) {
      assert.equal(extractDeepInspectPayloadData(payload), null);

      const abortRef: { current: AbortController | null } = { current: null };
      const events: string[] = [];
      globalThis.fetch = (async () =>
        ({
          ok: true,
          json: async () => payload,
        }) as unknown as Response) as typeof fetch;

      await startDeepInspectionFetch('malformed-envelope', 'vi', abortRef, {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: () => events.push('success'),
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      });

      assert.deepEqual(events, ['start', 'inspectError', 'clearLoading']);
    }

    // Minimal mock fallback preserves strict reference equality for payload.data
    const refData = {
      query: 'https://tiki.vn/exact-ref',
    } as UrlInspectionResult;
    const abortRef: { current: AbortController | null } = { current: null };
    let received: UrlInspectionResult | null = null;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        json: async () => ({ ok: true, data: refData }),
      }) as unknown as Response) as typeof fetch;

    await startDeepInspectionFetch(
      'https://tiki.vn/exact-ref',
      'vi',
      abortRef,
      {
        isMounted: () => true,
        onStart: () => {},
        onSuccess: (data) => {
          received = data;
        },
        onInspectError: () => assert.fail('unexpected inspectError'),
        onNetworkError: () => assert.fail('unexpected networkError'),
        onClearLoading: () => {},
      }
    );

    assert.equal(received, refData);
  });

  test('tolerates throwing prior abort() and throwing error.name getters during fetch rejection', async () => {
    const { startDeepInspectionFetch } = await loadDeepInspectModule();

    // 1. Throwing prior abort() does not block the new request
    {
      const resultObj = { query: 'recovered' } as UrlInspectionResult;
      const abortRef: { current: AbortController | null } = {
        current: {
          abort() {
            throw new Error('previous abort exploded');
          },
          signal: new AbortController().signal,
        } as unknown as AbortController,
      };
      const events: string[] = [];
      let received: UrlInspectionResult | null = null;

      globalThis.fetch = (async () =>
        ({
          ok: true,
          json: async () => ({ ok: true, data: resultObj }),
        }) as unknown as Response) as typeof fetch;

      await startDeepInspectionFetch('recovered', 'vi', abortRef, {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: (data) => {
          received = data;
          events.push('success');
        },
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      });

      assert.equal(received, resultObj);
      assert.equal(abortRef.current, null);
      assert.deepEqual(events, ['start', 'success', 'clearLoading']);
    }

    // 2. Fetch rejection with throwing error.name getter does not throw synchronously
    {
      const abortRef: { current: AbortController | null } = { current: null };
      const events: string[] = [];
      const hostileErr = Object.defineProperty({}, 'name', {
        get() {
          throw new Error('hostile error.name');
        },
        enumerable: true,
      });

      globalThis.fetch = (async () => {
        throw hostileErr;
      }) as typeof fetch;

      await startDeepInspectionFetch('hostile-err', 'vi', abortRef, {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: () => events.push('success'),
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      });

      assert.equal(abortRef.current, null);
      assert.deepEqual(events, ['start', 'networkError', 'clearLoading']);
    }
  });

  test('clipboard reset timers deduplicate rapid repeats and clear cleanly on unmount', async () => {
    const {
      DEEP_INSPECT_CLIPBOARD_RESET_MS,
      clearInspectTimer,
      scheduleInspectClipboardReset,
    } = await loadDeepInspectModule();

    const scheduled = new Map<number, () => void>();
    const clearedIds: number[] = [];
    let nextId = 1;
    const fakeSetTimeout = (fn: () => void, ms: number) => {
      assert.equal(ms, DEEP_INSPECT_CLIPBOARD_RESET_MS);
      const id = nextId++;
      scheduled.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const fakeClearTimeout = (id: ReturnType<typeof setTimeout>) => {
      const numericId = id as unknown as number;
      clearedIds.push(numericId);
      scheduled.delete(numericId);
    };

    const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
      current: null,
    };
    const mountedRef = { current: true };
    const flagHistory: boolean[] = [];

    // First copy schedules timer 1
    scheduleInspectClipboardReset(
      timerRef,
      mountedRef,
      (v) => flagHistory.push(v),
      DEEP_INSPECT_CLIPBOARD_RESET_MS,
      fakeSetTimeout,
      fakeClearTimeout
    );
    assert.deepEqual(flagHistory, [true]);
    assert.equal(timerRef.current as unknown as number, 1);
    assert.deepEqual(clearedIds, []);

    // Rapid second copy clears timer 1 and schedules timer 2
    scheduleInspectClipboardReset(
      timerRef,
      mountedRef,
      (v) => flagHistory.push(v),
      DEEP_INSPECT_CLIPBOARD_RESET_MS,
      fakeSetTimeout,
      fakeClearTimeout
    );
    assert.deepEqual(flagHistory, [true, true]);
    assert.deepEqual(clearedIds, [1]);
    assert.equal(timerRef.current as unknown as number, 2);
    assert.equal(scheduled.has(1), false);
    assert.equal(scheduled.has(2), true);

    // Firing timer 2 resets flag to false and clears ref
    const secondCallback = scheduled.get(2)!;
    scheduled.delete(2);
    secondCallback();
    assert.deepEqual(flagHistory, [true, true, false]);
    assert.equal(timerRef.current, null);

    // Third copy followed by unmount clears timer 3 and suppresses any late callback
    scheduleInspectClipboardReset(
      timerRef,
      mountedRef,
      (v) => flagHistory.push(v),
      DEEP_INSPECT_CLIPBOARD_RESET_MS,
      fakeSetTimeout,
      fakeClearTimeout
    );
    const thirdCallback = scheduled.get(3)!;
    assert.equal(timerRef.current as unknown as number, 3);

    mountedRef.current = false;
    clearInspectTimer(timerRef, fakeClearTimeout);
    assert.equal(timerRef.current, null);
    assert.deepEqual(clearedIds, [1, 3]);
    assert.equal(scheduled.has(3), false);

    // Even if a stale timer callback fires after unmount, mountedRef prevents state updates
    thirdCallback();
    assert.deepEqual(flagHistory, [true, true, false, true]);

    // Scheduling after unmount is a complete no-op
    scheduleInspectClipboardReset(
      timerRef,
      mountedRef,
      (v) => flagHistory.push(v),
      DEEP_INSPECT_CLIPBOARD_RESET_MS,
      fakeSetTimeout,
      fakeClearTimeout
    );
    assert.equal(timerRef.current, null);
    assert.equal(scheduled.size, 0);
    assert.deepEqual(flagHistory, [true, true, false, true]);
  });

  test('aborts mid-stream cleanly, cancels/releases reader, and suppresses error callbacks', async () => {
    const { startDeepInspectionFetch } = await loadDeepInspectModule();

    const abortRef: { current: AbortController | null } = { current: null };
    const events: string[] = [];
    let readerCancelled = false;
    let readerReleased = false;
    let readCount = 0;

    const stallingBody = {
      getReader: () => ({
        read: () => {
          readCount++;
          if (readCount === 1) {
            return Promise.resolve({
              done: false as const,
              value: new TextEncoder().encode('{"ok":true,'),
            });
          }
          // Stall on second chunk until aborted
          return new Promise<never>(() => {});
        },
        cancel: () => {
          readerCancelled = true;
          return Promise.resolve();
        },
        releaseLock: () => {
          readerReleased = true;
        },
      }),
      cancel: () => {
        readerCancelled = true;
        return Promise.resolve();
      },
    };

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: stallingBody,
      }) as unknown as Response) as typeof fetch;

    const pending = startDeepInspectionFetch(
      'stalling-stream',
      'vi',
      abortRef,
      {
        isMounted: () => true,
        onStart: () => events.push('start'),
        onSuccess: () => events.push('success'),
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      }
    );

    // Wait a tick for chunk 1 to read and chunk 2 to stall, then abort
    await new Promise((resolve) => setTimeout(resolve, 10));
    abortRef.current?.abort();
    await pending;

    assert.equal(readerCancelled, true);
    assert.equal(readerReleased, true);
    assert.equal(abortRef.current, null);
    assert.deepEqual(events, ['start', 'clearLoading']);
  });

  test('fails closed with onInspectError when response lacks body.getReader, text, and json', async () => {
    const { startDeepInspectionFetch } = await loadDeepInspectModule();

    const abortRef: { current: AbortController | null } = { current: null };
    const events: string[] = [];
    let bodyCancelled = false;

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {
          cancel: () => {
            bodyCancelled = true;
            return Promise.resolve();
          },
        },
      }) as unknown as Response) as typeof fetch;

    await startDeepInspectionFetch('no-readers', 'vi', abortRef, {
      isMounted: () => true,
      onStart: () => events.push('start'),
      onSuccess: () => events.push('success'),
      onInspectError: () => events.push('inspectError'),
      onNetworkError: () => events.push('networkError'),
      onClearLoading: () => events.push('clearLoading'),
    });

    assert.equal(bodyCancelled, true);
    assert.deepEqual(events, ['start', 'inspectError', 'clearLoading']);
  });

  test('DeepInspectWorkspace source wires both clipboard timers to refs, clears on unmount, and avoids em/en dashes', () => {
    const source = fs.readFileSync(deepInspectPath, 'utf8');
    assert.match(
      source,
      /copiedTimerRef\s*=\s*useRef<ReturnType<typeof setTimeout>\s*\|\s*null>\(null\)/
    );
    assert.match(
      source,
      /copiedMdTimerRef\s*=\s*useRef<ReturnType<typeof setTimeout>\s*\|\s*null>\(null\)/
    );
    assert.match(source, /clearInspectTimer\(copiedTimerRef\)/);
    assert.match(source, /clearInspectTimer\(copiedMdTimerRef\)/);
    assert.match(
      source,
      /scheduleInspectClipboardReset\(copiedTimerRef,\s*mountedRef,\s*setCopied\)/
    );
    assert.match(
      source,
      /scheduleInspectClipboardReset\(copiedMdTimerRef,\s*mountedRef,\s*setCopiedMd\)/
    );
    assert.doesNotMatch(
      source,
      /setTimeout\(\s*\(\)\s*=>\s*setCopied(?:Md)?\(/
    );
    assert.doesNotMatch(source, /[\u2013\u2014]/);
  });
});
