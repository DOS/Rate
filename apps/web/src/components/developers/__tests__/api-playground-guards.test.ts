import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import {
  MAX_PLAYGROUND_JSON_DEPTH,
  MAX_PLAYGROUND_PATH_LENGTH,
  MAX_PLAYGROUND_REQUEST_BODY_CHARS,
  acceptExecutedPlaygroundResponseState,
  buildPlaygroundShareUrl,
  buildPlaygroundSnippets,
  clearPlaygroundTimer,
  copyPlaygroundShareLink,
  copyPlaygroundTextSafe,
  createInitialPlaygroundResponseState,
  executePlaygroundRequest,
  extractSafePlaygroundPresets,
  findMatchingPlaygroundPreset,
  formatPlaygroundResponsePayload,
  parseBoundedPlaygroundJson,
  parsePlaygroundUrlState,
  resolvePlaygroundDownloadSlug,
  runControlledPlaygroundRequest,
  sanitizePlaygroundApiPath,
  sanitizePlaygroundDownloadId,
  sanitizePlaygroundLatencyMs,
  sanitizePlaygroundMarkdownCell,
  sanitizePlaygroundMethod,
  sanitizePlaygroundRequestBody,
  sanitizePlaygroundSnippetMode,
  sanitizePlaygroundStatusCode,
  schedulePlaygroundFeedbackReset,
  selectPresetPlaygroundResponseState,
  subscribePlaygroundPopState,
  syncPlaygroundBrowserHistoryUrl,
  toPythonLiteral,
  triggerPlaygroundBlobDownload,
  type ApiPresetEndpoint,
  type PlaygroundAcceptedResponseState,
  type PlaygroundUrlState,
} from '@/components/developers/ApiPlaygroundClient';

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('ApiPlaygroundClient path and slug guards', () => {
  test('sanitizePlaygroundApiPath strips lone surrogates before control chars and prevents coalescing', () => {
    const coalescing = '/api/v1/rate/products?q=\uD800\u0000\uDC00';
    const cleaned = sanitizePlaygroundApiPath(coalescing);
    assert.equal(cleaned, '/api/v1/rate/products?q=');
    assert.equal(HAS_LONE_SURROGATE_RE.test(cleaned ?? ''), false);

    const backToBackControls =
      '/api/v1/rate/\u0000\u0001\u0007\u001f\u007fproducts?limit=3';
    assert.equal(
      sanitizePlaygroundApiPath(backToBackControls),
      '/api/v1/rate/products?limit=3'
    );

    const emojiPath = '/api/v1/rate/products?q=\uD83D\uDE00';
    const emojiCleaned = sanitizePlaygroundApiPath(emojiPath);
    assert.equal(emojiCleaned, '/api/v1/rate/products?q=%F0%9F%98%80');
    assert.equal(HAS_LONE_SURROGATE_RE.test(emojiCleaned ?? ''), false);
  });

  test('sanitizePlaygroundApiPath rejects traversal, non-/api/, external origins, overlong, and non-strings', () => {
    const unsafePaths: unknown[] = [
      '',
      '   ',
      '/',
      '/v1/rate/products',
      '//evil.example/api/v1',
      '/api//evil.example',
      '/api/v1//products',
      '/api/../secret',
      '/api/v1/../../etc/passwd',
      '/api/v1/%2e%2e/secret',
      '/api/v1/%2E./secret',
      '/api/v1/.%2e/secret',
      '/api/v1\\secret',
      '/api/v1/%5csecret',
      'https://evil.example/api/v1/rate/products',
      'http://rate.vn/api/v1/rate/products',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      `/api/v1/rate/products?q=${'a'.repeat(MAX_PLAYGROUND_PATH_LENGTH + 10)}`,
      `/api/v1/rate/products?q=${'a'.repeat(5_000)}`,
      null,
      undefined,
      123,
      Symbol('path'),
      makeRevokedProxy({}),
    ];

    for (let i = 0; i < unsafePaths.length; i += 1) {
      assert.equal(
        sanitizePlaygroundApiPath(unsafePaths[i]),
        null,
        `expected unsafe path at index ${i} to be rejected`
      );
    }

    assert.equal(
      sanitizePlaygroundApiPath(
        '/api/v1/rate/inspect?q=https://shopee.vn/product/1/2&price=100'
      ),
      '/api/v1/rate/inspect?q=https://shopee.vn/product/1/2&price=100'
    );
  });

  test('sanitizePlaygroundDownloadId handles lone surrogates, ReDoS-safe edge trimming, traversal, and prototype keys', () => {
    assert.equal(
      sanitizePlaygroundDownloadId('\uD800\u0000\uDC00'),
      'endpoint'
    );
    assert.equal(
      sanitizePlaygroundDownloadId('  ../List Products\u0000\u0007!! '),
      'list-products'
    );
    assert.equal(sanitizePlaygroundDownloadId('a/b\\c..d'), 'a-b-c-d');
    assert.equal(sanitizePlaygroundDownloadId('constructor'), 'endpoint');
    assert.equal(sanitizePlaygroundDownloadId('prototype'), 'endpoint');
    assert.equal(sanitizePlaygroundDownloadId('   '), 'endpoint');
    assert.equal(sanitizePlaygroundDownloadId(Symbol('id')), 'endpoint');
    assert.equal(sanitizePlaygroundDownloadId(null), 'endpoint');

    const edgeHyphens = `${'-'.repeat(200)}rate-slug${'-'.repeat(200)}`;
    assert.equal(sanitizePlaygroundDownloadId(edgeHyphens), 'rate-slug');

    const trailingHyphenAtBoundary = `${'a'.repeat(79)}---bbb`;
    const bounded = sanitizePlaygroundDownloadId(trailingHyphenAtBoundary);
    assert.equal(bounded.length <= 80, true);
    assert.equal(bounded.endsWith('-'), false);
    assert.equal(bounded, 'a'.repeat(79));
  });

  test('sanitizePlaygroundMarkdownCell strips lone surrogates before control chars and preserves valid emoji', () => {
    const cleaned = sanitizePlaygroundMarkdownCell(
      'A\uD800\u0000\uDC00B | `code`'
    );
    assert.equal(cleaned, "A B - 'code'");
    assert.equal(HAS_LONE_SURROGATE_RE.test(cleaned), false);
    const emoji = '\uD83D\uDE00';
    const cell = sanitizePlaygroundMarkdownCell(`Hello ${emoji}`);
    assert.equal(cell, `Hello ${emoji}`);
    assert.equal(HAS_LONE_SURROGATE_RE.test(cell), false);

    // Boundary slice at 240 chars must not split an emoji pair
    const longWithEmoji = `${'x'.repeat(239)}${emoji}tail`;
    const sliced = sanitizePlaygroundMarkdownCell(longWithEmoji);
    assert.equal(sliced, 'x'.repeat(239));
    assert.equal(HAS_LONE_SURROGATE_RE.test(sliced), false);

    assert.equal(sanitizePlaygroundMarkdownCell(Symbol('cell')), '-');
    assert.equal(sanitizePlaygroundMarkdownCell(undefined), '-');
  });
});

