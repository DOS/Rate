import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  AI_DAILY_SHORTS_FORMAT,
  AI_DAILY_SHORTS_MAX_BEAT_LENGTH,
  AI_DAILY_SHORTS_MAX_CTA_LENGTH,
  AI_DAILY_SHORTS_MAX_DURATION_SEC,
  AI_DAILY_SHORTS_MAX_HASHTAG_LENGTH,
  AI_DAILY_SHORTS_MAX_HASHTAGS,
  AI_DAILY_SHORTS_MAX_HOOK_LENGTH,
  AI_DAILY_SHORTS_MAX_TITLE_LENGTH,
  AI_DAILY_SHORTS_MIN_DURATION_SEC,
  AI_DAILY_SHORTS_SCHEMA_VERSION,
} from '@/lib/ai-daily-shorts';
import {
  AI_DIGEST_COMPARISON_SCOPE,
  AI_DIGEST_MAX_LIMIT,
  parseAiDigestFormatStrict,
  parseAiDigestLimitStrict,
  parseAiDigestLocaleStrict,
  parseAiDigestMinTrustStrict,
  parseAiDigestOfficialOnlyStrict,
  parseAiDigestPlatformStrict,
} from '@/lib/ai-digest';
import { PUBLIC_API_ENDPOINTS } from '@/server/rate/agent-telemetry';
import { PUBLIC_API_MARKDOWN_EXPOSE_HEADERS } from '@/server/rate/api-handler';
import type {
  CrossPlatformDealRadarResponse,
  CrossPlatformDealRadarWithStatusResult,
} from '@/server/rate/deals';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
} from '@/server/rate/mcp';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import type * as AiDigestRouteModule from '../../api/v1/rate/ai-digest/route';

const AI_DIGEST_PATH = '/api/v1/rate/ai-digest';
const AI_DIGEST_URL = `https://rate.vn${AI_DIGEST_PATH}`;
const EM_EN_DASH_RE = /[\u2013\u2014]/;
const EXPECTED_CONTENT_SIGNAL = 'ai-train=yes, search=yes, ai-input=yes';

const MOCK_RADAR: CrossPlatformDealRadarResponse = {
  generatedAt: '2026-12-31T08:00:00.000Z',
  categoryFilter: 'all',
  platformFilter: 'all',
  totalClustersAnalyzed: 12,
  totalOffersAnalyzed: 48,
  totalMerchantsAnalyzed: 6,
  genuineDeals: [
    {
      id: 'parity-deal-1',
      verdict: 'genuine_all_time_low',
      verdictBadgeVi: 'Gia tot',
      productSlug: 'iphone-16-256gb',
      productName: 'iPhone 16 \u2014 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      productHref: '/smartphones/iphone-16-256gb',
      imageUrl: null,
      platform: 'cellphones',
      merchantId: 'm-1',
      merchantName: 'CellphoneS',
      isOfficialMall: true,
      merchantRiskScore: 10,
      offerUrl: 'https://cellphones.com.vn/iphone-16-256gb',
      currency: 'VND',
      priceCurrent: 19_500_000,
      priceOriginal: 22_990_000,
      marketMedianPrice: 22_000_000,
      marketMinPrice: 19_500_000,
      marketMaxPrice: 23_000_000,
      savingsVsMedianVnd: 2_500_000,
      savingsVsMedianPct: 11.4,
      marketOfferCount: 4,
      claimedDiscountPct: 15.2,
      fakeMarkupPct: 0,
      jreviewsScore10: 8.4,
      ratingSource: 'expert',
      explanationVi: 'Deal',
      observed_at: '2026-12-31T07:55:00.000Z',
    },
  ],
  fakeSaleTraps: [],
  priceSpreadLeaders: [],
};

const HEALTHY_RESULT: CrossPlatformDealRadarWithStatusResult = {
  radar: MOCK_RADAR,
  categoryMapDegraded: false,
  itemLinksDegraded: false,
  degraded: false,
};

const DEGRADED_RESULT: CrossPlatformDealRadarWithStatusResult = {
  radar: MOCK_RADAR,
  categoryMapDegraded: true,
  itemLinksDegraded: false,
  degraded: true,
};

