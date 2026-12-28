import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CANONICAL_RATE_ORIGIN,
  COMPLETION_BUSINESS_URI_TEMPLATE,
  COMPLETION_DIGEST_URI_TEMPLATE,
  COMPLETION_PRODUCT_URI_TEMPLATE,
  COMPLETION_PROMPT_BUILD_PLAN,
  COMPLETION_PROMPT_COMPARE_PRODUCTS,
  COMPLETION_VERSUS_URI_TEMPLATE,
  DEFAULT_LOCALE,
  DEFAULT_SLUG,
  EXPECTED_AGENT_COMPLETION_METHOD,
  EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
  MAX_MCP_COMPLETION_VALUES,
  WAVE198_MCP_RESOURCE_TEMPLATE_COUNT,
  buildDryRunFixtures,
  evaluateAiDigestJson,
  evaluateAiDigestMarkdown,
  evaluateBuyOrWait,
  evaluateMcpBusinessSlugCompletion,
  evaluateMcpCompletionComplete,
  evaluateMcpCompletionLengthHygiene,
  evaluateMcpContextCompletion,
  evaluateMcpVersusNonRetailFailClosed,
  evaluateMcpViCompletion,
  evaluateWellKnownAgentCard,
  evaluateWellKnownMcpServerCard,
  hasCanonicalRateOriginUrl,
  runAgentContractProbe,
} from './run-agent-contract-probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SOURCE_PATH = path.join(HERE, 'run-agent-contract-probe.mjs');
const TEST_SOURCE_PATH = fileURLToPath(import.meta.url);
const UNICODE_DASH_RE = /[\u2013\u2014]/;

function makeThrowingToString() {
  return {
    toString() {
      throw new Error('malicious toString invoked');
    },
    valueOf() {
      throw new Error('malicious valueOf invoked');
    },
  };
}

function makeThrowingToJsonAndToString() {
  return {
    toJSON() {
      throw new Error('malicious toJSON invoked');
    },
    toString() {
      throw new Error('malicious toString invoked');
    },
  };
}

function makeNullProtoPayload(extra = {}) {
  return Object.assign(Object.create(null), extra);
}

function makeCircularPayload(label = 'circular') {
  const obj = { label };
  obj.self = obj;
  return obj;
}

function makeHostileToStringTag() {
  const obj = {
    toJSON() {
      throw new Error('toJSON boom');
    },
    toString() {
      throw new Error('toString boom');
    },
  };
  Object.defineProperty(obj, Symbol.toStringTag, {
    get() {
      throw new Error('toStringTag getter boom');
    },
  });
  return obj;
}

function hostileValueCases() {
  return [
    ['symbol_named', Symbol('untrusted')],
    ['symbol_anon', Symbol()],
    ['null_proto', makeNullProtoPayload({ note: 'null-proto' })],
    ['throwing_toString', makeThrowingToString()],
    ['throwing_toJSON_and_toString', makeThrowingToJsonAndToString()],
    ['circular', makeCircularPayload()],
    ['hostile_toStringTag', makeHostileToStringTag()],
  ];
}

function assertCleanProbeResult(result) {
  assert.equal(result.pass, false);
  assert.ok(Array.isArray(result.checks) && result.checks.length > 0);
  for (const check of result.checks) {
    assert.equal(typeof check.message, 'string');
    assert.equal(UNICODE_DASH_RE.test(check.message), false);
    if (check.sample !== null) {
      assert.equal(typeof check.sample, 'string');
      assert.equal(UNICODE_DASH_RE.test(check.sample), false);
    }
  }
}

