import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MCP_SERVER_INFO, MCP_TOOL_DEFINITIONS } from '@/server/rate/mcp';
import * as serverCardRoute from '../mcp/server-card.json/route';

Object.assign(globalThis, { AsyncLocalStorage });

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(THIS_DIR, '../../../..');
const REPO_ROOT = path.resolve(WEB_ROOT, '../..');
const PUBLIC_DIR = path.join(WEB_ROOT, 'public');

const OFFICIAL_SCHEMA_URL =
  'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';
const SERVER_DETAIL_ALLOWED_KEYS = new Set([
  '$schema',
  '_meta',
  'description',
  'icons',
  'name',
  'packages',
  'remotes',
  'repository',
  'title',
  'version',
  'websiteUrl',
]);
const ALLOWED_ICON_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/svg+xml',
  'image/webp',
]);
const SERVER_NAME_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9.-]*[a-zA-Z0-9]\/[a-zA-Z0-9][a-zA-Z0-9._-]*[a-zA-Z0-9]$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ICON_SIZE_RE = /^(?:\d+x\d+|any)$/;
const TEN_POINT_RE =
  /(?<![\w/.,-])\d+(?:[.,]\d+)?\s?\/\s?10(?:\.0)?(?![\w/])|\bout of 10\b|\b10[- ]point\b/i;

interface ServerJsonManifest {
  $schema: string;
  name: string;
  title: string;
  description: string;
  version: string;
  websiteUrl: string;
  icons: Array<{
    src: string;
    mimeType?: string;
    sizes?: string[];
    theme?: 'light' | 'dark';
  }>;
  repository: {
    url: string;
    source: string;
    id?: string;
    subfolder?: string;
  };
  remotes: Array<{
    type: string;
    url: string;
  }>;
  packages?: unknown[];
}

interface ServerCardResponse {
  $schema: string;
  version: string;
  protocolVersion: string;
  supportedProtocolVersions: string[];
  name: string;
  serverInfo: {
    name: string;
    title: string;
    version: string;
    description: string;
    websiteUrl: string;
    icons: Array<{
      src: string;
      mimeType: string;
      sizes: string[];
    }>;
  };
  repository: {
    url: string;
    source: string;
    id: string;
  };
  transport: {
    type: string;
    endpoint: string;
  };
  remotes: Array<{
    type: string;
    transport: string;
    url: string;
  }>;
  authentication: {
    required: boolean;
    schemes: string[];
    type: string;
    readOnly: boolean;
  };
  readOnly: boolean;
  documentationUrl: string;
  links: Record<string, string>;
  tools: Array<{
    name: string;
    title: string;
    description: string;
    readOnly: boolean;
    annotations: {
      title: string;
      readOnlyHint: boolean;
      destructiveHint: boolean;
      idempotentHint: boolean;
      openWorldHint: boolean;
    };
    inputSchema: Record<string, unknown>;
  }>;
}

function readServerJson(): { raw: string; parsed: ServerJsonManifest } {
  const serverJsonPath = path.join(REPO_ROOT, 'server.json');
  assert.equal(
    fs.existsSync(serverJsonPath),
    true,
    'root server.json must exist'
  );
  const raw = fs.readFileSync(serverJsonPath, 'utf8');
  return { raw, parsed: JSON.parse(raw) as ServerJsonManifest };
}

