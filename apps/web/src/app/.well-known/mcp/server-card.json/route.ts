import { NextResponse } from 'next/server';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_DISCOVERY_CORS_HEADERS,
  MCP_TOOL_DEFINITIONS,
  buildRateWellKnownMcpDescriptor,
} from '@/server/rate/mcp';

export const dynamic = 'force-static';

const CANONICAL_MCP_ORIGIN = 'https://mcp.rate.vn';
const CANONICAL_API_V1_BASE_URL = 'https://api.rate.vn/v1';
const CANONICAL_REGISTRY_NAME = 'io.github.DOS/rate-vn';
const CANONICAL_REPOSITORY_URL = 'https://github.com/DOS/Rate';
const CANONICAL_REPOSITORY_ID = '990381267';
const CANONICAL_SERVER_JSON_URL =
  'https://github.com/DOS/Rate/blob/main/server.json';
const SEP_1649_SCHEMA_URL =
  'https://static.modelcontextprotocol.io/schemas/2025-12-11/server-card.schema.json';
const MAX_CONCISE_TOOL_DESCRIPTION_CHARS = 240;

const CANONICAL_SERVER_ICONS = [
  {
    src: `${CANONICAL_RATE_ORIGIN}/img/rate-logo-64.png`,
    mimeType: 'image/png',
    sizes: ['64x64'],
  },
  {
    src: `${CANONICAL_RATE_ORIGIN}/img/rate-logo-512.png`,
    mimeType: 'image/png',
    sizes: ['512x512'],
  },
] as const;

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function toConciseToolDescription(raw: string): string {
  const normalized = raw
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= MAX_CONCISE_TOOL_DESCRIPTION_CHARS) {
    return normalized;
  }

  // Drop long parenthetical enumerations before sentence extraction so
  // category lists do not swallow the core action summary.
  const compact = normalized
    .replace(/\s*\([^()]{32,}\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (compact.length <= MAX_CONCISE_TOOL_DESCRIPTION_CHARS) {
    return compact;
  }

  // Prefer the first full sentence (allowing dots inside domains like Rate.vn)
  // when it fits cleanly within the concise description budget.
  const firstSentenceMatch = /^.+?[.?!](?=\s|$)/.exec(compact);
  if (
    firstSentenceMatch &&
    firstSentenceMatch[0].length >= 40 &&
    firstSentenceMatch[0].length <= MAX_CONCISE_TOOL_DESCRIPTION_CHARS
  ) {
    return firstSentenceMatch[0];
  }

  const maxContentLen = MAX_CONCISE_TOOL_DESCRIPTION_CHARS - 3;
  const slice = compact.slice(0, maxContentLen);
  const lastSpace = slice.lastIndexOf(' ');
  const trimmed = (lastSpace > 80 ? slice.slice(0, lastSpace) : slice).replace(
    /[,;:\-([/\s]+$/,
    ''
  );
  return `${trimmed}...`;
}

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
      : 'rate-vn-shopping-mcp';
  const serverVersion =
    baseServerInfo && typeof baseServerInfo.version === 'string'
      ? baseServerInfo.version
      : '1.1.0';
  const description =
    'Public read-only MCP for Vietnam prices across 22 stores, 5-star reviews, and merchant trust.';

  const tools = MCP_TOOL_DEFINITIONS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: toConciseToolDescription(tool.description),
    readOnly: true,
    annotations: {
      title: tool.annotations.title,
      readOnlyHint: tool.annotations.readOnlyHint,
      destructiveHint: tool.annotations.destructiveHint,
      idempotentHint: tool.annotations.idempotentHint,
      openWorldHint: tool.annotations.openWorldHint,
    },
    inputSchema: tool.inputSchema,
  }));
  const resources = Array.isArray(base.resources) ? base.resources : [];
  const prompts = Array.isArray(base.prompts) ? base.prompts : [];

  return {
    $schema: SEP_1649_SCHEMA_URL,
    version: '1.0',
    protocolVersion,
    supportedProtocolVersions,
    name: CANONICAL_REGISTRY_NAME,
    serverInfo: {
      name: serverName,
      title: 'Rate.vn MCP Server',
      version: serverVersion,
      description,
      websiteUrl: `${CANONICAL_RATE_ORIGIN}/mcp`,
      icons: CANONICAL_SERVER_ICONS.map((icon) => ({
        src: icon.src,
        mimeType: icon.mimeType,
        sizes: [...icon.sizes],
      })),
    },
    repository: {
      url: CANONICAL_REPOSITORY_URL,
      source: 'github',
      id: CANONICAL_REPOSITORY_ID,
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
      registryManifest: CANONICAL_SERVER_JSON_URL,
      repository: CANONICAL_REPOSITORY_URL,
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
