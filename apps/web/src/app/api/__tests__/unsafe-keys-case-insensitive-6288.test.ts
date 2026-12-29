import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { NextRequest } from 'next/server';
import { fileURLToPath } from 'node:url';
import { sanitizeLoneSurrogates } from '@/lib/client-guards';
import type * as CspReportRouteModule from '../csp-report/route';
import type * as LeaderboardRowsRouteModule from '../leaderboard-rows/route';
import type * as ReviewVoteRouteModule from '../reviews/[id]/vote/route';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../..');

const TARGET_FILES = [
  'src/app/api/csp-report/route.ts',
  'src/app/api/leaderboard-rows/route.ts',
  'src/app/api/reviews/[id]/vote/route.ts',
] as const;

const LOWER_UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const MIXED_UNSAFE_KEYS = ['__PROTO__', 'Constructor', 'Prototype'] as const;
const LONE_SURROGATE_UNSAFE_KEYS = [
  '__PRO\uD800TO__',
  'Con\uD800structor',
  'Proto\uDFFFtype',
  '__pro\uDC00to__',
  'cOn\uDBFFStRuCtOr',
] as const;

const EXTRA_LONE_SURROGATE_UNSAFE_KEYS = [
  '__\uD800pro\uDC00to__\uDFFF',
  '__proto__\uD800',
  '\uDC00prototype',
] as const;

const ALL_UNSAFE_VARIANTS = [
  ...LOWER_UNSAFE_KEYS,
  ...MIXED_UNSAFE_KEYS,
  ...LONE_SURROGATE_UNSAFE_KEYS,
] as const;

const REVIEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-628800000001';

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

function assertNoUnsafeOwnKeys(value: unknown, label: string): void {
  assert.ok(
    value !== null && typeof value === 'object',
    `${label}: not object`
  );
  const record = value as Record<string, unknown>;
  for (const variant of ALL_UNSAFE_VARIANTS) {
    assert.equal(
      Object.hasOwn(record, variant),
      false,
      `${label}: unexpected unsafe own key ${JSON.stringify(variant)}`
    );
  }
  assert.equal(
    Object.hasOwn(record, ''),
    false,
    `${label}: unexpected empty own key`
  );
}

function assertObjectPrototypeClean(): void {
  assert.equal(
    Object.hasOwn(Object.prototype, 'polluted'),
    false,
    'Object.prototype must not be polluted'
  );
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

function makeDistinctLoneSurrogateUnsafeKey(index: number): string {
  const surrogateCode = 0xd800 + (index % 0x0400);
  const surrogate = String.fromCharCode(surrogateCode);
  return index % 2 === 0 ? `__PRO${surrogate}TO__` : `Con${surrogate}structor`;
}

function escapeLoneSurrogatesForJson(value: string): string {
  return value.replace(/[\uD800-\uDFFF]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
  });
}

function buildJsonObjectWithRawUnsafeKeys(
  baseEntries: ReadonlyArray<readonly [string, string]>,
  extraUnsafeEntries: ReadonlyArray<readonly [string, string]> = []
): string {
  const allEntries = [
    ...ALL_UNSAFE_VARIANTS.map(
      (variant) =>
        [escapeLoneSurrogatesForJson(variant), '{"polluted":true}'] as const
    ),
    ['\\uD800', '"drop-empty"'] as const,
    ['', '"drop-blank"'] as const,
    ...extraUnsafeEntries,
    ...baseEntries,
  ];
  return `{${allEntries.map(([k, v]) => `"${k}":${v}`).join(',')}}`;
}

