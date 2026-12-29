import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../..');

const TARGET_ROUTES = [
  {
    name: '.well-known/agent-card.json',
    relFile: 'src/app/.well-known/agent-card.json/route.ts',
    requirePath: '../.well-known/agent-card.json/route',
  },
  {
    name: '.well-known/ai-plugin.json',
    relFile: 'src/app/.well-known/ai-plugin.json/route.ts',
    requirePath: '../.well-known/ai-plugin.json/route',
  },
  {
    name: '.well-known/api-catalog',
    relFile: 'src/app/.well-known/api-catalog/route.ts',
    requirePath: '../.well-known/api-catalog/route',
  },
  {
    name: '.well-known/mcp.json',
    relFile: 'src/app/.well-known/mcp.json/route.ts',
    requirePath: '../.well-known/mcp.json/route',
  },
  {
    name: '.well-known/mcp/server-card.json',
    relFile: 'src/app/.well-known/mcp/server-card.json/route.ts',
    requirePath: '../.well-known/mcp/server-card.json/route',
  },
  {
    name: '.well-known/security.txt',
    relFile: 'src/app/.well-known/security.txt/route.ts',
    requirePath: '../.well-known/security.txt/route',
  },
  {
    name: 'llms.txt',
    relFile: 'src/app/llms.txt/route.ts',
    requirePath: '../llms.txt/route',
  },
  {
    name: 'llms-full.txt',
    relFile: 'src/app/llms-full.txt/route.ts',
    requirePath: '../llms-full.txt/route',
  },
] as const;

const UNSAFE_VARIANTS = [
  '__proto__',
  'constructor',
  'prototype',
  '__PROTO__',
  'Constructor',
  'Prototype',
] as const;

interface DiscoveryRouteModule {
  GET: () => Promise<Response>;
  OPTIONS: () => Promise<Response>;
}

function defineOwnProps(
  entries: ReadonlyArray<readonly [string, unknown]>
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return obj;
}

function withPatchedModules<T>(
  routeRelPath: string,
  mocks: Record<string, unknown>,
  fn: (route: T) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve(routeRelPath);
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (Object.hasOwn(mocks, req)) {
      return mocks[req];
    }
    return origLoad.call(this, req, parent, isMain);
  };

  return (async () => {
    try {
      const isolated = require(routePath) as T;
      await fn(isolated);
    } finally {
      modInternals._load = origLoad;
      if (prevEntry) {
        require.cache[routePath] = prevEntry;
      } else {
        delete require.cache[routePath];
      }
    }
  })();
}