describe('ApiPlaygroundClient preset extraction and scalar guards', () => {
  test('extractSafePlaygroundPresets rejects revoked Proxies, sparse holes, throwing getters, prototype keys, and unsafe paths', () => {
    assert.deepEqual(extractSafePlaygroundPresets(makeRevokedProxy([])), []);
    assert.deepEqual(extractSafePlaygroundPresets(null), []);
    assert.deepEqual(extractSafePlaygroundPresets(Symbol('presets')), []);

    const throwingEntry = {};
    Object.defineProperty(throwingEntry, 'id', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });

    const nullProtoPreset = Object.assign(Object.create(null), {
      id: 'null-proto-ok',
      method: 'GET',
      title: 'Null Proto Preset',
      path: '/api/v1/rate/stats',
      description: 'Valid null-proto entry',
    });

    const sparse: unknown[] = new Array(50_000);
    sparse[0] = makeRevokedProxy({ id: 'revoked' });
    sparse[1] = throwingEntry;
    sparse[2] = {
      id: '__proto__',
      method: 'GET',
      title: 'Bad',
      path: '/api/v1/rate/stats',
      description: 'Proto key',
    };
    sparse[3] = {
      id: 'constructor',
      method: 'GET',
      title: 'Bad',
      path: '/api/v1/rate/stats',
      description: 'Constructor key',
    };
    sparse[4] = {
      id: 'unsafe-path',
      method: 'GET',
      title: 'Bad Path',
      path: 'https://evil.example/api/v1/rate/stats',
      description: 'External URL',
    };
    sparse[5] = {
      id: 'bad-method',
      method: 'DELETE',
      title: 'Bad Method',
      path: '/api/v1/rate/stats',
      description: 'Unsupported method',
    };
    sparse[49_999] = nullProtoPreset;

    const extracted = extractSafePlaygroundPresets(sparse);
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0]!.id, 'null-proto-ok');
    assert.equal(extracted[0]!.method, 'GET');
    assert.equal(extracted[0]!.path, '/api/v1/rate/stats');

    // Deduplicates by id
    const dupes = extractSafePlaygroundPresets([
      {
        id: 'dup',
        method: 'GET',
        title: 'First',
        path: '/api/v1/rate/stats',
        description: 'Desc 1',
      },
      {
        id: 'dup',
        method: 'POST',
        title: 'Second',
        path: '/api/v1/rate/extension/ingest',
        description: 'Desc 2',
      },
    ]);
    assert.equal(dupes.length, 1);
    assert.equal(dupes[0]!.title, 'First');
  });

  test('findMatchingPlaygroundPreset and response state helpers tolerate hostile objects', () => {
    assert.equal(
      findMatchingPlaygroundPreset(
        makeRevokedProxy([]),
        'GET',
        '/api/v1/rate/stats'
      ),
      null
    );
    assert.equal(
      resolvePlaygroundDownloadSlug(
        makeRevokedProxy({ id: 'x' }),
        '/api/v1/rate/stats'
      ),
      'stats'
    );
    assert.equal(
      selectPresetPlaygroundResponseState(makeRevokedProxy({ id: 'x' }))
        .responseDownloadSlug,
      'endpoint'
    );

    const initState = createInitialPlaygroundResponseState(
      makeRevokedProxy([]),
      'INVALID' as unknown as 'GET',
      null as unknown as string
    );
    assert.equal(
      initState.responseDownloadSlug,
      'products-limit-3-sort-rating-desc'
    );

    const accepted = acceptExecutedPlaygroundResponseState(
      makeRevokedProxy([]),
      'GET',
      '/api/v1/rate/stats',
      {
        statusCode: Number.NaN,
        latencyMs: -0,
        responseJson: '{"ok":true}',
      }
    );
    assert.equal(accepted.statusCode, 500);
    assert.equal(Object.is(accepted.latencyMs, 0), true);
  });

  test('scalar guards normalize -0 and reject NaN, Infinity, radix strings, and Symbols', () => {
    assert.equal(sanitizePlaygroundMethod('POST'), 'POST');
    assert.equal(sanitizePlaygroundMethod('DELETE'), 'GET');
    assert.equal(sanitizePlaygroundMethod(Symbol('m')), 'GET');

    assert.equal(sanitizePlaygroundSnippetMode('fetch'), 'fetch');
    assert.equal(sanitizePlaygroundSnippetMode('python'), 'python');
    assert.equal(sanitizePlaygroundSnippetMode('ruby'), 'curl');
    assert.equal(sanitizePlaygroundSnippetMode(Symbol('s')), 'curl');

    assert.equal(sanitizePlaygroundStatusCode(200), 200);
    assert.equal(sanitizePlaygroundStatusCode('204'), 204);
    assert.equal(sanitizePlaygroundStatusCode('0x12c'), 500);
    assert.equal(sanitizePlaygroundStatusCode('0b11001000'), 500);
    assert.equal(sanitizePlaygroundStatusCode(Number.NaN), 500);
    assert.equal(sanitizePlaygroundStatusCode(Number.POSITIVE_INFINITY), 500);
    assert.equal(sanitizePlaygroundStatusCode(-0), 500);
    assert.equal(sanitizePlaygroundStatusCode(99), 500);
    assert.equal(sanitizePlaygroundStatusCode(600), 500);
    assert.equal(sanitizePlaygroundStatusCode(Symbol('status')), 500);

    assert.equal(Object.is(sanitizePlaygroundLatencyMs(-0), 0), true);
    assert.equal(sanitizePlaygroundLatencyMs(12.6), 13);
    assert.equal(sanitizePlaygroundLatencyMs('45'), 45);
    assert.equal(sanitizePlaygroundLatencyMs('0x20'), null);
    assert.equal(sanitizePlaygroundLatencyMs('0o77'), null);
    assert.equal(sanitizePlaygroundLatencyMs(Number.NaN), null);
    assert.equal(sanitizePlaygroundLatencyMs(Number.POSITIVE_INFINITY), null);
    assert.equal(sanitizePlaygroundLatencyMs(-5), null);
    assert.equal(sanitizePlaygroundLatencyMs(Symbol('ms')), null);
  });
});

