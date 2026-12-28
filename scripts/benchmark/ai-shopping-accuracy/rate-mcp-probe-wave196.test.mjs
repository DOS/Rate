import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildOfflineAiToolsDryRunFixtures,
  runAiToolsProbe,
  runRateMcpBenchmark,
} from './run-rate-mcp-probe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SCRIPT = path.join(__dirname, 'run-rate-mcp-probe.mjs');
const SCORER_SCRIPT = path.join(__dirname, 'ai-feature-scorer.mjs');
const README_PATH = path.join(__dirname, 'README.md');

function jsonRpcOk(id, result) {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id, result }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }
  );
}

function createMinimalDataset() {
  return {
    schemaVersion: '1.0.0',
    benchmarkName: 'Wave 196 Mock Benchmark',
    capturedDate: '2026-12-28',
    cases: [
      {
        id: 'sp-iphone-16-pro-max-256gb',
        category: 'smartphones',
        brand: 'Apple',
        query: 'iPhone 16 Pro Max 256GB',
        requiredModelTokens: ['iphone', '16', 'pro', 'max'],
        requiredVariantTokens: ['256gb'],
        forbiddenTokens: ['512gb', '1tb'],
        groundTruth: {
          capturedAt: '2026-12-28T06:00:00.000Z',
          currency: 'VND',
          referencePriceVnd: 29_990_000,
          minInStockPriceVnd: 28_990_000,
          maxInStockPriceVnd: 30_990_000,
          primaryRetailer: 'cellphones',
          primaryListingUrl: 'https://cellphones.com.vn/iphone-16-pro-max',
          promoTruth: {
            status: 'genuine_discount_or_normal',
            strikethroughPriceVnd: 34_290_000,
            strikethroughMarkupPct: 14.34,
          },
        },
      },
    ],
  };
}

function createMockFetch(fixtureOverrides = {}, rpcCalls = []) {
  const nowIso = '2026-12-28T06:00:00.000Z';
  const fixtures = {
    ...buildOfflineAiToolsDryRunFixtures({
      category: 'smartphones',
      observedAt: nowIso,
    }),
    ...fixtureOverrides,
  };

  return async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.startsWith('https://rate.vn/api/mcp') && init.method === 'POST') {
      const body = JSON.parse(String(init.body || '{}'));
      rpcCalls.push({ method: body.method, params: body.params });

      if (body.method === 'initialize') {
        return jsonRpcOk(body.id, {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
          capabilities: { tools: {}, resources: {} },
        });
      }

      if (body.method === 'resources/read') {
        const uri = body.params?.uri;
        return jsonRpcOk(body.id, {
          contents:
            uri === 'rate://digest/deals/smartphones'
              ? [fixtures.digest_deals_category]
              : [],
        });
      }

      if (body.method === 'tools/call') {
        const toolName = body.params?.name;
        if (toolName === 'search_verified_catalog') {
          return jsonRpcOk(body.id, {
            structuredContent: {
              ok: true,
              items: [
                {
                  slug: 'iphone-16-pro-max-256gb',
                  name: 'iPhone 16 Pro Max 256GB',
                  display_name: 'iPhone 16 Pro Max 256GB',
                  category: 'smartphones',
                  verified_min_price_vnd: 29_990_000,
                  verified_median_price_vnd: 31_990_000,
                  canonical_citation_url:
                    'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
                  observed_at: nowIso,
                  price_observed_at: nowIso,
                },
              ],
            },
          });
        }
        if (toolName === 'get_22_store_offers_and_price_truth') {
          return jsonRpcOk(body.id, {
            structuredContent: {
              ok: true,
              product: {
                slug: 'iphone-16-pro-max-256gb',
                name: 'iPhone 16 Pro Max 256GB',
                display_name: 'iPhone 16 Pro Max 256GB',
                category: 'smartphones',
              },
              price_truth: {
                currency: 'VND',
                verified_min_price_vnd: 29_990_000,
                verified_median_price_vnd: 31_990_000,
                total_plausible_in_stock_offers: 3,
                fake_discount_offer_count: 0,
              },
              offers: [
                {
                  platform: 'cellphones',
                  title: 'iPhone 16 Pro Max 256GB VN/A',
                  price_current_vnd: 29_990_000,
                  offer_url: 'https://cellphones.com.vn/iphone-16-pro-max',
                  price_observed_at: nowIso,
                },
              ],
              canonical_citation_url:
                'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
              observed_at: nowIso,
              price_observed_at: nowIso,
            },
          });
        }
        if (Object.prototype.hasOwnProperty.call(fixtures, toolName)) {
          return jsonRpcOk(body.id, {
            structuredContent: fixtures[toolName],
          });
        }
      }

      return jsonRpcOk(body.id, { isError: true, content: [] });
    }

    // Citation check and retailer offer check return clean synthetic responses.
    if (urlStr.startsWith('https://rate.vn/')) {
      return new Response('<html></html>', { status: 200 });
    }
    if (urlStr.startsWith('https://cellphones.com.vn/')) {
      return new Response('<html></html>', { status: 200 });
    }

    throw new Error(`Unexpected live fetch in hermetic test: ${urlStr}`);
  };
}

