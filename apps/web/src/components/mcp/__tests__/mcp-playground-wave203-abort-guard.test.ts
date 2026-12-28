import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  executeAiDigestInspectorCall,
  executeBoundedMcpRpcCall,
  executeMcpCompleteCall,
  type McpJsonRpcGenericRequest,
} from '../mcp-playground-config';

const here = dirname(fileURLToPath(import.meta.url));
const configPath = join(here, '..', 'mcp-playground-config.ts');
const DASH_RE = new RegExp('[\\u2013\\u2014]|&[mn]dash;', 'i');

type ExecutorName =
  | 'executeMcpCompleteCall'
  | 'executeBoundedMcpRpcCall'
  | 'executeAiDigestInspectorCall';

type ExecutorResult = {
  readonly ok: boolean;
  readonly errorKind: string | null;
};

const sampleRpcPayload: McpJsonRpcGenericRequest = {
  jsonrpc: '2.0',
  id: 1,
  method: 'prompts/list',
  params: {},
};

function makeThrowingFetch(thrown: unknown): typeof fetch {
  return (async () => {
    throw thrown;
  }) as unknown as typeof fetch;
}

function makeAbortAwareFetch(
  onWait?: (signal: AbortSignal) => void
): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(makeNamedError('aborted'));
        return;
      }
      signal?.addEventListener(
        'abort',
        () => {
          reject(makeThrowingNameGetter());
        },
        { once: true }
      );
      if (signal) {
        onWait?.(signal);
      }
    })) as unknown as typeof fetch;
}

function makeNamedError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function makeThrowingNameGetter(): object {
  const obj = {};
  Object.defineProperty(obj, 'name', {
    configurable: true,
    enumerable: true,
    get() {
      throw new Error('hostile name getter');
    },
  });
  return obj;
}

function makeThrowingHasProxy(): object {
  return new Proxy(
    {},
    {
      has() {
        throw new Error('hostile has trap');
      },
      get(_target, prop) {
        if (prop === 'message') {
          return 'proxy message';
        }
        return undefined;
      },
    }
  );
}

const executors: ReadonlyArray<{
  readonly name: ExecutorName;
  readonly run: (options: {
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
  }) => Promise<ExecutorResult>;
}> = [
  {
    name: 'executeMcpCompleteCall',
    run: ({ fetchImpl, signal, timeoutMs }) =>
      executeMcpCompleteCall({
        ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
        argumentName: 'slug',
        value: 'iphone',
        locale: 'en',
        fetchImpl,
        signal,
        timeoutMs,
      }),
  },
  {
    name: 'executeBoundedMcpRpcCall',
    run: ({ fetchImpl, signal, timeoutMs }) =>
      executeBoundedMcpRpcCall({
        payload: sampleRpcPayload,
        label: 'prompts/list',
        locale: 'en',
        fetchImpl,
        signal,
        timeoutMs,
      }),
  },
  {
    name: 'executeAiDigestInspectorCall',
    run: ({ fetchImpl, signal, timeoutMs }) =>
      executeAiDigestInspectorCall({
        format: 'json',
        locale: 'en',
        limit: 5,
        uiLocale: 'en',
        fetchImpl,
        signal,
        timeoutMs,
      }),
  },
];

describe('MCP Playground Wave 203 AbortError name access guard (DOS/Rate#6170)', () => {
  for (const executor of executors) {
    describe(executor.name, () => {
      it('returns network_error when thrown object has a throwing name getter', async () => {
        const res = await executor.run({
          fetchImpl: makeThrowingFetch(makeThrowingNameGetter()),
        });
        assert.equal(res.ok, false);
        assert.equal(res.errorKind, 'network_error');
      });

      it('returns network_error when thrown Proxy throws in has trap', async () => {
        const res = await executor.run({
          fetchImpl: makeThrowingFetch(makeThrowingHasProxy()),
        });
        assert.equal(res.ok, false);
        assert.equal(res.errorKind, 'network_error');
      });

      it('returns aborted for genuine DOMException and Error AbortError', async () => {
        const domRes = await executor.run({
          fetchImpl: makeThrowingFetch(
            new DOMException('Request aborted', 'AbortError')
          ),
        });
        assert.equal(domRes.ok, false);
        assert.equal(domRes.errorKind, 'aborted');

        const errRes = await executor.run({
          fetchImpl: makeThrowingFetch(makeNamedError('Request aborted')),
        });
        assert.equal(errRes.ok, false);
        assert.equal(errRes.errorKind, 'aborted');
      });

      it('returns network_error for null and primitive throws', async () => {
        const primitives: ReadonlyArray<unknown> = [
          null,
          undefined,
          'AbortError',
          42,
          true,
          Symbol('abort'),
        ];
        for (const thrown of primitives) {
          const res = await executor.run({
            fetchImpl: makeThrowingFetch(thrown),
          });
          assert.equal(res.ok, false);
          assert.equal(
            res.errorKind,
            'network_error',
            `Expected network_error for primitive ${String(thrown)}`
          );
        }
      });

      it('preserves callerAborted and timedOut even if fetch rejects with a hostile error', async () => {
        const controller = new AbortController();
        const abortedPromise = executor.run({
          fetchImpl: makeAbortAwareFetch(() => {
            controller.abort();
          }),
          signal: controller.signal,
          timeoutMs: 5_000,
        });
        const abortedRes = await abortedPromise;
        assert.equal(abortedRes.ok, false);
        assert.equal(abortedRes.errorKind, 'aborted');

        const timedOutRes = await executor.run({
          fetchImpl: makeAbortAwareFetch(),
          timeoutMs: 20,
        });
        assert.equal(timedOutRes.ok, false);
        assert.equal(timedOutRes.errorKind, 'timeout');
      });
    });
  }

  it('uses shared isAbortErrorLike helper with zero Unicode em/en-dashes', () => {
    const src = readFileSync(configPath, 'utf8');
    const matches = src.match(/'name'\s+in\s+err/g) ?? [];
    assert.equal(matches.length, 1);
    assert.equal((src.match(/isAbortErrorLike\(err\)/g) ?? []).length, 3);
    assert.equal(DASH_RE.test(src), false);
  });
});
