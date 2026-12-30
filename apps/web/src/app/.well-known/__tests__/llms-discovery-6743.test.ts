import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { PUBLIC_API_ENDPOINTS } from '@/server/rate/agent-telemetry';
import {
  CANONICAL_API_ORIGIN,
  CANONICAL_RATE_ORIGIN,
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
} from '@/server/rate/mcp';

interface LlmsRouteModule {
  GET: () => Promise<Response>;
  OPTIONS: () => Promise<Response>;
  dynamic: string;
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

function assertServiceUnavailableResponse(
  res: Response,
  expectedBody: string,
  bodyText: string,
  label: string
) {
  assert.equal(res.status, 503, `${label} must return HTTP 503`);
  assert.equal(
    res.headers.get('content-type'),
    'text/plain; charset=utf-8',
    `${label} must set UTF-8 plain text Content-Type`
  );
  assert.equal(
    res.headers.get('cache-control'),
    'no-store',
    `${label} must disable caching with Cache-Control: no-store`
  );
  assert.equal(
    res.headers.get('x-content-type-options'),
    'nosniff',
    `${label} must set X-Content-Type-Options: nosniff`
  );
  assert.equal(
    res.headers.get('x-robots-tag'),
    'noindex',
    `${label} must set X-Robots-Tag: noindex`
  );
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    `${label} must stay readable cross-origin`
  );
  assert.equal(
    res.headers.get('content-signal'),
    'ai-train=yes, search=yes, ai-input=yes',
    `${label} must set Content-Signal`
  );
  assert.equal(
    res.headers.get('access-control-expose-headers'),
    'Content-Signal',
    `${label} must expose Content-Signal`
  );
  assert.equal(bodyText, expectedBody, `${label} must return expected body`);
}