describe('ApiPlaygroundClient JSON body and snippet guards', () => {
  test('sanitizePlaygroundRequestBody strips lone surrogates and NUL/control chars while preserving newlines and emoji', () => {
    const emoji = '\uD83D\uDE00';
    const input = `{\n\t"a": "x\uD800\u0000\uDC00y",\n\t"b": "${emoji}"\u0007\n}`;
    const cleaned = sanitizePlaygroundRequestBody(input);
    assert.equal(cleaned, `{\n\t"a": "xy",\n\t"b": "${emoji}"\n}`);
    assert.equal(HAS_LONE_SURROGATE_RE.test(cleaned), false);

    const oversized = `${'a'.repeat(MAX_PLAYGROUND_REQUEST_BODY_CHARS - 1)}${emoji}z`;
    const bounded = sanitizePlaygroundRequestBody(oversized);
    assert.equal(bounded.length, MAX_PLAYGROUND_REQUEST_BODY_CHARS - 1);
    assert.equal(HAS_LONE_SURROGATE_RE.test(bounded), false);

    assert.equal(sanitizePlaygroundRequestBody(Symbol('body')), '');
    assert.equal(sanitizePlaygroundRequestBody(null), '');
  });

  test('parseBoundedPlaygroundJson enforces size and depth limits before JSON.parse', () => {
    assert.deepEqual(parseBoundedPlaygroundJson('  '), { ok: true, value: {} });
    assert.deepEqual(parseBoundedPlaygroundJson('{"ok":true}'), {
      ok: true,
      value: { ok: true },
    });
    assert.deepEqual(parseBoundedPlaygroundJson('null'), {
      ok: true,
      value: null,
    });

    const tooLarge = `{"a":"${'x'.repeat(1_000)}"}`;
    assert.deepEqual(parseBoundedPlaygroundJson(tooLarge, 100, 12), {
      ok: false,
      reason: 'too_large',
    });

    const tooDeep =
      '['.repeat(MAX_PLAYGROUND_JSON_DEPTH + 1) +
      '1' +
      ']'.repeat(MAX_PLAYGROUND_JSON_DEPTH + 1);
    assert.deepEqual(parseBoundedPlaygroundJson(tooDeep), {
      ok: false,
      reason: 'too_deep',
    });

    assert.deepEqual(parseBoundedPlaygroundJson('{invalid'), {
      ok: false,
      reason: 'invalid',
    });
    assert.deepEqual(parseBoundedPlaygroundJson(Symbol('json')), {
      ok: false,
      reason: 'invalid',
    });
  });

  test('toPythonLiteral and buildPlaygroundSnippets tolerate hostile inputs', () => {
    assert.equal(toPythonLiteral(makeRevokedProxy({})), 'None');
    assert.equal(toPythonLiteral(makeRevokedProxy([])), 'None');
    assert.equal(toPythonLiteral(Number.NaN), 'None');
    assert.equal(toPythonLiteral(Number.POSITIVE_INFINITY), 'None');
    assert.equal(toPythonLiteral(-0), '-0.0');
    assert.equal(toPythonLiteral(Symbol('py')), 'None');

    const sparse = new Array(5_000);
    sparse[0] = 'ok';
    assert.equal(toPythonLiteral(sparse), '[\n    "ok",\n]');

    const throwingObj = {};
    Object.defineProperty(throwingObj, 'a', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    assert.equal(toPythonLiteral(throwingObj), 'None');

    const snippets = buildPlaygroundSnippets({
      method: 'POST',
      customPath: 'https://evil.example/api/v1/rate/stats',
      requestBody: '{"__proto__":{"polluted":true}}',
    });
    assert.equal(snippets.safeSnippetPath, '/api/v1/rate/products');
    assert.ok(snippets.fetchSnippet.includes('body: "{\\"__proto__\\"'));
  });
});

describe('ApiPlaygroundClient fetch, stream bounds, and mountedRef guards', () => {
  test('cancels unread body immediately when Content-Length exceeds maxResponseBytes', async () => {
    let bodyCanceled = false;
    let textRead = false;

    const fakeRes = {
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-length'
            ? '99999999'
            : 'application/json',
      },
      body: {
        cancel: async () => {
          bodyCanceled = true;
        },
      },
      text: async () => {
        textRead = true;
        return '{"should":"not read"}';
      },
    } as unknown as Response;

    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      maxResponseBytes: 1_024,
      fetchImpl: async () => fakeRes,
    });

    assert.equal(bodyCanceled, true);
    assert.equal(textRead, false);
    assert.equal(outcome.statusCode, 200);
    const parsed = JSON.parse(outcome.responseJson) as {
      status: number;
      truncated: boolean;
    };
    assert.equal(parsed.status, 200);
    assert.equal(parsed.truncated, true);
  });

  test('bounds oversized ReadableStream response and cancels reader', async () => {
    let readerCanceled = false;
    let chunksServed = 0;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksServed += 1;
        controller.enqueue(new TextEncoder().encode('a'.repeat(512)));
        if (chunksServed >= 20) {
          controller.close();
        }
      },
      cancel() {
        readerCanceled = true;
      },
    });

    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      maxResponseBytes: 1_024,
      fetchImpl: async () =>
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/plain' },
        }),
    });

    assert.equal(readerCanceled, true);
    assert.equal(chunksServed < 20, true);
    assert.equal(outcome.statusCode, 200);
    const parsed = JSON.parse(outcome.responseJson) as {
      status: number;
      body: string;
    };
    assert.equal(parsed.body.length, 1_024);
  });

  test('204 No Content cancels unread body without calling res.text()', async () => {
    let canceled = false;
    let textRead = false;
    const fakeRes = {
      status: 204,
      headers: { get: () => null },
      body: {
        cancel: async () => {
          canceled = true;
        },
      },
      text: async () => {
        textRead = true;
        return '';
      },
    } as unknown as Response;

    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      fetchImpl: async () => fakeRes,
    });

    assert.equal(canceled, true);
    assert.equal(textRead, false);
    assert.equal(outcome.statusCode, 204);
    assert.deepEqual(JSON.parse(outcome.responseJson), {
      status: 204,
      body: null,
    });
  });

  test('formatPlaygroundResponsePayload normalizes invalid status codes safely', () => {
    const formatted = formatPlaygroundResponsePayload(
      '',
      Number.NaN,
      'application/json'
    );
    assert.deepEqual(JSON.parse(formatted), { status: 500, body: null });
  });

  test('runControlledPlaygroundRequest skips state setters after unmount via mountedRef', async () => {
    const requestSeqRef = { current: 0 };
    const requestAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const mountedRef = { current: true };
    let loadingCalls = 0;
    let acceptedCalls = 0;
    let resolveFetch!: (res: Response) => void;

    const pending = runControlledPlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      presets: [],
      requestSeqRef,
      requestAbortRef,
      mountedRef,
      setIsLoading: () => {
        loadingCalls += 1;
      },
      setAcceptedResponse: (_next: PlaygroundAcceptedResponseState) => {
        acceptedCalls += 1;
      },
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    });

    assert.equal(loadingCalls, 1);
    mountedRef.current = false;
    resolveFetch(new Response('{"ok":true}', { status: 200 }));
    await pending;

    assert.equal(loadingCalls, 1);
    assert.equal(acceptedCalls, 0);
  });
});

