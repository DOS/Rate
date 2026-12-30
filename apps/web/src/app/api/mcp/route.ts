import { NextResponse, type NextRequest } from 'next/server';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  extractRequestUserAgent,
  recordMcpCallMetric,
  startMonotonicTimer,
} from '@/server/rate/agent-telemetry';
import {
  MCP_CORS_HEADERS,
  MCP_DISCOVERY_LINK_HEADER,
  MCP_RATE_LIMIT_POLICY,
  buildMcpCorsPreflightResponse,
  buildMcpMethodNotAllowedResponse,
  handleMcpHttpPost,
} from '@/server/rate/mcp';
import { setOwnProperty } from '@/lib/client-guards';

const FALLBACK_MCP_RATE_LIMIT_POLICY = '60;w=60';
const FALLBACK_MCP_DISCOVERY_LINK_HEADER =
  '</.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/api-catalog>; rel="api-catalog", <https://api.rate.vn/v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", </llms.txt>; rel="alternate"; type="text/plain", </llms-full.txt>; rel="alternate"; type="text/plain"';

function resolveMcpRateLimitPolicy(): string {
  try {
    return typeof MCP_RATE_LIMIT_POLICY === 'string' &&
      MCP_RATE_LIMIT_POLICY.trim().length > 0
      ? MCP_RATE_LIMIT_POLICY
      : FALLBACK_MCP_RATE_LIMIT_POLICY;
  } catch {
    return FALLBACK_MCP_RATE_LIMIT_POLICY;
  }
}

function resolveMcpDiscoveryLinkHeader(): string {
  try {
    return typeof MCP_DISCOVERY_LINK_HEADER === 'string' &&
      MCP_DISCOVERY_LINK_HEADER.trim().length > 0
      ? MCP_DISCOVERY_LINK_HEADER
      : FALLBACK_MCP_DISCOVERY_LINK_HEADER;
  } catch {
    return FALLBACK_MCP_DISCOVERY_LINK_HEADER;
  }
}

const MAX_PROTOCOL_VERSION_LENGTH = 64;
const CONTENT_LENGTH_RE = /^\d+$/;
const WS_OR_CTRL_RE = /[\s\p{Cc}]/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function copyOwnStringHeaders(
  target: Record<string, string>,
  source?: Record<string, string>
): void {
  if (!source) return;
  let keys: string[];
  try {
    keys = Object.keys(source);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!key) continue;
    try {
      if (!Object.hasOwn(source, key)) continue;
      const val = source[key];
      if (typeof val === 'string') {
        setOwnProperty(target, key, val);
      }
    } catch {
      continue;
    }
  }
}

function buildSafeMcpHeaders(
  extra?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {};
  copyOwnStringHeaders(headers, MCP_CORS_HEADERS);
  setOwnProperty(headers, 'Cache-Control', 'no-store');
  setOwnProperty(headers, 'X-Robots-Tag', 'noindex, nofollow');
  setOwnProperty(headers, 'X-Content-Type-Options', 'nosniff');
  setOwnProperty(
    headers,
    'Content-Signal',
    'ai-train=yes, search=yes, ai-input=yes'
  );
  setOwnProperty(headers, 'Link', resolveMcpDiscoveryLinkHeader());
  setOwnProperty(headers, 'RateLimit-Policy', resolveMcpRateLimitPolicy());
  setOwnProperty(headers, DATA_FRESHNESS_HEADER, DATA_FRESHNESS_UNKNOWN);
  copyOwnStringHeaders(headers, extra);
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
      headers: buildSafeMcpHeaders({
        Allow: 'POST, OPTIONS',
      }),
    });
  }
}

async function handleMethodNotAllowed(request?: NextRequest) {
  const readElapsedMs = startMonotonicTimer();
  const userAgent = extractRequestUserAgent(request);
  try {
    const res = buildMcpMethodNotAllowedResponse();
    recordMcpCallMetric({
      method: 'http_method_not_allowed',
      tool: 'none',
      userAgent,
      outcome: 'client_error',
      durationMs: readElapsedMs(),
    });
    return res;
  } catch {
    recordMcpCallMetric({
      method: 'http_method_not_allowed',
      tool: 'none',
      userAgent,
      outcome: 'client_error',
      durationMs: readElapsedMs(),
    });
    return buildFallbackJsonRpcError(
      405,
      -32600,
      'Method Not Allowed: /api/mcp is a stateless Streamable HTTP MCP endpoint. Send JSON-RPC 2.0 requests via POST.',
      {
        Allow: 'POST, OPTIONS',
      }
    );
  }
}

export async function GET(request?: NextRequest) {
  return handleMethodNotAllowed(request);
}

export async function DELETE(request?: NextRequest) {
  return handleMethodNotAllowed(request);
}

export async function PUT(request?: NextRequest) {
  return handleMethodNotAllowed(request);
}

export async function PATCH(request?: NextRequest) {
  return handleMethodNotAllowed(request);
}

export async function POST(request: NextRequest) {
  const readElapsedMs = startMonotonicTimer();
  const headers = safeReadRequestHeaders(request);
  if (!headers) {
    recordMcpCallMetric({
      method: 'invalid_request',
      tool: 'none',
      userAgent: null,
      outcome: 'client_error',
      durationMs: readElapsedMs(),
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
        durationMs: readElapsedMs(),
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
        durationMs: readElapsedMs(),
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
      durationMs: readElapsedMs(),
    });
    return buildFallbackJsonRpcError(500, -32603, 'Internal error');
  }
}
