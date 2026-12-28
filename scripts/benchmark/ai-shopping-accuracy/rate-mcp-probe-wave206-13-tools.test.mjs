import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AI_MCP_TOOL_NAMES,
  ALL_MCP_TOOL_NAMES,
  CORE_MCP_TOOL_NAMES,
  EXTENDED_MCP_TOOL_NAMES,
  buildOfflineAiToolsDryRunFixtures,
  buildOfflineExtendedMcpToolsDryRunFixtures,
  runExtendedMcpToolsProbe,
  runRateMcpBenchmark,
} from './run-rate-mcp-probe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROBE_SCRIPT = path.join(__dirname, 'run-rate-mcp-probe.mjs');
const MCP_SERVER_TS = path.resolve(
  __dirname,
  '../../../apps/web/src/server/rate/mcp.ts'
);
const NOW_ISO = '2026-12-28T06:00:00.000Z';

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
    benchmarkName: 'Wave 206 Mock Benchmark',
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
          capturedAt: NOW_ISO,
          currency: 'VND',
          referencePriceVnd: 29_990_000,
          minInStockPriceVnd: 28_990_000,
          maxInStockPriceVnd: 30_000_000,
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

function createMockFetch({
  extendedOverrides = {},
  aiOverrides = {},
  rpcCalls = [],
  rpcErrorTools = new Set(),
} = {}) {
  const aiFixtures = {
    ...buildOfflineAiToolsDryRunFixtures({
      category: 'smartphones',
      observedAt: NOW_ISO,
    }),
    ...aiOverrides,
  };
  const extendedFixtures = {
    ...buildOfflineExtendedMcpToolsDryRunFixtures({
      category: 'smartphones',
      observedAt: NOW_ISO,
    }),
    ...extendedOverrides,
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
        return jsonRpcOk(body.id, {
          contents: [aiFixtures.digest_deals_category],
        });
      }

      if (body.method === 'tools/call') {
        const toolName = body.params?.name;
        if (rpcErrorTools.has(toolName)) {
          return jsonRpcOk(body.id, { isError: true, content: [] });
        }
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
                  observed_at: NOW_ISO,
                  price_observed_at: NOW_ISO,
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
                  price_observed_at: NOW_ISO,
                },
              ],
              canonical_citation_url:
                'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
              observed_at: NOW_ISO,
              price_observed_at: NOW_ISO,
            },
          });
        }
        if (Object.prototype.hasOwnProperty.call(extendedFixtures, toolName)) {
          return jsonRpcOk(body.id, {
            structuredContent: extendedFixtures[toolName],
          });
        }
        if (Object.prototype.hasOwnProperty.call(aiFixtures, toolName)) {
          return jsonRpcOk(body.id, {
            structuredContent: aiFixtures[toolName],
          });
        }
      }

      return jsonRpcOk(body.id, { isError: true, content: [] });
    }

    if (
      urlStr.startsWith('https://rate.vn/') ||
      urlStr.startsWith('https://cellphones.com.vn/')
    ) {
      return new Response('<html></html>', { status: 200 });
    }

    throw new Error(`Unexpected live fetch in hermetic test: ${urlStr}`);
  };
}

function getBaseExtended() {
  return buildOfflineExtendedMcpToolsDryRunFixtures({
    category: 'smartphones',
    observedAt: NOW_ISO,
  });
}

