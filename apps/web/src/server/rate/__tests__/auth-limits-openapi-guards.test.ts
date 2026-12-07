import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import type { CookieRecord } from '@/lib/supabase/cookies';
import {
  authenticateRateRequest,
  isMissingRpcError,
  isSameOriginRequest,
  mapRpcRejection,
  readBearerToken,
  readCookieAccessToken,
  type RpcRejection,
} from '../request-auth';
import {
  checkReviewsReadLimit,
  normalizePositiveLimit,
  reviewsRateLimitKey,
} from '../reviews-read-limits';
import {
  buildRateOpenApiSpec,
  normalizeOpenApiServerOrigin,
} from '../openapi';

function makeRevokedProxy<T extends object>(target: T = {} as T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeCyclicProtoProxy<T extends object>(target: T = {} as T): T {
  const proxy: T = new Proxy(target, {
    getPrototypeOf() {
      return proxy;
    },
  });
  return proxy;
}

function wrapHeadersProxy(targetHeaders: Headers): Headers {
  return new Proxy(targetHeaders, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

function wrapRequestProxy(targetRequest: Request): Request {
  return new Proxy(targetRequest, {
    get(target, prop) {
      if (prop === 'headers') {
        return wrapHeadersProxy(target.headers);
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

async function withPollutedObjectPrototype(
  props: Record<string, PropertyDescriptor>,
  fn: () => Promise<void> | void
): Promise<void> {
  const objectProto = Object.prototype as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [key, descriptor] of Object.entries(props)) {
      saved.set(key, Object.getOwnPropertyDescriptor(objectProto, key));
      const cleanDesc = Object.assign(
        Object.create(null) as PropertyDescriptor,
        descriptor
      );
      Object.defineProperty(objectProto, key, cleanDesc);
    }
    await fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        const restoreDesc = Object.assign(
          Object.create(null) as PropertyDescriptor,
          desc
        );
        Object.defineProperty(objectProto, key, restoreDesc);
      } else {
        delete objectProto[key];
      }
    }
  }
}

test('server-only guard is preserved on request-auth, reviews-read-limits, and openapi', () => {
  for (const relPath of [
    '../request-auth.ts',
    '../reviews-read-limits.ts',
    '../openapi.ts',
  ]) {
    const src = readFileSync(new URL(relPath, import.meta.url), 'utf8');
    assert.equal(
      src.startsWith("import 'server-only';"),
      true,
      `${relPath} must start with import 'server-only';`
    );
  }
});

test('request-auth readBearerToken guards proxies, throwing getters, prototype pollution, and lone surrogates while keeping Proxy(Request/Headers)', async () => {
  // Next.js Proxy-wrapped Request and Headers remain supported
  const proxiedReq = wrapRequestProxy(
    new Request('https://rate.vn/api/reviews', {
      headers: { Authorization: 'Bearer proxy.valid.jwt' },
    })
  );
  assert.equal(readBearerToken(proxiedReq), 'proxy.valid.jwt');

  // Revoked Proxy and cyclic prototype Proxy fail closed
  assert.equal(readBearerToken(makeRevokedProxy<Request>()), '');
  assert.equal(
    readBearerToken({
      headers: makeRevokedProxy<Headers>(),
    } as unknown as Request),
    ''
  );
  assert.equal(readBearerToken(makeCyclicProtoProxy<Request>()), '');
  assert.equal(
    readBearerToken({
      headers: makeCyclicProtoProxy<Headers>(),
    } as unknown as Request),
    ''
  );

  // Throwing getters and throwing Headers.get fail closed
  const throwingHeadersReq = Object.defineProperty({}, 'headers', {
    get() {
      throw new Error('headers getter exploded');
    },
    configurable: true,
  }) as unknown as Request;
  assert.equal(readBearerToken(throwingHeadersReq), '');

  const throwingGetGetterReq = {
    headers: Object.defineProperty({}, 'get', {
      get() {
        throw new Error('get getter exploded');
      },
      configurable: true,
    }),
  } as unknown as Request;
  assert.equal(readBearerToken(throwingGetGetterReq), '');

  const throwingGetMethodReq = {
    headers: {
      get() {
        throw new Error('get method exploded');
      },
    },
  } as unknown as Request;
  assert.equal(readBearerToken(throwingGetMethodReq), '');

  // Lone surrogates and oversized authorization header rejected
  const loneSurrogateReq = {
    headers: {
      get: () => 'Bearer valid\uD800token',
    },
  } as unknown as Request;
  assert.equal(readBearerToken(loneSurrogateReq), '');

  const hugeAuthReq = {
    headers: {
      get: () => `Bearer ${' '.repeat(9000)}abc`,
    },
  } as unknown as Request;
  assert.equal(readBearerToken(hugeAuthReq), '');

  // Object.prototype pollution of headers, get, and value is ignored
  await withPollutedObjectPrototype(
    {
      headers: {
        value: new Headers({ Authorization: 'Bearer forged.proto.jwt' }),
        configurable: true,
        writable: true,
      },
      get: {
        value: () => 'Bearer forged.get.jwt',
        configurable: true,
        writable: true,
      },
      value: {
        value: () => 'Bearer forged.value.jwt',
        configurable: true,
        writable: true,
      },
    },
    () => {
      assert.equal(readBearerToken({} as unknown as Request), '');
      assert.equal(readBearerToken({ headers: {} } as unknown as Request), '');
    }
  );
});

test('request-auth readCookieAccessToken handles sparse arrays via createHoleWatch, revoked Proxies, throwing getters, and lone surrogates', async () => {
  // Sparse array with createHoleWatch: must not scan empty holes
  const holeWatch = createHoleWatch();
  const sparse = new Array<CookieRecord>(10_000_000);
  sparse[9_999_999] = {
    name: 'sb-proj-auth-token',
    value: JSON.stringify({ access_token: 'sparse.valid.jwt' }),
  };
  const tracked = holeWatch.track(sparse);
  const sparseToken = await readCookieAccessToken(tracked);
  assert.equal(sparseToken, 'sparse.valid.jwt');
  holeWatch.assertNoHoleScan();

  // Revoked Proxy array and revoked Proxy cookie record
  assert.equal(
    await readCookieAccessToken(makeRevokedProxy<CookieRecord[]>([])),
    null
  );
  assert.equal(
    await readCookieAccessToken([
      makeRevokedProxy<CookieRecord>({
        name: 'sb-proj-auth-token',
        value: '{}',
      }),
    ]),
    null
  );

  // Throwing getters on cookie records
  const throwingCookie = Object.defineProperty({}, 'name', {
    get() {
      throw new Error('cookie name exploded');
    },
    enumerable: true,
    configurable: true,
  }) as unknown as CookieRecord;
  assert.equal(await readCookieAccessToken([throwingCookie]), null);

  // Lone surrogates in cookie name, value, and access_token
  assert.equal(
    await readCookieAccessToken([
      {
        name: 'sb-proj-auth-token\uD800',
        value: JSON.stringify({ access_token: 'valid.jwt' }),
      },
    ]),
    null
  );
  assert.equal(
    await readCookieAccessToken([
      {
        name: 'sb-proj-auth-token',
        value: JSON.stringify({ access_token: 'bad\uDC00token' }),
      },
    ]),
    null
  );
});

test('request-auth isSameOriginRequest guards proxies, throwing getters, prototype pollution, and lone surrogates while keeping Proxy(Request/Headers)', async () => {
  const proxiedSameOrigin = wrapRequestProxy(
    new Request('https://rate.vn/api/reviews', {
      headers: {
        Origin: 'https://rate.vn',
        Host: 'rate.vn',
      },
    })
  );
  assert.equal(isSameOriginRequest(proxiedSameOrigin), true);

  assert.equal(isSameOriginRequest(makeRevokedProxy<Request>()), false);
  assert.equal(isSameOriginRequest(makeCyclicProtoProxy<Request>()), false);

  const throwingUrlReq = {
    headers: new Headers({ Origin: 'https://rate.vn' }),
  };
  Object.defineProperty(throwingUrlReq, 'url', {
    get() {
      throw new Error('url getter exploded');
    },
    configurable: true,
  });
  assert.equal(
    isSameOriginRequest(throwingUrlReq as unknown as Request),
    false
  );

  const loneSurrogateOriginReq = {
    url: 'https://rate.vn/api/reviews',
    headers: {
      get: (name: string) =>
        name === 'origin'
          ? 'https://rate.vn\uD800'
          : name === 'host'
            ? 'rate.vn'
            : null,
    },
  } as unknown as Request;
  assert.equal(isSameOriginRequest(loneSurrogateOriginReq), false);

  await withPollutedObjectPrototype(
    {
      url: {
        value: 'https://rate.vn/api/reviews',
        configurable: true,
        writable: true,
      },
      headers: {
        value: new Headers({ Origin: 'https://rate.vn', Host: 'rate.vn' }),
        configurable: true,
        writable: true,
      },
    },
    () => {
      assert.equal(isSameOriginRequest({} as unknown as Request), false);
    }
  );
});

test('request-auth authenticateRateRequest, mapRpcRejection, and isMissingRpcError guard env, corsHeaders, action, and non-finite status', async () => {
  const prevPublicUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevPublicAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevUrl = process.env.SUPABASE_URL;
  const prevAnon = process.env.SUPABASE_ANON_KEY;

  try {
    // Reject invalid Supabase URL schemes and credentials in env
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'javascript:alert(1)';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;

    const badEnvRes = await authenticateRateRequest(
      new Request('https://rate.vn/api/reviews'),
      'post review'
    );
    assert.equal(badEnvRes.ok, false);
    if (!badEnvRes.ok) {
      assert.equal(badEnvRes.response.status, 500);
    }

    // Valid env + revoked Proxy request + poisoned corsHeaders + lone surrogate action
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

    const poisonedCors: Record<string, string> = {
      'X-Safe-Header': 'ok',
      'X-Bad-CRLF': 'a\r\nb',
      'X-Bad-Surrogate': 'val\uD800',
    };
    Object.defineProperty(poisonedCors, 'X-Throw', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('cors getter exploded');
      },
    });

    const authRes = await authenticateRateRequest(
      makeRevokedProxy<Request>(),
      'submit\u0007\uD800 review',
      poisonedCors
    );
    assert.equal(authRes.ok, false);
    if (!authRes.ok) {
      assert.equal(authRes.response.status, 401);
      assert.equal(authRes.response.headers.get('X-Safe-Header'), 'ok');
      assert.equal(authRes.response.headers.get('X-Bad-CRLF'), null);
      assert.equal(authRes.response.headers.get('X-Bad-Surrogate'), null);
      const body = (await authRes.response.json()) as {
        code: string;
        error: string;
      };
      assert.equal(body.code, 'AUTH_REQUIRED');
      assert.equal(body.error, 'Authentication required to submit review');
    }

    // Revoked Proxy corsHeaders
    const revokedCorsRes = await authenticateRateRequest(
      new Request('https://rate.vn/api/reviews'),
      'vote',
      makeRevokedProxy<Record<string, string>>()
    );
    assert.equal(revokedCorsRes.ok, false);
  } finally {
    if (prevPublicUrl === undefined)
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevPublicUrl;
    if (prevPublicAnon === undefined)
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevPublicAnon;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = prevAnon;
  }

  // mapRpcRejection and isMissingRpcError guards
  const validTable: Record<string, RpcRejection> = {
    P0001: { status: 400, code: 'BAD_INPUT', error: 'Invalid input' },
    P0002: { status: Number.NaN, code: 'NAN', error: 'Bad status' },
    P0003: { status: Infinity, code: 'INF', error: 'Bad status' },
    P0004: { status: -0, code: 'NEG_ZERO', error: 'Bad status' },
    P0005: { status: 400, code: 'BAD\uD800', error: 'Surrogate code' },
  };
  assert.deepEqual(mapRpcRejection({ code: 'p0001' }, validTable), {
    status: 400,
    code: 'BAD_INPUT',
    error: 'Invalid input',
  });
  assert.equal(mapRpcRejection({ code: 'P0002' }, validTable), null);
  assert.equal(mapRpcRejection({ code: 'P0003' }, validTable), null);
  assert.equal(mapRpcRejection({ code: 'P0004' }, validTable), null);
  assert.equal(mapRpcRejection({ code: 'P0005' }, validTable), null);
  assert.equal(mapRpcRejection({ code: '__proto__' }, validTable), null);
  assert.equal(mapRpcRejection({ code: 'P0001\uD800' }, validTable), null);
  assert.equal(
    mapRpcRejection(makeRevokedProxy<{ code?: string }>(), validTable),
    null
  );
  assert.equal(
    mapRpcRejection(
      { code: 'P0001' },
      makeRevokedProxy<Record<string, RpcRejection>>()
    ),
    null
  );

  const throwingCodeError = Object.defineProperty({}, 'code', {
    get() {
      throw new Error('code getter exploded');
    },
    configurable: true,
  }) as unknown as { code?: string };
  assert.equal(mapRpcRejection(throwingCodeError, validTable), null);
  assert.equal(isMissingRpcError(throwingCodeError), false);
  assert.equal(
    isMissingRpcError(makeRevokedProxy<{ code?: string }>()),
    false
  );
  assert.equal(isMissingRpcError({ code: 'PGRST202\uD800' }), false);
  assert.equal(isMissingRpcError({ code: ' pgrst202 ' }), true);
});

test('reviews-read-limits guards revoked Proxies, cyclic prototypes, prototype pollution, lone surrogates, and non-finite limits while preserving Proxy(Headers)', async () => {
  // Proxy-wrapped Headers still work
  const proxiedIpHeaders = wrapHeadersProxy(
    new Headers({ 'x-forwarded-for': '203.0.113.55' })
  );
  assert.equal(reviewsRateLimitKey(proxiedIpHeaders), '203.0.113.55');

  // Revoked Proxy, cyclic prototype Proxy, and array fail closed to 'anon'
  assert.equal(reviewsRateLimitKey(makeRevokedProxy<Headers>()), 'anon');
  assert.equal(reviewsRateLimitKey(makeCyclicProtoProxy<Headers>()), 'anon');
  assert.equal(reviewsRateLimitKey([] as unknown as Headers), 'anon');

  // Throwing getPrototypeOf / getOwnPropertyDescriptor traps fail closed
  const throwingProtoProxy = new Proxy(new Headers(), {
    getPrototypeOf() {
      throw new Error('getPrototypeOf exploded');
    },
  });
  assert.equal(reviewsRateLimitKey(throwingProtoProxy), 'anon');

  // Prototype pollution on Object.prototype.value and Object.prototype.get
  const accessorHeaders = Object.defineProperty({}, 'get', {
    get() {
      throw new Error('accessor exploded');
    },
    configurable: true,
  }) as unknown as Headers;

  await withPollutedObjectPrototype(
    {
      value: {
        value: () => '203.0.113.77',
        configurable: true,
        writable: true,
      },
      get: {
        value: () => '203.0.113.88',
        configurable: true,
        writable: true,
      },
    },
    () => {
      assert.equal(reviewsRateLimitKey(accessorHeaders), 'anon');
      assert.equal(reviewsRateLimitKey({} as unknown as Headers), 'anon');
    }
  );
  await withPollutedObjectPrototype(
    {
      value: {
        value: () => '203.0.113.77',
        configurable: true,
        writable: true,
      },
    },
    () => {
      assert.equal(
        reviewsRateLimitKey(new Headers({ 'x-forwarded-for': '198.51.100.7' })),
        '198.51.100.7'
      );
    }
  );

  // Lone surrogates stripped cleanly from UA and Accept-Language
  const surrogateHeaders = {
    get(name: string) {
      if (name === 'user-agent') return 'RateBot\uD800/1.0';
      if (name === 'accept-language') return 'vi\uDC00-VN';
      return null;
    },
  };
  const cleanHeaders = new Headers({
    'user-agent': 'RateBot/1.0',
    'accept-language': 'vi-VN',
  });
  assert.equal(
    reviewsRateLimitKey(surrogateHeaders),
    reviewsRateLimitKey(cleanHeaders)
  );

  // normalizePositiveLimit rejects NaN, Infinity, -Infinity, -0, negative/zero, and revoked Proxy
  assert.equal(normalizePositiveLimit(45, 60), 45);
  assert.equal(normalizePositiveLimit('25', 60), 25);
  assert.equal(normalizePositiveLimit(500, 60, 100), 100);
  for (const bad of [
    Number.NaN,
    Infinity,
    -Infinity,
    -0,
    0,
    -10,
    '',
    'abc',
    '-5',
    null,
    undefined,
    makeRevokedProxy(),
  ]) {
    const normalized = normalizePositiveLimit(bad, 60);
    assert.equal(normalized, 60);
    assert.equal(Object.is(normalized, -0), false);
  }
  assert.equal(normalizePositiveLimit(Number.NaN, Number.NaN), 1);
  assert.equal(normalizePositiveLimit(Number.NaN, -0), 1);
  assert.equal(normalizePositiveLimit(Number.NaN, Infinity), 1);

  // checkReviewsReadLimit tolerates lone surrogates, control chars, and revoked Proxy cursor
  const verdict = checkReviewsReadLimit(
    `guard-key-\uD800\u0007-${'x'.repeat(500)}`,
    makeRevokedProxy() as unknown as boolean
  );
  assert.equal(typeof verdict.allowed, 'boolean');
});

test('openapi normalizeOpenApiServerOrigin and buildRateOpenApiSpec validate origins and survive prototype pollution', async () => {
  // Valid origins normalized cleanly, trailing slashes stripped linearly
  assert.equal(
    normalizeOpenApiServerOrigin('https://rate.vn'),
    'https://rate.vn'
  );
  assert.equal(
    normalizeOpenApiServerOrigin('https://rate.vn///'),
    'https://rate.vn'
  );
  assert.equal(
    normalizeOpenApiServerOrigin('https://staging.rate.vn/api/v1///'),
    'https://staging.rate.vn'
  );
  assert.equal(
    normalizeOpenApiServerOrigin('http://localhost:3000///'),
    'http://localhost:3000'
  );

  // Malicious, non-http, credentials, whitespace, control, lone surrogate, oversized, and non-string inputs fall back
  const throwingToString = {
    toString() {
      throw new Error('toString exploded');
    },
  };
  for (const badOrigin of [
    '',
    '   ',
    'javascript:alert(1)',
    'data:text/html,hi',
    'ftp://rate.vn',
    'https://user:pass@rate.vn',
    'https://@rate.vn',
    'https://rate.vn/bad\nline',
    'https://rate.vn/bad\u0007ctrl',
    'https://rate.vn\uD800',
    'https://rate.vn bad',
    `https://rate.vn/${'a'.repeat(300)}`,
    `${' '.repeat(600)}https://rate.vn`,
    null,
    undefined,
    123,
    makeRevokedProxy(),
    throwingToString,
  ]) {
    assert.equal(
      normalizeOpenApiServerOrigin(badOrigin as unknown as string),
      'https://rate.vn',
      `expected fallback for ${typeof badOrigin === 'string' ? JSON.stringify(badOrigin.slice(0, 40)) : typeof badOrigin}`
    );
  }

  // Prototype pollution with throwing setters and non-writable props must not break spec construction
  await withPollutedObjectPrototype(
    {
      parameters: {
        set() {
          throw new Error('polluted parameters setter');
        },
        get() {
          return undefined;
        },
        configurable: true,
      },
      description: {
        set() {
          throw new Error('polluted description setter');
        },
        get() {
          return 'polluted';
        },
        configurable: true,
      },
      RateItem: {
        value: 'polluted',
        writable: false,
        configurable: true,
      },
      ChainBranchSummary: {
        set() {
          throw new Error('polluted ChainBranchSummary setter');
        },
        configurable: true,
      },
      item: {
        set() {
          throw new Error('polluted item setter');
        },
        configurable: true,
      },
    },
    () => {
      const spec = buildRateOpenApiSpec('https://staging.rate.vn///');
      assert.equal(spec.openapi, '3.1.0');
      assert.equal(spec.servers[0]?.url, 'https://staging.rate.vn');
      assert.ok(spec.paths['/api/v1/rate/products']?.get);
      assert.ok(spec.components.schemas.RateItem);
      assert.ok(spec.components.schemas.ChainBranchSummary);

      const fallbackSpec = buildRateOpenApiSpec(
        makeRevokedProxy() as unknown as string
      );
      assert.equal(fallbackSpec.servers[0]?.url, 'https://rate.vn');
    }
  );
});
