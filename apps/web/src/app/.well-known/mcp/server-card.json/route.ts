import { NextResponse } from 'next/server';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_DISCOVERY_CORS_HEADERS,
  buildRateWellKnownMcpDescriptor,
} from '@/server/rate/mcp';

export const dynamic = 'force-static';

const CANONICAL_MCP_ORIGIN = 'https://mcp.rate.vn';
const CANONICAL_API_V1_BASE_URL = 'https://api.rate.vn/v1';
const SEP_1649_SCHEMA_URL =
  'https://static.modelcontextprotocol.io/schemas/2025-12-11/server-card.schema.json';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assembleCorsHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  if (
    MCP_DISCOVERY_CORS_HEADERS &&
    typeof MCP_DISCOVERY_CORS_HEADERS === 'object'
  ) {
    for (const key of Object.keys(MCP_DISCOVERY_CORS_HEADERS)) {
      if (UNSAFE_KEYS.has(key) || !HEADER_NAME_RE.test(key)) continue;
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

function readOwnRecord(
  obj: Record<string, unknown>,
  key: string
): Record<string, unknown> | null {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return null;
  const val = obj[key];
  if (typeof val !== 'object' || val === null || Array.isArray(val)) {
    return null;
  }
  return val as Record<string, unknown>;
}

function buildMcpServerCard(): Record<string, unknown> {
  const base = buildRateWellKnownMcpDescriptor();
  const baseServerInfo = readOwnRecord(base, 'serverInfo');
  const baseAuth = readOwnRecord(base, 'authentication');
  const baseCapabilities = readOwnRecord(base, 'capabilities');
  const baseRateLimit = baseAuth ? readOwnRecord(baseAuth, 'rateLimit') : null;

  const protocolVersion =
    typeof base.mcpVersion === 'string' && base.mcpVersion.length > 0
      ? base.mcpVersion
      : '2025-03-26';
  const supportedProtocolVersions = Array.isArray(
    base.supportedProtocolVersions
  )
    ? base.supportedProtocolVersions.filter(
        (v): v is string => typeof v === 'string' && v.length > 0
      )
    : [protocolVersion];

  const serverName =
    baseServerInfo && typeof baseServerInfo.name === 'string'
      ? baseServerInfo.name
      : 'rate-vn-mcp';
  const serverVersion =
    baseServerInfo && typeof baseServerInfo.version === 'string'
      ? baseServerInfo.version
      : '1.0.0';
  const description =
    typeof base.description === 'string' && base.description.length > 0
      ? base.description
      : 'Public read-only Streamable HTTP MCP server for Rate.vn verified prices, 5-star reviews, product origin checks, and merchant trust intelligence across Vietnam.';

  const tools = Array.isArray(base.tools) ? base.tools : [];
  const resources = Array.isArray(base.resources) ? base.resources : [];
  const prompts = Array.isArray(base.prompts) ? base.prompts : [];

  return {
    $schema: SEP_1649_SCHEMA_URL,
    version: '1.0',
    protocolVersion,
    supportedProtocolVersions,
    name: typeof base.name === 'string' ? base.name : 'io.github.dos/rate-vn',
    serverInfo: {
      name: serverName,
      title: 'Rate.vn MCP Server',
      version: serverVersion,
      description,
      websiteUrl: `${CANONICAL_RATE_ORIGIN}/mcp`,
    },
    transport: {
      type: 'streamable-http',
      endpoint: CANONICAL_MCP_ORIGIN,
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
        url: `${CANONICAL_RATE_ORIGIN}/api/mcp`,
      },
      {
        type: 'streamable-http',
        transport: 'streamable-http',
        url: `${CANONICAL_RATE_ORIGIN}/mcp`,
      },
    ],
    capabilities: baseCapabilities ?? {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: false },
    },
    authentication: {
      required: false,
      schemes: [],
      type: 'none',
      readOnly: true,
      ...(baseRateLimit ? { rateLimit: baseRateLimit } : {}),
    },
    readOnly: true,
    documentationUrl: `${CANONICAL_RATE_ORIGIN}/mcp`,
    links: {
      mcpDocs: `${CANONICAL_RATE_ORIGIN}/mcp`,
      developers: `${CANONICAL_RATE_ORIGIN}/developers`,
      llmsTxt: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
      llmsFullTxt: `${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
      openApi: `${CANONICAL_API_V1_BASE_URL}/openapi.json`,
      openApiAlias: `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
      legacyMcpJson: `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
      apiCatalog: `${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
      repository: 'https://github.com/DOS/Rate',
    },
    tools,
    resources,
    prompts,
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
    'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400';

  return NextResponse.json(buildMcpServerCard(), {
    status: 200,
    headers,
  });
}