describe('ApiPlaygroundClient clipboard, download, and feedback timer guards', () => {
  test('copyPlaygroundTextSafe handles success, missing clipboard, rejections, and non-strings', async () => {
    let copied = '';
    const ok = await copyPlaygroundTextSafe('hello', {
      writeText: async (value: string) => {
        copied = value;
      },
    });
    assert.equal(ok, true);
    assert.equal(copied, 'hello');

    assert.equal(await copyPlaygroundTextSafe('hello', null), false);
    assert.equal(
      await copyPlaygroundTextSafe(Symbol('x'), { writeText: async () => {} }),
      false
    );
    assert.equal(
      await copyPlaygroundTextSafe('hello', {
        writeText: async () => {
          throw new Error('denied');
        },
      }),
      false
    );
  });

  test('triggerPlaygroundBlobDownload cleans up anchor and revokes object URL even when click throws', () => {
    const events: string[] = [];
    const fakeAnchor = {
      href: '',
      download: '',
      parentNode: {
        removeChild: () => {
          events.push('removeChild');
        },
      },
      click: () => {
        events.push('click');
        throw new Error('click blocked');
      },
    };
    const fakeDoc = {
      createElement: () => fakeAnchor,
      body: {
        appendChild: () => {
          events.push('appendChild');
        },
        removeChild: () => {
          events.push('body.removeChild');
        },
      },
    };
    const fakeUrl = {
      createObjectURL: () => {
        events.push('createObjectURL');
        return 'blob:rate-test';
      },
      revokeObjectURL: (u: string) => {
        events.push(`revokeObjectURL:${u}`);
      },
    };

    const ok = triggerPlaygroundBlobDownload(
      '{"ok":true}',
      'application/json',
      'rate-api-test.json',
      { doc: fakeDoc, urlApi: fakeUrl, BlobCtor: Blob }
    );
    assert.equal(ok, false);
    assert.deepEqual(events, [
      'createObjectURL',
      'appendChild',
      'click',
      'removeChild',
      'revokeObjectURL:blob:rate-test',
    ]);

    // Missing document returns false cleanly without throwing
    assert.equal(
      triggerPlaygroundBlobDownload('x', 'text/plain', 'a.txt', {
        doc: null,
        urlApi: fakeUrl,
      }),
      false
    );
  });

  test('schedulePlaygroundFeedbackReset clears prior timers on re-click and respects unmount', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const timerRef: { current: ReturnType<typeof setTimeout> | null } = {
      current: null,
    };
    const mountedRef = { current: true };
    const history: boolean[] = [];

    schedulePlaygroundFeedbackReset(
      timerRef,
      (v) => history.push(v),
      40,
      mountedRef
    );
    const firstTimer = timerRef.current;
    assert.notEqual(firstTimer, null);

    // Re-click replaces timer
    schedulePlaygroundFeedbackReset(
      timerRef,
      (v) => history.push(v),
      20,
      mountedRef
    );
    assert.notEqual(timerRef.current, firstTimer);

    t.mock.timers.tick(20);
    assert.deepEqual(history, [true, true, false]);
    assert.equal(timerRef.current, null);
    // Advancing past the canceled 40ms timer must not trigger a second reset.
    t.mock.timers.tick(20);
    assert.deepEqual(history, [true, true, false]);

    // Unmount prevents scheduled callback from firing
    schedulePlaygroundFeedbackReset(
      timerRef,
      (v) => history.push(v),
      20,
      mountedRef
    );
    mountedRef.current = false;
    clearPlaygroundTimer(timerRef);
    assert.equal(timerRef.current, null);
    t.mock.timers.tick(35);
    assert.deepEqual(history, [true, true, false, true]);
  });
});

