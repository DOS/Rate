import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  executePlaygroundRequest,
  formatPlaygroundResponsePayload,
  runControlledPlaygroundRequest,
  type ApiPresetEndpoint,
  type PlaygroundAcceptedResponseState,
} from '@/components/developers/ApiPlaygroundClient';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const playgroundPath = path.resolve(testDir, '../ApiPlaygroundClient.tsx');
const playgroundSrc = fs.readFileSync(playgroundPath, 'utf8');

function extractBalancedCalls(source: string, marker: string): string[] {
  const calls: string[] = [];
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

function extractBalancedBraceBlock(
  source: string,
  anchor: string
): string | null {
  const startIdx = source.indexOf(anchor);
  if (startIdx === -1) return null;
  const openIdx = source.indexOf('{', startIdx + anchor.length);
  if (openIdx === -1) return null;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = openIdx; i < source.length; i++) {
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
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

const SAMPLE_PRESETS: readonly ApiPresetEndpoint[] = [
  {
    id: 'list-products',
    method: 'GET',
    title: 'List Products',
    path: '/api/v1/rate/products?limit=3&sort=rating_desc',
    description: 'List products',
  },
  {
    id: 'extension-ingest',
    method: 'POST',
    title: 'Extension Ingest',
    path: '/api/v1/rate/extension/ingest',
    description: 'Ingest product payload',
  },
];

function extractFunctionBody(source: string, fnPrefix: string): string | null {
  const startIdx = source.indexOf(fnPrefix);
  if (startIdx === -1) return null;
  const parenIdx = source.indexOf('(', startIdx + fnPrefix.length);
  if (parenIdx === -1) return null;

  let parenDepth = 0;
  let paramEnd = -1;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = parenIdx; i < source.length; i++) {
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
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        paramEnd = i + 1;
        break;
      }
    }
  }
  if (paramEnd === -1) return null;
  return extractBalancedBraceBlock(source.slice(paramEnd), '');
}

