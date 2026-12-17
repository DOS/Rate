import { NextResponse, type NextRequest } from 'next/server';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  extractRequestUserAgent,
  recordMcpCallMetric,
} from '@/server/rate/agent-telemetry';
import {
  buildMcpCorsPreflightResponse,
  buildMcpMethodNotAllowedResponse,
  handleMcpHttpPost,
} from '@/server/rate/mcp';

const MAX_PROTOCOL_VERSION_LENGTH = 64;
const CONTENT_LENGTH_RE = /^\d+$/;
const WS_OR_CTRL_RE = /[\s\p{Cc}]/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function buildSafeMcpHeaders(
  extra?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {};
  setOwnProperty(headers, 'Access-Control-Allow-Origin', '*');
  setOwnProperty(headers, 'Access-Control-Allow-Methods', 'POST, OPTIONS');
  setOwnProperty(
    headers,
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Authorization'
  );
  setOwnProperty(
    headers,
    'Access-Control-Expose-Headers',
    'Retry-After, MCP-Protocol-Version, X-Rate-Data-Freshness'
  );
  setOwnProperty(headers, 'Cache-Control', 'no-store');
  setOwnProperty(headers, 'X-Robots-Tag', 'noindex, nofollow');
  setOwnProperty(headers, DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  if (extra) {
    let keys: string[];
    try {
      keys = Object.keys(extra);
    } catch {
      keys = [];
    }
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (!key) continue;
      try {
        if (!Object.hasOwn(extra, key)) continue;
        const val = extra[key];
        if (typeof val === 'string') {
          setOwnProperty(headers, key, val);
        }
      } catch {
        continue;
      }
    }
  }
  return headers;
}

function buildFallbackJsonRpcError(
  status: number,
  code: number,
  message: string,
  extraHeaders?: Record<string, string>
): NextResponse {
  const errObj: Record<string, unknown> = {};
  setOwnProperty(errObj, 'code', code);
  setOwnProperty(errObj, 'message', message);

  const body: Record<string, unknown> = {};
  setOwnProperty(body, 'jsonrpc', '2.0');
  setOwnProperty(body, 'id', null);
  setOwnProperty(body, 'error', errObj);

  return NextResponse.json(body, {
    status,
    headers: buildSafeMcpHeaders(extraHeaders),
  });
}

function safeReadRequestHeaders(request: unknown): Headers | null {
  if (!request || typeof request !== 'object') return null;
  let headers: unknown;
  try {
    headers = (request as { headers?: unknown }).headers;
  } catch {
    return null;
  }
  if (!headers || typeof headers !== 'object') return null;
  let getFn: unknown;
  try {
    getFn = (headers as { get?: unknown }).get;
  } catch {
    return null;
  }
  if (typeof getFn !== 'function') return null;
  return headers as Headers;
}

function safeHeaderGet(headers: Headers, name: string): string | null {
  try {
    const val = headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

export async function OPTIONS() {
  try {
    return buildMcpCorsPreflightResponse();
  } catch {
    return new NextResponse(null, {
      status: 204,
      headers: buildSafeMcpHeaders({ Allow: 'POST, OPTIONS' }),
    });
  }
}

export async function GET(request?: NextRequest) {
  const startedAt = Date.now();
  const userAgent = extractRequestUserAgent(request);
  try {
    const res = buildMcpMethodNotAllowedResponse();
    recordMcpCallMetric({
      method: 'http_method_not_allowed',
      tool: 'none',
      userAgent,
      outcome: 'client_error',
      durationMs: Date.now() - startedAt,
    });
    return res;
  } catch {
    recordMcpCallMetric({
      method: 'http_method_not_allowed',
      tool: 'none',
      userAgent,
      outcome: 'client_error',
      durationMs: Date.now() - startedAt,
    });
    return buildFallbackJsonRpcError(
      405,
      -32600,
      'Method Not Allowed: /api/mcp is a stateless Streamable HTTP MCP endpoint. Send JSON-RPC 2.0 requests via POST.',
      { Allow: 'POST, OPTIONS' }
    );
  }
}

export async function DELETE(request?: NextRequest) {
  const startedAt = Date.now();
  const userAgent = extractRequestUserAgent(request);
  try {
    const res = buildMcpMethodNotAllowedResponse();
    recordMcpCallMetric({
      method: 'http_method_not_allowed',
      tool: 'none',
      userAgent,
      outcome: 'client_error',
      durationMs: Date.now() - startedAt,
    });
    return res;
  } catch {
    recordMcpCallMetric({
      method: 'http_method_not_allowed',
      tool: 'none',
      userAgent,
      outcome: 'client_error',
      durationMs: Date.now() - startedAt,
    });
    return buildFallbackJsonRpcError(
      405,
      -32600,
      'Method Not Allowed: /api/mcp is a stateless Streamable HTTP MCP endpoint. Send JSON-RPC 2.0 requests via POST.',
      { Allow: 'POST, OPTIONS' }
    );
  }
}

export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  const headers = safeReadRequestHeaders(request);
  if (!headers) {
    recordMcpCallMetric({
      method: 'invalid_request',
      tool: 'none',
      userAgent: null,
      outcome: 'client_error',
      durationMs: Date.now() - startedAt,
    });
    return buildFallbackJsonRpcError(
      400,
      -32600,
      'Invalid Request: malformed HTTP request'
    );
  }
  const userAgent = safeHeaderGet(headers, 'user-agent');

  const rawProtocolVersion = safeHeaderGet(headers, 'mcp-protocol-version');
  if (rawProtocolVersion !== null) {
    const trimmed = rawProtocolVersion.trim();
    if (
      trimmed.length > MAX_PROTOCOL_VERSION_LENGTH ||
      HAS_LONE_SURROGATE_RE.test(trimmed) ||
      WS_OR_CTRL_RE.test(trimmed)
    ) {
      recordMcpCallMetric({
        method: 'invalid_request',
        tool: 'none',
        userAgent,
        outcome: 'client_error',
        durationMs: Date.now() - startedAt,
      });
      return buildFallbackJsonRpcError(
        400,
        -32600,
        'Invalid Request: malformed MCP-Protocol-Version header'
      );
    }
  }

  const rawContentLength = safeHeaderGet(headers, 'content-length');
  if (rawContentLength !== null) {
    const trimmedLen = rawContentLength.trim();
    if (
      trimmedLen.length > 0 &&
      (HAS_LONE_SURROGATE_RE.test(trimmedLen) ||
        !CONTENT_LENGTH_RE.test(trimmedLen) ||
        !Number.isSafeInteger(Number.parseInt(trimmedLen, 10)))
    ) {
      recordMcpCallMetric({
        method: 'invalid_request',
        tool: 'none',
        userAgent,
        outcome: 'client_error',
        durationMs: Date.now() - startedAt,
      });
      return buildFallbackJsonRpcError(
        400,
        -32600,
        'Invalid Request: malformed Content-Length header'
      );
    }
  }

  try {
    return await handleMcpHttpPost(request);
  } catch {
    recordMcpCallMetric({
      method: 'invalid_request',
      tool: 'none',
      userAgent,
      outcome: 'error',
      durationMs: Date.now() - startedAt,
    });
    return buildFallbackJsonRpcError(500, -32603, 'Internal error');
  }
}