test('CORE + AI + EXTENDED tool lists cover all 21/21 disjoint MCP tools registered in mcp.ts', () => {
  assert.equal(CORE_MCP_TOOL_NAMES.length, 3);
  assert.equal(AI_MCP_TOOL_NAMES.length, 5);
  assert.equal(EXTENDED_MCP_TOOL_NAMES.length, 13);
  assert.equal(ALL_MCP_TOOL_NAMES.length, 21);
  assert.equal(new Set(ALL_MCP_TOOL_NAMES).size, 21);

  const serverSource = fs.readFileSync(MCP_SERVER_TS, 'utf8');
  const dispatchCases = [
    ...serverSource.matchAll(/case '([a-z0-9_]+)':\s*\{\s*\n\s*const parsed =/g),
  ].map((m) => m[1]);
  assert.equal(dispatchCases.length, 21);
  assert.deepEqual([...ALL_MCP_TOOL_NAMES].sort(), [...dispatchCases].sort());
});

test('runExtendedMcpToolsProbe dry-run executes offline with zero fetch calls and passes all 13 tools', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('Network calls are forbidden in dry-run mode');
  };

  try {
    const result = await runExtendedMcpToolsProbe({
      dryRun: true,
      category: 'smartphones',
      evaluatedAt: NOW_ISO,
    });

    assert.equal(result.mode, 'dry_run');
    assert.equal(result.scoresPopulated, false);
    assert.equal(result.summary.totalChecks, 13);
    assert.equal(result.summary.passedChecks, 13);
    assert.equal(result.summary.noDataChecks, 0);
    assert.equal(result.summary.failedChecks, 0);
    assert.equal(result.summary.allPassed, true);
    assert.deepEqual(
      result.summary.coveredToolNames,
      [...EXTENDED_MCP_TOOL_NAMES]
    );
    for (const toolName of EXTENDED_MCP_TOOL_NAMES) {
      assert.equal(result.tools[toolName].status, 'pass', `${toolName} should pass`);
      assert.equal(result.tools[toolName].scored.pass, true);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('CLI --dry-run preserves backwards compatibility and supports opt-in --include-extended-tools', () => {
  const defaultOut = JSON.parse(
    execFileSync(process.execPath, [PROBE_SCRIPT, '--dry-run'], {
      encoding: 'utf8',
    })
  );
  assert.equal('aiToolsProbe' in defaultOut, false);
  assert.equal('extendedToolsProbe' in defaultOut, false);

  const aiOnlyOut = JSON.parse(
    execFileSync(
      process.execPath,
      [PROBE_SCRIPT, '--dry-run', '--include-ai-tools'],
      { encoding: 'utf8' }
    )
  );
  assert.equal(aiOnlyOut.aiToolsProbe.summary.totalChecks, 6);
  assert.equal('extendedToolsProbe' in aiOnlyOut, false);

  const extOnlyOut = JSON.parse(
    execFileSync(
      process.execPath,
      [PROBE_SCRIPT, '--dry-run', '--include-extended-tools'],
      { encoding: 'utf8' }
    )
  );
  assert.equal('aiToolsProbe' in extOnlyOut, false);
  assert.equal(extOnlyOut.extendedToolsProbe.summary.totalChecks, 13);
  assert.equal(extOnlyOut.extendedToolsProbe.summary.allPassed, true);

  const allOut = JSON.parse(
    execFileSync(
      process.execPath,
      [
        PROBE_SCRIPT,
        '--dry-run',
        '--include-ai-tools',
        '--include-extended-tools',
      ],
      { encoding: 'utf8' }
    )
  );
  assert.equal(allOut.aiToolsProbe.summary.totalChecks, 6);
  assert.equal(allOut.extendedToolsProbe.summary.totalChecks, 13);
  assert.equal(allOut.aiToolsProbe.summary.allPassed, true);
  assert.equal(allOut.extendedToolsProbe.summary.allPassed, true);
});

test('runRateMcpBenchmark live mocked run probes all 21/21 tools with exact strict-schema argument keys', async () => {
  const dataset = createMinimalDataset();

  const defaultCalls = [];
  const defaultReport = await runRateMcpBenchmark({
    dataset,
    delayMs: 0,
    auditStrikethroughUrls: false,
    fetchImpl: createMockFetch({ rpcCalls: defaultCalls }),
  });
  assert.equal('extendedToolsProbe' in defaultReport, false);
  for (const toolName of EXTENDED_MCP_TOOL_NAMES) {
    assert.equal(
      defaultCalls.some((c) => c.params?.name === toolName),
      false,
      `Default run must not call ${toolName}`
    );
  }

  const fullCalls = [];
  const fullReport = await runRateMcpBenchmark({
    dataset,
    delayMs: 0,
    auditStrikethroughUrls: false,
    includeAiTools: true,
    includeExtendedTools: true,
    aiToolsCategory: 'smartphones',
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({ rpcCalls: fullCalls }),
  });

  assert.equal(fullReport.aiToolsProbe.summary.totalChecks, 6);
  assert.equal(fullReport.aiToolsProbe.summary.allPassed, true);
  assert.equal(fullReport.extendedToolsProbe.mode, 'live');
  assert.equal(fullReport.extendedToolsProbe.scoresPopulated, true);
  assert.equal(fullReport.extendedToolsProbe.summary.totalChecks, 13);
  assert.equal(fullReport.extendedToolsProbe.summary.allPassed, true);

  const callsByName = new Map(
    fullCalls
      .filter((c) => c.method === 'tools/call')
      .map((c) => [c.params?.name, c.params?.arguments])
  );
  const expectedKeys = {
    compare_devices_by_use_case: ['locale', 'persona', 'slugs'],
    calculate_effective_price: ['discountAmountVnd', 'discountMode', 'locale', 'slug'],
    get_merchant_trust_profile: ['locale', 'slug'],
    get_category_leaderboard: ['category', 'criterion', 'limit', 'locale'],
    get_price_history_summary: ['days', 'locale', 'slug'],
    get_item_review_highlights: ['limit', 'locale', 'slug'],
    get_chain_branches: ['limit', 'locale', 'offset', 'slug', 'sort'],
    get_place_location_facets: ['category'],
    get_item_relations: ['locale', 'slug'],
    get_bank_type_facets: [],
    search_verified_businesses: ['limit', 'query'],
    get_business_profile: ['slug'],
    get_reviewer_profile: ['slug'],
  };

  for (const [toolName, keys] of Object.entries(expectedKeys)) {
    assert.ok(callsByName.has(toolName), `Expected tool call ${toolName}`);
    assert.deepEqual(
      Object.keys(callsByName.get(toolName)).sort(),
      keys,
      `Strict schema keys mismatch for ${toolName}`
    );
  }
});

test('Core shopping/trust 6 tools catch contract, schema, scale, and no_data edge cases', async () => {
  const base = getBaseExtended();

  const failReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        compare_devices_by_use_case: {
          ...base.compare_devices_by_use_case,
          recommended_slug_for_use_case: 'non-existent-slug',
          devices: [
            {
              ...base.compare_devices_by_use_case.devices[0],
              verified_min_price_vnd: 40_000_000,
              verified_max_price_vnd: 30_000_000,
              use_case_score_5: 5.5,
            },
          ],
        },
        calculate_effective_price: {
          ...base.calculate_effective_price,
          is_reference_estimate: false,
          product: {
            ...base.calculate_effective_price.product,
            slug: 'wrong-product-slug',
          },
          best_plausible_offer: {
            ...base.calculate_effective_price.best_plausible_offer,
            canonical_citation_url: 'https://evil.example/offer',
          },
        },
        get_merchant_trust_profile: {
          ...base.get_merchant_trust_profile,
          merchant: {
            ...base.get_merchant_trust_profile.merchant,
            trust_score: 120,
          },
          listings_returned: 2,
        },
        get_category_leaderboard: {
          ...base.get_category_leaderboard,
          returned_count: 2,
          items: [
            {
              ...base.get_category_leaderboard.items[0],
              rank: 2,
              combined_rating_5: 6.2,
            },
          ],
        },
        get_price_history_summary: {
          ...base.get_price_history_summary,
          price_summary: {
            ...base.get_price_history_summary.price_summary,
            window_days: 60,
            min_price: 35_000_000,
            median_price: 30_000_000,
            current_price_percentile: 105,
            window_start_at: '2026-12-29T00:00:00.000Z',
            window_end_at: '2026-12-20T00:00:00.000Z',
          },
        },
        get_item_review_highlights: {
          ...base.get_item_review_highlights,
          trust_summary: {
            ...base.get_item_review_highlights.trust_summary,
            trust_model: 'legacy_v1',
          },
          review_highlights: {
            ...base.get_item_review_highlights.review_highlights,
            returned_count: 9,
            items: [
              {
                ...base.get_item_review_highlights.review_highlights.items[0],
                rating_5: 5.4,
                canonical_citation_url: 'https://foreign.example/rev',
              },
            ],
          },
        },
      },
    }),
  });

  assert.equal(failReport.tools.compare_devices_by_use_case.status, 'fail');
  assert.ok(failReport.tools.compare_devices_by_use_case.scored.errors.includes('insufficient_compared_devices'));
  assert.ok(failReport.tools.compare_devices_by_use_case.scored.errors.includes('invalid_recommended_slug'));
  assert.ok(failReport.tools.compare_devices_by_use_case.scored.errors.includes('device_0_min_price_exceeds_max_price'));
  assert.ok(failReport.tools.compare_devices_by_use_case.scored.errors.includes('device_0_use_case_score_out_of_5_star_scale'));

  assert.equal(failReport.tools.calculate_effective_price.status, 'fail');
  assert.ok(failReport.tools.calculate_effective_price.scored.errors.includes('is_reference_estimate_must_be_true'));
  assert.ok(failReport.tools.calculate_effective_price.scored.errors.includes('slug_mismatch'));
  assert.ok(failReport.tools.calculate_effective_price.scored.errors.includes('best_plausible_offer_missing_or_foreign_citation_url'));

  assert.equal(failReport.tools.get_merchant_trust_profile.status, 'fail');
  assert.ok(failReport.tools.get_merchant_trust_profile.scored.errors.includes('merchant_invalid_trust_score'));
  assert.ok(failReport.tools.get_merchant_trust_profile.scored.errors.includes('listings_returned_mismatch'));

  assert.equal(failReport.tools.get_category_leaderboard.status, 'fail');
  assert.ok(failReport.tools.get_category_leaderboard.scored.errors.includes('returned_count_mismatch'));
  assert.ok(failReport.tools.get_category_leaderboard.scored.errors.includes('item_0_rank_not_sequential'));
  assert.ok(failReport.tools.get_category_leaderboard.scored.errors.includes('item_0_combined_rating_5_out_of_5_star_scale'));

  assert.equal(failReport.tools.get_price_history_summary.status, 'fail');
  assert.ok(failReport.tools.get_price_history_summary.scored.errors.includes('invalid_window_days:60'));
  assert.ok(failReport.tools.get_price_history_summary.scored.errors.includes('min_price_exceeds_median_price'));
  assert.ok(failReport.tools.get_price_history_summary.scored.errors.includes('invalid_current_price_percentile'));
  assert.ok(failReport.tools.get_price_history_summary.scored.errors.includes('window_start_after_end'));

  assert.equal(failReport.tools.get_item_review_highlights.status, 'fail');
  assert.ok(failReport.tools.get_item_review_highlights.scored.errors.includes('unexpected_trust_model'));
  assert.ok(failReport.tools.get_item_review_highlights.scored.errors.includes('returned_count_mismatch'));
  assert.ok(failReport.tools.get_item_review_highlights.scored.errors.includes('highlight_0_rating_out_of_5_star_scale'));
  assert.ok(failReport.tools.get_item_review_highlights.scored.errors.includes('highlight_0_missing_or_foreign_citation_url'));

  // no_data and PCT bank-savings compatibility
  const noDataReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        calculate_effective_price: {
          ...base.calculate_effective_price,
          base_price_source: 'catalog_min_price_fallback',
          best_plausible_offer: null,
          best_official_vna_offer: null,
          best_official_vna_effective_price: null,
        },
        get_merchant_trust_profile: {
          ...base.get_merchant_trust_profile,
          found: false,
          merchant: null,
          listing_count: 0,
          listings: [],
        },
        get_category_leaderboard: {
          ...base.get_category_leaderboard,
          total_ranked: 0,
          returned_count: 0,
          items: [],
        },
        get_price_history_summary: {
          ...base.get_price_history_summary,
          price_summary: {
            ...base.get_price_history_summary.price_summary,
            currency: 'PCT',
            current_lowest_price: 5.5,
            min_price: 5.0,
            median_price: 5.5,
            max_price: 6.2,
            lowest_ever_price: 4.8,
            highest_ever_price: 6.5,
            current_lowest_price_vnd: null,
            min_price_vnd: null,
            median_price_vnd: null,
            max_price_vnd: null,
            lowest_ever_price_vnd: null,
            highest_ever_price_vnd: null,
          },
        },
        get_item_review_highlights: {
          ...base.get_item_review_highlights,
          clustered_points: {
            ...base.get_item_review_highlights.clustered_points,
            source: 'none',
            pros: [],
            cons: [],
          },
          review_highlights: {
            ...base.get_item_review_highlights.review_highlights,
            returned_count: 0,
            items: [],
          },
        },
      },
    }),
  });

  assert.equal(noDataReport.tools.calculate_effective_price.status, 'no_data');
  assert.equal(noDataReport.tools.get_merchant_trust_profile.status, 'no_data');
  assert.equal(noDataReport.tools.get_category_leaderboard.status, 'no_data');
  assert.equal(noDataReport.tools.get_price_history_summary.status, 'pass');
  assert.equal(noDataReport.tools.get_item_review_highlights.status, 'no_data');
  assert.equal(noDataReport.summary.failedChecks, 0);
});

