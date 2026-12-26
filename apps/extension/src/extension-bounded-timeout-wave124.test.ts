/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ExtensionObservationV1 } from '@repo/shared-data/rules';
import {
  createBoundedTimeoutSignal,
  readBoundedJsonResponse,
} from './bounded-json.js';
import {
  ObservationClient,
  PENDING_ERASURE_KEY,
  SUBMITTER_KEY,
  type ObservationStorage,
} from './background/observation-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface MockStreamStats {
  readCalls: number;
  readerCancelCalls: number;
  releaseLockCalls: number;
  bodyCancelCalls: number;
}

function createStalledStreamResponse(
  status = 200,
  options?: { syncThrowReaderCancel?: boolean }
): {
  response: Response;
  stats: MockStreamStats;
} {
  const stats: MockStreamStats = {
    readCalls: 0,
    readerCancelCalls: 0,
    releaseLockCalls: 0,
    bodyCancelCalls: 0,
  };
  const response = {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: () => {
          stats.readCalls += 1;
          return new Promise<ReadableStreamReadResult<Uint8Array>>(() => {
            // Intentionally stalled stream.
          });
        },
        cancel: () => {
          stats.readerCancelCalls += 1;
          if (options?.syncThrowReaderCancel) {
            throw new Error('sync reader.cancel failure');
          }
          return new Promise<void>(() => {
            // Intentionally never resolves to prove non-blocking cancel.
          });
        },
        releaseLock: () => {
          stats.releaseLockCalls += 1;
        },
      }),
      cancel: () => {
        stats.bodyCancelCalls += 1;
        return new Promise<void>(() => {
          // Intentionally never resolves.
        });
      },
    },
  } as unknown as Response;
  return { response, stats };
}

function createMemoryStorage(initial: Record<string, unknown> = {}): {
  storage: ObservationStorage;
  data: Map<string, unknown>;
} {
  const data = new Map<string, unknown>(Object.entries(initial));
  const storage: ObservationStorage = {
    async get(key: string) {
      return data.has(key) ? { [key]: data.get(key) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        data.set(k, v);
      }
    },
    async remove(key: string) {
      data.delete(key);
    },
  };
  return { storage, data };
}

const SAMPLE_OBSERVATION: ExtensionObservationV1 = {
  schema_version: 1,
  marketplace: 'shopee',
  listing_url: 'https://shopee.vn/iphone-16-pro-i.7890.123456',
  external_item_id: '123456',
  external_shop_id: '7890',
  sku_id: '42',
  variant_label: '256GB',
  price_vnd: 28_990_000,
  list_price_vnd: 31_990_000,
  stock_state: 'in_stock',
  stock_qty: 10,
  observed_at: '2026-12-26T00:00:00.000Z',
  extractor: {
    source: 'json_ld',
    extension_version: '2.1.0',
  },
};

