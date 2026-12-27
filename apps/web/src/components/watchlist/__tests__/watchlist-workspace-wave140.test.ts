import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';
import {
  isWatchlistJsonContentType,
  isWatchlistNoContentStatus,
  parseWatchlistCloudSyncResponse,
  readWatchlistJsonRecord,
  resolveWatchlistUnsubscribeResponseStatus,
  runWatchlistChooseSizeCloudSync,
  runWatchlistCloudAlertsSync,
  runWatchlistTargetUpdateCloudSync,
  runWatchlistUnsubscribeSubmit,
  startSizePickerLoad,
  startWatchlistLiveDealsRefresh,
  type LiveWatchlistDeal,
  type WatchlistCloudSyncStatus,
  type WatchlistFetchResponseLike,
  type WatchlistUnsubscribeBannerState,
} from '../WatchlistWorkspace';
import type { WatchlistItem } from '../watchlist-store';
import type { WatchlistSizeChoice } from '../../../lib/watchlist-sizes';

const testDir = dirname(fileURLToPath(import.meta.url));
const workspaceFilePath = join(testDir, '..', 'WatchlistWorkspace.tsx');
const workspaceSource = readFileSync(workspaceFilePath, 'utf8');
const testSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');

const ORIG_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = ORIG_FETCH;
});

function makeMockResponse(options: {
  ok?: boolean;
  status?: number;
  contentType?: string | null;
  omitHeaders?: boolean;
  throwingHeaders?: boolean;
  jsonValue?: unknown;
  jsonReject?: unknown;
  jsonSyncThrow?: unknown;
  jsonDeferred?: Promise<unknown>;
}) {
  const status = options.status ?? 200;
  const ok = options.ok ?? (status >= 200 && status < 300);
  let cancelCalls = 0;
  let jsonCalls = 0;

  let headers: WatchlistFetchResponseLike['headers'];
  if (options.throwingHeaders) {
    headers = {
      get: () => {
        throw new Error('headers read failure');
      },
    };
  } else if (options.omitHeaders) {
    headers = undefined;
  } else {
    const h = new Headers();
    if (options.contentType !== null) {
      h.set('content-type', options.contentType ?? 'application/json');
    }
    headers = h;
  }

  const response: WatchlistFetchResponseLike = {
    ok,
    status,
    headers,
    body: {
      cancel: () => {
        cancelCalls += 1;
        return Promise.resolve();
      },
    },
    json: () => {
      jsonCalls += 1;
      if (options.jsonSyncThrow !== undefined) {
        throw options.jsonSyncThrow;
      }
      if (options.jsonReject !== undefined) {
        return Promise.reject(options.jsonReject);
      }
      if (options.jsonDeferred) {
        return options.jsonDeferred;
      }
      return Promise.resolve(options.jsonValue);
    },
  };

  return {
    response: response as unknown as Response,
    get cancelCalls() {
      return cancelCalls;
    },
    get jsonCalls() {
      return jsonCalls;
    },
  };
}

function makeWatchlistItem(slug = 'iphone-16-256gb'): WatchlistItem {
  return {
    slug,
    name: 'iPhone 16 256GB',
    brand: 'Apple',
    categoryPath: '/smartphones',
    currency: 'VND',
    thumbnail: '/images/iphone.png',
    priceWhenAdded: 22_000_000,
    targetPrice: 20_000_000,
    addedAt: '2026-01-01T00:00:00.000Z',
  };
}

const SYNC_MESSAGES = {
  sizeRequiredTitle: 'Choose a size',
  cloudLoginRequired: 'Sign in required',
  cloudSavedAll: (saved: number) => `Saved ${saved}`,
  cloudSavedPartial: (saved: number, total: number, errorSuffix: string) =>
    `Saved ${saved}/${total}${errorSuffix}`,
  cloudSaveError: 'Cloud sync error',
} as const;

