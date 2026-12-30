import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Next's build-time matcher compiler reads AsyncLocalStorage from globalThis.
Object.assign(globalThis, { AsyncLocalStorage });

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://abc.supabase.co';

async function main() {
  const { NextRequest } = await import('next/server');
  const { getMiddlewareMatchers } = (await import(
    'next/dist/build/analysis/get-page-static-info' as string
  )) as {
    getMiddlewareMatchers: (
      matchers: Array<
        | string
        | {
            source: string;
            has?: Array<{ type: string; key?: string; value?: string }>;
          }
      >,
      options: { i18n?: undefined }
    ) => Array<{
      regexp: string;
      originalSource: string;
      has?: Array<{ type: string; key?: string; value?: string }>;
    }>;
  };

  const {
    config: proxyConfig,
    extractNormalizedHostname,
    isMcpAliasPath,
    localeProxy,
    prefersMcpSubdomainMarkdown,
    proxy,
    sanitizeForwardedHostHeader,
  } = await import('../../proxy');
  const { default: robots } = await import('../robots');

  const compiledMatchers = getMiddlewareMatchers(proxyConfig.matcher, {
    i18n: undefined,
  }).map((m) => ({
    regex: new RegExp(m.regexp),
    has: m.has,
  }));

  const matchesProxy = (pathname: string, host = 'rate.vn'): boolean => {
    const normalizedHost = host.split(':', 1)[0]!.toLowerCase();
    return compiledMatchers.some(({ regex, has }) => {
      if (!regex.test(pathname)) return false;
      if (!has || has.length === 0) return true;
      return has.every((condition) => {
        if (condition.type !== 'host' || !condition.value) return false;
        return new RegExp(`^${condition.value}$`).test(normalizedHost);
      });
    });
  };

  const makeReq = (
    url: string,
    options?: {
      method?: string;
      headers?: Record<string, string>;
    }
  ) =>
    new NextRequest(url, {
      method: options?.method ?? 'GET',
      headers: {
        'x-forwarded-proto': 'https',
        ...options?.headers,
      },
    });

  // 1. Host header parsing, normalization, and validation guards
  assert.equal(sanitizeForwardedHostHeader('api.rate.vn'), 'api.rate.vn');
  assert.equal(
    sanitizeForwardedHostHeader('MCP.RATE.VN:443, edge.internal'),
    'MCP.RATE.VN:443'
  );
  assert.equal(sanitizeForwardedHostHeader(''), null);
  assert.equal(sanitizeForwardedHostHeader(null), null);
  assert.equal(
    sanitizeForwardedHostHeader('api.rate.vn\r\nX-Injected: 1'),
    null
  );
  assert.equal(sanitizeForwardedHostHeader('api.rate.vn\u0000'), null);
  assert.equal(sanitizeForwardedHostHeader('api.rate.vn\uD800'), null);
  assert.equal(sanitizeForwardedHostHeader('__proto__, api.rate.vn'), null);
  assert.equal(sanitizeForwardedHostHeader('api.rate.vn, constructor'), null);
  assert.equal(sanitizeForwardedHostHeader('api.rate.vn/evil'), null);
  assert.equal(sanitizeForwardedHostHeader('user@api.rate.vn'), null);

  assert.equal(extractNormalizedHostname('API.RATE.VN'), 'api.rate.vn');
  assert.equal(extractNormalizedHostname('mcp.rate.vn:443'), 'mcp.rate.vn');
  assert.equal(extractNormalizedHostname('rate.vn:8443'), 'rate.vn');
  assert.equal(
    extractNormalizedHostname('api.rate.vn.evil.com'),
    'api.rate.vn.evil.com'
  );
  assert.equal(extractNormalizedHostname('api.rate.vn:99999'), null);
  assert.equal(extractNormalizedHostname('bad host'), null);
  assert.equal(extractNormalizedHostname('prototype'), null);

  assert.equal(isMcpAliasPath('/mcp'), true);
  assert.equal(isMcpAliasPath('/mcp/'), true);
  assert.equal(isMcpAliasPath('/MCP'), true);
  assert.equal(isMcpAliasPath('/MCP/'), true);
  assert.equal(isMcpAliasPath('/mcp/extra'), false);
  assert.equal(isMcpAliasPath('/api/mcp'), false);
  assert.equal(isMcpAliasPath('/mcp/../admin'), false);
  assert.equal(isMcpAliasPath('/mcp%2f..'), false);
  assert.equal(isMcpAliasPath('/mcp\u0000'), false);

  // 2. Compiled proxy matcher covers subdomains (including dotted paths) without widening rate.vn
  for (const host of ['api.rate.vn', 'mcp.rate.vn', 'API.RATE.VN:443']) {
    for (const p of [
      '/',
      '/mcp',
      '/mcp/',
      '/api/mcp',
      '/health',
      '/api/health',
      '/v1/openapi.json',
      '/v1/products/nokia-8.1',
      '/v1/merchants/anker.vn',
      '/api/v1/rate/openapi.json',
      '/.well-known/mcp.json',
      '/.well-known/agent-card.json',
      '/.well-known/ai-plugin.json',
      '/.well-known/api-catalog',
      '/.well-known/security.txt',
      '/foo.png',
      '/robots.txt',
      '/sitemap.xml',
      '/smartphones',
    ]) {
      assert.equal(
        matchesProxy(p, host),
        true,
        `${host}${p} must enter proxy.ts`
      );
    }
  }
  assert.equal(matchesProxy('/mcp', 'rate.vn'), true);
  assert.equal(matchesProxy('/mcp/', 'rate.vn'), true);
  assert.equal(matchesProxy('/api/mcp', 'rate.vn'), false);
  assert.equal(matchesProxy('/foo.png', 'rate.vn'), false);
  assert.equal(matchesProxy('/sitemap.xml', 'rate.vn'), false);
  assert.equal(matchesProxy('/foo.png', 'api.rate.vn.evil.com'), false);

  // 3. Main domain rate.vn/mcp and rate.vn/mcp/ alias behavior
  for (const path of ['/mcp', '/mcp/', '/MCP']) {
    for (const method of ['POST', 'GET', 'OPTIONS', 'DELETE']) {
      const req = makeReq(`https://rate.vn${path}?session=abc`, {
        method,
        headers: {
          host: 'rate.vn',
          accept: 'application/json, text/event-stream',
          'content-security-policy': "default-src 'none'",
          'content-security-policy-report-only': "default-src 'none'",
          cookie: 'sb-abc-auth-token=stale-session-cookie',
        },
      });
      const res = localeProxy(req);
      assert.equal(
        res.status,
        200,
        `${method} rate.vn${path} must rewrite cleanly`
      );
      assert.equal(
        res.headers.get('x-middleware-rewrite'),
        'https://rate.vn/api/mcp?session=abc',
        `${method} rate.vn${path} must rewrite internally to /api/mcp preserving query`
      );
      assert.equal(
        res.headers.get('location'),
        null,
        `${method} rate.vn${path} must not trigger locale redirect`
      );
      assert.equal(
        res.headers.get('set-cookie'),
        null,
        `${method} rate.vn${path} must not set locale or session cookies`
      );
      assert.equal(
        res.headers.get('x-robots-tag'),
        'noindex, nofollow',
        'main domain /mcp alias must send X-Robots-Tag: noindex, nofollow'
      );
      assert.equal(
        req.headers.get('content-security-policy'),
        null,
        'client CSP header must be stripped on /mcp alias'
      );
    }
  }

  // proxy() must skip refreshSupabaseSession for /mcp alias and dedicated subdomains
  // even when a Supabase auth cookie is present and no network is available.
  {
    const prevFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error(
        'fetch should not be called for /mcp or dedicated subdomains'
      );
    }) as typeof fetch;
    try {
      for (const req of [
        makeReq('https://rate.vn/mcp', {
          method: 'POST',
          headers: {
            host: 'rate.vn',
            cookie: 'sb-abc-auth-token=fake-token',
          },
        }),
        makeReq('https://mcp.rate.vn/', {
          method: 'POST',
          headers: {
            host: 'mcp.rate.vn',
            cookie: 'sb-abc-auth-token=fake-token',
          },
        }),
        makeReq('https://api.rate.vn/v1/products', {
          method: 'GET',
          headers: {
            host: 'api.rate.vn',
            cookie: 'sb-abc-auth-token=fake-token',
          },
        }),
      ]) {
        const res = await proxy(req);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('set-cookie'), null);
      }
      assert.equal(
        fetchCalls,
        0,
        'Supabase session refresh must never run on /mcp alias, mcp.rate.vn, or api.rate.vn'
      );
    } finally {
      globalThis.fetch = prevFetch;
    }
  }

  // 4. robots.ts disallows POST-only /mcp and /api/mcp and bare /api/v1/rate/og$ while allowing /api/v1/rate/og? and /.well-known/mcp.json
  {
    const prevVercelEnv = process.env.VERCEL_ENV;
    try {
      process.env.VERCEL_ENV = 'production';
      const prodRobots = robots();
      assert.ok(Array.isArray(prodRobots.rules));
      for (const rule of prodRobots.rules) {
        const allowList = Array.isArray(rule.allow)
          ? rule.allow
          : rule.allow
            ? [rule.allow]
            : [];
        const disallowList = Array.isArray(rule.disallow)
          ? rule.disallow
          : rule.disallow
            ? [rule.disallow]
            : [];
        assert.ok(
          allowList.includes('/mcp'),
          `robots.ts must allow dedicated /mcp docs page for ${String(rule.userAgent)}`
        );
        assert.equal(
          allowList.includes('/api/mcp'),
          false,
          `robots.ts must not invite GET crawlers onto POST-only /api/mcp for ${String(rule.userAgent)}`
        );
        assert.ok(
          allowList.includes('/.well-known/mcp.json'),
          `robots.ts must continue allowing /.well-known/mcp.json for ${String(rule.userAgent)}`
        );
        assert.ok(
          allowList.includes('/.well-known/mcp/server-card.json'),
          `robots.ts must allow /.well-known/mcp/server-card.json for ${String(rule.userAgent)}`
        );
        assert.ok(
          allowList.includes('/api/v1/rate/og?'),
          `robots.ts must explicitly allow parameterized /api/v1/rate/og? for ${String(rule.userAgent)}`
        );
        for (const requiredDisallow of [
          '/api/mcp$',
          '/api/mcp/',
          '/api/mcp?',
          '/api/v1/rate/og$',
        ]) {
          assert.ok(
            disallowList.includes(requiredDisallow),
            `robots.ts must disallow ${requiredDisallow} for ${String(rule.userAgent)}`
          );
        }
      }
    } finally {
      if (prevVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = prevVercelEnv;
    }
  }

  // 5. mcp.rate.vn dedicated subdomain routing
  for (const [hostHeader, fwdHost] of [
    ['mcp.rate.vn', undefined],
    ['MCP.RATE.VN:443', undefined],
    ['rate.vn', 'mcp.rate.vn'],
    ['internal.vercel.app', 'mcp.rate.vn, edge.vercel.internal'],
  ] as const) {
    const baseHeaders: Record<string, string> = { host: hostHeader };
    if (fwdHost) baseHeaders['x-forwarded-host'] = fwdHost;

    for (const mcpPath of ['/', '/mcp', '/mcp/', '/api/mcp/']) {
      const res = localeProxy(
        makeReq(`https://mcp.rate.vn${mcpPath}?foo=1`, {
          method: 'POST',
          headers: baseHeaders,
        })
      );
      assert.equal(res.status, 200, `mcp.rate.vn${mcpPath} must succeed`);
      assert.equal(
        res.headers.get('x-middleware-rewrite'),
        'https://mcp.rate.vn/api/mcp?foo=1',
        `mcp.rate.vn${mcpPath} must rewrite internally to /api/mcp`
      );
      assert.equal(
        res.headers.get('x-robots-tag'),
        'noindex, nofollow',
        `mcp.rate.vn${mcpPath} must send X-Robots-Tag: noindex, nofollow`
      );
    }

    // Exact /api/mcp passes through directly with noindex
    {
      const res = localeProxy(
        makeReq('https://mcp.rate.vn/api/mcp?foo=1', {
          method: 'POST',
          headers: baseHeaders,
        })
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-middleware-next'), '1');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    }

    for (const wkPath of [
      '/.well-known/mcp.json',
      '/.well-known/mcp/server-card.json',
      '/.well-known/agent-card.json',
      '/.well-known/ai-plugin.json',
      '/.well-known/api-catalog',
      '/.well-known/security.txt',
    ]) {
      const res = localeProxy(
        makeReq(`https://mcp.rate.vn${wkPath}`, {
          method: 'GET',
          headers: baseHeaders,
        })
      );
      assert.equal(res.status, 200, `mcp.rate.vn${wkPath} must pass through`);
      assert.equal(
        res.headers.get('x-middleware-next'),
        '1',
        `mcp.rate.vn${wkPath} must pass through via NextResponse.next()`
      );
      assert.equal(
        res.headers.get('x-robots-tag'),
        'noindex, nofollow',
        `mcp.rate.vn${wkPath} must send X-Robots-Tag: noindex, nofollow`
      );
    }
  }

  // Case-insensitive well-known paths on mcp.rate.vn rewrite to canonical lowercase
  for (const [rawPath, expectedPath] of [
    ['/.WELL-KNOWN/MCP.JSON', '/.well-known/mcp.json'],
    ['/.WELL-KNOWN/API-CATALOG', '/.well-known/api-catalog'],
    ['/.Well-Known/Security.TXT', '/.well-known/security.txt'],
  ] as const) {
    const res = localeProxy(
      makeReq(`https://mcp.rate.vn${rawPath}`, {
        headers: { host: 'mcp.rate.vn' },
      })
    );
    assert.equal(
      res.headers.get('x-middleware-rewrite'),
      `https://mcp.rate.vn${expectedPath}`
    );
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  // Dedicated 200 text/plain robots.txt on mcp.rate.vn
  {
    const expectedMcpDiscoveryLink =
      '</.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/api-catalog>; rel="api-catalog", <https://api.rate.vn/v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", </llms.txt>; rel="alternate"; type="text/plain", </llms-full.txt>; rel="alternate"; type="text/plain"';
    for (const robotsPath of ['/robots.txt', '/ROBOTS.TXT']) {
      const res = localeProxy(
        makeReq(`https://mcp.rate.vn${robotsPath}`, {
          method: 'GET',
          headers: { host: 'mcp.rate.vn' },
        })
      );
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('content-type'),
        'text/plain; charset=utf-8'
      );
      assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('access-control-expose-headers'),
        'Content-Signal, Link'
      );
      assert.equal(
        res.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes'
      );
      assert.equal(res.headers.get('link'), expectedMcpDiscoveryLink);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = await res.text();
      assert.equal(
        body,
        [
          'User-agent: *',
          'Allow: /.well-known/mcp.json$',
          'Allow: /.well-known/mcp/server-card.json$',
          'Allow: /.well-known/agent-card.json$',
          'Allow: /.well-known/ai-plugin.json$',
          'Allow: /.well-known/api-catalog$',
          'Allow: /.well-known/security.txt$',
          'Allow: /llms.txt$',
          'Allow: /llms-full.txt$',
          'Disallow: /',
          '',
        ].join('\n')
      );
    }

    const headRes = localeProxy(
      makeReq('https://mcp.rate.vn/robots.txt', {
        method: 'HEAD',
        headers: { host: 'mcp.rate.vn' },
      })
    );
    assert.equal(headRes.status, 200);
    assert.equal(
      headRes.headers.get('content-type'),
      'text/plain; charset=utf-8'
    );
    assert.equal(headRes.headers.get('cache-control'), 'public, max-age=3600');
    assert.equal(
      headRes.headers.get('access-control-expose-headers'),
      'Content-Signal, Link'
    );
    assert.equal(
      headRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(headRes.headers.get('link'), expectedMcpDiscoveryLink);
    assert.equal(headRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await headRes.text(), '');

    const optionsRes = localeProxy(
      makeReq('https://mcp.rate.vn/robots.txt', {
        method: 'OPTIONS',
        headers: { host: 'mcp.rate.vn' },
      })
    );
    assert.equal(optionsRes.status, 204);
    assert.equal(optionsRes.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.equal(
      optionsRes.headers.get('access-control-expose-headers'),
      'Content-Signal, Link'
    );
    assert.equal(
      optionsRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(optionsRes.headers.get('link'), expectedMcpDiscoveryLink);
    assert.equal(optionsRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(optionsRes.headers.get('x-content-type-options'), 'nosniff');

    const postRes = localeProxy(
      makeReq('https://mcp.rate.vn/robots.txt', {
        method: 'POST',
        headers: { host: 'mcp.rate.vn' },
      })
    );
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.equal(postRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      postRes.headers.get('access-control-expose-headers'),
      'Content-Signal, Link'
    );
    assert.equal(
      postRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(postRes.headers.get('link'), expectedMcpDiscoveryLink);
    assert.equal(postRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  // Non-MCP paths on mcp.rate.vn MUST return JSON 404 (never HTML)
  for (const blockedPath of [
    '/smartphones',
    '/vi/smartphones',
    '/developers',
    '/v1/products',
    '/v1/openapi.json',
    '/api/v1/rate/products',
    '/health',
    '/.well-known/security.txt/extra',
    '/.well-known/unknown.txt',
    '/sitemap.xml',
    '/foo.png',
    '/mcp/extra',
    '/mcp/%2e%2e/admin',
  ]) {
    const res = localeProxy(
      makeReq(`https://mcp.rate.vn${blockedPath}`, {
        method: 'GET',
        headers: { host: 'mcp.rate.vn' },
      })
    );
    assert.equal(res.status, 404, `mcp.rate.vn${blockedPath} must return 404`);
    assert.equal(
      res.headers.get('content-type'),
      'application/json; charset=utf-8',
      `mcp.rate.vn${blockedPath} must return JSON`
    );
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      res.headers.get('access-control-expose-headers'),
      'Content-Signal, Link'
    );
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const body = (await res.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(body.error.code, 'NOT_FOUND');
    assert.equal(
      body.error.message,
      'Use POST https://mcp.rate.vn for MCP JSON-RPC 2.0.'
    );
  }

  // HEAD 404 on mcp.rate.vn returns empty body
  {
    const res = localeProxy(
      makeReq('https://mcp.rate.vn/smartphones', {
        method: 'HEAD',
        headers: { host: 'mcp.rate.vn' },
      })
    );
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('vary'), 'Accept');
    assert.equal(await res.text(), '');
  }

  // 5b. mcp.rate.vn Markdown discovery, Vary: Accept, /llms.txt, /llms-full.txt, Link/Content-Signal, and Markdown 404s (#4589, #4623)
  {
    const expectedExposeHeaders = 'Content-Signal, X-Markdown-Tokens, Link';
    const expectedContentSignal = 'ai-train=yes, search=yes, ai-input=yes';
    const expectedMcpDiscoveryLink =
      '</.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/api-catalog>; rel="api-catalog", <https://api.rate.vn/v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", </llms.txt>; rel="alternate"; type="text/plain", </llms-full.txt>; rel="alternate"; type="text/plain"';

    for (const mdPath of ['/', '/mcp', '/mcp/']) {
      const res = localeProxy(
        makeReq(`https://mcp.rate.vn${mdPath}`, {
          method: 'GET',
          headers: {
            host: 'mcp.rate.vn',
            accept: 'text/markdown',
          },
        })
      );
      assert.equal(res.status, 200, `GET mcp.rate.vn${mdPath} markdown 200`);
      assert.equal(
        res.headers.get('content-type'),
        'text/markdown; charset=utf-8'
      );
      assert.equal(res.headers.get('vary'), 'Accept');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('access-control-expose-headers'),
        expectedExposeHeaders
      );
      assert.equal(res.headers.get('content-signal'), expectedContentSignal);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('link'), expectedMcpDiscoveryLink);
      assert.ok(Number(res.headers.get('x-markdown-tokens')) > 0);
      const body = await res.text();
      assert.ok(body.includes('https://rate.vn/mcp'));
      assert.ok(body.includes('https://rate.vn/llms.txt'));
      assert.ok(body.includes('https://rate.vn/developers'));
      assert.ok(
        body.includes('https://rate.vn/.well-known/mcp/server-card.json')
      );
    }

    // HEAD with Accept: text/markdown returns 200 with empty body and Vary: Accept
    const headMdRes = localeProxy(
      makeReq('https://mcp.rate.vn/', {
        method: 'HEAD',
        headers: {
          host: 'mcp.rate.vn',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(headMdRes.status, 200);
    assert.equal(
      headMdRes.headers.get('content-type'),
      'text/markdown; charset=utf-8'
    );
    assert.equal(headMdRes.headers.get('vary'), 'Accept');
    assert.equal(headMdRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      headMdRes.headers.get('access-control-expose-headers'),
      expectedExposeHeaders
    );
    assert.equal(
      headMdRes.headers.get('content-signal'),
      expectedContentSignal
    );
    assert.equal(headMdRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headMdRes.headers.get('link'), expectedMcpDiscoveryLink);
    assert.ok(Number(headMdRes.headers.get('x-markdown-tokens')) > 0);
    assert.equal(await headMdRes.text(), '');

    // Backward compatibility: POST, SSE, JSON, equal-q JSON/SSE, and */* still rewrite to /api/mcp with Vary: Accept, Link, and Content-Signal
    for (const [method, accept] of [
      ['POST', 'text/markdown'],
      ['POST', 'application/json, text/event-stream'],
      ['GET', 'text/event-stream'],
      ['GET', 'application/json'],
      ['GET', 'application/json, text/markdown'],
      ['GET', 'text/event-stream, text/markdown'],
      ['GET', '*/*'],
      ['GET', ''],
    ] as const) {
      const headers: Record<string, string> = { host: 'mcp.rate.vn' };
      if (accept) headers.accept = accept;
      const res = localeProxy(
        makeReq('https://mcp.rate.vn/', { method, headers })
      );
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('x-middleware-rewrite'),
        'https://mcp.rate.vn/api/mcp',
        `${method} Accept:${accept || '<none>'} must rewrite to /api/mcp`
      );
      assert.equal(res.headers.get('vary'), 'Accept');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(
        res.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes'
      );
      assert.equal(res.headers.get('link'), expectedMcpDiscoveryLink);
    }

    // Fail-closed Accept header parsing regression tests (#6818)
    for (const [acceptHeader, expected] of [
      ['text/markdown; foo="bar, application/json', false],
      ['text/markdown; foo="bar\\', false],
      ['text/markdown; foo="bar\\\\\\"', false],
      ['text/markdown; q=0.9, application/json; foo="unterminated', false],
      ['text/markdown; foo="bar\\\\", application/json; q=0.5', true],
      ['text/markdown; foo="a\\"b,application/json;q=1"; q=0.8', true],
      ['text/markdown; foo="a;q=0"; q=0.9', true],
      ['text/markdown; q=1; q=0', false],
      ['text/markdown; q=0; q=1', true],
      ['text/markdown; q=0.8, application/json; q=0.2; q=0.9', false],
      ['text/markdown; q=1.', false],
      ['text/markdown; q=0.', false],
      ['text/markdown; q=0.5, application/json; q=1.', false],
      ['text/markdown; q=1; q=1.', false],
      ['text/markdown; q=1; q=bad', false],
      ['text/markdown; q=bad; q=1', false],
      ['text/markdown; q=1, application/json; q=bad', false],
    ] as const) {
      assert.equal(
        prefersMcpSubdomainMarkdown(acceptHeader),
        expected,
        `prefersMcpSubdomainMarkdown(${JSON.stringify(acceptHeader)})`
      );
    }

    for (const malformedAccept of [
      'text/markdown; foo="bar, application/json',
      'text/markdown; foo="bar\\',
      'text/markdown; q=1; q=0',
      'text/markdown; q=1.',
    ]) {
      const res = localeProxy(
        makeReq('https://mcp.rate.vn/', {
          method: 'GET',
          headers: {
            host: 'mcp.rate.vn',
            accept: malformedAccept,
          },
        })
      );
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('x-middleware-rewrite'),
        'https://mcp.rate.vn/api/mcp',
        `GET mcp.rate.vn/ with ${JSON.stringify(malformedAccept)} must fail closed to /api/mcp`
      );
    }

    // /llms.txt and /llms-full.txt exposed on mcp.rate.vn (case-insensitive & trailing-slash normalized)
    for (const [canonicalPath, upperPath, trailingPath] of [
      ['/llms.txt', '/LLMS.TXT', '/llms.txt/'],
      ['/llms-full.txt', '/LLMS-FULL.TXT', '/llms-full.txt/'],
    ] as const) {
      const exactRes = localeProxy(
        makeReq(`https://mcp.rate.vn${canonicalPath}`, {
          method: 'GET',
          headers: { host: 'mcp.rate.vn' },
        })
      );
      assert.equal(exactRes.status, 200);
      assert.equal(exactRes.headers.get('x-middleware-next'), '1');
      assert.equal(exactRes.headers.get('x-robots-tag'), 'noindex, nofollow');

      for (const variantPath of [upperPath, trailingPath]) {
        const variantRes = localeProxy(
          makeReq(`https://mcp.rate.vn${variantPath}`, {
            method: 'GET',
            headers: { host: 'mcp.rate.vn' },
          })
        );
        assert.equal(variantRes.status, 200);
        assert.equal(
          variantRes.headers.get('x-middleware-rewrite'),
          `https://mcp.rate.vn${canonicalPath}`
        );
        assert.equal(
          variantRes.headers.get('x-robots-tag'),
          'noindex, nofollow'
        );
      }
    }

    // Nonexistent path with Accept: text/markdown returns 404 text/markdown with >= 20 chars and canonical links
    const notFoundMdRes = localeProxy(
      makeReq('https://mcp.rate.vn/nonexistent-endpoint', {
        method: 'GET',
        headers: {
          host: 'mcp.rate.vn',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(notFoundMdRes.status, 404);
    assert.equal(
      notFoundMdRes.headers.get('content-type'),
      'text/markdown; charset=utf-8'
    );
    assert.equal(notFoundMdRes.headers.get('vary'), 'Accept');
    assert.equal(notFoundMdRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      notFoundMdRes.headers.get('access-control-expose-headers'),
      expectedExposeHeaders
    );
    assert.equal(
      notFoundMdRes.headers.get('content-signal'),
      expectedContentSignal
    );
    assert.equal(
      notFoundMdRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    assert.ok(Number(notFoundMdRes.headers.get('x-markdown-tokens')) > 0);
    assert.equal(notFoundMdRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      notFoundMdRes.headers.get('x-robots-tag'),
      'noindex, nofollow'
    );
    const notFoundMdBody = await notFoundMdRes.text();
    assert.ok(notFoundMdBody.length >= 20);
    assert.ok(notFoundMdBody.includes('https://rate.vn/mcp'));
    assert.ok(notFoundMdBody.includes('https://rate.vn/llms.txt'));
    assert.ok(notFoundMdBody.includes('https://rate.vn/developers'));

    const headNotFoundMdRes = localeProxy(
      makeReq('https://mcp.rate.vn/nonexistent-endpoint', {
        method: 'HEAD',
        headers: {
          host: 'mcp.rate.vn',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(headNotFoundMdRes.status, 404);
    assert.equal(
      headNotFoundMdRes.headers.get('content-type'),
      'text/markdown; charset=utf-8'
    );
    assert.equal(headNotFoundMdRes.headers.get('vary'), 'Accept');
    assert.equal(
      headNotFoundMdRes.headers.get('access-control-allow-origin'),
      '*'
    );
    assert.equal(
      headNotFoundMdRes.headers.get('access-control-expose-headers'),
      expectedExposeHeaders
    );
    assert.equal(
      headNotFoundMdRes.headers.get('content-signal'),
      expectedContentSignal
    );
    assert.equal(
      headNotFoundMdRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    assert.ok(Number(headNotFoundMdRes.headers.get('x-markdown-tokens')) > 0);
    assert.equal(await headNotFoundMdRes.text(), '');
  }

  // 5c. Main-domain /mcp Markdown and 404 Markdown fallback expose CORS, Content-Signal, and nosniff headers (#6580)
  {
    const expectedExposeHeaders = 'Content-Signal, X-Markdown-Tokens, Link';
    const expectedContentSignal = 'ai-train=yes, search=yes, ai-input=yes';
    const expectedApiDiscoveryLink =
      '</.well-known/api-catalog>; rel="api-catalog", <https://api.rate.vn/v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", </llms.txt>; rel="alternate"; type="text/plain", </llms-full.txt>; rel="alternate"; type="text/plain", </opensearch.xml>; rel="search"; type="application/opensearchdescription+xml"';
    const expectedMcpLink = `${expectedApiDiscoveryLink}, <https://rate.vn/mcp>; rel="canonical"`;

    for (const mcpPath of ['/mcp', '/mcp/']) {
      for (const method of ['GET', 'HEAD'] as const) {
        const res = localeProxy(
          makeReq(`https://rate.vn${mcpPath}`, {
            method,
            headers: {
              host: 'rate.vn',
              accept: 'text/markdown',
            },
          })
        );
        assert.equal(
          res.status,
          200,
          `${method} rate.vn${mcpPath} markdown must return 200`
        );
        assert.equal(
          res.headers.get('content-type'),
          'text/markdown; charset=utf-8'
        );
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        assert.equal(
          res.headers.get('access-control-expose-headers'),
          expectedExposeHeaders
        );
        assert.equal(res.headers.get('content-signal'), expectedContentSignal);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('vary'), 'Accept');
        assert.equal(res.headers.get('link'), expectedMcpLink);
        assert.ok(Number(res.headers.get('x-markdown-tokens')) > 0);
        const body = await res.text();
        if (method === 'HEAD') {
          assert.equal(body, '');
        } else {
          assert.ok(body.includes('https://rate.vn/mcp'));
        }
      }
    }

    for (const method of ['GET', 'HEAD'] as const) {
      const res = localeProxy(
        makeReq('https://rate.vn/nonexistent-markdown-page', {
          method,
          headers: {
            host: 'rate.vn',
            accept: 'text/markdown',
            'accept-language': 'en-US,en;q=0.9',
          },
        })
      );
      assert.equal(
        res.status,
        404,
        `${method} rate.vn/nonexistent-markdown-page must return 404`
      );
      assert.equal(
        res.headers.get('content-type'),
        'text/markdown; charset=utf-8'
      );
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('access-control-expose-headers'),
        expectedExposeHeaders
      );
      assert.equal(res.headers.get('content-signal'), expectedContentSignal);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex');
      assert.equal(res.headers.get('vary'), 'Accept, Accept-Language');
      assert.equal(res.headers.get('link'), expectedApiDiscoveryLink);
      assert.ok(Number(res.headers.get('x-markdown-tokens')) > 0);
      const body = await res.text();
      if (method === 'HEAD') {
        assert.equal(body, '');
      } else {
        assert.ok(body.length >= 20);
      }
    }

    const cookie404Res = localeProxy(
      makeReq('https://rate.vn/nonexistent-markdown-page', {
        method: 'GET',
        headers: {
          host: 'rate.vn',
          accept: 'text/markdown',
          cookie: 'NEXT_LOCALE=vi',
        },
      })
    );
    assert.equal(cookie404Res.status, 404);
    assert.equal(cookie404Res.headers.get('vary'), 'Accept');
    assert.equal(cookie404Res.headers.get('link'), expectedApiDiscoveryLink);
    assert.equal(cookie404Res.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      cookie404Res.headers.get('access-control-expose-headers'),
      expectedExposeHeaders
    );
    assert.equal(
      cookie404Res.headers.get('content-signal'),
      expectedContentSignal
    );
    assert.equal(cookie404Res.headers.get('x-content-type-options'), 'nosniff');
  }

  // 6. api.rate.vn dedicated subdomain routing
  const expectedApiSubdomainContentSignal =
    'ai-train=yes, search=yes, ai-input=yes';
  const expectedApiSubdomainExposeHeaders = 'Content-Signal, Link';
  const expectedApiSubdomainDiscoveryLink =
    '</.well-known/api-catalog>; rel="api-catalog", </v1/openapi.json>; rel="service-desc"; type="application/openapi+json", </.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json", </.well-known/mcp.json>; rel="mcp", </.well-known/agent-card.json>; rel="agent-card", <https://rate.vn/llms.txt>; rel="alternate"; type="text/plain", <https://rate.vn/llms-full.txt>; rel="alternate"; type="text/plain"';

  // 6a. GET / compact JSON index
  for (const [hostHeader, fwdHost] of [
    ['api.rate.vn', undefined],
    ['API.RATE.VN:443', undefined],
    ['rate.vn', 'api.rate.vn'],
  ] as const) {
    const headers: Record<string, string> = { host: hostHeader };
    if (fwdHost) headers['x-forwarded-host'] = fwdHost;

    const indexRes = localeProxy(
      makeReq('https://api.rate.vn/', { method: 'GET', headers })
    );
    assert.equal(indexRes.status, 200);
    assert.equal(
      indexRes.headers.get('content-type'),
      'application/json; charset=utf-8'
    );
    assert.equal(indexRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(indexRes.headers.get('cache-control'), 'public, max-age=300');
    assert.equal(indexRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      indexRes.headers.get('access-control-allow-methods'),
      'GET, HEAD, OPTIONS'
    );
    assert.equal(
      indexRes.headers.get('access-control-expose-headers'),
      expectedApiSubdomainExposeHeaders
    );
    assert.equal(
      indexRes.headers.get('content-signal'),
      expectedApiSubdomainContentSignal
    );
    assert.equal(
      indexRes.headers.get('link'),
      expectedApiSubdomainDiscoveryLink
    );
    assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(await indexRes.json(), {
      name: 'Rate API',
      docs: 'https://rate.vn/developers',
      openapi: 'https://api.rate.vn/v1/openapi.json',
      mcp: 'https://mcp.rate.vn',
    });
  }

  // 6b. HEAD, OPTIONS, POST on api.rate.vn/
  {
    const headRes = localeProxy(
      makeReq('https://api.rate.vn/', {
        method: 'HEAD',
        headers: { host: 'api.rate.vn' },
      })
    );
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(headRes.headers.get('cache-control'), 'public, max-age=300');
    assert.equal(headRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      headRes.headers.get('access-control-allow-methods'),
      'GET, HEAD, OPTIONS'
    );
    assert.equal(
      headRes.headers.get('access-control-expose-headers'),
      expectedApiSubdomainExposeHeaders
    );
    assert.equal(
      headRes.headers.get('content-signal'),
      expectedApiSubdomainContentSignal
    );
    assert.equal(
      headRes.headers.get('link'),
      expectedApiSubdomainDiscoveryLink
    );
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await headRes.text(), '');

    const optionsRes = localeProxy(
      makeReq('https://api.rate.vn/', {
        method: 'OPTIONS',
        headers: { host: 'api.rate.vn' },
      })
    );
    assert.equal(optionsRes.status, 204);
    assert.equal(optionsRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(
      optionsRes.headers.get('cache-control'),
      'public, max-age=300'
    );
    assert.equal(optionsRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      optionsRes.headers.get('access-control-allow-methods'),
      'GET, HEAD, OPTIONS'
    );
    assert.equal(
      optionsRes.headers.get('access-control-expose-headers'),
      expectedApiSubdomainExposeHeaders
    );
    assert.equal(
      optionsRes.headers.get('content-signal'),
      expectedApiSubdomainContentSignal
    );
    assert.equal(
      optionsRes.headers.get('link'),
      expectedApiSubdomainDiscoveryLink
    );
    assert.equal(optionsRes.headers.get('x-content-type-options'), 'nosniff');

    const postRes = localeProxy(
      makeReq('https://api.rate.vn/', {
        method: 'POST',
        headers: { host: 'api.rate.vn' },
      })
    );
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.equal(postRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      postRes.headers.get('access-control-expose-headers'),
      expectedApiSubdomainExposeHeaders
    );
    assert.equal(
      postRes.headers.get('content-signal'),
      expectedApiSubdomainContentSignal
    );
    assert.equal(
      postRes.headers.get('link'),
      expectedApiSubdomainDiscoveryLink
    );
    assert.equal(postRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(postRes.headers.get('cache-control'), 'no-store');
    assert.equal(postRes.headers.get('x-content-type-options'), 'nosniff');
    const postJson = (await postRes.json()) as { error: { code: string } };
    assert.equal(postJson.error.code, 'METHOD_NOT_ALLOWED');
  }

  // 6c. /v1/... rewrites internally to /api/v1/rate/... preserving query params & dotted slugs
  for (const [src, expected] of [
    ['/v1/openapi.json', '/api/v1/rate/openapi.json'],
    ['/v1/products', '/api/v1/rate/products'],
    ['/v1/products/', '/api/v1/rate/products'],
    ['/v1/products/nokia-8.1', '/api/v1/rate/products/nokia-8.1'],
    ['/v1/merchants/anker.vn', '/api/v1/rate/merchants/anker.vn'],
    [
      '/v1/deals?cat=smartphones&limit=10',
      '/api/v1/rate/deals?cat=smartphones&limit=10',
    ],
    ['/V1/stats', '/api/v1/rate/stats'],
  ] as const) {
    const res = localeProxy(
      makeReq(`https://api.rate.vn${src}`, {
        method: 'GET',
        headers: { host: 'api.rate.vn' },
      })
    );
    assert.equal(res.status, 200, `api.rate.vn${src} must rewrite`);
    assert.equal(
      res.headers.get('x-middleware-rewrite'),
      `https://api.rate.vn${expected}`,
      `api.rate.vn${src} must rewrite to ${expected}`
    );
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  // 6c-bis. Every real route file under apps/web/src/app/api/v1/rate/ must be accepted on api.rate.vn/v1/...
  {
    const apiRateDir = path.join(__dirname, '../api/v1/rate');
    const discoveredSubpaths: string[] = [];
    const walk = (dir: string, prefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          walk(
            path.join(dir, entry.name),
            prefix ? `${prefix}/${entry.name}` : entry.name
          );
        } else if (entry.name === 'route.ts') {
          discoveredSubpaths.push(prefix);
        }
      }
    };
    walk(apiRateDir, '');
    assert.ok(
      discoveredSubpaths.length >= 40,
      `expected >= 40 /api/v1/rate routes on disk, found ${discoveredSubpaths.length}`
    );
    for (const templateSubpath of discoveredSubpaths) {
      const sampleSubpath = templateSubpath.replace(
        /\[[^\]]+\]/g,
        'sample-id.v1'
      );
      const res = localeProxy(
        makeReq(`https://api.rate.vn/v1/${sampleSubpath}`, {
          headers: { host: 'api.rate.vn' },
        })
      );
      assert.equal(
        res.status,
        200,
        `api.rate.vn/v1/${sampleSubpath} (from ${templateSubpath}) must rewrite, not 404`
      );
      assert.equal(
        res.headers.get('x-middleware-rewrite'),
        `https://api.rate.vn/api/v1/rate/${sampleSubpath}`
      );
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    }
  }

  // 6d. /api/v1/rate/..., /api/reviews/<id>/vote, /health, and /.well-known/* on api.rate.vn
  for (const passPath of [
    '/api/v1/rate/products?q=iphone',
    '/api/v1/rate/openapi.json',
    '/api/reviews/11111111-2222-3333-4444-555555555555/vote',
    '/api/health',
    '/.well-known/mcp.json',
    '/.well-known/mcp/server-card.json',
    '/.well-known/agent-card.json',
    '/.well-known/ai-plugin.json',
    '/.well-known/api-catalog',
    '/.well-known/security.txt',
  ]) {
    const res = localeProxy(
      makeReq(`https://api.rate.vn${passPath}`, {
        headers: { host: 'api.rate.vn' },
      })
    );
    assert.equal(res.status, 200, `api.rate.vn${passPath} must pass through`);
    assert.equal(res.headers.get('x-middleware-next'), '1');
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  // /v1/reviews/<id>/vote also rewrites cleanly to /api/reviews/<id>/vote
  {
    const voteAliasRes = localeProxy(
      makeReq(
        'https://api.rate.vn/v1/reviews/11111111-2222-3333-4444-555555555555/vote',
        {
          method: 'POST',
          headers: { host: 'api.rate.vn' },
        }
      )
    );
    assert.equal(voteAliasRes.status, 200);
    assert.equal(
      voteAliasRes.headers.get('x-middleware-rewrite'),
      'https://api.rate.vn/api/reviews/11111111-2222-3333-4444-555555555555/vote'
    );
    assert.equal(voteAliasRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  for (const healthAlias of [
    '/health',
    '/health/',
    '/api/health/',
    '/HEALTH',
  ]) {
    const res = localeProxy(
      makeReq(`https://api.rate.vn${healthAlias}`, {
        headers: { host: 'api.rate.vn' },
      })
    );
    assert.equal(
      res.status,
      200,
      `api.rate.vn${healthAlias} must rewrite to /api/health`
    );
    assert.equal(
      res.headers.get('x-middleware-rewrite'),
      'https://api.rate.vn/api/health'
    );
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  // 6d-bis. Dedicated 200 text/plain robots.txt on api.rate.vn
  {
    for (const robotsPath of ['/robots.txt', '/ROBOTS.TXT']) {
      const res = localeProxy(
        makeReq(`https://api.rate.vn${robotsPath}`, {
          method: 'GET',
          headers: { host: 'api.rate.vn' },
        })
      );
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('content-type'),
        'text/plain; charset=utf-8'
      );
      assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(
        res.headers.get('access-control-expose-headers'),
        expectedApiSubdomainExposeHeaders
      );
      assert.equal(
        res.headers.get('content-signal'),
        expectedApiSubdomainContentSignal
      );
      assert.equal(res.headers.get('link'), expectedApiSubdomainDiscoveryLink);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = await res.text();
      assert.equal(
        body,
        [
          'User-agent: *',
          'Allow: /v1/openapi.json$',
          'Allow: /v1/openapi$',
          'Allow: /api/v1/rate/openapi.json$',
          'Allow: /health$',
          'Allow: /api/health$',
          'Allow: /v1/ai-digest$',
          'Allow: /v1/ai-digest?',
          'Allow: /v1/buy-or-wait?',
          'Allow: /v1/products$',
          'Allow: /v1/products/',
          'Allow: /v1/products?',
          'Allow: /v1/deals$',
          'Allow: /v1/deals?',
          'Allow: /v1/leaderboard$',
          'Allow: /v1/leaderboard?',
          'Allow: /v1/stats$',
          'Allow: /v1/stats?',
          'Allow: /v1/merchants$',
          'Allow: /v1/merchants/',
          'Allow: /v1/merchants?',
          'Allow: /v1/businesses$',
          'Allow: /v1/businesses/',
          'Allow: /v1/businesses?',
          'Allow: /v1/markdown?',
          'Allow: /v1/compare?',
          'Allow: /v1/versus?',
          'Allow: /v1/lookup?',
          'Allow: /v1/inspect?',
          'Allow: /v1/origin-lookup?',
          'Allow: /v1/origin-evidence/',
          'Allow: /v1/chains/',
          'Allow: /v1/item-size/',
          'Allow: /v1/reviews?',
          'Allow: /v1/requests$',
          'Allow: /v1/requests?',
          'Allow: /v1/combo-cart?',
          'Allow: /v1/og?',
          'Allow: /.well-known/mcp.json$',
          'Allow: /.well-known/mcp/server-card.json$',
          'Allow: /.well-known/agent-card.json$',
          'Allow: /.well-known/ai-plugin.json$',
          'Allow: /.well-known/api-catalog$',
          'Allow: /.well-known/security.txt$',
          'Disallow: /v1/products/*/social-link',
          'Disallow: /v1/merchants/*/bait-report',
          'Disallow: /',
          '',
        ].join('\n')
      );

      // Verify RFC 9309 longest-match decisions for public vs private/bare routes
      const rules = body
        .split('\n')
        .map((line) => {
          const m = /^(Allow|Disallow):\s*(.*)$/.exec(line);
          return m && m[1] && m[2]
            ? { directive: m[1] as 'Allow' | 'Disallow', pattern: m[2] }
            : null;
        })
        .filter(
          (r): r is { directive: 'Allow' | 'Disallow'; pattern: string } =>
            r !== null
        );
      const isAllowedByRobots = (target: string): boolean => {
        let bestLen = -1;
        let bestDirective: 'Allow' | 'Disallow' = 'Allow';
        for (const rule of rules) {
          const endsWithDollar = rule.pattern.endsWith('$');
          const core = endsWithDollar
            ? rule.pattern.slice(0, -1)
            : rule.pattern;
          const regexStr =
            '^' +
            core
              .split('*')
              .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
              .join('.*') +
            (endsWithDollar ? '$' : '');
          if (!new RegExp(regexStr).test(target)) continue;
          const len = rule.pattern.length;
          if (
            len > bestLen ||
            (len === bestLen && rule.directive === 'Allow')
          ) {
            bestLen = len;
            bestDirective = rule.directive;
          }
        }
        return bestDirective === 'Allow';
      };

      for (const allowedTarget of [
        '/v1/openapi',
        '/health',
        '/api/health',
        '/v1/ai-digest',
        '/v1/ai-digest?q=iphone',
        '/v1/buy-or-wait?q=iphone-16',
        '/v1/products',
        '/v1/products/iphone-16',
        '/v1/products?q=iphone',
        '/v1/deals',
        '/v1/deals?category=smartphones',
        '/v1/leaderboard',
        '/v1/leaderboard?category=smartphones',
        '/v1/stats',
        '/v1/stats?scope=public',
        '/v1/merchants',
        '/v1/merchants/directory',
        '/v1/merchants/abc-123',
        '/v1/merchants?q=cellphones',
        '/v1/businesses',
        '/v1/businesses/my-cafe',
        '/v1/businesses?city=hcm',
        '/v1/markdown?path=/vi/smartphones',
        '/v1/compare?ids=a,b',
        '/v1/versus?a=iphone&b=samsung',
        '/v1/lookup?url=https://example.com',
        '/v1/inspect?url=https://example.com',
        '/v1/origin-lookup?code=8934563138165',
        '/v1/item-size/iphone-16',
        '/v1/reviews?slug=iphone-16',
        '/v1/requests',
        '/v1/requests?sort=votes',
        '/v1/combo-cart?items=apple-iphone-16,apple-airpods-pro-2',
      ]) {
        assert.equal(
          isAllowedByRobots(allowedTarget),
          true,
          `expected ${allowedTarget} to be allowed by api.rate.vn/robots.txt`
        );
      }

      for (const disallowedTarget of [
        '/v1/buy-or-wait',
        '/v1/markdown',
        '/v1/compare',
        '/v1/versus',
        '/v1/lookup',
        '/v1/inspect',
        '/v1/origin-lookup',
        '/v1/combo-cart',
        '/v1/products/iphone-16/social-link',
        '/v1/products/iphone-16/social-link?x=1',
        '/v1/products/iphone-16/social-link/',
        '/v1/merchants/abc-123/bait-report',
        '/v1/merchants/abc-123/bait-report?x=1',
        '/v1/merchants/abc-123/bait-report/',
        '/v1/admin/reviews',
        '/v1/assistant/messages',
        '/v1/business/listings',
        '/v1/extension/lookup',
        '/v1/telemetry/item-view',
        '/v1/watchlist',
        '/v1/reviews',
        '/v1/reviews/',
        '/v1/reviews/my-ids',
        '/v1/reviews/my-values',
        '/v1/reviews/11111111-2222-3333-4444-555555555555/vote',
        '/v1/requests/',
        '/v1/requests/my-watches',
        '/v1/requests/11111111-2222-3333-4444-555555555555',
      ]) {
        assert.equal(
          isAllowedByRobots(disallowedTarget),
          false,
          `expected ${disallowedTarget} to be disallowed by api.rate.vn/robots.txt`
        );
      }
    }

    const headRes = localeProxy(
      makeReq('https://api.rate.vn/robots.txt', {
        method: 'HEAD',
        headers: { host: 'api.rate.vn' },
      })
    );
    assert.equal(headRes.status, 200);
    assert.equal(
      headRes.headers.get('content-type'),
      'text/plain; charset=utf-8'
    );
    assert.equal(headRes.headers.get('cache-control'), 'public, max-age=3600');
    assert.equal(
      headRes.headers.get('access-control-expose-headers'),
      expectedApiSubdomainExposeHeaders
    );
    assert.equal(
      headRes.headers.get('content-signal'),
      expectedApiSubdomainContentSignal
    );
    assert.equal(
      headRes.headers.get('link'),
      expectedApiSubdomainDiscoveryLink
    );
    assert.equal(headRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await headRes.text(), '');

    const optionsRes = localeProxy(
      makeReq('https://api.rate.vn/robots.txt', {
        method: 'OPTIONS',
        headers: { host: 'api.rate.vn' },
      })
    );
    assert.equal(optionsRes.status, 204);
    assert.equal(optionsRes.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.equal(
      optionsRes.headers.get('access-control-expose-headers'),
      expectedApiSubdomainExposeHeaders
    );
    assert.equal(
      optionsRes.headers.get('content-signal'),
      expectedApiSubdomainContentSignal
    );
    assert.equal(
      optionsRes.headers.get('link'),
      expectedApiSubdomainDiscoveryLink
    );
    assert.equal(optionsRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(optionsRes.headers.get('x-content-type-options'), 'nosniff');

    const postRes = localeProxy(
      makeReq('https://api.rate.vn/robots.txt', {
        method: 'POST',
        headers: { host: 'api.rate.vn' },
      })
    );
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.equal(postRes.headers.get('cache-control'), 'no-store');
    assert.equal(
      postRes.headers.get('access-control-expose-headers'),
      expectedApiSubdomainExposeHeaders
    );
    assert.equal(
      postRes.headers.get('content-signal'),
      expectedApiSubdomainContentSignal
    );
    assert.equal(
      postRes.headers.get('link'),
      expectedApiSubdomainDiscoveryLink
    );
    assert.equal(postRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  // 6e. Non-API paths, unknown /v1/* routes, and encoded traversal payloads on api.rate.vn MUST return JSON 404 (never HTML)
  for (const blockedPath of [
    '/smartphones',
    '/vi/smartphones',
    '/developers',
    '/login',
    '/v1',
    '/v1/',
    '/v1/does-not-exist',
    '/v1/smartphones',
    '/v1/foo.png',
    '/v1/Products',
    '/api/v1/rate',
    '/api/v1/rate/',
    '/api/v1/rate/does-not-exist',
    '/api/v1/rate/Products',
    '/api/mcp',
    '/mcp',
    '/sitemap.xml',
    '/foo.png',
    '/.well-known/unknown.json',
    '/v1/%2e%2e/admin',
    '/v1/%252e%252e/admin',
    '/v1/%252f..',
    '/v1/%255cadmin',
    '/v1/%2500',
    '/v1/%255f%255fproto%255f%255f',
    '/v1/products/%25252561',
    '/v1/__proto__/products',
    '/v1/products%5cadmin',
  ]) {
    const res = localeProxy(
      makeReq(`https://api.rate.vn${blockedPath}`, {
        headers: { host: 'api.rate.vn' },
      })
    );
    assert.equal(res.status, 404, `api.rate.vn${blockedPath} must return 404`);
    assert.equal(
      res.headers.get('content-type'),
      'application/json; charset=utf-8'
    );
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      res.headers.get('access-control-expose-headers'),
      expectedApiSubdomainExposeHeaders
    );
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const body = (await res.json()) as {
      error: { code: string; message: string };
    };
    assert.equal(body.error.code, 'NOT_FOUND');
    assert.match(
      body.error.message,
      /https:\/\/api\.rate\.vn\/v1\/openapi\.json/
    );
  }

  // 7. Production HTTP -> HTTPS 301 redirect behavior & open-redirect protection
  {
    const prevNodeEnv = process.env.NODE_ENV;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    try {
      const apiHttpRes = localeProxy(
        new NextRequest('http://api.rate.vn/v1/products?limit=5', {
          headers: {
            host: 'api.rate.vn',
            'x-forwarded-proto': 'http',
          },
        })
      );
      assert.equal(apiHttpRes.status, 301);
      assert.equal(
        apiHttpRes.headers.get('location'),
        'https://api.rate.vn/v1/products?limit=5'
      );
      assert.equal(apiHttpRes.headers.get('x-robots-tag'), 'noindex, nofollow');

      const mcpHttpRes = localeProxy(
        new NextRequest('http://mcp.rate.vn/', {
          headers: {
            host: 'mcp.rate.vn',
            'x-forwarded-proto': 'http',
          },
        })
      );
      assert.equal(mcpHttpRes.status, 301);
      assert.equal(mcpHttpRes.headers.get('location'), 'https://mcp.rate.vn/');
      assert.equal(mcpHttpRes.headers.get('x-robots-tag'), 'noindex, nofollow');

      // Spoofed x-forwarded-host outside KNOWN_RATE_HOSTS must NEVER trigger an open redirect
      const spoofedRes = localeProxy(
        new NextRequest('http://rate.vn/smartphones', {
          headers: {
            host: 'rate.vn',
            'x-forwarded-host': 'evil.example.com',
            'x-forwarded-proto': 'http',
          },
        })
      );
      assert.equal(spoofedRes.status, 301);
      assert.equal(
        spoofedRes.headers.get('location'),
        'https://rate.vn/smartphones',
        'untrusted x-forwarded-host must never override Host in HTTP -> HTTPS redirects'
      );

      // Spoofed x-forwarded-host on dedicated subdomains must NEVER bypass subdomain isolation or strip noindex
      for (const [subHost, probePath] of [
        ['api.rate.vn', '/smartphones'],
        ['mcp.rate.vn', '/smartphones'],
      ] as const) {
        const spoofedHttp = localeProxy(
          new NextRequest(`http://${subHost}${probePath}`, {
            headers: {
              host: subHost,
              'x-forwarded-host': 'evil.example.com',
              'x-forwarded-proto': 'http',
            },
          })
        );
        assert.equal(spoofedHttp.status, 301);
        assert.equal(
          spoofedHttp.headers.get('location'),
          `https://${subHost}${probePath}`
        );
        assert.equal(
          spoofedHttp.headers.get('x-robots-tag'),
          'noindex, nofollow',
          `untrusted x-forwarded-host must not strip X-Robots-Tag on ${subHost}`
        );

        const spoofedHttps = localeProxy(
          new NextRequest(`https://${subHost}${probePath}`, {
            headers: {
              host: subHost,
              'x-forwarded-host': 'evil.example.com',
              'x-forwarded-proto': 'https',
            },
          })
        );
        assert.equal(
          spoofedHttps.status,
          404,
          `untrusted x-forwarded-host must not bypass subdomain isolation on ${subHost}`
        );
        assert.equal(
          spoofedHttps.headers.get('content-type'),
          'application/json; charset=utf-8'
        );
        assert.equal(
          spoofedHttps.headers.get('x-robots-tag'),
          'noindex, nofollow'
        );
      }

      // Lookalike host (api.rate.vn.evil.com) must NOT be treated as api.rate.vn
      const lookalikeRes = localeProxy(
        new NextRequest('https://api.rate.vn.evil.com/', {
          headers: {
            host: 'api.rate.vn.evil.com',
            'x-forwarded-proto': 'https',
          },
        })
      );
      assert.notEqual(
        lookalikeRes.headers.get('content-type'),
        'application/json; charset=utf-8',
        'lookalike host must not match api.rate.vn handler'
      );
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV =
        prevNodeEnv;
    }
  }

  // 8. /api/mcp route handler emits X-Robots-Tag: noindex, nofollow and exposes Content-Signal (plus existing CORS headers) on GET (405), DELETE (405), OPTIONS (204), and POST (200/400)
  {
    const mcpRoute = await import('../api/mcp/route');
    const expectedMcpExposeHeaders = [
      'Retry-After',
      'MCP-Protocol-Version',
      'X-Rate-Data-Freshness',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
      'Content-Signal',
    ];
    const assertMcpExposeHeaders = (res: Response, label: string) => {
      const exposeValue =
        res.headers.get('access-control-expose-headers') ?? '';
      const tokens = exposeValue
        .split(',')
        .map((token) => token.trim())
        .filter(Boolean);
      for (const expected of expectedMcpExposeHeaders) {
        assert.ok(
          tokens.includes(expected),
          `${label} must expose ${expected} in Access-Control-Expose-Headers (got "${exposeValue}")`
        );
      }
    };

    const getRes = await mcpRoute.GET(makeReq('https://rate.vn/api/mcp'));
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      getRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(getRes.headers.get('ratelimit-policy'), '60;w=60');
    assertMcpExposeHeaders(getRes, 'GET /api/mcp');

    const deleteRes = await mcpRoute.DELETE(
      makeReq('https://rate.vn/api/mcp', { method: 'DELETE' })
    );
    assert.equal(deleteRes.status, 405);
    assert.equal(deleteRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(deleteRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      deleteRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(deleteRes.headers.get('ratelimit-policy'), '60;w=60');
    assertMcpExposeHeaders(deleteRes, 'DELETE /api/mcp');

    const optionsRes = await mcpRoute.OPTIONS();
    assert.equal(optionsRes.status, 204);
    assert.equal(optionsRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(optionsRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      optionsRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(optionsRes.headers.get('ratelimit-policy'), '60;w=60');
    assertMcpExposeHeaders(optionsRes, 'OPTIONS /api/mcp');

    const pingPostRes = await mcpRoute.POST(
      new NextRequest('https://rate.vn/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
    );
    assert.equal(pingPostRes.status, 200);
    assert.equal(pingPostRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(pingPostRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      pingPostRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assertMcpExposeHeaders(pingPostRes, 'POST /api/mcp (ping)');

    const malformedPostRes = await mcpRoute.POST(
      {} as unknown as InstanceType<typeof NextRequest>
    );
    assert.equal(malformedPostRes.status, 400);
    assert.equal(
      malformedPostRes.headers.get('x-robots-tag'),
      'noindex, nofollow'
    );
    assert.equal(
      malformedPostRes.headers.get('x-content-type-options'),
      'nosniff'
    );
    assert.equal(
      malformedPostRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assertMcpExposeHeaders(malformedPostRes, 'POST /api/mcp (malformed)');

    // mcp.rate.vn via proxy rewrites to /api/mcp with Content-Signal set by proxy
    // and no conflicting Access-Control-Expose-Headers, so the merged response
    // both emits and exposes Content-Signal.
    for (const method of ['POST', 'OPTIONS'] as const) {
      const proxyRes = localeProxy(
        makeReq('https://mcp.rate.vn/', {
          method,
          headers: {
            host: 'mcp.rate.vn',
            accept: 'application/json',
          },
        })
      );
      assert.equal(proxyRes.status, 200);
      assert.equal(
        proxyRes.headers.get('x-middleware-rewrite'),
        'https://mcp.rate.vn/api/mcp'
      );
      assert.equal(
        proxyRes.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes'
      );
      assert.equal(
        proxyRes.headers.get('access-control-expose-headers'),
        null,
        `mcp.rate.vn ${method} proxy rewrite must not override /api/mcp Access-Control-Expose-Headers`
      );
      const routeRes =
        method === 'OPTIONS'
          ? await mcpRoute.OPTIONS()
          : await mcpRoute.POST(
              new NextRequest('https://mcp.rate.vn/api/mcp', {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  accept: 'application/json',
                },
                body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
              })
            );
      const mergedHeaders = new Headers(routeRes.headers);
      for (const [k, v] of proxyRes.headers.entries()) {
        if (!k.startsWith('x-middleware-')) {
          mergedHeaders.set(k, v);
        }
      }
      const mergedRes = new Response(null, {
        status: routeRes.status,
        headers: mergedHeaders,
      });
      assert.equal(
        mergedRes.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes'
      );
      assertMcpExposeHeaders(mergedRes, `mcp.rate.vn ${method} (merged)`);
    }
  }

  // 9. /developers page & ApiPlaygroundClient must not render bare 400/405 API anchors (<a href> or <IntentLink href>)
  {
    const forbiddenBareHrefs = new Set([
      '/api/mcp',
      '/api/mcp/',
      '/api/v1/rate/og',
      '/api/v1/rate/compare',
      '/api/v1/rate/versus',
      '/api/v1/rate/lookup',
      '/api/v1/rate/inspect',
      '/api/v1/rate/markdown',
      '/api/v1/rate/combo-cart',
      '/api/v1/rate/reviews',
      '/api/v1/rate/extension/lookup',
      '/api/v1/rate/extension/ingest',
    ]);
    for (const relSourcePath of [
      '../[locale]/developers/page.tsx',
      '../../components/developers/ApiPlaygroundClient.tsx',
    ]) {
      const absSourcePath = path.join(__dirname, relSourcePath);
      const sourceText = fs.readFileSync(absSourcePath, 'utf8');
      for (const match of sourceText.matchAll(/href\s*=\s*["']([^"']+)["']/g)) {
        const hrefValue = match[1]!;
        let normalizedHref = hrefValue;
        if (hrefValue.startsWith('https://rate.vn/')) {
          const parsed = new URL(hrefValue);
          normalizedHref = `${parsed.pathname}${parsed.search}`;
        }
        assert.equal(
          forbiddenBareHrefs.has(normalizedHref),
          false,
          `${relSourcePath} must not render bare 400/405 href="${hrefValue}"`
        );
      }
    }
  }

  console.log('subdomain-and-mcp-routing.test.ts: ALL PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
