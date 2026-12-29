import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MCP_CANONICAL_ENDPOINT_URL,
  MCP_CANONICAL_PAGE_URL,
  MCP_CANONICAL_REMOTES,
  MCP_CLAUDE_DIRECTORY_URL,
  MCP_COMPAT_ENDPOINT_URL,
  MCP_GLAMA_CONNECTOR_URL,
  MCP_OFFICIAL_SCHEMA_URL,
  MCP_PAGE_SAME_AS_URLS,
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
  MCP_SERVER_INFO,
  MCP_TOOL_DEFINITIONS,
  buildRateWellKnownMcpDescriptor,
} from '@/server/rate/mcp';
import * as legacyMcpRoute from '../mcp.json/route';
import * as serverCardRoute from '../mcp/server-card.json/route';

Object.assign(globalThis, { AsyncLocalStorage });

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(THIS_DIR, '../../../..');
const REPO_ROOT = path.resolve(WEB_ROOT, '../..');
const PUBLIC_DIR = path.join(WEB_ROOT, 'public');

const OFFICIAL_SCHEMA_URL = MCP_OFFICIAL_SCHEMA_URL;
const GLAMA_SCHEMA_URL = 'https://glama.ai/mcp/schemas/server.json';
const GLAMA_ALLOWED_KEYS = new Set(['$schema', 'maintainers']);
const GITHUB_USERNAME_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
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
  description: string;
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
    outputSchema: Record<string, unknown>;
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

