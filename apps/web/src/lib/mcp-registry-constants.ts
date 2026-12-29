/**
 * Canonical Official MCP Registry and SEP-1649 Server Card constants for Rate.
 *
 * Kept free of server-only imports so route handlers, React Server Components,
 * and parity tests share a single source of truth matching root server.json
 * and SEP-1649 server-card.json (descriptions capped at 100 chars).
 */

export const MCP_CANONICAL_RATE_ORIGIN = 'https://rate.vn';
export const MCP_CANONICAL_ENDPOINT_URL = 'https://mcp.rate.vn';
export const MCP_COMPAT_ENDPOINT_URL = `${MCP_CANONICAL_RATE_ORIGIN}/api/mcp`;
export const MCP_CANONICAL_API_ORIGIN = 'https://api.rate.vn';
export const MCP_CANONICAL_API_V1_BASE_URL = `${MCP_CANONICAL_API_ORIGIN}/v1`;
export const MCP_CANONICAL_PAGE_URL = `${MCP_CANONICAL_RATE_ORIGIN}/mcp`;

export const MCP_REGISTRY_NAME = 'io.github.DOS/Rate';
export const MCP_SERVER_TITLE = 'Rate MCP Server';
export const MCP_SERVER_VERSION = '1.1.1';
// Shared <= 100-char description for root server.json and SEP-1649 server-card.json.
export const MCP_SERVER_SHORT_DESCRIPTION =
  'Rate MCP: 22 VN stores, 5-star reviews, zero-PII verify_product_origin & rate://origin/{code}.';

export const MCP_OFFICIAL_SCHEMA_URL =
  'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';
export const MCP_SERVER_CARD_SCHEMA_URL =
  'https://static.modelcontextprotocol.io/schemas/2025-12-11/server-card.schema.json';

export const MCP_REPOSITORY_URL = 'https://github.com/DOS/Rate';
export const MCP_REPOSITORY_SOURCE = 'github';
export const MCP_REPOSITORY_ID = '990381267';
export const MCP_REGISTRY_MANIFEST_URL = `${MCP_REPOSITORY_URL}/blob/main/server.json`;
export const MCP_CLAUDE_DIRECTORY_URL = 'https://claude.ai/directory/rate-vn';
export const MCP_GLAMA_CONNECTOR_URL = `https://glama.ai/mcp/connectors/${MCP_REGISTRY_NAME}`;

export const MCP_SERVER_CARD_URL = `${MCP_CANONICAL_RATE_ORIGIN}/.well-known/mcp/server-card.json`;
export const MCP_LEGACY_WELL_KNOWN_URL = `${MCP_CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`;
export const MCP_OPENAPI_URL = `${MCP_CANONICAL_API_V1_BASE_URL}/openapi.json`;

export const MCP_PAGE_SAME_AS_URLS = [
  MCP_SERVER_CARD_URL,
  MCP_LEGACY_WELL_KNOWN_URL,
  MCP_REGISTRY_MANIFEST_URL,
  MCP_CLAUDE_DIRECTORY_URL,
  MCP_GLAMA_CONNECTOR_URL,
  MCP_REPOSITORY_URL,
] as const;

export const MCP_REPOSITORY = {
  url: MCP_REPOSITORY_URL,
  source: MCP_REPOSITORY_SOURCE,
  id: MCP_REPOSITORY_ID,
} as const;

export const MCP_SERVER_ICONS = [
  {
    src: `${MCP_CANONICAL_RATE_ORIGIN}/img/rate-logo-64.png`,
    mimeType: 'image/png',
    sizes: ['64x64'],
  },
  {
    src: `${MCP_CANONICAL_RATE_ORIGIN}/img/rate-logo-512.png`,
    mimeType: 'image/png',
    sizes: ['512x512'],
  },
] as const;

export const MCP_CANONICAL_REMOTES = [
  {
    type: 'streamable-http',
    url: MCP_CANONICAL_ENDPOINT_URL,
  },
  {
    type: 'streamable-http',
    url: MCP_COMPAT_ENDPOINT_URL,
  },
] as const;
