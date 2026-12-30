import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  normalizeMarkdownPath,
  renderDevelopersMarkdown,
} from '@/lib/markdown-view';
import { proxy } from '@/proxy';
import { buildRateLlmsFullTxt, buildRateLlmsTxt } from '../mcp';
import { buildRateOpenApiSpec } from '../openapi';
import { handleOpenApiGet } from '../openapi-route';

const EM_OR_EN_DASH_RE = /[\u2013\u2014]/;

function extractRouteTokensFromLine(line: string, label: string): string[] {
  const matches = [...line.matchAll(/`(\/[^`]*)`/g)].map((match) => match[1]!);
  assert.ok(matches.length > 0, `${label}: expected route tokens in line`);
  return matches;
}

function getLlmsNegotiableRoutes(): string[] {
  const llmsLine = buildRateLlmsTxt()
    .split('\n')
    .find((line) => line.startsWith('- Markdown Content Negotiation'));
  assert.ok(llmsLine, 'buildRateLlmsTxt() must contain Markdown route line');
  const start = llmsLine.indexOf('Supported on ');
  assert.ok(start >= 0, 'buildRateLlmsTxt() must list "Supported on ..."');
  return extractRouteTokensFromLine(
    llmsLine.slice(start),
    'buildRateLlmsTxt()'
  );
}

function getLlmsFullNegotiableRoutes(): string[] {
  const llmsFullLine = buildRateLlmsFullTxt()
    .split('\n')
    .find((line) => line.startsWith('- Send `Accept: text/markdown` on '));
  assert.ok(
    llmsFullLine,
    'buildRateLlmsFullTxt() must contain Markdown route line'
  );
  return extractRouteTokensFromLine(llmsFullLine, 'buildRateLlmsFullTxt()');
}

function getDevelopersNegotiableRoutes(): string[] {
  const devMd = renderDevelopersMarkdown({
    locale: 'en',
    observedAt: '2026-12-30T00:00:00.000Z',
    title: 'Developer portal - REST API v1',
    subtitle: 'Open API documentation.',
  });
  const devLine = devMd
    .split('\n')
    .find((line) => line.includes('Negotiable public routes'));
  assert.ok(devLine, 'renderDevelopersMarkdown() must contain route line');
  assert.equal(
    EM_OR_EN_DASH_RE.test(devLine),
    false,
    'renderDevelopersMarkdown() route line must use ASCII hyphens only'
  );
  assert.ok(
    devLine.includes('`/mcp` (`Accept` header only)'),
    'renderDevelopersMarkdown() must document /mcp as Accept header only'
  );
  return extractRouteTokensFromLine(
    devLine.slice(devLine.indexOf('('), devLine.indexOf(') serve ')),
    'renderDevelopersMarkdown()'
  );
}

type OpenApiSpecDoc = {
  paths?: {
    '/api/v1/rate/markdown'?: {
      get?: {
        operationId?: string;
        description?: string;
        parameters?: Array<{ name?: string; description?: string }>;
      };
    };
  };
};

function assertMarkdownOpenApiParity(
  spec: OpenApiSpecDoc,
  llmsRoutes: string[],
  sourceLabel: string
): void {
  const op = spec.paths?.['/api/v1/rate/markdown']?.get;
  assert.ok(op, `${sourceLabel}: GET /api/v1/rate/markdown must exist`);
  assert.equal(op.operationId, 'getMarkdownView');

  const desc = op.description ?? '';
  const pathParamDesc =
    op.parameters?.find((param) => param.name === 'path')?.description ?? '';

  assert.equal(
    EM_OR_EN_DASH_RE.test(desc),
    false,
    `${sourceLabel}: description must not contain em-dashes or en-dashes`
  );
  assert.equal(
    EM_OR_EN_DASH_RE.test(pathParamDesc),
    false,
    `${sourceLabel}: path param description must not contain em-dashes or en-dashes`
  );

  for (const route of llmsRoutes) {
    assert.ok(
      desc.includes(`\`${route}\``),
      `${sourceLabel}: getMarkdownView description must include ${route}`
    );
  }
  assert.ok(
    desc.includes('`/mcp` (`Accept` header only)'),
    `${sourceLabel}: description must note /mcp is Accept header only`
  );
  assert.ok(
    desc.includes('`Accept: text/markdown`'),
    `${sourceLabel}: description must mention Accept: text/markdown negotiation`
  );
  assert.ok(
    pathParamDesc.includes('/methodology'),
    `${sourceLabel}: path param description must include /methodology`
  );
  assert.ok(
    pathParamDesc.includes('/mcp') &&
      pathParamDesc.includes('Accept: text/markdown') &&
      pathParamDesc.includes('not supported via `?path=/mcp`'),
    `${sourceLabel}: path param description must note /mcp is Accept: text/markdown only`
  );
}