describe('WatchlistWorkspace Wave 140 response envelope & status helpers', () => {
  it('identifies 204 and 205 no-content statuses accurately', () => {
    assert.equal(isWatchlistNoContentStatus(204), true);
    assert.equal(isWatchlistNoContentStatus(205), true);
    for (const s of [
      200,
      201,
      202,
      304,
      400,
      401,
      422,
      503,
      NaN,
      null,
      '204',
    ]) {
      assert.equal(isWatchlistNoContentStatus(s), false);
    }
  });

  it('validates JSON Content-Type strictly and fails closed on missing or malformed headers', () => {
    for (const validCt of [
      'application/json',
      'application/json; charset=utf-8',
      'APPLICATION/JSON;charset=UTF-8',
      'application/problem+json',
      'application/vnd.api+json; charset=utf-8',
    ]) {
      assert.equal(
        isWatchlistJsonContentType({
          headers: new Headers({ 'content-type': validCt }),
        }),
        true,
        `Expected valid JSON content-type: ${validCt}`
      );
    }

    for (const invalidCt of [
      '',
      'text/html',
      'text/html; charset=utf-8',
      'text/plain',
      'text/json',
      'application/octet-stream',
      'application/json, text/html',
      'application/json\r\nX-Injected: 1',
      `application/json; p=${'a'.repeat(600)}`,
    ]) {
      assert.equal(
        isWatchlistJsonContentType({
          headers: { get: () => invalidCt },
        }),
        false,
        `Expected non-JSON/malformed content-type to fail: ${invalidCt}`
      );
    }

    assert.equal(isWatchlistJsonContentType(null), false);
    assert.equal(isWatchlistJsonContentType({}), false);
    assert.equal(
      isWatchlistJsonContentType({ headers: { get: () => null } }),
      false
    );
    assert.equal(
      isWatchlistJsonContentType({
        headers: {
          get: () => {
            throw new Error('boom');
          },
        },
      }),
      false
    );
    assert.equal(
      isWatchlistJsonContentType({
        headers: { get: () => 'application/json; x=\uD800' },
      }),
      false
    );
  });

  it('readWatchlistJsonRecord rejects 204/205, non-JSON, parse throws, non-plain envelopes, and aborts', async () => {
    // 204 and 205 cancel unread body without calling .json()
    for (const status of [204, 205] as const) {
      const mock = makeMockResponse({
        status,
        ok: true,
        contentType: 'application/json',
        jsonValue: { ok: true },
      });
      const parsed = await readWatchlistJsonRecord(mock.response);
      assert.equal(parsed, null);
      assert.equal(mock.cancelCalls, 1);
      assert.equal(mock.jsonCalls, 0);
    }

    // Non-JSON content-type cancels unread body without calling .json()
    const htmlMock = makeMockResponse({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      jsonValue: { ok: true },
    });
    assert.equal(await readWatchlistJsonRecord(htmlMock.response), null);
    assert.equal(htmlMock.cancelCalls, 1);
    assert.equal(htmlMock.jsonCalls, 0);

    // Missing headers cancels unread body without calling .json()
    const noHeadersMock = makeMockResponse({
      status: 200,
      omitHeaders: true,
      jsonValue: { ok: true },
    });
    assert.equal(await readWatchlistJsonRecord(noHeadersMock.response), null);
    assert.equal(noHeadersMock.cancelCalls, 1);
    assert.equal(noHeadersMock.jsonCalls, 0);

    // Async JSON parse rejection cancels unread body
    const rejectMock = makeMockResponse({
      status: 200,
      jsonReject: new SyntaxError('Unexpected token <'),
    });
    assert.equal(await readWatchlistJsonRecord(rejectMock.response), null);
    assert.equal(rejectMock.cancelCalls, 1);
    assert.equal(rejectMock.jsonCalls, 1);

    // Sync JSON parse throw cancels unread body
    const syncThrowMock = makeMockResponse({
      status: 200,
      jsonSyncThrow: new Error('sync json failure'),
    });
    assert.equal(await readWatchlistJsonRecord(syncThrowMock.response), null);
    assert.equal(syncThrowMock.cancelCalls, 1);
    assert.equal(syncThrowMock.jsonCalls, 1);

    // Non-plain JSON values return null
    const protoObj = Object.create({ ok: true });
    for (const bad of [null, [], 'ok', 123, true, protoObj]) {
      const badMock = makeMockResponse({ status: 200, jsonValue: bad });
      assert.equal(await readWatchlistJsonRecord(badMock.response), null);
    }

    // Abort during hanging res.json() cancels unread body and resolves null
    let resolveJson!: (v: unknown) => void;
    const hangingMock = makeMockResponse({
      status: 200,
      jsonDeferred: new Promise((resolve) => {
        resolveJson = resolve;
      }),
    });
    const controller = new AbortController();
    const readPromise = readWatchlistJsonRecord(
      hangingMock.response,
      controller.signal
    );
    controller.abort();
    const abortedResult = await readPromise;
    assert.equal(abortedResult, null);
    assert.equal(hangingMock.cancelCalls, 1);
    resolveJson({ ok: true });

    // Valid plain record passes
    const validMock = makeMockResponse({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      jsonValue: { ok: true, value: 42 },
    });
    assert.deepEqual(await readWatchlistJsonRecord(validMock.response), {
      ok: true,
      value: 42,
    });
    assert.equal(validMock.cancelCalls, 0);
  });

  it('resolveWatchlistUnsubscribeResponseStatus rejects 204/205 and non-plain envelopes', () => {
    assert.equal(
      resolveWatchlistUnsubscribeResponseStatus(204, {
        ok: true,
        unsubscribed: true,
      }),
      'error'
    );
    assert.equal(
      resolveWatchlistUnsubscribeResponseStatus(205, {
        ok: true,
        unsubscribed: true,
      }),
      'error'
    );
    assert.equal(
      resolveWatchlistUnsubscribeResponseStatus(204, {
        code: 'UNSUBSCRIBE_BACKEND_UNCONFIGURED',
      }),
      'error'
    );
    assert.equal(
      resolveWatchlistUnsubscribeResponseStatus(
        200,
        Object.create({ ok: true, unsubscribed: true })
      ),
      'error'
    );
    assert.equal(resolveWatchlistUnsubscribeResponseStatus(200, []), 'error');
    assert.equal(resolveWatchlistUnsubscribeResponseStatus(200, null), 'error');
    assert.equal(
      resolveWatchlistUnsubscribeResponseStatus(Number.NaN, {
        ok: true,
        unsubscribed: true,
      }),
      'error'
    );
    assert.equal(
      resolveWatchlistUnsubscribeResponseStatus(200, {
        ok: true,
        unsubscribed: true,
      }),
      'confirmed'
    );
    assert.equal(
      resolveWatchlistUnsubscribeResponseStatus(503, null),
      'unconfigured'
    );
    assert.equal(
      resolveWatchlistUnsubscribeResponseStatus(400, null),
      'invalid'
    );
  });
});