test('evaluateAiDigestJson safely formats hostile untrusted payloads without throwing', () => {
  for (const [label, hostile] of hostileValueCases()) {
    const payload = {
      ok: true,
      data: {
        locale: DEFAULT_LOCALE,
        category: 'smartphones',
        limit: 5,
        canonicalUrl: hostile,
        generatedAt: '2026-12-28T00:00:00.000Z',
        freshness: 'fresh',
        categoryCounts: [{ categorySlug: hostile, count: 1 }],
        genuineDeals: [
          {
            id: hostile,
            productSlug: hostile,
            categorySlug: hostile,
            canonicalUrl: `${CANONICAL_RATE_ORIGIN}/smartphones/test-phone`,
            expertRatingStars5: hostile,
            expertRatingStarsText: hostile,
          },
        ],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      },
    };
    const res = evaluateAiDigestJson(payload, {
      httpStatus: 200,
      latencyMs: 12,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': 'fresh',
      },
      expectedLocale: DEFAULT_LOCALE,
      expectedCategory: 'smartphones',
      expectedLimit: 5,
    });
    assertCleanProbeResult(res);
    const canonicalCheck = res.checks.find((c) => c.id === 'canonical_rate_urls');
    const leakCheck = res.checks.find((c) => c.id === 'no_cross_category_leakage');
    const starCheck = res.checks.find((c) => c.id === 'hygiene_5star_only');
    assert.equal(canonicalCheck?.pass, false, `canonical_rate_urls should fail for ${label}`);
    assert.equal(leakCheck?.pass, false, `no_cross_category_leakage should fail for ${label}`);
    assert.equal(starCheck?.pass, false, `hygiene_5star_only should fail for ${label}`);
  }

  // BigInt and circular top-level bodies must not crash JSON serialization.
  for (const rawBody of [makeCircularPayload('digest'), { ok: true, big: 123n }, makeHostileToStringTag()]) {
    const res = evaluateAiDigestJson(rawBody, {
      httpStatus: 200,
      latencyMs: 5,
      headers: {
        'content-type': 'application/json',
        'x-content-type-options': 'nosniff',
        'x-rate-data-freshness': 'fresh',
      },
      expectedCategory: 'all',
    });
    assertCleanProbeResult(res);
  }
});

test('evaluateAiDigestMarkdown fails closed safely on non-string and mismatched inputs', () => {
  for (const [, hostile] of hostileValueCases()) {
    const res = evaluateAiDigestMarkdown(hostile, {
      httpStatus: 200,
      latencyMs: 10,
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
      expectedCategory: 'smartphones',
    });
    assertCleanProbeResult(res);
    assert.equal(res.checks.find((c) => c.id === 'canonical_rate_urls')?.pass, false);
  }

  const mismatchMd = [
    '# Rate AI Deal Digest',
    '',
    '- Canonical URL: https://rate.vn/deals',
    '- Category: laptops',
    '- Freshness: fresh',
  ].join('\n');
  const mismatchRes = evaluateAiDigestMarkdown(mismatchMd, {
    httpStatus: 200,
    latencyMs: 10,
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'x-content-type-options': 'nosniff',
    },
    expectedCategory: 'smartphones',
  });
  assertCleanProbeResult(mismatchRes);
  assert.match(
    mismatchRes.checks.find((c) => c.id === 'canonical_rate_urls')?.message ?? '',
    /https:\/\/rate\.vn\/deals/
  );

  for (const [label, hostile] of hostileValueCases()) {
    const parityRes = evaluateAiDigestMarkdown(mismatchMd, {
      httpStatus: 200,
      latencyMs: 10,
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
      expectedCategory: 'laptops',
      jsonProbeDetails: {
        canonicalUrl: hostile,
        counts: {
          genuineDeals: 0,
          fakeSaleTraps: 0,
          priceSpreadLeaders: 0,
          categoryCounts: 0,
        },
        freshness: 'fresh',
      },
    });
    assertCleanProbeResult(parityRes);
    const parityCheck = parityRes.checks.find((c) => c.id === 'json_markdown_parity');
    assert.equal(parityCheck?.pass, false, `json_markdown_parity should fail for ${label}`);
    assert.ok(parityCheck.message.includes('canonicalUrl'), `missing canonicalUrl mismatch for ${label}`);
  }
});