describe('ApiPlaygroundClient URL state parse and share link helpers (DOS/Rate#3845)', () => {
  const presets: ApiPresetEndpoint[] = [
    {
      id: 'list-products',
      method: 'GET',
      title: 'List products',
      path: '/api/v1/rate/products?limit=3&sort=rating_desc',
      description: 'Desc 1',
    },
    {
      id: 'businesses-directory',
      method: 'GET',
      title: 'Businesses',
      path: '/api/v1/rate/businesses?limit=5',
      description: 'Desc 15',
    },
    {
      id: 'chain-branches',
      method: 'GET',
      title: 'Chain branches',
      path: '/api/v1/rate/chains/the-gioi-di-dong/branches?limit=5',
      description: 'Desc 16',
    },
    {
      id: 'mcp-tools-list',
      method: 'POST',
      title: 'MCP tools list',
      path: '/api/mcp',
      description: 'Desc 17',
      defaultBody: JSON.stringify(
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        null,
        2
      ),
    },
  ];

  test('parsePlaygroundUrlState hydrates presets, custom paths, and snippet modes cleanly', () => {
    const mcpState = parsePlaygroundUrlState(
      '?preset=mcp-tools-list&lang=python',
      presets
    );
    assert.deepEqual(mcpState, {
      presetId: 'mcp-tools-list',
      method: 'POST',
      path: '/api/mcp',
      body: presets[3]!.defaultBody,
      snippetMode: 'python',
    });

    const businessState = parsePlaygroundUrlState(
      '?preset=businesses-directory&lang=FETCH',
      presets
    );
    assert.deepEqual(businessState, {
      presetId: 'businesses-directory',
      method: 'GET',
      path: '/api/v1/rate/businesses?limit=5',
      body: '',
      snippetMode: 'fetch',
    });

    const matchedByMethodAndPath = parsePlaygroundUrlState(
      '?method=post&path=%2Fapi%2Fmcp&lang=curl',
      presets
    );
    assert.deepEqual(matchedByMethodAndPath, {
      presetId: 'mcp-tools-list',
      method: 'POST',
      path: '/api/mcp',
      body: presets[3]!.defaultBody,
      snippetMode: 'curl',
    });

    const customState = parsePlaygroundUrlState(
      '?method=GET&path=%2Fapi%2Fv1%2Frate%2Fproducts%3Flimit%3D9%26sort%3Dprice_asc&lang=fetch',
      presets
    );
    assert.deepEqual(customState, {
      presetId: null,
      method: 'GET',
      path: '/api/v1/rate/products?limit=9&sort=price_asc',
      body: '',
      snippetMode: 'fetch',
    });

    // Explicit valid path overrides preset and clears stale preset POST body
    const overriddenPreset = parsePlaygroundUrlState(
      '?preset=mcp-tools-list&method=GET&path=%2Fapi%2Fv1%2Frate%2Fstats',
      presets
    );
    assert.deepEqual(overriddenPreset, {
      presetId: null,
      method: 'GET',
      path: '/api/v1/rate/stats',
      body: '',
      snippetMode: 'curl',
    });

    // Invalid method/lang does not corrupt a valid preset
    const partialInvalid = parsePlaygroundUrlState(
      '?preset=mcp-tools-list&method=DELETE&lang=ruby',
      presets
    );
    assert.deepEqual(partialInvalid, {
      presetId: 'mcp-tools-list',
      method: 'POST',
      path: '/api/mcp',
      body: presets[3]!.defaultBody,
      snippetMode: 'curl',
    });
  });

  test('parsePlaygroundUrlState rejects hostile, unsafe, unknown, overlong, and non-string inputs', () => {
    const rejectedInputs: unknown[] = [
      '',
      '?',
      '?utm_source=github',
      '?preset=__proto__',
      '?preset=constructor',
      '?preset=unknown-preset',
      '?path=https://evil.example/api/v1/rate/products',
      '?path=/api/../secret',
      '?path=javascript:alert(1)',
      '?method=DELETE&lang=ruby',
      `?path=/api/v1/rate/products?q=${'a'.repeat(9_000)}`,
      null,
      undefined,
      123,
      Symbol('search'),
      makeRevokedProxy({}),
    ];

    for (let i = 0; i < rejectedInputs.length; i += 1) {
      assert.equal(
        parsePlaygroundUrlState(rejectedInputs[i], presets),
        null,
        `expected rejected search input at index ${i}`
      );
    }

    // Tolerates revoked proxy presets while still parsing valid custom path
    const safeWithRevokedPresets = parsePlaygroundUrlState(
      '?path=/api/v1/rate/stats&lang=python',
      makeRevokedProxy([])
    );
    assert.deepEqual(safeWithRevokedPresets, {
      presetId: null,
      method: 'GET',
      path: '/api/v1/rate/stats',
      body: '',
      snippetMode: 'python',
    });
  });

  test('buildPlaygroundShareUrl creates canonical sanitized URLs and round-trips with parsePlaygroundUrlState', () => {
    const presetShare = buildPlaygroundShareUrl({
      baseUrl:
        'https://rate.vn/en/developers?preset=old&method=GET&path=%2Fapi%2Fold',
      method: 'POST',
      customPath: '/api/mcp',
      snippetMode: 'python',
      presets,
      hash: '#playground',
    });
    assert.equal(
      presetShare,
      'https://rate.vn/en/developers?preset=mcp-tools-list&lang=python#playground'
    );
    assert.deepEqual(
      parsePlaygroundUrlState(new URL(presetShare).search, presets),
      {
        presetId: 'mcp-tools-list',
        method: 'POST',
        path: '/api/mcp',
        body: presets[3]!.defaultBody,
        snippetMode: 'python',
      }
    );

    // Default curl mode omits redundant lang=curl
    const branchShare = buildPlaygroundShareUrl({
      baseUrl: 'https://rate.vn/developers',
      method: 'GET',
      customPath: '/api/v1/rate/chains/the-gioi-di-dong/branches?limit=5',
      snippetMode: 'curl',
      presets,
      hash: '#playground',
    });
    assert.equal(
      branchShare,
      'https://rate.vn/developers?preset=chain-branches#playground'
    );

    // Custom path round-trips cleanly with method and path
    const customShare = buildPlaygroundShareUrl({
      baseUrl: 'https://rate.vn/cs/developers?utm_source=docs',
      method: 'GET',
      customPath: '/api/v1/rate/businesses?type=brand&limit=10',
      snippetMode: 'fetch',
      presets,
    });
    const parsedCustomUrl = new URL(customShare);
    assert.equal(parsedCustomUrl.searchParams.get('utm_source'), 'docs');
    assert.equal(parsedCustomUrl.searchParams.get('preset'), null);
    assert.equal(parsedCustomUrl.searchParams.get('method'), 'GET');
    assert.equal(
      parsedCustomUrl.searchParams.get('path'),
      '/api/v1/rate/businesses?type=brand&limit=10'
    );
    assert.equal(parsedCustomUrl.searchParams.get('lang'), 'fetch');
    assert.deepEqual(parsePlaygroundUrlState(parsedCustomUrl.search, presets), {
      presetId: null,
      method: 'GET',
      path: '/api/v1/rate/businesses?type=brand&limit=10',
      body: '',
      snippetMode: 'fetch',
    });

    // Unsafe path and hostile baseUrl are sanitized/dropped cleanly
    const unsafeShare = buildPlaygroundShareUrl({
      baseUrl: 'javascript:alert(1)',
      method: 'POST',
      customPath: 'https://evil.example/api/v1/rate/stats',
      snippetMode: 'fetch',
      presets,
    });
    assert.equal(unsafeShare, 'https://rate.vn/developers?lang=fetch');

    const credentialBase = buildPlaygroundShareUrl({
      baseUrl: 'https://user:secret@rate.vn/developers',
      method: 'GET',
      customPath: '/api/v1/rate/businesses?limit=5',
      snippetMode: 'curl',
      presets,
    });
    assert.equal(
      credentialBase,
      'https://rate.vn/developers?preset=businesses-directory'
    );

    // Long valid encoded query (> 4096 chars) preserves locale pathname and hash
    const longCustomPath = `/api/v1/rate/products?q=${'='.repeat(1500)}`;
    const firstLongUrl = buildPlaygroundShareUrl({
      baseUrl: 'https://rate.vn/cs/developers#mcp',
      method: 'GET',
      customPath: longCustomPath,
      snippetMode: 'curl',
      presets,
    });
    assert.ok(firstLongUrl.length > 4_096);
    const secondLongUrl = buildPlaygroundShareUrl({
      baseUrl: firstLongUrl,
      method: 'GET',
      customPath: longCustomPath,
      snippetMode: 'python',
      presets,
    });
    const parsedSecondLong = new URL(secondLongUrl);
    assert.equal(parsedSecondLong.pathname, '/cs/developers');
    assert.equal(parsedSecondLong.hash, '#mcp');
    assert.equal(parsedSecondLong.searchParams.get('path'), longCustomPath);
    assert.equal(parsedSecondLong.searchParams.get('lang'), 'python');

    // Oversized pathname still falls back to default /developers
    const oversizedPathnameUrl = buildPlaygroundShareUrl({
      baseUrl: `https://rate.vn/${'a'.repeat(5_000)}`,
      method: 'GET',
      customPath: '/api/v1/rate/businesses?limit=5',
      snippetMode: 'curl',
      presets,
    });
    assert.equal(
      oversizedPathnameUrl,
      'https://rate.vn/developers?preset=businesses-directory'
    );

    // Oversized incoming query preserves bounded locale pathname
    const oversizedQueryUrl = buildPlaygroundShareUrl({
      baseUrl: `https://rate.vn/cs/developers?blob=${'x'.repeat(20_000)}`,
      method: 'GET',
      customPath: '/api/v1/rate/businesses?limit=5',
      snippetMode: 'curl',
      presets,
    });
    assert.equal(
      oversizedQueryUrl,
      'https://rate.vn/cs/developers?preset=businesses-directory'
    );
  });

  test('subscribePlaygroundPopState skips fragment-only popstate after replaceState and reapplies on query change', () => {
    const listeners = new Set<() => void>();
    const lastLocationKeyRef: { current: string | null } = { current: null };
    const fakeWin = {
      location: {
        href: 'https://rate.vn/en/developers',
        pathname: '/en/developers',
        search: '',
        hash: '',
      },
      history: {
        state: { idx: 0 },
        replaceState: (
          _data: unknown,
          _unused: string,
          url?: string | URL | null
        ) => {
          const parsed = new URL(String(url ?? ''), 'https://rate.vn');
          fakeWin.location.href = parsed.toString();
          fakeWin.location.pathname = parsed.pathname;
          fakeWin.location.search = parsed.search;
          fakeWin.location.hash = parsed.hash;
        },
      },
      addEventListener: (_type: 'popstate', fn: () => void) => {
        listeners.add(fn);
      },
      removeEventListener: (_type: 'popstate', fn: () => void) => {
        listeners.delete(fn);
      },
    };
    const seen: Array<{
      state: PlaygroundUrlState | null;
      isPopState: boolean;
    }> = [];

    const cleanup = subscribePlaygroundPopState({
      win: fakeWin,
      presets,
      lastLocationKeyRef,
      onApply: (state, isPopState) => {
        seen.push({ state, isPopState });
      },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.isPopState, false);

    // User selects MCP preset -> component updates URL via replaceState
    assert.equal(
      syncPlaygroundBrowserHistoryUrl({
        win: fakeWin,
        method: 'POST',
        customPath: '/api/mcp',
        snippetMode: 'curl',
        presets,
        lastLocationKeyRef,
      }),
      true
    );
    assert.equal(fakeWin.location.search, '?preset=mcp-tools-list');

    // User clicks native #mcp anchor -> hash changes and browser fires popstate
    fakeWin.location.hash = '#mcp';
    fakeWin.location.href =
      'https://rate.vn/en/developers?preset=mcp-tools-list#mcp';
    for (const fn of listeners) fn();
    assert.equal(
      seen.length,
      1,
      'fragment-only popstate must not reset playground state'
    );

    // Navigating back to a different query string DOES reapply state
    fakeWin.location.search = '?preset=chain-branches&lang=fetch';
    fakeWin.location.hash = '';
    fakeWin.location.href =
      'https://rate.vn/en/developers?preset=chain-branches&lang=fetch';
    for (const fn of listeners) fn();
    assert.equal(seen.length, 2);
    assert.equal(seen[1]!.isPopState, true);
    assert.equal(seen[1]!.state?.presetId, 'chain-branches');
    assert.equal(seen[1]!.state?.snippetMode, 'fetch');

    cleanup();
  });

  test('subscribePlaygroundPopState hydrates on mount, reacts to popstate transitions, and cleans up listener', () => {
    const listeners = new Set<() => void>();
    const fakeWin = {
      location: { search: '?preset=mcp-tools-list&lang=python' },
      addEventListener: (_type: 'popstate', fn: () => void) => {
        listeners.add(fn);
      },
      removeEventListener: (_type: 'popstate', fn: () => void) => {
        listeners.delete(fn);
      },
    };
    const seen: Array<{
      state: PlaygroundUrlState | null;
      isPopState: boolean;
    }> = [];

    const cleanup = subscribePlaygroundPopState({
      win: fakeWin,
      presets,
      onApply: (state, isPopState) => {
        seen.push({ state, isPopState });
      },
    });

    assert.equal(listeners.size, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.isPopState, false);
    assert.equal(seen[0]!.state?.presetId, 'mcp-tools-list');
    assert.equal(seen[0]!.state?.snippetMode, 'python');

    // Navigate via browser history to chain-branches
    fakeWin.location.search = '?preset=chain-branches&lang=fetch';
    for (const fn of listeners) fn();
    assert.equal(seen.length, 2);
    assert.equal(seen[1]!.isPopState, true);
    assert.equal(seen[1]!.state?.presetId, 'chain-branches');
    assert.equal(seen[1]!.state?.snippetMode, 'fetch');

    // Navigate back to bare /developers (empty query string) -> emits null with isPopState=true
    fakeWin.location.search = '';
    for (const fn of listeners) fn();
    assert.equal(seen.length, 3);
    assert.equal(seen[2]!.isPopState, true);
    assert.equal(seen[2]!.state, null);

    cleanup();
    assert.equal(listeners.size, 0);
  });

  test('syncPlaygroundBrowserHistoryUrl updates via replaceState preserving history.state and rejects unsafe paths', () => {
    const historyCalls: Array<{ state: unknown; url: string }> = [];
    const existingState = { __NA: true, tree: 'developers' };
    const fakeWin = {
      location: {
        href: 'https://rate.vn/en/developers#playground',
        pathname: '/en/developers',
        search: '',
        hash: '#playground',
      },
      history: {
        state: existingState,
        replaceState: (
          data: unknown,
          _unused: string,
          url?: string | URL | null
        ) => {
          historyCalls.push({ state: data, url: String(url ?? '') });
        },
      },
    };

    const updated = syncPlaygroundBrowserHistoryUrl({
      win: fakeWin,
      method: 'POST',
      customPath: '/api/mcp',
      snippetMode: 'python',
      presets,
    });
    assert.equal(updated, true);
    assert.equal(historyCalls.length, 1);
    assert.equal(historyCalls[0]!.state, existingState);
    assert.equal(
      historyCalls[0]!.url,
      '/en/developers?preset=mcp-tools-list&lang=python#playground'
    );

    // No-op when URL already matches
    fakeWin.location.href =
      'https://rate.vn/en/developers?preset=mcp-tools-list&lang=python#playground';
    fakeWin.location.search = '?preset=mcp-tools-list&lang=python';
    assert.equal(
      syncPlaygroundBrowserHistoryUrl({
        win: fakeWin,
        method: 'POST',
        customPath: '/api/mcp',
        snippetMode: 'python',
        presets,
      }),
      false
    );
    assert.equal(historyCalls.length, 1);

    // Unsafe custom path never calls replaceState
    assert.equal(
      syncPlaygroundBrowserHistoryUrl({
        win: fakeWin,
        method: 'GET',
        customPath: 'https://evil.example/api/v1/rate/stats',
        snippetMode: 'curl',
        presets,
      }),
      false
    );
    assert.equal(historyCalls.length, 1);

    // Long encoded custom path (> 4096 chars) preserves locale pathname and hash on subsequent edits
    const longPath = `/api/v1/rate/products?q=${'='.repeat(1500)}`;
    const longWin = {
      location: {
        href: 'https://rate.vn/cs/developers#mcp',
        pathname: '/cs/developers',
        search: '',
        hash: '#mcp',
      },
      history: {
        state: existingState,
        replaceState: (
          _data: unknown,
          _unused: string,
          url?: string | URL | null
        ) => {
          const parsed = new URL(String(url ?? ''), 'https://rate.vn');
          longWin.location.href = parsed.toString();
          longWin.location.pathname = parsed.pathname;
          longWin.location.search = parsed.search;
          longWin.location.hash = parsed.hash;
        },
      },
    };
    assert.equal(
      syncPlaygroundBrowserHistoryUrl({
        win: longWin,
        method: 'GET',
        customPath: longPath,
        snippetMode: 'curl',
        presets,
      }),
      true
    );
    assert.ok(longWin.location.href.length > 4_096);
    assert.equal(longWin.location.pathname, '/cs/developers');
    assert.equal(longWin.location.hash, '#mcp');

    assert.equal(
      syncPlaygroundBrowserHistoryUrl({
        win: longWin,
        method: 'GET',
        customPath: longPath,
        snippetMode: 'python',
        presets,
      }),
      true
    );
    assert.equal(longWin.location.pathname, '/cs/developers');
    assert.equal(longWin.location.hash, '#mcp');
    assert.equal(
      new URLSearchParams(longWin.location.search).get('lang'),
      'python'
    );

    // Oversized UTF-8 encoded search (> MAX_PLAYGROUND_SEARCH_LENGTH) rejects update without mutating pathname/hash
    const oversizedUtf8Path = `/api/v1/rate/products?q=${'ệ'.repeat(1_200)}`;
    const prevLongHref = longWin.location.href;
    assert.equal(
      syncPlaygroundBrowserHistoryUrl({
        win: longWin,
        method: 'GET',
        customPath: oversizedUtf8Path,
        snippetMode: 'curl',
        presets,
      }),
      false
    );
    assert.equal(longWin.location.href, prevLongHref);

    // Sandboxed replaceState throwing SecurityError fails safely without throwing
    const throwingWin = {
      ...fakeWin,
      location: {
        href: 'https://rate.vn/en/developers',
        pathname: '/en/developers',
        search: '',
        hash: '',
      },
      history: {
        state: null,
        replaceState: () => {
          throw new Error('SecurityError');
        },
      },
    };
    assert.equal(
      syncPlaygroundBrowserHistoryUrl({
        win: throwingWin,
        method: 'GET',
        customPath: '/api/v1/rate/businesses?limit=5',
        snippetMode: 'curl',
        presets,
      }),
      false
    );
  });

  test('copyPlaygroundShareLink copies canonical #playground URL via copyPlaygroundTextSafe', async () => {
    let copied = '';
    const result = await copyPlaygroundShareLink({
      baseUrl: 'https://rate.vn/developers',
      method: 'POST',
      customPath: '/api/mcp',
      snippetMode: 'fetch',
      presets,
      clipboard: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    });
    assert.equal(result.ok, true);
    assert.equal(
      result.url,
      'https://rate.vn/developers?preset=mcp-tools-list&lang=fetch#playground'
    );
    assert.equal(copied, result.url);

    const denied = await copyPlaygroundShareLink({
      baseUrl: 'https://rate.vn/developers',
      method: 'GET',
      customPath: '/api/v1/rate/businesses?limit=5',
      snippetMode: 'curl',
      presets,
      clipboard: null,
    });
    assert.equal(denied.ok, false);
    assert.equal(
      denied.url,
      'https://rate.vn/developers?preset=businesses-directory#playground'
    );
  });
});
