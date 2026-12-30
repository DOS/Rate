import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type * as McpModule from '@/server/rate/mcp';
import type * as McpCompletionsModule from '@/server/rate/mcp-completions';

interface JsonRpcErrorBody {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
}

function makeMcpRequest(
  payload: Record<string, unknown>,
  ip: string,
  protocolVersion?: string
): NextRequest {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-forwarded-for': ip,
  };
  if (protocolVersion !== undefined) {
    headers['mcp-protocol-version'] = protocolVersion;
  }
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
}

function loadMcpWithCompletionThrow(errorToThrow: Error): typeof McpModule {
  const req = createRequire(__filename);
  const completionsPath = req.resolve('../mcp-completions.ts');
  const mcpPath = req.resolve('../mcp.ts');
  const realCompletions = req(completionsPath) as typeof McpCompletionsModule;
  const previousCompletionsEntry = req.cache[completionsPath];
  const previousMcpEntry = req.cache[mcpPath];

  req.cache[completionsPath] = {
    id: completionsPath,
    filename: completionsPath,
    loaded: true,
    exports: {
      ...realCompletions,
      resolveMcpCompletion: async () => {
        throw errorToThrow;
      },
    },
  } as NodeJS.Module;
  delete req.cache[mcpPath];

  try {
    return req(mcpPath) as typeof McpModule;
  } finally {
    if (previousCompletionsEntry) {
      req.cache[completionsPath] = previousCompletionsEntry;
    } else {
      delete req.cache[completionsPath];
    }
    if (previousMcpEntry) {
      req.cache[mcpPath] = previousMcpEntry;
    } else {
      delete req.cache[mcpPath];
    }
  }
}

describe('DOS/Rate#6835 MCP initialize activeProtocolVersion & completion/complete catch', () => {
  it('echoes MCP-Protocol-Version: 2025-03-26 on invalid initialize params', async () => {
    const { handleMcpHttpPost } = await import('@/server/rate/mcp');
    const res = await handleMcpHttpPost(
      makeMcpRequest(
        {
          jsonrpc: '2.0',
          id: 'init-invalid-2025-03-26',
          method: 'initialize',
          params: {
            protocolVersion: '',
          },
        },
        '198.51.100.245',
        '2025-03-26'
      )
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('mcp-protocol-version'), '2025-03-26');
    const body = (await res.json()) as JsonRpcErrorBody;
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, 'init-invalid-2025-03-26');
    assert.equal(body.result, undefined);
    assert.equal(body.error?.code, -32602);
    assert.equal(body.error?.message, 'Invalid params for initialize');
  });

  it('defaults MCP-Protocol-Version header to latest when omitted on invalid initialize params', async () => {
    const { handleMcpHttpPost, MCP_LATEST_PROTOCOL_VERSION } =
      await import('@/server/rate/mcp');
    const res = await handleMcpHttpPost(
      makeMcpRequest(
        {
          jsonrpc: '2.0',
          id: 'init-invalid-default',
          method: 'initialize',
          params: {
            clientInfo: { name: 123 },
          },
        },
        '198.51.100.246'
      )
    );

    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get('mcp-protocol-version'),
      MCP_LATEST_PROTOCOL_VERSION
    );
    const body = (await res.json()) as JsonRpcErrorBody;
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, 'init-invalid-default');
    assert.equal(body.error?.code, -32602);
  });

  it('returns HTTP 200 JSON-RPC -32603 with requestId and activeProtocolVersion when resolveMcpCompletion throws', async () => {
    const { handleMcpHttpPost } = loadMcpWithCompletionThrow(
      new Error('simulated completion boom with secret=xyz-123')
    );

    const res = await handleMcpHttpPost(
      makeMcpRequest(
        {
          jsonrpc: '2.0',
          id: 'complete-throw-6835',
          method: 'completion/complete',
          params: {
            ref: { type: 'ref/prompt', name: 'compare-products' },
            argument: { name: 'locale', value: 'en' },
          },
        },
        '198.51.100.247',
        '2025-03-26'
      )
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('mcp-protocol-version'), '2025-03-26');
    const body = (await res.json()) as JsonRpcErrorBody;
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, 'complete-throw-6835');
    assert.equal(body.result, undefined);
    assert.equal(body.error?.code, -32603);
    assert.equal(
      body.error?.message,
      'Temporary service error while resolving completion suggestions. Please retry shortly.'
    );
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes('simulated completion boom'), false);
    assert.equal(serialized.includes('secret=xyz-123'), false);
  });
});
