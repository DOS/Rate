/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PINNED_ALERTS_STORAGE_KEY } from './sidepanel/panel-view.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

interface StalledStreamStats {
  readCalls: number;
  readerCancelCalls: number;
  releaseLockCalls: number;
  bodyCancelCalls: number;
}

function createStalledStreamResponse(status = 200): {
  response: Response;
  stats: StalledStreamStats;
} {
  const stats: StalledStreamStats = {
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
            // Intentionally stalled post-header stream.
          });
        },
        cancel: () => {
          stats.readerCancelCalls += 1;
          return new Promise<void>(() => {
            // Intentionally never settles to prove non-blocking cancel.
          });
        },
        releaseLock: () => {
          stats.releaseLockCalls += 1;
        },
      }),
      cancel: () => {
        stats.bodyCancelCalls += 1;
        return new Promise<void>(() => {
          // Intentionally never settles.
        });
      },
    },
  } as unknown as Response;
  return { response, stats };
}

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

export async function runExtensionSubmitTimeoutWave125Tests(): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevFetch = g.fetch;
  const prevDocument = g.document;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevAbortController = g.AbortController;
  const origAbortSignalTimeoutDescriptor = Object.getOwnPropertyDescriptor(
    AbortSignal,
    'timeout'
  );

  const restoreTimersAndAbortGlobals = () => {
    g.setTimeout = prevSetTimeout;
    g.clearTimeout = prevClearTimeout;
    g.AbortController = prevAbortController;
    if (origAbortSignalTimeoutDescriptor) {
      Object.defineProperty(
        AbortSignal,
        'timeout',
        origAbortSignalTimeoutDescriptor
      );
    }
  };

  try {
    // -------------------------------------------------------------------------
    // PART 1: service-worker.ts unified timeout + submit handler hardening
    // -------------------------------------------------------------------------
    {
      const onMessageListeners: Array<
        (
          msg: unknown,
          sender: unknown,
          sendResponse: (res: unknown) => void
        ) => boolean
      > = [];
      const seenFetchSignals: Array<AbortSignal | undefined> = [];
      let nextFetchHandler: (
        url: string,
        init?: RequestInit
      ) => Promise<Response> = async () =>
        new Response(
          JSON.stringify({ ok: true, code: 'OK', data: { id: 1 } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );

      g.fetch = async (url: string, init?: RequestInit) => {
        seenFetchSignals.push(init?.signal ?? undefined);
        return nextFetchHandler(url, init);
      };

      g.chrome = {
        i18n: { getMessage: () => '' },
        runtime: {
          id: 'rate-ext-5066',
          getManifest: () => ({ version: '2.1.0' }),
          getURL: (p: string) => `chrome-extension://rate-ext-5066/${p}`,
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
        new URL(
          './background/service-worker.js?case=5066submit',
          import.meta.url
        ).href
      );
      const onMessage = onMessageListeners[0];
      assert.ok(
        onMessage,
        'service-worker must register an onMessage listener'
      );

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
        id: 'rate-ext-5066',
        url: 'chrome-extension://rate-ext-5066/sidepanel/sidepanel.html',
      };
      const validUuid = '11111111-1111-4111-8111-111111111111';
      const validSocialUrl =
        'https://www.tiktok.com/@reviewer/video/7123456789012345678';

      const baitMsg = {
        type: 'RATE_SUBMIT_BAIT_REPORT',
        merchantId: validUuid,
        action: 'report',
        reason: 'messaged_out_of_stock',
      };
      const socialMsg = {
        type: 'RATE_SUBMIT_SOCIAL_LINK',
        masterProductId: validUuid,
        url: validSocialUrl,
      };

      // 1a. Native AbortSignal.timeout(8_000) path on both submit handlers
      for (const [label, msg] of [
        ['bait-report', baitMsg],
        ['social-link', socialMsg],
      ] as const) {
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
        const keepAlive = prevSetTimeout(() => {}, 5_000);
        try {
          seenFetchSignals.length = 0;
          const { response, stats } = createStalledStreamResponse(200);
          nextFetchHandler = async () => response;

          const startedAt = Date.now();
          const res = await dispatch(msg, privilegedSender);
          const elapsedMs = Date.now() - startedAt;

          assert.deepEqual(
            requestedTimeouts,
            [8_000],
            `${label} must request 8_000ms via createBoundedTimeoutSignal`
          );
          assert.ok(seenFetchSignals[0] instanceof AbortSignal);
          assert.equal(seenFetchSignals[0]?.aborted, true);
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
            `${label} native AbortSignal.timeout should abort promptly, took ${elapsedMs}ms`
          );
        } finally {
          prevClearTimeout(keepAlive);
          restoreTimersAndAbortGlobals();
        }
      }

      // 1b. Both AbortSignal.timeout AND AbortController throw, return invalid signals, or are absent:
      //     submit handlers and requestLookup must never emit unhandled rejections, must reply cleanly,
      //     must not pass invalid signals to fetch, and must still enforce response byte caps.
      for (const mode of [
        'both-throw',
        'both-invalid',
        'both-missing',
      ] as const) {
        if (mode === 'both-throw') {
          Object.defineProperty(AbortSignal, 'timeout', {
            configurable: true,
            writable: true,
            value: () => {
              throw new TypeError('AbortSignal.timeout threw');
            },
          });
          g.AbortController = function BrokenAbortController() {
            throw new TypeError('AbortController constructor threw');
          };
        } else if (mode === 'both-invalid') {
          Object.defineProperty(AbortSignal, 'timeout', {
            configurable: true,
            writable: true,
            value: () => ({ notASignal: true }),
          });
          g.AbortController = function InvalidAbortController() {
            return { signal: { notASignal: true }, abort: null };
          };
        } else {
          Object.defineProperty(AbortSignal, 'timeout', {
            configurable: true,
            writable: true,
            value: undefined,
          });
          g.AbortController = undefined;
        }

        try {
          for (const [label, msg] of [
            ['bait-report', baitMsg],
            ['social-link', socialMsg],
          ] as const) {
            seenFetchSignals.length = 0;
            nextFetchHandler = async () =>
              new Response(
                JSON.stringify({ ok: true, code: 'OK', data: { saved: true } }),
                {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                }
              );
            const okRes = await dispatch(msg, privilegedSender);
            assert.equal(
              seenFetchSignals[0],
              undefined,
              `${mode}/${label}: must not forward invalid signal to fetch`
            );
            assert.equal(okRes.ok, true);
            assert.equal(okRes.status, 200);
            assert.equal(okRes.code, 'OK');
            assert.deepEqual(okRes.data, { saved: true });

            // Oversized response (> 64 KiB) still enforces byte cap when signal is undefined
            let oversizedCancels = 0;
            nextFetchHandler = async () =>
              ({
                ok: true,
                status: 200,
                headers: { get: () => null },
                body: {
                  getReader: () => {
                    let reads = 0;
                    return {
                      read: async () => {
                        reads += 1;
                        if (reads <= 3) {
                          return {
                            done: false,
                            value: new Uint8Array(40 * 1024).fill(65),
                          };
                        }
                        return { done: true, value: undefined };
                      },
                      cancel: () => {
                        oversizedCancels += 1;
                      },
                      releaseLock: () => {},
                    };
                  },
                },
              }) as unknown as Response;

            const cappedRes = await dispatch(msg, privilegedSender);
            assert.equal(cappedRes.ok, false);
            assert.equal(cappedRes.status, 200);
            assert.equal(cappedRes.code, 'INVALID_RESPONSE');
            assert.equal(typeof cappedRes.error, 'string');
            assert.ok(String(cappedRes.error).length > 0);
            assert.equal(cappedRes.data, null);
            assert.equal(
              oversizedCancels,
              1,
              `${mode}/${label}: oversized body must still cancel cleanly without signal`
            );
          }

          // requestLookup also works cleanly and enforces 256 KiB cap when timeout APIs fail
          seenFetchSignals.length = 0;
          let lookupOversizedCancels = 0;
          nextFetchHandler = async () =>
            ({
              ok: true,
              status: 200,
              headers: {
                get: (h: string) =>
                  h.toLowerCase() === 'content-length' ? '524288' : null,
              },
              body: {
                cancel: () => {
                  lookupOversizedCancels += 1;
                },
              },
            }) as unknown as Response;
          const lookupRes = await dispatch(
            { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'iPhone 16 Pro' },
            privilegedSender
          );
          assert.equal(seenFetchSignals[0], undefined);
          assert.equal(lookupRes.ok, false);
          assert.equal(lookupRes.status, 200);
          assert.equal(lookupOversizedCancels, 1);
        } finally {
          restoreTimersAndAbortGlobals();
        }
      }

      // 1c. Throwing res.status and res.ok getters after headers arrive:
      //     must invoke releaseResponseBody(res), clear fallback timer, and reply sanitized { ok: false, status: 0, error }.
      for (const [label, msg] of [
        ['bait-report', baitMsg],
        ['social-link', socialMsg],
      ] as const) {
        Object.defineProperty(AbortSignal, 'timeout', {
          configurable: true,
          writable: true,
          value: undefined,
        });
        let cleared8s = 0;
        const active8s = new Set<ReturnType<typeof setTimeout>>();
        g.setTimeout = ((
          cb: (...args: unknown[]) => void,
          ms?: number,
          ...args: unknown[]
        ) => {
          const id = prevSetTimeout(cb, ms, ...args);
          if (ms === 8_000) active8s.add(id);
          return id;
        }) as typeof setTimeout;
        g.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
          if (id !== undefined && active8s.has(id)) {
            active8s.delete(id);
            cleared8s += 1;
          }
          return prevClearTimeout(id);
        }) as typeof clearTimeout;

        try {
          // Throwing res.status getter
          let statusBodyCancels = 0;
          let statusReaderCalls = 0;
          nextFetchHandler = async () =>
            ({
              ok: true,
              get status(): number {
                throw new Error('poisoned\u0007 status\uD800 getter');
              },
              headers: { get: () => null },
              body: {
                getReader: () => {
                  statusReaderCalls += 1;
                  throw new Error('should not read body when status throws');
                },
                cancel: () => {
                  statusBodyCancels += 1;
                },
              },
            }) as unknown as Response;

          const statusErrRes = await dispatch(msg, privilegedSender);
          assert.equal(statusErrRes.ok, false);
          assert.equal(statusErrRes.status, 0);
          assert.equal(typeof statusErrRes.error, 'string');
          assert.equal(
            LONE_SURROGATE_RE.test(String(statusErrRes.error)),
            false
          );
          assert.equal(/\p{Cc}/u.test(String(statusErrRes.error)), false);
          assert.ok(String(statusErrRes.error).includes('poisoned'));
          assert.equal(
            statusBodyCancels,
            1,
            `${label}: releaseResponseBody must run when res.status getter throws`
          );
          assert.equal(statusReaderCalls, 0);
          assert.equal(cleared8s, 1);
          assert.equal(active8s.size, 0);

          // Throwing res.ok getter
          let okBodyCancels = 0;
          nextFetchHandler = async () =>
            ({
              get ok(): boolean {
                throw new Error('poisoned ok getter');
              },
              status: 200,
              headers: { get: () => null },
              body: {
                cancel: () => {
                  okBodyCancels += 1;
                },
              },
            }) as unknown as Response;

          const okErrRes = await dispatch(msg, privilegedSender);
          assert.equal(okErrRes.ok, false);
          assert.equal(okErrRes.status, 0);
          assert.equal(okErrRes.error, 'poisoned ok getter');
          assert.equal(
            okBodyCancels,
            1,
            `${label}: releaseResponseBody must run when res.ok getter throws`
          );
          assert.equal(cleared8s, 2);
          assert.equal(active8s.size, 0);

          // Revoked Proxy response
          const { proxy: revokedRes, revoke } = Proxy.revocable({}, {});
          revoke();
          nextFetchHandler = async () => revokedRes as unknown as Response;
          const revokedReply = await dispatch(msg, privilegedSender);
          assert.equal(revokedReply.ok, false);
          assert.equal(revokedReply.status, 0);
          assert.equal(typeof revokedReply.error, 'string');
          assert.ok(String(revokedReply.error).length > 0);
          assert.equal(cleared8s, 3);
          assert.equal(active8s.size, 0);

          // Null response from fetch
          nextFetchHandler = async () => null as unknown as Response;
          const nullReply = await dispatch(msg, privilegedSender);
          assert.equal(nullReply.ok, false);
          assert.equal(nullReply.status, 0);
          assert.equal(typeof nullReply.error, 'string');
          assert.ok(String(nullReply.error).length > 0);
          assert.equal(cleared8s, 4);
          assert.equal(active8s.size, 0);
        } finally {
          restoreTimersAndAbortGlobals();
        }
      }

      // 1d. Poisoned AbortSignal whose `.aborted` getter throws after headers arrive:
      //     isAbortSignalAborted fails closed, releases body, and replies { ok: false, status: 0, error }.
      for (const [label, msg] of [
        ['bait-report', baitMsg],
        ['social-link', socialMsg],
      ] as const) {
        let abortedReads = 0;
        const flakySignal = {
          get aborted(): boolean {
            abortedReads += 1;
            if (abortedReads === 1) return false; // passes createBoundedTimeoutSignal validation
            throw new Error('poisoned signal.aborted');
          },
          get reason(): unknown {
            throw new Error('poisoned signal.reason');
          },
          addEventListener: () => {},
          removeEventListener: () => {},
        };
        Object.defineProperty(AbortSignal, 'timeout', {
          configurable: true,
          writable: true,
          value: () => flakySignal,
        });
        try {
          let bodyCancels = 0;
          nextFetchHandler = async () =>
            ({
              ok: true,
              status: 200,
              headers: { get: () => null },
              body: {
                cancel: () => {
                  bodyCancels += 1;
                },
              },
            }) as unknown as Response;
          const res = await dispatch(msg, privilegedSender);
          assert.equal(res.ok, false);
          assert.equal(res.status, 0);
          assert.equal(typeof res.error, 'string');
          assert.ok(String(res.error).length > 0);
          assert.equal(
            bodyCancels,
            1,
            `${label}: poisoned signal.aborted must release body`
          );
        } finally {
          restoreTimersAndAbortGlobals();
        }
      }

      // 1e. Non-OK JSON responses still preserve error code (403 REPORT_DISMISSED, 409 DUPLICATE_LINK)
      {
        nextFetchHandler = async () =>
          new Response(
            JSON.stringify({ code: 'REPORT_DISMISSED', data: null }),
            {
              status: 403,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        const bait403 = await dispatch(baitMsg, privilegedSender);
        assert.equal(bait403.ok, false);
        assert.equal(bait403.status, 403);
        assert.equal(bait403.code, 'REPORT_DISMISSED');

        nextFetchHandler = async () =>
          new Response(JSON.stringify({ code: 'DUPLICATE_LINK', data: null }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          });
        const social409 = await dispatch(socialMsg, privilegedSender);
        assert.equal(social409.ok, false);
        assert.equal(social409.status, 409);
        assert.equal(social409.code, 'DUPLICATE_LINK');
      }
    }

    // -------------------------------------------------------------------------
    // PART 2: sidepanel.ts refreshPinnedAlertsLivePrices timeout unification
    //         and escapeHtml around formatPrice outputs
    // -------------------------------------------------------------------------
    {
      const makePinnedAlerts = (count: number) =>
        Array.from({ length: count }, (_, idx) => ({
          slug: `pinned-item-${idx + 1}`,
          productName: `Pinned Item ${idx + 1}`,
          categorySlug: 'smartphones',
          targetPriceVnd: 20_000_000,
          bestPriceAtPinVnd: 26_000_000,
          currentPriceVnd: 26_000_000,
          pinnedAt: '2026-12-25T00:00:00.000Z',
        }));

      const mountSidepanelCase = async (options: {
        caseTag: string;
        pinnedCount: number;
        notAvailableMessage?: string;
        lookupResponse?: Record<string, unknown>;
        fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
      }) => {
        const elements = new Map<
          string,
          ReturnType<typeof createFakeElement>
        >();
        const makeEl = (id: string) => {
          const el = createFakeElement(id);
          elements.set(id, el);
          return el;
        };
        const panelRoot = makeEl('panel-root');
        const dealRadarSlot = makeEl('deal-radar-slot');
        const merchantSlot = makeEl('merchant-trust-slot');
        const pinnedSlot = makeEl('pinned-alerts-slot');
        makeEl('form-quick-inspect');
        makeEl('inp-quick-query');
        makeEl('btn-refresh');
        makeEl('chk-crowd-optin');
        makeEl('chk-checkout-guard');
        makeEl('inp-api-base');

        const domReadyListeners: Array<() => void> = [];
        const savedPinnedSnapshots: Array<Array<Record<string, unknown>>> = [];
        const initialPins = makePinnedAlerts(options.pinnedCount);

        g.document = {
          documentElement: { lang: 'en' },
          addEventListener: (ev: string, fn: () => void) => {
            if (ev === 'DOMContentLoaded') domReadyListeners.push(fn);
          },
          getElementById: (id: string) => elements.get(id) ?? null,
          querySelectorAll: () => [],
        };

        g.fetch = options.fetchImpl;

        g.chrome = {
          i18n: {
            getMessage: (key: string) => {
              if (
                key === 'notAvailable' &&
                options.notAvailableMessage !== undefined
              ) {
                return options.notAvailableMessage;
              }
              return '';
            },
          },
          storage: {
            local: {
              get: async () => ({
                apiBaseUrl: 'https://rate.vn',
                [PINNED_ALERTS_STORAGE_KEY]: initialPins,
              }),
              set: async (items: Record<string, unknown>) => {
                if (Array.isArray(items[PINNED_ALERTS_STORAGE_KEY])) {
                  savedPinnedSnapshots.push(
                    items[PINNED_ALERTS_STORAGE_KEY] as Array<
                      Record<string, unknown>
                    >
                  );
                }
              },
            },
            onChanged: { addListener: () => {} },
          },
          runtime: {
            sendMessage: async (msg: Record<string, unknown>) => {
              if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
                return (
                  options.lookupResponse ?? {
                    ok: true,
                    settings: {
                      apiBaseUrl: 'https://rate.vn',
                      crowdContributeOptIn: false,
                      checkoutGuardEnabled: true,
                    },
                    signal: null,
                    data: null,
                  }
                );
              }
              return { ok: false };
            },
          },
        };

        await import(
          new URL(
            `./sidepanel/sidepanel.js?case=${options.caseTag}`,
            import.meta.url
          ).href
        );
        const domReadyCb = domReadyListeners[0];
        assert.ok(domReadyCb);
        const i18nForCase =
          options.notAvailableMessage !== undefined
            ? await import('./i18n.js')
            : null;
        domReadyCb();
        if (i18nForCase) {
          i18nForCase.setUiLocale(null);
        }

        return {
          panelRoot,
          dealRadarSlot,
          merchantSlot,
          pinnedSlot,
          savedPinnedSnapshots,
        };
      };

      // 2a. refreshPinnedAlertsLivePrices: native AbortSignal.timeout(8_000) aborts stalled chunk
      //     while surviving chunk still persists updated live price.
      {
        const requestedTimeouts: number[] = [];
        const origTimeout = AbortSignal.timeout.bind(AbortSignal);
        Object.defineProperty(AbortSignal, 'timeout', {
          configurable: true,
          writable: true,
          value: (ms: number) => {
            requestedTimeouts.push(ms);
            return origTimeout(30);
          },
        });
        const keepAlive = prevSetTimeout(() => {}, 5_000);
        try {
          const stalledChunk1 = createStalledStreamResponse(200);
          const watchlistSignals: Array<AbortSignal | undefined> = [];
          let watchlistCall = 0;

          const { savedPinnedSnapshots } = await mountSidepanelCase({
            caseTag: '5066_sp_native_timeout',
            pinnedCount: 21,
            fetchImpl: async (url, init) => {
              const parsed = new URL(url);
              if (parsed.pathname === '/api/v1/rate/watchlist') {
                watchlistCall += 1;
                watchlistSignals.push(init?.signal ?? undefined);
                if (watchlistCall === 1) {
                  return stalledChunk1.response;
                }
                return new Response(
                  JSON.stringify({
                    ok: true,
                    items: {
                      'pinned-item-21': {
                        current_min_price: 23_900_000,
                        best_offer: { price: 23_900_000, currency: 'VND' },
                      },
                    },
                  }),
                  {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                  }
                );
              }
              return new Response(JSON.stringify({ ok: true, data: [] }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            },
          });

          await new Promise((r) => prevSetTimeout(r, 120));

          assert.equal(watchlistCall, 2);
          assert.ok(watchlistSignals[0] instanceof AbortSignal);
          assert.ok(watchlistSignals[1] instanceof AbortSignal);
          assert.notEqual(watchlistSignals[0], watchlistSignals[1]);
          assert.ok(
            requestedTimeouts.filter((ms) => ms === 8_000).length >= 2,
            'refreshPinnedAlertsLivePrices must request 8_000ms via createBoundedTimeoutSignal'
          );
          assert.equal(stalledChunk1.stats.readerCancelCalls, 1);
          assert.equal(stalledChunk1.stats.releaseLockCalls, 1);
          assert.ok(savedPinnedSnapshots.length >= 1);
          const latest = savedPinnedSnapshots[savedPinnedSnapshots.length - 1]!;
          const item21 = latest.find((a) => a.slug === 'pinned-item-21');
          assert.ok(item21);
          assert.equal(item21.currentPriceVnd, 23_900_000);
        } finally {
          prevClearTimeout(keepAlive);
          restoreTimersAndAbortGlobals();
        }
      }

      // 2a-bis. refreshPinnedAlertsLivePrices: fallback AbortController + setTimeout clears
      //         every 8s chunk timer in finally when AbortSignal.timeout is absent.
      {
        Object.defineProperty(AbortSignal, 'timeout', {
          configurable: true,
          writable: true,
          value: undefined,
        });
        const scheduled8s: number[] = [];
        let cleared8s = 0;
        const active8s = new Set<ReturnType<typeof setTimeout>>();
        g.setTimeout = ((
          cb: (...args: unknown[]) => void,
          ms?: number,
          ...args: unknown[]
        ) => {
          if (ms === 8_000) {
            scheduled8s.push(ms);
            const id = prevSetTimeout(cb, 25, ...args);
            active8s.add(id);
            return id;
          }
          return prevSetTimeout(cb, ms, ...args);
        }) as typeof setTimeout;
        g.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
          if (id !== undefined && active8s.has(id)) {
            active8s.delete(id);
            cleared8s += 1;
          }
          return prevClearTimeout(id);
        }) as typeof clearTimeout;

        try {
          const stalledChunk1 = createStalledStreamResponse(200);
          let watchlistCall = 0;

          const { savedPinnedSnapshots } = await mountSidepanelCase({
            caseTag: '5066_sp_fallback_timer',
            pinnedCount: 21,
            fetchImpl: async (url) => {
              const parsed = new URL(url);
              if (parsed.pathname === '/api/v1/rate/watchlist') {
                watchlistCall += 1;
                if (watchlistCall === 1) {
                  return stalledChunk1.response;
                }
                return new Response(
                  JSON.stringify({
                    ok: true,
                    items: {
                      'pinned-item-21': {
                        current_min_price: 23_100_000,
                        best_offer: { price: 23_100_000, currency: 'VND' },
                      },
                    },
                  }),
                  {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                  }
                );
              }
              return new Response(JSON.stringify({ ok: true, data: [] }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            },
          });

          await new Promise((r) => prevSetTimeout(r, 120));

          assert.equal(watchlistCall, 2);
          assert.ok(scheduled8s.length >= 2);
          assert.equal(cleared8s, scheduled8s.length);
          assert.equal(active8s.size, 0);
          assert.equal(stalledChunk1.stats.readerCancelCalls, 1);
          assert.equal(stalledChunk1.stats.releaseLockCalls, 1);
          assert.ok(savedPinnedSnapshots.length >= 1);
          const latest = savedPinnedSnapshots[savedPinnedSnapshots.length - 1]!;
          const item21 = latest.find((a) => a.slug === 'pinned-item-21');
          assert.ok(item21);
          assert.equal(item21.currentPriceVnd, 23_100_000);
        } finally {
          restoreTimersAndAbortGlobals();
        }
      }

      // 2b. refreshPinnedAlertsLivePrices: when AbortSignal.timeout AND AbortController both throw
      //     or return invalid signals, it never emits unhandled rejections, resolves cleanly,
      //     updates surviving chunks, and still enforces response byte caps.
      for (const mode of ['both-throw', 'both-invalid'] as const) {
        if (mode === 'both-throw') {
          Object.defineProperty(AbortSignal, 'timeout', {
            configurable: true,
            writable: true,
            value: () => {
              throw new TypeError('AbortSignal.timeout threw');
            },
          });
          g.AbortController = function BrokenAbortController() {
            throw new TypeError('AbortController threw');
          };
        } else {
          Object.defineProperty(AbortSignal, 'timeout', {
            configurable: true,
            writable: true,
            value: () => ({ invalid: true }),
          });
          g.AbortController = function InvalidAbortController() {
            return { signal: { invalid: true }, abort: null };
          };
        }

        try {
          const watchlistSignals: Array<AbortSignal | undefined> = [];
          let oversizedWatchlistCancels = 0;
          let chunkIdx = 0;

          const { savedPinnedSnapshots } = await mountSidepanelCase({
            caseTag: `5066_sp_${mode}`,
            pinnedCount: 21,
            fetchImpl: async (url, init) => {
              const parsed = new URL(url);
              if (parsed.pathname === '/api/v1/rate/watchlist') {
                chunkIdx += 1;
                watchlistSignals.push(init?.signal ?? undefined);
                if (chunkIdx === 1) {
                  // Oversized response (> 512 KiB) must be cancelled even when signal is undefined
                  return {
                    ok: true,
                    status: 200,
                    headers: {
                      get: (h: string) =>
                        h.toLowerCase() === 'content-length' ? '1048576' : null,
                    },
                    body: {
                      cancel: () => {
                        oversizedWatchlistCancels += 1;
                      },
                    },
                  } as unknown as Response;
                }
                return new Response(
                  JSON.stringify({
                    ok: true,
                    items: {
                      'pinned-item-21': {
                        current_min_price: 22_500_000,
                        best_offer: { price: 22_500_000, currency: 'VND' },
                      },
                    },
                  }),
                  {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                  }
                );
              }
              return new Response(JSON.stringify({ ok: true, data: [] }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              });
            },
          });

          await new Promise((r) => prevSetTimeout(r, 80));

          assert.equal(chunkIdx, 2);
          assert.deepEqual(
            watchlistSignals,
            [undefined, undefined],
            `${mode}: must not forward invalid signals to watchlist fetch`
          );
          assert.equal(
            oversizedWatchlistCancels,
            1,
            `${mode}: oversized watchlist response must still cancel cleanly`
          );
          assert.ok(savedPinnedSnapshots.length >= 1);
          const latest = savedPinnedSnapshots[savedPinnedSnapshots.length - 1]!;
          const item21 = latest.find((a) => a.slug === 'pinned-item-21');
          assert.ok(item21);
          assert.equal(item21.currentPriceVnd, 22_500_000);
        } finally {
          restoreTimersAndAbortGlobals();
        }
      }

      // 2c. refreshPinnedAlertsLivePrices: throwing res.ok getter releases body and isolates chunk
      {
        let poisonedWatchlistCancels = 0;
        let chunkIdx = 0;

        const { savedPinnedSnapshots } = await mountSidepanelCase({
          caseTag: '5066_sp_throwing_ok',
          pinnedCount: 21,
          fetchImpl: async (url) => {
            const parsed = new URL(url);
            if (parsed.pathname === '/api/v1/rate/watchlist') {
              chunkIdx += 1;
              if (chunkIdx === 1) {
                return {
                  get ok(): boolean {
                    throw new Error('poisoned watchlist res.ok');
                  },
                  status: 200,
                  headers: { get: () => null },
                  body: {
                    cancel: () => {
                      poisonedWatchlistCancels += 1;
                    },
                  },
                } as unknown as Response;
              }
              return new Response(
                JSON.stringify({
                  ok: true,
                  items: {
                    'pinned-item-21': {
                      current_min_price: 21_900_000,
                      best_offer: { price: 21_900_000, currency: 'VND' },
                    },
                  },
                }),
                {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                }
              );
            }
            return new Response(JSON.stringify({ ok: true, data: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
        });

        await new Promise((r) => prevSetTimeout(r, 80));

        assert.equal(chunkIdx, 2);
        assert.equal(poisonedWatchlistCancels, 1);
        assert.ok(savedPinnedSnapshots.length >= 1);
        const latest = savedPinnedSnapshots[savedPinnedSnapshots.length - 1]!;
        const item21 = latest.find((a) => a.slug === 'pinned-item-21');
        assert.ok(item21);
        assert.equal(item21.currentPriceVnd, 21_900_000);
      }

      // 2d. sidepanel.ts escapes formatted trap price HTML (and summary/history prices) via escapeHtml(...)
      {
        const xssPayload = '<img src=x onerror=alert(1)>';
        const { dealRadarSlot, panelRoot } = await mountSidepanelCase({
          caseTag: '5066_sp_escape_trap_price',
          pinnedCount: 0,
          notAvailableMessage: xssPayload,
          lookupResponse: {
            ok: true,
            settings: {
              apiBaseUrl: 'https://rate.vn',
              crowdContributeOptIn: false,
              checkoutGuardEnabled: true,
            },
            signal: {
              platform: 'shopee',
              canonicalUrl: 'https://shopee.vn/test-i.1.2',
              externalItemId: '2',
              externalShopId: '1',
              title: 'Test Phone',
              selectedVariant: null,
              price: null,
              originalPrice: null,
              ratingStar: null,
              ratingCount: null,
            },
            data: {
              matched: true,
              categorySlug: 'smartphones',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'test-phone',
                name: 'Test Phone',
              },
              priceAssessment: {
                verdict: 'fair_price',
                observedPrice: null,
                marketMedianPrice: null,
              },
              priceHistory: {
                lowestEverPrice: null,
                highestEverPrice: null,
                points: [],
              },
              allOffers: [],
              topCheaperOffers: [],
            },
          },
          fetchImpl: async (url) => {
            const parsed = new URL(url);
            if (parsed.pathname === '/api/v1/rate/deals') {
              return new Response(
                JSON.stringify({
                  ok: true,
                  data: {
                    genuineDeals: [],
                    priceSpreadLeaders: [],
                    fakeSaleTraps: [
                      {
                        productName: 'Trap Phone',
                        platform: 'shopee',
                        fakeMarkupPct: 35,
                        priceOriginal: 30_000_000,
                        priceCurrent: null,
                        currency: 'VND',
                      },
                    ],
                  },
                }),
                {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                }
              );
            }
            return new Response(JSON.stringify({ ok: true, data: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
        });

        await new Promise((r) => prevSetTimeout(r, 80));

        assert.ok(
          dealRadarSlot.innerHTML.includes(
            '&lt;img src=x onerror=alert(1)&gt;'
          ),
          'fakeSaleTraps formatted price must be HTML-escaped via escapeHtml'
        );
        assert.equal(
          dealRadarSlot.innerHTML.includes(xssPayload),
          false,
          'fakeSaleTraps must never inject raw unescaped HTML from formatPrice'
        );
        assert.ok(
          panelRoot.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'),
          'summary/history formatted prices must be HTML-escaped via escapeHtml'
        );
        assert.equal(
          panelRoot.innerHTML.includes(xssPayload),
          false,
          'panelRoot must never inject raw unescaped HTML from formatPrice'
        );
      }
    }

    // -------------------------------------------------------------------------
    // PART 3: Static source guards across service-worker.ts and sidepanel.ts
    // -------------------------------------------------------------------------
    {
      const swSrc = fs.readFileSync(
        path.resolve(__dirname, 'background/service-worker.ts'),
        'utf8'
      );
      const spSrc = fs.readFileSync(
        path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
        'utf8'
      );

      assert.ok(
        swSrc.includes("from '../bounded-json.js'") &&
          swSrc.includes('createBoundedTimeoutSignal'),
        'service-worker.ts must import createBoundedTimeoutSignal from ../bounded-json.js'
      );
      assert.equal(
        /\bcreateRequestTimeoutSignal\b/.test(swSrc),
        false,
        'service-worker.ts must remove duplicated createRequestTimeoutSignal'
      );
      assert.equal(
        /\bnew\s+AbortController\b/.test(swSrc),
        false,
        'service-worker.ts must not instantiate AbortController directly'
      );
      assert.equal(
        /\bAbortSignal\.timeout\s*\(/.test(swSrc),
        false,
        'service-worker.ts must not call AbortSignal.timeout directly'
      );
      assert.equal(
        /\b(?:setTimeout|clearTimeout)\s*\(/.test(swSrc),
        false,
        'service-worker.ts must not manage raw timeout timers directly'
      );
      assert.equal(
        [...swSrc.matchAll(/\bcreateBoundedTimeoutSignal\s*\(/g)].length,
        3,
        'service-worker.ts must use createBoundedTimeoutSignal in requestLookup, bait report, and social link handlers'
      );

      assert.equal(
        /\bnew\s+AbortController\b/.test(spSrc),
        false,
        'sidepanel.ts must not instantiate AbortController directly'
      );
      assert.equal(
        /\bAbortSignal\.timeout\s*\(/.test(spSrc),
        false,
        'sidepanel.ts must not call AbortSignal.timeout directly'
      );
      assert.equal(
        /\b(?:setTimeout|clearTimeout)\s*\(/.test(spSrc),
        false,
        'sidepanel.ts must not manage raw timeout timers directly'
      );
      assert.equal(
        [...spSrc.matchAll(/\bcreateBoundedTimeoutSignal\s*\(/g)].length,
        3,
        'sidepanel.ts must use createBoundedTimeoutSignal in deals, merchants, and watchlist refresh'
      );
      assert.equal(
        /\$\{\s*formatPrice\s*\(/.test(spSrc),
        false,
        'sidepanel.ts must escape every formatPrice HTML template interpolation via escapeHtml'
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
    restoreTimersAndAbortGlobals();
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
  runExtensionSubmitTimeoutWave125Tests()
    .then(() => {
      process.stdout.write(
        'All extension-submit-timeout-wave125 tests passed.\n'
      );
    })
    .catch((err) => {
      process.stderr.write(
        `extension-submit-timeout-wave125.test.ts failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      );
      process.exit(1);
    });
}
