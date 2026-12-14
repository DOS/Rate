/**
 * Parity regression tests for /api/v1/rate/openapi and /api/v1/rate/openapi.json
 * (DOS/Rate#3919).
 *
 * Ensures both routes delegate to the exact same shared handler in
 * `apps/web/src/server/rate/openapi-route.ts` and emit deep-equal OpenAPI 3.1
 * specifications (including PR #3910's /deals and /combo-cart Markdown parity),
 * identical CORS/Cache-Control headers, and consistent 500 error fallback
 * behavior with prototype-pollution and sparse-array immunity.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { sanitizeOpenApiValue } from '@/server/rate/openapi-route';
import * as openapiRoute from '../openapi/route';
import * as openapiJsonRoute from '../openapi.json/route';

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s+10/i;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const COMPARED_HEADERS = [
  'content-type',
  'cache-control',
  'access-control-allow-origin',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
] as const;

function snapshotHeaders(res: Response): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const name of COMPARED_HEADERS) {
    out[name] = res.headers.get(name);
  }
  return out;
}

function makeRevokedProxy<T extends object>(target: T = {} as T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

async function withPollutedObjectPrototype(
  props: Record<string, PropertyDescriptor>,
  fn: () => Promise<void> | void
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [key, desc] of Object.entries(props)) {
      saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
      const clean = Object.assign(
        Object.create(null) as PropertyDescriptor,
        desc
      );
      Object.defineProperty(proto, key, clean);
    }
    await fn();
  } finally {
    for (const [key, prev] of saved.entries()) {
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

function testStaticZeroDuplication() {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const rateApiDir = join(testDir, '..');
  const serverRateDir = join(
    rateApiDir,
    '..',
    '..',
    '..',
    '..',
    'server',
    'rate'
  );

  const sharedSrc = readFileSync(
    join(serverRateDir, 'openapi-route.ts'),
    'utf8'
  );
  assert.ok(
    sharedSrc.startsWith("import 'server-only';"),
    'openapi-route.ts must start with import server-only guard'
  );

  for (const rel of ['openapi', 'openapi.json'] as const) {
    const src = readFileSync(join(rateApiDir, rel, 'route.ts'), 'utf8');
    assert.ok(
      src.includes("from '@/server/rate/openapi-route'"),
      `${rel}/route.ts must import from @/server/rate/openapi-route`
    );
    for (const forbidden of [
      'normalizeZero',
      'sanitizeLoneSurrogates',
      'sanitizeOpenApiValue',
      'enrichMarkdownDealsAndComboParity',
      'buildRateOpenApiSpec',
    ]) {
      assert.equal(
        src.includes(forbidden),
        false,
        `${rel}/route.ts must not duplicate ${forbidden}`
      );
    }
  }
}

async function testRouteSpecAndHeaderParity() {
  // OPTIONS 204 header parity
  const opt1 = await openapiRoute.OPTIONS();
  const opt2 = await openapiJsonRoute.OPTIONS();
  assert.equal(opt1.status, 204);
  assert.equal(opt2.status, 204);
  assert.deepEqual(snapshotHeaders(opt1), snapshotHeaders(opt2));

  // GET 200 deep-equal OpenAPI 3.1 spec + headers across origins and Request/NextRequest
  for (const origin of ['https://rate.vn', 'http://localhost:3000'] as const) {
    const [reqRes1, reqRes2, nextRes1, nextRes2] = await Promise.all([
      openapiRoute.GET(new Request(`${origin}/api/v1/rate/openapi`)),
      openapiJsonRoute.GET(new Request(`${origin}/api/v1/rate/openapi.json`)),
      openapiRoute.GET(new NextRequest(`${origin}/api/v1/rate/openapi`)),
      openapiJsonRoute.GET(
        new NextRequest(`${origin}/api/v1/rate/openapi.json`)
      ),
    ]);

    for (const res of [reqRes1, reqRes2, nextRes1, nextRes2]) {
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('cache-control'),
        'public, s-maxage=3600, stale-while-revalidate=86400'
      );
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
    }

    assert.deepEqual(snapshotHeaders(reqRes1), snapshotHeaders(reqRes2));
    assert.deepEqual(snapshotHeaders(reqRes1), snapshotHeaders(nextRes1));
    assert.deepEqual(snapshotHeaders(nextRes1), snapshotHeaders(nextRes2));

    const [spec1, spec2, spec3, spec4] = (await Promise.all([
      reqRes1.json(),
      reqRes2.json(),
      nextRes1.json(),
      nextRes2.json(),
    ])) as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ];

    assert.deepEqual(spec1, spec2);
    assert.deepEqual(spec1, spec3);
    assert.deepEqual(spec3, spec4);

    assert.equal(spec1.openapi, '3.1.0');
    const servers = spec1.servers as Array<{ url: string }>;
    assert.equal(servers[0]?.url, origin);

    const serialized = JSON.stringify(spec1);
    assert.equal(
      EM_EN_DASH_RE.test(serialized),
      false,
      'Unified OpenAPI spec must not contain em/en-dashes'
    );
    assert.equal(
      LONE_SURROGATE_RE.test(serialized),
      false,
      'Unified OpenAPI spec must not contain lone UTF-16 surrogates'
    );

    // Verify PR #3910 /deals and /combo-cart Markdown/OpenAPI parity on /openapi too
    const paths = spec1.paths as Record<
      string,
      { get?: Record<string, unknown> }
    >;
    const markdownGet = paths['/api/v1/rate/markdown']?.get as {
      description: string;
      parameters: Array<{ name: string }>;
      responses: Record<string, { headers?: Record<string, unknown> }>;
    };
    assert.ok(markdownGet, '/api/v1/rate/markdown must exist in /openapi spec');
    assert.equal(TEN_POINT_RE.test(JSON.stringify(markdownGet)), false);
    assert.ok(markdownGet.description.includes('/deals'));
    assert.ok(markdownGet.description.includes('/combo-cart'));

    const paramNames = new Set(markdownGet.parameters.map((p) => p.name));
    for (const expectedParam of [
      'path',
      'locale',
      'cat',
      'category',
      'platform',
      'limit',
      'items',
      'officialOnly',
      'minTrust',
      'maxStores',
      'shippingVnd',
    ]) {
      assert.ok(
        paramNames.has(expectedParam),
        `/openapi must document /markdown query parameter "${expectedParam}"`
      );
    }
    assert.ok(markdownGet.responses['200']?.headers?.['Vary']);
    assert.ok(markdownGet.responses['200']?.headers?.['Content-Signal']);
    assert.ok(markdownGet.responses['200']?.headers?.['X-Markdown-Tokens']);
    assert.ok(markdownGet.responses['429']);

    const dealsGet = paths['/api/v1/rate/deals']?.get as {
      description: string;
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: {
                properties: {
                  data: {
                    properties: {
                      genuineDeals: {
                        items: { properties: Record<string, unknown> };
                      };
                      fakeSaleTraps: {
                        items: { properties: Record<string, unknown> };
                      };
                      priceSpreadLeaders: {
                        items: { properties: Record<string, unknown> };
                      };
                    };
                  };
                };
              };
            };
          };
        };
      };
    };
    assert.ok(
      dealsGet.description.includes('/api/v1/rate/markdown?path=/deals')
    );
    assert.equal(TEN_POINT_RE.test(JSON.stringify(dealsGet)), false);
    const dataProps =
      dealsGet.responses['200'].content['application/json'].schema.properties
        .data.properties;
    assert.ok('verdict' in dataProps.genuineDeals.items.properties);
    assert.ok('savingsVsMedianPct' in dataProps.genuineDeals.items.properties);
    assert.ok('fakeMarkupPct' in dataProps.fakeSaleTraps.items.properties);
    assert.ok('spreadVnd' in dataProps.priceSpreadLeaders.items.properties);
    assert.ok(
      'cheapestPlatform' in dataProps.priceSpreadLeaders.items.properties
    );

    const comboGet = paths['/api/v1/rate/combo-cart']?.get as {
      description: string;
    };
    assert.ok(
      comboGet.description.includes('/api/v1/rate/markdown?path=/combo-cart')
    );
    assert.equal(TEN_POINT_RE.test(JSON.stringify(comboGet)), false);
  }
}

async function testErrorFallbackAndPrototypePollutionParity() {
  const errCases: Request[] = [
    makeRevokedProxy<Request>(),
    { url: 'javascript:alert(1)' } as unknown as Request,
    Object.defineProperty({}, 'nextUrl', {
      enumerable: true,
      get() {
        throw new Error('synthetic nextUrl getter error');
      },
    }) as unknown as Request,
  ];

  const origError = console.error;
  console.error = () => {};
  try {
    for (const badReq of errCases) {
      const [err1, err2] = await Promise.all([
        openapiRoute.GET(badReq),
        openapiJsonRoute.GET(badReq),
      ]);
      assert.equal(err1.status, 500);
      assert.equal(err2.status, 500);
      assert.deepEqual(snapshotHeaders(err1), snapshotHeaders(err2));
      assert.equal(err1.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await err1.json(), await err2.json());
    }
  } finally {
    console.error = origError;
  }

  // Prototype pollution of nextUrl, url, and origin must not spoof request origin or break parity
  await withPollutedObjectPrototype(
    {
      nextUrl: {
        value: { origin: 'https://evil.example' },
        configurable: true,
        writable: true,
      },
      url: {
        value: 'https://evil.example/api/v1/rate/openapi',
        configurable: true,
        writable: true,
      },
      origin: {
        value: 'https://evil.example',
        configurable: true,
        writable: true,
      },
    },
    async () => {
      const [r1, r2, r3] = await Promise.all([
        openapiRoute.GET(new Request('https://rate.vn/api/v1/rate/openapi')),
        openapiJsonRoute.GET(
          new NextRequest('https://rate.vn/api/v1/rate/openapi.json')
        ),
        openapiJsonRoute.GET({ nextUrl: {} } as unknown as NextRequest),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 200);
      const [s1, s2, s3] = (await Promise.all([
        r1.json(),
        r2.json(),
        r3.json(),
      ])) as [
        { servers: Array<{ url: string }> },
        { servers: Array<{ url: string }> },
        { servers: Array<{ url: string }> },
      ];
      assert.equal(s1.servers[0]?.url, 'https://rate.vn');
      assert.deepEqual(s1, s2);
      assert.equal(s3.servers[0]?.url, 'https://rate.vn');

      // Empty object with polluted Object.prototype.url / nextUrl must still fail with 500
      const origErr = console.error;
      console.error = () => {};
      try {
        const emptyRes = await openapiRoute.GET({} as unknown as Request);
        assert.equal(emptyRes.status, 500);
      } finally {
        console.error = origErr;
      }
    }
  );

  // Throwing Object.prototype.origin getter must be ignored on { nextUrl: {} }
  await withPollutedObjectPrototype(
    {
      origin: {
        get() {
          throw new Error('polluted origin getter');
        },
        configurable: true,
      },
    },
    async () => {
      const res = await openapiJsonRoute.GET({
        nextUrl: {},
      } as unknown as NextRequest);
      assert.equal(res.status, 200);
      const spec = (await res.json()) as { servers: Array<{ url: string }> };
      assert.equal(spec.servers[0]?.url, 'https://rate.vn');
    }
  );

  // Leading/trailing control chars in nextUrl.origin must fall back to https://rate.vn
  const ctrlOriginRes = await openapiJsonRoute.GET({
    nextUrl: { origin: 'https://evil.example\r\n' },
  } as unknown as NextRequest);
  assert.equal(ctrlOriginRes.status, 200);
  const ctrlOriginSpec = (await ctrlOriginRes.json()) as {
    servers: Array<{ url: string }>;
  };
  assert.equal(ctrlOriginSpec.servers[0]?.url, 'https://rate.vn');
}

function testSanitizeOpenApiValueGuards() {
  // Sparse array dense scanning (no hole iteration)
  const watch = createHoleWatch();
  const sparse = new Array<unknown>(2_000_000);
  sparse[1_999_999] = { score: -0, bad: Number.NaN, label: 'ok\uD800' };
  const sanitized = sanitizeOpenApiValue(watch.track(sparse)) as Array<
    Record<string, unknown>
  >;
  watch.assertNoHoleScan();
  assert.equal(sanitized.length, 1);
  assert.equal(Object.is(sanitized[0]?.score, 0), true);
  assert.equal(sanitized[0]?.bad, null);
  assert.equal(sanitized[0]?.label, 'ok');

  // Prototype pollution keys filtered cleanly
  const malicious = JSON.parse(
    '{"safe":1,"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2}}'
  ) as Record<string, unknown>;
  const cleaned = sanitizeOpenApiValue(malicious) as Record<string, unknown>;
  assert.deepEqual(cleaned, { safe: 1 });
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);

  // Cyclic graphs terminate without exponential recursion while shared DAG refs still clone cleanly
  const cyclic: Record<string, unknown> = { ok: true };
  cyclic.a = cyclic;
  cyclic.b = cyclic;
  const cyclicOut = sanitizeOpenApiValue(cyclic) as Record<string, unknown>;
  assert.deepEqual(cyclicOut, { ok: true });

  const sharedDagNode = { $ref: '#/components/schemas/ApiError' };
  const dagOut = sanitizeOpenApiValue({
    first: sharedDagNode,
    second: sharedDagNode,
  }) as Record<string, unknown>;
  assert.deepEqual(dagOut, {
    first: { $ref: '#/components/schemas/ApiError' },
    second: { $ref: '#/components/schemas/ApiError' },
  });
}

async function main() {
  testStaticZeroDuplication();
  await testRouteSpecAndHeaderParity();
  await testErrorFallbackAndPrototypePollutionParity();
  testSanitizeOpenApiValueGuards();
  console.log('✅ openapi-route-parity suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
