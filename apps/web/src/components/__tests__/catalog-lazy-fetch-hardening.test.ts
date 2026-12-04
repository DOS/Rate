import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const componentsDir = path.resolve(testDir, '..');

const leaderboardPath = path.join(
  componentsDir,
  'leaderboard/LeaderboardExplorer.tsx'
);
const lazySizePanelPath = path.join(
  componentsDir,
  'product/item/ItemLazySizePanel.tsx'
);
const dealRadarPath = path.join(componentsDir, 'radar/use-deal-radar.ts');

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

function extractFetchCalls(source: string): string[] {
  const calls: string[] = [];
  const marker = 'fetch(';
  let index = source.indexOf(marker);
  while (index !== -1) {
    let depth = 0;
    let end = index + marker.length - 1;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    let escaped = false;
    for (let i = index + marker.length - 1; i < source.length; i++) {
      const ch = source[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (!inDouble && !inTemplate && ch === "'") {
        inSingle = !inSingle;
        continue;
      }
      if (!inSingle && !inTemplate && ch === '"') {
        inDouble = !inDouble;
        continue;
      }
      if (!inSingle && !inDouble && ch === '`') {
        inTemplate = !inTemplate;
        continue;
      }
      if (inSingle || inDouble || inTemplate) continue;
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    calls.push(source.slice(index, end));
    index = source.indexOf(marker, end);
  }
  return calls;
}

describe('catalog lazy fetch source guards', () => {
  test('every fetch() in the 3 catalog lazy-fetch modules passes redirect: error', () => {
    for (const filePath of [
      leaderboardPath,
      lazySizePanelPath,
      dealRadarPath,
    ]) {
      const source = fs.readFileSync(filePath, 'utf8');
      const calls = extractFetchCalls(source);
      assert.equal(
        calls.length,
        1,
        `${path.basename(filePath)} expected 1 fetch() call, found ${calls.length}`
      );
      for (const call of calls) {
        assert.match(
          call,
          /redirect:\s*'error'/,
          `${path.basename(filePath)} fetch() must pass redirect: 'error'`
        );
      }
    }
  });

  test('LeaderboardExplorer tracks controllersRef, keys by locale:cat, cancels non-OK bodies, and ignores aborts', () => {
    const source = fs.readFileSync(leaderboardPath, 'utf8');
    assert.match(source, /controllersRef\s*=\s*useRef\(/);
    assert.match(source, /`\$\{locale\}:\$\{cat\}`/);
    assert.match(source, /signal:\s*controller\.signal/);
    assert.match(source, /abortCategoryControllers\(/);
    assert.match(
      source,
      /res\.body\?\.cancel\?\.\(\)\?\.catch\?\.\(\(\) => \{\}\)/
    );
    assert.match(source, /controller\.signal\.aborted/);
    assert.match(source, /isAbortError\(/);
  });

  test('ItemLazySizePanel cancels non-OK bodies and does not abort shared inFlight on unmount', () => {
    const source = fs.readFileSync(lazySizePanelPath, 'utf8');
    assert.match(
      source,
      /res\.body\?\.cancel\?\.\(\)\?\.catch\?\.\(\(\) => \{\}\)/
    );
    assert.doesNotMatch(
      source,
      /AbortController/,
      'ItemLazySizePanel must not abort shared inFlight promises on single-panel unmount'
    );
    assert.match(
      source,
      /let live = true;[\s\S]*return \(\) => \{\s*live = false;\s*\};/,
      'useSizePanel cleanup must only flip local live flag'
    );
  });

  test('use-deal-radar cancels non-OK bodies before returning null', () => {
    const source = fs.readFileSync(dealRadarPath, 'utf8');
    assert.match(
      source,
      /res\.body\?\.cancel\?\.\(\)\?\.catch\?\.\(\(\) => \{\}\)/
    );
  });
});

describe('catalog lazy fetch runtime behavior', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('LeaderboardExplorer aborts in-flight fetch on unmount without setting error', async () => {
    stubCssExtension();
    const { startLeaderboardCategoryFetch, abortCategoryControllers } =
      await import('../leaderboard/LeaderboardExplorer');

    const controllers = new Map<string, AbortController>();
    const inFlight = new Set<string>();
    const events: string[] = [];
    let mounted = true;
    let capturedInit: RequestInit | undefined;

    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      capturedInit = init;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }) as typeof fetch;

    const promise = startLeaderboardCategoryFetch(
      'earbuds',
      'vi',
      controllers,
      inFlight,
      {
        isMounted: () => mounted,
        isLocaleCurrent: (l) => l === 'vi',
        onLoading: (cat) => events.push(`loading:${cat}`),
        onLoaded: (cat) => events.push(`loaded:${cat}`),
        onClearLoading: (cat) => events.push(`clear:${cat}`),
        onError: (cat) => events.push(`error:${cat}`),
      }
    );

    assert.equal(capturedInit?.redirect, 'error');
    assert.ok(capturedInit?.signal instanceof AbortSignal);
    assert.equal(inFlight.has('vi:earbuds'), true);
    assert.equal(controllers.has('vi:earbuds'), true);

    mounted = false;
    abortCategoryControllers(controllers, inFlight);
    await promise;

    assert.equal(capturedInit?.signal?.aborted, true);
    assert.equal(inFlight.size, 0);
    assert.equal(controllers.size, 0);
    assert.deepEqual(events, ['loading:earbuds']);
  });

  test('LeaderboardExplorer aborts on locale change and prevents stale-locale writes', async () => {
    stubCssExtension();
    const { startLeaderboardCategoryFetch, abortCategoryControllers } =
      await import('../leaderboard/LeaderboardExplorer');

    const controllers = new Map<string, AbortController>();
    const inFlight = new Set<string>();
    const events: string[] = [];
    let currentLocale = 'vi';
    let bodyCancelled = false;
    let resolveStaleFetch!: (res: Response) => void;

    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      if (
        currentLocale === 'vi' &&
        events.filter((e) => e.startsWith('fetch:')).length === 0
      ) {
        events.push('fetch:vi');
        return new Promise((resolve) => {
          resolveStaleFetch = resolve;
          // Simulate fetch having already resolved right as locale switched
          // (or before abort listener rejects).
          void init;
        });
      }
      events.push(`fetch:${currentLocale}`);
      return Promise.resolve({
        ok: true,
        json: async () => ({ rows: [], filteredReviewCounts: { p1: 3 } }),
      } as unknown as Response);
    }) as typeof fetch;

    const stalePromise = startLeaderboardCategoryFetch(
      'earbuds',
      'vi',
      controllers,
      inFlight,
      {
        isMounted: () => true,
        isLocaleCurrent: (l) => l === currentLocale,
        onLoading: (cat) => events.push(`loading:vi:${cat}`),
        onLoaded: (cat) => events.push(`loaded:vi:${cat}`),
        onClearLoading: (cat) => events.push(`clear:vi:${cat}`),
        onError: (cat) => events.push(`error:vi:${cat}`),
      }
    );

    // Locale changes from vi to en before stale response settles.
    currentLocale = 'en';
    abortCategoryControllers(controllers, inFlight);

    const freshPromise = startLeaderboardCategoryFetch(
      'earbuds',
      'en',
      controllers,
      inFlight,
      {
        isMounted: () => true,
        isLocaleCurrent: (l) => l === currentLocale,
        onLoading: (cat) => events.push(`loading:en:${cat}`),
        onLoaded: (cat) => events.push(`loaded:en:${cat}`),
        onClearLoading: (cat) => events.push(`clear:en:${cat}`),
        onError: (cat) => events.push(`error:en:${cat}`),
      }
    );

    resolveStaleFetch({
      ok: true,
      body: {
        cancel: () => {
          bodyCancelled = true;
          return Promise.resolve();
        },
      },
      json: async () => {
        throw new Error('stale response json() must not be read');
      },
    } as unknown as Response);

    await Promise.all([stalePromise, freshPromise]);

    assert.equal(bodyCancelled, true);
    assert.ok(!events.includes('loaded:vi:earbuds'));
    assert.ok(!events.includes('error:vi:earbuds'));
    assert.ok(events.includes('loaded:en:earbuds'));
    assert.equal(controllers.size, 0);
    assert.equal(inFlight.size, 0);
  });

  test('LeaderboardExplorer cancels unread res.body on non-OK response and sets error', async () => {
    stubCssExtension();
    const { startLeaderboardCategoryFetch } =
      await import('../leaderboard/LeaderboardExplorer');

    const controllers = new Map<string, AbortController>();
    const inFlight = new Set<string>();
    const events: string[] = [];
    let cancelled = false;

    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 503,
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
      }) as unknown as Response) as typeof fetch;

    await startLeaderboardCategoryFetch(
      'earbuds',
      'vi',
      controllers,
      inFlight,
      {
        isMounted: () => true,
        isLocaleCurrent: () => true,
        onLoading: (cat) => events.push(`loading:${cat}`),
        onLoaded: (cat) => events.push(`loaded:${cat}`),
        onClearLoading: (cat) => events.push(`clear:${cat}`),
        onError: (cat) => events.push(`error:${cat}`),
      }
    );

    assert.equal(cancelled, true);
    assert.deepEqual(events, ['loading:earbuds', 'error:earbuds']);
    assert.equal(controllers.size, 0);
    assert.equal(inFlight.size, 0);
  });

  test('LeaderboardExplorer ignores AbortError even without signal.aborted and clears loading', async () => {
    stubCssExtension();
    const { startLeaderboardCategoryFetch } =
      await import('../leaderboard/LeaderboardExplorer');

    const controllers = new Map<string, AbortController>();
    const inFlight = new Set<string>();
    const events: string[] = [];

    globalThis.fetch = (async () => {
      const err = new Error('Aborted downstream');
      err.name = 'AbortError';
      throw err;
    }) as typeof fetch;

    await startLeaderboardCategoryFetch(
      'laptops',
      'vi',
      controllers,
      inFlight,
      {
        isMounted: () => true,
        isLocaleCurrent: () => true,
        onLoading: (cat) => events.push(`loading:${cat}`),
        onLoaded: (cat) => events.push(`loaded:${cat}`),
        onClearLoading: (cat) => events.push(`clear:${cat}`),
        onError: (cat) => events.push(`error:${cat}`),
      }
    );

    assert.deepEqual(events, ['loading:laptops', 'clear:laptops']);
    assert.ok(!events.includes('error:laptops'));
    assert.equal(controllers.size, 0);
    assert.equal(inFlight.size, 0);
  });

  test('ItemLazySizePanel shares one in-flight promise across 3 siblings and cancels non-OK body', async () => {
    stubCssExtension();
    const { loadSize } = await import('../product/item/ItemLazySizePanel');

    let fetchCount = 0;
    let firstInit: RequestInit | undefined;
    let cancelCount = 0;

    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      fetchCount++;
      firstInit = init;
      return Promise.resolve({
        ok: false,
        status: 502,
        body: {
          cancel: () => {
            cancelCount++;
            return Promise.resolve();
          },
        },
      } as unknown as Response);
    }) as typeof fetch;

    // Simulate 3 sibling panels (strip, history, offers) mounting together.
    const p1 = loadSize('iphone-16-256gb', 'vi');
    const p2 = loadSize('iphone-16-256gb', 'vi');
    const p3 = loadSize('iphone-16-256gb', 'vi');

    assert.equal(p1, p2);
    assert.equal(p2, p3);
    assert.equal(fetchCount, 1);
    assert.equal(firstInit?.redirect, 'error');
    assert.equal(firstInit?.signal, undefined);

    await assert.rejects(p1, (err) => err === 502);
    await assert.rejects(p2, (err) => err === 502);
    await assert.rejects(p3, (err) => err === 502);
    assert.equal(cancelCount, 1);

    // Retry after failure settles: issues a fresh fetch and resolves for all 3 siblings.
    const expectedData = {
      product: {
        id: 'id-1',
        slug: 'iphone-16-256gb',
        name: 'iPhone 16 256GB',
        brand: 'Apple',
        model_key: 'apple:iphone-16:256gb',
        image: null,
      },
      stats: { minPrice: 20_000_000, maxPrice: 22_000_000, sellerCount: 3 },
      offers: [],
      priceHistory: {
        currentMinPrice: 20_000_000,
        lowestEverPrice: null,
        byOffer: {},
      },
      radarSignal: null,
    };

    globalThis.fetch = (async (
      _url: string | URL | Request,
      init?: RequestInit
    ) => {
      fetchCount++;
      firstInit = init;
      return {
        ok: true,
        json: async () => ({ ok: true, data: expectedData }),
      } as unknown as Response;
    }) as typeof fetch;

    const r1 = loadSize('iphone-16-256gb', 'vi');
    const r2 = loadSize('iphone-16-256gb', 'vi');
    const r3 = loadSize('iphone-16-256gb', 'vi');
    assert.equal(r1, r2);
    assert.equal(r2, r3);
    assert.equal(fetchCount, 2);
    assert.equal(firstInit?.redirect, 'error');

    const [d1, d2, d3] = await Promise.all([r1, r2, r3]);
    assert.deepEqual(d1, expectedData);
    assert.deepEqual(d2, expectedData);
    assert.deepEqual(d3, expectedData);
  });

  test('fetchDealRadar passes redirect: error, cancels unread body on non-OK, and retries cleanly', async () => {
    const { fetchDealRadar } = await import('../radar/use-deal-radar');

    let fetchCount = 0;
    let lastInit: RequestInit | undefined;
    let bodyCancelled = false;

    globalThis.fetch = (async (
      _url: string | URL | Request,
      init?: RequestInit
    ) => {
      fetchCount++;
      lastInit = init;
      return {
        ok: false,
        status: 500,
        body: {
          cancel: () => {
            bodyCancelled = true;
            return Promise.resolve();
          },
        },
      } as unknown as Response;
    }) as typeof fetch;

    const first = await fetchDealRadar();
    assert.equal(first, null);
    assert.equal(fetchCount, 1);
    assert.equal(lastInit?.redirect, 'error');
    assert.equal(bodyCancelled, true);

    const payload = {
      generatedAt: '2026-12-04T00:00:00.000Z',
      genuineDeals: [],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    };
    globalThis.fetch = (async (
      _url: string | URL | Request,
      init?: RequestInit
    ) => {
      fetchCount++;
      lastInit = init;
      return {
        ok: true,
        json: async () => ({ data: payload }),
      } as unknown as Response;
    }) as typeof fetch;

    const second = await fetchDealRadar();
    assert.equal(fetchCount, 2);
    assert.equal(lastInit?.redirect, 'error');
    assert.deepEqual(second, payload);
  });
});