function assertNoExpressionInRunBlocks(yamlText: string, label: string) {
  const lines = yamlText.split('\n');
  let inRunBlock = false;
  let runIndent = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const leadingSpaces = line.length - line.trimStart().length;
    const listRunMatch = /^-\s+run:/.exec(trimmed);
    const keyIndent = listRunMatch
      ? line.indexOf('run:', leadingSpaces)
      : leadingSpaces;

    if (inRunBlock && leadingSpaces <= runIndent) {
      inRunBlock = false;
    }
    if (/^(?:-\s+)?run:\s*(?:[|>][-+]?)?\s*$/.test(trimmed)) {
      inRunBlock = true;
      runIndent = keyIndent;
      continue;
    }
    if (/^(?:-\s+)?run:\s*\S/.test(trimmed)) {
      assert.equal(
        /\$\{\{/.test(trimmed),
        false,
        `${label}: expression interpolated directly in inline run: ${trimmed}`
      );
      inRunBlock = false;
      continue;
    }
    if (inRunBlock) {
      assert.equal(
        /\$\{\{/.test(line),
        false,
        `${label}: expression interpolated directly in run block: ${line}`
      );
    }
  }
}

describe('DOS/Rate#4533, #4538 & #4549 Official MCP Registry server.json, OIDC publish/retire, glama.json & shared constant parity', () => {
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
    assert.equal(parsed.name, MCP_REGISTRY_NAME);
    assert.equal(parsed.name, 'io.github.DOS/Rate');
    assert.match(parsed.name, SERVER_NAME_RE);
    assert.ok(parsed.name.length >= 3 && parsed.name.length <= 200);

    assert.equal(parsed.title, MCP_SERVER_TITLE);
    assert.ok(parsed.title.length >= 1 && parsed.title.length <= 100);

    assert.equal(parsed.description, MCP_SERVER_SHORT_DESCRIPTION);
    assert.ok(
      parsed.description.length >= 1 && parsed.description.length <= 100,
      `server.json description must be 1..100 chars per official schema, got ${parsed.description.length}`
    );
    assert.match(parsed.description, /5-star/i);
    assert.ok(parsed.description.includes('verify_product_origin'));
    assert.ok(parsed.description.includes('rate://origin/{code}'));

    assert.match(parsed.version, SEMVER_RE);
    assert.equal(parsed.version, MCP_SERVER_VERSION);
    assert.equal(parsed.version, MCP_SERVER_INFO.version);
    assert.equal(parsed.websiteUrl, MCP_CANONICAL_PAGE_URL);

    assert.equal(
      parsed.packages,
      undefined,
      'remote-only server.json must not declare fake stdio packages'
    );

    assert.deepEqual(parsed.repository, { ...MCP_REPOSITORY });
    assert.deepEqual(
      parsed.icons,
      MCP_SERVER_ICONS.map((icon) => ({
        src: icon.src,
        mimeType: icon.mimeType,
        sizes: [...icon.sizes],
      }))
    );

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

    assert.deepEqual(
      parsed.remotes,
      MCP_CANONICAL_REMOTES.map((remote) => ({
        type: remote.type,
        url: remote.url,
      }))
    );
  });

  it('legacy /.well-known/mcp.json and buildRateWellKnownMcpDescriptor() share canonical MCP_REGISTRY_NAME with server.json', async () => {
    const { parsed: serverJson } = readServerJson();
    const descriptor = buildRateWellKnownMcpDescriptor();
    assert.equal(
      descriptor.name,
      serverJson.name,
      'buildRateWellKnownMcpDescriptor().name must exactly match server.json name (exact case)'
    );
    assert.equal(descriptor.name, MCP_REGISTRY_NAME);
    assert.equal(descriptor.repositoryUrl, serverJson.repository.url);
    assert.equal(descriptor.repositoryUrl, MCP_REPOSITORY_URL);

    const legacyRes = await legacyMcpRoute.GET();
    assert.equal(legacyRes.status, 200);
    const legacyPayload = (await legacyRes.json()) as {
      name: string;
      repositoryUrl: string;
      serverInfo: { version: string };
    };
    assert.equal(legacyPayload.name, serverJson.name);
    assert.equal(legacyPayload.name, MCP_REGISTRY_NAME);
    assert.equal(legacyPayload.repositoryUrl, serverJson.repository.url);
    assert.equal(legacyPayload.serverInfo.version, serverJson.version);
  });

  it('GET /.well-known/mcp/server-card.json matches server.json and exposes all 21 tools with annotations and inputSchema', async () => {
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

    // 100% parity with root server.json and shared mcp-registry-constants
    assert.equal(card.$schema, MCP_SERVER_CARD_SCHEMA_URL);
    assert.equal(card.name, serverJson.name);
    assert.equal(card.name, MCP_REGISTRY_NAME);
    assert.equal(card.serverInfo.title, serverJson.title);
    assert.equal(card.serverInfo.version, serverJson.version);
    assert.equal(card.serverInfo.version, MCP_SERVER_INFO.version);
    assert.equal(card.description, serverJson.description);
    assert.equal(card.description, card.serverInfo.description);
    assert.equal(card.description, MCP_SERVER_SHORT_DESCRIPTION);
    assert.ok(
      card.description.length >= 1 && card.description.length <= 100,
      `server-card.json description must be 1..100 chars, got ${card.description.length}`
    );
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
      card.links.aiPlugin,
      'https://rate.vn/.well-known/ai-plugin.json'
    );
    assert.equal(
      card.links.agentCard,
      'https://rate.vn/.well-known/agent-card.json'
    );
    assert.equal(card.links.registryManifest, MCP_REGISTRY_MANIFEST_URL);
    assert.ok(
      card.supportedProtocolVersions.includes(card.protocolVersion),
      'supportedProtocolVersions must contain protocolVersion'
    );

    // Full 21-tool parity with MCP_TOOL_DEFINITIONS (Codex P2 from #4502, #5952, #5963)
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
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
      assert.equal(
        actual.description.endsWith('...'),
        false,
        `tool ${actual.name} server-card description should fit cleanly without ellipsis truncation: ${actual.description}`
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
      assert.deepEqual(actual.outputSchema, expected.outputSchema);
      assert.equal(
        actual.outputSchema.type,
        'object',
        `tool ${actual.name} outputSchema must be a JSON Schema object`
      );
    }
  });

  it('README.md and /[locale]/mcp/page.tsx advertise server.json, server-card.json, and all 21 tools cleanly', () => {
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
      'io.github.DOS/Rate',
      MCP_CLAUDE_DIRECTORY_URL,
      MCP_GLAMA_CONNECTOR_URL,
      'verify_product_origin',
      'codex mcp add rate-vn',
      '~/.gemini/settings.json',
      'claude mcp add --transport http rate-vn',
    ]) {
      assert.ok(readmeSrc.includes(token), `README.md must include ${token}`);
    }

    assert.equal(MCP_CANONICAL_ENDPOINT_URL, 'https://mcp.rate.vn');
    assert.equal(MCP_COMPAT_ENDPOINT_URL, 'https://rate.vn/api/mcp');
    assert.equal(
      MCP_REGISTRY_MANIFEST_URL,
      'https://github.com/DOS/Rate/blob/main/server.json'
    );
    assert.equal(
      MCP_CLAUDE_DIRECTORY_URL,
      'https://claude.ai/directory/rate-vn'
    );
    assert.equal(
      MCP_GLAMA_CONNECTOR_URL,
      'https://glama.ai/mcp/connectors/io.github.DOS/Rate'
    );
    const sameAsSet = new Set<string>(MCP_PAGE_SAME_AS_URLS);
    assert.equal(
      sameAsSet.size,
      MCP_PAGE_SAME_AS_URLS.length,
      'MCP_PAGE_SAME_AS_URLS must be deduplicated'
    );
    for (const expectedSameAsUrl of [
      MCP_REGISTRY_MANIFEST_URL,
      MCP_CLAUDE_DIRECTORY_URL,
      MCP_GLAMA_CONNECTOR_URL,
      MCP_REPOSITORY_URL,
    ]) {
      assert.ok(
        sameAsSet.has(expectedSameAsUrl),
        `MCP_PAGE_SAME_AS_URLS must include ${expectedSameAsUrl}`
      );
    }

    for (const token of [
      '@/lib/mcp-registry-constants',
      'MCP_REGISTRY_NAME',
      'MCP_REGISTRY_MANIFEST_URL',
      'MCP_CLAUDE_DIRECTORY_URL',
      'MCP_GLAMA_CONNECTOR_URL',
      'MCP_PAGE_SAME_AS_URLS',
      'MCP_CANONICAL_ENDPOINT_URL',
      'MCP_COMPAT_ENDPOINT_URL',
      'sameAs: [...new Set(MCP_PAGE_SAME_AS_URLS)]',
      'href={CLAUDE_DIRECTORY_URL}',
      'href={GLAMA_CONNECTOR_URL}',
      '/.well-known/mcp/server-card.json',
    ]) {
      assert.ok(
        mcpPageSrc.includes(token),
        `mcp/page.tsx must include ${token}`
      );
    }
  });

  it('root glama.json complies with official Glama MCP server schema', () => {
    const glamaPath = path.join(REPO_ROOT, 'glama.json');
    assert.equal(fs.existsSync(glamaPath), true, 'root glama.json must exist');
    const raw = fs.readFileSync(glamaPath, 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(raw),
      false,
      'glama.json must contain zero em-dashes or en-dashes'
    );

    const parsed = JSON.parse(raw) as {
      $schema?: unknown;
      maintainers?: unknown;
    };
    for (const key of Object.keys(parsed)) {
      assert.equal(
        GLAMA_ALLOWED_KEYS.has(key),
        true,
        `unexpected top-level key "${key}" in glama.json`
      );
    }
    assert.equal(parsed.$schema, GLAMA_SCHEMA_URL);
    assert.ok(
      Array.isArray(parsed.maintainers) && parsed.maintainers.length > 0,
      'glama.json must declare a non-empty maintainers array'
    );
    const seen = new Set<string>();
    for (const handle of parsed.maintainers) {
      assert.equal(typeof handle, 'string');
      assert.match(handle as string, GITHUB_USERNAME_RE);
      assert.equal(
        seen.has(handle as string),
        false,
        `duplicate maintainer handle "${String(handle)}" in glama.json`
      );
      seen.add(handle as string);
    }
    assert.ok(
      seen.has('JOY'),
      'glama.json maintainers must include verified DOS repo owner handle JOY'
    );
  });

  it('.github/workflows/publish-mcp-registry.yml enforces zero-secret GitHub OIDC security guardrails', () => {
    const workflowPath = path.join(
      REPO_ROOT,
      '.github/workflows/publish-mcp-registry.yml'
    );
    assert.equal(
      fs.existsSync(workflowPath),
      true,
      '.github/workflows/publish-mcp-registry.yml must exist'
    );
    const workflow = fs.readFileSync(workflowPath, 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(workflow),
      false,
      'publish-mcp-registry.yml must contain zero em-dashes or en-dashes'
    );

    const clean = workflow.replace(/^\s*#.*$/gm, '');
    const onBlock = clean.split('\npermissions:')[0] ?? '';
    assert.ok(onBlock.includes('workflow_dispatch:'));
    assert.ok(onBlock.includes('dry_run:'));
    assert.ok(onBlock.includes('type: boolean'));
    assert.ok(onBlock.includes('default: false'));
    assert.ok(onBlock.includes('retire_server_name:'));
    assert.ok(onBlock.includes('retire_version:'));
    assert.ok(onBlock.includes('retire_status:'));
    assert.ok(onBlock.includes('type: choice'));
    assert.ok(onBlock.includes('default: deleted'));
    assert.ok(onBlock.includes('- deleted'));
    assert.ok(onBlock.includes('- deprecated'));
    assert.ok(onBlock.includes('retire_message:'));
    assert.ok(onBlock.includes("default: 'Renamed to io.github.DOS/Rate'"));
    assert.equal(
      /\b(?:pull_request|pull_request_target|push)\s*:/.test(onBlock),
      false,
      'publish-mcp-registry.yml must trigger only on workflow_dispatch'
    );

    assert.ok(clean.includes('permissions: {}'));
    assert.ok(clean.includes("if: github.ref == 'refs/heads/main'"));
    assert.ok(clean.includes('id-token: write'));
    assert.ok(clean.includes('contents: read'));
    assert.ok(clean.includes('persist-credentials: false'));
    assert.ok(clean.includes('MCP_EXPECTED_SERVER_NAME: io.github.DOS/Rate'));
    assert.equal(
      clean.includes('MCP_EXPECTED_SERVER_NAME: io.github.DOS/rate-vn'),
      false,
      'publish-mcp-registry.yml must no longer expect legacy io.github.DOS/rate-vn'
    );
    assert.ok(clean.includes('/v0.1/validate'));
    assert.ok(clean.includes('sha256sum -c -'));
    assert.ok(clean.includes('login github-oidc'));
    assert.ok(clean.includes('publish --skip-existing server.json'));
    assert.ok(clean.includes('/v0/servers?search='));

    // Safe optional legacy retirement guardrails (#4549)
    assert.ok(
      clean.includes('RETIRE_SERVER_NAME: ${{ inputs.retire_server_name }}')
    );
    assert.ok(clean.includes('RETIRE_VERSION: ${{ inputs.retire_version }}'));
    assert.ok(clean.includes('RETIRE_STATUS: ${{ inputs.retire_status }}'));
    assert.ok(clean.includes('RETIRE_MESSAGE: ${{ inputs.retire_message }}'));
    assert.ok(
      clean.includes(
        "retire_name_re='^io\\.github\\.DOS/[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$'"
      )
    );
    assert.ok(
      clean.includes(
        "retire_version_re='^[0-9]+\\.[0-9]+\\.[0-9]+([.-][0-9A-Za-z.-]+)?$'"
      )
    );
    assert.ok(
      clean.includes(
        'if [[ "$RETIRE_SERVER_NAME" == "$MCP_EXPECTED_SERVER_NAME" ]] || [[ "$retire_lower" == "$expected_lower" ]]'
      ),
      'retirement step must fail closed against retiring the active canonical server'
    );
    assert.ok(
      clean.includes(
        'if [[ "$RETIRE_STATUS" != "deleted" && "$RETIRE_STATUS" != "deprecated" ]]'
      )
    );
    assert.ok(clean.includes('status_args=(status --status="$RETIRE_STATUS")'));
    assert.ok(
      clean.includes(
        'status_args+=(-- "$RETIRE_SERVER_NAME" "$RETIRE_VERSION")'
      )
    );
    assert.ok(
      clean.includes(
        "if: ${{ inputs.dry_run != true && inputs.retire_server_name != '' }}"
      )
    );

    const verifyIdx = clean.indexOf(
      '- name: Verify live Official MCP Registry listing'
    );
    const retireIdx = clean.indexOf(
      '- name: Retire superseded legacy Official MCP Registry listing'
    );
    assert.ok(
      verifyIdx > 0 && retireIdx > verifyIdx,
      'legacy retirement step must run strictly after verifying the new live listing'
    );

    const cleanupTraps = clean.match(
      /trap 'rm -rf "\$\{HOME\}\/\.config\/mcp-publisher"' EXIT/g
    );
    assert.ok(
      cleanupTraps && cleanupTraps.length >= 2,
      'both OIDC login steps must clean up ~/.config/mcp-publisher on EXIT'
    );

    const usesRefs = [...clean.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map(
      (m) => m[1]!
    );
    assert.ok(
      usesRefs.length > 0,
      'publish-mcp-registry.yml must pin external GitHub Actions'
    );
    for (const ref of usesRefs) {
      if (ref.startsWith('./')) continue;
      assert.match(
        ref,
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/,
        `unpinned GitHub Action reference in publish-mcp-registry.yml: ${ref}`
      );
    }

    assertNoExpressionInRunBlocks(clean, 'publish-mcp-registry.yml');
  });

  it('apps/web/src/server/rate/mcp.ts uses MCP_SUPPORTED_CATEGORY_COUNT instead of hardcoded 38 category-count prose (#6422)', () => {
    const mcpPath = path.join(WEB_ROOT, 'src/server/rate/mcp.ts');
    const mcpSrc = fs.readFileSync(mcpPath, 'utf8');
    assert.ok(
      mcpSrc.includes('${MCP_SUPPORTED_CATEGORY_COUNT}'),
      'mcp.ts must interpolate MCP_SUPPORTED_CATEGORY_COUNT'
    );

    const hardcodedCategoryCountRe =
      /\b38(?:[-\s]+(?:supported|canonical|accepted|rate)\b)+|\b38[-\s]+categor(?:y|ies)\b/i;
    const offendingLines: string[] = [];
    const lines = mcpSrc.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (hardcodedCategoryCountRe.test(line)) {
        offendingLines.push(`line ${i + 1}: ${line.trim()}`);
      }
    }
    assert.deepEqual(
      offendingLines,
      [],
      `mcp.ts must not hardcode "38" category-count prose (use \${MCP_SUPPORTED_CATEGORY_COUNT}):\n${offendingLines.join('\n')}`
    );
  });
});
