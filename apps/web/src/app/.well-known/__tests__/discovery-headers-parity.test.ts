import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MCP_DISCOVERY_CORS_HEADERS } from '@/server/rate/mcp';
import * as agentCardRoute from '../agent-card.json/route';
import * as aiPluginRoute from '../ai-plugin.json/route';
import * as apiCatalogRoute from '../api-catalog/route';
import * as mcpRoute from '../mcp.json/route';
import * as mcpServerCardRoute from '../mcp/server-card.json/route';
import * as securityTxtRoute from '../security.txt/route';

const DISCOVERY_ROUTES = [
  {
    name: '/.well-known/mcp.json',
    route: mcpRoute,
    expectedContentType: 'application/json; charset=utf-8',
  },
  {
    name: '/.well-known/api-catalog',
    route: apiCatalogRoute,
    expectedContentType: 'application/linkset+json; charset=utf-8',
  },
  {
    name: '/.well-known/mcp/server-card.json',
    route: mcpServerCardRoute,
    expectedContentType: 'application/json; charset=utf-8',
  },
  {
    name: '/.well-known/security.txt',
    route: securityTxtRoute,
    expectedContentType: 'text/plain; charset=utf-8',
  },
  {
    name: '/.well-known/agent-card.json',
    route: agentCardRoute,
    expectedContentType: 'application/json; charset=utf-8',
  },
  {
    name: '/.well-known/ai-plugin.json',
    route: aiPluginRoute,
    expectedContentType: 'application/json; charset=utf-8',
  },
] as const;

const INVALID_HEADER_CASES: Array<{ key: string; value: string }> = [
  { key: 'X-Test-Cr', value: 'bad\rvalue' },
  { key: 'X-Test-Lf', value: 'bad\nvalue' },
  { key: 'X-Test-Nul', value: 'bad\0value' },
  { key: 'X-Test-Tab', value: 'bad\tvalue' },
  { key: 'X-Test-Esc', value: 'bad\x1bvalue' },
  { key: 'X-Test-Us', value: 'bad\u001fvalue' },
  { key: 'X-Test-Del', value: 'bad\u007fvalue' },
  { key: 'X-Test-C1', value: 'bad\u0085value' },
  { key: 'X-Test-High-Surrogate', value: 'bad\uD800value' },
  { key: 'X-Test-Low-Surrogate', value: 'bad\uDC00value' },
  { key: 'X-Test-Emoji', value: 'bad\u{1F600}value' },
  { key: 'X-Test-Accented', value: 'caf\u00e9' },
  { key: 'X-Test-Vietnamese', value: 'vi\u1ec7t' },
  { key: 'X-Test-Line-Sep', value: 'bad\u2028value' },
  { key: 'X-Test-Para-Sep', value: 'bad\u2029value' },
  { key: 'X-Test-Nbsp', value: 'bad\u00a0value' },
];

async function withInjectedCorsHeaders<T>(
  entries: Record<string, string>,
  fn: () => Promise<T>
): Promise<T> {
  const keys = Object.keys(entries);
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    previous.set(
      key,
      Object.getOwnPropertyDescriptor(MCP_DISCOVERY_CORS_HEADERS, key)
    );
    MCP_DISCOVERY_CORS_HEADERS[key] = entries[key]!;
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const desc = previous.get(key);
      if (desc) {
        Object.defineProperty(MCP_DISCOVERY_CORS_HEADERS, key, desc);
      } else {
        delete MCP_DISCOVERY_CORS_HEADERS[key];
      }
    }
  }
}

describe('Well-known discovery header parity (DOS/Rate#6749)', () => {
  it('returns explicit UTF-8 Content-Type and static security/CORS headers on all 6 routes', async () => {
    for (const { name, route, expectedContentType } of DISCOVERY_ROUTES) {
      assert.equal(
        route.dynamic,
        'force-static',
        `${name} must stay force-static`
      );
      assert.deepEqual(
        Object.keys(route).sort(),
        ['GET', 'OPTIONS', 'dynamic'],
        `${name} must export only GET, OPTIONS, and dynamic`
      );

      const getRes = await route.GET();
      assert.equal(getRes.status, 200, `${name} GET must return 200`);
      assert.equal(
        getRes.headers.get('content-type'),
        expectedContentType,
        `${name} GET must return ${expectedContentType}`
      );
      assert.equal(
        getRes.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes',
        `${name} GET must preserve Content-Signal`
      );
      assert.equal(
        getRes.headers.get('access-control-expose-headers'),
        'Content-Signal',
        `${name} GET must preserve Access-Control-Expose-Headers`
      );
      assert.equal(
        getRes.headers.get('x-content-type-options'),
        'nosniff',
        `${name} GET must preserve X-Content-Type-Options`
      );

      const optRes = await route.OPTIONS();
      assert.equal(optRes.status, 204, `${name} OPTIONS must return 204`);
      assert.equal(
        optRes.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes',
        `${name} OPTIONS must preserve Content-Signal`
      );
      assert.equal(
        optRes.headers.get('access-control-expose-headers'),
        'Content-Signal',
        `${name} OPTIONS must preserve Access-Control-Expose-Headers`
      );
      assert.equal(
        optRes.headers.get('x-content-type-options'),
        'nosniff',
        `${name} OPTIONS must preserve X-Content-Type-Options`
      );
    }
  });

  it('restricts CORS header values to printable ASCII on all 6 routes (DOS/Rate#6776)', async () => {
    const injected: Record<string, string> = {
      'X-Test-Safe': 'ok-value',
      'X-Test-Ascii-Bounds': 'GET, OPTIONS; q=0.9 ~!@#$%^&*()_+',
      'X-Test-Empty': '',
    };
    for (const { key, value } of INVALID_HEADER_CASES) {
      injected[key] = value;
    }

    await withInjectedCorsHeaders(injected, async () => {
      for (const { name, route } of DISCOVERY_ROUTES) {
        for (const method of ['GET', 'OPTIONS'] as const) {
          const res = await route[method]();
          assert.equal(
            res.headers.get('x-test-safe'),
            'ok-value',
            `${name} ${method} must copy valid printable ASCII header values`
          );
          assert.equal(
            res.headers.get('x-test-ascii-bounds'),
            'GET, OPTIONS; q=0.9 ~!@#$%^&*()_+',
            `${name} ${method} must preserve printable ASCII boundary characters (0x20-0x7e)`
          );
          assert.equal(
            res.headers.get('x-test-empty'),
            '',
            `${name} ${method} must preserve empty ASCII header values`
          );
          for (const { key } of INVALID_HEADER_CASES) {
            assert.equal(
              res.headers.get(key),
              null,
              `${name} ${method} must drop ${key}`
            );
          }
        }
      }
    });
  });
});
