import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
} from '@/server/rate/agent-telemetry';
import { PUBLIC_API_CORS_HEADERS } from '@/server/rate/api-handler';

type OptionsRoute = {
  OPTIONS: (request: NextRequest) => Response | Promise<Response>;
};

const API_ROOT = join(__dirname, '..');

/** Public REST v1 routes that answer `Access-Control-Allow-Origin: *`. */
const WILDCARD_ROUTES = [
  'ai-digest',
  'buy-or-wait',
  'chains/[slug]/branches',
  'combo-cart',
  'compare',
  'deals',
  'inspect',
  'item-size/[slug]',
  'leaderboard',
  'lookup',
  'markdown',
  'merchants',
  'merchants/[id]',
  'merchants/directory',
  'og',
  'openapi',
  'openapi.json',
  'origin-evidence/[uid]',
  'origin-lookup',
  'products',
  'products/[slug]',
  'stats',
  'versus',
];

function loadRoute(route: string): OptionsRoute {
  return require(join(API_ROOT, route, 'route')) as OptionsRoute;
}

function preflight(route: string): NextRequest {
  return new NextRequest(`https://rate.vn/api/v1/rate/${route}`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://rate.vn' },
  });
}

describe('public REST v1 OPTIONS freshness parity (DOS/Rate#6822)', () => {
  for (const route of WILDCARD_ROUTES) {
    it(`OPTIONS ${route} returns 204 with unknown freshness`, async () => {
      const res = await loadRoute(route).OPTIONS(preflight(route));

      assert.equal(res.status, 204);
      assert.equal(await res.text(), '');
      assert.equal(
        res.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.match(
        res.headers.get('access-control-allow-methods') ?? '',
        /\bOPTIONS\b/
      );
      assert.ok(
        (res.headers.get('access-control-expose-headers') ?? '')
          .split(',')
          .some((name) => name.trim() === DATA_FRESHNESS_HEADER),
        `${route} must expose ${DATA_FRESHNESS_HEADER}`
      );
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    });
  }

  for (const route of ['businesses', 'businesses/[slug]']) {
    it(`OPTIONS ${route} reports unknown freshness only on the 204`, async () => {
      const { OPTIONS } = loadRoute(route);
      const res = await OPTIONS(preflight(route));

      assert.equal(res.status, 204);
      assert.equal(await res.text(), '');
      assert.equal(
        res.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(
        res.headers.get('access-control-allow-origin'),
        'https://rate.vn'
      );
      assert.equal(
        res.headers.get('access-control-expose-headers'),
        DATA_FRESHNESS_HEADER
      );
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), null);

      const denied = await OPTIONS(
        new NextRequest(`https://rate.vn/api/v1/rate/${route}`, {
          method: 'OPTIONS',
          headers: { Origin: 'https://evil.example' },
        })
      );
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get(DATA_FRESHNESS_HEADER), null);
    });
  }

  it('keeps the freshness value out of the shared CORS headers', () => {
    assert.equal(
      Object.keys(PUBLIC_API_CORS_HEADERS).some(
        (key) => key.toLowerCase() === DATA_FRESHNESS_HEADER.toLowerCase()
      ),
      false
    );
  });

  it('covers every GET route whose source uses the public CORS headers', () => {
    // Not public read-only routes: they also take writes or serve per-user data,
    // and are outside the DOS/Rate#6822 list.
    const exempt = new Set([
      'requests',
      'reviews',
      'rewards/summary',
      'watchlist',
    ]);
    const found = readdirSync(API_ROOT, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith(`${sep}route.ts`))
      .filter((file) => {
        const src = readFileSync(join(API_ROOT, file), 'utf8');
        return (
          src.includes('function OPTIONS(') &&
          src.includes('function GET(') &&
          /\bPUBLIC_API_(?:CORS|NOSNIFF)_HEADERS\b/.test(src)
        );
      })
      .map((file) =>
        relative('.', file)
          .split(sep)
          .join('/')
          .replace(/\/route\.ts$/, '')
      )
      .filter((route) => !exempt.has(route));

    assert.ok(found.length > 0);
    assert.deepEqual(
      found.filter((route) => !WILDCARD_ROUTES.includes(route)),
      []
    );
  });
});