test('runAiToolsProbe dry-run executes offline with zero fetch calls and scores all 5 AI tools + digest resource', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('Network calls are forbidden in dry-run mode');
  };

  try {
    const result = await runAiToolsProbe({
      dryRun: true,
      category: 'smartphones',
      evaluatedAt: '2026-12-28T06:00:00.000Z',
    });

    assert.equal(result.mode, 'dry_run');
    assert.equal(result.scoresPopulated, false);
    assert.equal(result.digestUri, 'rate://digest/deals/smartphones');
    assert.equal(result.summary.totalChecks, 6);
    assert.equal(result.summary.passedChecks, 6);
    assert.equal(result.summary.allPassed, true);

    for (const toolName of [
      'match_shopping_intent',
      'advise_buy_or_wait',
      'get_genuine_deals',
      'optimize_combo_cart',
      'verify_product_origin',
    ]) {
      assert.equal(result.tools[toolName].scored.pass, true, `${toolName} should pass`);
    }
    assert.equal(result.resources.digest_deals_category.scored.pass, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('run-rate-mcp-probe CLI --dry-run --include-ai-tools exits 0 offline and omits aiToolsProbe when flag is unset', () => {
  const withAi = JSON.parse(
    execFileSync(
      process.execPath,
      [PROBE_SCRIPT, '--dry-run', '--include-ai-tools'],
      { encoding: 'utf8' }
    )
  );
  assert.equal(withAi.mode, 'dry_run');
  assert.equal(withAi.scoresPopulated, false);
  assert.equal(withAi.aiToolsProbe.summary.totalChecks, 6);
  assert.equal(withAi.aiToolsProbe.summary.allPassed, true);
  assert.equal(withAi.aiToolsProbe.digestUri, 'rate://digest/deals/smartphones');

  const withoutAi = JSON.parse(
    execFileSync(process.execPath, [PROBE_SCRIPT, '--dry-run'], {
      encoding: 'utf8',
    })
  );
  assert.equal(withoutAi.mode, 'dry_run');
  assert.equal(withoutAi.scoresPopulated, false);
  assert.equal('aiToolsProbe' in withoutAi, false);
});

test('runRateMcpBenchmark keeps default 3-tool schema backwards compatible and attaches aiToolsProbe only when includeAiTools is true', async () => {
  const dataset = createMinimalDataset();

  const defaultCalls = [];
  const defaultReport = await runRateMcpBenchmark({
    dataset,
    delayMs: 0,
    auditStrikethroughUrls: false,
    fetchImpl: createMockFetch({}, defaultCalls),
  });
  assert.equal('aiToolsProbe' in defaultReport, false);
  assert.ok(defaultReport.summary);
  assert.ok(defaultReport.priceDiagnostics);
  assert.equal(defaultReport.cases.length, 1);
  assert.equal(
    defaultCalls.some((c) => c.method === 'resources/read'),
    false
  );

  const expandedCalls = [];
  const expandedReport = await runRateMcpBenchmark({
    dataset,
    delayMs: 0,
    auditStrikethroughUrls: false,
    includeAiTools: true,
    aiToolsCategory: 'smartphones',
    evaluatedAt: '2026-12-28T06:00:00.000Z',
    fetchImpl: createMockFetch({}, expandedCalls),
  });
  assert.ok(expandedReport.summary);
  assert.ok(expandedReport.priceDiagnostics);
  assert.equal(expandedReport.cases.length, 1);
  assert.ok(expandedReport.aiToolsProbe);
  assert.equal(expandedReport.aiToolsProbe.mode, 'live');
  assert.equal(expandedReport.aiToolsProbe.scoresPopulated, true);
  assert.equal(expandedReport.aiToolsProbe.summary.allPassed, true);
  assert.equal(expandedReport.aiToolsProbe.summary.noDataChecks, 0);

  const toolCallsByName = new Map(
    expandedCalls
      .filter((c) => c.method === 'tools/call')
      .map((c) => [c.params?.name, c.params?.arguments])
  );
  for (const expectedTool of [
    'search_verified_catalog',
    'get_22_store_offers_and_price_truth',
    'match_shopping_intent',
    'advise_buy_or_wait',
    'get_genuine_deals',
    'optimize_combo_cart',
    'verify_product_origin',
  ]) {
    assert.ok(toolCallsByName.has(expectedTool), `Expected tool call ${expectedTool}`);
  }

  // Assert exact strict schema argument keys & canonical catalog slugs for all 5 AI tools.
  assert.deepEqual(Object.keys(toolCallsByName.get('match_shopping_intent')).sort(), [
    'limit',
    'locale',
    'query',
  ]);
  assert.deepEqual(Object.keys(toolCallsByName.get('advise_buy_or_wait')).sort(), [
    'locale',
    'slug',
  ]);
  assert.equal(
    toolCallsByName.get('advise_buy_or_wait').slug,
    'apple-iphone-16-pro-max-256gb'
  );
  assert.deepEqual(Object.keys(toolCallsByName.get('get_genuine_deals')).sort(), [
    'category',
    'limit',
    'locale',
  ]);
  assert.deepEqual(Object.keys(toolCallsByName.get('optimize_combo_cart')).sort(), [
    'items',
    'locale',
    'maxStores',
  ]);
  assert.deepEqual(toolCallsByName.get('optimize_combo_cart').items, [
    'apple-iphone-16-pro-max-256gb',
    'apple-airpods-pro-2-usb-c',
  ]);
  assert.equal(toolCallsByName.get('optimize_combo_cart').maxStores, 2);
  assert.deepEqual(Object.keys(toolCallsByName.get('verify_product_origin')).sort(), [
    'code',
    'locale',
  ]);
  assert.equal(
    toolCallsByName.get('verify_product_origin').code,
    'apple-iphone-16-pro-max-256gb'
  );

  const readUris = expandedCalls
    .filter((c) => c.method === 'resources/read')
    .map((c) => c.params?.uri);
  assert.deepEqual(readUris, ['rate://digest/deals/smartphones']);
});

test('runAiToolsProbe catches /10 leakage, foreign citations, and cross-category digest leakage in mocked responses', async () => {
  const baseFixtures = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: '2026-12-28T06:00:00.000Z',
  });
  const dirtyFetch = createMockFetch({
    match_shopping_intent: {
      ...baseFixtures.match_shopping_intent,
      summary_markdown: 'Phone score 8.5/10',
    },
    advise_buy_or_wait: {
      ...baseFixtures.advise_buy_or_wait,
      canonical_citation_url: 'https://foreign.example/iphone',
    },
    digest_deals_category: {
      ...baseFixtures.digest_deals_category,
      text: baseFixtures.digest_deals_category.text.replace(
        'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb',
        'https://rate.vn/laptops/macbook-air-m4'
      ),
    },
  });

  const result = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: dirtyFetch,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });

  assert.equal(result.summary.allPassed, false);
  assert.equal(result.tools.match_shopping_intent.scored.hygiene.hasTenPointViolation, true);
  assert.equal(result.tools.advise_buy_or_wait.scored.citationsValid, false);
  assert.equal(result.resources.digest_deals_category.scored.categoryConsistent, false);
});

