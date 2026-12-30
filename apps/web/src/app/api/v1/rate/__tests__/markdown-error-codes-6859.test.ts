import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import * as markdownRoute from '../markdown/route';

Object.assign(globalThis, { AsyncLocalStorage });

const BASE_URL = 'https://rate.vn/api/v1/rate/markdown';

let ipSeq = 1;
function nextIp(): string {
  ipSeq += 1;
  return `198.51.201.${(ipSeq % 200) + 10}`;
}

interface MarkdownStubs {
  deals?: Record<string, unknown>;
  markdownView?: Record<string, unknown>;
}

async function withStubbedMarkdownRoute(
  stubs: MarkdownStubs,
  fn: (route: typeof markdownRoute) => Promise<void>
): Promise<void> {
  const routePath = require.resolve('../markdown/route');
  const realDeals = require('@/server/rate/deals') as Record<string, unknown>;
  const realMarkdownView = require('@/lib/markdown-view') as Record<
    string,
    unknown
  >;

  const previousEntry = require.cache[routePath];
  delete require.cache[routePath];

  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate/deals' && stubs.deals) {
      return { ...realDeals, ...stubs.deals };
    }
    if (req === '@/lib/markdown-view' && stubs.markdownView) {
      return { ...realMarkdownView, ...stubs.markdownView };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const isolated = require(routePath) as typeof markdownRoute;
    await fn(isolated);
  } finally {
    modInternals._load = origLoad;
    if (previousEntry) {
      require.cache[routePath] = previousEntry;
    } else {
      delete require.cache[routePath];
    }
  }
}

describe('GET /api/v1/rate/markdown consistent error codes (#6859)', () => {
  it('returns 400 with code INVALID_QUERY when path query parameter is missing or invalid', async () => {
    const missingPathRes = await markdownRoute.GET(
      new NextRequest(`${BASE_URL}?locale=en`, {
        headers: { 'x-forwarded-for': nextIp() },
      })
    );
    assert.equal(missingPathRes.status, 400);
    assert.deepEqual(await missingPathRes.json(), {
      ok: false,
      code: 'INVALID_QUERY',
      error: 'Invalid or non-negotiable path parameter',
    });

    const invalidPathRes = await markdownRoute.GET(
      new NextRequest(`${BASE_URL}?path=/__proto__`, {
        headers: { 'x-forwarded-for': nextIp() },
      })
    );
    assert.equal(invalidPathRes.status, 400);
    assert.deepEqual(await invalidPathRes.json(), {
      ok: false,
      code: 'INVALID_QUERY',
      error: 'Invalid or non-negotiable path parameter',
    });
  });

  it('returns 400 with code INVALID_QUERY on fallback unhandled path branch', async () => {
    await withStubbedMarkdownRoute(
      {
        markdownView: {
          normalizeDirectMarkdownApiPath: () => '/unhandled/nested/fallback',
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?path=/unhandled/nested/fallback`, {
            headers: { 'x-forwarded-for': nextIp() },
          })
        );
        assert.equal(res.status, 400);
        assert.deepEqual(await res.json(), {
          ok: false,
          code: 'INVALID_QUERY',
          error: 'Invalid or non-negotiable path parameter',
        });
      }
    );
  });

  it('returns 500 with code INTERNAL_ERROR when Deal Radar returns an invalid payload', async () => {
    await withStubbedMarkdownRoute(
      {
        deals: {
          getCrossPlatformDealRadarWithStatus: async () => ({
            radar: null,
          }),
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?path=/deals&locale=en`, {
            headers: { 'x-forwarded-for': nextIp() },
          })
        );
        assert.equal(res.status, 500);
        assert.deepEqual(await res.json(), {
          ok: false,
          code: 'INTERNAL_ERROR',
          error: 'Failed to load deal radar data.',
        });
      }
    );
  });

  it('returns 500 with code INTERNAL_ERROR when Deal Radar throws an unexpected error', async () => {
    await withStubbedMarkdownRoute(
      {
        deals: {
          getCrossPlatformDealRadarWithStatus: async () => {
            throw new Error('synthetic boom');
          },
        },
      },
      async (route) => {
        const res = await route.GET(
          new NextRequest(`${BASE_URL}?path=/deals&locale=en`, {
            headers: { 'x-forwarded-for': nextIp() },
          })
        );
        assert.equal(res.status, 500);
        assert.deepEqual(await res.json(), {
          ok: false,
          code: 'INTERNAL_ERROR',
          error: 'Failed to render Markdown view',
        });
      }
    );
  });
});