test('evaluateBuyOrWait safely formats hostile untrusted schema fields without throwing', () => {
  for (const [label, hostile] of hostileValueCases()) {
    const payload = {
      ok: true,
      data: {
        slug: hostile,
        locale: hostile,
        currency: hostile,
        verdict: hostile,
        dataStatus: hostile,
        insufficientData: false,
        confidence: hostile,
        confidenceBand: hostile,
        suggestedTargetPriceVnd: hostile,
        reasons: ['Price near 90-day low.'],
        observedAt: hostile,
        signals: {
          isOmnibusCertified: true,
          observedSpanDays: 30,
          validObservationCount: 10,
          reviewTrustStatus: hostile,
          windowTruncated: false,
          trustedOfferCount: 2,
          inStockOfferCount: 2,
          outOfStockOfferCount: 0,
          stockCount: 2,
        },
      },
    };
    const res = evaluateBuyOrWait(payload, {
      httpStatus: 200,
      latencyMs: 9,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
      expectedSlug: DEFAULT_SLUG,
      expectedLocale: DEFAULT_LOCALE,
    });
    assertCleanProbeResult(res);
    const schemaCheck = res.checks.find((c) => c.id === 'verdict_confidence_schema');
    assert.equal(schemaCheck?.pass, false, `verdict_confidence_schema should fail for ${label}`);
    for (const field of [
      'slug=',
      'locale=',
      'currency=',
      'verdict=',
      'dataStatus=',
      'confidence=',
      'confidenceBand=',
      'suggestedTargetPriceVnd=',
      'observedAt=',
      'signals.reviewTrustStatus=',
    ]) {
      assert.ok(schemaCheck.message.includes(field), `missing ${field} in ${schemaCheck.message}`);
    }
  }

  for (const rawBody of [makeCircularPayload('buy'), { ok: true, big: 9n }, makeHostileToStringTag()]) {
    const res = evaluateBuyOrWait(rawBody, {
      httpStatus: 200,
      latencyMs: 4,
      headers: {
        'content-type': 'application/json',
        'x-content-type-options': 'nosniff',
      },
    });
    assertCleanProbeResult(res);
  }
});