test('runAiToolsProbe isolates per-check RPC errors and marks empty live results as no_data without discarding report', async () => {
  const baseFixtures = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: '2026-12-28T06:00:00.000Z',
  });
  const mixedFetch = async (url, init = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    if (body.method === 'initialize') {
      return jsonRpcOk(body.id, {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'rate-mcp-mock', version: '1.0.0' },
      });
    }
    if (body.method === 'tools/call' && body.params?.name === 'optimize_combo_cart') {
      return jsonRpcOk(body.id, { isError: true, content: [] });
    }
    if (body.method === 'tools/call' && body.params?.name === 'get_genuine_deals') {
      return jsonRpcOk(body.id, {
        structuredContent: {
          ...baseFixtures.get_genuine_deals,
          returned_count: 0,
          deals: [],
        },
      });
    }
    if (body.method === 'resources/read') {
      return jsonRpcOk(body.id, { contents: [baseFixtures.digest_deals_category] });
    }
    return jsonRpcOk(body.id, {
      structuredContent: baseFixtures[body.params?.name],
    });
  };

  const result = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: mixedFetch,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });

  assert.equal(result.tools.optimize_combo_cart.status, 'fail');
  assert.equal(result.tools.get_genuine_deals.status, 'no_data');
  assert.equal(result.summary.failedChecks, 1);
  assert.equal(result.summary.noDataChecks, 1);
  assert.equal(result.summary.passedChecks, 4);
  assert.equal(result.summary.allPassed, false);
});