describe('DOS/Rate#4533 Official MCP Registry server.json & SEP-1649 server-card parity', () => {
  it('root server.json strictly complies with Official MCP Registry 2025-12-11 schema', () => {
    const { raw, parsed } = readServerJson();

    assert.equal(
      /[\u2013\u2014]/.test(raw),
      false,
      'server.json must contain zero em-dashes or en-dashes'
    );
    assert.equal(
      TEN_POINT_RE.test(raw),
      false,
      'server.json must never reference 10-scale ratings'
    );
    assert.ok(
      Buffer.byteLength(JSON.stringify(parsed), 'utf8') <= 131_072,
      'compact server.json must stay within the 128 KiB Official MCP Registry limit'
    );

    for (const key of Object.keys(parsed)) {
      assert.equal(
        SERVER_DETAIL_ALLOWED_KEYS.has(key),
        true,
        `unexpected top-level key "${key}" in server.json`
      );
    }

    assert.equal(parsed.$schema, OFFICIAL_SCHEMA_URL);
    assert.equal(parsed.name, 'io.github.DOS/rate-vn');
    assert.match(parsed.name, SERVER_NAME_RE);
    assert.ok(parsed.name.length >= 3 && parsed.name.length <= 200);

    assert.equal(parsed.title, 'Rate.vn MCP Server');
    assert.ok(parsed.title.length >= 1 && parsed.title.length <= 100);

    assert.ok(
      parsed.description.length >= 1 && parsed.description.length <= 100,
      `server.json description must be 1..100 chars per official schema, got ${parsed.description.length}`
    );
    assert.match(parsed.description, /5-star/i);

    assert.match(parsed.version, SEMVER_RE);
    assert.equal(parsed.version, MCP_SERVER_INFO.version);
    assert.equal(parsed.websiteUrl, 'https://rate.vn/mcp');

    assert.equal(
      parsed.packages,
      undefined,
      'remote-only server.json must not declare fake stdio packages'
    );

    assert.deepEqual(parsed.repository, {
      url: 'https://github.com/DOS/Rate',
      source: 'github',
      id: '990381267',
    });

    assert.ok(
      Array.isArray(parsed.icons) && parsed.icons.length >= 2,
      'server.json must provide sized PNG icons'
    );
    for (const icon of parsed.icons) {
      assert.ok(
        icon.src.startsWith('https://rate.vn/img/') && icon.src.length <= 255,
        `icon src must be an HTTPS rate.vn asset <= 255 chars: ${icon.src}`
      );
      assert.ok(
        icon.mimeType && ALLOWED_ICON_MIME_TYPES.has(icon.mimeType),
        `icon mimeType must be allowed: ${String(icon.mimeType)}`
      );
      assert.ok(
        Array.isArray(icon.sizes) && icon.sizes.length > 0,
        'icon must declare sizes'
      );
      for (const size of icon.sizes) {
        assert.match(size, ICON_SIZE_RE);
      }
      const relativePublicPath = new URL(icon.src).pathname.replace(/^\/+/, '');
      assert.equal(
        fs.existsSync(path.join(PUBLIC_DIR, relativePublicPath)),
        true,
        `icon asset must exist under apps/web/public: ${relativePublicPath}`
      );
    }

    assert.deepEqual(parsed.remotes, [
      { type: 'streamable-http', url: 'https://mcp.rate.vn' },
      { type: 'streamable-http', url: 'https://rate.vn/api/mcp' },
    ]);
  });

  it('GET /.well-known/mcp/server-card.json matches server.json and exposes all 19 tools with annotations and inputSchema', async () => {
    const { parsed: serverJson } = readServerJson();
    const res = await serverCardRoute.GET();
    assert.equal(res.status, 200);

    const rawText = await res.text();
    const byteLength = Buffer.byteLength(rawText, 'utf8');
    assert.ok(
      byteLength < 128 * 1024,
      `server-card.json payload must remain reasonable (< 128 KiB), got ${byteLength} bytes`
    );
    assert.equal(
      /[\u2013\u2014]/.test(rawText),
      false,
      'server-card.json must contain zero em-dashes or en-dashes'
    );
    assert.equal(
      TEN_POINT_RE.test(rawText),
      false,
      'server-card.json must never reference 10-scale ratings'
    );

    const card = JSON.parse(rawText) as ServerCardResponse;

    // 100% parity with root server.json
    assert.equal(card.name, serverJson.name);
    assert.equal(card.serverInfo.title, serverJson.title);
    assert.equal(card.serverInfo.version, serverJson.version);
    assert.equal(card.serverInfo.version, MCP_SERVER_INFO.version);
    assert.equal(card.serverInfo.description, serverJson.description);
    assert.equal(card.serverInfo.websiteUrl, serverJson.websiteUrl);
    assert.deepEqual(card.serverInfo.icons, serverJson.icons);
    assert.deepEqual(card.repository, serverJson.repository);
    assert.deepEqual(
      card.remotes.map((r) => ({ type: r.type, url: r.url })),
      serverJson.remotes
    );
    assert.equal(card.links.repository, serverJson.repository.url);
    assert.equal(card.links.mcpDocs, serverJson.websiteUrl);
    assert.equal(
      card.links.registryManifest,
      'https://github.com/DOS/Rate/blob/main/server.json'
    );
    assert.ok(
      card.supportedProtocolVersions.includes(card.protocolVersion),
      'supportedProtocolVersions must contain protocolVersion'
    );

    // Full 19-tool parity with MCP_TOOL_DEFINITIONS (Codex P2 from #4502)
    assert.equal(MCP_TOOL_DEFINITIONS.length, 19);
    assert.equal(card.tools.length, MCP_TOOL_DEFINITIONS.length);

    for (let i = 0; i < MCP_TOOL_DEFINITIONS.length; i += 1) {
      const expected = MCP_TOOL_DEFINITIONS[i]!;
      const actual = card.tools[i]!;
      assert.equal(actual.name, expected.name);
      assert.equal(actual.title, expected.title);
      assert.equal(actual.readOnly, true);
      assert.ok(
        actual.description.length >= 20 && actual.description.length <= 240,
        `tool ${actual.name} description must be concise (20..240 chars), got ${actual.description.length}`
      );
      assert.deepEqual(actual.annotations, {
        title: expected.annotations.title,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      assert.deepEqual(actual.inputSchema, expected.inputSchema);
      assert.equal(
        actual.inputSchema.type,
        'object',
        `tool ${actual.name} inputSchema must be a JSON Schema object`
      );
    }
  });

  it('README.md and /[locale]/mcp/page.tsx advertise server.json, server-card.json, and all 19 tools cleanly', () => {
    const readmeSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'README.md'),
      'utf8'
    );
    const mcpPageSrc = fs.readFileSync(
      path.join(WEB_ROOT, 'src/app/[locale]/mcp/page.tsx'),
      'utf8'
    );

    for (const [label, src] of [
      ['README.md', readmeSrc],
      ['mcp/page.tsx', mcpPageSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]/.test(src),
        false,
        `${label} must contain zero em-dashes or en-dashes`
      );
      assert.equal(
        TEN_POINT_RE.test(src),
        false,
        `${label} must never render 10-scale ratings`
      );
    }

    for (const token of [
      'https://mcp.rate.vn',
      'https://rate.vn/mcp',
      'server.json',
      '/.well-known/mcp/server-card.json',
      'io.github.DOS/rate-vn',
      'verify_product_origin',
      'codex mcp add rate-vn',
      '~/.gemini/settings.json',
      'claude mcp add --transport http rate-vn',
    ]) {
      assert.ok(readmeSrc.includes(token), `README.md must include ${token}`);
    }

    for (const token of [
      '/.well-known/mcp/server-card.json',
      'https://github.com/DOS/Rate/blob/main/server.json',
    ]) {
      assert.ok(
        mcpPageSrc.includes(token),
        `mcp/page.tsx must include ${token}`
      );
    }
  });
});