describe('WatchlistWorkspace Wave 140 GET refresh & size picker envelope guards', () => {
  it('startWatchlistLiveDealsRefresh rejects 204/205, non-JSON, parse errors, and non-plain items', async () => {
    const scenarios = [
      makeMockResponse({
        status: 204,
        ok: true,
        jsonValue: { ok: true, items: { a: {} } },
      }),
      makeMockResponse({
        status: 205,
        ok: true,
        jsonValue: { ok: true, items: { a: {} } },
      }),
      makeMockResponse({
        status: 200,
        contentType: 'text/html',
        jsonValue: { ok: true, items: { a: {} } },
      }),
      makeMockResponse({
        status: 200,
        omitHeaders: true,
        jsonValue: { ok: true, items: { a: {} } },
      }),
      makeMockResponse({
        status: 200,
        jsonReject: new SyntaxError('bad json'),
      }),
      makeMockResponse({
        status: 200,
        jsonValue: [],
      }),
      makeMockResponse({
        status: 200,
        jsonValue: { ok: true, items: [] },
      }),
      makeMockResponse({
        status: 200,
        jsonValue: { ok: true, items: Object.create({ a: {} }) },
      }),
    ];

    const delivered: Array<Record<string, LiveWatchlistDeal>> = [];
    for (let i = 0; i < scenarios.length; i += 1) {
      const mock = scenarios[i]!;
      globalThis.fetch = (async () => mock.response) as typeof fetch;
      const cleanup = startWatchlistLiveDealsRefresh({
        slugs: 'iphone-16',
        locale: 'vi',
        onDeals: (deals) => delivered.push(deals),
      });
      await new Promise((r) => setTimeout(r, 10));
      cleanup();
      if (i <= 4) {
        assert.equal(
          mock.cancelCalls,
          1,
          `Scenario ${i} must cancel unread body`
        );
      }
      if (i <= 3) {
        assert.equal(mock.jsonCalls, 0, `Scenario ${i} must not read .json()`);
      }
    }
    assert.equal(delivered.length, 0);
  });

  it('startSizePickerLoad fails closed and cancels unread body on 204/205, non-JSON, parse throw, and non-plain envelopes', async () => {
    const abortRef: { current: AbortController | null } = { current: null };
    const scenarios = [
      makeMockResponse({ status: 204, ok: true }),
      makeMockResponse({ status: 205, ok: true }),
      makeMockResponse({ status: 200, contentType: 'text/plain' }),
      makeMockResponse({
        status: 200,
        jsonReject: new SyntaxError('invalid json'),
      }),
      makeMockResponse({ status: 200, jsonValue: [] }),
      makeMockResponse({
        status: 200,
        jsonValue: { ok: true, data: [] },
      }),
    ];

    const choicesDelivered: WatchlistSizeChoice[][] = [];
    let failCount = 0;

    for (let i = 0; i < scenarios.length; i += 1) {
      const mock = scenarios[i]!;
      globalThis.fetch = (async () => mock.response) as typeof fetch;
      await startSizePickerLoad({
        slug: `item-${i}`,
        locale: 'vi',
        abortRef,
        formatStorage: (gb) => `${gb}GB`,
        onChoices: (choices) => choicesDelivered.push(choices),
        onFail: () => {
          failCount += 1;
        },
      });
      if (i <= 3) {
        assert.equal(
          mock.cancelCalls,
          1,
          `Size picker scenario ${i} must cancel unread body`
        );
      }
      if (i <= 2) {
        assert.equal(
          mock.jsonCalls,
          0,
          `Size picker scenario ${i} must not read .json()`
        );
      }
    }

    assert.equal(choicesDelivered.length, 0);
    assert.equal(failCount, scenarios.length);
    assert.equal(abortRef.current, null);
  });
});

