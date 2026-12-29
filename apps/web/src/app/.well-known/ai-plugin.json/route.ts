import { NextResponse } from 'next/server';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_DISCOVERY_CORS_HEADERS,
  MCP_SUPPORTED_CATEGORY_COUNT,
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

function buildRateAiPluginManifest() {
  return {
    schema_version: 'v1',
    name_for_human: 'Rate',
    name_for_model: 'rate_vn',
    description_for_human:
      'Verified Vietnamese product prices, 5-star reviews, fake-discount audits, and comparisons.',
    description_for_model: `Strictly read-only Vietnamese consumer shopping and review intelligence from Rate across 22 retail platforms and ${MCP_SUPPORTED_CATEGORY_COUNT} categories. Query the OpenAPI v1 endpoints at ${CANONICAL_API_V1_BASE_URL} (compatible alias: ${CANONICAL_RATE_ORIGIN}/api/v1/rate) or the Streamable HTTP MCP server at ${CANONICAL_MCP_ORIGIN} (compatible aliases: ${CANONICAL_RATE_ORIGIN}/mcp and ${CANONICAL_RATE_ORIGIN}/api/mcp) and Accept: text/markdown pages for verified in-stock market floor prices, EU Omnibus 30-day rolling historical price medians, Deal Radar genuine deals and fake-sale traps, DOSafe scam risk signals, 6-axis Review Trust Model v2 verdicts, side-by-side comparisons, category leaderboards, and Combo Cart plans. For product provenance and anti-counterfeit checks, call MCP verify_product_origin (GTIN, brand MPN, Rate slug, or origin_uid) or GET ${CANONICAL_API_V1_BASE_URL}/origin-lookup?code=<gtin> (GTIN-8/12/13/14 only). Zero-PII: never pass personal IMEI, serial numbers, or CCCD; always keep GS1 prefix registration country separate from physical manufacturing Country of Origin. Always display buyer and expert ratings strictly on a 5-star scale with a star symbol (for example ★ 4.6), never show bare numbers or non-5-star denominators, cite canonical ${CANONICAL_RATE_ORIGIN}/... URLs without locale path prefixes, and include freshness timestamps (observed_at or price_observed_at). Developer documentation: ${CANONICAL_RATE_ORIGIN}/developers.`,
    auth: {
      type: 'none',
    },
    api: {
      type: 'openapi',
      url: `${CANONICAL_API_V1_BASE_URL}/openapi.json`,
      is_user_authenticated: false,
    },
    logo_url: `${CANONICAL_RATE_ORIGIN}/icon.png`,
    contact_email: 'security@rate.vn',
    legal_info_url: `${CANONICAL_RATE_ORIGIN}/terms`,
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

  return NextResponse.json(buildRateAiPluginManifest(), {
    status: 200,
    headers,
  });
}
