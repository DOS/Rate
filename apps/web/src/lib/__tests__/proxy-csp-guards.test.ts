import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';

Object.assign(globalThis, { AsyncLocalStorage });

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://abc.supabase.co';
process.env.CSP_REPORT_SAMPLE_RATE = '1';

async function main() {
  const { NextRequest, NextResponse } = await import('next/server');
  const {
    applySupabaseSessionUpdates,
    isDirectNonLocalePath,
    isHttpsForwardedProto,
    isLocalHostHeader,
    localeProxy,
    sanitizeHostHeader,
  } = await import('../../proxy');
  const {
    CSP_HEADER,
    DEFAULT_CSP_REPORT_SAMPLE_RATE,
    buildContentSecurityPolicy,
    buildInlineScriptPolicy,
    buildPageMetaCsp,
    buildReportOnlyCsp,
    buildReportingEndpoints,
    cspReportSampleRate,
    shouldSendCspReports,
  } = await import('../csp');
  const { THEME_INIT_SCRIPT_HASH } = await import('../theme');

  // 1. Strict local-host matcher (localhost, 127.0.0.1, [::1] with optional numeric port).
  for (const validLocal of [
    'localhost',
    'LOCALHOST',
    'LocalHost:3000',
    '127.0.0.1',
    '127.0.0.1:8080',
    '[::1]',
    '[::1]:3000',
    'localhost:65535',
  ]) {
    assert.equal(
      isLocalHostHeader(validLocal),
      true,
      `${validLocal} must be recognized as local host`
    );
  }

  for (const notLocal of [
    '',
    'localhost.evil.com',
    '127.0.0.1.evil.com',
    'evil.localhost',
    '[::1].evil.com',
    'localhost:0',
    'localhost:65536',
    'localhost:abc',
    'localhost:80:80',
    'localhost@evil.com',
    ' localhost ',
    'rate.vn',
    null,
    undefined,
    123,
    `localhost:${'1'.repeat(300)}`,
  ]) {
    assert.equal(
      isLocalHostHeader(notLocal),
      false,
      `${String(notLocal)} must not be recognized as local host`
    );
  }

  // Subdomain lookalikes must NOT bypass HTTPS redirect in production mode.
  const prevNodeEnv = process.env.NODE_ENV;
  (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
  try {
    for (const bypassHost of ['localhost.evil.com', '127.0.0.1.evil.com']) {
      const res = localeProxy(
        new NextRequest(`http://${bypassHost}/smartphones`, {
          headers: { host: bypassHost },
        })
      );
      assert.equal(
        res.status,
        301,
        `${bypassHost} must not bypass HTTPS 301 redirect`
      );
      assert.equal(
        res.headers.get('location'),
        `https://${bypassHost}/smartphones`
      );
    }

    // Real local hosts skip HTTPS redirect.
    for (const localHost of [
      'localhost:3000',
      '127.0.0.1:3000',
      '[::1]:3000',
    ]) {
      const res = localeProxy(
        new NextRequest(`http://${localHost}/smartphones`, {
          headers: { host: localHost },
        })
      );
      assert.equal(res.status, 200, `${localHost} must skip HTTPS redirect`);
    }

    // 2. Strict x-forwarded-proto parsing (first comma-separated token only).
    for (const validProto of ['https', 'HTTPS', '  https  ', 'https, http']) {
      assert.equal(
        isHttpsForwardedProto(validProto),
        true,
        `${validProto} must parse as https`
      );
    }
    for (const badProto of [
      null,
      '',
      'http',
      'http, https',
      'not-https',
      'https://evil.com',
      'xhttps',
      'https '.repeat(60),
    ]) {
      assert.equal(
        isHttpsForwardedProto(badProto),
        false,
        `${String(badProto)} must not parse as https`
      );
    }

    for (const protoHeader of ['http, https', 'not-https', 'http']) {
      const res = localeProxy(
        new NextRequest('http://rate.vn/smartphones', {
          headers: {
            host: 'rate.vn',
            'x-forwarded-proto': protoHeader,
          },
        })
      );
      assert.equal(
        res.status,
        301,
        `x-forwarded-proto="${protoHeader}" must trigger 301 HTTPS redirect`
      );
      assert.equal(res.headers.get('location'), 'https://rate.vn/smartphones');
    }

    const multiHttpsRes = localeProxy(
      new NextRequest('https://rate.vn/smartphones', {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'HTTPS, http',
        },
      })
    );
    assert.equal(multiHttpsRes.status, 200);

    // 3. Host header validation and safe HTTPS 301 redirect construction.
    for (const validHost of [
      'rate.vn',
      'www.rate.vn:8443',
      '127.0.0.1:3000',
      '[::1]:3000',
      '[2001:db8::1]',
    ]) {
      assert.equal(sanitizeHostHeader(validHost), validHost);
    }

    for (const invalidHost of [
      '',
      '@evil.com',
      'rate.vn@evil.com',
      'rate.vn evil.com',
      'rate.vn\r\nX-Evil: 1',
      'rate.vn/evil',
      'rate.vn\\evil',
      'rate.vn?x=1',
      'rate.vn#frag',
      '-bad.com',
      'bad-.com',
      'rate..vn',
      'rate.vn:0',
      'rate.vn:65536',
      'rate.vn:abc',
      'a'.repeat(256),
      null,
      undefined,
      42,
    ]) {
      assert.equal(
        sanitizeHostHeader(invalidHost),
        null,
        `${String(invalidHost)} must be rejected by sanitizeHostHeader`
      );
    }

    // Malformed or empty Host headers must not cause open redirects or TypeError.
    for (const badHostHeader of [
      '',
      '@evil.com',
      'rate.vn@evil.com',
      'rate.vn/evil',
      'rate.vn\\evil',
      'rate.vn evil.com',
    ]) {
      const req = new NextRequest('http://rate.vn/smartphones?q=1', {
        headers: { host: badHostHeader },
      });
      const res = localeProxy(req);
      assert.equal(
        res.status,
        301,
        `malformed host "${badHostHeader}" falls back to req.nextUrl.host cleanly`
      );
      assert.equal(
        res.headers.get('location'),
        'https://rate.vn/smartphones?q=1'
      );
    }

    // If both Host header and req.nextUrl.host are invalid/empty, return 400 safely.
    const fakeBadReq = {
      headers: new Headers({ host: '@evil.com' }),
      nextUrl: {
        host: '',
        pathname: '/smartphones',
        search: '',
        clone() {
          throw new TypeError('invalid url');
        },
      },
      cookies: {
        get: () => undefined,
        set: () => undefined,
      },
      method: 'GET',
    } as unknown as InstanceType<typeof NextRequest>;
    const badHostRes = localeProxy(fakeBadReq);
    assert.equal(badHostRes.status, 400);
    assert.equal(badHostRes.headers.get('location'), null);

    // 4. Locale prefix stripping normalizes both / and \ so protocol-relative redirects cannot occur.
    for (const [prefixed, expectedPath] of [
      ['/en/\\evil.com', '/evil.com'],
      ['/vi/\\\\evil.com/path', '/evil.com/path'],
      ['/cs///\\evil.com', '/evil.com'],
      ['/en//evil.com', '/evil.com'],
    ] as const) {
      const req = new NextRequest('https://rate.vn/', {
        headers: { host: 'rate.vn', 'x-forwarded-proto': 'https' },
      });
      // Override nextUrl.pathname directly to simulate raw backslash segments.
      Object.defineProperty(req.nextUrl, 'pathname', {
        value: prefixed,
        writable: true,
        configurable: true,
      });
      const res = localeProxy(req);
      assert.equal(res.status, 308);
      assert.equal(
        res.headers.get('location'),
        `https://rate.vn${expectedPath}`,
        `${prefixed} must normalize leading slashes and backslashes`
      );
    }
  } finally {
    if (prevNodeEnv === undefined) {
      delete (process.env as Record<string, string | undefined>).NODE_ENV;
    } else {
      (process.env as Record<string, string | undefined>).NODE_ENV =
        prevNodeEnv;
    }
  }

  // isDirectNonLocalePath guards against non-string and oversized inputs.
  for (const badPath of [
    null,
    undefined,
    123,
    {},
    [],
    `/api/${'a'.repeat(2050)}`,
  ]) {
    assert.equal(isDirectNonLocalePath(badPath as unknown as string), false);
  }
  assert.equal(isDirectNonLocalePath('/api/health'), true);
  assert.equal(isDirectNonLocalePath('/llms.txt'), true);
  assert.equal(isDirectNonLocalePath('/.well-known/mcp.json'), true);

  // 5. refreshSupabaseSession update helper: sparse arrays, prototype pollution, throwing getters, bad entries.
  const protoHeaderDesc = Object.getOwnPropertyDescriptor(
    Object.prototype,
    'x-polluted-header'
  );
  const protoArrayDesc = Object.getOwnPropertyDescriptor(Array.prototype, '0');
  try {
    Object.defineProperty(Object.prototype, 'x-polluted-header', {
      value: 'polluted',
      enumerable: true,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Array.prototype, '0', {
      value: { name: 'polluted_cookie', value: 'bad' },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const req = new NextRequest('https://rate.vn/smartphones', {
      headers: { host: 'rate.vn', 'x-forwarded-proto': 'https' },
    });
    const res = NextResponse.next();

    const sparseCookies: unknown[] = [];
    sparseCookies[1] = { name: 'sb-access-token', value: 'valid-token' };
    sparseCookies[2] = null;
    sparseCookies[3] = { name: '', value: 'empty-name' };
    sparseCookies[4] = { name: 'bad-val', value: 123 };
    sparseCookies[5] = {
      get name() {
        throw new Error('throwing cookie getter');
      },
      value: 'boom',
    };
    const inheritedCookie = Object.create({
      name: 'inherited-name',
      value: 'inherited-val',
    });
    sparseCookies[6] = inheritedCookie;

    const mixedHeaders: Record<string, unknown> = {
      'Cache-Control': 'private, no-store',
      'X-Number-Header': 42,
      'Invalid\r\nHeader': 'boom',
    };
    Object.defineProperty(mixedHeaders, 'X-Throw', {
      enumerable: true,
      get() {
        throw new Error('throwing header getter');
      },
    });

    applySupabaseSessionUpdates(req, res, sparseCookies, mixedHeaders);

    assert.equal(req.cookies.get('sb-access-token')?.value, 'valid-token');
    assert.equal(res.cookies.get('sb-access-token')?.value, 'valid-token');
    assert.equal(res.cookies.get('polluted_cookie'), undefined);
    assert.equal(res.cookies.get('inherited-name'), undefined);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('x-polluted-header'), null);
    assert.equal(res.headers.get('x-number-header'), null);

    // Non-array cookies and non-object headers are ignored without throwing.
    applySupabaseSessionUpdates(req, res, 'not-an-array', null);
    applySupabaseSessionUpdates(req, res, null, ['not-a-record']);
  } finally {
    if (protoHeaderDesc) {
      Object.defineProperty(
        Object.prototype,
        'x-polluted-header',
        protoHeaderDesc
      );
    } else {
      delete (Object.prototype as Record<string, unknown>)['x-polluted-header'];
    }
    if (protoArrayDesc) {
      Object.defineProperty(Array.prototype, '0', protoArrayDesc);
    } else {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
    }
  }

  // 6. CSP guards: nonce bounds, throwing getters, sample rate strictness, random throwing, originOf > 2048.
  assert.match(
    buildContentSecurityPolicy('n0nce'),
    /script-src 'self' 'nonce-n0nce' /
  );
  assert.match(buildContentSecurityPolicy('x'), /script-src 'self' 'nonce-x' /);
  assert.doesNotMatch(
    buildContentSecurityPolicy('a'.repeat(257)),
    /'nonce-/,
    'oversized nonce (> 256) is stripped'
  );
  assert.match(
    buildContentSecurityPolicy('a'.repeat(256)),
    /'nonce-a{256}'/,
    '256-char alphanumeric nonce is accepted'
  );

  // Throwing getters on options objects must be swallowed cleanly.
  const throwingOpts: Record<string, unknown> = {};
  for (const key of [
    'dev',
    'preview',
    'report',
    'cached',
    'supabaseUrl',
    'scriptHashes',
    'reportUri',
    'reportTo',
    'rate',
    'random',
  ]) {
    Object.defineProperty(throwingOpts, key, {
      enumerable: true,
      get() {
        throw new Error(`boom:${key}`);
      },
    });
  }

  assert.equal(buildPageMetaCsp(throwingOpts), buildPageMetaCsp());
  assert.equal(
    buildContentSecurityPolicy('n0nce', throwingOpts),
    buildContentSecurityPolicy('n0nce')
  );
  assert.equal(
    buildInlineScriptPolicy(throwingOpts),
    buildInlineScriptPolicy()
  );
  assert.equal(
    buildReportOnlyCsp('n0nce', throwingOpts),
    buildReportOnlyCsp('n0nce')
  );
  assert.equal(
    buildReportingEndpoints(throwingOpts),
    buildReportingEndpoints()
  );
  assert.equal(shouldSendCspReports(throwingOpts), false);

  // Throwing getter inside scriptHashes array is skipped while valid hashes pass through.
  const hashesWithThrowingEntry: string[] = [];
  Object.defineProperty(hashesWithThrowingEntry, 0, {
    enumerable: true,
    get() {
      throw new Error('boom-hash');
    },
  });
  hashesWithThrowingEntry[1] = "'sha256-goodHash123=='";
  const cspWithThrowingHash = buildContentSecurityPolicy('n0nce', {
    scriptHashes: hashesWithThrowingEntry,
  });
  assert.match(cspWithThrowingHash, /'sha256-goodHash123=='/);
  assert.match(
    cspWithThrowingHash,
    new RegExp(THEME_INIT_SCRIPT_HASH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  );

  // cspReportSampleRate strictness: trimmed finite decimals in [0, 1], length <= 64.
  assert.equal(cspReportSampleRate('0'), 0);
  assert.equal(cspReportSampleRate('1'), 1);
  assert.equal(cspReportSampleRate(' 0.25 '), 0.25);
  assert.equal(cspReportSampleRate('.5'), 0.5);
  for (const badRate of [
    '0x1',
    '0b1',
    '0o1',
    '1e-1',
    '1e0',
    '+0.5',
    '-0.1',
    '1.01',
    'Infinity',
    'NaN',
    `0.${'5'.repeat(65)}`,
    ' '.repeat(65),
    null,
    undefined,
    0.5,
  ]) {
    assert.equal(
      cspReportSampleRate(badRate as unknown as string),
      DEFAULT_CSP_REPORT_SAMPLE_RATE,
      `cspReportSampleRate(${String(badRate)}) must fall back to default`
    );
  }

  // shouldSendCspReports guards against throwing random and non-finite return values.
  assert.equal(
    shouldSendCspReports(0.5, () => {
      throw new Error('rng failed');
    }),
    false
  );
  assert.equal(
    shouldSendCspReports(0.5, () => Number.POSITIVE_INFINITY),
    false
  );
  assert.equal(
    shouldSendCspReports(0.5, () => Number.NaN),
    false
  );
  assert.equal(
    shouldSendCspReports(0.5, 'not-a-fn' as unknown as () => number),
    false
  );
  assert.equal(
    shouldSendCspReports(Number.POSITIVE_INFINITY, () => 0),
    false
  );

  // originOf rejects oversized (> 2048) URLs and accepts valid URLs <= 2048.
  const longValidSupabaseUrl = `https://abc.supabase.co/${'a'.repeat(1000)}`;
  assert.match(
    buildContentSecurityPolicy('n0nce', { supabaseUrl: longValidSupabaseUrl }),
    /connect-src 'self' https:\/\/abc\.supabase\.co wss:\/\/abc\.supabase\.co/
  );
  const oversizedSupabaseUrl = `https://abc.supabase.co/${'a'.repeat(2050)}`;
  assert.match(
    buildContentSecurityPolicy('n0nce', { supabaseUrl: oversizedSupabaseUrl }),
    /connect-src 'self';/
  );

  // CSP_HEADER and buildReportOnlyCsp ordering remain intact.
  assert.equal(CSP_HEADER, 'Content-Security-Policy-Report-Only');
  assert.match(
    buildReportOnlyCsp('n0nce'),
    /^default-src 'self'; script-src 'self' 'nonce-n0nce' /
  );

  console.warn('  ✅ proxy and CSP security guards suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