describe('WatchlistWorkspace Wave 140 unsubscribe submit locks, envelopes & unmount', () => {
  it('serializes concurrent double-submits via submittingRef and clears lock in finally', async () => {
    const submittingRef = { current: false };
    const isMountedRef = { current: true };
    const banners: WatchlistUnsubscribeBannerState[] = [];
    let clearedCount = 0;
    let fetchCount = 0;
    let resolveFetch!: (res: Response) => void;
    let seenInit: RequestInit | undefined;

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCount += 1;
      seenInit = init;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;

    const banner: WatchlistUnsubscribeBannerState = {
      token: 'v1.payload.sig',
      status: 'ready',
    };

    const p1 = runWatchlistUnsubscribeSubmit({
      banner,
      submittingRef,
      isMountedRef,
      setBanner: (next) => banners.push(next),
      clearQueryParam: () => {
        clearedCount += 1;
      },
    });
    // Synchronous ref lock must already be held before React re-renders.
    assert.equal(submittingRef.current, true);

    const p2 = runWatchlistUnsubscribeSubmit({
      banner,
      submittingRef,
      isMountedRef,
      setBanner: (next) => banners.push(next),
      clearQueryParam: () => {
        clearedCount += 1;
      },
    });
    await p2;
    assert.equal(fetchCount, 1);
    assert.equal(seenInit?.redirect, 'error');
    assert.ok(seenInit?.signal instanceof AbortSignal);
    assert.equal(seenInit?.signal.aborted, false);

    resolveFetch(
      makeMockResponse({
        status: 200,
        jsonValue: { ok: true, unsubscribed: true },
      }).response
    );
    await p1;

    assert.equal(submittingRef.current, false);
    assert.equal(clearedCount, 1);
    assert.deepEqual(
      banners.map((b) => b.status),
      ['submitting', 'confirmed']
    );

    // After settling, a subsequent error retry is allowed and clears lock on rejection.
    globalThis.fetch = (async () => {
      fetchCount += 1;
      throw new Error('network down');
    }) as typeof fetch;

    await runWatchlistUnsubscribeSubmit({
      banner: { token: 'v1.payload.sig', status: 'error' },
      submittingRef,
      isMountedRef,
      setBanner: (next) => banners.push(next),
      clearQueryParam: () => {
        clearedCount += 1;
      },
    });
    assert.equal(fetchCount, 2);
    assert.equal(submittingRef.current, false);
    assert.equal(banners[banners.length - 1]?.status, 'error');
  });

  it('rejects 204/205, non-JSON, parse throws, and non-plain unsubscribe responses while cancelling unread bodies', async () => {
    const cases = [
      makeMockResponse({
        status: 204,
        ok: true,
        jsonValue: { ok: true, unsubscribed: true },
      }),
      makeMockResponse({
        status: 205,
        ok: true,
        jsonValue: { ok: true, unsubscribed: true },
      }),
      makeMockResponse({
        status: 200,
        contentType: 'text/html',
        jsonValue: { ok: true, unsubscribed: true },
      }),
      makeMockResponse({
        status: 200,
        jsonReject: new SyntaxError('invalid json'),
      }),
      makeMockResponse({
        status: 200,
        jsonValue: ['ok'],
      }),
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const mock = cases[i]!;
      const submittingRef = { current: false };
      const isMountedRef = { current: true };
      const banners: WatchlistUnsubscribeBannerState[] = [];
      let cleared = 0;

      globalThis.fetch = (async () => mock.response) as typeof fetch;
      await runWatchlistUnsubscribeSubmit({
        banner: { token: 'v1.payload.sig', status: 'ready' },
        submittingRef,
        isMountedRef,
        setBanner: (next) => banners.push(next),
        clearQueryParam: () => {
          cleared += 1;
        },
      });

      assert.equal(submittingRef.current, false);
      assert.equal(cleared, 0);
      assert.equal(
        banners[banners.length - 1]?.status,
        'error',
        `Unsubscribe case ${i} must resolve to error`
      );
      if (i <= 3) {
        assert.equal(
          mock.cancelCalls,
          1,
          `Unsubscribe case ${i} must cancel unread body`
        );
      }
      if (i <= 2) {
        assert.equal(
          mock.jsonCalls,
          0,
          `Unsubscribe case ${i} must not invoke .json()`
        );
      }
    }
  });

  it('does not abort dispatched unsubscribe POST on unmount and suppresses post-unmount state updates', async () => {
    const submittingRef = { current: false };
    const isMountedRef = { current: true };
    const banners: WatchlistUnsubscribeBannerState[] = [];
    let cleared = 0;
    let resolveFetch!: (res: Response) => void;
    let seenSignal: AbortSignal | null | undefined;

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;

    const submitPromise = runWatchlistUnsubscribeSubmit({
      banner: { token: 'v1.payload.sig', status: 'ready' },
      submittingRef,
      isMountedRef,
      setBanner: (next) => banners.push(next),
      clearQueryParam: () => {
        cleared += 1;
      },
    });

    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(seenSignal.aborted, false);
    assert.equal(banners.length, 1);
    assert.equal(banners[0]?.status, 'submitting');

    // Simulate component unmount while POST is in flight.
    isMountedRef.current = false;
    assert.equal(seenSignal.aborted, false);

    resolveFetch(
      makeMockResponse({
        status: 200,
        jsonValue: { ok: true, unsubscribed: true },
      }).response
    );
    await submitPromise;

    assert.equal(submittingRef.current, false);
    assert.equal(cleared, 0);
    assert.equal(banners.length, 1);

    // Pre-dispatch bailout when already unmounted.
    let extraFetchCalls = 0;
    globalThis.fetch = (async () => {
      extraFetchCalls += 1;
      return makeMockResponse({ status: 200, jsonValue: { ok: true } })
        .response;
    }) as typeof fetch;
    await runWatchlistUnsubscribeSubmit({
      banner: { token: 'v1.payload.sig', status: 'ready' },
      submittingRef,
      isMountedRef,
      setBanner: (next) => banners.push(next),
      clearQueryParam: () => {
        cleared += 1;
      },
    });
    assert.equal(extraFetchCalls, 0);
    assert.equal(banners.length, 1);
  });
});