test('completion evaluators handle hostile arguments, totals, hasMore, and raw bodies safely', () => {
  for (const [label, hostile] of hostileValueCases()) {
    const envelope = {
      jsonrpc: '2.0',
      id: 'cmp-1',
      result: {
        completion: {
          values: ['smartphones'],
          total: hostile,
          hasMore: hostile,
        },
      },
    };
    const digestRes = evaluateMcpCompletionComplete(envelope, {
      httpStatus: 200,
      latencyMs: 8,
      expectedId: 'cmp-1',
      uriTemplate: COMPLETION_DIGEST_URI_TEMPLATE,
      argumentValue: hostile,
    });
    assertCleanProbeResult(digestRes);

    const ctxRes = evaluateMcpContextCompletion(
      {
        jsonrpc: '2.0',
        id: 'cmp-2',
        result: { completion: { values: [hostile], total: 1, hasMore: false } },
      },
      {
        httpStatus: 200,
        latencyMs: 8,
        expectedId: 'cmp-2',
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_BUILD_PLAN,
        argumentName: 'goal',
        argumentValue: '',
        contextArguments: { locale: 'en' },
        valueKind: 'text',
        expectedLocale: 'en',
      }
    );
    assertCleanProbeResult(ctxRes);

    const viRes = evaluateMcpViCompletion(
      {
        jsonrpc: '2.0',
        id: 'cmp-3',
        result: { completion: { values: [hostile], total: 1, hasMore: false } },
      },
      {
        httpStatus: 200,
        latencyMs: 8,
        expectedId: 'cmp-3',
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_BUILD_PLAN,
        argumentName: 'goal',
        argumentValue: 'dien thoai',
        contextArguments: { locale: 'vi' },
        expectedLocale: 'vi',
      }
    );
    assertCleanProbeResult(viRes);

    const bizRes = evaluateMcpBusinessSlugCompletion(
      {
        jsonrpc: '2.0',
        id: 'cmp-4',
        result: { completion: { values: [hostile], total: 1, hasMore: false } },
      },
      {
        httpStatus: 200,
        latencyMs: 8,
        expectedId: 'cmp-4',
        argumentValue: 'fpt',
      }
    );
    assertCleanProbeResult(bizRes);

    const nonRetailRes = evaluateMcpVersusNonRetailFailClosed(
      {
        jsonrpc: '2.0',
        id: 'cmp-5',
        result: { completion: { values: [hostile], total: hostile, hasMore: hostile } },
      },
      {
        httpStatus: 200,
        latencyMs: 8,
        expectedId: 'cmp-5',
        category: 'restaurants',
      }
    );
    assertCleanProbeResult(nonRetailRes);

    const lenRes = evaluateMcpCompletionLengthHygiene(
      {
        jsonrpc: '2.0',
        id: 'cmp-6',
        result: { completion: { values: [hostile], total: 1, hasMore: false } },
      },
      {
        httpStatus: 200,
        latencyMs: 8,
        expectedId: 'cmp-6',
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_COMPARE_PRODUCTS,
        argumentName: 'query_or_slugs',
        argumentValue: 'iphone, ',
      }
    );
    assertCleanProbeResult(lenRes);

    // Explicitly check malformed total/hasMore path inside evaluateMcpCompletionComplete
    const badCountsRes = evaluateMcpCompletionComplete(
      {
        jsonrpc: '2.0',
        id: 'cmp-7',
        result: {
          completion: {
            values: ['smartphones'],
            total: 99,
            hasMore: false,
          },
        },
      },
      {
        httpStatus: 200,
        latencyMs: 8,
        expectedId: 'cmp-7',
        uriTemplate: COMPLETION_DIGEST_URI_TEMPLATE,
        argumentValue: hostile,
      }
    );
    assertCleanProbeResult(badCountsRes);
    assert.equal(
      badCountsRes.checks.find((c) => c.id === 'completion_values_valid')?.pass,
      false,
      `completion_values_valid should fail for ${label}`
    );
  }

  for (const circular of [makeCircularPayload('completion'), { jsonrpc: '2.0', big: 1n }]) {
    assertCleanProbeResult(evaluateMcpCompletionComplete(circular, { expectedId: 'x' }));
    assertCleanProbeResult(
      evaluateMcpContextCompletion(circular, {
        expectedId: 'x',
        refType: 'ref/resource',
        refLabel: COMPLETION_PRODUCT_URI_TEMPLATE,
        argumentName: 'slug',
      })
    );
    assertCleanProbeResult(
      evaluateMcpViCompletion(circular, {
        expectedId: 'x',
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_BUILD_PLAN,
        argumentName: 'goal',
      })
    );
    assertCleanProbeResult(evaluateMcpBusinessSlugCompletion(circular, { expectedId: 'x' }));
    assertCleanProbeResult(evaluateMcpVersusNonRetailFailClosed(circular, { expectedId: 'x' }));
    assertCleanProbeResult(
      evaluateMcpCompletionLengthHygiene(circular, {
        expectedId: 'x',
        refType: 'ref/prompt',
        refLabel: COMPLETION_PROMPT_COMPARE_PRODUCTS,
        argumentName: 'query_or_slugs',
      })
    );
  }
});

