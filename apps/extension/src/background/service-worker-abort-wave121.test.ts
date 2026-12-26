/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface StalledResponseStats {
  readCalls: number;
  readerCancelCalls: number;
  releaseLockCalls: number;
  bodyCancelCalls: number;
}

function createStalledStreamResponse(status = 200): {
  response: Response;
  stats: StalledResponseStats;
} {
  const stats: StalledResponseStats = {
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
            // Intentionally never resolves to simulate a stalled post-header stream.
          });
        },
        cancel: () => {
          stats.readerCancelCalls += 1;
          return new Promise<void>(() => {
            // Intentionally never resolves to prove non-blocking cancellation.
          });
        },
        releaseLock: () => {
          stats.releaseLockCalls += 1;
        },
      }),
      cancel: () => {
        stats.bodyCancelCalls += 1;
        return new Promise<void>(() => {
          // Intentionally never resolves to prove non-blocking body cleanup.
        });
      },
    },
  } as unknown as Response;
  return { response, stats };
}

export async function runServiceWorkerAbortWave121Tests(): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevFetch = g.fetch;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const origAbortSignalTimeoutDescriptor = Object.getOwnPropertyDescriptor(
    AbortSignal,
    'timeout'
  );

  try {
    const onMessageListeners: Array<
      (
        msg: unknown,
        sender: unknown,
        sendResponse: (res: unknown) => void
      ) => boolean
    > = [];
    const seenSignals: Array<AbortSignal | undefined> = [];
    let nextFetchHandler: (
      url: string,
      init?: RequestInit
    ) => Promise<Response> = async () =>
      new Response(JSON.stringify({ ok: true, data: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    g.fetch = async (url: string, init?: RequestInit) => {
      seenSignals.push(init?.signal ?? undefined);
      return nextFetchHandler(url, init);
    };

    g.chrome = {
      i18n: { getMessage: () => '' },
      runtime: {
        id: 'rate-ext-5013',
        getManifest: () => ({ version: '2.1.0' }),
        getURL: (p: string) => `chrome-extension://rate-ext-5013/${p}`,
        onStartup: { addListener: () => {} },
        onInstalled: { addListener: () => {} },
        onMessage: {
          addListener: (
            fn: (
              msg: unknown,
              sender: unknown,
              sendResponse: (res: unknown) => void
            ) => boolean
          ) => {
            onMessageListeners.push(fn);
          },
        },
      },
      sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
      action: {
        setBadgeText: async () => {},
        setBadgeBackgroundColor: async () => {},
      },
      tabs: { create: async () => {}, query: async () => [] },
      storage: {
        local: {
          get: async () => ({ apiBaseUrl: 'https://rate.vn' }),
          set: async () => {},
          remove: async () => {},
        },
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
    };

    await import(
      new URL('./service-worker.js?case=5013abort', import.meta.url).href
    );
    const onMessage = onMessageListeners[0];
    assert.ok(onMessage, 'service-worker must register an onMessage listener');

    const dispatch = (
      msg: unknown,
      sender: unknown
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const ret = onMessage(msg, sender, (res) =>
          resolve(res as Record<string, unknown>)
        );
        if (ret === false) {
          queueMicrotask(() => resolve({ __noResponse: true }));
        }
      });

    const privilegedSender = {
      id: 'rate-ext-5013',
      url: 'chrome-extension://rate-ext-5013/sidepanel/sidepanel.html',
    };
    const validUuid = '11111111-1111-4111-8111-111111111111';
    const validSocialUrl =
      'https://www.tiktok.com/@reviewer/video/7123456789012345678';

    // 1. requestLookup (AbortSignal.timeout path): stalled post-header stream aborts promptly,
    //    releases lock non-blockingly, and returns { ok: false, status: null }.
    {
      const requestedTimeouts: number[] = [];
      const origTimeout = AbortSignal.timeout.bind(AbortSignal);
      Object.defineProperty(AbortSignal, 'timeout', {
        configurable: true,
        writable: true,
        value: (ms: number) => {
          requestedTimeouts.push(ms);
          return origTimeout(25);
        },
      });
      // Node.js AbortSignal.timeout() uses an unref'd timer, so hold a ref'd
      // keepalive timer during the test so the event loop waits for it to fire.
      const keepAlive = prevSetTimeout(() => {}, 5_000);
      try {
        seenSignals.length = 0;
        const { response, stats } = createStalledStreamResponse(200);
        nextFetchHandler = async () => response;

        const startedAt = Date.now();
        const res = await dispatch(
          { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'iPhone 16 Pro Max' },
          privilegedSender
        );
        const elapsedMs = Date.now() - startedAt;

        assert.deepEqual(requestedTimeouts, [10_000]);
        assert.ok(
          seenSignals[0] instanceof AbortSignal,
          'requestLookup must pass an AbortSignal to fetch'
        );
        assert.equal(seenSignals[0]?.aborted, true);
        assert.equal(res.ok, false);
        assert.equal(res.status, null);
        assert.equal(stats.readCalls, 1);
        assert.equal(stats.readerCancelCalls, 1);
        assert.equal(stats.releaseLockCalls, 1);
        assert.ok(stats.bodyCancelCalls >= 1);
        assert.ok(
          elapsedMs < 2_000,
          `Stalled lookup stream should abort promptly, took ${elapsedMs}ms`
        );
      } finally {
        prevClearTimeout(keepAlive);
        if (origAbortSignalTimeoutDescriptor) {
          Object.defineProperty(
            AbortSignal,
            'timeout',
            origAbortSignalTimeoutDescriptor
          );
        }
      }
    }

    // 2. requestLookup (AbortController + setTimeout fallback when AbortSignal.timeout is absent):
    //    aborts stalled post-header stream promptly, returns status: null, and clears timer in finally.
    {
      Object.defineProperty(AbortSignal, 'timeout', {
        configurable: true,
        writable: true,
        value: undefined,
      });
      const scheduledDelays: number[] = [];
      let clearedTimers = 0;
      g.setTimeout = ((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (ms === 10_000) {
          scheduledDelays.push(ms);
          return prevSetTimeout(cb, 25, ...args);
        }
        return prevSetTimeout(cb, ms, ...args);
      }) as typeof setTimeout;
      g.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
        clearedTimers += 1;
        return prevClearTimeout(id);
      }) as typeof clearTimeout;

      try {
        const { response, stats } = createStalledStreamResponse(200);
        nextFetchHandler = async () => response;

        const startedAt = Date.now();
        const res = await dispatch(
          { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'Samsung S25 Ultra' },
          privilegedSender
        );
        const elapsedMs = Date.now() - startedAt;

        assert.deepEqual(scheduledDelays, [10_000]);
        assert.ok(
          clearedTimers >= 1,
          'Fallback timer must be cleared in finally'
        );
        assert.equal(res.ok, false);
        assert.equal(res.status, null);
        assert.equal(stats.readCalls, 1);
        assert.equal(stats.readerCancelCalls, 1);
        assert.equal(stats.releaseLockCalls, 1);
        assert.ok(stats.bodyCancelCalls >= 1);
        assert.ok(
          elapsedMs < 2_000,
          `Fallback stalled lookup should abort promptly, took ${elapsedMs}ms`
        );

        // Fast valid response under fallback still succeeds and clears its 10s timer in finally.
        const clearsBefore = clearedTimers;
        nextFetchHandler = async () =>
          new Response(JSON.stringify({ ok: true, data: null }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        const okRes = await dispatch(
          { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'MacBook Air M4' },
          privilegedSender
        );
        assert.equal(okRes.ok, true);
        assert.equal(
          clearedTimers,
          clearsBefore + 1,
          'Successful fallback lookup must clear its timeout timer in finally'
        );
      } finally {
        g.setTimeout = prevSetTimeout;
        g.clearTimeout = prevClearTimeout;
        if (origAbortSignalTimeoutDescriptor) {
          Object.defineProperty(
            AbortSignal,
            'timeout',
            origAbortSignalTimeoutDescriptor
          );
        }
      }
    }

    // 3. requestLookup when AbortSignal.timeout throws falls back to AbortController + setTimeout
    //    and clears the timer in finally; pre-aborted signal after headers cancels body without reading.
    {
      Object.defineProperty(AbortSignal, 'timeout', {
        configurable: true,
        writable: true,
        value: () => {
          throw new TypeError('AbortSignal.timeout unsupported');
        },
      });
      const scheduledDelays: number[] = [];
      let clearedTimers = 0;
      g.setTimeout = ((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (ms === 10_000) {
          scheduledDelays.push(ms);
          return prevSetTimeout(cb, 25, ...args);
        }
        return prevSetTimeout(cb, ms, ...args);
      }) as typeof setTimeout;
      g.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
        clearedTimers += 1;
        return prevClearTimeout(id);
      }) as typeof clearTimeout;

      try {
        const { response, stats } = createStalledStreamResponse(200);
        nextFetchHandler = async () => response;
        const res = await dispatch(
          { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'Pixel 9 Pro' },
          privilegedSender
        );
        assert.deepEqual(scheduledDelays, [10_000]);
        assert.ok(clearedTimers >= 1);
        assert.equal(res.ok, false);
        assert.equal(res.status, null);
        assert.equal(stats.readerCancelCalls, 1);
        assert.equal(stats.releaseLockCalls, 1);
      } finally {
        g.setTimeout = prevSetTimeout;
        g.clearTimeout = prevClearTimeout;
        if (origAbortSignalTimeoutDescriptor) {
          Object.defineProperty(
            AbortSignal,
            'timeout',
            origAbortSignalTimeoutDescriptor
          );
        }
      }
    }

    // 3b. requestLookup pre-aborted signal right after headers cancels body without reading
    //     and returns { ok: false, status: null }.
    {
      const preAbortedController = new AbortController();
      Object.defineProperty(AbortSignal, 'timeout', {
        configurable: true,
        writable: true,
        value: () => preAbortedController.signal,
      });
      try {
        let readerCalls = 0;
        let cancelCalls = 0;
        nextFetchHandler = async () => {
          preAbortedController.abort();
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            body: {
              getReader: () => {
                readerCalls += 1;
                throw new Error('must not read pre-aborted response body');
              },
              cancel: () => {
                cancelCalls += 1;
              },
            },
          } as unknown as Response;
        };

        const res = await dispatch(
          { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'Sony WH-1000XM5' },
          privilegedSender
        );
        assert.equal(res.ok, false);
        assert.equal(res.status, null);
        assert.equal(readerCalls, 0);
        assert.equal(cancelCalls, 1);
      } finally {
        if (origAbortSignalTimeoutDescriptor) {
          Object.defineProperty(
            AbortSignal,
            'timeout',
            origAbortSignalTimeoutDescriptor
          );
        }
      }
    }

    // 4. requestLookup non-aborted malformed JSON on HTTP 200 still reports status: 200.
    {
      nextFetchHandler = async () =>
        new Response('{not-json', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      const res = await dispatch(
        { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'iPad Pro M4' },
        privilegedSender
      );
      assert.equal(res.ok, false);
      assert.equal(res.status, 200);
    }

    // 5. RATE_SUBMIT_BAIT_REPORT: stalled post-header stream on HTTP 200 aborts promptly when
    //    the 8s fallback timeout fires, releases lock non-blockingly, and returns { ok: false, status: 0 }.
    {
      Object.defineProperty(AbortSignal, 'timeout', {
        configurable: true,
        writable: true,
        value: undefined,
      });
      const scheduledDelays: number[] = [];
      let clearedTimers = 0;
      g.setTimeout = ((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (ms === 8_000) {
          scheduledDelays.push(ms);
          return prevSetTimeout(cb, 25, ...args);
        }
        return prevSetTimeout(cb, ms, ...args);
      }) as typeof setTimeout;
      g.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
        clearedTimers += 1;
        return prevClearTimeout(id);
      }) as typeof clearTimeout;

      try {
        const { response, stats } = createStalledStreamResponse(200);
        nextFetchHandler = async () => response;

        const startedAt = Date.now();
        const res = await dispatch(
          {
            type: 'RATE_SUBMIT_BAIT_REPORT',
            merchantId: validUuid,
            action: 'report',
            reason: 'messaged_out_of_stock',
          },
          privilegedSender
        );
        const elapsedMs = Date.now() - startedAt;

        assert.deepEqual(scheduledDelays, [8_000]);
        assert.ok(clearedTimers >= 1);
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(typeof res.error, 'string');
        assert.ok(String(res.error).length > 0);
        assert.equal(stats.readCalls, 1);
        assert.equal(stats.readerCancelCalls, 1);
        assert.equal(stats.releaseLockCalls, 1);
        assert.ok(stats.bodyCancelCalls >= 1);
        assert.ok(
          elapsedMs < 2_000,
          `Stalled bait-report stream should abort promptly, took ${elapsedMs}ms`
        );
      } finally {
        g.setTimeout = prevSetTimeout;
        g.clearTimeout = prevClearTimeout;
        if (origAbortSignalTimeoutDescriptor) {
          Object.defineProperty(
            AbortSignal,
            'timeout',
            origAbortSignalTimeoutDescriptor
          );
        }
      }
    }

    // 6. RATE_SUBMIT_SOCIAL_LINK: stalled post-header stream on HTTP 200 aborts promptly when
    //    the 8s fallback timeout fires, releases lock non-blockingly, and returns { ok: false, status: 0 }.
    {
      Object.defineProperty(AbortSignal, 'timeout', {
        configurable: true,
        writable: true,
        value: undefined,
      });
      const scheduledDelays: number[] = [];
      let clearedTimers = 0;
      g.setTimeout = ((
        cb: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (ms === 8_000) {
          scheduledDelays.push(ms);
          return prevSetTimeout(cb, 25, ...args);
        }
        return prevSetTimeout(cb, ms, ...args);
      }) as typeof setTimeout;
      g.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
        clearedTimers += 1;
        return prevClearTimeout(id);
      }) as typeof clearTimeout;

      try {
        const { response, stats } = createStalledStreamResponse(200);
        nextFetchHandler = async () => response;

        const startedAt = Date.now();
        const res = await dispatch(
          {
            type: 'RATE_SUBMIT_SOCIAL_LINK',
            masterProductId: validUuid,
            url: validSocialUrl,
          },
          privilegedSender
        );
        const elapsedMs = Date.now() - startedAt;

        assert.deepEqual(scheduledDelays, [8_000]);
        assert.ok(clearedTimers >= 1);
        assert.equal(res.ok, false);
        assert.equal(res.status, 0);
        assert.equal(typeof res.error, 'string');
        assert.ok(String(res.error).length > 0);
        assert.equal(stats.readCalls, 1);
        assert.equal(stats.readerCancelCalls, 1);
        assert.equal(stats.releaseLockCalls, 1);
        assert.ok(stats.bodyCancelCalls >= 1);
        assert.ok(
          elapsedMs < 2_000,
          `Stalled social-link stream should abort promptly, took ${elapsedMs}ms`
        );
      } finally {
        g.setTimeout = prevSetTimeout;
        g.clearTimeout = prevClearTimeout;
        if (origAbortSignalTimeoutDescriptor) {
          Object.defineProperty(
            AbortSignal,
            'timeout',
            origAbortSignalTimeoutDescriptor
          );
        }
      }
    }

    // 7. Static source guard: every readBoundedJsonResponse call in service-worker.ts
    //    forwards an AbortSignal option.
    {
      const swSrc = fs.readFileSync(
        path.resolve(__dirname, 'service-worker.ts'),
        'utf8'
      );
      const callMatches = [
        ...swSrc.matchAll(/readBoundedJsonResponse\(([\s\S]*?)\);/g),
      ];
      assert.equal(
        callMatches.length,
        3,
        `Expected 3 readBoundedJsonResponse call sites in service-worker.ts, found ${callMatches.length}`
      );
      for (const match of callMatches) {
        assert.ok(
          match[1]?.includes('signal'),
          `Every readBoundedJsonResponse call in service-worker.ts must pass a signal: ${match[0]}`
        );
      }
    }

    // Allow microtasks/timers to surface any stray unhandled rejections.
    await new Promise((resolve) => prevSetTimeout(resolve, 25));
    assert.deepEqual(
      unhandled,
      [],
      `Expected zero unhandled rejections, got: ${unhandled.map(String).join('; ')}`
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
    g.setTimeout = prevSetTimeout;
    g.clearTimeout = prevClearTimeout;
    if (origAbortSignalTimeoutDescriptor) {
      Object.defineProperty(
        AbortSignal,
        'timeout',
        origAbortSignalTimeoutDescriptor
      );
    }
    if (prevChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = prevChrome;
    }
    if (prevFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = prevFetch;
    }
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1].trim().length > 0 &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  runServiceWorkerAbortWave121Tests()
    .then(() => {
      process.stdout.write('All service-worker-abort-wave121 tests passed.\n');
    })
    .catch((err) => {
      process.stderr.write(
        `service-worker-abort-wave121.test.ts failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      );
      process.exit(1);
    });
}