describe('Case-insensitive isUnsafeKey guards in discovery routes (DOS/Rate#6259)', () => {
  it('leaves zero direct UNSAFE_KEYS.has(...) calls outside isUnsafeKey across all 8 discovery routes', () => {
    for (const target of TARGET_ROUTES) {
      const absPath = path.join(webRoot, target.relFile);
      const source = fs.readFileSync(absPath, 'utf8');
      const matches = [...source.matchAll(/UNSAFE_KEYS\.has\(/g)];
      assert.equal(
        matches.length,
        1,
        `${target.relFile}: expected exactly 1 UNSAFE_KEYS.has(...) inside isUnsafeKey, found ${matches.length}`
      );
      assert.match(
        source,
        /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{\s*return\s+UNSAFE_KEYS\.has\(key\.toLowerCase\(\)\);\s*\}/,
        `${target.relFile}: missing canonical case-insensitive isUnsafeKey helper`
      );
      assert.match(
        source,
        /if\s*\(\s*isUnsafeKey\(key\)\s*\|\|\s*!HEADER_NAME_RE\.test\(key\)\s*\)\s*continue;/,
        `${target.relFile}: expected assembleCorsHeaders to guard with isUnsafeKey(key)`
      );
    }
  });

  it('blocks lowercase and mixed-case unsafe CORS header keys in OPTIONS and GET across all 8 discovery routes', async () => {
    const realMcp = require('@/server/rate/mcp') as Record<string, unknown>;
    const unsafeCorsHeaders = defineOwnProps([
      ['Access-Control-Allow-Origin', '*'],
      ['Access-Control-Allow-Methods', 'GET, OPTIONS'],
      ...UNSAFE_VARIANTS.map(
        (variant) => [variant, 'polluted'] as readonly [string, unknown]
      ),
    ]);

    for (const target of TARGET_ROUTES) {
      await withPatchedModules<DiscoveryRouteModule>(
        target.requirePath,
        {
          '@/server/rate/mcp': {
            ...realMcp,
            MCP_DISCOVERY_CORS_HEADERS: unsafeCorsHeaders,
          },
        },
        async (route) => {
          const optionsRes = await route.OPTIONS();
          const getRes = await route.GET();

          assert.equal(
            optionsRes.status,
            204,
            `${target.name} OPTIONS: expected 204`
          );
          assert.equal(getRes.status, 200, `${target.name} GET: expected 200`);

          for (const [method, res] of [
            ['OPTIONS', optionsRes],
            ['GET', getRes],
          ] as const) {
            assert.equal(
              res.headers.get('access-control-allow-origin'),
              '*',
              `${target.name} ${method}: expected safe CORS origin header to pass through`
            );
            assert.equal(
              res.headers.get('access-control-allow-methods'),
              'GET, OPTIONS',
              `${target.name} ${method}: expected safe CORS methods header to pass through`
            );
            assert.equal(
              res.headers.get('x-content-type-options'),
              'nosniff',
              `${target.name} ${method}: expected nosniff header`
            );
            for (const variant of UNSAFE_VARIANTS) {
              assert.equal(
                res.headers.get(variant),
                null,
                `${target.name} ${method}: expected unsafe header ${variant} to be blocked`
              );
              assert.equal(
                res.headers.has(variant.toLowerCase()),
                false,
                `${target.name} ${method}: expected lowercased unsafe header ${variant.toLowerCase()} to be blocked`
              );
            }
          }
        }
      );
    }

    assert.equal(
      Object.hasOwn(Object.prototype, 'polluted'),
      false,
      'Object.prototype must not be polluted'
    );
  });

  it('emits Content-Signal, Access-Control-Expose-Headers, and nosniff on OPTIONS (204) and GET (200) for llms.txt and llms-full.txt (DOS/Rate#6637)', async () => {
    const llmsTargets = TARGET_ROUTES.filter(
      (target) => target.name === 'llms.txt' || target.name === 'llms-full.txt'
    );
    assert.equal(llmsTargets.length, 2, 'expected both llms discovery routes');

    const expectedContentSignal = 'ai-train=yes, search=yes, ai-input=yes';

    for (const target of llmsTargets) {
      const route = require(target.requirePath) as DiscoveryRouteModule;
      const optionsRes = await route.OPTIONS();
      const getRes = await route.GET();

      assert.equal(
        optionsRes.status,
        204,
        `${target.name} OPTIONS: expected 204`
      );
      assert.equal(getRes.status, 200, `${target.name} GET: expected 200`);

      for (const [method, res] of [
        ['OPTIONS', optionsRes],
        ['GET', getRes],
      ] as const) {
        assert.equal(
          res.headers.get('content-signal'),
          expectedContentSignal,
          `${target.name} ${method}: expected Content-Signal header`
        );
        assert.equal(
          res.headers.get('access-control-expose-headers'),
          'Content-Signal',
          `${target.name} ${method}: expected Access-Control-Expose-Headers: Content-Signal`
        );
        assert.equal(
          res.headers.get('x-content-type-options'),
          'nosniff',
          `${target.name} ${method}: expected X-Content-Type-Options: nosniff`
        );
      }

      assert.equal(
        getRes.headers.get('content-type'),
        'text/plain; charset=utf-8',
        `${target.name} GET: expected text/plain Content-Type`
      );
      assert.equal(
        getRes.headers.get('cache-control'),
        'public, s-maxage=3600, stale-while-revalidate=86400',
        `${target.name} GET: expected unchanged Cache-Control`
      );
    }
  });
});