describe('WatchlistWorkspace Wave 140 cloud sync locks, envelopes & unmount', () => {
  it('parseWatchlistCloudSyncResponse rejects 204/205, non-JSON, parse throws, non-plain envelopes, and cancels 401 unread bodies', async () => {
    const unauthMock = makeMockResponse({
      status: 401,
      ok: false,
      jsonValue: { ok: false },
    });
    const unauthResult = await parseWatchlistCloudSyncResponse(
      'iphone-16',
      unauthMock.response,
      SYNC_MESSAGES.sizeRequiredTitle
    );
    assert.equal(unauthResult.unauthorized, true);
    assert.equal(unauthResult.saved, false);
    assert.equal(unauthMock.cancelCalls, 1);
    assert.equal(unauthMock.jsonCalls, 0);

    for (const status of [204, 205] as const) {
      const noContentMock = makeMockResponse({
        status,
        ok: true,
        jsonValue: { ok: true, persistedInCloud: true },
      });
      const result = await parseWatchlistCloudSyncResponse(
        'iphone-16',
        noContentMock.response,
        SYNC_MESSAGES.sizeRequiredTitle
      );
      assert.equal(result.saved, false);
      assert.equal(noContentMock.cancelCalls, 1);
      assert.equal(noContentMock.jsonCalls, 0);
    }

    const htmlMock = makeMockResponse({
      status: 200,
      contentType: 'text/html',
      jsonValue: { ok: true, persistedInCloud: true },
    });
    const htmlResult = await parseWatchlistCloudSyncResponse(
      'iphone-16',
      htmlMock.response,
      SYNC_MESSAGES.sizeRequiredTitle
    );
    assert.equal(htmlResult.saved, false);
    assert.equal(htmlMock.cancelCalls, 1);
    assert.equal(htmlMock.jsonCalls, 0);

    const badJsonMock = makeMockResponse({
      status: 200,
      jsonReject: new SyntaxError('truncated'),
    });
    const badJsonResult = await parseWatchlistCloudSyncResponse(
      'iphone-16',
      badJsonMock.response,
      SYNC_MESSAGES.sizeRequiredTitle
    );
    assert.equal(badJsonResult.saved, false);
    assert.equal(badJsonMock.cancelCalls, 1);

    const protoMock = makeMockResponse({
      status: 200,
      jsonValue: Object.create({ ok: true, persistedInCloud: true }),
    });
    const protoResult = await parseWatchlistCloudSyncResponse(
      'iphone-16',
      protoMock.response,
      SYNC_MESSAGES.sizeRequiredTitle
    );
    assert.equal(protoResult.saved, false);

    const sizeReqMock = makeMockResponse({
      status: 422,
      ok: false,
      jsonValue: { ok: false, code: 'SIZE_REQUIRED' },
    });
    const sizeReqResult = await parseWatchlistCloudSyncResponse(
      'iphone-16',
      sizeReqMock.response,
      SYNC_MESSAGES.sizeRequiredTitle
    );
    assert.equal(sizeReqResult.sizeRequired, true);
    assert.equal(sizeReqResult.saved, false);
    assert.equal(sizeReqResult.error, SYNC_MESSAGES.sizeRequiredTitle);

    const okMock = makeMockResponse({
      status: 200,
      jsonValue: { ok: true, persistedInCloud: true },
    });
    const okResult = await parseWatchlistCloudSyncResponse(
      'iphone-16',
      okMock.response,
      SYNC_MESSAGES.sizeRequiredTitle
    );
    assert.equal(okResult.saved, true);
    assert.equal(okResult.unauthorized, false);
    assert.equal(okResult.error, null);
  });

  it('serializes double-submits via syncingRef across pre-dispatch prep and fetch, always clearing in finally', async () => {
    const syncingRef = { current: false };
    const isMountedRef = { current: true };
    const statuses: Array<WatchlistCloudSyncStatus | null> = [];
    const loadingStates: boolean[] = [];
    const openedPickers: string[] = [];
    let headerCalls = 0;
    let fetchCalls = 0;
    let resolveHeaders!: (headers: Record<string, string>) => void;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return makeMockResponse({
        status: 200,
        jsonValue: { ok: true, persistedInCloud: true },
      }).response;
    }) as typeof fetch;

    const item = makeWatchlistItem();
    const productBySlug = new Map<string, MasterProduct>();

    const p1 = runWatchlistCloudAlertsSync({
      items: [item],
      productBySlug,
      locale: 'vi',
      syncingRef,
      isMountedRef,
      getHeaders: () => {
        headerCalls += 1;
        return new Promise<Record<string, string>>((resolve) => {
          resolveHeaders = resolve;
        });
      },
      setCloudSyncStatus: (s) => statuses.push(s),
      setIsSyncingCloud: (v) => loadingStates.push(v),
      openSizePicker: (slug) => openedPickers.push(slug),
      messages: SYNC_MESSAGES,
    });

    assert.equal(syncingRef.current, true);
    assert.deepEqual(loadingStates, [true]);

    // Second click while getHeaders() is still pending must be ignored synchronously.
    const p2 = runWatchlistCloudAlertsSync({
      items: [item],
      productBySlug,
      locale: 'vi',
      syncingRef,
      isMountedRef,
      getHeaders: async () => {
        headerCalls += 1;
        return { 'Content-Type': 'application/json' };
      },
      setCloudSyncStatus: (s) => statuses.push(s),
      setIsSyncingCloud: (v) => loadingStates.push(v),
      openSizePicker: (slug) => openedPickers.push(slug),
      messages: SYNC_MESSAGES,
    });
    await p2;
    assert.equal(headerCalls, 1);

    resolveHeaders({ 'Content-Type': 'application/json' });
    await p1;

    assert.equal(fetchCalls, 1);
    assert.equal(syncingRef.current, false);
    assert.deepEqual(loadingStates, [true, false]);
    assert.equal(statuses[statuses.length - 1]?.ok, true);
    assert.equal(statuses[statuses.length - 1]?.message, 'Saved 1');
    assert.equal(openedPickers.length, 0);

    // Verify lock clears in finally when getHeaders rejects.
    await runWatchlistCloudAlertsSync({
      items: [item],
      productBySlug,
      locale: 'vi',
      syncingRef,
      isMountedRef,
      getHeaders: async () => {
        throw new Error('auth prep failed');
      },
      setCloudSyncStatus: (s) => statuses.push(s),
      setIsSyncingCloud: (v) => loadingStates.push(v),
      openSizePicker: (slug) => openedPickers.push(slug),
      messages: SYNC_MESSAGES,
    });
    assert.equal(syncingRef.current, false);
    assert.equal(statuses[statuses.length - 1]?.message, 'Cloud sync error');
  });

  it('bails out before POST dispatch when unmounted during pre-dispatch header prep', async () => {
    const syncingRef = { current: false };
    const isMountedRef = { current: true };
    const statuses: Array<WatchlistCloudSyncStatus | null> = [];
    const loadingStates: boolean[] = [];
    let fetchCalls = 0;
    let resolveHeaders!: (headers: Record<string, string>) => void;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return makeMockResponse({
        status: 200,
        jsonValue: { ok: true, persistedInCloud: true },
      }).response;
    }) as typeof fetch;

    const p = runWatchlistCloudAlertsSync({
      items: [makeWatchlistItem()],
      productBySlug: new Map(),
      locale: 'vi',
      syncingRef,
      isMountedRef,
      getHeaders: () =>
        new Promise<Record<string, string>>((resolve) => {
          resolveHeaders = resolve;
        }),
      setCloudSyncStatus: (s) => statuses.push(s),
      setIsSyncingCloud: (v) => loadingStates.push(v),
      openSizePicker: () => {
        throw new Error('should not open size picker after unmount');
      },
      messages: SYNC_MESSAGES,
    });

    // Unmount before headers finish preparing.
    isMountedRef.current = false;
    resolveHeaders({ 'Content-Type': 'application/json' });
    await p;

    assert.equal(fetchCalls, 0);
    assert.equal(syncingRef.current, false);
    // Only pre-unmount reset calls (null, true) occurred; no post-unmount updates.
    assert.deepEqual(statuses, [null]);
    assert.deepEqual(loadingStates, [true]);
  });

  it('never aborts already-dispatched cloud sync POSTs on unmount and suppresses post-unmount state updates', async () => {
    const syncingRef = { current: false };
    const isMountedRef = { current: true };
    const statuses: Array<WatchlistCloudSyncStatus | null> = [];
    const loadingStates: boolean[] = [];
    const openedPickers: string[] = [];
    let seenSignal: AbortSignal | null | undefined;
    let resolveFetch!: (res: Response) => void;

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as typeof fetch;

    const p = runWatchlistCloudAlertsSync({
      items: [makeWatchlistItem()],
      productBySlug: new Map(),
      locale: 'vi',
      syncingRef,
      isMountedRef,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
      setCloudSyncStatus: (s) => statuses.push(s),
      setIsSyncingCloud: (v) => loadingStates.push(v),
      openSizePicker: (slug) => openedPickers.push(slug),
      messages: SYNC_MESSAGES,
    });

    await new Promise((r) => setTimeout(r, 0));
    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(seenSignal.aborted, false);

    // Unmount while POST is in flight.
    isMountedRef.current = false;
    assert.equal(seenSignal.aborted, false);
    resolveFetch(
      makeMockResponse({
        status: 422,
        ok: false,
        jsonValue: { ok: false, code: 'SIZE_REQUIRED' },
      }).response
    );
    await p;

    assert.equal(syncingRef.current, false);
    assert.deepEqual(openedPickers, []);
    assert.deepEqual(statuses, [null]);
    assert.deepEqual(loadingStates, [true]);
  });

  it('reports partial status when a cloud sync item returns 204 or non-JSON', async () => {
    const syncingRef = { current: false };
    const isMountedRef = { current: true };
    const statuses: Array<WatchlistCloudSyncStatus | null> = [];
    const mock204 = makeMockResponse({
      status: 204,
      ok: true,
      jsonValue: { ok: true, persistedInCloud: true },
    });

    globalThis.fetch = (async () => mock204.response) as typeof fetch;

    await runWatchlistCloudAlertsSync({
      items: [makeWatchlistItem()],
      productBySlug: new Map(),
      locale: 'vi',
      syncingRef,
      isMountedRef,
      getHeaders: async () => ({ 'Content-Type': 'application/json' }),
      setCloudSyncStatus: (s) => statuses.push(s),
      setIsSyncingCloud: () => {},
      openSizePicker: () => {},
      messages: SYNC_MESSAGES,
    });

    assert.equal(mock204.cancelCalls, 1);
    assert.equal(mock204.jsonCalls, 0);
    assert.equal(statuses[statuses.length - 1]?.ok, false);
    assert.equal(statuses[statuses.length - 1]?.message, 'Saved 0/1');
  });
});