test('discovery evaluators safely format hostile MCP completion metadata without throwing', () => {
  const fixtures = buildDryRunFixtures();
  const baseAgentCard = JSON.parse(fixtures.wellKnownAgentCard.body);
  const baseServerCard = JSON.parse(fixtures.wellKnownMcpServerCard.body);

  for (const [label, hostile] of hostileValueCases()) {
    const agentCard = structuredClone(baseAgentCard);
    const mcpExt = agentCard.capabilities.extensions.find(
      (ext) => ext.uri === `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`
    );
    mcpExt.params.completions = hostile;
    mcpExt.params.completionMethod = hostile;
    mcpExt.params.resourceTemplateCount = hostile;
    mcpExt.params.digestDealCategories = hostile;

    const agentRes = evaluateWellKnownAgentCard(agentCard, {
      httpStatus: 200,
      latencyMs: 7,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
      expectedCompletionMethod: EXPECTED_AGENT_COMPLETION_METHOD,
      minResourceTemplateCount: WAVE198_MCP_RESOURCE_TEMPLATE_COUNT,
      expectedDigestDealCategories: EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
    });
    assertCleanProbeResult(agentRes);
    const agentCheck = agentRes.checks.find((c) => c.id === 'mcp_completions_discovery');
    assert.equal(agentCheck?.pass, false, `mcp_completions_discovery should fail for ${label}`);
    assert.ok(agentCheck.message.includes('completions=true'));
    assert.ok(agentCheck.message.includes('completionMethod='));
    assert.ok(agentCheck.message.includes('resourceTemplateCount>='));
    assert.ok(agentCheck.message.includes('digestDealCategories='));

    const serverCard = structuredClone(baseServerCard);
    serverCard.completions.method = hostile;
    serverCard.completions.maxValues = hostile;
    serverCard.completions.digestDealCategories = hostile;

    const serverRes = evaluateWellKnownMcpServerCard(serverCard, {
      httpStatus: 200,
      latencyMs: 7,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
      expectedCompletionMethod: EXPECTED_AGENT_COMPLETION_METHOD,
      expectedMaxCompletionValues: MAX_MCP_COMPLETION_VALUES,
      expectedDigestDealCategories: EXPECTED_DIGEST_COMPLETION_CATEGORY_COUNT,
    });
    assertCleanProbeResult(serverRes);
    const serverCheck = serverRes.checks.find((c) => c.id === 'completions_capability_valid');
    assert.equal(serverCheck?.pass, false, `completions_capability_valid should fail for ${label}`);
    assert.ok(serverCheck.message.includes('completions.method='));
    assert.ok(serverCheck.message.includes('completions.maxValues='));
    assert.ok(serverCheck.message.includes('completions.digestDealCategories='));
  }

  for (const rawBody of [makeCircularPayload('card'), { big: 7n }, makeHostileToStringTag()]) {
    assertCleanProbeResult(evaluateWellKnownAgentCard(rawBody, { httpStatus: 200 }));
    assertCleanProbeResult(evaluateWellKnownMcpServerCard(rawBody, { httpStatus: 200 }));
  }
});

test('runAgentContractProbe records finite non-negative latencyMs on every error catch path', async () => {
  const report = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'http://127.0.0.1:9',
    allowLocalhost: true,
    delayMs: 0,
    maxRetries: 0,
    includeWave200ViProbes: true,
    fetchImpl: async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      throw new Error('simulated transport failure');
    },
  });

  assert.ok(report.probes.length >= 22);
  assert.deepEqual(report.summary.latencyMs, {
    min: null,
    avg: null,
    p50: null,
    p95: null,
    max: null,
  });
  for (const probe of report.probes) {
    assert.equal(probe.pass, false, `${probe.id} should fail`);
    assert.equal(probe.httpStatus, null, `${probe.id} should have null httpStatus`);
    assert.equal(
      typeof probe.latencyMs,
      'number',
      `${probe.id} must record numeric latencyMs on catch`
    );
    assert.equal(
      Number.isFinite(probe.latencyMs),
      true,
      `${probe.id} must record finite latencyMs on catch`
    );
    assert.ok(probe.latencyMs >= 0, `${probe.id} must record non-negative latencyMs`);
    assert.equal(typeof probe.error, 'string');
    assert.equal(UNICODE_DASH_RE.test(probe.error), false);
  }

  const productProbe = report.probes.find((p) => p.id === 'mcp_completion_resource_product_slug');
  assert.ok(productProbe);
  assert.ok(productProbe.latencyMs >= 0);

  // Also trigger the deferred 8d evaluation catch block directly.
  let callIndex = 0;
  const throwingMap = {};
  Object.defineProperty(throwingMap, 'bad-slug', {
    enumerable: true,
    get() {
      throw new Error('deferred category map boom');
    },
  });
  const deferredReport = await runAgentContractProbe({
    dryRun: false,
    baseUrl: 'http://127.0.0.1:9',
    allowLocalhost: true,
    delayMs: 0,
    maxRetries: 0,
    knownProductCategories: throwingMap,
    fetchImpl: async () => {
      callIndex += 1;
      if (callIndex === 11) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 'probe-completion-resource-product-slug-1',
            result: { completion: { values: ['iphone-16'], total: 1, hasMore: false } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error('other probe failed');
    },
  });
  const deferredProbe = deferredReport.probes.find(
    (p) => p.id === 'mcp_completion_resource_product_slug'
  );
  assert.ok(deferredProbe);
  assert.equal(deferredProbe.pass, false);
  assert.equal(typeof deferredProbe.latencyMs, 'number');
  assert.equal(Number.isFinite(deferredProbe.latencyMs), true);
  assert.ok(deferredProbe.latencyMs >= 0);
});