describe('Case-insensitive isUnsafeKey guards on 3 skipped web routes (DOS/Rate#6288)', () => {
  it('leaves zero direct UNSAFE_KEYS.has(...) calls outside canonical surrogate-folding isUnsafeKey across all 3 routes', () => {
    for (const relPath of TARGET_FILES) {
      const absPath = path.join(webRoot, relPath);
      const source = fs.readFileSync(absPath, 'utf8');
      const matches = [...source.matchAll(/UNSAFE_KEYS\.has\(/g)];
      assert.equal(
        matches.length,
        2,
        `${relPath}: expected exactly 2 UNSAFE_KEYS.has(...) inside isUnsafeKey, found ${matches.length}`
      );
      assert.match(
        source,
        /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{\s*if\s*\(\s*UNSAFE_KEYS\.has\(key\.toLowerCase\(\)\)\s*\)\s*\{\s*return\s+true;\s*\}\s*const\s+cleaned\s*=\s*sanitizeLoneSurrogates\(key\);\s*return\s+cleaned\s*!==\s*key\s*&&\s*UNSAFE_KEYS\.has\(cleaned\.toLowerCase\(\)\);\s*\}/,
        `${relPath}: missing canonical case-insensitive + surrogate-folding isUnsafeKey helper`
      );
      assert.doesNotMatch(
        source,
        /isUnsafeKey\(\s*sanitizeLoneSurrogates\(/,
        `${relPath}: redundant outer isUnsafeKey(sanitizeLoneSurrogates(...)) call site should rely on folded isUnsafeKey`
      );
    }
  });

  it('folds sanitizeLoneSurrogates inside isUnsafeKey directly on all 3 routes', () => {
    const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);
    const safeVariants = [
      'voteType',
      'csp-report',
      'safe\uD800key',
      '\uD800',
      '',
    ] as const;
    const allUnsafe = [
      ...ALL_UNSAFE_VARIANTS,
      ...EXTRA_LONE_SURROGATE_UNSAFE_KEYS,
    ] as const;

    for (const relPath of TARGET_FILES) {
      const absPath = path.join(webRoot, relPath);
      const source = fs.readFileSync(absPath, 'utf8');
      const fnMatch = source.match(
        /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{[\s\S]*?\n\}/
      );
      assert.ok(fnMatch, `${relPath}: could not locate isUnsafeKey body`);
      const jsBody = fnMatch[0].replace(
        'function isUnsafeKey(key: string): boolean',
        'function isUnsafeKey(key)'
      );
      const isUnsafeKey = vm.runInNewContext(`${jsBody}; isUnsafeKey;`, {
        UNSAFE_KEYS: unsafeKeys,
        sanitizeLoneSurrogates,
      }) as (key: string) => boolean;

      for (const variant of allUnsafe) {
        assert.equal(
          isUnsafeKey(variant),
          true,
          `${relPath}: expected isUnsafeKey(${JSON.stringify(variant)}) to be true`
        );
      }
      for (const variant of safeVariants) {
        assert.equal(
          isUnsafeKey(variant),
          false,
          `${relPath}: expected isUnsafeKey(${JSON.stringify(variant)}) to be false`
        );
      }
    }
  });

  it('csp-report rejects mixed-case and lone-surrogate-wrapped unsafe keys before and after sanitizeLoneSurrogates', async () => {
    const realParser = require('@/lib/csp-report-parser') as Record<
      string,
      unknown
    >;
    let capturedSanitized: unknown = null;

    await withPatchedModules<typeof CspReportRouteModule>(
      '../csp-report/route',
      {
        '@/lib/csp-report-parser': {
          ...realParser,
          parseCspViolations: (parsed: unknown) => {
            capturedSanitized = parsed;
            return [];
          },
        },
      },
      async (route) => {
        const nestedReport = buildJsonObjectWithRawUnsafeKeys([
          ['violated-directive', '"script-src"'],
          ['document-uri', '"https://rate.vn/en"'],
        ]);
        // Pad with more than MAX_JSON_KEYS (64) distinct lone-surrogate-wrapped unsafe keys
        // so we prove safeOwnRecordKeys drops them before counting against the cap.
        const paddingEntries = Array.from(
          { length: 70 },
          (_, i) =>
            [
              escapeLoneSurrogatesForJson(
                makeDistinctLoneSurrogateUnsafeKey(i)
              ),
              `${i}`,
            ] as readonly [string, string]
        );
        const body = buildJsonObjectWithRawUnsafeKeys(
          [['csp-report', nestedReport]],
          paddingEntries
        );
        const req = new Request('https://rate.vn/api/csp-report', {
          method: 'POST',
          headers: { 'content-type': 'application/csp-report' },
          body,
        });
        const res = await route.POST(req);
        assert.equal(res.status, 204);
        assertNoUnsafeOwnKeys(capturedSanitized, 'csp-report root');
        const root = capturedSanitized as Record<string, unknown>;
        assert.ok(
          Object.hasOwn(root, 'csp-report'),
          'csp-report root key must survive after dropping unsafe keys'
        );
        assertNoUnsafeOwnKeys(root['csp-report'], 'csp-report nested');
        const nested = root['csp-report'] as Record<string, unknown>;
        assert.equal(nested['violated-directive'], 'script-src');
        assert.equal(nested['document-uri'], 'https://rate.vn/en');
        assertObjectPrototypeClean();
      }
    );
  });

  it('leaderboard-rows rejects mixed-case and lone-surrogate-wrapped unsafe keys in counts and payload', async () => {
    const realLeaderboardRows =
      require('@/server/rate/leaderboard-rows') as Record<string, unknown>;
    let capturedCounts: unknown = null;

    const unsafeEntries = [
      ...ALL_UNSAFE_VARIANTS.map(
        (variant) => [variant, 999] as readonly [string, unknown]
      ),
      ['\uD800', 123] as const,
      ['', 456] as const,
    ];

    const rawCounts = defineOwnProps([
      ...unsafeEntries,
      ['safe-master-id', 42],
    ]);

    const payloadPadding = Array.from(
      { length: 260 },
      (_, i) =>
        [makeDistinctLoneSurrogateUnsafeKey(i), i] as readonly [string, unknown]
    );

    const rawPayload = defineOwnProps([
      ...unsafeEntries,
      ...payloadPadding,
      ['category', 'headphones'],
      ['nested', defineOwnProps([...unsafeEntries, ['ok', true]])],
    ]);

    await withPatchedModules<typeof LeaderboardRowsRouteModule>(
      '../leaderboard-rows/route',
      {
        '@/server/rate/leaderboard-rows': {
          ...realLeaderboardRows,
          parseLeaderboardCategory: () => 'headphones',
          getLeaderboardCategoryProductsWithStatus: async () => ({
            rows: [],
            degraded: false,
          }),
          getLeaderboardFilteredCountsWithStatus: async () => ({
            counts: rawCounts,
            degraded: false,
          }),
          buildLeaderboardCategoryPayload: (
            _category: unknown,
            _rows: unknown,
            _locale: unknown,
            safeCounts: unknown
          ) => {
            capturedCounts = safeCounts;
            return rawPayload;
          },
        },
      },
      async (route) => {
        const req = new NextRequest(
          'https://rate.vn/api/leaderboard-rows?category=headphones&locale=en'
        );
        const res = await route.GET(req);
        assert.equal(res.status, 200);

        assertNoUnsafeOwnKeys(capturedCounts, 'leaderboard-rows counts');
        assert.equal(
          (capturedCounts as Record<string, unknown>)['safe-master-id'],
          42
        );

        const json = (await res.json()) as Record<string, unknown>;
        assertNoUnsafeOwnKeys(json, 'leaderboard-rows payload');
        assert.equal(
          json.category,
          'headphones',
          'valid payload key must survive after dropping lone-surrogate unsafe keys'
        );
        assertNoUnsafeOwnKeys(json.nested, 'leaderboard-rows payload.nested');
        assert.equal((json.nested as Record<string, unknown>).ok, true);
        assertObjectPrototypeClean();
      }
    );
  });

  it('reviews/[id]/vote rejects mixed-case and lone-surrogate-wrapped unsafe keys in request body and preserves valid fields', async () => {
    const realApiHandler = require('@/server/rate/api-handler') as Record<
      string,
      unknown
    >;
    const realRequestAuth = require('@/server/rate/request-auth') as Record<
      string,
      unknown
    >;
    let capturedBody: unknown = null;

    const unsafeEntries = [
      ...ALL_UNSAFE_VARIANTS.map(
        (variant) => [variant, { polluted: true }] as readonly [string, unknown]
      ),
      ['\uD800', 'drop-empty'] as const,
      ['', 'drop-blank'] as const,
    ];

    // Exceed MAX_BODY_KEYS (100) with distinct lone-surrogate-wrapped unsafe keys before valid voteType
    const paddingEntries = Array.from(
      { length: 110 },
      (_, i) =>
        [makeDistinctLoneSurrogateUnsafeKey(i), i] as readonly [string, unknown]
    );

    const rawBody = defineOwnProps([
      ...unsafeEntries,
      ...paddingEntries,
      ['voteType', 'up'],
      ['nested', defineOwnProps([...unsafeEntries, ['keep', 'yes']])],
    ]);

    const fakeRateClient = {
      from: (table: string) => {
        if (table === 'review_votes') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: null,
                    error: null,
                    status: 200,
                  }),
                }),
              }),
            }),
            upsert: async () => ({ data: null, error: null, status: 201 }),
          };
        }
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: REVIEW_ID,
                  upvotes: 1,
                  downvotes: 0,
                  report_count: 0,
                  helpfulness_weight: 1,
                },
                error: null,
                status: 200,
              }),
            }),
          }),
        };
      },
    };

    const realResolve = realApiHandler.resolveReviewVoteInput as (
      input: unknown
    ) => unknown;

    await withPatchedModules<typeof ReviewVoteRouteModule>(
      '../reviews/[id]/vote/route',
      {
        '@/server/rate/api-handler': {
          ...realApiHandler,
          readBoundedJsonBody: async () => ({
            tooLarge: false,
            value: rawBody,
          }),
          resolveReviewVoteInput: (input: unknown) => {
            capturedBody = input;
            return realResolve(input);
          },
        },
        '@/server/rate/request-auth': {
          ...realRequestAuth,
          authenticateRateRequest: async () => ({
            ok: true,
            userId: '11111111-2222-4333-8444-628800000001',
            user: {
              created_at: '2020-01-01T00:00:00.000Z',
              email_confirmed_at: '2020-01-01T00:00:00.000Z',
              is_anonymous: false,
            },
            rateClient: fakeRateClient,
          }),
        },
      },
      async (route) => {
        const req = new NextRequest(
          `https://rate.vn/api/reviews/${REVIEW_ID}/vote`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }
        );
        const res = await route.POST(req, {
          params: Promise.resolve({ id: REVIEW_ID }),
        });
        assert.equal(res.status, 200);
        assertNoUnsafeOwnKeys(capturedBody, 'review-vote body');
        const body = capturedBody as Record<string, unknown>;
        assert.equal(
          body.voteType,
          'up',
          'voteType must survive after dropping lone-surrogate unsafe keys'
        );
        assertNoUnsafeOwnKeys(body.nested, 'review-vote body.nested');
        assert.equal((body.nested as Record<string, unknown>).keep, 'yes');
        assertObjectPrototypeClean();
      }
    );
  });

  it('reviews/[id]/vote rejects mixed-case and lone-surrogate-wrapped unsafe id keys in route params', async () => {
    const realRequestAuth = require('@/server/rate/request-auth') as Record<
      string,
      unknown
    >;
    let authCalled = false;

    await withPatchedModules<typeof ReviewVoteRouteModule>(
      '../reviews/[id]/vote/route',
      {
        '@/server/rate/request-auth': {
          ...realRequestAuth,
          authenticateRateRequest: async () => {
            authCalled = true;
            return {
              ok: false,
              response: new Response(null, { status: 401 }),
            };
          },
        },
      },
      async (route) => {
        for (const variant of ALL_UNSAFE_VARIANTS) {
          const paramsObj = defineOwnProps([
            [variant, REVIEW_ID],
          ]) as unknown as { id: string };
          const req = new NextRequest(
            `https://rate.vn/api/reviews/${REVIEW_ID}/vote`,
            { method: 'POST' }
          );
          const res = await route.POST(req, {
            params: Promise.resolve(paramsObj),
          });
          assert.equal(res.status, 400);
          assert.equal(authCalled, false);
        }
      }
    );
  });
});
