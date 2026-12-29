import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GET as getApiCatalog,
  OPTIONS as optionsApiCatalog,
} from '../../app/.well-known/api-catalog/route';
import {
  GET as getWellKnownMcpJson,
  OPTIONS as optionsWellKnownMcpJson,
} from '../../app/.well-known/mcp.json/route';
import manifest from '../../app/manifest';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_DISCOVERY_CORS_HEADERS,
  buildRateApiCatalogLinkset,
  buildRateWellKnownMcpDescriptor,
} from '../../server/rate/mcp';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(THIS_DIR, '..', '..', '..');
const APP_DIR = join(WEB_ROOT, 'src', 'app');
const PUBLIC_DIR = join(WEB_ROOT, 'public');

function assertCorsAndNosniffHeaders(headers: Headers, routeLabel: string) {
  assert.equal(
    headers.get('x-content-type-options'),
    'nosniff',
    `${routeLabel} must set X-Content-Type-Options: nosniff`
  );
  assert.equal(
    headers.get('content-signal'),
    'ai-train=yes, search=yes, ai-input=yes',
    `${routeLabel} must set Content-Signal`
  );
  assert.equal(
    headers.get('access-control-expose-headers'),
    'Content-Signal',
    `${routeLabel} must expose Content-Signal via Access-Control-Expose-Headers`
  );
  for (const [key, expectedValue] of Object.entries(
    MCP_DISCOVERY_CORS_HEADERS
  )) {
    assert.equal(
      headers.get(key),
      expectedValue,
      `${routeLabel} must set ${key}`
    );
  }
}

