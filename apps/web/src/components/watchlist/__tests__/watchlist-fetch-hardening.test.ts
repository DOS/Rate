import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cancelUnreadResponseBody,
  isAbortError,
  startSizePickerLoad,
  startWatchlistLiveDealsRefresh,
  type LiveWatchlistDeal,
} from '../WatchlistWorkspace';
import type { WatchlistSizeChoice } from '../../../lib/watchlist-sizes';

const testDir = dirname(fileURLToPath(import.meta.url));
const workspaceFilePath = join(testDir, '..', 'WatchlistWorkspace.tsx');
const workspaceSource = readFileSync(workspaceFilePath, 'utf8');

function skipQuoted(src: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return src.length;
}

function collectFetchCallArgs(src: string): string[] {
  const calls: string[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuoted(src, i, ch);
      continue;
    }
    if (
      src.startsWith('fetch(', i) &&
      (i === 0 || !/[A-Za-z0-9_$.]/.test(src[i - 1] ?? ''))
    ) {
      const openIdx = i + 'fetch'.length;
      let depth = 0;
      let j = openIdx;
      while (j < src.length) {
        const c = src[j];
        if (c === '/' && src[j + 1] === '/') {
          const nl = src.indexOf('\n', j + 2);
          j = nl === -1 ? src.length : nl + 1;
          continue;
        }
        if (c === '/' && src[j + 1] === '*') {
          const end = src.indexOf('*/', j + 2);
          j = end === -1 ? src.length : end + 2;
          continue;
        }
        if (c === "'" || c === '"' || c === '`') {
          j = skipQuoted(src, j, c);
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') {
          depth -= 1;
          if (depth === 0) {
            calls.push(src.slice(openIdx + 1, j));
            i = j + 1;
            break;
          }
        }
        j += 1;
      }
      if (depth !== 0) break;
      continue;
    }
    i += 1;
  }
  return calls;
}

