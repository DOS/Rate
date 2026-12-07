/**
 * Unit tests for API entry boundary guards across:
 * - apps/web/src/app/api/v1/rate/display-name.ts
 * - apps/web/src/app/api/csp-report/route.ts
 * - apps/web/src/app/api/v1/rate/openapi/route.ts
 *
 * Verifies null/primitive/revoked-Proxy resilience, prototype pollution
 * immunity, strict Content-Length and Content-Type parsing, malformed stream
 * handling, control-char and lone-surrogate sanitization, UTF-16
 * surrogate-pair-safe truncation, and CORS/Cache-Control preservation.
 */
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  parseApiDisplayLocale,
  withApiDisplayName,
} from '@/app/api/v1/rate/display-name';
import * as cspReportRoute from '@/app/api/csp-report/route';
import * as openapiRoute from '@/app/api/v1/rate/openapi/route';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const HAS_CTRL_CHAR_RE = /\p{Cc}/u;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

async function captureStderr(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  try {
    await fn();
  } finally {
    console.error = origError;
  }
  return lines;
}

async function withPollutedObjectPrototype(
  fn: () => Promise<void> | void
): Promise<void> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = ['pollutedEntryGuard', 'locale', 'categorySlug', 'directive'];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(proto, key));
  }
  try {
    for (const key of keys) {
      const desc = Object.create(null) as PropertyDescriptor;
      desc.value = 'POLLUTED_ENTRY_VALUE';
      desc.configurable = true;
      desc.writable = true;
      desc.enumerable = true;
      Object.defineProperty(proto, key, desc);
    }
    await fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(proto, key, prev);
      } else {
        delete proto[key];
      }
    }
  }
}

