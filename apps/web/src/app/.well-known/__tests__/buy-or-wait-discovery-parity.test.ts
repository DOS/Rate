import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  evaluateBuyOrWait,
  parseBuyOrWaitFormatStrict,
  type BuyOrWaitLocale,
  type BuyOrWaitResult,
} from '@/lib/buy-or-wait';
import { PUBLIC_API_ENDPOINTS } from '@/server/rate/agent-telemetry';
import { PUBLIC_API_MARKDOWN_EXPOSE_HEADERS } from '@/server/rate/api-handler';
import type { BuyOrWaitServiceResult } from '@/server/rate/buy-or-wait';
import { buildRateLlmsFullTxt, buildRateLlmsTxt } from '@/server/rate/mcp';
import { buildRateOpenApiSpec } from '@/server/rate/openapi';
import type * as BuyOrWaitRouteModule from '../../api/v1/rate/buy-or-wait/route';

const BUY_OR_WAIT_PATH = '/api/v1/rate/buy-or-wait';
const BUY_OR_WAIT_URL = `https://rate.vn${BUY_OR_WAIT_PATH}`;
const SAMPLE_SLUG = 'apple-iphone-16-128gb';
const EM_EN_DASH_RE = /[\u2013\u2014]|&[mn]dash;/i;
const RATING_OUT_OF_10_RE = /\b\d+(?:\.\d+)?\s*\/\s*10\b/i;
const THANG_10_RE =
  /\b(?:thang\s+(?:\u0111i\u1ec3m\s+)?10|out\s+of\s+10|10-point)\b/i;
const EXPECTED_CONTENT_SIGNAL = 'ai-train=yes, search=yes, ai-input=yes';
const REF_NOW_MS = Date.parse('2026-12-31T08:00:00.000Z');
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const REF_OBSERVED_AT = new Date(REF_NOW_MS - 5 * MINUTE_MS).toISOString();
const REF_OLDER_OBSERVED_AT = new Date(
  REF_NOW_MS - 10 * MINUTE_MS
).toISOString();

function buildMockHistoryPoints() {
  const points: Array<{
    product_id: string;
    price: number;
    price_original: number;
    recorded_at: string;
    source: string;
  }> = [];
  for (let daysAgo = 60; daysAgo >= 1; daysAgo -= 2) {
    const recordedAt = new Date(REF_NOW_MS - daysAgo * DAY_MS).toISOString();
    points.push({
      product_id: 'offer-1',
      price: daysAgo <= 5 ? 19_500_000 : 22_000_000,
      price_original: 23_990_000,
      recorded_at: recordedAt,
      source: 'cellphones',
    });
  }
  return points;
}

function buildMockBuyOrWaitResult(
  locale: BuyOrWaitLocale,
  options?: {
    readonly injectDashesInReason?: boolean;
    readonly degraded?: boolean;
  }
): BuyOrWaitResult {
  const evaluated = evaluateBuyOrWait({
    slug: SAMPLE_SLUG,
    canonicalPath: `/smartphones/${SAMPLE_SLUG}`,
    locale,
    currency: 'VND',
    offers: [
      {
        id: 'offer-1',
        platform: 'cellphones',
        price_current: 19_500_000,
        price_original: 22_990_000,
        currency: 'VND',
        availability: 'in_stock',
        observed_at: REF_OBSERVED_AT,
        is_official: true,
        merchant: {
          is_official: true,
          risk_score: 8,
          bait_price_warning: false,
        },
      },
      {
        id: 'offer-2',
        platform: 'fptshop',
        price_current: 19_990_000,
        price_original: 22_990_000,
        currency: 'VND',
        availability: 'in_stock',
        observed_at: REF_OLDER_OBSERVED_AT,
        is_official: true,
        merchant: {
          is_official: true,
          risk_score: 10,
          bait_price_warning: false,
        },
      },
    ],
    historyPoints: buildMockHistoryPoints(),
    reviewSummary: {
      total_analyzed: 24,
      authentic_pct: 91.7,
      suspicious_pct: 4.2,
      fake_pct: 4.1,
    },
    windowTruncated: options?.degraded === true,
    referenceTimestampMs: REF_NOW_MS,
    observedAt: REF_OBSERVED_AT,
  });

  if (options?.injectDashesInReason) {
    return {
      ...evaluated,
      reasons: [
        locale === 'en'
          ? 'Price drop verified \u2014 range 19.5M \u2013 22.0M VND.'
          : 'Giam gia xac minh \u2014 bien do 19,5 \u2013 22,0 trieu VND.',
        ...evaluated.reasons,
      ],
    };
  }
  return evaluated;
}