test('Directory/facets/relations 7 tools catch contract, pagination, verification, and no_data edge cases', async () => {
  const base = getBaseExtended();

  const failReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        get_chain_branches: {
          ...base.get_chain_branches,
          pagination: {
            ...base.get_chain_branches.pagination,
            limit: 51,
            returned_count: 9,
          },
          branches: [
            {
              ...base.get_chain_branches.branches[0],
              bayesian_rating_5: 5.2,
            },
          ],
        },
        get_place_location_facets: {
          ...base.get_place_location_facets,
          province: null,
          districts: [{ code: 'quan-1', count: 5 }],
          district_count: 1,
          province_count: 99,
        },
        get_item_relations: {
          ...base.get_item_relations,
          incoming_count: 4,
          incoming_relations: [
            {
              ...base.get_item_relations.incoming_relations[0],
              source: {
                ...base.get_item_relations.incoming_relations[0].source,
                canonical_citation_url: 'https://foreign.example/place',
              },
            },
          ],
        },
        get_bank_type_facets: {
          ...base.get_bank_type_facets,
          category: 'smartphones',
          total_banks: 999,
        },
        search_verified_businesses: {
          ...base.search_verified_businesses,
          count: 3,
          businesses: [
            {
              ...base.search_verified_businesses.businesses[0],
              verification_status: 'pending',
            },
          ],
        },
        get_business_profile: {
          ...base.get_business_profile,
          business: {
            ...base.get_business_profile.business,
            verification_status: 'unverified',
          },
          approved_listings_returned: 4,
        },
        get_reviewer_profile: {
          ...base.get_reviewer_profile,
          reviewer: {
            ...base.get_reviewer_profile.reviewer,
            level: 0,
            recent_expert_scores: [
              {
                ...base.get_reviewer_profile.reviewer.recent_expert_scores[0],
                score_origin: 'unknown_origin',
              },
            ],
          },
        },
      },
    }),
  });

  assert.equal(failReport.tools.get_chain_branches.status, 'fail');
  assert.ok(failReport.tools.get_chain_branches.scored.errors.includes('pagination_limit_exceeds_50'));
  assert.ok(failReport.tools.get_chain_branches.scored.errors.includes('pagination_returned_count_mismatch'));
  assert.ok(failReport.tools.get_chain_branches.scored.errors.includes('branch_0_bayesian_rating_5_out_of_5_star_scale'));

  assert.equal(failReport.tools.get_place_location_facets.status, 'fail');
  assert.ok(failReport.tools.get_place_location_facets.scored.errors.includes('nationwide_query_must_return_empty_districts'));
  assert.ok(failReport.tools.get_place_location_facets.scored.errors.includes('province_count_mismatch'));

  assert.equal(failReport.tools.get_item_relations.status, 'fail');
  assert.ok(failReport.tools.get_item_relations.scored.errors.includes('incoming_count_mismatch'));
  assert.ok(failReport.tools.get_item_relations.scored.errors.includes('incoming_0_source_missing_or_foreign_citation_url'));

  assert.equal(failReport.tools.get_bank_type_facets.status, 'fail');
  assert.ok(failReport.tools.get_bank_type_facets.scored.errors.includes('category_must_be_banks'));
  assert.ok(failReport.tools.get_bank_type_facets.scored.errors.includes('total_banks_sum_mismatch'));

  assert.equal(failReport.tools.search_verified_businesses.status, 'fail');
  assert.ok(failReport.tools.search_verified_businesses.scored.errors.includes('count_mismatch'));
  assert.ok(failReport.tools.search_verified_businesses.scored.errors.includes('business_0_not_verified'));

  assert.equal(failReport.tools.get_business_profile.status, 'fail');
  assert.ok(failReport.tools.get_business_profile.scored.errors.includes('business_not_verified'));
  assert.ok(failReport.tools.get_business_profile.scored.errors.includes('approved_listings_returned_mismatch'));

  assert.equal(failReport.tools.get_reviewer_profile.status, 'fail');
  assert.ok(failReport.tools.get_reviewer_profile.scored.errors.includes('reviewer_invalid_level'));
  assert.ok(failReport.tools.get_reviewer_profile.scored.errors.includes('recent_expert_score_0_invalid_score_origin'));

  // Valid not-found / empty responses map cleanly to no_data (not fail)
  const noDataReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        get_chain_branches: {
          ...base.get_chain_branches,
          found: false,
          chain: null,
          branches: [],
          pagination: {
            total: 0,
            filtered_total: 0,
            limit: 5,
            offset: 0,
            returned_count: 0,
            has_more: false,
          },
        },
        get_place_location_facets: {
          ...base.get_place_location_facets,
          provinces: [],
          districts: [],
          province_count: 0,
          district_count: 0,
        },
        get_item_relations: {
          ...base.get_item_relations,
          found: false,
          item: null,
          outgoing_relations: [],
          incoming_relations: [],
          incoming_stats: [],
          outgoing_count: 0,
          incoming_count: 0,
        },
        get_bank_type_facets: {
          ...base.get_bank_type_facets,
          bank_types: [],
          facet_count: 0,
          total_banks: 0,
        },
        search_verified_businesses: {
          ...base.search_verified_businesses,
          count: 0,
          total: 0,
          businesses: [],
        },
        get_business_profile: {
          ...base.get_business_profile,
          found: false,
          business: null,
          aggregate_rating_5: null,
          approved_listing_count: 0,
          approved_listings_returned: 0,
          approved_listings: [],
        },
        get_reviewer_profile: {
          ...base.get_reviewer_profile,
          found: false,
          reviewer: null,
        },
      },
    }),
  });

  for (const toolName of [
    'get_chain_branches',
    'get_place_location_facets',
    'get_item_relations',
    'get_bank_type_facets',
    'search_verified_businesses',
    'get_business_profile',
    'get_reviewer_profile',
  ]) {
    assert.equal(noDataReport.tools[toolName].status, 'no_data', `${toolName} should be no_data`);
  }
  assert.equal(noDataReport.summary.failedChecks, 0);
});