async function testDisplayNameGuards() {
  // Null, undefined, and primitive requests default to 'vi'.
  assert.equal(parseApiDisplayLocale(null as unknown as Request), 'vi');
  assert.equal(parseApiDisplayLocale(undefined as unknown as Request), 'vi');
  assert.equal(parseApiDisplayLocale(42 as unknown as Request), 'vi');
  assert.equal(parseApiDisplayLocale('en' as unknown as Request), 'vi');
  assert.equal(parseApiDisplayLocale(true as unknown as Request), 'vi');

  // Revoked Proxy request defaults safely to 'vi'.
  assert.equal(
    parseApiDisplayLocale(
      makeRevokedProxy(
        new NextRequest('https://rate.vn/api/v1/rate/lookup?locale=en')
      )
    ),
    'vi'
  );

  // Throwing nextUrl getter propagates cleanly to route-level 500 handlers.
  const throwingNextUrlReq = Object.defineProperty({}, 'nextUrl', {
    enumerable: true,
    get() {
      throw new Error('simulated nextUrl getter error');
    },
  }) as unknown as NextRequest;
  assert.throws(() => parseApiDisplayLocale(throwingNextUrlReq), /nextUrl/);

  // Throwing searchParams getter and throwing url getter default safely to 'vi'.
  const throwingSearchParamsReq = {
    nextUrl: Object.defineProperty({}, 'searchParams', {
      enumerable: true,
      get() {
        throw new Error('simulated searchParams getter error');
      },
    }),
    get url(): never {
      throw new Error('simulated url getter error');
    },
  } as unknown as NextRequest;
  assert.equal(parseApiDisplayLocale(throwingSearchParamsReq), 'vi');

  // Throwing searchParams.get falls back to request.url when valid.
  const fallbackToUrlReq = {
    nextUrl: {
      searchParams: {
        get() {
          throw new Error('searchParams.get failed');
        },
      },
    },
    url: 'https://rate.vn/api/v1/rate/products?locale=cs',
  } as unknown as NextRequest;
  assert.equal(parseApiDisplayLocale(fallbackToUrlReq), 'cs');

  // Non-string locale return and control-char / lone-surrogate locale values.
  const nonStringLocaleReq = {
    nextUrl: {
      searchParams: {
        get: () => 12345 as unknown as string,
      },
    },
  } as unknown as NextRequest;
  assert.equal(parseApiDisplayLocale(nonStringLocaleReq), 'vi');

  const ctrlCharLocaleReq = {
    nextUrl: {
      searchParams: {
        get: () => '\u0000\u0007en\r\n\uD800',
      },
    },
  } as unknown as NextRequest;
  assert.equal(parseApiDisplayLocale(ctrlCharLocaleReq), 'en');

  const onlyCtrlLocaleReq = {
    nextUrl: {
      searchParams: {
        get: () => '\u0000\u0007\u001B',
      },
    },
  } as unknown as NextRequest;
  assert.equal(parseApiDisplayLocale(onlyCtrlLocaleReq), 'vi');

  const oversizedLocaleReq = {
    nextUrl: {
      searchParams: {
        get: () => `${'x'.repeat(200)}en`,
      },
    },
  } as unknown as NextRequest;
  assert.equal(parseApiDisplayLocale(oversizedLocaleReq), 'vi');

  // withApiDisplayName: null, undefined, primitive, array, revoked Proxy.
  for (const badInput of [null, undefined, 'raw', 123, true, ['a', 'b']]) {
    const res = withApiDisplayName(
      badInput as unknown as { name: string },
      'en'
    );
    assert.equal(typeof res.display_name, 'string');
    assert.equal(res.display_name, '');
  }

  const revokedProduct = makeRevokedProxy({ name: 'Samsung TV' });
  const revokedOptions = makeRevokedProxy({ categorySlug: 'tvs' });
  const fromRevoked = withApiDisplayName(revokedProduct, 'en', revokedOptions);
  assert.equal(fromRevoked.display_name, '');

  // Throwing getter on product and options must not crash withApiDisplayName.
  const productWithThrowingGetter: Record<string, unknown> = {
    name: 'Sony Bravia\uD800 XR',
    brand: 'Sony',
    model: 'XR-55A80L',
  };
  Object.defineProperty(productWithThrowingGetter, 'specifications', {
    enumerable: true,
    get() {
      throw new Error('throwing specifications getter');
    },
  });
  Object.defineProperty(productWithThrowingGetter, '__proto__', {
    value: { pollutedByProduct: true },
    enumerable: true,
    configurable: true,
  });
  const optionsWithThrowingGetter = Object.defineProperty({}, 'categorySlug', {
    enumerable: true,
    get() {
      throw new Error('throwing categorySlug getter');
    },
  }) as unknown as { categorySlug?: string | null };

  const guarded = withApiDisplayName(
    productWithThrowingGetter as { name: string; brand: string; model: string },
    'en',
    optionsWithThrowingGetter
  );
  assert.equal(guarded.name, 'Sony Bravia\uD800 XR');
  assert.equal(typeof guarded.display_name, 'string');
  assert.equal(HAS_LONE_SURROGATE_RE.test(guarded.display_name), false);
  assert.equal(
    Object.prototype.hasOwnProperty.call(Object.prototype, 'pollutedByProduct'),
    false
  );

  // Valid input preserves exact shape and raw name while adding display_name.
  const validProduct = {
    slug: 'lg-oled55c4psa',
    name: 'LG OLED55C4PSA',
    brand: 'LG',
    model: 'OLED55C4PSA',
    specifications: {
      category_slug: 'tvs',
      custom_fields: {
        panel_tech: 'OLED',
        resolution: '4K',
        screen_size_inch: 55,
      },
    },
  };
  const decorated = withApiDisplayName(validProduct, 'en');
  assert.equal(decorated.name, 'LG OLED55C4PSA');
  assert.equal(decorated.slug, 'lg-oled55c4psa');
  assert.equal(decorated.display_name, 'LG OLED 4K 55" TV OLED55C4PSA');
}