function withStubbedBuyOrWaitRoute(
  options: {
    readonly degraded?: boolean;
    readonly injectDashesInReason?: boolean;
    readonly notFound?: boolean;
  },
  fn: (
    route: typeof BuyOrWaitRouteModule,
    calls: Array<{ slug: string; locale: BuyOrWaitLocale }>
  ) => Promise<void>
): Promise<void> {
  const modInternals = Module as unknown as {
    _load: (
      request: string,
      parent: NodeModule | null,
      isMain: boolean
    ) => unknown;
  };
  const origLoad = modInternals._load;
  const routePath = require.resolve('../../api/v1/rate/buy-or-wait/route');
  const prevEntry = require.cache[routePath];
  delete require.cache[routePath];
  const calls: Array<{ slug: string; locale: BuyOrWaitLocale }> = [];

  modInternals._load = function patchedLoad(
    req: string,
    parent: NodeModule | null,
    isMain: boolean
  ): unknown {
    if (req === '@/server/rate/buy-or-wait') {
      return {
        parseBuyOrWaitSlug(raw: unknown): string | null {
          if (typeof raw !== 'string') return null;
          const cleaned = raw.trim().toLowerCase();
          if (!cleaned || cleaned.length > 120 || cleaned.includes('..')) {
            return null;
          }
          return /^[a-z0-9._-]+$/.test(cleaned) ? cleaned : null;
        },
        parseBuyOrWaitLocaleStrict(raw: unknown): BuyOrWaitLocale | null {
          if (raw === undefined || raw === null) return 'vi';
          if (typeof raw !== 'string') return null;
          const cleaned = raw.trim().toLowerCase();
          if (!cleaned || cleaned === 'vi') return 'vi';
          if (cleaned === 'en') return 'en';
          return null;
        },
        isBuyOrWaitTransientOutageError(): boolean {
          return false;
        },
        async executeBuyOrWaitAdvice(params: {
          slug: string;
          locale?: BuyOrWaitLocale;
        }): Promise<BuyOrWaitServiceResult> {
          const locale: BuyOrWaitLocale = params.locale === 'en' ? 'en' : 'vi';
          calls.push({ slug: params.slug, locale });
          if (options.notFound) {
            return {
              ok: false,
              code: 'NOT_FOUND',
              error: 'Product not found',
            };
          }
          return {
            ok: true,
            data: buildMockBuyOrWaitResult(locale, {
              degraded: options.degraded,
              injectDashesInReason: options.injectDashesInReason,
            }),
            degraded: options.degraded === true,
          };
        },
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  return (async () => {
    try {
      const isolated = require(routePath) as typeof BuyOrWaitRouteModule;
      await fn(isolated, calls);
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

/**
 * Extracts the query string attached to `/api/v1/rate/buy-or-wait` regardless
 * of whether `llms.txt` / `llms-full.txt` renders it as an inline query URL,
 * a Markdown link followed by a parenthesized code snippet, or a backticked
 * path followed by a parenthesized code snippet.
 */
function extractBuyOrWaitQueryFromLine(line: string): string | null {
  const patterns = [
    /\/api\/v1\/rate\/buy-or-wait(\?[^\s`)]+)/,
    /\/api\/v1\/rate\/buy-or-wait\)\s*\(`(\?[^`]+)`/,
    /\/api\/v1\/rate\/buy-or-wait`\s*\(`(\?[^`]+)`/,
  ];
  for (const pattern of patterns) {
    const match = line.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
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

function assertVaryIncludesAccept(headers: Headers, label: string) {
  const varyValues: string[] = [];
  for (const [key, value] of headers.entries()) {
    if (key.toLowerCase() === 'vary') {
      varyValues.push(value);
    }
  }
  assert.ok(varyValues.length > 0, `${label}: Vary header must be present`);
  assertHeaderTokenPresent(varyValues.join(', '), 'Accept', `${label} Vary`);
}

function assertZeroRatingOutOf10Leaks(text: string, label: string) {
  assert.equal(
    RATING_OUT_OF_10_RE.test(text),
    false,
    `${label}: must not expose /10 rating strings`
  );
  assert.equal(
    THANG_10_RE.test(text),
    false,
    `${label}: must not expose "thang 10" rating strings`
  );
}

describe('buy-or-wait OpenAPI, llms.txt, and content-negotiation parity (DOS/Rate#7052)', () => {
  it('documents /api/v1/rate/buy-or-wait in OpenAPI 3.1.0 with JSON, Markdown, Vary, Content-Signal, and X-Markdown-Tokens', () => {
    assert.ok(
      PUBLIC_API_ENDPOINTS.includes(BUY_OR_WAIT_PATH),
      `PUBLIC_API_ENDPOINTS must include ${BUY_OR_WAIT_PATH}`
    );

    const spec = buildRateOpenApiSpec('https://rate.vn');
    assert.equal(spec.openapi, '3.1.0');

    const op = spec.paths[BUY_OR_WAIT_PATH]?.get;
    assert.ok(op, `OpenAPI must document GET ${BUY_OR_WAIT_PATH}`);
    assert.equal(op.operationId, 'getBuyOrWaitAdvice');
    assert.match(op.description ?? '', /Accept: text\/markdown/);
    assert.match(op.description ?? '', /Vary: Accept/);
    assert.match(
      op.description ?? '',
      /explicit `format` always takes precedence/
    );

    const okResponse = op.responses['200'];
    assert.ok(okResponse, 'OpenAPI 200 response must be defined');
    assert.ok(
      okResponse.content?.['application/json'],
      'OpenAPI 200 response must document application/json'
    );
    assert.ok(
      okResponse.content?.['text/markdown'],
      'OpenAPI 200 response must document text/markdown'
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
      ['format', 'locale', 'slug'],
      'OpenAPI query parameters must match the buy-or-wait contract'
    );
    assert.equal(paramsByName.get('slug')?.required, true);
    assert.equal(paramsByName.get('slug')?.schema?.type, 'string');
    assert.equal(paramsByName.get('slug')?.schema?.maxLength, 120);
    assert.deepEqual(paramsByName.get('locale')?.schema?.enum, ['vi', 'en']);
    assert.deepEqual(paramsByName.get('format')?.schema?.enum, [
      'json',
      'markdown',
    ]);

    const serialized = JSON.stringify(op);
    assert.equal(
      EM_EN_DASH_RE.test(serialized),
      false,
      'OpenAPI buy-or-wait operation must contain zero Unicode em/en-dashes'
    );
    assertZeroRatingOutOf10Leaks(serialized, 'OpenAPI buy-or-wait operation');
  });

  it('references /api/v1/rate/buy-or-wait with valid query parameters and zero em/en-dashes in llms.txt and llms-full.txt', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const op = spec.paths[BUY_OR_WAIT_PATH]?.get;
    assert.ok(op, `OpenAPI must document GET ${BUY_OR_WAIT_PATH}`);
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
      llmsOpenApiLine.includes('`/buy-or-wait`'),
      'llms.txt OpenAPI summary must include /buy-or-wait'
    );

    const llmsBuyOrWaitLine = llmsTxt
      .split('\n')
      .find((line) => line.includes(BUY_OR_WAIT_PATH));
    assert.ok(llmsBuyOrWaitLine, `llms.txt must reference ${BUY_OR_WAIT_PATH}`);
    assertZeroRatingOutOf10Leaks(
      llmsBuyOrWaitLine,
      'llms.txt buy-or-wait line'
    );

    const section6Start = llmsFullTxt.indexOf('## 6.');
    assert.ok(section6Start >= 0, 'llms-full.txt must contain Section 6');
    const section7Start = llmsFullTxt.indexOf('## 7.', section6Start);
    assert.ok(
      section7Start > section6Start,
      'llms-full.txt must contain Section 7'
    );
    const section6 = llmsFullTxt.slice(section6Start, section7Start);
    const fullBuyOrWaitLine = section6
      .split('\n')
      .find((line) => line.includes(BUY_OR_WAIT_PATH));
    assert.ok(
      fullBuyOrWaitLine,
      `llms-full.txt Section 6 must list ${BUY_OR_WAIT_PATH}`
    );
    assertZeroRatingOutOf10Leaks(
      fullBuyOrWaitLine,
      'llms-full.txt buy-or-wait line'
    );

    for (const [label, line] of [
      ['llms.txt', llmsBuyOrWaitLine],
      ['llms-full.txt', fullBuyOrWaitLine],
    ] as const) {
      const querySpec = extractBuyOrWaitQueryFromLine(line);
      assert.ok(
        querySpec,
        `${label} must document query parameters for ${BUY_OR_WAIT_PATH} (line: ${line})`
      );
      const params = parseDocumentedQueryParams(querySpec);
      for (const key of params.keys()) {
        assert.ok(
          openApiParamNames.has(key),
          `${label} advertises unknown buy-or-wait query param "${key}"`
        );
      }
      assert.equal(params.get('slug'), '<slug>', `${label} slug spec`);
      assert.equal(params.get('locale'), 'vi|en', `${label} locale spec`);
      assert.equal(
        params.get('format'),
        'json|markdown',
        `${label} format spec`
      );
      for (const value of (params.get('format') ?? '').split('|')) {
        assert.notEqual(
          parseBuyOrWaitFormatStrict(value),
          null,
          `${label} format value "${value}" must be accepted by parser`
        );
      }
    }
  });

  it('negotiates JSON and Markdown with Vary: Accept, Content-Signal, X-Robots-Tag, clean dashes, zero /10 leaks, and 400 INVALID_FORMAT', async () => {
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

    const baseUrl = `${BUY_OR_WAIT_URL}?slug=${SAMPLE_SLUG}`;
    const cases = [
      {
        label: 'default request (no format, no Accept)',
        url: baseUrl,
        accept: undefined,
        expectedKind: 'json',
        expectedLocale: 'vi',
      },
      {
        label: 'Accept: text/markdown negotiates Markdown',
        url: baseUrl,
        accept: 'text/markdown',
        expectedKind: 'markdown',
        expectedLocale: 'vi',
      },
      {
        label: 'explicit ?format=markdown&locale=en returns English Markdown',
        url: `${baseUrl}&format=markdown&locale=en`,
        accept: undefined,
        expectedKind: 'markdown',
        expectedLocale: 'en',
      },
      {
        label:
          'explicit ?format=markdown&locale=vi returns Vietnamese Markdown',
        url: `${baseUrl}&format=markdown&locale=vi`,
        accept: undefined,
        expectedKind: 'markdown',
        expectedLocale: 'vi',
      },
      {
        label: 'explicit ?format=json overrides Accept: text/markdown',
        url: `${baseUrl}&format=json`,
        accept: 'text/markdown',
        expectedKind: 'json',
        expectedLocale: 'vi',
      },
      {
        label: 'explicit ?format=json overrides higher markdown q-value',
        url: `${baseUrl}&format=json`,
        accept: 'text/markdown;q=1.0, application/json;q=0.1',
        expectedKind: 'json',
        expectedLocale: 'vi',
      },
      {
        label: 'explicit ?format=markdown overrides Accept: application/json',
        url: `${baseUrl}&format=markdown&locale=en`,
        accept: 'application/json',
        expectedKind: 'markdown',
        expectedLocale: 'en',
      },
      {
        label: 'higher markdown q-value negotiates Markdown',
        url: `${baseUrl}&locale=en`,
        accept: 'text/markdown;q=0.9, application/json;q=0.5',
        expectedKind: 'markdown',
        expectedLocale: 'en',
      },
      {
        label: 'equal markdown and json q-value defaults to JSON',
        url: baseUrl,
        accept: 'text/markdown;q=0.5, application/json;q=0.5',
        expectedKind: 'json',
        expectedLocale: 'vi',
      },
      {
        label: 'zero markdown q-value falls back to JSON',
        url: baseUrl,
        accept: 'text/markdown;q=0',
        expectedKind: 'json',
        expectedLocale: 'vi',
      },
    ] as const;

    await withStubbedBuyOrWaitRoute(
      { injectDashesInReason: true },
      async (route, calls) => {
        for (const testCase of cases) {
          const prevCalls = calls.length;
          const res = await route.GET(
            new NextRequest(testCase.url, {
              headers: nextHeaders(testCase.accept),
            })
          );
          assert.equal(res.status, 200, `${testCase.label}: expected 200`);
          assert.equal(calls.length, prevCalls + 1);
          assert.equal(calls[calls.length - 1]?.slug, SAMPLE_SLUG);
          assert.equal(
            calls[calls.length - 1]?.locale,
            testCase.expectedLocale
          );

          assertVaryIncludesAccept(res.headers, testCase.label);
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
          assert.equal(
            res.headers.get('x-rate-data-freshness'),
            REF_OBSERVED_AT,
            `${testCase.label}: X-Rate-Data-Freshness must match observedAt`
          );
          assert.equal(
            res.headers.get('cache-control'),
            'public, s-maxage=120, stale-while-revalidate=300',
            `${testCase.label}: Cache-Control mismatch`
          );

          const bodyText = await res.text();
          assertZeroRatingOutOf10Leaks(bodyText, testCase.label);

          const contentType = res.headers.get('content-type') ?? '';
          if (testCase.expectedKind === 'markdown') {
            assert.match(
              contentType,
              /^text\/markdown\b/i,
              `${testCase.label}: expected text/markdown Content-Type`
            );
            assert.equal(
              EM_EN_DASH_RE.test(bodyText),
              false,
              `${testCase.label}: Markdown body must contain zero em/en-dashes`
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
            if (testCase.expectedLocale === 'en') {
              assert.match(
                bodyText,
                new RegExp(`^# Rate Buy-or-Wait Verdict: ${SAMPLE_SLUG}`)
              );
              assert.match(bodyText, /5-star scale/);
            } else {
              assert.match(
                bodyText,
                new RegExp(
                  `^# Khuy\\u1ebfn ngh\\u1ecb Mua hay Ch\\u1edd Rate: ${SAMPLE_SLUG}`
                )
              );
              assert.match(bodyText, /thang 5 sao/);
            }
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
              data: BuyOrWaitResult;
            };
            assert.equal(parsed.ok, true);
            assert.equal(parsed.data.slug, SAMPLE_SLUG);
            assert.equal(parsed.data.locale, testCase.expectedLocale);
          }
        }

        // Invalid format query parameter must return HTTP 400 INVALID_FORMAT.
        const badFormatRes = await route.GET(
          new NextRequest(`${baseUrl}&format=bad`, {
            headers: nextHeaders('text/markdown'),
          })
        );
        assert.equal(badFormatRes.status, 400);
        const badFormatBody = (await badFormatRes.json()) as {
          ok: boolean;
          code: string;
        };
        assert.equal(badFormatBody.ok, false);
        assert.equal(badFormatBody.code, 'INVALID_FORMAT');
        assert.equal(badFormatRes.headers.get('cache-control'), 'no-store');
        assert.equal(
          badFormatRes.headers.get('x-content-type-options'),
          'nosniff'
        );
        assert.equal(
          badFormatRes.headers.get('x-rate-data-freshness'),
          'unknown'
        );
      }
    );

    await withStubbedBuyOrWaitRoute({ notFound: true }, async (route) => {
      const notFoundRes = await route.GET(
        new NextRequest(`${baseUrl}&format=markdown`, {
          headers: nextHeaders('text/markdown'),
        })
      );
      assert.equal(notFoundRes.status, 404);
      const notFoundText = await notFoundRes.text();
      assert.equal(EM_EN_DASH_RE.test(notFoundText), false);
      const notFoundBody = JSON.parse(notFoundText) as {
        ok: boolean;
        code: string;
      };
      assert.equal(notFoundBody.ok, false);
      assert.equal(notFoundBody.code, 'NOT_FOUND');
      assert.equal(notFoundRes.headers.get('cache-control'), 'no-store');
      assert.equal(
        notFoundRes.headers.get('x-content-type-options'),
        'nosniff'
      );
      assert.equal(notFoundRes.headers.get('x-rate-data-freshness'), 'unknown');
    });

    await withStubbedBuyOrWaitRoute({}, async (route) => {
      const cleanJsonRes = await route.GET(
        new NextRequest(`${baseUrl}&format=json`, {
          headers: nextHeaders('text/markdown'),
        })
      );
      assert.equal(cleanJsonRes.status, 200);
      const cleanJsonText = await cleanJsonRes.text();
      assert.equal(
        EM_EN_DASH_RE.test(cleanJsonText),
        false,
        'Clean JSON response body must contain zero em/en-dashes'
      );
      assertZeroRatingOutOf10Leaks(cleanJsonText, 'Clean JSON response');

      const optionsRes = await route.OPTIONS();
      assert.equal(optionsRes.status, 204);
      assert.equal(
        optionsRes.headers.get('content-signal'),
        EXPECTED_CONTENT_SIGNAL
      );
      assert.equal(
        optionsRes.headers.get('access-control-expose-headers'),
        PUBLIC_API_MARKDOWN_EXPOSE_HEADERS
      );
      assert.equal(optionsRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(optionsRes.headers.get('x-rate-data-freshness'), 'unknown');
    });

    await withStubbedBuyOrWaitRoute({ degraded: true }, async (route) => {
      for (const req of [
        {
          label: 'degraded JSON response',
          url: `${baseUrl}&format=json`,
          accept: 'text/markdown',
          kind: 'json',
          contentTypeRe: /^application\/json\b/i,
        },
        {
          label: 'degraded Markdown response',
          url: baseUrl,
          accept: 'text/markdown',
          kind: 'markdown',
          contentTypeRe: /^text\/markdown\b/i,
        },
      ] as const) {
        const res = await route.GET(
          new NextRequest(req.url, { headers: nextHeaders(req.accept) })
        );
        assert.equal(res.status, 200, `${req.label}: expected 200`);
        assert.match(res.headers.get('content-type') ?? '', req.contentTypeRe);
        assertVaryIncludesAccept(res.headers, req.label);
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
        assert.equal(
          res.headers.get('x-content-type-options'),
          'nosniff',
          `${req.label}: degraded response must set nosniff`
        );
        assert.equal(
          res.headers.get('x-rate-data-freshness'),
          REF_OBSERVED_AT,
          `${req.label}: degraded response freshness mismatch`
        );
        const bodyText = await res.text();
        assert.equal(
          EM_EN_DASH_RE.test(bodyText),
          false,
          `${req.label}: degraded body must contain zero em/en-dashes`
        );
        assertZeroRatingOutOf10Leaks(bodyText, req.label);
        if (req.kind === 'markdown') {
          const tokenHeader = res.headers.get('x-markdown-tokens');
          assert.ok(
            tokenHeader && /^[1-9]\d*$/.test(tokenHeader),
            `${req.label}: expected positive integer X-Markdown-Tokens, got ${String(tokenHeader)}`
          );
          assert.equal(res.headers.get('x-robots-tag'), 'noindex');
        } else {
          assert.equal(res.headers.get('x-markdown-tokens'), null);
        }
      }
    });
  });
});