describe('ApiPlaygroundClient source fetch hardening guards', () => {
  test('runtime fetchInit sets redirect: error and forwards signal via balanced block inspection', () => {
    const fnBlock = extractFunctionBody(
      playgroundSrc,
      'export async function executePlaygroundRequest'
    );
    assert.ok(fnBlock, 'executePlaygroundRequest must exist');

    const initBlock = extractBalancedBraceBlock(
      fnBlock,
      'const fetchInit: RequestInit ='
    );
    assert.ok(initBlock, 'executePlaygroundRequest must define fetchInit');
    assert.match(initBlock, /redirect:\s*'error'/);
    assert.match(initBlock, /\.\.\.\(signal \? \{ signal \} : \{\}\)/);

    const fetchImplCalls = extractBalancedCalls(fnBlock, 'fetchImpl(');
    assert.equal(
      fetchImplCalls.length,
      1,
      'executePlaygroundRequest must have exactly one fetchImpl(...) call'
    );
    assert.match(
      fetchImplCalls[0]!,
      /^fetchImpl\(\s*targetPath,\s*fetchInit\s*\)$/
    );

    assert.match(fnBlock, /cancelUnreadResponseBody\(res\)/);
  });

  test('ApiPlaygroundClient wires requestAbortRef unmount cleanup, preset abort, and resubmit abort', () => {
    assert.match(
      playgroundSrc,
      /requestAbortRef\s*=\s*useRef<AbortController \| null>\(null\)/
    );
    assert.match(
      playgroundSrc,
      /useEffect\(\(\) => \{\s*return \(\) => \{\s*requestAbortRef\.current\?\.abort\(\);/
    );

    const presetBlock = extractFunctionBody(
      playgroundSrc,
      'const handleSelectPreset ='
    );
    assert.ok(presetBlock, 'handleSelectPreset must exist');
    assert.match(presetBlock, /requestAbortRef\.current\?\.abort\(\)/);

    const lifecycleBlock = extractFunctionBody(
      playgroundSrc,
      'export async function runControlledPlaygroundRequest'
    );
    assert.ok(lifecycleBlock, 'runControlledPlaygroundRequest must exist');
    const abortMatches = lifecycleBlock.match(
      /requestAbortRef\.current\?\.abort\(\)/g
    );
    assert.ok(
      abortMatches && abortMatches.length >= 2,
      'runControlledPlaygroundRequest must abort prior controller on invalid path and new request'
    );
    assert.match(lifecycleBlock, /signal:\s*controller\.signal/);
    assert.match(lifecycleBlock, /outcome\.aborted/);
    assert.match(lifecycleBlock, /controller\.signal\.aborted/);
    assert.match(lifecycleBlock, /requestSeqRef\.current\s*!==\s*seq/);
  });
});

describe('executePlaygroundRequest fetch hardening', () => {
  test('passes redirect: error and signal to fetchImpl on GET and POST', async () => {
    const controllerGet = new AbortController();
    let seenGetInit: RequestInit | undefined;
    const getRes = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      signal: controllerGet.signal,
      fetchImpl: async (_input, init) => {
        seenGetInit = init;
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    assert.equal(getRes.aborted, undefined);
    assert.equal(getRes.statusCode, 200);
    assert.equal(seenGetInit?.method, 'GET');
    assert.equal(seenGetInit?.redirect, 'error');
    assert.ok(seenGetInit?.signal instanceof AbortSignal);
    assert.equal(seenGetInit?.signal?.aborted, false);

    const controllerPost = new AbortController();
    let seenPostInit: RequestInit | undefined;
    const postRes = await executePlaygroundRequest({
      method: 'POST',
      customPath: '/api/v1/rate/extension/ingest',
      requestBody: '{"userConsentOptIn":true}',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      signal: controllerPost.signal,
      fetchImpl: async (_input, init) => {
        seenPostInit = init;
        return new Response('{"accepted":true}', { status: 202 });
      },
    });
    assert.equal(postRes.aborted, undefined);
    assert.equal(postRes.statusCode, 202);
    assert.equal(seenPostInit?.method, 'POST');
    assert.equal(seenPostInit?.redirect, 'error');
    assert.ok(seenPostInit?.signal instanceof AbortSignal);
    assert.equal(seenPostInit?.signal?.aborted, false);
    assert.equal(seenPostInit?.body, '{"userConsentOptIn":true}');

    const controllerLinked = new AbortController();
    let linkedSignal: AbortSignal | undefined;
    const pendingLinked = executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      signal: controllerLinked.signal,
      fetchImpl: (_input, init) => {
        linkedSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
    });
    assert.ok(linkedSignal instanceof AbortSignal);
    assert.equal(linkedSignal.aborted, false);
    controllerLinked.abort();
    assert.equal(linkedSignal.aborted, true);
    const linkedRes = await pendingLinked;
    assert.equal(linkedRes.aborted, true);
  });

  test('returns aborted: true immediately when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const res = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      signal: controller.signal,
      fetchImpl: async () => {
        called = true;
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    assert.equal(called, false);
    assert.equal(res.aborted, true);
    assert.notEqual(res.statusCode, 500);
  });

  test('cancels unread res.body and skips res.text() when aborted before body read', async () => {
    const controller = new AbortController();
    let bodyCanceled = false;
    let bodyTextRead = false;

    const fakeResponse = {
      status: 200,
      body: {
        cancel: async () => {
          bodyCanceled = true;
          throw new Error('ignore cancel rejection');
        },
      },
      text: async () => {
        bodyTextRead = true;
        return '{"ok":true}';
      },
    } as unknown as Response;

    const res = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      signal: controller.signal,
      fetchImpl: async () => {
        controller.abort();
        return fakeResponse;
      },
    });

    assert.equal(bodyCanceled, true);
    assert.equal(bodyTextRead, false);
    assert.equal(res.aborted, true);
    assert.notEqual(res.statusCode, 500);
  });

  test('handles AbortError rejection cleanly without surfacing 500 error card', async () => {
    const controller = new AbortController();
    const res = await executePlaygroundRequest({
      method: 'POST',
      customPath: '/api/v1/rate/extension/ingest',
      requestBody: '{"userConsentOptIn":true}',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      signal: controller.signal,
      fetchImpl: async () => {
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      },
    });

    assert.equal(res.aborted, true);
    assert.notEqual(res.statusCode, 500);
    assert.equal(res.responseJson, '');
  });
});

describe('runControlledPlaygroundRequest abort and sequencing', () => {
  test('superseded request is aborted, unread body is canceled, and loading/response state is preserved for newer request', async () => {
    const requestSeqRef = { current: 0 };
    const requestAbortRef: { current: AbortController | null } = {
      current: null,
    };
    const loadingHistory: boolean[] = [];
    let isLoading = false;
    let acceptedResponse: PlaygroundAcceptedResponseState = {
      statusCode: null,
      latencyMs: null,
      responseJson: null,
      responseDownloadSlug: 'list-products',
    };

    let resolveFirstFetch!: (res: Response) => void;
    let resolveSecondFetch!: (res: Response) => void;
    let firstSignal: AbortSignal | undefined;
    let secondSignal: AbortSignal | undefined;
    let firstBodyCanceled = false;
    let firstBodyRead = false;

    const setIsLoading = (next: boolean) => {
      isLoading = next;
      loadingHistory.push(next);
    };
    const setAcceptedResponse = (next: PlaygroundAcceptedResponseState) => {
      acceptedResponse = next;
    };

    const firstPromise = runControlledPlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products?limit=3&sort=rating_desc',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      setIsLoading,
      setAcceptedResponse,
      fetchImpl: (_input, init) => {
        firstSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveFirstFetch = resolve;
        });
      },
    });

    assert.equal(isLoading, true);
    assert.equal(firstSignal?.aborted, false);

    const secondPromise = runControlledPlaygroundRequest({
      method: 'POST',
      customPath: '/api/v1/rate/extension/ingest',
      requestBody: '{"userConsentOptIn":true}',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      setIsLoading,
      setAcceptedResponse,
      fetchImpl: (_input, init) => {
        secondSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveSecondFetch = resolve;
        });
      },
    });

    assert.equal(firstSignal?.aborted, true);
    assert.equal(secondSignal?.aborted, false);
    assert.equal(isLoading, true);

    resolveFirstFetch({
      status: 500,
      body: {
        cancel: async () => {
          firstBodyCanceled = true;
        },
      },
      text: async () => {
        firstBodyRead = true;
        return '{"stale":true}';
      },
    } as unknown as Response);
    await firstPromise;

    assert.equal(firstBodyCanceled, true);
    assert.equal(firstBodyRead, false);
    assert.equal(
      isLoading,
      true,
      'stale request must not clear isLoading while newer request is in flight'
    );
    assert.equal(
      acceptedResponse.statusCode,
      null,
      'aborted request must not overwrite acceptedResponse'
    );

    resolveSecondFetch(
      new Response('{"accepted":true}', {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    await secondPromise;

    assert.equal(isLoading, false);
    assert.equal(acceptedResponse.statusCode, 202);
    assert.equal(acceptedResponse.responseDownloadSlug, 'extension-ingest');
    assert.deepEqual(JSON.parse(acceptedResponse.responseJson ?? '{}'), {
      accepted: true,
    });
    assert.equal(requestAbortRef.current, null);
    assert.deepEqual(loadingHistory, [true, true, false]);
  });

  test('invalid path aborts prior in-flight request without stale overwrite', async () => {
    const requestSeqRef = { current: 0 };
    const requestAbortRef: { current: AbortController | null } = {
      current: null,
    };
    let isLoading = false;
    let acceptedResponse: PlaygroundAcceptedResponseState = {
      statusCode: null,
      latencyMs: null,
      responseJson: null,
      responseDownloadSlug: 'list-products',
    };

    let rejectFirstFetch!: (err: unknown) => void;
    let firstSignal: AbortSignal | undefined;

    const firstPromise = runControlledPlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      setIsLoading: (v) => {
        isLoading = v;
      },
      setAcceptedResponse: (v) => {
        acceptedResponse = v;
      },
      fetchImpl: (_input, init) => {
        firstSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          rejectFirstFetch = reject;
        });
      },
    });

    await runControlledPlaygroundRequest({
      method: 'GET',
      customPath: 'https://evil.example/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      setIsLoading: (v) => {
        isLoading = v;
      },
      setAcceptedResponse: (v) => {
        acceptedResponse = v;
      },
    });

    assert.equal(firstSignal?.aborted, true);
    assert.equal(isLoading, false);
    assert.equal(acceptedResponse.statusCode, 400);

    rejectFirstFetch(new DOMException('Aborted', 'AbortError'));
    await firstPromise;

    assert.equal(acceptedResponse.statusCode, 400);
    assert.deepEqual(JSON.parse(acceptedResponse.responseJson ?? '{}'), {
      error: 'Invalid path',
    });
  });

  test('preset change or unmount abort ignores late resolution without surfacing 500 card', async () => {
    const requestSeqRef = { current: 0 };
    const requestAbortRef: { current: AbortController | null } = {
      current: null,
    };
    let isLoading = false;
    let acceptedResponse: PlaygroundAcceptedResponseState = {
      statusCode: null,
      latencyMs: null,
      responseJson: null,
      responseDownloadSlug: 'list-products',
    };

    let rejectInFlight!: (err: unknown) => void;
    let capturedSignal: AbortSignal | undefined;

    const pendingPromise = runControlledPlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/stats',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      presets: SAMPLE_PRESETS,
      requestSeqRef,
      requestAbortRef,
      setIsLoading: (v) => {
        isLoading = v;
      },
      setAcceptedResponse: (v) => {
        acceptedResponse = v;
      },
      fetchImpl: (_input, init) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          rejectInFlight = reject;
        });
      },
    });

    // Simulate preset switch or unmount abort
    requestSeqRef.current += 1;
    requestAbortRef.current?.abort();
    requestAbortRef.current = null;
    isLoading = false;

    assert.equal(capturedSignal?.aborted, true);
    rejectInFlight(new TypeError('Failed to fetch after abort'));
    await pendingPromise;

    assert.equal(isLoading, false);
    assert.equal(acceptedResponse.statusCode, null);
    assert.equal(acceptedResponse.responseJson, null);
  });
});

