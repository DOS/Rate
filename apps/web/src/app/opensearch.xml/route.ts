import { NextResponse } from 'next/server';
import { MCP_DISCOVERY_CORS_HEADERS } from '@/server/rate/mcp';

export const dynamic = 'force-static';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

const OPENSEARCH_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">',
  '  <ShortName>Rate</ShortName>',
  '  <Description>Search verified product reviews, prices, and ratings on Rate</Description>',
  '  <InputEncoding>UTF-8</InputEncoding>',
  '  <OutputEncoding>UTF-8</OutputEncoding>',
  '  <Image width="16" height="16" type="image/x-icon">https://rate.vn/favicon.ico</Image>',
  '  <Url type="text/html" method="get" template="https://rate.vn/inspect?q={searchTerms}" />',
  '  <Url type="application/x-suggestions+json" method="get" template="https://rate.vn/api/v1/rate/lookup?q={searchTerms}&amp;format=opensearch" />',
  '  <Url type="application/opensearchdescription+xml" rel="self" template="https://rate.vn/opensearch.xml" />',
  '</OpenSearchDescription>',
  '',
].join('\n');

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
      if (typeof value === 'string' && !/[\r\n\0]/.test(value)) {
        headers[key] = value;
      }
    }
  }
  headers['X-Content-Type-Options'] = 'nosniff';
  return headers;
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: assembleCorsHeaders(),
  });
}

export async function GET() {
  const headers = assembleCorsHeaders();
  headers['Content-Type'] =
    'application/opensearchdescription+xml; charset=utf-8';
  headers['Cache-Control'] =
    'public, s-maxage=3600, stale-while-revalidate=86400';

  return new NextResponse(OPENSEARCH_XML, {
    status: 200,
    headers,
  });
}