test('static Wave 201 safety guards hold on run-agent-contract-probe.mjs', () => {
  const probeSrc = fs.readFileSync(PROBE_SOURCE_PATH, 'utf8');
  const testSrc = fs.readFileSync(TEST_SOURCE_PATH, 'utf8');

  assert.equal(UNICODE_DASH_RE.test(probeSrc), false, 'probe source must have zero em/en-dashes');
  assert.equal(UNICODE_DASH_RE.test(testSrc), false, 'test source must have zero em/en-dashes');

  // Verify CodeQL URL substring safety stays intact.
  assert.equal(hasCanonicalRateOriginUrl(`${CANONICAL_RATE_ORIGIN}/smartphones/a`), true);
  assert.equal(hasCanonicalRateOriginUrl('https://evil.example/?next=https://rate.vn/a'), false);
  assert.equal(hasCanonicalRateOriginUrl('https://rate.vn.evil.example/a'), false);

  // Every buildErrorProbeRecord call inside runAgentContractProbe passes latencyMs.
  const runStart = probeSrc.indexOf('export async function runAgentContractProbe(');
  assert.ok(runStart > 0);
  const runBody = probeSrc.slice(runStart);
  const callBlocks = runBody.match(/buildErrorProbeRecord\(\{[\s\S]*?\n\s*\}\)/g) || [];
  assert.equal(callBlocks.length, 25, `expected 25 buildErrorProbeRecord calls, got ${callBlocks.length}`);
  for (const block of callBlocks) {
    assert.ok(
      block.includes('latencyMs: performance.now() - attemptStartMs'),
      `missing elapsed latencyMs in:\n${block}`
    );
  }

  // Verify targeted evaluators no longer use raw String(...) on untrusted payload fields.
  const forbiddenPatterns = [
    'String(data.canonicalUrl)',
    'String(item.productSlug',
    'String(item.categorySlug)',
    'String(entry.categorySlug)',
    'String(item.expertRatingStars5)',
    'String(item.expertRatingStarsText)',
    'String(parsed.canonicalUrl)',
    'String(data.slug)',
    'String(data.locale)',
    'String(data.currency)',
    'String(data.verdict)',
    'String(data.dataStatus)',
    'String(data.confidence)',
    'String(data.confidenceBand)',
    'String(targetPrice)',
    'String(data.observedAt)',
    'String(signals.reviewTrustStatus)',
    'String(argumentValue ??',
    'String(completion.total)',
    'String(completion.hasMore)',
    'String(mcpParams.completions)',
    'String(mcpParams.resourceTemplateCount)',
    'String(mcpParams.digestDealCategories)',
    'String(parsed.completions.maxValues)',
    'String(parsed.completions.digestDealCategories)',
  ];
  for (const pat of forbiddenPatterns) {
    assert.equal(probeSrc.includes(pat), false, `unexpected raw coercion remains: ${pat}`);
  }
});