test('Extended probe catches PII leakage, /10 text, em-dash, stale timestamps, and isolates RPC errors', async () => {
  const base = getBaseExtended();

  const report = await runExtendedMcpToolsProbe({
    delayMs: 0,
    maxFreshnessHours: 24,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      rpcErrorTools: new Set(['get_bank_type_facets']),
      extendedOverrides: {
        get_item_review_highlights: {
          ...base.get_item_review_highlights,
          trust_summary: {
            ...base.get_item_review_highlights.trust_summary,
            ai_summary: 'Contact seller@example.com or 0912345678, rated 8.5/10',
          },
        },
        get_reviewer_profile: {
          ...base.get_reviewer_profile,
          reviewer: {
            ...base.get_reviewer_profile.reviewer,
            bio: 'Independent lab \u2014 camera testing.',
          },
        },
        get_category_leaderboard: {
          ...base.get_category_leaderboard,
          observed_at: '2026-12-20T06:00:00.000Z',
        },
      },
    }),
  });

  assert.equal(report.tools.get_bank_type_facets.status, 'fail');
  assert.ok(
    report.tools.get_bank_type_facets.scored.errors[0].startsWith('probe_error:')
  );
  assert.equal(report.tools.get_item_review_highlights.status, 'fail');
  assert.equal(report.tools.get_item_review_highlights.scored.piiFree, false);
  assert.equal(report.tools.get_item_review_highlights.scored.hygiene.hasTenPointViolation, true);
  assert.equal(report.tools.get_reviewer_profile.status, 'fail');
  assert.equal(report.tools.get_reviewer_profile.scored.hygiene.hasDashViolation, true);
  assert.equal(report.tools.get_category_leaderboard.status, 'fail');
  assert.equal(report.tools.get_category_leaderboard.scored.freshnessValid, false);
  assert.equal(report.summary.failedChecks, 4);
  assert.equal(report.summary.passedChecks, 9);
  assert.equal(report.summary.allPassed, false);
});