async function runTests() {
  // 1. Source guard: every fetch(...) call in WatchlistWorkspace.tsx passes redirect: 'error'.
  const fetchCalls = collectFetchCallArgs(workspaceSource);
  assert.equal(
    fetchCalls.length,
    7,
    `Expected 7 fetch() calls in WatchlistWorkspace.tsx, found ${fetchCalls.length}`
  );
  for (const argsText of fetchCalls) {
    assert.match(
      argsText,
      /\bredirect\s*:\s*['"]error['"]/,
      `fetch() call must specify redirect: 'error': fetch(${argsText})`
    );
  }

  // Verify unmount cleanup for sizePickerAbortRef and preserved 422 handling.
  assert.match(
    workspaceSource,
    /sizePickerAbortRef\s*=\s*useRef<AbortController \| null>\(null\)/
  );
  assert.match(
    workspaceSource,
    /sizePickerAbortRef\.current\?\.abort\(\);\s*sizePickerAbortRef\.current\s*=\s*null;/
  );
  assert.match(
    workspaceSource,
    /const status = readSafeWatchlistStatus\(res\);\s*if \(status === 422\)\s*\{[\s\S]*?readWatchlistJsonRecord\(\s*res,\s*timeoutGuard\.signal,\s*MAX_WATCHLIST_POST_RESPONSE_BYTES\s*\)[\s\S]*?\}\s*else\s*\{\s*cancelUnreadResponseBody\(res\);\s*\}/
  );

  // 2. cancelUnreadResponseBody handles streams, rejections, sync throws, and missing bodies.
  let cancelledCount = 0;
  cancelUnreadResponseBody({
    body: {
      cancel: () => {
        cancelledCount += 1;
        return Promise.resolve();
      },
    },
  });
  assert.equal(cancelledCount, 1);

  cancelUnreadResponseBody({
    body: {
      cancel: () => Promise.reject(new Error('stream already closed')),
    },
  });

  cancelUnreadResponseBody({
    body: {
      cancel: () => {
        throw new Error('sync cancel error');
      },
    },
  });

  cancelUnreadResponseBody(null);
  cancelUnreadResponseBody(undefined);
  cancelUnreadResponseBody({ body: null });

  // 3. isAbortError recognizes AbortError instances and plain error-like objects.
  assert.equal(
    isAbortError(new DOMException('The operation was aborted.', 'AbortError')),
    true
  );
  const namedError = new Error('aborted');
  namedError.name = 'AbortError';
  assert.equal(isAbortError(namedError), true);
  assert.equal(isAbortError({ name: 'AbortError' }), true);
  assert.equal(isAbortError(new Error('network failure')), false);
  assert.equal(isAbortError(null), false);
  assert.equal(isAbortError('AbortError'), false);

  const origFetch = globalThis.fetch;
  try {
    // 4. startWatchlistLiveDealsRefresh: happy path + redirect: 'error' + signal.
    const seenRefreshCalls: Array<{ url: string; init?: RequestInit }> = [];
    const deliveredDeals: Array<Record<string, LiveWatchlistDeal>> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      seenRefreshCalls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          ok: true,
          items: {
            'iphone-16': {
              slug: 'iphone-16',
              current_min_price: 20_000_000,
              current_max_price: 21_000_000,
              merchant_count: 3,
              platform_count: 2,
              offer_platforms: ['shopee'],
              best_offer: null,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const cleanupOk = startWatchlistLiveDealsRefresh({
      slugs: 'iphone-16',
      locale: 'vi',
      onDeals: (deals) => {
        deliveredDeals.push(deals);
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(seenRefreshCalls.length, 1);
    assert.equal(seenRefreshCalls[0]?.init?.redirect, 'error');
    assert.ok(seenRefreshCalls[0]?.init?.signal instanceof AbortSignal);
    assert.equal(
      deliveredDeals[0]?.['iphone-16']?.current_min_price,
      20_000_000
    );
    cleanupOk();

    // 5. startWatchlistLiveDealsRefresh: cancels unread stream on !res.ok without reading .json().
    let nonOkCancelCalls = 0;
    let nonOkJsonCalls = 0;
    let nonOkDealsUpdated = false;
    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 503,
        body: {
          cancel: () => {
            nonOkCancelCalls += 1;
            return Promise.resolve();
          },
        },
        json: async () => {
          nonOkJsonCalls += 1;
          return { ok: false };
        },
      }) as unknown as Response) as typeof fetch;

    startWatchlistLiveDealsRefresh({
      slugs: 'iphone-16',
      locale: 'vi',
      onDeals: () => {
        nonOkDealsUpdated = true;
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(nonOkCancelCalls, 1);
    assert.equal(nonOkJsonCalls, 0);
    assert.equal(nonOkDealsUpdated, false);

    // 6. startWatchlistLiveDealsRefresh: cleanup aborts signal, ignores AbortError,
    // and ignores late responses while cancelling their unread stream.
    let refreshSignal: AbortSignal | null | undefined;
    let resolveLateRefresh!: (res: Response) => void;
    let lateRefreshCancelled = 0;
    let lateDealsDelivered = false;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      refreshSignal = init?.signal;
      return new Promise<Response>((resolve) => {
        resolveLateRefresh = resolve;
      });
    }) as typeof fetch;

    const abortRefresh = startWatchlistLiveDealsRefresh({
      slugs: 'iphone-16',
      locale: 'vi',
      onDeals: () => {
        lateDealsDelivered = true;
      },
    });
    assert.equal(refreshSignal?.aborted, false);
    abortRefresh();
    assert.equal(refreshSignal?.aborted, true);

    resolveLateRefresh({
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          lateRefreshCancelled += 1;
          return Promise.resolve();
        },
      },
      json: async () => ({
        ok: true,
        items: {
          'iphone-16': {
            slug: 'iphone-16',
            current_min_price: 1,
            current_max_price: 1,
            merchant_count: 1,
            platform_count: 1,
            offer_platforms: [],
            best_offer: null,
          },
        },
      }),
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(lateRefreshCancelled, 1);
    assert.equal(lateDealsDelivered, false);

    // Also verify AbortError rejection is ignored cleanly.
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      })) as typeof fetch;

    const abortOnReject = startWatchlistLiveDealsRefresh({
      slugs: 'iphone-16',
      locale: 'en',
      onDeals: () => {
        lateDealsDelivered = true;
      },
    });
    abortOnReject();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(lateDealsDelivered, false);

    // 7. startSizePickerLoad: race safety when opening item A then item B rapidly.
    const abortRef: { current: AbortController | null } = { current: null };
    const signals = new Map<string, AbortSignal | null | undefined>();
    let resolveItemA!: (res: Response) => void;
    let resolveItemB!: (res: Response) => void;
    let itemACancelledBody = 0;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      assert.equal(init?.redirect, 'error');
      if (url.includes('item-a')) {
        signals.set('item-a', init?.signal);
        return new Promise<Response>((resolve) => {
          resolveItemA = resolve;
        });
      }
      signals.set('item-b', init?.signal);
      return new Promise<Response>((resolve) => {
        resolveItemB = resolve;
      });
    }) as typeof fetch;

    const loadedChoices: Array<{
      slug: string;
      choices: WatchlistSizeChoice[];
    }> = [];
    const failedSlugs: string[] = [];

    const promiseA = startSizePickerLoad({
      slug: 'item-a',
      locale: 'vi',
      abortRef,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: (choices) => loadedChoices.push({ slug: 'item-a', choices }),
      onFail: () => failedSlugs.push('item-a'),
    });

    assert.equal(signals.get('item-a')?.aborted, false);

    const promiseB = startSizePickerLoad({
      slug: 'item-b',
      locale: 'vi',
      abortRef,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: (choices) => loadedChoices.push({ slug: 'item-b', choices }),
      onFail: () => failedSlugs.push('item-b'),
    });

    // Item A must be aborted immediately when item B is opened.
    assert.equal(signals.get('item-a')?.aborted, true);
    assert.equal(signals.get('item-b')?.aborted, false);

    // Item B resolves first with valid variants.
    resolveItemB(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            variants: [
              {
                slug: 'item-b-256gb',
                name: 'Item B 256GB',
                variant_key: '256gb',
                storage_gb: 256,
                min_price: 15_000_000,
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    await promiseB;

    // Even if item A later resolves with valid data (or error), it must be ignored
    // and its unread body stream cancelled without clobbering item B or calling fail().
    resolveItemA({
      ok: true,
      status: 200,
      body: {
        cancel: () => {
          itemACancelledBody += 1;
          return Promise.resolve();
        },
      },
      json: async () => ({
        ok: true,
        data: {
          variants: [
            {
              slug: 'item-a-128gb',
              name: 'Item A 128GB',
              variant_key: '128gb',
              storage_gb: 128,
              min_price: 10_000_000,
            },
          ],
        },
      }),
    } as unknown as Response);
    await promiseA;

    assert.equal(itemACancelledBody, 1);
    assert.equal(failedSlugs.length, 0);
    assert.equal(loadedChoices.length, 1);
    assert.equal(loadedChoices[0]?.slug, 'item-b');
    assert.equal(loadedChoices[0]?.choices[0]?.slug, 'item-b-256gb');
    assert.equal(abortRef.current, null);

    // 8. startSizePickerLoad: AbortError on superseded request does not call onFail.
    let rejectSuperseded!: (err: unknown) => void;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('item-c')) {
        return new Promise<Response>((_resolve, reject) => {
          rejectSuperseded = reject;
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              variants: [
                {
                  slug: 'item-d-512gb',
                  name: 'Item D 512GB',
                  variant_key: '512gb',
                  storage_gb: 512,
                  min_price: 25_000_000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    }) as typeof fetch;

    const promiseC = startSizePickerLoad({
      slug: 'item-c',
      locale: 'vi',
      abortRef,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: (choices) => loadedChoices.push({ slug: 'item-c', choices }),
      onFail: () => failedSlugs.push('item-c'),
    });
    const promiseD = startSizePickerLoad({
      slug: 'item-d',
      locale: 'vi',
      abortRef,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: (choices) => loadedChoices.push({ slug: 'item-d', choices }),
      onFail: () => failedSlugs.push('item-d'),
    });
    void rejectSuperseded;
    await Promise.all([promiseC, promiseD]);
    assert.equal(failedSlugs.length, 0);
    assert.equal(loadedChoices[loadedChoices.length - 1]?.slug, 'item-d');

    // 9. startSizePickerLoad: !res.ok cancels unread stream and calls onFail once.
    let sizePicker404Cancelled = 0;
    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 404,
        body: {
          cancel: () => {
            sizePicker404Cancelled += 1;
            return Promise.resolve();
          },
        },
        json: async () => {
          throw new Error('json should not be read on !res.ok');
        },
      }) as unknown as Response) as typeof fetch;

    await startSizePickerLoad({
      slug: 'missing-item',
      locale: 'vi',
      abortRef,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: () => {
        throw new Error('onChoices should not run on 404');
      },
      onFail: () => failedSlugs.push('missing-item'),
    });
    assert.equal(sizePicker404Cancelled, 1);
    assert.deepEqual(failedSlugs, ['missing-item']);

    // 10. startSizePickerLoad: unmount abort ignores late rejection / resolution.
    const unmountAbortRef: { current: AbortController | null } = {
      current: null,
    };
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      })) as typeof fetch;

    const promiseUnmount = startSizePickerLoad({
      slug: 'unmount-item',
      locale: 'vi',
      abortRef: unmountAbortRef,
      formatStorage: (gb) => `${gb}GB`,
      onChoices: () => {
        throw new Error('onChoices should not run after unmount');
      },
      onFail: () => failedSlugs.push('unmount-item'),
    });
    unmountAbortRef.current?.abort();
    unmountAbortRef.current = null;
    await promiseUnmount;
    assert.deepEqual(failedSlugs, ['missing-item']);
  } finally {
    globalThis.fetch = origFetch;
  }

  console.warn('All watchlist fetch hardening tests passed');
}

void runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