async function testCspReportGuards() {
  // Next.js App Router export surface hygiene.
  assert.deepEqual(Object.keys(cspReportRoute).sort(), ['POST']);

  // Null, primitive, and revoked Proxy requests always return 204 no-store.
  for (const badReq of [
    null,
    undefined,
    'invalid',
    123,
    makeRevokedProxy(
      new Request('https://rate.vn/api/csp-report', { method: 'POST' })
    ),
  ]) {
    const res = await cspReportRoute.POST(badReq as unknown as Request);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }

  // Strict Content-Length rejection: malformed, negative, -0, non-safe int, control chars.
  // Verify the body stream is never read when Content-Length is invalid.
  for (const badLen of [
    '-1',
    '-0',
    'NaN',
    'Infinity',
    '12abc',
    '12.5',
    '999999999999999999999',
    String(16 * 1024 + 1),
    '100\r\n',
    '100\u0000',
  ]) {
    let bodyReadAttempted = false;
    const req = {
      url: 'https://rate.vn/api/csp-report',
      headers: {
        get(name: string) {
          if (name.toLowerCase() === 'content-type')
            return 'application/csp-report';
          if (name.toLowerCase() === 'content-length') return badLen;
          return null;
        },
      },
      get body() {
        bodyReadAttempted = true;
        return null;
      },
    } as unknown as Request;
    const res = await cspReportRoute.POST(req);
    assert.equal(res.status, 204, `Content-Length=${badLen} must return 204`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(
      bodyReadAttempted,
      false,
      `Content-Length=${badLen} must reject before reading body`
    );
  }

  // Content-Type with control characters is rejected before reading body.
  {
    let bodyReadAttempted = false;
    const req = {
      url: 'https://rate.vn/api/csp-report',
      headers: {
        get(name: string) {
          if (name.toLowerCase() === 'content-type') {
            return 'application/json\u0000';
          }
          return null;
        },
      },
      get body() {
        bodyReadAttempted = true;
        return null;
      },
    } as unknown as Request;
    const res = await cspReportRoute.POST(req);
    assert.equal(res.status, 204);
    assert.equal(bodyReadAttempted, false);
  }

  // Throwing headers.get, throwing body getter, throwing getReader, throwing read(), non-Uint8Array chunk.
  {
    const throwingHeadersReq = {
      url: 'https://rate.vn/api/csp-report',
      headers: {
        get() {
          throw new Error('headers.get boom');
        },
      },
      body: null,
    } as unknown as Request;
    assert.equal((await cspReportRoute.POST(throwingHeadersReq)).status, 204);

    const throwingBodyReq = {
      url: 'https://rate.vn/api/csp-report',
      headers: new Headers({ 'content-type': 'application/json' }),
      get body(): never {
        throw new Error('body getter boom');
      },
    } as unknown as Request;
    assert.equal((await cspReportRoute.POST(throwingBodyReq)).status, 204);

    const throwingGetReaderReq = {
      url: 'https://rate.vn/api/csp-report',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader() {
          throw new Error('getReader boom');
        },
      },
    } as unknown as Request;
    assert.equal((await cspReportRoute.POST(throwingGetReaderReq)).status, 204);

    const throwingReadReq = {
      url: 'https://rate.vn/api/csp-report',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: new ReadableStream<Uint8Array>({
        pull() {
          throw new Error('stream pull boom');
        },
      }),
    } as unknown as Request;
    assert.equal((await cspReportRoute.POST(throwingReadReq)).status, 204);

    let cancelled = false;
    const badChunkReq = {
      url: 'https://rate.vn/api/csp-report',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader() {
          return {
            async read() {
              return {
                done: false,
                value: { byteLength: 4 } as unknown as Uint8Array,
              };
            },
            async cancel() {
              cancelled = true;
            },
            releaseLock() {},
          };
        },
      },
    } as unknown as Request;
    assert.equal((await cspReportRoute.POST(badChunkReq)).status, 204);
    assert.equal(cancelled, true);
  }

  // Prototype pollution payload + lone surrogates + control chars + surrogate-pair-safe truncation.
  {
    const emojiTail = '\u{1F680}'.repeat(120);
    const payload = JSON.stringify({
      __proto__: { pollutedCspEntry: true },
      constructor: { prototype: { pollutedCspCtor: true } },
      'csp-report': {
        'effective-directive': 'img-src',
        'document-uri': 'https://rate.vn/entry-guard-3303?secret=1',
        'blocked-uri': `https://cdn.example/\u0007\r\n\uD800${emojiTail}`,
        'source-file': 'https://rate.vn/app.js\uDC00\u0000?v=1',
        'line-number': 42,
      },
    });
    const logs = await captureStderr(async () => {
      const res = await cspReportRoute.POST(
        new Request('https://rate.vn/api/csp-report?policy=inline', {
          method: 'POST',
          headers: { 'content-type': 'application/csp-report; charset=utf-8' },
          body: payload,
        })
      );
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    });

    assert.equal(
      Object.prototype.hasOwnProperty.call(
        Object.prototype,
        'pollutedCspEntry'
      ),
      false
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(Object.prototype, 'pollutedCspCtor'),
      false
    );
    assert.equal(logs.length, 1);
    const logged = JSON.parse(logs[0]!) as Record<string, unknown>;
    assert.equal(logged.msg, 'csp violation');
    assert.equal(logged.policy, 'inline');
    assert.equal(logged.directive, 'img-src');
    assert.equal(logged.page, 'https://rate.vn/entry-guard-3303');
    assert.equal(logged.line, 42);
    for (const field of ['blocked', 'page', 'source', 'directive'] as const) {
      const val = logged[field];
      if (typeof val === 'string') {
        assert.equal(
          HAS_LONE_SURROGATE_RE.test(val),
          false,
          `logged.${field} must not contain lone UTF-16 surrogates`
        );
        assert.equal(
          HAS_CTRL_CHAR_RE.test(val),
          false,
          `logged.${field} must not contain control characters`
        );
        assert.ok(
          val.length <= 200,
          `logged.${field} must be bounded to <= 200 UTF-16 units`
        );
      }
    }
  }
}

