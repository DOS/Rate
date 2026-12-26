import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { UrlInspectionResult } from '../../lib/rate-domain';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const componentsDir = path.resolve(testDir, '..');

const deepInspectPath = path.join(
  componentsDir,
  'inspect/DeepInspectWorkspace.tsx'
);
const heroSearchPath = path.join(componentsDir, 'home/HeroSearchInspector.tsx');
const heroInspectPanelPath = path.join(
  componentsDir,
  'home/HeroInspectPanel.tsx'
);
const quarantineFormPath = path.join(
  componentsDir,
  'contact/CommunityQuarantineSubmitForm.tsx'
);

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

describe('inspect/hero/quarantine fetch source guards', () => {
  test('every fetch() in all target components passes redirect: error and signal', () => {
    const expectedCounts: Array<[string, number]> = [
      [deepInspectPath, 1],
      [heroSearchPath, 1],
      [heroInspectPanelPath, 1],
      [quarantineFormPath, 1],
    ];

    for (const [filePath, expectedCount] of expectedCounts) {
      const source = fs.readFileSync(filePath, 'utf8');
      const calls = extractFetchCalls(source);
      assert.equal(
        calls.length,
        expectedCount,
        `${path.basename(filePath)} expected ${expectedCount} fetch() call(s), found ${calls.length}`
      );
      for (const call of calls) {
        assert.match(
          call,
          /redirect:\s*'error'/,
          `${path.basename(filePath)} fetch() must pass redirect: 'error'`
        );
        assert.match(
          call,
          /signal:\s*controller\.signal/,
          `${path.basename(filePath)} fetch() must pass signal: controller.signal`
        );
      }
    }
  });

  test('DeepInspectWorkspace tracks inspectAbortRef, aborts on unmount, cancels unread bodies, and guards loading', () => {
    const source = fs.readFileSync(deepInspectPath, 'utf8');
    assert.match(source, /inspectAbortRef\s*=\s*useRef</);
    assert.match(source, /inspectAbortRef\.current\?\.abort\(\)/);
    assert.match(source, /inspectAbortRef\.current\s*===\s*controller/);
    assert.match(source, /cancelUnreadResponseBody\(res\)/);
    assert.match(source, /isInspectAbortError\(/);
  });

  test('HeroSearchInspector and HeroInspectPanel cancel unread resp.body on non-OK and aborted paths and abort lookup on unmount', () => {
    const searchSource = fs.readFileSync(heroSearchPath, 'utf8');
    const inspectSource = fs.readFileSync(heroInspectPanelPath, 'utf8');
    const cancelMatches = `${searchSource}\n${inspectSource}`.match(
      /cancelUnreadResponseBody\(resp\)/g
    );
    assert.ok(
      cancelMatches && cancelMatches.length >= 4,
      'HeroSearchInspector + HeroInspectPanel must cancel unread resp.body on aborted and non-OK paths for both fetches'
    );
    assert.match(inspectSource, /lookupAbortRef\s*=\s*useRef</);
    assert.match(inspectSource, /lookupAbortRef\.current\?\.abort\(\)/);
  });

  test('CommunityQuarantineSubmitForm wires unmount-safe AbortController and cancels unread res.body', () => {
    const source = fs.readFileSync(quarantineFormPath, 'utf8');
    assert.match(source, /submitAbortRef\s*=\s*useRef</);
    assert.match(source, /submitAbortRef\.current\?\.abort\(\)/);
    assert.match(source, /cancelUnreadResponseBody\(res\)/);
    assert.match(source, /isSubmitAbortError\(/);
  });
});

describe('DeepInspectWorkspace runtime fetch hardening', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('rapid submit aborts prior request without flashing errNetwork or clearing loading for newer request', async () => {
    stubCssExtension();
    const { startDeepInspectionFetch } =
      await import('../inspect/DeepInspectWorkspace');

    const inspectAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const events: string[] = [];
    let loading = false;
    let currentResult: UrlInspectionResult | null = null;
    let firstInit: RequestInit | undefined;
    let secondInit: RequestInit | undefined;
    let resolveSecondFetch!: (res: Response) => void;

    const resultB = {
      query: 'https://shopee.vn/item-b',
    } as UrlInspectionResult;

    let callIndex = 0;
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      callIndex++;
      if (callIndex === 1) {
        firstInit = init;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted by superseded request');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      secondInit = init;
      return new Promise<Response>((resolve) => {
        resolveSecondFetch = resolve;
      });
    }) as typeof fetch;

    const callbacks = {
      isMounted: () => true,
      onStart: () => {
        loading = true;
        events.push('start');
      },
      onSuccess: (data: UrlInspectionResult) => {
        currentResult = data;
        events.push(`success:${data.query}`);
      },
      onInspectError: () => {
        events.push('inspectError');
      },
      onNetworkError: () => {
        events.push('networkError');
      },
      onClearLoading: () => {
        loading = false;
        events.push('clearLoading');
      },
    };

    const pA = startDeepInspectionFetch(
      'https://shopee.vn/item-a',
      'vi',
      inspectAbortRef,
      callbacks
    );

    assert.equal(loading, true);
    assert.equal(firstInit?.redirect, 'error');
    assert.ok(firstInit?.signal instanceof AbortSignal);
    assert.equal(firstInit?.signal?.aborted, false);

    const pB = startDeepInspectionFetch(
      'https://shopee.vn/item-b',
      'vi',
      inspectAbortRef,
      callbacks
    );

    assert.equal(firstInit?.signal?.aborted, true);
    assert.equal(secondInit?.redirect, 'error');

    // Request A settles first (aborted); loading MUST remain true for Request B.
    await pA;
    assert.equal(loading, true);
    assert.equal(currentResult, null);
    assert.ok(!events.includes('networkError'));
    assert.ok(!events.includes('clearLoading'));

    // Now Request B resolves cleanly.
    resolveSecondFetch({
      ok: true,
      json: async () => ({ ok: true, data: resultB }),
    } as unknown as Response);
    await pB;

    assert.equal(loading, false);
    assert.equal(currentResult, resultB);
    assert.equal(inspectAbortRef.current, null);
    assert.deepEqual(events, [
      'start',
      'start',
      'success:https://shopee.vn/item-b',
      'clearLoading',
    ]);
  });

  test('superseded fetch that already resolved cancels unread res.body and skips json()', async () => {
    stubCssExtension();
    const { startDeepInspectionFetch } =
      await import('../inspect/DeepInspectWorkspace');

    const inspectAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const events: string[] = [];
    let loading = false;
    let bodyACancelled = false;
    let jsonARead = false;
    let resolveFirstFetch!: (res: Response) => void;

    const resultB = { query: 'https://tiki.vn/item-b' } as UrlInspectionResult;

    let callIndex = 0;
    globalThis.fetch = (() => {
      callIndex++;
      if (callIndex === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ ok: true, data: resultB }),
      } as unknown as Response);
    }) as typeof fetch;

    const callbacks = {
      isMounted: () => true,
      onStart: () => {
        loading = true;
        events.push('start');
      },
      onSuccess: (data: UrlInspectionResult) => {
        events.push(`success:${data.query}`);
      },
      onInspectError: () => {
        events.push('inspectError');
      },
      onNetworkError: () => {
        events.push('networkError');
      },
      onClearLoading: () => {
        loading = false;
        events.push('clearLoading');
      },
    };

    const pA = startDeepInspectionFetch(
      'https://tiki.vn/item-a',
      'vi',
      inspectAbortRef,
      callbacks
    );
    const pB = startDeepInspectionFetch(
      'https://tiki.vn/item-b',
      'vi',
      inspectAbortRef,
      callbacks
    );

    // Request A resolves after Request B already took over inspectAbortRef.
    resolveFirstFetch({
      ok: true,
      body: {
        cancel: () => {
          bodyACancelled = true;
          return Promise.resolve();
        },
      },
      json: async () => {
        jsonARead = true;
        return { ok: true, data: { query: 'stale' } };
      },
    } as unknown as Response);

    await Promise.all([pA, pB]);

    assert.equal(bodyACancelled, true);
    assert.equal(jsonARead, false);
    assert.equal(loading, false);
    assert.equal(inspectAbortRef.current, null);
    assert.deepEqual(events, [
      'start',
      'start',
      'success:https://tiki.vn/item-b',
      'clearLoading',
    ]);
  });

  test('non-OK response cancels unread res.body, skips json(), sets inspect error, and clears loading', async () => {
    stubCssExtension();
    const { startDeepInspectionFetch } =
      await import('../inspect/DeepInspectWorkspace');

    const inspectAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const events: string[] = [];
    let bodyCancelled = false;
    let jsonRead = false;

    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 503,
        body: {
          cancel: () => {
            bodyCancelled = true;
            return Promise.resolve();
          },
        },
        json: async () => {
          jsonRead = true;
          return {};
        },
      }) as unknown as Response) as typeof fetch;

    await startDeepInspectionFetch('iphone 16', 'en', inspectAbortRef, {
      isMounted: () => true,
      onStart: () => events.push('start'),
      onSuccess: () => events.push('success'),
      onInspectError: () => events.push('inspectError'),
      onNetworkError: () => events.push('networkError'),
      onClearLoading: () => events.push('clearLoading'),
    });

    assert.equal(bodyCancelled, true);
    assert.equal(jsonRead, false);
    assert.equal(inspectAbortRef.current, null);
    assert.deepEqual(events, ['start', 'inspectError', 'clearLoading']);
  });

  test('unmount abort ignores rejection and never calls error or clearLoading', async () => {
    stubCssExtension();
    const { startDeepInspectionFetch } =
      await import('../inspect/DeepInspectWorkspace');

    const inspectAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const events: string[] = [];
    let mounted = true;

    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Component unmounted');
          err.name = 'AbortError';
          reject(err);
        });
      })) as typeof fetch;

    const pending = startDeepInspectionFetch(
      'macbook air',
      'vi',
      inspectAbortRef,
      {
        isMounted: () => mounted,
        onStart: () => events.push('start'),
        onSuccess: () => events.push('success'),
        onInspectError: () => events.push('inspectError'),
        onNetworkError: () => events.push('networkError'),
        onClearLoading: () => events.push('clearLoading'),
      }
    );

    mounted = false;
    inspectAbortRef.current?.abort();
    inspectAbortRef.current = null;
    await pending;

    assert.deepEqual(events, ['start']);
  });
});

