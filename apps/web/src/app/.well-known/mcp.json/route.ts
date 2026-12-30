import { NextResponse } from 'next/server';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_DISCOVERY_CORS_HEADERS,
  buildRateWellKnownMcpDescriptor,
} from '@/server/rate/mcp';

export const dynamic = 'force-static';

const CANONICAL_MCP_ORIGIN = 'https://mcp.rate.vn';
const CANONICAL_API_V1_BASE_URL = 'https://api.rate.vn/v1';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

function assembleCorsHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  if (
    MCP_DISCOVERY_CORS_HEADERS &&
    typeof MCP_DISCOVERY_CORS_HEADERS === 'object'
  ) {
    for (const key of Object.keys(MCP_DISCOVERY_CORS_HEADERS)) {
      if (isUnsafeKey(key) || !HEADER_NAME_RE.test(key)) continue;
      if (
        !Object.prototype.hasOwnProperty.call(MCP_DISCOVERY_CORS_HEADERS, key)
      ) {
        continue;
      }
      const value = (MCP_DISCOVERY_CORS_HEADERS as Record<string, unknown>)[
        key
      ];
      if (
        typeof value === 'string' &&
        !CONTROL_CHAR_RE.test(value) &&
        !HAS_LONE_SURROGATE_RE.test(value)
      ) {
        headers[key] = value;
      }
    }
  }
  headers['Content-Signal'] = 'ai-train=yes, search=yes, ai-input=yes';
  headers['Access-Control-Expose-Headers'] = 'Content-Signal';
  headers['X-Content-Type-Options'] = 'nosniff';
  return headers;
}

function buildPublicWellKnownMcpDescriptor(): Record<string, unknown> {
  const base = buildRateWellKnownMcpDescriptor();
  return {
    ...base,
    url: CANONICAL_MCP_ORIGIN,
    endpoints: {
      mcp: CANONICAL_MCP_ORIGIN,
      aliases: [
        `${CANONICAL_RATE_ORIGIN}/mcp`,
        `${CANONICAL_RATE_ORIGIN}/api/mcp`,
      ],
      transport: 'streamable-http',
    },
    remotes: [
      {
        type: 'streamable-http',
        transport: 'streamable-http',
        url: CANONICAL_MCP_ORIGIN,
      },
      {
        type: 'streamable-http',
        transport: 'streamable-http',
        url: `${CANONICAL_RATE_ORIGIN}/mcp`,
      },
      {
        type: 'streamable-http',
        transport: 'streamable-http',
        url: `${CANONICAL_RATE_ORIGIN}/api/mcp`,
      },
    ],
    openApiUrl: `${CANONICAL_API_V1_BASE_URL}/openapi.json`,
    openApiAliases: [`${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`],
  };
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: assembleCorsHeaders(),
  });
}

export async function GET() {
  const headers = assembleCorsHeaders();
  headers['Content-Type'] = 'application/json; charset=utf-8';
  headers['Cache-Control'] =
    'public, s-maxage=3600, stale-while-revalidate=86400';

  return NextResponse.json(buildPublicWellKnownMcpDescriptor(), {
    status: 200,
    headers,
  });
}