test('Record-edit timestamps accept 30-day-old records but reject future skew and stale price_observed_at', async () => {
  const base = getBaseExtended();
  const thirtyDaysAgo = '2026-11-28T06:00:00.000Z';
  const futureIso = '2026-12-29T06:00:00.000Z';

  const oldReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    maxFreshnessHours: 24,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        compare_devices_by_use_case: {
          ...base.compare_devices_by_use_case,
          devices: base.compare_devices_by_use_case.devices.map((d) => ({
            ...d,
            observed_at: thirtyDaysAgo,
            price_observed_at: NOW_ISO,
          })),
        },
        calculate_effective_price: {
          ...base.calculate_effective_price,
          observed_at: thirtyDaysAgo,
          price_observed_at: NOW_ISO,
          product: {
            ...base.calculate_effective_price.product,
            observed_at: thirtyDaysAgo,
          },
        },
        get_item_review_highlights: {
          ...base.get_item_review_highlights,
          observed_at: thirtyDaysAgo,
        },
        get_merchant_trust_profile: {
          ...base.get_merchant_trust_profile,
          observed_at: thirtyDaysAgo,
          merchant: {
            ...base.get_merchant_trust_profile.merchant,
            observed_at: thirtyDaysAgo,
          },
        },
        get_item_relations: {
          ...base.get_item_relations,
          observed_at: thirtyDaysAgo,
        },
        search_verified_businesses: {
          ...base.search_verified_businesses,
          observed_at: thirtyDaysAgo,
          businesses: [
            {
              ...base.search_verified_businesses.businesses[0],
              observed_at: thirtyDaysAgo,
            },
          ],
        },
        get_business_profile: {
          ...base.get_business_profile,
          observed_at: thirtyDaysAgo,
          business: {
            ...base.get_business_profile.business,
            observed_at: thirtyDaysAgo,
          },
        },
      },
    }),
  });

  for (const toolName of [
    'compare_devices_by_use_case',
    'calculate_effective_price',
    'get_item_review_highlights',
    'get_merchant_trust_profile',
    'get_item_relations',
    'search_verified_businesses',
    'get_business_profile',
  ]) {
    assert.equal(oldReport.tools[toolName].status, 'pass', `${toolName} should accept 30d record timestamp`);
    assert.equal(oldReport.tools[toolName].scored.freshnessValid, true);
  }

  const futureReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    maxFreshnessHours: 24,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        compare_devices_by_use_case: {
          ...base.compare_devices_by_use_case,
          devices: base.compare_devices_by_use_case.devices.map((d) => ({
            ...d,
            observed_at: futureIso,
          })),
        },
        calculate_effective_price: {
          ...base.calculate_effective_price,
          observed_at: futureIso,
          product: {
            ...base.calculate_effective_price.product,
            observed_at: futureIso,
          },
        },
        get_item_review_highlights: {
          ...base.get_item_review_highlights,
          observed_at: futureIso,
        },
        get_merchant_trust_profile: {
          ...base.get_merchant_trust_profile,
          observed_at: futureIso,
          merchant: {
            ...base.get_merchant_trust_profile.merchant,
            observed_at: futureIso,
          },
        },
        get_item_relations: {
          ...base.get_item_relations,
          observed_at: futureIso,
        },
        search_verified_businesses: {
          ...base.search_verified_businesses,
          observed_at: futureIso,
          businesses: [
            {
              ...base.search_verified_businesses.businesses[0],
              observed_at: futureIso,
            },
          ],
        },
        get_business_profile: {
          ...base.get_business_profile,
          observed_at: futureIso,
          business: {
            ...base.get_business_profile.business,
            observed_at: futureIso,
          },
        },
      },
    }),
  });

  for (const toolName of [
    'compare_devices_by_use_case',
    'calculate_effective_price',
    'get_item_review_highlights',
    'get_merchant_trust_profile',
    'get_item_relations',
    'search_verified_businesses',
    'get_business_profile',
  ]) {
    assert.equal(futureReport.tools[toolName].status, 'fail', `${toolName} should reject future skew`);
    assert.equal(futureReport.tools[toolName].scored.freshnessValid, false);
  }

  // Fresh record-edit observed_at with stale price_observed_at must still fail.
  const stalePriceReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    maxFreshnessHours: 24,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        compare_devices_by_use_case: {
          ...base.compare_devices_by_use_case,
          devices: base.compare_devices_by_use_case.devices.map((d) => ({
            ...d,
            price_observed_at: thirtyDaysAgo,
          })),
        },
        calculate_effective_price: {
          ...base.calculate_effective_price,
          price_observed_at: thirtyDaysAgo,
        },
      },
    }),
  });

  assert.equal(stalePriceReport.tools.compare_devices_by_use_case.status, 'fail');
  assert.equal(stalePriceReport.tools.calculate_effective_price.status, 'fail');

  // no_data fallback with 30-day-old product_updated_at must report no_data (not fail).
  const oldNoDataReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    maxFreshnessHours: 24,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        calculate_effective_price: {
          ...base.calculate_effective_price,
          freshness_source: 'product_updated_at',
          observed_at: thirtyDaysAgo,
          price_observed_at: thirtyDaysAgo,
          base_price_source: 'catalog_min_price_fallback',
          product: {
            ...base.calculate_effective_price.product,
            observed_at: thirtyDaysAgo,
          },
          best_plausible_offer: null,
          best_official_vna_offer: null,
          best_official_vna_effective_price: null,
        },
        get_price_history_summary: {
          ...base.get_price_history_summary,
          freshness_source: 'product_updated_at',
          observed_at: thirtyDaysAgo,
          price_observed_at: null,
          price_summary: {
            ...base.get_price_history_summary.price_summary,
            active_offer_count: 0,
            history_point_count: 0,
            sample_count: 0,
            price_observed_at: null,
            observed_at: thirtyDaysAgo,
          },
        },
      },
    }),
  });

  assert.equal(oldNoDataReport.tools.calculate_effective_price.status, 'no_data');
  assert.equal(oldNoDataReport.tools.get_price_history_summary.status, 'no_data');

  // Compare device with product_updated_at fallback price_observed_at (30d old) must pass.
  const compareFallbackReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    maxFreshnessHours: 24,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        compare_devices_by_use_case: {
          ...base.compare_devices_by_use_case,
          devices: base.compare_devices_by_use_case.devices.map((d) => ({
            ...d,
            observed_at: thirtyDaysAgo,
            price_observed_at: thirtyDaysAgo,
            freshness_source: 'product_updated_at',
          })),
        },
      },
    }),
  });
  assert.equal(compareFallbackReport.tools.compare_devices_by_use_case.status, 'pass');
});

