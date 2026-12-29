import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_DISCOVERY_CORS_HEADERS,
  MCP_SERVER_INFO,
} from '@/server/rate/mcp';
import * as agentCardRoute from '../agent-card.json/route';
import * as aiPluginRoute from '../ai-plugin.json/route';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = join(THIS_DIR, '..', '..', '..', '..');
const APP_DIR = join(WEB_ROOT, 'src', 'app');
const PUBLIC_DIR = join(WEB_ROOT, 'public');

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const TEN_POINT_RE =
  /(?<![\w/.,-])\d+(?:[.,]\d+)?\s?\/\s?10(?:\.0)?(?![\w/])|\bout of 10\b|\b10[- ]point\b/i;
const WORDED_FIVE_STARS_RE = /\/\s*5\s+(?:stars?|sao|hvězd)\b/i;
const LOCALE_PREFIX_URL_RE = /https:\/\/rate\.vn\/(?:vi|en|cs)(?:\/|["'\s]|$)/i;

// Allowed top-level AgentCard discovery properties (excluding A2A RPC
// transport declarations because Rate exposes read-only MCP, OpenAPI,
// and Markdown negotiation in capabilities.extensions rather than A2A task RPC).
const AGENT_CARD_ALLOWED_KEYS = new Set([
  'name',
  'description',
  'url',
  'iconUrl',
  'provider',
  'version',
  'documentationUrl',
  'capabilities',
  'securitySchemes',
  'security',
  'defaultInputModes',
  'defaultOutputModes',
  'skills',
  'supportsAuthenticatedExtendedCard',
  'signatures',
]);

function assertDiscoveryHeaders(
  headers: Headers,
  routeLabel: string,
  expectGetHeaders: boolean
) {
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
  if (expectGetHeaders) {
    assert.equal(
      headers.get('content-type'),
      'application/json; charset=utf-8',
      `${routeLabel} must set UTF-8 JSON Content-Type`
    );
    assert.equal(
      headers.get('cache-control'),
      'public, s-maxage=3600, stale-while-revalidate=86400',
      `${routeLabel} must set shared discovery Cache-Control`
    );
  }
}

function assertCleanDiscoveryJson(serialized: string, routeLabel: string) {
  assert.equal(
    HAS_LONE_SURROGATE_RE.test(serialized),
    false,
    `${routeLabel} must not contain lone UTF-16 surrogates`
  );
  assert.equal(
    TEN_POINT_RE.test(serialized),
    false,
    `${routeLabel} must not mention 10-scale ratings`
  );
  assert.equal(
    WORDED_FIVE_STARS_RE.test(serialized),
    false,
    `${routeLabel} must not use worded "/ 5 stars" notation`
  );
  assert.equal(
    LOCALE_PREFIX_URL_RE.test(serialized),
    false,
    `${routeLabel} must emit cookie-only canonical URLs without locale prefixes`
  );
  assert.equal(
    /[\u2013\u2014]/.test(serialized),
    false,
    `${routeLabel} must not contain em-dash or en-dash characters`
  );
}

function withPollutedObjectPrototype<T>(fn: () => Promise<T>): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  const key = '__polluted_well_known_header__';
  const orig = Object.getOwnPropertyDescriptor(proto, key);
  Object.defineProperty(proto, key, {
    value: 'evil\r\nX-Injected: 1',
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return fn().finally(() => {
    if (orig) {
      Object.defineProperty(proto, key, orig);
    } else {
      delete proto[key];
    }
  });
}

describe('Well-known agent discovery manifests (DOS/Rate#3761)', () => {
  it('exports only valid Next.js route symbols with force-static dynamic mode', () => {
    assert.deepEqual(
      Object.keys(agentCardRoute).sort(),
      ['GET', 'OPTIONS', 'dynamic'],
      'agent-card.json/route.ts must export only GET, OPTIONS, and dynamic'
    );
    assert.equal(agentCardRoute.dynamic, 'force-static');

    assert.deepEqual(
      Object.keys(aiPluginRoute).sort(),
      ['GET', 'OPTIONS', 'dynamic'],
      'ai-plugin.json/route.ts must export only GET, OPTIONS, and dynamic'
    );
    assert.equal(aiPluginRoute.dynamic, 'force-static');
  });

  it('GET /.well-known/agent-card.json returns a read-only Agent Card without unimplemented A2A RPC transport claims', async () => {
    const res = await agentCardRoute.GET();
    assert.equal(res.status, 200);
    assertDiscoveryHeaders(
      res.headers,
      'GET /.well-known/agent-card.json',
      true
    );

    const rawText = await res.text();
    assertCleanDiscoveryJson(rawText, 'GET /.well-known/agent-card.json');

    const card = JSON.parse(rawText) as {
      protocolVersion?: unknown;
      name: string;
      description: string;
      url: string;
      preferredTransport?: unknown;
      additionalInterfaces?: unknown;
      version: string;
      provider: { organization: string; url: string };
      iconUrl: string;
      documentationUrl: string;
      capabilities: {
        streaming: boolean;
        pushNotifications: boolean;
        stateTransitionHistory: boolean;
        extensions: Array<{
          uri: string;
          description: string;
          required: boolean;
          params: Record<string, unknown>;
        }>;
      };
      supportsAuthenticatedExtendedCard: boolean;
      defaultInputModes: string[];
      defaultOutputModes: string[];
      skills: Array<{
        id: string;
        name: string;
        description: string;
        tags: string[];
        examples: string[];
        inputModes: string[];
        outputModes: string[];
      }>;
    };

    for (const topKey of Object.keys(card)) {
      assert.equal(
        AGENT_CARD_ALLOWED_KEYS.has(topKey),
        true,
        `unexpected top-level key "${topKey}" in agent-card.json`
      );
    }

    assert.equal(
      card.protocolVersion,
      undefined,
      'agent-card.json must not declare A2A protocolVersion without A2A RPC routes'
    );
    assert.equal(
      card.preferredTransport,
      undefined,
      'agent-card.json must not advertise unimplemented A2A preferredTransport'
    );
    assert.equal(
      card.additionalInterfaces,
      undefined,
      'agent-card.json must not advertise unimplemented A2A additionalInterfaces'
    );
    assert.equal(card.name, 'Rate');
    assert.ok(card.description.length > 40);
    assert.equal(card.url, CANONICAL_RATE_ORIGIN);
    assert.equal(card.version, MCP_SERVER_INFO.version);
    assert.equal(card.provider.url, CANONICAL_RATE_ORIGIN);
    assert.ok(card.provider.organization.includes('Rate'));
    assert.equal(card.iconUrl, `${CANONICAL_RATE_ORIGIN}/icon.png`);
    assert.ok(
      existsSync(join(APP_DIR, 'icon.png')) ||
        existsSync(join(PUBLIC_DIR, 'icon.png')),
      'iconUrl asset /icon.png must exist in apps/web'
    );
    assert.equal(card.documentationUrl, `${CANONICAL_RATE_ORIGIN}/developers`);

    assert.equal(card.capabilities.streaming, false);
    assert.equal(card.capabilities.pushNotifications, false);
    assert.equal(card.capabilities.stateTransitionHistory, false);
    assert.equal(card.supportsAuthenticatedExtendedCard, false);
    assert.deepEqual(card.defaultInputModes, [
      'text/plain',
      'application/json',
    ]);
    assert.deepEqual(card.defaultOutputModes, [
      'text/markdown',
      'application/json',
    ]);

    const mcpExt = card.capabilities.extensions.find(
      (ext) => ext.uri === `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`
    );
    const openApiExt = card.capabilities.extensions.find(
      (ext) => ext.uri === 'https://api.rate.vn/v1/openapi.json'
    );
    const markdownExt = card.capabilities.extensions.find(
      (ext) => ext.uri === `${CANONICAL_RATE_ORIGIN}/llms.txt`
    );
    const policyExt = card.capabilities.extensions.find(
      (ext) =>
        ext.uri ===
        `${CANONICAL_RATE_ORIGIN}/developers#citation-and-rating-policy`
    );
    assert.ok(mcpExt, 'extensions must advertise MCP');
    assert.equal(mcpExt.required, false);
    assert.equal(mcpExt.params.endpointUrl, 'https://mcp.rate.vn');
    assert.deepEqual(mcpExt.params.compatibleAliases, [
      `${CANONICAL_RATE_ORIGIN}/mcp`,
      `${CANONICAL_RATE_ORIGIN}/api/mcp`,
    ]);
    assert.equal(mcpExt.params.readOnly, true);

    assert.ok(openApiExt, 'extensions must advertise OpenAPI + API catalog');
    assert.equal(openApiExt.params.baseUrl, 'https://api.rate.vn/v1');
    assert.equal(
      openApiExt.params.compatibleBaseUrlAlias,
      `${CANONICAL_RATE_ORIGIN}/api/v1/rate`
    );
    assert.equal(
      openApiExt.params.openApiUrl,
      'https://api.rate.vn/v1/openapi.json'
    );
    assert.equal(
      openApiExt.params.compatibleOpenApiAlias,
      `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`
    );
    assert.equal(
      openApiExt.params.apiCatalogUrl,
      `${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`
    );
    assert.equal(openApiExt.params.readOnly, true);

    assert.ok(markdownExt, 'extensions must advertise Markdown negotiation');
    assert.equal(markdownExt.params.accept, 'text/markdown');
    assert.equal(
      markdownExt.params.llmsFullTxtUrl,
      `${CANONICAL_RATE_ORIGIN}/llms-full.txt`
    );

    assert.ok(policyExt, 'extensions must advertise citation & 5-star policy');
    assert.equal(policyExt.params.readOnly, true);
    assert.equal(policyExt.params.authentication, 'none');
    assert.equal(policyExt.params.displayScale, '5-star');
    assert.equal(policyExt.params.minStars, 0);
    assert.equal(policyExt.params.maxStars, 5);
    assert.equal(policyExt.params.canonicalOrigin, CANONICAL_RATE_ORIGIN);
    assert.equal(policyExt.params.localeRouting, 'cookie-only');

    assert.ok(card.skills.length >= 4, 'agent card must list core skills');
    const skillIds = new Set<string>();
    for (const skill of card.skills) {
      assert.match(skill.id, /^[a-z0-9-]+$/);
      assert.equal(
        skillIds.has(skill.id),
        false,
        `duplicate skill ${skill.id}`
      );
      skillIds.add(skill.id);
      assert.ok(skill.name.length > 0);
      assert.ok(skill.description.length > 20);
      assert.ok(skill.tags.length > 0);
      assert.ok(skill.examples.length > 0);
    }

    const originSkill = card.skills.find(
      (skill) => skill.id === 'verify-product-origin'
    );
    assert.ok(originSkill, 'agent card must advertise verify-product-origin');
    assert.ok(originSkill.description.includes('verify_product_origin'));
    assert.ok(
      originSkill.description.includes(
        'https://api.rate.vn/v1/origin-lookup?code=<gtin>'
      )
    );
    assert.equal(
      originSkill.description.includes('/api/v1/rate/origin-lookup'),
      false,
      'agent-card.json origin-lookup guidance must use canonical api.rate.vn URL'
    );
    assert.match(originSkill.description, /GTIN-8\/12\/13\/14.*only/i);
    assert.ok(originSkill.description.includes(CANONICAL_RATE_ORIGIN));
    assert.ok(originSkill.description.includes('5-star'));
    assert.ok(originSkill.description.includes('Zero-PII'));
    assert.match(
      originSkill.description,
      /GS1 prefix registration country separate from physical manufacturing Country of Origin/i
    );
  });

  it('OPTIONS /.well-known/agent-card.json returns 204 with CORS and nosniff headers', async () => {
    const res = await agentCardRoute.OPTIONS();
    assert.equal(res.status, 204);
    assertDiscoveryHeaders(
      res.headers,
      'OPTIONS /.well-known/agent-card.json',
      false
    );
    assert.equal(await res.text(), '');
  });

  it('GET /.well-known/ai-plugin.json returns a valid OpenAI plugin manifest', async () => {
    const res = await aiPluginRoute.GET();
    assert.equal(res.status, 200);
    assertDiscoveryHeaders(
      res.headers,
      'GET /.well-known/ai-plugin.json',
      true
    );

    const rawText = await res.text();
    assertCleanDiscoveryJson(rawText, 'GET /.well-known/ai-plugin.json');

    const manifest = JSON.parse(rawText) as {
      schema_version: string;
      name_for_human: string;
      name_for_model: string;
      description_for_human: string;
      description_for_model: string;
      auth: { type: string };
      api: { type: string; url: string; is_user_authenticated: boolean };
      logo_url: string;
      contact_email: string;
      legal_info_url: string;
    };

    assert.equal(manifest.schema_version, 'v1');
    assert.equal(manifest.name_for_human, 'Rate');
    assert.ok(manifest.name_for_human.length <= 50);
    assert.equal(manifest.name_for_model, 'rate_vn');
    assert.match(manifest.name_for_model, /^[a-zA-Z0-9_]{1,50}$/);
    assert.ok(
      manifest.description_for_human.length > 10 &&
        manifest.description_for_human.length <= 120
    );
    assert.ok(
      manifest.description_for_model.length > 50 &&
        manifest.description_for_model.length <= 8000
    );
    assert.ok(manifest.description_for_model.includes('5-star'));
    assert.ok(
      manifest.description_for_model.includes(
        `${CANONICAL_RATE_ORIGIN}/developers`
      )
    );
    assert.ok(manifest.description_for_model.includes('https://mcp.rate.vn'));
    assert.ok(
      manifest.description_for_model.includes('https://api.rate.vn/v1')
    );
    assert.ok(
      manifest.description_for_model.includes(`${CANONICAL_RATE_ORIGIN}/mcp`)
    );
    assert.ok(
      manifest.description_for_model.includes(
        `${CANONICAL_RATE_ORIGIN}/api/mcp`
      )
    );
    assert.ok(
      manifest.description_for_model.includes(
        `${CANONICAL_RATE_ORIGIN}/api/v1/rate`
      )
    );
    assert.ok(manifest.description_for_model.includes('verify_product_origin'));
    assert.ok(
      manifest.description_for_model.includes(
        'https://api.rate.vn/v1/origin-lookup?code=<gtin>'
      )
    );
    assert.equal(
      manifest.description_for_model.includes('/api/v1/rate/origin-lookup'),
      false,
      'ai-plugin.json origin-lookup guidance must use canonical api.rate.vn URL'
    );
    assert.match(manifest.description_for_model, /GTIN-8\/12\/13\/14 only/i);
    assert.ok(manifest.description_for_model.includes('Zero-PII'));
    assert.match(
      manifest.description_for_model,
      /GS1 prefix registration country separate from physical manufacturing Country of Origin/i
    );
    assert.deepEqual(manifest.auth, { type: 'none' });
    assert.deepEqual(manifest.api, {
      type: 'openapi',
      url: 'https://api.rate.vn/v1/openapi.json',
      is_user_authenticated: false,
    });
    assert.equal(manifest.logo_url, `${CANONICAL_RATE_ORIGIN}/icon.png`);
    assert.equal(manifest.contact_email, 'security@rate.vn');
    assert.equal(manifest.legal_info_url, `${CANONICAL_RATE_ORIGIN}/terms`);
  });

  it('OPTIONS /.well-known/ai-plugin.json returns 204 with CORS and nosniff headers', async () => {
    const res = await aiPluginRoute.OPTIONS();
    assert.equal(res.status, 204);
    assertDiscoveryHeaders(
      res.headers,
      'OPTIONS /.well-known/ai-plugin.json',
      false
    );
    assert.equal(await res.text(), '');
  });

  it('ignores polluted Object.prototype keys when assembling CORS headers', async () => {
    await withPollutedObjectPrototype(async () => {
      const cardRes = await agentCardRoute.GET();
      assert.equal(cardRes.status, 200);
      assert.equal(cardRes.headers.get('__polluted_well_known_header__'), null);

      const pluginRes = await aiPluginRoute.OPTIONS();
      assert.equal(pluginRes.status, 204);
      assert.equal(
        pluginRes.headers.get('__polluted_well_known_header__'),
        null
      );
    });
  });
});