describe('HeroSearchInspector runtime fetch hardening', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('preserves structured json.error on 429 and 400 application/json non-OK responses', async () => {
    stubCssExtension();
    const { startHeroUrlLookupFetch } =
      await import('../home/HeroInspectPanel');

    for (const [status, serverMsg] of [
      [429, 'Too many lookup requests. Please wait 30s.'],
      [400, 'Missing query parameter ?q= or ?url='],
    ] as const) {
      const lookupAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const events: string[] = [];
      let bodyCancelled = false;

      globalThis.fetch = (async () =>
        ({
          ok: false,
          status,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            cancel: () => {
              bodyCancelled = true;
              return Promise.resolve();
            },
          },
          json: async () => ({ ok: false, error: serverMsg }),
        }) as unknown as Response) as typeof fetch;

      await startHeroUrlLookupFetch(
        'https://shopee.vn/item-1',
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

      assert.equal(bodyCancelled, false);
      assert.equal(lookupAbortRef.current, null);
      assert.deepEqual(events, ['start', `error:${serverMsg}`, 'clearLoading']);
    }
  });

  test('cancels unread resp.body on non-JSON non-OK response and uses fallback message', async () => {
    stubCssExtension();
    const { startHeroUrlLookupFetch } =
      await import('../home/HeroInspectPanel');

    const lookupAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const events: string[] = [];
    let bodyCancelled = false;
    let jsonRead = false;

    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 502,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        body: {
          cancel: () => {
            bodyCancelled = true;
            return Promise.resolve();
          },
        },
        json: async () => {
          jsonRead = true;
          return { error: 'should not be read' };
        },
      }) as unknown as Response) as typeof fetch;

    await startHeroUrlLookupFetch(
      'https://shopee.vn/item-2',
      'en',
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

    assert.equal(bodyCancelled, true);
    assert.equal(jsonRead, false);
    assert.equal(lookupAbortRef.current, null);
    assert.deepEqual(events, ['start', 'error:Lookup failed', 'clearLoading']);
  });

  test('superseded or aborted lookup cancels unread resp.body and ignores AbortError without clearing newer loading', async () => {
    stubCssExtension();
    const { startHeroUrlLookupFetch } =
      await import('../home/HeroInspectPanel');

    const lookupAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const events: string[] = [];
    let loading = false;
    let bodyACancelled = false;
    let jsonARead = false;
    let firstInit: RequestInit | undefined;
    let resolveFirstFetch!: (res: Response) => void;
    let resolveSecondFetch!: (res: Response) => void;

    const resultB = { query: 'https://tiki.vn/item-b' } as UrlInspectionResult;

    let callIndex = 0;
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      callIndex++;
      if (callIndex === 1) {
        firstInit = init;
        return new Promise<Response>((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        resolveSecondFetch = resolve;
      });
    }) as typeof fetch;

    const callbacks = {
      isMounted: () => true,
      onStart: () => {
        loading = true;
        events.push('start');
      },
      onSuccess: (data: UrlInspectionResult) => {
        events.push(`success:${data.query}`);
      },
      onError: (msg: string) => {
        events.push(`error:${msg}`);
      },
      onClearLoading: () => {
        loading = false;
        events.push('clearLoading');
      },
      fallbackLookupFailedMessage: 'Lookup failed',
      fallbackConnectionMessage: 'Connection error',
    };

    const pA = startHeroUrlLookupFetch(
      'https://tiki.vn/item-a',
      'vi',
      lookupAbortRef,
      callbacks
    );
    const pB = startHeroUrlLookupFetch(
      'https://tiki.vn/item-b',
      'vi',
      lookupAbortRef,
      callbacks
    );

    assert.equal(firstInit?.redirect, 'error');
    assert.equal(firstInit?.signal?.aborted, true);

    resolveFirstFetch({
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel: () => {
          bodyACancelled = true;
          return Promise.resolve();
        },
      },
      json: async () => {
        jsonARead = true;
        return { ok: true, data: { query: 'stale' } };
      },
    } as unknown as Response);

    await pA;
    assert.equal(bodyACancelled, true);
    assert.equal(jsonARead, false);
    assert.equal(loading, true);

    resolveSecondFetch({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true, data: resultB }),
    } as unknown as Response);

    await pB;
    assert.equal(loading, false);
    assert.equal(lookupAbortRef.current, null);
    assert.deepEqual(events, [
      'start',
      'start',
      'success:https://tiki.vn/item-b',
      'clearLoading',
    ]);
  });

  test('ignores caller-initiated AbortError rejection cleanly without flashing error', async () => {
    stubCssExtension();
    const { startHeroUrlLookupFetch } =
      await import('../home/HeroInspectPanel');

    const lookupAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const events: string[] = [];

    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      })) as typeof fetch;

    const pending = startHeroUrlLookupFetch(
      'https://shopee.vn/item-abort',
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

    lookupAbortRef.current?.abort();
    await pending;

    assert.equal(lookupAbortRef.current, null);
    assert.deepEqual(events, ['start', 'clearLoading']);
  });
});