describe('WatchlistWorkspace Wave 140 local-first cloud follow-up POSTs (chooseSize & handleUpdateTarget)', () => {
  it('still dispatches chooseSize cloud POST when unmount occurs during header prep and cancels unread body', async () => {
    let resolveHeaders!: (headers: Record<string, string> | null) => void;
    let fetchCalls = 0;
    let seenInit: RequestInit | undefined;
    const mock204 = makeMockResponse({ status: 204, ok: true });

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls += 1;
      seenInit = init;
      return Promise.resolve(mock204.response);
    }) as typeof fetch;

    const p = runWatchlistChooseSizeCloudSync({
      slug: 'iphone-16-256gb',
      targetPrice: 20_000_000,
      locale: 'vi',
      getHeaders: () =>
        new Promise((resolve) => {
          resolveHeaders = resolve;
        }),
    });

    // Simulate navigation/unmount while headers are still preparing; local change is already saved.
    resolveHeaders({
      'Content-Type': 'application/json',
      Authorization: 'Bearer tok',
    });
    await p;

    assert.equal(fetchCalls, 1);
    assert.equal(seenInit?.redirect, 'error');
    assert.ok(seenInit?.signal instanceof AbortSignal);
    assert.equal(seenInit?.signal.aborted, false);
    assert.equal(mock204.cancelCalls, 1);
    assert.equal(mock204.jsonCalls, 0);
  });

  it('still dispatches handleUpdateTarget cloud POST if unmounted during header prep while suppressing post-unmount 422 size picker UI', async () => {
    const isMountedRef = { current: true };
    const openedPickers: string[] = [];
    let resolveHeaders!: (headers: Record<string, string> | null) => void;
    let fetchCalls = 0;
    let seenInit: RequestInit | undefined;
    const mock422 = makeMockResponse({
      status: 422,
      ok: false,
      jsonValue: { ok: false, code: 'SIZE_REQUIRED' },
    });

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls += 1;
      seenInit = init;
      return Promise.resolve(mock422.response);
    }) as typeof fetch;

    const p = runWatchlistTargetUpdateCloudSync({
      slug: 'iphone-16',
      targetPrice: 19_000_000,
      locale: 'vi',
      isMountedRef,
      getHeaders: () =>
        new Promise((resolve) => {
          resolveHeaders = resolve;
        }),
      openSizePicker: (slug) => openedPickers.push(slug),
    });

    // Unmount while authorizedJsonHeaders() is resolving: POST must still fire, UI must stay quiet.
    isMountedRef.current = false;
    resolveHeaders({
      'Content-Type': 'application/json',
      Authorization: 'Bearer tok',
    });
    await p;

    assert.equal(fetchCalls, 1);
    assert.equal(seenInit?.redirect, 'error');
    assert.ok(seenInit?.signal instanceof AbortSignal);
    assert.equal(seenInit?.signal.aborted, false);
    assert.equal(openedPickers.length, 0);

    // When mounted, valid JSON 422 SIZE_REQUIRED opens size picker, while non-JSON 422 cancels unread body.
    isMountedRef.current = true;
    const nonJson422 = makeMockResponse({
      status: 422,
      ok: false,
      contentType: 'text/html',
      jsonValue: { ok: false, code: 'SIZE_REQUIRED' },
    });
    globalThis.fetch = (async () => nonJson422.response) as typeof fetch;
    await runWatchlistTargetUpdateCloudSync({
      slug: 'iphone-16',
      targetPrice: 19_000_000,
      locale: 'vi',
      isMountedRef,
      getHeaders: async () => ({
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok',
      }),
      openSizePicker: (slug) => openedPickers.push(slug),
    });
    assert.equal(nonJson422.cancelCalls, 1);
    assert.equal(nonJson422.jsonCalls, 0);
    assert.equal(openedPickers.length, 0);

    const validJson422 = makeMockResponse({
      status: 422,
      ok: false,
      jsonValue: { ok: false, code: 'SIZE_REQUIRED' },
    });
    globalThis.fetch = (async () => validJson422.response) as typeof fetch;
    await runWatchlistTargetUpdateCloudSync({
      slug: 'iphone-16',
      targetPrice: 19_000_000,
      locale: 'vi',
      isMountedRef,
      getHeaders: async () => ({
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok',
      }),
      openSizePicker: (slug) => openedPickers.push(slug),
    });
    assert.deepEqual(openedPickers, ['iphone-16']);
  });
});