describe('OpenAPI getMarkdownView /mcp & /methodology parity (#6912)', () => {
  it('keeps llms.txt, llms-full.txt, /developers, and OpenAPI getMarkdownView aligned', async () => {
    const llmsRoutes = getLlmsNegotiableRoutes();
    const llmsFullRoutes = getLlmsFullNegotiableRoutes();
    const devRoutes = getDevelopersNegotiableRoutes();

    assert.ok(llmsRoutes.includes('/mcp'), 'llms.txt must include /mcp');
    assert.ok(
      llmsRoutes.includes('/methodology'),
      'llms.txt must include /methodology'
    );
    assert.deepEqual(
      new Set(llmsFullRoutes),
      new Set(llmsRoutes),
      'llms-full.txt negotiable routes must match llms.txt'
    );
    assert.deepEqual(
      new Set(devRoutes),
      new Set(llmsRoutes),
      '/developers negotiable routes must match llms.txt'
    );

    const spec = buildRateOpenApiSpec('https://rate.vn') as OpenApiSpecDoc;
    assertMarkdownOpenApiParity(spec, llmsRoutes, 'buildRateOpenApiSpec');

    const res = await handleOpenApiGet(
      new NextRequest('https://rate.vn/api/v1/rate/openapi')
    );
    assert.equal(res.status, 200);
    const liveSpec = (await res.json()) as OpenApiSpecDoc;
    assertMarkdownOpenApiParity(
      liveSpec,
      llmsRoutes,
      'GET /api/v1/rate/openapi'
    );
  });

  it('refreshes stale fallback descriptions in openapi-route.ts to include /methodology and /mcp', async () => {
    const localRequire = createRequire(import.meta.url);
    const openapiRoutePath = localRequire.resolve('../openapi-route');
    const previousEntry = localRequire.cache[openapiRoutePath];
    const originalLoad = (
      Module as unknown as {
        _load: (
          request: string,
          parent: NodeJS.Module | null,
          isMain: boolean
        ) => unknown;
      }
    )._load;

    const staleSpec: OpenApiSpecDoc = {
      paths: {
        '/api/v1/rate/markdown': {
          get: {
            operationId: 'getMarkdownView',
            description:
              'Legacy description covering /combo-cart, /deals, /categories, /chains, and /requests only.',
            parameters: [
              {
                name: 'path',
                description:
                  'Legacy path list: /combo-cart, /deals, /categories, /chains, /requests.',
              },
            ],
          },
        },
      },
    };

    delete localRequire.cache[openapiRoutePath];
    (
      Module as unknown as {
        _load: (
          request: string,
          parent: NodeJS.Module | null,
          isMain: boolean
        ) => unknown;
      }
    )._load = (request, parent, isMain) => {
      if (request === '@/server/rate/openapi' || request === './openapi') {
        return { buildRateOpenApiSpec: () => staleSpec };
      }
      return originalLoad(request, parent, isMain);
    };

    try {
      const mockedRoute = localRequire(
        '../openapi-route'
      ) as typeof import('../openapi-route');
      const res = await mockedRoute.handleOpenApiGet(
        new NextRequest('https://rate.vn/api/v1/rate/openapi')
      );
      assert.equal(res.status, 200);
      const patched = (await res.json()) as OpenApiSpecDoc;
      assertMarkdownOpenApiParity(
        patched,
        getLlmsNegotiableRoutes(),
        'openapi-route fallback'
      );
    } finally {
      (
        Module as unknown as {
          _load: (
            request: string,
            parent: NodeJS.Module | null,
            isMain: boolean
          ) => unknown;
        }
      )._load = originalLoad;
      if (previousEntry) {
        localRequire.cache[openapiRoutePath] = previousEntry;
      } else {
        delete localRequire.cache[openapiRoutePath];
      }
    }
  });

  it('confirms /mcp is served via Accept: text/markdown negotiation only (not normalizeMarkdownPath)', async () => {
    assert.equal(
      normalizeMarkdownPath('/mcp'),
      null,
      '/mcp must not be accepted as a direct /api/v1/rate/markdown?path=/mcp route'
    );
    const mcpRes = await proxy(
      new NextRequest('https://rate.vn/mcp', {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
        },
      })
    );
    assert.equal(mcpRes.status, 200);
    assert.match(
      mcpRes.headers.get('content-type') ?? '',
      /^text\/markdown\b/i
    );
    assert.equal(
      mcpRes.headers.get('x-middleware-rewrite'),
      null,
      '/mcp Markdown negotiation must be served directly, not rewritten to /api/v1/rate/markdown'
    );
  });
});