test('Third-party titles/unclustered display_name/review excerpts allow dashes while preserving PII scan, leaderboard enforces category, and entity slugs are checked', async () => {
  const base = getBaseExtended();

  const passReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        calculate_effective_price: {
          ...base.calculate_effective_price,
          best_plausible_offer: {
            ...base.calculate_effective_price.best_plausible_offer,
            title: 'iPhone 16 Pro Max \u2013 Chinh hang VN/A',
            merchant: {
              ...base.calculate_effective_price.best_plausible_offer.merchant,
              name: 'CellphoneS \u2013 Official',
            },
          },
        },
        get_merchant_trust_profile: {
          ...base.get_merchant_trust_profile,
          merchant: {
            ...base.get_merchant_trust_profile.merchant,
            name: 'CellphoneS \u2013 Official',
          },
          listings: [
            {
              ...base.get_merchant_trust_profile.listings[0],
              master_slug: null,
              title: 'iPhone 16 Pro Max \u2013 256GB',
              display_name: 'iPhone 16 Pro Max \u2013 256GB',
            },
          ],
        },
        get_chain_branches: {
          ...base.get_chain_branches,
          branches: [
            {
              ...base.get_chain_branches.branches[0],
              phone: '0912345678',
            },
          ],
        },
        get_business_profile: {
          ...base.get_business_profile,
          approved_listings: [
            {
              ...base.get_business_profile.approved_listings[0],
              title: 'iPhone 16 Pro Max \u2013 Chinh hang VN/A',
            },
          ],
        },
        get_reviewer_profile: {
          ...base.get_reviewer_profile,
          reviewer: {
            ...base.get_reviewer_profile.reviewer,
            recent_reviews: [
              {
                id: 'r-1',
                target_title: 'Samsung Galaxy S25',
                rating_5: 4.5,
                rating_display: '★ 4.5/5',
                body_excerpt: 'Solid phone \u2013 would score 9/10 for camera.',
                verified_purchase: true,
                verified_label: 'Verified',
                helpful_count: 2,
                created_at: NOW_ISO,
                canonical_citation_url: 'https://rate.vn/smartphones/samsung-galaxy-s25',
              },
            ],
            recent_expert_scores: [
              {
                ...base.get_reviewer_profile.reviewer.recent_expert_scores[0],
                target_title: 'Samsung Galaxy S25',
                expert_rating_5: 4.5,
                expert_rating_display: '★ 4.5/5',
              },
            ],
          },
        },
        get_item_review_highlights: {
          ...base.get_item_review_highlights,
          review_highlights: {
            ...base.get_item_review_highlights.review_highlights,
            items: [
              {
                ...base.get_item_review_highlights.review_highlights.items[0],
                excerpt: 'May dep 9/10, pin tot.',
                writer_pros: ['Camera 10/10'],
                writer_cons: ['Gia hoi cao \u2013 nhung dang tien'],
              },
            ],
          },
        },
      },
    }),
  });

  assert.equal(passReport.tools.calculate_effective_price.status, 'pass');
  assert.equal(passReport.tools.get_merchant_trust_profile.status, 'pass');
  assert.equal(passReport.tools.get_chain_branches.status, 'pass');
  assert.equal(passReport.tools.get_reviewer_profile.status, 'pass');
  assert.equal(passReport.tools.get_business_profile.status, 'pass');
  assert.equal(passReport.tools.get_item_review_highlights.status, 'pass');

  // Leaderboard item category mismatch must fail.
  const wrongCatReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        get_category_leaderboard: {
          ...base.get_category_leaderboard,
          items: [
            {
              ...base.get_category_leaderboard.items[0],
              category: 'laptops',
            },
          ],
        },
      },
    }),
  });
  assert.equal(wrongCatReport.tools.get_category_leaderboard.status, 'fail');
  assert.ok(
    wrongCatReport.tools.get_category_leaderboard.scored.errors.includes('item_0_category_mismatch')
  );

  // Clustered listing display_name with dash must still fail Rate hygiene.
  const clusteredDashReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        get_merchant_trust_profile: {
          ...base.get_merchant_trust_profile,
          listings: [
            {
              ...base.get_merchant_trust_profile.listings[0],
              master_slug: 'apple-iphone-16-pro-max-256gb',
              display_name: 'iPhone 16 Pro Max \u2013 256GB',
            },
          ],
        },
      },
    }),
  });
  assert.equal(clusteredDashReport.tools.get_merchant_trust_profile.status, 'fail');
  assert.equal(clusteredDashReport.tools.get_merchant_trust_profile.scored.hygiene.hasDashViolation, true);

  // Email in offer title, email in phone, and 15-digit IMEI in phone must fail PII scan.
  const piiReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        calculate_effective_price: {
          ...base.calculate_effective_price,
          best_plausible_offer: {
            ...base.calculate_effective_price.best_plausible_offer,
            title: 'Contact owner@example.com for discount',
          },
        },
        get_chain_branches: {
          ...base.get_chain_branches,
          branches: [
            {
              ...base.get_chain_branches.branches[0],
              phone: '123456789012345',
            },
          ],
        },
        get_item_review_highlights: {
          ...base.get_item_review_highlights,
          review_highlights: {
            ...base.get_item_review_highlights.review_highlights,
            items: [
              {
                ...base.get_item_review_highlights.review_highlights.items[0],
                excerpt: 'DM buyer@example.com for invoice.',
              },
            ],
          },
        },
      },
    }),
  });

  assert.equal(piiReport.tools.calculate_effective_price.status, 'fail');
  assert.equal(piiReport.tools.calculate_effective_price.scored.piiFree, false);
  assert.equal(piiReport.tools.get_chain_branches.status, 'fail');
  assert.equal(piiReport.tools.get_chain_branches.scored.piiFree, false);
  assert.equal(piiReport.tools.get_item_review_highlights.status, 'fail');
  assert.equal(piiReport.tools.get_item_review_highlights.scored.piiFree, false);

  // Entity slug mismatches must fail for compare, merchant, chain, relations, business, and reviewer.
  const mismatchReport = await runExtendedMcpToolsProbe({
    delayMs: 0,
    evaluatedAt: NOW_ISO,
    fetchImpl: createMockFetch({
      extendedOverrides: {
        compare_devices_by_use_case: {
          ...base.compare_devices_by_use_case,
          recommended_slug_for_use_case: 'unexpected-phone-a',
          devices: base.compare_devices_by_use_case.devices.map((d, idx) => ({
            ...d,
            slug: idx === 0 ? 'unexpected-phone-a' : 'unexpected-phone-b',
          })),
        },
        get_merchant_trust_profile: {
          ...base.get_merchant_trust_profile,
          query: { id: null, slug: 'other-merchant' },
          merchant: {
            ...base.get_merchant_trust_profile.merchant,
            id: 'other-id',
            slug: 'other-merchant',
          },
        },
        get_chain_branches: {
          ...base.get_chain_branches,
          slug: 'other-chain',
        },
        get_item_relations: {
          ...base.get_item_relations,
          slug: 'other-item',
          item: {
            ...base.get_item_relations.item,
            slug: 'other-item',
          },
        },
        get_business_profile: {
          ...base.get_business_profile,
          slug: 'other-business',
        },
        get_reviewer_profile: {
          ...base.get_reviewer_profile,
          slug: 'other-reviewer',
        },
      },
    }),
  });

  for (const toolName of [
    'get_merchant_trust_profile',
    'get_chain_branches',
    'get_item_relations',
    'get_business_profile',
    'get_reviewer_profile',
  ]) {
    assert.equal(mismatchReport.tools[toolName].status, 'fail', `${toolName} should fail slug mismatch`);
    assert.ok(mismatchReport.tools[toolName].scored.errors.includes('slug_mismatch'));
  }
  assert.ok(
    mismatchReport.tools.get_merchant_trust_profile.scored.errors.includes(
      'merchant_entity_slug_mismatch'
    )
  );
  assert.ok(
    mismatchReport.tools.get_item_relations.scored.errors.includes(
      'item_entity_slug_mismatch'
    )
  );
  assert.equal(mismatchReport.tools.compare_devices_by_use_case.status, 'fail');
  assert.ok(
    mismatchReport.tools.compare_devices_by_use_case.scored.errors.includes(
      'compare_unexpected_device_slug'
    )
  );
  assert.ok(
    mismatchReport.tools.compare_devices_by_use_case.scored.errors.includes(
      'compare_missing_requested_slug'
    )
  );
});

test('Wave 206 touched files contain zero Unicode em-dashes, en-dashes, or HTML dash entities', () => {
  const selfPath = fileURLToPath(import.meta.url);
  for (const filePath of [PROBE_SCRIPT, selfPath]) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      /[\u2013\u2014]|&(?:m|n)dash;/i.test(content),
      false,
      `Forbidden dash found in ${path.basename(filePath)}`
    );
  }
});