function createFakeElement(id: string): {
  id: string;
  innerHTML: string;
  textContent: string;
  value: string;
  checked: boolean;
  className: string;
  style: Record<string, string>;
  listeners: Map<string, Array<(e?: unknown) => void>>;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  querySelectorAll: () => unknown[];
  querySelector: () => null;
} {
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Array<(e?: unknown) => void>>();
  return {
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    className: '',
    style: {},
    listeners,
    addEventListener(ev: string, fn: (e?: unknown) => void) {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    setAttribute(k: string, v: string) {
      attrs.set(k, v);
    },
    getAttribute(k: string) {
      return attrs.get(k) ?? null;
    },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
}

export async function runExtensionBoundedTimeoutWave124Tests(): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const g = globalThis as Record<string, unknown>;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevFetch = g.fetch;
  const prevChrome = g.chrome;
  const prevDocument = g.document;
  const origAbortSignalTimeoutDescriptor = Object.getOwnPropertyDescriptor(
    AbortSignal,
    'timeout'
  );

  const restoreAbortSignalTimeout = () => {
    if (origAbortSignalTimeoutDescriptor) {
      Object.defineProperty(
        AbortSignal,
        'timeout',
        origAbortSignalTimeoutDescriptor
      );
    }
  };

  try {
    // 1. createBoundedTimeoutSignal: invalid inputs, native path, missing/throwing/invalid fallbacks, cleanup
    {
      for (const bad of [0, -1, -0, NaN, Infinity, 1.5, 2_147_483_648]) {
        const res = createBoundedTimeoutSignal(bad);
        assert.equal(res.signal, undefined);
        assert.doesNotThrow(() => res.cleanup());
      }

      // Valid AbortSignal.timeout path
      {
        const seenMs: number[] = [];
        const origTimeout = AbortSignal.timeout.bind(AbortSignal);
        Object.defineProperty(AbortSignal, 'timeout', {
          configurable: true,
          writable: true,
          value: (ms: number) => {
            seenMs.push(ms);
            return origTimeout(ms);
          },
        });
        try {
          const { signal, cleanup } = createBoundedTimeoutSignal(5_000);
          assert.deepEqual(seenMs, [5_000]);
          assert.ok(signal instanceof AbortSignal);
          assert.equal(signal.aborted, false);
          cleanup();
        } finally {
          restoreAbortSignalTimeout();
        }
      }

      // Missing, throwing, and invalid-return AbortSignal.timeout all fall back to AbortController + setTimeout
      for (const mode of ['missing', 'throwing', 'invalid'] as const) {
        if (mode === 'missing') {
          Object.defineProperty(AbortSignal, 'timeout', {
            configurable: true,
            writable: true,
            value: undefined,
          });
        } else if (mode === 'throwing') {
          Object.defineProperty(AbortSignal, 'timeout', {
            configurable: true,
            writable: true,
            value: () => {
              throw new TypeError('AbortSignal.timeout unsupported');
            },
          });
        } else {
          Object.defineProperty(AbortSignal, 'timeout', {
            configurable: true,
            writable: true,
            value: () => ({ notASignal: true }),
          });
        }

        let clears = 0;
        const scheduled: number[] = [];
        g.setTimeout = ((
          cb: (...args: unknown[]) => void,
          ms?: number,
          ...args: unknown[]
        ) => {
          scheduled.push(ms ?? 0);
          return prevSetTimeout(cb, 20, ...args);
        }) as typeof setTimeout;
        g.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
          clears += 1;
          return prevClearTimeout(id);
        }) as typeof clearTimeout;

        try {
          // Early cleanup clears timer once and prevents abort
          const early = createBoundedTimeoutSignal(8_000);
          assert.ok(early.signal instanceof AbortSignal);
          assert.equal(early.signal.aborted, false);
          early.cleanup();
          early.cleanup(); // idempotent
          assert.equal(clears, 1, `${mode}: cleanup must clear timer once`);
          await new Promise((r) => prevSetTimeout(r, 35));
          assert.equal(
            early.signal.aborted,
            false,
            `${mode}: cleaned up timer must not abort`
          );

          // Uncleaned timer aborts promptly and cleanup still clears handle in finally
          const firing = createBoundedTimeoutSignal(8_000);
          assert.ok(firing.signal instanceof AbortSignal);
          await new Promise((r) => prevSetTimeout(r, 40));
          assert.equal(
            firing.signal.aborted,
            true,
            `${mode}: fallback timer must abort signal`
          );
          firing.cleanup();
          assert.equal(clears, 2);
          assert.deepEqual(scheduled, [8_000, 8_000]);
        } finally {
          g.setTimeout = prevSetTimeout;
          g.clearTimeout = prevClearTimeout;
          restoreAbortSignalTimeout();
        }
      }
    }

    // 2. readBoundedJsonResponse: res.json() fallback enforces UTF-8 maxBytes cap
    {
      // 2a. Oversized ASCII payload rejected and body released
      let asciiCancels = 0;
      const oversizedAsciiRes = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            asciiCancels += 1;
          },
        },
        json: async () => ({ payload: 'a'.repeat(40) }),
      } as unknown as Response;
      assert.equal(await readBoundedJsonResponse(oversizedAsciiRes, 32), null);
      assert.equal(asciiCancels, 1);

      // 2b. Multibyte UTF-8 payload: UTF-16 length <= maxBytes, UTF-8 byteLength > maxBytes
      const multiObj = { v: '🔥'.repeat(5) }; // JSON string length = 18, UTF-8 byteLength = 28
      const multiSerialized = JSON.stringify(multiObj);
      const utf8Bytes = new TextEncoder().encode(multiSerialized).byteLength;
      assert.ok(multiSerialized.length < utf8Bytes);

      let multiCancels = 0;
      const oversizedUtf8Res = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            multiCancels += 1;
          },
        },
        json: async () => multiObj,
      } as unknown as Response;
      assert.equal(
        await readBoundedJsonResponse(oversizedUtf8Res, utf8Bytes - 1),
        null
      );
      assert.equal(multiCancels, 1);

      // 2c. Exact byte boundary accepted without cancelling body
      let exactCancels = 0;
      const exactRes = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            exactCancels += 1;
          },
        },
        json: async () => multiObj,
      } as unknown as Response;
      assert.deepEqual(
        await readBoundedJsonResponse(exactRes, utf8Bytes),
        multiObj
      );
      assert.equal(exactCancels, 0);

      // 2d. Non-JSON-serializable (undefined) and circular payloads rejected
      let undefCancels = 0;
      const undefRes = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            undefCancels += 1;
          },
        },
        json: async () => undefined,
      } as unknown as Response;
      assert.equal(await readBoundedJsonResponse(undefRes, 128), null);
      assert.equal(undefCancels, 1);

      let circCancels = 0;
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const circRes = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            circCancels += 1;
          },
        },
        json: async () => circular,
      } as unknown as Response;
      assert.equal(await readBoundedJsonResponse(circRes, 128), null);
      assert.equal(circCancels, 1);

      // 2e. Oversized payload smuggling a nested revoked proxy still rejected by fallback cap
      const { proxy: revoked, revoke } = Proxy.revocable({}, {});
      revoke();
      let proxyOversizedCancels = 0;
      const proxyOversizedRes = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            proxyOversizedCancels += 1;
          },
        },
        json: async () => ({ bad: revoked, big: 'x'.repeat(100) }),
      } as unknown as Response;
      assert.equal(await readBoundedJsonResponse(proxyOversizedRes, 32), null);
      assert.equal(proxyOversizedCancels, 1);
    }

    // 3. readBoundedJsonResponse: rejects Array.isArray(step) with own done: true
    {
      let readerCancels = 0;
      let releaseLocks = 0;
      let bodyCancels = 0;
      const arrayDoneStep = Object.assign([], { done: true });
      const arrayStepRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => arrayDoneStep,
            cancel: () => {
              readerCancels += 1;
              return Promise.resolve();
            },
            releaseLock: () => {
              releaseLocks += 1;
            },
          }),
          cancel: () => {
            bodyCancels += 1;
          },
        },
      } as unknown as Response;

      assert.equal(await readBoundedJsonResponse(arrayStepRes, 1024), null);
      assert.equal(readerCancels, 1);
      assert.equal(releaseLocks, 1);
      assert.equal(
        bodyCancels,
        0,
        'Must not double-cancel res.body when reader.cancel() succeeded synchronously'
      );

      // Even after a valid JSON chunk, an Array step with own done: true must be rejected
      let stepIdx = 0;
      let chunkThenArrReaderCancels = 0;
      let chunkThenArrBodyCancels = 0;
      const chunkThenArrRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              stepIdx += 1;
              if (stepIdx === 1) {
                return {
                  done: false,
                  value: new TextEncoder().encode('{"ok":true}'),
                };
              }
              return Object.assign([], { done: true });
            },
            cancel: () => {
              chunkThenArrReaderCancels += 1;
              return Promise.resolve();
            },
            releaseLock: () => {},
          }),
          cancel: () => {
            chunkThenArrBodyCancels += 1;
          },
        },
      } as unknown as Response;
      assert.equal(await readBoundedJsonResponse(chunkThenArrRes, 1024), null);
      assert.equal(chunkThenArrReaderCancels, 1);
      assert.equal(chunkThenArrBodyCancels, 0);
    }

    // 4. readBoundedJsonResponse: rejects post-settle aborted signals on res.text(), res.json(), and reader
    {
      // 4a. res.text() settles right after signal.aborted flips to true without firing abort event
      const silentSignal = {
        aborted: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      let textCancels = 0;
      const postSettleTextRes = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            textCancels += 1;
          },
        },
        text: async () => {
          silentSignal.aborted = true;
          return JSON.stringify({ ok: true });
        },
      } as unknown as Response;
      assert.equal(
        await readBoundedJsonResponse(postSettleTextRes, 1024, {
          signal: silentSignal as unknown as AbortSignal,
        }),
        null
      );
      assert.equal(textCancels, 1);

      // 4b. res.text() with real AbortController aborted inside text() before resolving
      const acText = new AbortController();
      let acTextCancels = 0;
      const acPostSettleTextRes = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            acTextCancels += 1;
          },
        },
        text: () => {
          acText.abort();
          return Promise.resolve(JSON.stringify({ ok: true }));
        },
      } as unknown as Response;
      assert.equal(
        await readBoundedJsonResponse(acPostSettleTextRes, 1024, {
          signal: acText.signal,
        }),
        null
      );
      assert.equal(acTextCancels, 1);

      // 4c. res.json() settles right after signal.aborted flips to true without firing abort event
      const silentJsonSignal = {
        aborted: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      let jsonCancels = 0;
      const postSettleJsonRes = {
        headers: { get: () => null },
        body: {
          cancel: () => {
            jsonCancels += 1;
          },
        },
        json: async () => {
          silentJsonSignal.aborted = true;
          return { ok: true };
        },
      } as unknown as Response;
      assert.equal(
        await readBoundedJsonResponse(postSettleJsonRes, 1024, {
          signal: silentJsonSignal as unknown as AbortSignal,
        }),
        null
      );
      assert.equal(jsonCancels, 1);

      // 4d. reader.read() settles after signal.aborted flips to true without firing abort event
      const silentStreamSignal = {
        aborted: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      let streamReaderCancels = 0;
      let streamBodyCancels = 0;
      const postSettleStreamRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              silentStreamSignal.aborted = true;
              return {
                done: false,
                value: new TextEncoder().encode('{"ok":true}'),
              };
            },
            cancel: () => {
              streamReaderCancels += 1;
            },
            releaseLock: () => {},
          }),
          cancel: () => {
            streamBodyCancels += 1;
          },
        },
      } as unknown as Response;
      assert.equal(
        await readBoundedJsonResponse(postSettleStreamRes, 1024, {
          signal: silentStreamSignal as unknown as AbortSignal,
        }),
        null
      );
      assert.equal(streamReaderCancels, 1);
      assert.equal(streamBodyCancels, 0);
    }

    // 5. readBoundedJsonResponse: no double-cancel on normal cancel; fallback to releaseResponseBody on sync throw
    {
      // 5a. Normal cancel on oversized stream: reader.cancel() called once, res.body.cancel() NOT called
      let normalReaderCancels = 0;
      let normalReleaseLocks = 0;
      let normalBodyCancels = 0;
      const normalOversizedRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({
              done: false,
              value: new Uint8Array(64).fill(65),
            }),
            cancel: () => {
              normalReaderCancels += 1;
              return Promise.resolve();
            },
            releaseLock: () => {
              normalReleaseLocks += 1;
            },
          }),
          cancel: () => {
            normalBodyCancels += 1;
          },
        },
      } as unknown as Response;
      assert.equal(await readBoundedJsonResponse(normalOversizedRes, 16), null);
      assert.equal(normalReaderCancels, 1);
      assert.equal(normalReleaseLocks, 1);
      assert.equal(normalBodyCancels, 0);

      // 5b. Sync-throwing reader.cancel(): releaseLock() runs, then releaseResponseBody(res) falls back
      const callOrder: string[] = [];
      const syncThrowRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({
              done: false,
              value: new Uint8Array(64).fill(66),
            }),
            cancel: () => {
              callOrder.push('reader.cancel');
              throw new Error('reader.cancel sync throw');
            },
            releaseLock: () => {
              callOrder.push('reader.releaseLock');
            },
          }),
          cancel: () => {
            callOrder.push('body.cancel');
          },
        },
      } as unknown as Response;
      assert.equal(await readBoundedJsonResponse(syncThrowRes, 16), null);
      assert.deepEqual(callOrder, [
        'reader.cancel',
        'reader.releaseLock',
        'body.cancel',
      ]);

      // 5c. Missing reader.cancel falls back to releaseResponseBody(res)
      let missingCancelReleaseLocks = 0;
      let missingCancelBodyCancels = 0;
      const missingCancelRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({
              done: false,
              value: new Uint8Array(64).fill(67),
            }),
            releaseLock: () => {
              missingCancelReleaseLocks += 1;
            },
          }),
          cancel: () => {
            missingCancelBodyCancels += 1;
          },
        },
      } as unknown as Response;
      assert.equal(await readBoundedJsonResponse(missingCancelRes, 16), null);
      assert.equal(missingCancelReleaseLocks, 1);
      assert.equal(missingCancelBodyCancels, 1);

      // 5d. Async-rejecting reader.cancel(): does not double-cancel and emits zero unhandled rejections
      let asyncRejectReaderCancels = 0;
      let asyncRejectBodyCancels = 0;
      const asyncRejectRes = {
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({
              done: false,
              value: new Uint8Array(64).fill(68),
            }),
            cancel: () => {
              asyncRejectReaderCancels += 1;
              return Promise.reject(new Error('async cancel rejection'));
            },
            releaseLock: () => {},
          }),
          cancel: () => {
            asyncRejectBodyCancels += 1;
          },
        },
      } as unknown as Response;
      assert.equal(await readBoundedJsonResponse(asyncRejectRes, 16), null);
      assert.equal(asyncRejectReaderCancels, 1);
      assert.equal(asyncRejectBodyCancels, 0);
    }

    // 6. observation-client.ts: flushErasures, register, send enforce timeout & clear timers when AbortSignal.timeout is missing or throws
    for (const mode of ['missing', 'throwing'] as const) {
      if (mode === 'missing') {
        Object.defineProperty(AbortSignal, 'timeout', {
          configurable: true,
          writable: true,
          value: undefined,
        });
      } else {
        Object.defineProperty(AbortSignal, 'timeout', {
          configurable: true,
          writable: true,
          value: () => {
            throw new TypeError('AbortSignal.timeout unavailable');
          },
        });
      }

      const scheduled8s: number[] = [];
      let clearedTimers = 0;
      g.setTimeout = ((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (ms === 8_000) {
          scheduled8s.push(ms);
          return prevSetTimeout(cb, 25, ...args);
        }
        return prevSetTimeout(cb, ms, ...args);
      }) as typeof setTimeout;
      g.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
        clearedTimers += 1;
        return prevClearTimeout(id);
      }) as typeof clearTimeout;

      try {
        const submitterId = '11111111-1111-4111-8111-111111111111';
        const { storage, data } = createMemoryStorage();
        const seenSignals: Array<AbortSignal | undefined> = [];
        let registerStallOnce = true;
        let sendStallOnce = true;
        let deleteStallOnce = true;
        const stalledRegister = createStalledStreamResponse(200);
        const stalledSend404 = createStalledStreamResponse(404);

        const client = new ObservationClient({
          storage,
          now: () => 1_700_000_000_000,
          extensionVersion: '2.1.0',
          optedIn: async () => true,
          submitterPath: '/api/v1/rate/extension/submitter',
          observationPath: '/api/v1/rate/extension/observations',
          fetch: async (url: string, init: RequestInit) => {
            seenSignals.push(init.signal ?? undefined);
            if (url.endsWith('/submitter') && init.method === 'POST') {
              if (registerStallOnce) {
                registerStallOnce = false;
                return stalledRegister.response;
              }
              return new Response(JSON.stringify({ submitterId }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (url.endsWith('/observations') && init.method === 'POST') {
              if (sendStallOnce) {
                sendStallOnce = false;
                return stalledSend404.response;
              }
              return new Response(JSON.stringify({ ok: true }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            if (url.endsWith('/submitter') && init.method === 'DELETE') {
              if (deleteStallOnce) {
                deleteStallOnce = false;
                return new Promise<Response>((_resolve, reject) => {
                  const sig = init.signal;
                  if (sig?.aborted) {
                    reject(new Error('aborted'));
                    return;
                  }
                  sig?.addEventListener(
                    'abort',
                    () => reject(new Error('timeout aborted')),
                    { once: true }
                  );
                });
              }
              return new Response(null, { status: 200 });
            }
            return new Response(null, { status: 404 });
          },
        });

        // 6a. register stalled post-header body aborts via fallback timer and clears timer
        const startedReg = Date.now();
        await client.send('https://rate.vn', SAMPLE_OBSERVATION);
        assert.ok(Date.now() - startedReg < 2_000);
        assert.equal(stalledRegister.stats.readerCancelCalls, 1);
        assert.equal(stalledRegister.stats.releaseLockCalls, 1);
        assert.equal(data.has(SUBMITTER_KEY), false);

        // 6b. register succeeds + send hits stalled 404 body (code read aborts cleanly)
        const startedSend = Date.now();
        await client.send('https://rate.vn', SAMPLE_OBSERVATION);
        assert.ok(Date.now() - startedSend < 2_000);
        assert.equal(stalledSend404.stats.readerCancelCalls, 1);
        assert.equal(stalledSend404.stats.releaseLockCalls, 1);
        assert.deepEqual(data.get(SUBMITTER_KEY), {
          id: submitterId,
          apiBaseUrl: 'https://rate.vn',
        });

        // 6c. fast send succeeds cleanly and clears its timer
        await client.send('https://rate.vn', SAMPLE_OBSERVATION);

        // 6d. forget() triggers flushErasures: first DELETE stalls and times out (keeps queued),
        //     retryErasures() succeeds 200 and clears queue
        const startedForget = Date.now();
        await client.forget();
        assert.ok(Date.now() - startedForget < 2_000);
        assert.equal(data.has(SUBMITTER_KEY), false);
        assert.equal(
          (data.get(PENDING_ERASURE_KEY) as unknown[] | undefined)?.length,
          1,
          `${mode}: timed-out erasure must remain queued`
        );

        await client.retryErasures();
        assert.equal(
          data.has(PENDING_ERASURE_KEY),
          false,
          `${mode}: confirmed erasure must clear queue`
        );

        assert.equal(
          seenSignals.length,
          6,
          `${mode}: expected 6 observation-client requests`
        );
        for (const sig of seenSignals) {
          assert.ok(
            sig instanceof AbortSignal,
            `${mode}: every observation-client request must pass fallback AbortSignal`
          );
        }
        assert.equal(
          scheduled8s.length,
          6,
          `${mode}: every observation-client request must schedule 8s fallback timer`
        );
        assert.equal(
          clearedTimers,
          6,
          `${mode}: every observation-client fallback timer must be cleared in finally`
        );
      } finally {
        g.setTimeout = prevSetTimeout;
        g.clearTimeout = prevClearTimeout;
        restoreAbortSignalTimeout();
      }
    }

    // 7. sidepanel.ts: fetchAndRenderDealRadar & fetchAndRenderMerchantTrustDirectory enforce timeout
    //    and clear timers when AbortSignal.timeout is missing or throws
    for (const mode of ['missing', 'throwing'] as const) {
      if (mode === 'missing') {
        Object.defineProperty(AbortSignal, 'timeout', {
          configurable: true,
          writable: true,
          value: undefined,
        });
      } else {
        Object.defineProperty(AbortSignal, 'timeout', {
          configurable: true,
          writable: true,
          value: () => {
            throw new TypeError('AbortSignal.timeout unavailable');
          },
        });
      }

      const scheduled8s: number[] = [];
      let cleared8s = 0;
      const active8sTimers = new Set<ReturnType<typeof setTimeout>>();
      g.setTimeout = ((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (ms === 8_000) {
          scheduled8s.push(ms);
          const id = prevSetTimeout(cb, 25, ...args);
          active8sTimers.add(id);
          return id;
        }
        return prevSetTimeout(cb, ms, ...args);
      }) as typeof setTimeout;
      g.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
        if (id !== undefined && active8sTimers.has(id)) {
          active8sTimers.delete(id);
          cleared8s += 1;
        }
        return prevClearTimeout(id);
      }) as typeof clearTimeout;

      try {
        const elements = new Map<
          string,
          ReturnType<typeof createFakeElement>
        >();
        const makeEl = (id: string) => {
          const el = createFakeElement(id);
          elements.set(id, el);
          return el;
        };
        makeEl('panel-root');
        const dealRadarSlot = makeEl('deal-radar-slot');
        const merchantSlot = makeEl('merchant-trust-slot');
        makeEl('pinned-alerts-slot');
        makeEl('quick-query-form');
        makeEl('quick-query-input');
        makeEl('btn-refresh');
        makeEl('btn-settings');
        makeEl('settings-drawer');
        makeEl('chk-crowd-optin');
        makeEl('chk-checkout-guard');
        makeEl('inp-api-base');

        const domReadyListeners: Array<() => void> = [];
        const fetchedUrls: string[] = [];
        const fetchSignals: Array<AbortSignal | undefined> = [];
        const stalledDeals = createStalledStreamResponse(200);
        const stalledMerchants = createStalledStreamResponse(200);

        g.document = {
          documentElement: { lang: 'en' },
          addEventListener: (ev: string, fn: () => void) => {
            if (ev === 'DOMContentLoaded') domReadyListeners.push(fn);
          },
          getElementById: (id: string) => elements.get(id) ?? null,
          querySelectorAll: () => [],
        };

        g.fetch = async (url: string, init?: { signal?: AbortSignal }) => {
          fetchedUrls.push(url);
          fetchSignals.push(init?.signal);
          const parsed = new URL(url);
          if (parsed.pathname === '/api/v1/rate/deals') {
            if (mode === 'missing') {
              return stalledDeals.response;
            }
            return new Response(
              JSON.stringify({
                ok: true,
                data: {
                  genuineDeals: [
                    {
                      productName: 'iPhone 16 Pro 256GB',
                      platform: 'shopee',
                      merchantName: 'Apple Flagship Store',
                      priceCurrent: 27_990_000,
                      savingsVsMedianVnd: 2_000_000,
                      savingsVsMedianPct: 7,
                      currency: 'VND',
                      productHref: '/products/iphone-16-pro',
                      offerUrl: 'https://shopee.vn/product/1/2',
                    },
                  ],
                  priceSpreadLeaders: [],
                  fakeSaleTraps: [],
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (parsed.pathname === '/api/v1/rate/merchants') {
            if (mode === 'missing') {
              return stalledMerchants.response;
            }
            return new Response(
              JSON.stringify({
                ok: true,
                data: [
                  {
                    id: 'merchant-1',
                    slug: 'apple-flagship',
                    name: 'Apple Flagship Store',
                    platform: 'shopee',
                    is_official: true,
                    trust_score: 95,
                    product_count: 42,
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(null, { status: 404 });
        };

        g.chrome = {
          i18n: { getMessage: () => '' },
          storage: {
            local: {
              get: async () => ({ apiBaseUrl: 'https://rate.vn' }),
              set: async () => {},
            },
            onChanged: { addListener: () => {} },
          },
          runtime: {
            sendMessage: async (msg: Record<string, unknown>) => {
              if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
                return {
                  ok: true,
                  settings: {
                    apiBaseUrl: 'https://rate.vn',
                    crowdContributeOptIn: false,
                    checkoutGuardEnabled: true,
                  },
                  signal: null,
                  data: null,
                };
              }
              return { ok: false };
            },
          },
        };

        await import(
          new URL(`./sidepanel/sidepanel.js?case=5055_${mode}`, import.meta.url)
            .href
        );
        const domReadyCb = domReadyListeners[0];
        assert.ok(domReadyCb);
        domReadyCb();

        // Wait for async fetchAndRenderDealRadar and fetchAndRenderMerchantTrustDirectory
        await new Promise((r) => prevSetTimeout(r, 80));

        assert.equal(
          fetchedUrls.length,
          2,
          `${mode}: sidepanel must fetch deals and merchants`
        );
        for (const sig of fetchSignals) {
          assert.ok(
            sig instanceof AbortSignal,
            `${mode}: sidepanel fetch must pass fallback AbortSignal`
          );
        }
        assert.deepEqual(scheduled8s, [8_000, 8_000]);
        assert.equal(
          cleared8s,
          2,
          `${mode}: sidepanel must clear both 8s fallback timers in finally`
        );
        assert.equal(active8sTimers.size, 0);

        if (mode === 'missing') {
          assert.equal(stalledDeals.stats.readerCancelCalls, 1);
          assert.equal(stalledDeals.stats.releaseLockCalls, 1);
          assert.equal(stalledDeals.stats.bodyCancelCalls, 0);
          assert.equal(stalledMerchants.stats.readerCancelCalls, 1);
          assert.equal(stalledMerchants.stats.releaseLockCalls, 1);
          assert.equal(stalledMerchants.stats.bodyCancelCalls, 0);
          assert.equal(dealRadarSlot.innerHTML, '');
          assert.equal(merchantSlot.innerHTML, '');
        } else {
          assert.ok(
            dealRadarSlot.innerHTML.includes('iPhone 16 Pro 256GB'),
            'throwing mode fast deals response must render Deal Radar'
          );
          assert.ok(
            merchantSlot.innerHTML.includes(
              'data-merchant-trust-directory="true"'
            ),
            'throwing mode fast merchants response must render Merchant Trust Directory'
          );
        }
      } finally {
        g.setTimeout = prevSetTimeout;
        g.clearTimeout = prevClearTimeout;
        restoreAbortSignalTimeout();
      }
    }

    // 8. Static source guards: shared helper usage and zero bare AbortSignal.timeout calls
    {
      const sidepanelSrc = fs.readFileSync(
        path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
        'utf8'
      );
      const obsSrc = fs.readFileSync(
        path.resolve(__dirname, 'background/observation-client.ts'),
        'utf8'
      );
      assert.equal(
        /AbortSignal\.timeout\s*\(/.test(sidepanelSrc),
        false,
        'sidepanel.ts must not call AbortSignal.timeout directly'
      );
      assert.equal(
        /AbortSignal\.timeout\s*\(/.test(obsSrc),
        false,
        'observation-client.ts must not call AbortSignal.timeout directly'
      );
      assert.ok(
        sidepanelSrc.includes('createBoundedTimeoutSignal('),
        'sidepanel.ts must use createBoundedTimeoutSignal'
      );
      assert.ok(
        obsSrc.includes('createBoundedTimeoutSignal('),
        'observation-client.ts must use createBoundedTimeoutSignal'
      );
    }

    await new Promise((r) => prevSetTimeout(r, 25));
    assert.deepEqual(
      unhandled,
      [],
      `Expected zero unhandled rejections, got: ${unhandled.map(String).join('; ')}`
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
    g.setTimeout = prevSetTimeout;
    g.clearTimeout = prevClearTimeout;
    restoreAbortSignalTimeout();
    if (prevFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = prevFetch;
    }
    if (prevChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = prevChrome;
    }
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1].trim().length > 0 &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  runExtensionBoundedTimeoutWave124Tests()
    .then(() => {
      process.stdout.write(
        'All extension-bounded-timeout-wave124 tests passed.\n'
      );
    })
    .catch((err) => {
      process.stderr.write(
        `extension-bounded-timeout-wave124.test.ts failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      );
      process.exit(1);
    });
}