test('runAiToolsProbe enforces freshness SLA on match_shopping_intent and advise_buy_or_wait, marks insufficientData as no_data, and supports category=all', async () => {
  const baseFixtures = buildOfflineAiToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: '2026-12-28T06:00:00.000Z',
  });
  const staleAndUnknownFetch = createMockFetch({
    match_shopping_intent: {
      ...baseFixtures.match_shopping_intent,
      freshness: 'unknown',
      observed_at: '2026-12-28T06:00:00.000Z',
    },
    advise_buy_or_wait: {
      ...baseFixtures.advise_buy_or_wait,
      observed_at: '2026-12-20T06:00:00.000Z',
    },
  });

  const staleRes = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: staleAndUnknownFetch,
    dryRun: false,
    category: 'smartphones',
    maxFreshnessHours: 24,
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });
  assert.equal(staleRes.tools.match_shopping_intent.scored.freshnessValid, false);
  assert.equal(staleRes.tools.match_shopping_intent.status, 'fail');
  assert.equal(staleRes.tools.advise_buy_or_wait.scored.freshnessValid, false);
  assert.equal(staleRes.tools.advise_buy_or_wait.status, 'fail');

  const insuffFetch = createMockFetch({
    advise_buy_or_wait: {
      ...baseFixtures.advise_buy_or_wait,
      verdict: 'wait_for_drop',
      insufficientData: true,
    },
  });
  const insuffRes = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: insuffFetch,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });
  assert.equal(insuffRes.tools.advise_buy_or_wait.status, 'no_data');
  assert.equal(insuffRes.summary.noDataChecks, 1);
  assert.equal(insuffRes.summary.allPassed, false);

  // found: true with origin_status: 'unknown' MUST be marked no_data (not pass).
  const unknownOriginFetch = createMockFetch({
    verify_product_origin: {
      ...baseFixtures.verify_product_origin,
      found: true,
      origin_status: 'unknown',
      origin_country: null,
    },
  });
  const unknownOriginRes = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: unknownOriginFetch,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });
  assert.equal(unknownOriginRes.tools.verify_product_origin.status, 'no_data');
  assert.equal(unknownOriginRes.summary.noDataChecks, 1);
  assert.equal(unknownOriginRes.summary.allPassed, false);

  // Match with null observed_at MUST fail freshness even when top-level freshness is valid.
  const nullMatchObsFetch = createMockFetch({
    match_shopping_intent: {
      ...baseFixtures.match_shopping_intent,
      matches: [
        {
          ...baseFixtures.match_shopping_intent.matches[0],
          observed_at: null,
        },
      ],
    },
  });
  const nullMatchObsRes = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: nullMatchObsFetch,
    dryRun: false,
    category: 'smartphones',
    maxFreshnessHours: 24,
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });
  assert.equal(nullMatchObsRes.tools.match_shopping_intent.scored.freshnessValid, false);
  assert.equal(nullMatchObsRes.tools.match_shopping_intent.status, 'fail');

  // Off-target 40M VND Apple match for Samsung/<=25M/>=8GB query MUST fail accuracy check.
  const wrongMatchFetch = createMockFetch({
    match_shopping_intent: {
      ...baseFixtures.match_shopping_intent,
      matches: [
        {
          ...baseFixtures.match_shopping_intent.matches[0],
          brand: 'Apple',
          name: 'Apple iPhone 16 Pro Max 256GB',
          display_name: 'Apple iPhone 16 Pro Max 256GB',
          lowest_verified_price_vnd: 40_000_000,
          ram_gb: 6,
        },
      ],
    },
  });
  const wrongMatchRes = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: wrongMatchFetch,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });
  assert.equal(wrongMatchRes.tools.match_shopping_intent.status, 'fail');
  assert.ok(
    wrongMatchRes.tools.match_shopping_intent.scored.errors.includes('match_0_brand_mismatch')
  );
  assert.ok(
    wrongMatchRes.tools.match_shopping_intent.scored.errors.includes('match_0_price_exceeds_budget')
  );
  assert.ok(
    wrongMatchRes.tools.match_shopping_intent.scored.errors.includes('match_0_ram_below_minimum')
  );

  // Missing price/RAM on match MUST fail constrained intent query; brand in name passes.
  const missingSpecsFetch = createMockFetch({
    match_shopping_intent: {
      ...baseFixtures.match_shopping_intent,
      matches: [
        {
          ...baseFixtures.match_shopping_intent.matches[0],
          brand: 'Rate',
          name: 'Samsung Galaxy S25 256GB',
          lowest_verified_price_vnd: null,
          ram_gb: null,
        },
      ],
    },
  });
  const missingSpecsRes = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: missingSpecsFetch,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });
  assert.equal(missingSpecsRes.tools.match_shopping_intent.status, 'fail');
  assert.equal(
    missingSpecsRes.tools.match_shopping_intent.scored.errors.includes('match_0_brand_mismatch'),
    false
  );
  assert.ok(
    missingSpecsRes.tools.match_shopping_intent.scored.errors.includes('match_0_missing_price')
  );
  assert.ok(
    missingSpecsRes.tools.match_shopping_intent.scored.errors.includes('match_0_missing_ram')
  );

  // Valid combo no-plan response (one found: false item, offer_count: 0, price_observed_at: null) -> no_data (not fail).
  const missingComboFetch = createMockFetch({
    optimize_combo_cart: {
      ...baseFixtures.optimize_combo_cart,
      items: [
        baseFixtures.optimize_combo_cart.items[0],
        {
          requested_slug: 'missing-item-slug',
          resolved_slug: null,
          item_slug: null,
          name: 'missing-item-slug',
          display_name: 'missing-item-slug',
          found: false,
          offer_count: 0,
          canonical_citation_url: 'https://rate.vn/compare',
          observed_at: '2026-12-28T06:00:00.000Z',
          price_observed_at: null,
          freshness_source: 'cache_snapshot',
        },
      ],
      missing_slugs: ['missing-item-slug'],
      single_store_best: null,
      multi_store_optimal: null,
    },
  });
  const missingComboRes = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: missingComboFetch,
    dryRun: false,
    category: 'smartphones',
    comboItems: ['apple-iphone-16-pro-max-256gb', 'missing-item-slug'],
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });
  assert.equal(missingComboRes.tools.optimize_combo_cart.status, 'no_data');
  assert.equal(missingComboRes.summary.failedChecks, 0);
  assert.equal(missingComboRes.summary.noDataChecks, 1);

  // Wrong-product responses for buy-or-wait, origin, and combo cart MUST fail slug/items match.
  const wrongProductFetch = createMockFetch({
    advise_buy_or_wait: {
      ...baseFixtures.advise_buy_or_wait,
      slug: 'other-phone-slug',
    },
    verify_product_origin: {
      ...baseFixtures.verify_product_origin,
      lookup_kind: 'product_slug',
      product: {
        ...baseFixtures.verify_product_origin.product,
        slug: 'other-phone-slug',
      },
    },
    optimize_combo_cart: {
      ...baseFixtures.optimize_combo_cart,
      items: [
        {
          ...baseFixtures.optimize_combo_cart.items[0],
          requested_slug: 'different-item-1',
        },
        {
          ...baseFixtures.optimize_combo_cart.items[1],
          requested_slug: 'different-item-2',
        },
      ],
    },
  });
  const wrongProductRes = await runAiToolsProbe({
    mcpUrl: 'https://rate.vn/api/mcp',
    delayMs: 0,
    fetchImpl: wrongProductFetch,
    dryRun: false,
    category: 'smartphones',
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });
  assert.equal(wrongProductRes.tools.advise_buy_or_wait.status, 'fail');
  assert.ok(wrongProductRes.tools.advise_buy_or_wait.scored.errors.includes('slug_mismatch'));
  assert.equal(wrongProductRes.tools.verify_product_origin.status, 'fail');
  assert.ok(wrongProductRes.tools.verify_product_origin.scored.errors.includes('slug_mismatch'));
  assert.equal(wrongProductRes.tools.optimize_combo_cart.status, 'fail');
  assert.ok(wrongProductRes.tools.optimize_combo_cart.scored.errors.includes('requested_items_mismatch'));

  const allCatRes = await runAiToolsProbe({
    dryRun: true,
    category: 'all',
    evaluatedAt: '2026-12-28T06:00:00.000Z',
  });
  assert.equal(allCatRes.digestUri, 'rate://digest/deals');
  assert.equal(allCatRes.resources.digest_deals_category.status, 'pass');

  // Programmatic runRateMcpBenchmark({ dryRun: true }) must make zero fetch calls.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('fetch forbidden when runRateMcpBenchmark dryRun is true');
  };
  try {
    const dryBench = await runRateMcpBenchmark({
      dataset: createMinimalDataset(),
      dryRun: true,
      includeAiTools: true,
      evaluatedAt: '2026-12-28T06:00:00.000Z',
    });
    assert.equal(dryBench.mode, 'dry_run');
    assert.equal(dryBench.aiToolsProbe.summary.allPassed, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Wave 196 touched files contain zero Unicode em-dashes, en-dashes, or HTML dash entities', () => {
  const selfPath = fileURLToPath(import.meta.url);
  for (const filePath of [PROBE_SCRIPT, SCORER_SCRIPT, README_PATH, selfPath]) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      /[\u2013\u2014]|&(?:m|n)dash;/i.test(content),
      false,
      `Forbidden dash found in ${path.basename(filePath)}`
    );
  }
});
