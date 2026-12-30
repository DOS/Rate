import { NextResponse } from 'next/server';
import {
  MCP_DISCOVERY_CORS_HEADERS,
  buildRateLlmsFullTxt,
} from '@/server/rate/mcp';

export const dynamic = 'force-static';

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

function assembleDiscoveryHeaders(): Record<string, string> {
  const headers = assembleCorsHeaders();
  headers['Content-Type'] = 'text/plain; charset=utf-8';
  headers['Cache-Control'] =
    'public, s-maxage=3600, stale-while-revalidate=86400';
  return headers;
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: assembleCorsHeaders(),
  });
}

function buildErrorResponse(): NextResponse {
  return new NextResponse(
    'Service Unavailable: failed to generate llms-full.txt\n',
    {
      status: 503,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex',
      },
    }
  );
}

export async function GET() {
  try {
    const body = buildRateLlmsFullTxt();
    if (typeof body !== 'string' || body.trim().length === 0) {
      return buildErrorResponse();
    }
    return new NextResponse(body, {
      status: 200,
      headers: assembleDiscoveryHeaders(),
    });
  } catch {
    return buildErrorResponse();
  }
}