async function testOpenApiGuards() {
  // Next.js App Router export surface hygiene.
  assert.deepEqual(Object.keys(openapiRoute).sort(), ['GET', 'OPTIONS']);

  // OPTIONS preflight preserves CORS headers.
  const optRes = await openapiRoute.OPTIONS();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

  // Valid https and http origins return 200 with CORS + public Cache-Control.
  for (const [reqUrl, expectedOrigin] of [
    ['https://rate.vn/api/v1/rate/openapi', 'https://rate.vn'],
    ['http://localhost:3000/api/v1/rate/openapi', 'http://localhost:3000'],
  ] as const) {
    const res = await openapiRoute.GET(new Request(reqUrl));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      res.headers.get('cache-control'),
      'public, s-maxage=3600, stale-while-revalidate=86400'
    );
    const spec = (await res.json()) as {
      openapi: string;
      servers: Array<{ url: string }>;
    };
    assert.equal(spec.openapi, '3.1.0');
    const serverUrl = new URL(spec.servers[0]?.url ?? '');
    assert.equal(serverUrl.origin, expectedOrigin);
  }

  // Invalid, missing, relative, non-http, control-char, null, and revoked Proxy requests return 500 with CORS + no-store.
  const badRequests: Request[] = [
    null as unknown as Request,
    undefined as unknown as Request,
    'invalid' as unknown as Request,
    makeRevokedProxy(new Request('https://rate.vn/api/v1/rate/openapi')),
    { url: '' } as unknown as Request,
    { url: '/api/v1/rate/openapi' } as unknown as Request,
    { url: 'not-a-valid-url' } as unknown as Request,
    { url: 'javascript:alert(1)' } as unknown as Request,
    { url: 'ftp://rate.vn/api/v1/rate/openapi' } as unknown as Request,
    { url: 'https://rate.vn/api\r\n/openapi' } as unknown as Request,
    { url: 'https://rate.vn/api\u0000/openapi' } as unknown as Request,
  ];
  for (const badReq of badRequests) {
    const res = await openapiRoute.GET(badReq);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), {
      ok: false,
      error: 'Failed to build OpenAPI specification',
    });
  }

  // Prototype pollution immunity.
  await withPollutedObjectPrototype(async () => {
    const res = await openapiRoute.GET(
      new Request('https://rate.vn/api/v1/rate/openapi')
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(Object.hasOwn(body, 'pollutedEntryGuard'), false);
  });
}

async function main() {
  await testDisplayNameGuards();
  await testCspReportGuards();
  await testOpenApiGuards();
  console.log('✅ api-entry-guards suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