describe('WatchlistWorkspace Wave 140 source contracts', () => {
  it('wires isMountedRef, unsubSubmittingRef, and syncingCloudRef with zero em/en-dashes', () => {
    assert.equal(/[\u2013\u2014]/.test(workspaceSource), false);
    assert.equal(/[\u2013\u2014]/.test(testSource), false);

    assert.match(
      workspaceSource,
      /const isMountedRef = useRef<boolean>\(true\)/
    );
    assert.match(
      workspaceSource,
      /const unsubSubmittingRef = useRef<boolean>\(false\)/
    );
    assert.match(
      workspaceSource,
      /const syncingCloudRef = useRef<boolean>\(false\)/
    );
    assert.match(
      workspaceSource,
      /isMountedRef\.current = true;[\s\S]*?return \(\) => \{\s*isMountedRef\.current = false;/
    );
    assert.match(
      workspaceSource,
      /const chooseSize = async[\s\S]*?runWatchlistChooseSizeCloudSync\(/
    );
    assert.match(
      workspaceSource,
      /const handleUpdateTarget = async[\s\S]*?runWatchlistTargetUpdateCloudSync\(/
    );
    assert.match(
      workspaceSource,
      /const handleCopyPortfolioMarkdown = async[\s\S]*?await navigator\.clipboard\.writeText\(md\);\s*if \(!isMountedRef\.current\) return;/
    );
  });
});
