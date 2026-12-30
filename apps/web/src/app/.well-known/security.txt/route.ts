import { NextResponse } from 'next/server';
import { MCP_DISCOVERY_CORS_HEADERS } from '@/server/rate/mcp';

export const dynamic = 'force-static';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_HEADER_VALUE_RE = /^[\x20-\x7e]*$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SECURITY_TXT_EXPIRES_MS = 180 * 86400_000;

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
        PRINTABLE_ASCII_HEADER_VALUE_RE.test(value)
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

function buildSecurityTxtBody(): string {
  const expires = new Date(Date.now() + SECURITY_TXT_EXPIRES_MS).toISOString();
  return [
    'Contact: https://github.com/DOS/Rate/security/advisories/new',
    `Expires: ${expires}`,
    'Preferred-Languages: vi, en',
    'Canonical: https://rate.vn/.well-known/security.txt',
    'Canonical: https://api.rate.vn/.well-known/security.txt',
    'Canonical: https://mcp.rate.vn/.well-known/security.txt',
    'Policy: https://github.com/DOS/Rate/blob/main/SECURITY.md',
    '',
  ].join('\n');
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: assembleCorsHeaders(),
  });
}

export async function GET() {
  const headers = assembleCorsHeaders();
  headers['Content-Type'] = 'text/plain; charset=utf-8';
  headers['Cache-Control'] =
    'public, s-maxage=3600, stale-while-revalidate=86400';

  return new NextResponse(buildSecurityTxtBody(), {
    status: 200,
    headers,
  });
}