describe('DOS/Rate#6743 llms-full.txt Markdown routes and 503 error fallback', () => {
  it('lists /mcp under Accept: text/markdown and mentions direct /combo-cart Markdown in Section 7', () => {
    const llmsFullTxt = buildRateLlmsFullTxt();
    assert.ok(
      Buffer.byteLength(llmsFullTxt, 'utf8') <= 30 * 1024,
      `llms-full.txt exceeded 30 KB: ${Buffer.byteLength(llmsFullTxt, 'utf8')} bytes`
    );
    assert.equal(
      /[\u2013\u2014]/.test(llmsFullTxt),
      false,
      'llms-full.txt must contain zero em-dashes or en-dashes'
    );

    const section6Start = llmsFullTxt.indexOf('## 6.');
    assert.ok(section6Start >= 0, 'llms-full.txt must contain Section 6');
    const section7Start = llmsFullTxt.indexOf(
      '## 7. Markdown Content Negotiation (`Accept: text/markdown`)'
    );
    assert.ok(
      section7Start > section6Start,
      'llms-full.txt must contain Section 7 after Section 6'
    );
    const section6 = llmsFullTxt.slice(section6Start, section7Start);
    const canonicalApiPaths = new Set([
      '/chains/{slug}/branches',
      '/combo-cart',
      '/origin-lookup',
      '/origin-evidence/{uid}',
    ]);
    const missingFullPaths = PUBLIC_API_ENDPOINTS.map((endpoint) =>
      endpoint.replace(/^\/api\/v1\/rate/, '').replace(/\[([^\]]+)\]/g, '{$1}')
    ).filter((normalizedPath) => {
      if (canonicalApiPaths.has(normalizedPath)) {
        const suffix =
          normalizedPath === '/origin-evidence/{uid}'
            ? `${normalizedPath}.json`
            : normalizedPath;
        return !section6.includes(`\`${CANONICAL_API_ORIGIN}/v1${suffix}\``);
      }
      const route = `/api/v1/rate${normalizedPath}`;
      return (
        !section6.includes(`\`${route}\``) &&
        !section6.includes(`\`POST ${route}\``)
      );
    });
    assert.deepEqual(
      missingFullPaths,
      [],
      `llms-full.txt Section 6 is missing PUBLIC_API_ENDPOINTS routes: ${missingFullPaths.join(', ')}`
    );
    for (const extraRoute of [
      '/api/v1/rate/watchlist',
      '/api/v1/rate/extension/lookup',
    ]) {
      assert.ok(
        section6.includes(`\`${extraRoute}\``),
        `llms-full.txt Section 6 must document ${extraRoute}`
      );
    }

    const section8Start = llmsFullTxt.indexOf('## 8.', section7Start);
    assert.ok(
      section8Start > section7Start,
      'llms-full.txt must contain Section 8'
    );
    const section7 = llmsFullTxt.slice(section7Start, section8Start);

    const negotiateLine = section7
      .split('\n')
      .find((line) => line.startsWith('- Send `Accept: text/markdown` on '));
    assert.ok(
      negotiateLine,
      'Section 7 must list Accept: text/markdown routes'
    );
    assert.ok(
      negotiateLine.includes('`/mcp` (`Accept` header only)'),
      'Section 7 Accept: text/markdown route list must include /mcp (Accept header only)'
    );

    const directLine = section7
      .split('\n')
      .find((line) => line.startsWith('- Direct: '));
    assert.ok(directLine, 'Section 7 must document direct Markdown endpoint');
    assert.ok(
      directLine.includes(
        `${CANONICAL_RATE_ORIGIN}/api/v1/rate/markdown?path=/combo-cart`
      ),
      'Section 7 direct Markdown line must mention /api/v1/rate/markdown?path=/combo-cart'
    );

    // Ensure MCP surface counts remain untouched (21 / 4 / 9 / 6)
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    assert.equal(MCP_RESOURCE_DEFINITIONS.length, 4);
    assert.equal(MCP_RESOURCE_TEMPLATE_DEFINITIONS.length, 9);
    assert.equal(MCP_PROMPT_DEFINITIONS.length, 6);
  });

  it('syncs /mcp Markdown, ?path=/combo-cart, and /merchants/directory into concise llms.txt (DOS/Rate#6761)', () => {
    const llmsTxt = buildRateLlmsTxt();
    assert.ok(
      Buffer.byteLength(llmsTxt, 'utf8') <= 20 * 1024,
      `llms.txt exceeded 20 KB: ${Buffer.byteLength(llmsTxt, 'utf8')} bytes`
    );
    assert.equal(
      /[\u2013\u2014]/.test(llmsTxt),
      false,
      'llms.txt must contain zero em-dashes or en-dashes'
    );

    const lines = llmsTxt.split('\n');
    const openApiLine = lines.find((line) =>
      line.startsWith('- [OpenAPI 3.1.0 Specification]')
    );
    assert.ok(openApiLine, 'llms.txt must include OpenAPI 3.1.0 line');
    assert.ok(
      openApiLine.includes('`/merchants/directory`'),
      'llms.txt OpenAPI endpoint summary must include /merchants/directory'
    );

    const localeNoteIndex = openApiLine.search(/\(`?\?locale=/);
    assert.ok(
      localeNoteIndex > 0,
      'llms.txt OpenAPI summary bullet must contain (?locale= suffix'
    );
    const openApiRouteList = openApiLine.slice(0, localeNoteIndex);

    const expectedOpenApiPaths = PUBLIC_API_ENDPOINTS.map((endpoint) =>
      endpoint.replace(/^\/api\/v1\/rate/, '').replace(/\[([^\]]+)\]/g, '{$1}')
    );
    const missingPaths = expectedOpenApiPaths.filter(
      (route) => !openApiRouteList.includes(`\`${route}\``)
    );
    assert.deepEqual(
      missingPaths,
      [],
      `llms.txt OpenAPI summary bullet is missing PUBLIC_API_ENDPOINTS routes: ${missingPaths.join(', ')}`
    );
    for (const extraRoute of ['/watchlist', '/extension/lookup']) {
      assert.ok(
        openApiRouteList.includes(`\`${extraRoute}\``),
        `llms.txt OpenAPI summary bullet must document ${extraRoute}`
      );
    }

    const markdownLine = lines.find((line) =>
      line.startsWith('- Markdown Content Negotiation (')
    );
    assert.ok(
      markdownLine,
      'llms.txt must include Markdown Content Negotiation line'
    );
    assert.ok(
      markdownLine.includes('`?path=/combo-cart`'),
      'llms.txt Markdown line must mention direct ?path=/combo-cart'
    );
    const supportedIndex = markdownLine.indexOf('Supported on ');
    assert.ok(
      supportedIndex >= 0,
      'llms.txt Markdown line must list Supported on routes'
    );
    assert.ok(
      markdownLine
        .slice(supportedIndex)
        .includes('`/mcp` (`Accept` header only)'),
      'llms.txt Accept: text/markdown route list must include /mcp (Accept header only)'
    );
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    assert.equal(MCP_RESOURCE_DEFINITIONS.length, 4);
    assert.equal(MCP_RESOURCE_TEMPLATE_DEFINITIONS.length, 9);
    assert.equal(MCP_PROMPT_DEFINITIONS.length, 6);
  });

  for (const target of [
    {
      label: '/llms.txt',
      routeRelPath: '../../llms.txt/route',
      builderName: 'buildRateLlmsTxt',
      expectedBody: 'Service Unavailable: failed to generate llms.txt\n',
    },
    {
      label: '/llms-full.txt',
      routeRelPath: '../../llms-full.txt/route',
      builderName: 'buildRateLlmsFullTxt',
      expectedBody: 'Service Unavailable: failed to generate llms-full.txt\n',
    },
  ] as const) {
    it(`${target.label} returns HTTP 503 with noindex headers when generator throws`, async () => {
      await withPatchedModules<LlmsRouteModule>(
        target.routeRelPath,
        {
          '@/server/rate/mcp': {
            MCP_DISCOVERY_CORS_HEADERS: {
              'Access-Control-Allow-Origin': '*',
            },
            [target.builderName]: () => {
              throw new Error('simulated generator failure');
            },
          },
        },
        async (route) => {
          const res = await route.GET();
          const body = await res.text();
          assertServiceUnavailableResponse(
            res,
            target.expectedBody,
            body,
            `${target.label} (throw)`
          );
          assert.equal(body.includes('simulated generator failure'), false);
        }
      );
    });

    it(`${target.label} returns HTTP 503 with noindex headers when generator returns blank text`, async () => {
      await withPatchedModules<LlmsRouteModule>(
        target.routeRelPath,
        {
          '@/server/rate/mcp': {
            MCP_DISCOVERY_CORS_HEADERS: {
              'Access-Control-Allow-Origin': '*',
            },
            [target.builderName]: () => '   \n\t  ',
          },
        },
        async (route) => {
          const res = await route.GET();
          const body = await res.text();
          assertServiceUnavailableResponse(
            res,
            target.expectedBody,
            body,
            `${target.label} (blank)`
          );
        }
      );
    });

    it(`${target.label} restricts CORS header values to printable ASCII while passing clean values (DOS/Rate#6776)`, async () => {
      const invalidCases: Array<{ key: string; value: string }> = [
        { key: 'X-Test-Cr', value: 'bad\rvalue' },
        { key: 'X-Test-Lf', value: 'bad\nvalue' },
        { key: 'X-Test-Nul', value: 'bad\0value' },
        { key: 'X-Test-Tab', value: 'bad\tvalue' },
        { key: 'X-Test-Esc', value: 'bad\x1bvalue' },
        { key: 'X-Test-Us', value: 'bad\u001fvalue' },
        { key: 'X-Test-Del', value: 'bad\x7fvalue' },
        { key: 'X-Test-C1', value: 'bad\u0085value' },
        { key: 'X-Test-High-Surrogate', value: 'bad\uD800value' },
        { key: 'X-Test-Low-Surrogate', value: 'bad\uDC00value' },
        { key: 'X-Test-Emoji', value: 'bad\u{1F600}value' },
        { key: 'X-Test-Accented', value: 'caf\u00e9' },
        { key: 'X-Test-Vietnamese', value: 'vi\u1ec7t' },
        { key: 'X-Test-Line-Sep', value: 'bad\u2028value' },
        { key: 'X-Test-Para-Sep', value: 'bad\u2029value' },
        { key: 'X-Test-Nbsp', value: 'bad\u00a0value' },
      ];
      const mockedCors: Record<string, string> = {
        'Access-Control-Allow-Origin': '*',
        'X-Test-Safe': 'ok-value',
        'X-Test-Ascii-Bounds': 'GET, OPTIONS; q=0.9 ~!@#$%^&*()_+',
        'X-Test-Empty': '',
      };
      for (const { key, value } of invalidCases) {
        mockedCors[key] = value;
      }

      await withPatchedModules<LlmsRouteModule>(
        target.routeRelPath,
        {
          '@/server/rate/mcp': {
            MCP_DISCOVERY_CORS_HEADERS: mockedCors,
            [target.builderName]: () => '# Rate discovery\n',
          },
        },
        async (route) => {
          assert.equal(route.dynamic, 'force-static');
          assert.deepEqual(Object.keys(route).sort(), [
            'GET',
            'OPTIONS',
            'dynamic',
          ]);

          for (const method of ['GET', 'OPTIONS'] as const) {
            const res = await route[method]();
            assert.equal(res.status, method === 'GET' ? 200 : 204);
            assert.equal(
              res.headers.get('access-control-allow-origin'),
              '*',
              `${target.label} ${method} must pass through clean Access-Control-Allow-Origin`
            );
            assert.equal(
              res.headers.get('x-test-safe'),
              'ok-value',
              `${target.label} ${method} must pass through clean custom CORS header`
            );
            assert.equal(
              res.headers.get('x-test-ascii-bounds'),
              'GET, OPTIONS; q=0.9 ~!@#$%^&*()_+',
              `${target.label} ${method} must preserve printable ASCII boundary characters (0x20-0x7e)`
            );
            assert.equal(
              res.headers.get('x-test-empty'),
              '',
              `${target.label} ${method} must preserve empty ASCII header values`
            );
            assert.equal(
              res.headers.get('content-signal'),
              'ai-train=yes, search=yes, ai-input=yes',
              `${target.label} ${method} must preserve Content-Signal`
            );
            assert.equal(
              res.headers.get('access-control-expose-headers'),
              'Content-Signal',
              `${target.label} ${method} must preserve Access-Control-Expose-Headers`
            );
            assert.equal(
              res.headers.get('x-content-type-options'),
              'nosniff',
              `${target.label} ${method} must preserve X-Content-Type-Options`
            );
            for (const { key } of invalidCases) {
              assert.equal(
                res.headers.get(key),
                null,
                `${target.label} ${method} must drop ${key}`
              );
            }
          }
        }
      );
    });
  }
});
