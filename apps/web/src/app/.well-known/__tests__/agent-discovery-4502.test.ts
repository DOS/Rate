import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

Object.assign(globalThis, { AsyncLocalStorage });

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(THIS_DIR, '../../../..');

describe('DOS/Rate#4502 AI Agent Discovery, Markdown 404, /mcp Page & OpenAPI Schemas', () => {
  it('SEP-1649 /.well-known/mcp/server-card.json returns valid JSON with canonical endpoints and headers', async () => {
    const serverCardRoute = await import('../mcp/server-card.json/route');
    assert.deepEqual(
      Object.keys(serverCardRoute).sort(),
      ['GET', 'OPTIONS', 'dynamic'],
      'server-card.json/route.ts must export only GET, OPTIONS, and dynamic'
    );
    assert.equal(serverCardRoute.dynamic, 'force-static');

    const res = await serverCardRoute.GET();
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get('content-type'),
      'application/json; charset=utf-8'
    );
    assert.match(
      res.headers.get('cache-control') ?? '',
      /public, max-age=3600, s-maxage=3600/
    );
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      res.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(
      res.headers.get('access-control-expose-headers'),
      'Content-Signal'
    );
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

    const rawText = await res.text();
    assert.equal(
      /[\u2013\u2014]/.test(rawText),
      false,
      'server-card.json must contain zero em-dashes or en-dashes'
    );
    const body = JSON.parse(rawText) as {
      version: string;
      protocolVersion: string;
      serverInfo: { title: string; websiteUrl: string };
      transport: { type: string; endpoint: string };
      remotes: Array<{ type: string; url: string }>;
      authentication: { required: boolean; readOnly: boolean };
      capabilities: { tools: unknown; resources: unknown; prompts: unknown };
      links: Record<string, string>;
      tools: unknown[];
    };
    assert.equal(body.version, '1.0');
    assert.equal(typeof body.protocolVersion, 'string');
    assert.ok(body.protocolVersion.length > 0);
    assert.equal(body.serverInfo.title, 'Rate MCP Server');
    assert.equal(body.serverInfo.websiteUrl, 'https://rate.vn/mcp');
    assert.equal(body.transport.type, 'streamable-http');
    assert.equal(body.transport.endpoint, 'https://mcp.rate.vn');
    assert.ok(
      body.remotes.some((r) => r.url === 'https://mcp.rate.vn') &&
        body.remotes.some((r) => r.url === 'https://rate.vn/api/mcp') &&
        !body.remotes.some((r) => r.url === 'https://rate.vn/mcp'),
      'remotes must advertise dedicated https://mcp.rate.vn and https://rate.vn/api/mcp protocol endpoints'
    );
    assert.equal(body.authentication.required, false);
    assert.equal(body.authentication.readOnly, true);
    assert.ok(body.capabilities.tools && body.capabilities.resources);
    assert.equal(body.links.mcpDocs, 'https://rate.vn/mcp');
    assert.equal(body.links.llmsTxt, 'https://rate.vn/llms.txt');
    assert.equal(body.links.openApi, 'https://api.rate.vn/v1/openapi.json');
    assert.equal(body.links.repository, 'https://github.com/DOS/Rate');
    assert.ok(Array.isArray(body.tools) && body.tools.length >= 18);

    const optRes = await serverCardRoute.OPTIONS();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      optRes.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(
      optRes.headers.get('access-control-expose-headers'),
      'Content-Signal'
    );
    assert.equal(optRes.headers.get('x-content-type-options'), 'nosniff');
  });

  it('proxy.ts emits Content-Signal on public HTML, omits it on private routes, and negotiates /mcp cleanly', async () => {
    const { NextRequest } = await import('next/server');
    const {
      isMcpProtocolRequest,
      isPublicIndexableHtmlPath,
      localeProxy,
      proxy,
    } = await import('../../../proxy');

    // Public indexable HTML routes receive Content-Signal
    for (const publicPath of [
      '/',
      '/developers',
      '/mcp',
      '/businesses',
      '/businesses/cellphones-com-vn',
      '/smartphones/nokia-8.1',
    ]) {
      assert.equal(
        isPublicIndexableHtmlPath(publicPath),
        true,
        `${publicPath} must be public indexable HTML`
      );
      const res = localeProxy(
        new NextRequest(`https://rate.vn${publicPath}`, {
          headers: {
            host: 'rate.vn',
            'x-forwarded-proto': 'https',
            accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          },
        })
      );
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes',
        `${publicPath} HTML response must include Content-Signal header`
      );
      assert.ok(
        (res.headers.get('link') ?? '').includes(
          '/.well-known/mcp/server-card.json'
        ) &&
          (res.headers.get('link') ?? '').includes(
            '<https://api.rate.vn/v1/openapi.json>; rel="service-desc"'
          ),
        `${publicPath} Link header must advertise server-card.json and service-desc`
      );
    }

    // Private / auth / email / admin / owner portal routes omit Content-Signal
    for (const privatePath of [
      '/admin/moderation',
      '/email/preferences',
      '/email/unsubscribed',
      '/login',
      '/register',
      '/watchlist',
      '/business',
      '/business/settings',
    ]) {
      assert.equal(
        isPublicIndexableHtmlPath(privatePath),
        false,
        `${privatePath} must not be classified as public indexable HTML`
      );
      const res = localeProxy(
        new NextRequest(`https://rate.vn${privatePath}`, {
          headers: {
            host: 'rate.vn',
            'x-forwarded-proto': 'https',
            accept: 'text/html',
          },
        })
      );
      assert.equal(
        res.headers.get('content-signal'),
        null,
        `${privatePath} must not emit Content-Signal`
      );
    }

    // /mcp browser GET serves the HTML page (not rewritten to /api/mcp)
    const mcpBrowserReq = new NextRequest('https://rate.vn/mcp', {
      method: 'GET',
      headers: {
        host: 'rate.vn',
        'x-forwarded-proto': 'https',
        accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
    });
    assert.equal(isMcpProtocolRequest(mcpBrowserReq), false);
    const mcpBrowserRes = localeProxy(mcpBrowserReq);
    assert.equal(mcpBrowserRes.status, 200);
    assert.equal(
      mcpBrowserRes.headers.get('x-middleware-rewrite'),
      'https://rate.vn/vi/mcp'
    );
    assert.equal(mcpBrowserRes.headers.get('x-robots-tag'), null);
    assert.ok(
      (mcpBrowserRes.headers.get('vary') ?? '').toLowerCase().includes('accept')
    );

    // /mcp Accept: text/markdown returns HTTP 200 Markdown guide (never 404)
    const mcpMdRes = await proxy(
      new NextRequest('https://rate.vn/mcp', {
        method: 'GET',
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(mcpMdRes.status, 200);
    assert.equal(
      mcpMdRes.headers.get('content-type'),
      'text/markdown; charset=utf-8'
    );
    const mcpMdBody = await mcpMdRes.text();
    assert.ok(mcpMdBody.includes('# Rate MCP Server'));
    assert.ok(mcpMdBody.includes('https://mcp.rate.vn'));
    assert.ok(mcpMdBody.includes('/.well-known/mcp/server-card.json'));

    // Uppercase browser GET /MCP redirects 308 to canonical /mcp
    const mcpUpperRes = localeProxy(
      new NextRequest('https://rate.vn/MCP', {
        method: 'GET',
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/html',
        },
      })
    );
    assert.equal(mcpUpperRes.status, 308);
    assert.equal(mcpUpperRes.headers.get('location'), 'https://rate.vn/mcp');

    // /mcp POST still rewrites to /api/mcp with noindex, nofollow
    const mcpPostReq = new NextRequest('https://rate.vn/mcp', {
      method: 'POST',
      headers: {
        host: 'rate.vn',
        'x-forwarded-proto': 'https',
        'content-type': 'application/json',
      },
    });
    assert.equal(isMcpProtocolRequest(mcpPostReq), true);
    const mcpPostRes = localeProxy(mcpPostReq);
    assert.equal(
      mcpPostRes.headers.get('x-middleware-rewrite'),
      'https://rate.vn/api/mcp'
    );
    assert.equal(mcpPostRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.ok(
      (mcpPostRes.headers.get('vary') ?? '').toLowerCase().includes('accept'),
      'protocol rewrite on /mcp must include Vary: Accept'
    );

    // Agent-friendly 404 probe with Accept: text/markdown returns HTTP 404 Markdown
    const probeRes = await proxy(
      new NextRequest('https://rate.vn/__ora-404-probe-test', {
        method: 'GET',
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(probeRes.status, 404);
    assert.equal(
      probeRes.headers.get('content-type'),
      'text/markdown; charset=utf-8'
    );
    assert.ok(
      (probeRes.headers.get('vary') ?? '').toLowerCase().includes('accept')
    );
    const probeBody = await probeRes.text();
    assert.ok(probeBody.length >= 20);
    for (const token of [
      'https://rate.vn/llms.txt',
      'https://rate.vn/mcp',
      'https://rate.vn/developers',
      'https://rate.vn/api/v1/rate/openapi.json',
      'https://rate.vn/.well-known/mcp/server-card.json',
      'https://api.rate.vn/v1/lookup?q=<product-or-brand>',
    ]) {
      assert.ok(
        probeBody.includes(token),
        `Markdown 404 body must include ${token}`
      );
    }
    assert.equal(
      probeBody.includes('https://rate.vn/api/v1/rate/lookup?q='),
      false,
      'Markdown 404 body must not advertise legacy /api/v1/rate/lookup hint'
    );
  });

  it('/[locale]/mcp/page.tsx and /[locale]/developers/page.tsx satisfy discoverability, policy, and a11y guards', async () => {
    const mcpPageSrc = fs.readFileSync(
      path.join(WEB_ROOT, 'src/app/[locale]/mcp/page.tsx'),
      'utf8'
    );
    const devPageSrc = fs.readFileSync(
      path.join(WEB_ROOT, 'src/app/[locale]/developers/page.tsx'),
      'utf8'
    );

    // Zero em-dashes or en-dashes and zero /10 ratings
    for (const [label, src] of [
      ['mcp/page.tsx', mcpPageSrc],
      ['developers/page.tsx', devPageSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]/.test(src),
        false,
        `${label} must contain zero em-dashes or en-dashes`
      );
      assert.equal(
        /\/10\b/.test(src),
        false,
        `${label} must never render /10 scores`
      );
    }

    // /mcp page metadata & structure checks
    const mcpPageMod = await import('../../[locale]/mcp/page');
    assert.equal(mcpPageMod.revalidate, 3600);
    for (const locale of ['vi', 'en'] as const) {
      const meta = await mcpPageMod.generateMetadata({
        params: Promise.resolve({ locale }),
      });
      assert.ok(
        typeof meta.title === 'string' &&
          meta.title.includes('Rate MCP Server'),
        `${locale} /mcp metadata title must contain "Rate MCP Server"`
      );
      assert.equal(meta.alternates?.canonical, 'https://rate.vn/mcp');
    }
    const {
      MCP_CANONICAL_ENDPOINT_URL,
      MCP_COMPAT_ENDPOINT_URL,
      MCP_OPENAPI_URL,
    } = await import('../../../lib/mcp-registry-constants');
    assert.equal(MCP_CANONICAL_ENDPOINT_URL, 'https://mcp.rate.vn');
    assert.equal(MCP_COMPAT_ENDPOINT_URL, 'https://rate.vn/api/mcp');
    assert.equal(MCP_OPENAPI_URL, 'https://api.rate.vn/v1/openapi.json');
    for (const requiredToken of [
      'https://mcp.rate.vn',
      'MCP_COMPAT_ENDPOINT_URL',
      '/.well-known/mcp/server-card.json',
      'href={OPENAPI_URL}',
      'href="/.well-known/ai-plugin.json"',
      'href="/.well-known/agent-card.json"',
      'href="/llms-full.txt"',
      '{hasOriginToolRegistered && (',
      'claude_desktop_config.json',
      'codex mcp add rate-vn',
      '~/.gemini/settings.json',
      'role="region"',
      '<figcaption',
      'aria-labelledby="mcp-snippet-curl"',
    ]) {
      assert.ok(
        mcpPageSrc.includes(requiredToken),
        `mcp/page.tsx must include ${requiredToken}`
      );
    }
    assert.equal(
      mcpPageSrc.includes('href="/api/v1/rate/openapi.json"'),
      false,
      'mcp/page.tsx must use canonical OPENAPI_URL instead of /api/v1/rate/openapi.json'
    );
    for (const hrefToken of [
      'href={OPENAPI_URL}',
      'href="/.well-known/ai-plugin.json"',
      'href="/.well-known/agent-card.json"',
      'href="/llms-full.txt"',
    ]) {
      const escapedHref = hrefToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.match(
        mcpPageSrc,
        new RegExp(`<a\\b[^>]*${escapedHref}[^>]*min-h-\\[44px\\]`, 's'),
        `mcp/page.tsx discovery link ${hrefToken} must preserve min-h-[44px]`
      );
    }
    for (const labelKey of [
      'discoveryAiPluginLabel',
      'discoveryAgentCardLabel',
      'discoveryLlmsFullLabel',
    ]) {
      const matches =
        mcpPageSrc.match(new RegExp(`\\b${labelKey}:`, 'g')) ?? [];
      assert.equal(
        matches.length,
        3,
        `mcp/page.tsx must declare ${labelKey} in interface, vi, and en copy`
      );
    }

    // /developers page checks
    for (const requiredToken of [
      'Rate API',
      'id="versioning-policy"',
      'Deprecation',
      'Sunset',
      'RFC 8594',
      '90',
      'https://github.com/DOS/Rate',
      'href="/mcp"',
      '/.well-known/mcp/server-card.json',
    ]) {
      assert.ok(
        devPageSrc.includes(requiredToken),
        `developers/page.tsx must include ${requiredToken}`
      );
    }
  });

  it('OpenAPI spec exceeds 85% typed JSON response schema coverage and documents RateLimit + Versioning headers', async () => {
    const { buildRateOpenApiSpec } =
      await import('../../../server/rate/openapi');
    const spec = buildRateOpenApiSpec('https://rate.vn');

    // components.headers defines standard RFC RateLimit & Sunset/Deprecation headers
    for (const headerName of [
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
      'Retry-After',
      'Deprecation',
      'Sunset',
    ]) {
      assert.ok(
        spec.components.headers[headerName],
        `components.headers must define ${headerName}`
      );
    }

    assert.ok(
      spec.info['x-versioning-policy'].rateLimitHeaders.includes(
        'RateLimit-Policy'
      )
    );
    assert.match(spec.info.description, /90 days/i);
    assert.match(spec.info.description, /Sunset/);
    assert.match(spec.info.description, /Deprecation/);
    assert.match(spec.info.description, /RateLimit-Policy/);

    // Probed public GET endpoints attach RateLimit-* headers on 200 responses
    for (const publicEndpoint of [
      '/api/v1/rate/products',
      '/api/v1/rate/stats',
      '/api/v1/rate/deals',
    ]) {
      const headers200 =
        spec.paths[publicEndpoint]?.get?.responses['200']?.headers;
      assert.ok(
        headers200,
        `${publicEndpoint} 200 response must define headers`
      );
      for (const h of [
        'RateLimit-Limit',
        'RateLimit-Remaining',
        'RateLimit-Reset',
        'RateLimit-Policy',
      ]) {
        assert.ok(
          headers200[h],
          `${publicEndpoint} 200 response must document ${h}`
        );
      }
    }

    // Strict typed JSON 2xx response schema coverage (with required + properties or $ref) > 85%
    let totalOps = 0;
    let strictlyTypedJsonOps = 0;
    for (const methods of Object.values(spec.paths)) {
      for (const [m, op] of Object.entries(methods)) {
        if (!['get', 'post', 'put', 'patch', 'delete'].includes(m)) continue;
        totalOps += 1;
        const r2xx =
          op.responses['200'] ?? op.responses['201'] ?? op.responses['202'];
        const schema = r2xx?.content?.['application/json']?.schema;
        const isStrictlyTyped = Boolean(
          schema &&
          typeof schema === 'object' &&
          ('$ref' in schema ||
            (typeof schema.properties === 'object' &&
              schema.properties !== null &&
              Array.isArray(schema.required) &&
              schema.required.length > 0))
        );
        if (isStrictlyTyped) strictlyTypedJsonOps += 1;
      }
    }
    const strictCoverage = totalOps > 0 ? strictlyTypedJsonOps / totalOps : 0;
    assert.ok(
      strictCoverage > 0.85,
      `OpenAPI strictly typed JSON 2xx response schema coverage must exceed 85%, got ${(strictCoverage * 100).toFixed(1)}% (${strictlyTypedJsonOps}/${totalOps})`
    );
  });
});