function withStubbedAiDigestRoute(
  radarResult: CrossPlatformDealRadarWithStatusResult,
  fn: (route: typeof AiDigestRouteModule) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve('../../api/v1/rate/ai-digest/route');
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate/deals') {
      return {
        getCrossPlatformDealRadarWithStatus: async () => radarResult,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  return (async () => {
    try {
      const isolated = require(routePath) as typeof AiDigestRouteModule;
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

function parseDocumentedQueryParams(querySpec: string): Map<string, string> {
  const stripped = querySpec.replace(/^\?/, '');
  const result = new Map<string, string>();
  for (const part of stripped.split('&')) {
    const eqIndex = part.indexOf('=');
    assert.ok(eqIndex > 0, `Malformed documented query param: ${part}`);
    const key = part.slice(0, eqIndex);
    const spec = part.slice(eqIndex + 1);
    assert.equal(
      result.has(key),
      false,
      `Duplicate documented query param: ${key}`
    );
    result.set(key, spec);
  }
  return result;
}

function assertHeaderTokenPresent(
  headerValue: string | null,
  expectedToken: string,
  label: string
) {
  assert.ok(headerValue, `${label} must be set`);
  const tokens = headerValue
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  assert.ok(
    tokens.includes(expectedToken.toLowerCase()),
    `${label} ("${headerValue}") must include "${expectedToken}"`
  );
}

describe('ai-digest OpenAPI, llms.txt, and content-negotiation parity (DOS/Rate#7022)', () => {
  it('documents /api/v1/rate/ai-digest in OpenAPI 3.1.0 with JSON, Markdown, Vary, Content-Signal, and X-Markdown-Tokens', () => {
    assert.ok(
      PUBLIC_API_ENDPOINTS.includes(AI_DIGEST_PATH),
      `PUBLIC_API_ENDPOINTS must include ${AI_DIGEST_PATH}`
    );

    const spec = buildRateOpenApiSpec('https://rate.vn');
    assert.equal(spec.openapi, '3.1.0');

    const op = spec.paths[AI_DIGEST_PATH]?.get;
    assert.ok(op, `OpenAPI must document GET ${AI_DIGEST_PATH}`);
    assert.equal(op.operationId, 'getAiDealDigest');
    assert.match(op.description ?? '', /Accept: text\/markdown/);
    assert.match(op.description ?? '', /Vary: Accept/);
    assert.match(
      op.description ?? '',
      /explicit `format` always takes precedence/
    );

    const okResponse = op.responses['200'];
    assert.ok(okResponse, 'OpenAPI 200 response must be defined');
    const jsonSchema = okResponse.content?.['application/json']?.schema as
      { oneOf?: Array<Record<string, unknown>> } | undefined;
    assert.ok(
      jsonSchema,
      'OpenAPI 200 response must document application/json'
    );
    assert.ok(
      Array.isArray(jsonSchema.oneOf) && jsonSchema.oneOf.length === 2,
      'OpenAPI 200 application/json schema must use oneOf for envelope and shorts pack'
    );
    assert.deepEqual(jsonSchema.oneOf, [
      {
        type: 'object',
        required: ['ok', 'data'],
        properties: {
          ok: { type: 'boolean', example: true },
          data: { $ref: '#/components/schemas/AiDigestPayload' },
        },
      },
      { $ref: '#/components/schemas/AiDailyShortsPack' },
    ]);
    assert.ok(
      okResponse.content?.['text/markdown'],
      'OpenAPI 200 response must document text/markdown'
    );

    const shortsPackSchema = spec.components.schemas.AiDailyShortsPack as {
      required?: string[];
      properties?: Record<string, Record<string, unknown>>;
    };
    assert.ok(shortsPackSchema, 'AiDailyShortsPack schema must be defined');
    assert.deepEqual(shortsPackSchema.required, [
      'schemaVersion',
      'format',
      'locale',
      'generatedAt',
      'ratingScale',
      'comparisonScope',
      'canonicalUrl',
      'scripts',
    ]);
    assert.deepEqual(shortsPackSchema.properties?.schemaVersion?.enum, [
      AI_DAILY_SHORTS_SCHEMA_VERSION,
    ]);
    assert.deepEqual(shortsPackSchema.properties?.format?.enum, [
      AI_DAILY_SHORTS_FORMAT,
    ]);
    assert.deepEqual(shortsPackSchema.properties?.locale?.enum, ['vi', 'en']);
    assert.deepEqual(shortsPackSchema.properties?.ratingScale?.enum, [
      '5-star',
    ]);
    assert.deepEqual(shortsPackSchema.properties?.comparisonScope?.enum, [
      AI_DIGEST_COMPARISON_SCOPE,
    ]);
    assert.equal(
      shortsPackSchema.properties?.scripts?.maxItems,
      AI_DIGEST_MAX_LIMIT
    );

    const shortScriptSchema = spec.components.schemas.AiDailyShortScript as {
      required?: string[];
      properties?: Record<string, Record<string, unknown>>;
    };
    assert.ok(shortScriptSchema, 'AiDailyShortScript schema must be defined');
    assert.deepEqual(shortScriptSchema.properties?.verdictType?.enum, [
      'real_deal',
      'fake_sale_alert',
      'price_check',
    ]);
    assert.equal(
      shortScriptSchema.properties?.durationSec?.minimum,
      AI_DAILY_SHORTS_MIN_DURATION_SEC
    );
    assert.equal(
      shortScriptSchema.properties?.durationSec?.maximum,
      AI_DAILY_SHORTS_MAX_DURATION_SEC
    );
    assert.equal(
      shortScriptSchema.properties?.title?.maxLength,
      AI_DAILY_SHORTS_MAX_TITLE_LENGTH
    );
    assert.equal(
      shortScriptSchema.properties?.hook?.maxLength,
      AI_DAILY_SHORTS_MAX_HOOK_LENGTH
    );
    assert.equal(
      shortScriptSchema.properties?.cta?.maxLength,
      AI_DAILY_SHORTS_MAX_CTA_LENGTH
    );
    assert.equal(
      shortScriptSchema.properties?.hashtags?.maxItems,
      AI_DAILY_SHORTS_MAX_HASHTAGS
    );
    assert.equal(
      (shortScriptSchema.properties?.hashtags?.items as { maxLength?: number })
        ?.maxLength,
      AI_DAILY_SHORTS_MAX_HASHTAG_LENGTH
    );

    const shortBeatSchema = spec.components.schemas.AiDailyShortBeat as {
      required?: string[];
      properties?: Record<string, Record<string, unknown>>;
    };
    assert.ok(shortBeatSchema, 'AiDailyShortBeat schema must be defined');
    assert.deepEqual(shortBeatSchema.required, ['timeRange', 'text']);
    assert.equal(
      shortBeatSchema.properties?.text?.maxLength,
      AI_DAILY_SHORTS_MAX_BEAT_LENGTH
    );
    assert.equal(
      EM_EN_DASH_RE.test(
        JSON.stringify({
          shortsPackSchema,
          shortScriptSchema,
          shortBeatSchema,
        })
      ),
      false,
      'OpenAPI shorts schemas must contain zero Unicode em/en-dashes'
    );

    const headers = okResponse.headers ?? {};
    assert.equal(
      headers['Vary']?.schema?.example,
      'Accept',
      'OpenAPI Vary header example must be "Accept"'
    );
    assert.equal(
      headers['Content-Signal']?.schema?.example,
      EXPECTED_CONTENT_SIGNAL,
      'OpenAPI Content-Signal header example must match policy'
    );
    const tokensHeader = headers['X-Markdown-Tokens'];
    assert.ok(
      tokensHeader,
      'OpenAPI 200 response must document X-Markdown-Tokens'
    );
    assert.equal(tokensHeader.schema?.type, 'integer');
    assert.ok(
      typeof tokensHeader.schema?.example === 'number' &&
        Number.isInteger(tokensHeader.schema.example) &&
        tokensHeader.schema.example > 0,
      'OpenAPI X-Markdown-Tokens example must be a positive integer'
    );
    assert.equal(headers['X-Robots-Tag']?.schema?.example, 'noindex');
    assert.equal(headers['X-Content-Type-Options']?.schema?.example, 'nosniff');
    assert.ok(
      headers['X-Rate-Data-Freshness'],
      'OpenAPI 200 response must document X-Rate-Data-Freshness'
    );

    const exposeExample =
      headers['Access-Control-Expose-Headers']?.schema?.example;
    assert.equal(typeof exposeExample, 'string');
    assertHeaderTokenPresent(
      exposeExample as string,
      'Content-Signal',
      'OpenAPI Access-Control-Expose-Headers'
    );
    assertHeaderTokenPresent(
      exposeExample as string,
      'X-Markdown-Tokens',
      'OpenAPI Access-Control-Expose-Headers'
    );

    const paramsByName = new Map(
      (op.parameters ?? []).map((param) => [param.name, param])
    );
    assert.deepEqual(
      [...paramsByName.keys()].sort(),
      [
        'category',
        'format',
        'limit',
        'locale',
        'minTrust',
        'officialOnly',
        'platform',
      ],
      'OpenAPI query parameters must match the ai-digest contract'
    );
    assert.deepEqual(paramsByName.get('format')?.schema?.enum, [
      'json',
      'markdown',
      'shorts',
    ]);
    assert.match(
      paramsByName.get('limit')?.description ?? '',
      /format=shorts/,
      'OpenAPI limit description must clarify format=shorts script cap'
    );
    assert.deepEqual(paramsByName.get('locale')?.schema?.enum, ['vi', 'en']);

    assert.equal(
      EM_EN_DASH_RE.test(JSON.stringify(op)),
      false,
      'OpenAPI ai-digest operation must contain zero Unicode em/en-dashes'
    );
  });

  it('exposes /api/v1/rate/ai-digest with valid query parameters and zero em/en-dashes in llms.txt and llms-full.txt', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const op = spec.paths[AI_DIGEST_PATH]?.get;
    assert.ok(op, `OpenAPI must document GET ${AI_DIGEST_PATH}`);
    const openApiParamNames = new Set(
      (op.parameters ?? []).map((param) => param.name)
    );

    const llmsTxt = buildRateLlmsTxt();
    const llmsFullTxt = buildRateLlmsFullTxt();

    assert.equal(
      EM_EN_DASH_RE.test(llmsTxt),
      false,
      'llms.txt must contain zero Unicode em/en-dashes'
    );
    assert.equal(
      EM_EN_DASH_RE.test(llmsFullTxt),
      false,
      'llms-full.txt must contain zero Unicode em/en-dashes'
    );

    const llmsOpenApiLine = llmsTxt
      .split('\n')
      .find((line) => line.startsWith('- [OpenAPI 3.1.0 Specification]'));
    assert.ok(llmsOpenApiLine, 'llms.txt must include OpenAPI 3.1.0 line');
    assert.ok(
      llmsOpenApiLine.includes('`/ai-digest`'),
      'llms.txt OpenAPI summary must include /ai-digest'
    );

    const llmsDigestLine = llmsTxt
      .split('\n')
      .find((line) =>
        line.includes(`${CANONICAL_RATE_ORIGIN}${AI_DIGEST_PATH}`)
      );
    assert.ok(
      llmsDigestLine,
      `llms.txt must link ${CANONICAL_RATE_ORIGIN}${AI_DIGEST_PATH}`
    );
    const llmsQueryMatch = llmsDigestLine.match(
      /\/api\/v1\/rate\/ai-digest\)\s+\(`(\?[^`]+)`/
    );
    assert.ok(
      llmsQueryMatch?.[1],
      'llms.txt must document query parameters for /api/v1/rate/ai-digest'
    );
    const llmsParams = parseDocumentedQueryParams(llmsQueryMatch[1]);
    for (const key of llmsParams.keys()) {
      assert.ok(
        openApiParamNames.has(key),
        `llms.txt advertises unknown ai-digest query param "${key}"`
      );
    }

    const section6Start = llmsFullTxt.indexOf('## 6.');
    assert.ok(section6Start >= 0, 'llms-full.txt must contain Section 6');
    const section7Start = llmsFullTxt.indexOf('## 7.', section6Start);
    assert.ok(
      section7Start > section6Start,
      'llms-full.txt must contain Section 7'
    );
    const section6 = llmsFullTxt.slice(section6Start, section7Start);
    const fullDigestLine = section6
      .split('\n')
      .find((line) => line.includes(`\`${AI_DIGEST_PATH}\``));
    assert.ok(
      fullDigestLine,
      `llms-full.txt Section 6 must list ${AI_DIGEST_PATH}`
    );
    const fullQueryMatch = fullDigestLine.match(
      /\/api\/v1\/rate\/ai-digest`\s+\(`(\?[^`]+)`/
    );
    assert.ok(
      fullQueryMatch?.[1],
      'llms-full.txt must document query parameters for /api/v1/rate/ai-digest'
    );
    const fullParams = parseDocumentedQueryParams(fullQueryMatch[1]);
    assert.deepEqual(
      [...fullParams.keys()].sort(),
      [...openApiParamNames].sort(),
      'llms-full.txt query params must match OpenAPI 1:1'
    );

    // Validate documented parameter values against strict parsers.
    for (const [label, params] of [
      ['llms.txt', llmsParams],
      ['llms-full.txt', fullParams],
    ] as const) {
      assert.equal(
        params.get('format'),
        'json|markdown|shorts',
        `${label} format spec`
      );
      for (const value of (params.get('format') ?? '').split('|')) {
        assert.notEqual(
          parseAiDigestFormatStrict(value),
          null,
          `${label} format value "${value}" must be accepted by parser`
        );
      }

      assert.equal(params.get('locale'), 'vi|en', `${label} locale spec`);
      for (const value of (params.get('locale') ?? '').split('|')) {
        assert.notEqual(
          parseAiDigestLocaleStrict(value),
          null,
          `${label} locale value "${value}" must be accepted by parser`
        );
      }

      assert.equal(
        params.get('officialOnly'),
        'true|false',
        `${label} officialOnly spec`
      );
      for (const value of (params.get('officialOnly') ?? '').split('|')) {
        assert.notEqual(
          parseAiDigestOfficialOnlyStrict(value),
          null,
          `${label} officialOnly value "${value}" must be accepted by parser`
        );
      }

      assert.equal(
        params.get('platform'),
        '<slug|all>',
        `${label} platform spec`
      );
      assert.equal(parseAiDigestPlatformStrict('all'), 'all');

      assert.equal(params.get('minTrust'), '0..100', `${label} minTrust spec`);
      assert.equal(parseAiDigestMinTrustStrict('0'), 0);
      assert.equal(parseAiDigestMinTrustStrict('100'), 100);

      if (params.has('limit')) {
        assert.equal(params.get('limit'), '1..20', `${label} limit spec`);
        assert.equal(parseAiDigestLimitStrict('1'), 1);
        assert.equal(parseAiDigestLimitStrict('20'), 20);
      }
    }

    // Ensure MCP surface counts remain untouched (21 / 4 / 9 / 6).
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    assert.equal(MCP_RESOURCE_DEFINITIONS.length, 4);
    assert.equal(MCP_RESOURCE_TEMPLATE_DEFINITIONS.length, 9);
    assert.equal(MCP_PROMPT_DEFINITIONS.length, 6);
  });

  it('emits Vary: Accept on JSON and Markdown responses and prioritizes ?format=json over Accept: text/markdown', async () => {
    let ipCounter = 1;
    const nextHeaders = (accept?: string): Record<string, string> => {
      const headers: Record<string, string> = {
        'x-forwarded-for': `203.0.113.${ipCounter}`,
      };
      ipCounter += 1;
      if (accept !== undefined) {
        headers.accept = accept;
      }
      return headers;
    };

    const cases = [
      {
        label: 'default request (no format, no Accept)',
        url: AI_DIGEST_URL,
        accept: undefined,
        expectedKind: 'json',
      },
      {
        label: 'Accept: text/markdown negotiates Markdown',
        url: AI_DIGEST_URL,
        accept: 'text/markdown',
        expectedKind: 'markdown',
      },
      {
        label: 'explicit ?format=json overrides Accept: text/markdown',
        url: `${AI_DIGEST_URL}?format=json`,
        accept: 'text/markdown',
        expectedKind: 'json',
      },
      {
        label: 'explicit ?format=json overrides higher markdown q-value',
        url: `${AI_DIGEST_URL}?format=json`,
        accept: 'text/markdown;q=1.0, application/json;q=0.1',
        expectedKind: 'json',
      },
      {
        label: 'explicit ?format=shorts overrides Accept: text/markdown',
        url: `${AI_DIGEST_URL}?format=shorts`,
        accept: 'text/markdown',
        expectedKind: 'shorts',
      },
      {
        label: 'explicit ?format=markdown overrides Accept: application/json',
        url: `${AI_DIGEST_URL}?format=markdown`,
        accept: 'application/json',
        expectedKind: 'markdown',
      },
      {
        label: 'higher markdown q-value negotiates Markdown',
        url: AI_DIGEST_URL,
        accept: 'text/markdown;q=0.9, application/json;q=0.5',
        expectedKind: 'markdown',
      },
      {
        label: 'equal markdown and json q-value defaults to JSON',
        url: AI_DIGEST_URL,
        accept: 'text/markdown;q=0.5, application/json;q=0.5',
        expectedKind: 'json',
      },
      {
        label: 'zero markdown q-value falls back to JSON',
        url: AI_DIGEST_URL,
        accept: 'text/markdown;q=0',
        expectedKind: 'json',
      },
    ] as const;

    await withStubbedAiDigestRoute(HEALTHY_RESULT, async (route) => {
      for (const testCase of cases) {
        const res = await route.GET(
          new NextRequest(testCase.url, {
            headers: nextHeaders(testCase.accept),
          })
        );
        assert.equal(res.status, 200, `${testCase.label}: expected 200`);
        assertHeaderTokenPresent(
          res.headers.get('vary'),
          'Accept',
          `${testCase.label} Vary`
        );
        assert.equal(
          res.headers.get('content-signal'),
          EXPECTED_CONTENT_SIGNAL,
          `${testCase.label}: Content-Signal mismatch`
        );
        assert.equal(
          res.headers.get('access-control-expose-headers'),
          PUBLIC_API_MARKDOWN_EXPOSE_HEADERS,
          `${testCase.label}: Access-Control-Expose-Headers mismatch`
        );
        assert.equal(
          res.headers.get('x-content-type-options'),
          'nosniff',
          `${testCase.label}: X-Content-Type-Options must be nosniff`
        );

        const bodyText = await res.text();
        assert.equal(
          EM_EN_DASH_RE.test(bodyText),
          false,
          `${testCase.label}: response body must contain zero em/en-dashes`
        );

        const contentType = res.headers.get('content-type') ?? '';
        if (testCase.expectedKind === 'markdown') {
          assert.match(
            contentType,
            /^text\/markdown\b/i,
            `${testCase.label}: expected text/markdown Content-Type`
          );
          const tokenHeader = res.headers.get('x-markdown-tokens');
          assert.ok(
            tokenHeader && /^[1-9]\d*$/.test(tokenHeader),
            `${testCase.label}: expected positive integer X-Markdown-Tokens, got ${String(tokenHeader)}`
          );
          assert.equal(
            res.headers.get('x-robots-tag'),
            'noindex',
            `${testCase.label}: Markdown response must set X-Robots-Tag: noindex`
          );
          assert.match(bodyText, /^# /);
        } else if (testCase.expectedKind === 'shorts') {
          assert.match(
            contentType,
            /^application\/json\b/i,
            `${testCase.label}: expected application/json Content-Type`
          );
          assert.equal(
            res.headers.get('x-markdown-tokens'),
            null,
            `${testCase.label}: shorts JSON response must omit X-Markdown-Tokens`
          );
          const parsed = JSON.parse(bodyText) as {
            ok?: unknown;
            schemaVersion: string;
            format: string;
            ratingScale: string;
            comparisonScope: string;
            scripts: unknown[];
          };
          assert.equal(
            'ok' in parsed,
            false,
            `${testCase.label}: shorts response must be a bare AiDailyShortsPack without ok envelope`
          );
          assert.equal(parsed.schemaVersion, AI_DAILY_SHORTS_SCHEMA_VERSION);
          assert.equal(parsed.format, AI_DAILY_SHORTS_FORMAT);
          assert.equal(parsed.ratingScale, '5-star');
          assert.equal(parsed.comparisonScope, AI_DIGEST_COMPARISON_SCOPE);
          assert.ok(Array.isArray(parsed.scripts));
        } else {
          assert.match(
            contentType,
            /^application\/json\b/i,
            `${testCase.label}: expected application/json Content-Type`
          );
          assert.equal(
            res.headers.get('x-markdown-tokens'),
            null,
            `${testCase.label}: JSON response must omit X-Markdown-Tokens`
          );
          const parsed = JSON.parse(bodyText) as {
            ok: boolean;
            data: { ratingScale: string };
          };
          assert.equal(parsed.ok, true);
          assert.equal(parsed.data.ratingScale, '5-star');
        }
      }
    });

    await withStubbedAiDigestRoute(DEGRADED_RESULT, async (route) => {
      for (const req of [
        {
          label: 'degraded JSON response',
          url: `${AI_DIGEST_URL}?format=json`,
          accept: 'text/markdown',
          contentTypeRe: /^application\/json\b/i,
        },
        {
          label: 'degraded Markdown response',
          url: AI_DIGEST_URL,
          accept: 'text/markdown',
          contentTypeRe: /^text\/markdown\b/i,
        },
      ]) {
        const res = await route.GET(
          new NextRequest(req.url, { headers: nextHeaders(req.accept) })
        );
        assert.equal(res.status, 200, `${req.label}: expected 200`);
        assert.match(res.headers.get('content-type') ?? '', req.contentTypeRe);
        assertHeaderTokenPresent(
          res.headers.get('vary'),
          'Accept',
          `${req.label} Vary`
        );
        assert.equal(
          res.headers.get('cache-control'),
          'no-store',
          `${req.label}: degraded response must set Cache-Control: no-store`
        );
        assert.equal(
          res.headers.get('content-signal'),
          EXPECTED_CONTENT_SIGNAL,
          `${req.label}: degraded response must keep Content-Signal`
        );
      }
    });
  });
});