async function main() {
  const canonicalOrigin = new URL(CANONICAL_RATE_ORIGIN).origin;

  // 1. manifest() metadata and referenced icon files on disk
  const webManifest = manifest();
  assert.equal(webManifest.name, 'Rate');
  assert.equal(webManifest.short_name, 'Rate');
  assert.equal(
    webManifest.description,
    'Verified product prices, 5-star reviews, scam checks, and side-by-side comparisons across Vietnam.'
  );
  assert.equal(webManifest.start_url, '/');
  assert.equal(webManifest.id, '/');
  assert.equal(webManifest.scope, '/');
  assert.equal(webManifest.display, 'standalone');
  assert.equal(webManifest.background_color, '#0f1113');
  assert.equal(webManifest.theme_color, '#FF2E29');
  assert.equal(webManifest.lang, 'vi');
  assert.deepEqual(webManifest.categories, ['shopping', 'utilities']);
  assert.deepEqual(webManifest.icons, [
    {
      src: '/icon.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: '/apple-icon.png',
      sizes: '180x180',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: '/favicon.ico',
      sizes: '16x16 32x32',
      type: 'image/x-icon',
    },
  ]);

  for (const icon of webManifest.icons ?? []) {
    const filename = icon.src.replace(/^\/+/, '');
    const existsInApp = existsSync(join(APP_DIR, filename));
    const existsInPublic = existsSync(join(PUBLIC_DIR, filename));
    assert.ok(
      existsInApp || existsInPublic,
      `manifest icon ${icon.src} must exist in apps/web/src/app or apps/web/public`
    );
  }

  // 2. /.well-known/api-catalog GET and OPTIONS
  const apiCatalogGetRes = await getApiCatalog();
  assert.equal(apiCatalogGetRes.status, 200);
  assert.equal(
    apiCatalogGetRes.headers.get('content-type'),
    'application/linkset+json; charset=utf-8'
  );
  assert.equal(
    apiCatalogGetRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  assertCorsAndNosniffHeaders(
    apiCatalogGetRes.headers,
    'GET /.well-known/api-catalog'
  );

  const apiCatalogPayload = (await apiCatalogGetRes.json()) as {
    linkset: Array<{
      anchor: string;
      'service-desc'?: Array<{ href: string; type: string }>;
      'service-doc'?: Array<{ href: string; type: string }>;
      status?: Array<{ href: string; type: string }>;
      describedby?: Array<{ href: string; type: string }>;
    }>;
  };
  assert.deepEqual(apiCatalogPayload, buildRateApiCatalogLinkset());
  assert.ok(
    Array.isArray(apiCatalogPayload.linkset) &&
      apiCatalogPayload.linkset.length >= 2,
    'api-catalog linkset must expose REST and MCP anchors'
  );

  const describedByUrls = apiCatalogPayload.linkset.flatMap((entry) =>
    (entry.describedby ?? []).map((item) => new URL(item.href))
  );
  assert.ok(
    describedByUrls.some(
      (url) =>
        url.origin === canonicalOrigin && url.pathname === '/llms-full.txt'
    ),
    'api-catalog linkset must reference /llms-full.txt'
  );

  const anchorUrls = apiCatalogPayload.linkset.map(
    (entry) => new URL(entry.anchor)
  );
  assert.ok(
    anchorUrls.some(
      (url) => url.origin === canonicalOrigin && url.pathname === '/api/mcp'
    ),
    'api-catalog linkset must include /api/mcp anchor'
  );

  const apiCatalogOptionsRes = await optionsApiCatalog();
  assert.equal(apiCatalogOptionsRes.status, 204);
  assert.equal(await apiCatalogOptionsRes.text(), '');
  assertCorsAndNosniffHeaders(
    apiCatalogOptionsRes.headers,
    'OPTIONS /.well-known/api-catalog'
  );

  // 3. /.well-known/mcp.json GET and OPTIONS
  const mcpGetRes = await getWellKnownMcpJson();
  assert.equal(mcpGetRes.status, 200);
  const mcpContentType = mcpGetRes.headers.get('content-type') ?? '';
  assert.equal(
    mcpContentType.split(';')[0]?.trim().toLowerCase(),
    'application/json'
  );
  assert.equal(
    mcpGetRes.headers.get('cache-control'),
    'public, s-maxage=3600, stale-while-revalidate=86400'
  );
  assertCorsAndNosniffHeaders(mcpGetRes.headers, 'GET /.well-known/mcp.json');

  const mcpPayload = (await mcpGetRes.json()) as Record<string, unknown>;
  const baseMcpDescriptor = buildRateWellKnownMcpDescriptor();
  assert.equal(mcpPayload.name, baseMcpDescriptor.name);
  assert.equal(mcpPayload.mcpVersion, baseMcpDescriptor.mcpVersion);
  assert.deepEqual(mcpPayload.tools, baseMcpDescriptor.tools);
  assert.deepEqual(mcpPayload.endpoints, {
    mcp: 'https://mcp.rate.vn',
    aliases: [
      `${CANONICAL_RATE_ORIGIN}/mcp`,
      `${CANONICAL_RATE_ORIGIN}/api/mcp`,
    ],
    transport: 'streamable-http',
  });
  assert.deepEqual(mcpPayload.remotes, [
    {
      type: 'streamable-http',
      transport: 'streamable-http',
      url: 'https://mcp.rate.vn',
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
  ]);
  assert.equal(mcpPayload.openApiUrl, 'https://api.rate.vn/v1/openapi.json');
  assert.deepEqual(mcpPayload.openApiAliases, [
    `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
  ]);

  assert.equal(typeof mcpPayload.llmsFullTxtUrl, 'string');
  const parsedLlmsFullTxt = new URL(mcpPayload.llmsFullTxtUrl as string);
  assert.equal(parsedLlmsFullTxt.origin, canonicalOrigin);
  assert.equal(parsedLlmsFullTxt.pathname, '/llms-full.txt');

  assert.equal(typeof mcpPayload.url, 'string');
  const parsedMcpEndpoint = new URL(mcpPayload.url as string);
  assert.equal(parsedMcpEndpoint.origin, 'https://mcp.rate.vn');
  assert.equal(parsedMcpEndpoint.pathname, '/');

  const mcpOptionsRes = await optionsWellKnownMcpJson();
  assert.equal(mcpOptionsRes.status, 204);
  assert.equal(await mcpOptionsRes.text(), '');
  assertCorsAndNosniffHeaders(
    mcpOptionsRes.headers,
    'OPTIONS /.well-known/mcp.json'
  );

  console.warn('  ✅ manifest-and-well-known suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
