import { NextResponse } from 'next/server';
import {
  MCP_CANONICAL_API_V1_BASE_URL,
  MCP_CANONICAL_ENDPOINT_URL,
  MCP_CANONICAL_PAGE_URL,
  MCP_CANONICAL_REMOTES,
  MCP_REGISTRY_MANIFEST_URL,
  MCP_REGISTRY_NAME,
  MCP_REPOSITORY,
  MCP_REPOSITORY_URL,
  MCP_SERVER_CARD_SCHEMA_URL,
  MCP_SERVER_ICONS,
  MCP_SERVER_SHORT_DESCRIPTION,
  MCP_SERVER_TITLE,
  MCP_SERVER_VERSION,
} from '@/lib/mcp-registry-constants';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_DISCOVERY_CORS_HEADERS,
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
  buildRateWellKnownMcpDescriptor,
} from '@/server/rate/mcp';
import {
  DEAL_RADAR_CATEGORY_SLUGS,
  MAX_MCP_COMPLETION_VALUES,
} from '@/server/rate/mcp-completions';

export const dynamic = 'force-static';

const MAX_CONCISE_TOOL_DESCRIPTION_CHARS = 240;

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isUnsafeKey(key: string): boolean {
  return UNSAFE_KEYS.has(key.toLowerCase());
}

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

  // Prefer the first full sentence (allowing dots inside domains like Rate)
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
      : MCP_SERVER_VERSION;
  const description = MCP_SERVER_SHORT_DESCRIPTION;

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
    outputSchema: tool.outputSchema,
  }));
  const resources = Array.isArray(base.resources) ? base.resources : [];
  const resourceTemplates = Array.isArray(base.resourceTemplates)
    ? base.resourceTemplates
    : MCP_RESOURCE_TEMPLATE_DEFINITIONS.map((template) => ({
        uriTemplate: template.uriTemplate,
        name: template.name,
        title: template.title,
        description: template.description,
        mimeType: template.mimeType,
      }));
  const prompts = Array.isArray(base.prompts) ? base.prompts : [];

  return {
    $schema: MCP_SERVER_CARD_SCHEMA_URL,
    version: '1.0',
    protocolVersion,
    supportedProtocolVersions,
    name: MCP_REGISTRY_NAME,
    description,
    serverInfo: {
      name: serverName,
      title: MCP_SERVER_TITLE,
      version: serverVersion,
      description,
      websiteUrl: MCP_CANONICAL_PAGE_URL,
      icons: MCP_SERVER_ICONS.map((icon) => ({
        src: icon.src,
        mimeType: icon.mimeType,
        sizes: [...icon.sizes],
      })),
    },
    repository: {
      url: MCP_REPOSITORY.url,
      source: MCP_REPOSITORY.source,
      id: MCP_REPOSITORY.id,
    },
    transport: {
      type: 'streamable-http',
      endpoint: MCP_CANONICAL_ENDPOINT_URL,
    },
    remotes: MCP_CANONICAL_REMOTES.map((remote) => ({
      type: remote.type,
      transport: remote.type,
      url: remote.url,
    })),
    capabilities: baseCapabilities ?? {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: false },
      completions: {},
    },
    completions: {
      method: 'completion/complete',
      maxValues: MAX_MCP_COMPLETION_VALUES,
      digestDealCategories: DEAL_RADAR_CATEGORY_SLUGS.length,
    },
    authentication: {
      required: false,
      schemes: [],
      type: 'none',
      readOnly: true,
      ...(baseRateLimit ? { rateLimit: baseRateLimit } : {}),
    },
    readOnly: true,
    documentationUrl: MCP_CANONICAL_PAGE_URL,
    links: {
      mcpDocs: MCP_CANONICAL_PAGE_URL,
      developers: `${CANONICAL_RATE_ORIGIN}/developers`,
      llmsTxt: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
      llmsFullTxt: `${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
      openApi: `${MCP_CANONICAL_API_V1_BASE_URL}/openapi.json`,
      openApiAlias: `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
      legacyMcpJson: `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
      apiCatalog: `${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
      aiPlugin: `${CANONICAL_RATE_ORIGIN}/.well-known/ai-plugin.json`,
      agentCard: `${CANONICAL_RATE_ORIGIN}/.well-known/agent-card.json`,
      registryManifest: MCP_REGISTRY_MANIFEST_URL,
      repository: MCP_REPOSITORY_URL,
    },
    tools,
    resources,
    resourceTemplates,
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
