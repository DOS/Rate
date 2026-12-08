import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import {
  MAX_PLAYGROUND_JSON_DEPTH,
  MAX_PLAYGROUND_PATH_LENGTH,
  MAX_PLAYGROUND_REQUEST_BODY_CHARS,
  acceptExecutedPlaygroundResponseState,
  buildPlaygroundSnippets,
  clearPlaygroundTimer,
  copyPlaygroundTextSafe,
  createInitialPlaygroundResponseState,
  executePlaygroundRequest,
  extractSafePlaygroundPresets,
  findMatchingPlaygroundPreset,
  formatPlaygroundResponsePayload,
  parseBoundedPlaygroundJson,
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
  toPythonLiteral,
  triggerPlaygroundBlobDownload,
  type PlaygroundAcceptedResponseState,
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

  test('schedulePlaygroundFeedbackReset clears prior timers on re-click and respects unmount', async () => {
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

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(history, [true, true, false]);
    assert.equal(timerRef.current, null);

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
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.deepEqual(history, [true, true, false, true]);
  });
});