describe('formatPlaygroundResponsePayload markdown and output bounds', () => {
  test('renders text/markdown; charset=utf-8 raw without JSON wrapping and bounds above MAX_NON_JSON_BODY_CHARS', () => {
    const markdown =
      '# Rate Product\n\n- Rating: 4.5 stars\n- Status: verified\n';
    const formatted = formatPlaygroundResponsePayload(
      markdown,
      200,
      'text/markdown; charset=utf-8'
    );
    assert.equal(formatted, markdown);

    const oversizedMarkdown = `# Title\n${'a'.repeat(17_000)}`;
    const bounded = formatPlaygroundResponsePayload(
      oversizedMarkdown,
      200,
      'TEXT/MARKDOWN; charset=utf-8'
    );
    assert.equal(bounded, `${oversizedMarkdown.slice(0, 16_384)}\n...`);
  });

  test('executePlaygroundRequest returns readable Markdown directly for text/markdown response', async () => {
    const markdownBody =
      '# Product Summary\n\n| Name | Stars |\n| --- | --- |\n| Widget | 4.8 |\n';
    const res = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/markdown',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      fetchImpl: async () =>
        new Response(markdownBody, {
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        }),
    });

    assert.equal(res.aborted, undefined);
    assert.equal(res.statusCode, 200);
    assert.equal(res.responseJson, markdownBody);
  });

  test('bounds oversized valid JSON payload cleanly at MAX_JSON_RESPONSE_CHARS', () => {
    const oversizedJson = JSON.stringify({
      items: Array.from({ length: 5_000 }, (_, i) => ({
        id: i,
        name: `Item-${i}-${'x'.repeat(50)}`,
      })),
    });
    const formatted = formatPlaygroundResponsePayload(
      oversizedJson,
      200,
      'application/json'
    );
    assert.ok(formatted.endsWith('\n... (truncated)'));
    assert.equal(formatted.length, 256_000 + '\n... (truncated)'.length);
  });

  test('handles non-string rawText safely without throwing', () => {
    const formattedNull = formatPlaygroundResponsePayload(
      null as unknown as string,
      200,
      'text/markdown'
    );
    assert.deepEqual(JSON.parse(formattedNull), { status: 200, body: null });

    const formattedNumber = formatPlaygroundResponsePayload(
      123 as unknown as string,
      502,
      'application/json'
    );
    assert.deepEqual(JSON.parse(formattedNumber), { status: 502, body: null });
  });
});