describe('CommunityQuarantineSubmitForm runtime fetch hardening', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const samplePayload = {
    url: 'https://shopee.vn/product-i.1.2',
    title: 'Sample Product',
    price: 1_990_000,
    userConsentOptIn: true,
  };

  test('cancels unread res.body on non-OK responses and maps 429/400 outcomes', async () => {
    stubCssExtension();
    const { submitCommunityQuarantine } =
      await import('../contact/CommunityQuarantineSubmitForm');

    for (const [status, expectedOutcome] of [
      [429, 'rateLimited'],
      [400, 'invalidInput'],
      [500, 'failed'],
    ] as const) {
      const submitAbortRef: { current: AbortController | null } = {
        current: null,
      };
      const results: unknown[] = [];
      let cleared = 0;
      let bodyCancelled = false;
      let jsonRead = false;
      let capturedInit: RequestInit | undefined;

      globalThis.fetch = ((
        _url: string | URL | Request,
        init?: RequestInit
      ) => {
        capturedInit = init;
        return Promise.resolve({
          ok: false,
          status,
          body: {
            cancel: () => {
              bodyCancelled = true;
              return Promise.resolve();
            },
          },
          json: async () => {
            jsonRead = true;
            return {};
          },
        } as unknown as Response);
      }) as typeof fetch;

      await submitCommunityQuarantine(samplePayload, submitAbortRef, {
        isMounted: () => true,
        onResult: (r) => results.push(r),
        onClearSubmitting: () => {
          cleared++;
        },
      });

      assert.equal(capturedInit?.redirect, 'error');
      assert.ok(capturedInit?.signal instanceof AbortSignal);
      assert.equal(bodyCancelled, true);
      assert.equal(jsonRead, false);
      assert.equal(submitAbortRef.current, null);
      assert.equal(cleared, 1);
      assert.deepEqual(results, [
        { accepted: false, outcome: expectedOutcome, jobId: null },
      ]);
    }
  });

  test('unmount abort ignores AbortError and cancels unread res.body cleanly', async () => {
    stubCssExtension();
    const { submitCommunityQuarantine } =
      await import('../contact/CommunityQuarantineSubmitForm');

    const submitAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const results: unknown[] = [];
    let cleared = 0;
    let mounted = true;

    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Component unmounted');
          err.name = 'AbortError';
          reject(err);
        });
      })) as typeof fetch;

    const pending = submitCommunityQuarantine(samplePayload, submitAbortRef, {
      isMounted: () => mounted,
      onResult: (r) => results.push(r),
      onClearSubmitting: () => {
        cleared++;
      },
    });

    mounted = false;
    submitAbortRef.current?.abort();
    submitAbortRef.current = null;
    await pending;

    assert.deepEqual(results, []);
    assert.equal(cleared, 0);
  });
});
