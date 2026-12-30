import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';

import {
  AGENT_CLIENT_GROUPS,
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  DEFAULT_MAX_FRESHNESS_OFFERS,
  MCP_CALLS_METRIC,
  MCP_DURATION_METRIC,
  MCP_METHOD_TAGS,
  MCP_TOOL_TAGS,
  PUBLIC_API_CALLS_METRIC,
  PUBLIC_API_DURATION_METRIC,
  PUBLIC_API_ENDPOINTS,
  TELEMETRY_OUTCOMES,
  classifyAgentClientGroup,
  extractMcpPayloadFreshness,
  extractRecordsFreshness,
  normalizeMcpMethodTag,
  normalizeMcpToolTag,
  parseValidIsoTimestampMs,
  recordMcpCallMetric,
  recordPublicApiCallMetric,
  resolveNewestFreshnessIso,
  safeExtractComboCartFreshness,
  safeExtractCreatedRecordsFreshness,
  safeExtractRecordsFreshness,
  safeFilterPlausibleCurrentOffers,
  setTelemetryMetricSinkForTests,
  startMonotonicTimer,
  type MetricAttributes,
  type PublicApiEndpoint,
} from '@/server/rate/agent-telemetry';
import { computeCrossPlatformDealRadarFromData } from '@/server/rate/deals';
import { handleMcpHttpPost } from '@/server/rate/mcp';
import * as mcpRoute from '@/app/api/mcp/route';

interface CapturedMetric {
  name: string;
  value: number;
  attributes?: MetricAttributes;
}

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../..');

function jsonStubResponse(
  status: number,
  body: unknown,
  totalCount?: number
): Response {
  const count =
    totalCount ?? (Array.isArray(body) ? body.length : body !== null ? 1 : 0);
  const contentRange =
    Array.isArray(body) && body.length > 0
      ? `0-${body.length - 1}/${Math.max(count, body.length)}`
      : `*/${count}`;
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Content-Range': contentRange,
    },
  });
}

describe('Non-PII MCP/API custom metrics, freshness header & /developers Early Access (DOS/Rate#4158)', () => {
  test('classifyAgentClientGroup maps User-Agents into strict 8-value bounded enum', () => {
    const allowedSet = new Set<string>(AGENT_CLIENT_GROUPS);
    assert.equal(AGENT_CLIENT_GROUPS.length, 8);

    const cases: Array<[unknown, (typeof AGENT_CLIENT_GROUPS)[number]]> = [
      [
        'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
        'chatgpt',
      ],
      ['OAI-SearchBot/1.0; +https://openai.com/searchbot', 'chatgpt'],
      ['GPTBot/1.2 (+https://openai.com/gptbot)', 'chatgpt'],
      [
        'Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
        'claude',
      ],
      ['Claude-User/1.0 (+https://anthropic.com)', 'claude'],
      ['claude-code/1.0.24', 'claude'],
      [
        'Mozilla/5.0 (compatible; Google-Extended/1.0; +http://www.google.com/bot.html)',
        'gemini',
      ],
      ['Gemini-Deep-Research/1.0', 'gemini'],
      ['Antigravity/2.0', 'gemini'],
      [
        'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
        'perplexity',
      ],
      ['Perplexity-User/1.0', 'perplexity'],
      ['ModelContextProtocol/1.0 (mcp-remote 0.1.18)', 'mcp-client'],
      ['Cursor/0.49.6', 'mcp-client'],
      ['DOSClaw/2.4.0', 'mcp-client'],
      ['Windsurf/1.4.2', 'mcp-client'],
      [
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'browser',
      ],
      [
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
        'browser',
      ],
      [
        'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        'bot',
      ],
      ['curl/8.7.1', 'bot'],
      ['python-requests/2.32.3', 'bot'],
      ['undici', 'bot'],
      ['MyCustomDesktopApp/1.0', 'other'],
      ['', 'other'],
      ['   ', 'other'],
      [null, 'other'],
      [undefined, 'other'],
      [42, 'other'],
      [`\uD800${'x'.repeat(5000)}`, 'other'],
    ];

    for (const [ua, expected] of cases) {
      const group = classifyAgentClientGroup(ua);
      assert.ok(allowedSet.has(group), `unexpected client_group: ${group}`);
      assert.equal(group, expected, `UA ${String(ua)} expected ${expected}`);
    }
  });

  test('recordMcpCallMetric and recordPublicApiCallMetric enforce bounded tags, max 2 calls, zero PII, and safe error isolation', () => {
    const captured: CapturedMetric[] = [];
    const sink = (
      name: string,
      value: number,
      attributes?: MetricAttributes
    ) => {
      captured.push({ name, value, attributes });
    };

    const piiUa =
      'ChatGPT-User/1.0 user=joy@rate.vn ip=203.0.113.42 query="iphone 16 pro max" token=secret_abc123';
    recordMcpCallMetric({
      method: 'tools/call',
      tool: 'search_verified_catalog',
      userAgent: piiUa,
      outcome: 'success',
      durationMs: 42.7,
      emit: sink,
    });

    assert.equal(captured.length, 2, 'must emit at most 2 metrics per request');
    assert.equal(captured[0]!.name, MCP_CALLS_METRIC);
    assert.equal(captured[0]!.value, 1);
    assert.deepEqual(captured[0]!.attributes, {
      method: 'tools/call',
      tool: 'search_verified_catalog',
      client_group: 'chatgpt',
      outcome: 'success',
    });
    assert.equal(captured[1]!.name, MCP_DURATION_METRIC);
    assert.equal(captured[1]!.value, 43);
    assert.deepEqual(captured[1]!.attributes, captured[0]!.attributes);

    // High-cardinality / untrusted method & tool strings collapse to bounded fallbacks.
    captured.length = 0;
    recordMcpCallMetric({
      method: 'custom/search?q=iphone-16&ip=198.51.100.9',
      tool: 'injected_tool_joy@rate.vn',
      userAgent: 'ClaudeBot/1.0 (ip=198.51.100.9)',
      outcome: 'untrusted_outcome',
      durationMs: -0,
      emit: sink,
    });

    assert.equal(captured.length, 2);
    assert.equal(Object.is(captured[1]!.value, -0), false);
    assert.equal(captured[1]!.value, 0);
    assert.deepEqual(captured[0]!.attributes, {
      method: 'other',
      tool: 'none',
      client_group: 'claude',
      outcome: 'error',
    });

    captured.length = 0;
    recordMcpCallMetric({
      method: 'tools/call',
      tool: '__proto__',
      userAgent: 'ModelContextProtocol/1.0',
      outcome: 'client_error',
      durationMs: Number.NaN,
      emit: sink,
    });
    assert.equal(captured.length, 2);
    assert.deepEqual(captured[0]!.attributes, {
      method: 'tools/call',
      tool: 'unknown',
      client_group: 'mcp-client',
      outcome: 'client_error',
    });
    assert.equal(captured[1]!.value, 0);

    // Public API metric tags stay strictly within bounded sets and reject unlisted paths.
    captured.length = 0;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/products',
      userAgent: piiUa,
      outcome: 'success',
      durationMs: 18.2,
      emit: sink,
    });
    assert.equal(captured.length, 2);
    assert.equal(captured[0]!.name, PUBLIC_API_CALLS_METRIC);
    assert.equal(captured[0]!.value, 1);
    assert.equal(captured[1]!.name, PUBLIC_API_DURATION_METRIC);
    assert.equal(captured[1]!.value, 18);
    assert.deepEqual(captured[0]!.attributes, {
      endpoint: '/api/v1/rate/products',
      client_group: 'chatgpt',
      outcome: 'success',
    });

    const serializedMetrics = JSON.stringify(captured);
    for (const forbiddenPii of [
      'joy@rate.vn',
      '203.0.113.42',
      'iphone 16',
      'secret_abc123',
      'ChatGPT-User',
    ]) {
      assert.equal(
        serializedMetrics.includes(forbiddenPii),
        false,
        `telemetry must never leak raw PII/UA token: ${forbiddenPii}`
      );
    }

    // Unlisted dynamic paths are ignored to prevent cardinality explosion.
    captured.length = 0;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/products/iphone-16-pro-max' as PublicApiEndpoint,
      userAgent: 'curl/8.7.1',
      outcome: 'success',
      durationMs: 10,
      emit: sink,
    });
    assert.equal(captured.length, 0);

    // Throwing emitters are safely isolated.
    assert.doesNotThrow(() => {
      recordMcpCallMetric({
        method: 'ping',
        userAgent: 'curl/8.7.1',
        outcome: 'success',
        durationMs: 5,
        emit: () => {
          throw new Error('synthetic metric sink failure');
        },
      });
      recordPublicApiCallMetric({
        endpoint: '/api/v1/rate/deals',
        userAgent: 'curl/8.7.1',
        outcome: 'success',
        durationMs: 5,
        emit: () => {
          throw new Error('synthetic metric sink failure');
        },
      });
    });

    // Versus endpoint is allowlisted and emits bounded metrics.
    captured.length = 0;
    recordPublicApiCallMetric({
      endpoint: '/api/v1/rate/versus',
      userAgent: 'ClaudeBot/1.0',
      outcome: 'success',
      durationMs: 12.4,
      emit: sink,
    });
    assert.equal(captured.length, 2);
    assert.deepEqual(captured[0]!.attributes, {
      endpoint: '/api/v1/rate/versus',
      client_group: 'claude',
      outcome: 'success',
    });
    assert.equal(captured[1]!.value, 12);

    // Exhaustively verify tag helper allowlists.
    assert.ok(MCP_METHOD_TAGS.includes(normalizeMcpMethodTag('__proto__')));
    assert.equal(
      normalizeMcpMethodTag('completion/complete'),
      'completion/complete'
    );
    assert.ok(MCP_METHOD_TAGS.includes('completion/complete'));
    assert.ok(
      MCP_TOOL_TAGS.includes(normalizeMcpToolTag('constructor', 'tools/call'))
    );
    const all21Tools = [
      'search_verified_catalog',
      'get_22_store_offers_and_price_truth',
      'compare_devices_by_use_case',
      'audit_listing_url',
      'get_genuine_deals',
      'optimize_combo_cart',
      'calculate_effective_price',
      'get_chain_branches',
      'get_place_location_facets',
      'get_item_relations',
      'get_bank_type_facets',
      'search_verified_businesses',
      'get_business_profile',
      'get_merchant_trust_profile',
      'get_category_leaderboard',
      'get_reviewer_profile',
      'get_price_history_summary',
      'get_item_review_highlights',
      'verify_product_origin',
      'match_shopping_intent',
      'advise_buy_or_wait',
    ] as const;
    assert.equal(all21Tools.length, 21);
    assert.equal(MCP_TOOL_TAGS.length, 23);
    for (const toolName of all21Tools) {
      assert.equal(
        normalizeMcpToolTag(toolName, 'tools/call'),
        toolName,
        `expected exact tool tag for ${toolName}`
      );
    }

    // Wave 192-196 MCP method & tool telemetry emit exact bounded tags.
    for (const [method, tool] of [
      ['completion/complete', undefined],
      ['tools/call', 'match_shopping_intent'],
      ['tools/call', 'advise_buy_or_wait'],
    ] as const) {
      captured.length = 0;
      recordMcpCallMetric({
        method,
        tool,
        userAgent: 'ClaudeBot/1.0',
        outcome: 'success',
        durationMs: 14.2,
        emit: sink,
      });
      assert.equal(captured.length, 2);
      assert.deepEqual(captured[0]!.attributes, {
        method,
        tool: tool ?? 'none',
        client_group: 'claude',
        outcome: 'success',
      });
    }

    assert.equal(TELEMETRY_OUTCOMES.length, 4);
    assert.equal(PUBLIC_API_ENDPOINTS.length, 28);
    for (const endpoint of [
      '/api/v1/rate/versus',
      '/api/v1/rate/ai-digest',
      '/api/v1/rate/buy-or-wait',
      '/api/v1/rate/watchlist/intent-parse',
      '/api/v1/rate/watchlist/intent-match',
      '/api/v1/rate/watchlist/intent-check',
      '/api/v1/rate/origin-lookup',
      '/api/v1/rate/origin-evidence/[uid]',
      '/api/v1/rate/markdown',
      '/api/v1/rate/combo-cart',
      '/api/v1/rate/leaderboard',
      '/api/v1/rate/businesses',
      '/api/v1/rate/merchants/directory',
      '/api/v1/rate/businesses/[slug]',
      '/api/v1/rate/products/[slug]',
      '/api/v1/rate/merchants/[id]',
      '/api/v1/rate/stats',
      '/api/v1/rate/chains/[slug]/branches',
      '/api/v1/rate/item-size/[slug]',
      '/api/v1/rate/lookup',
      '/api/v1/rate/requests',
      '/api/v1/rate/reviews',
      '/api/v1/rate/openapi',
    ] as const) {
      assert.ok(PUBLIC_API_ENDPOINTS.includes(endpoint));
      captured.length = 0;
      recordPublicApiCallMetric({
        endpoint,
        userAgent: 'ChatGPT-User/1.0',
        outcome: 'success',
        durationMs: 9.8,
        emit: sink,
      });
      assert.equal(captured.length, 2);
      assert.deepEqual(captured[0]!.attributes, {
        endpoint,
        client_group: 'chatgpt',
        outcome: 'success',
      });
    }
  });

  test('freshness timestamp helpers normalize valid ISO-8601 UTC, reject corrupt dates, and avoid sparse-array holes', () => {
    assert.equal(parseValidIsoTimestampMs('2026-02-30T00:00:00Z'), null);
    assert.equal(parseValidIsoTimestampMs('2026-11-04T09:59:60Z'), null);
    assert.equal(parseValidIsoTimestampMs('2026-12-16'), null);
    assert.equal(parseValidIsoTimestampMs('yesterday'), null);
    assert.equal(parseValidIsoTimestampMs('1999-12-31T23:59:59Z'), null);

    assert.equal(
      resolveNewestFreshnessIso([
        '2026-12-15T10:00:00Z',
        '2026-12-15T19:30:00+07:00', // 12:30:00Z -> newest!
        '2026-02-30T00:00:00Z',
        null,
      ]),
      '2026-12-15T12:30:00.000Z'
    );
    assert.equal(resolveNewestFreshnessIso([]), DATA_FRESHNESS_UNKNOWN);
    assert.equal(
      resolveNewestFreshnessIso(['not-a-timestamp', 12345]),
      DATA_FRESHNESS_UNKNOWN
    );

    // Sparse array hole safety: getters on Array.prototype or sparse holes must not be read.
    const sparse = new Array<unknown>(50);
    sparse[3] = { observed_at: '2026-12-14T08:00:00Z' };
    sparse[42] = { price_observed_at: '2026-12-16T01:15:00Z' };
    const sparseProxy = new Proxy(sparse, {
      get(target, prop, receiver) {
        if (
          typeof prop === 'string' &&
          /^\d+$/.test(prop) &&
          !Object.hasOwn(target, prop)
        ) {
          throw new Error(`Sparse hole accessed at index ${prop}`);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.equal(
      extractRecordsFreshness(sparseProxy),
      '2026-12-16T01:15:00.000Z'
    );

    // MCP payload freshness prioritizes underlying item price_observed_at over request snapshotAt.
    assert.equal(
      extractMcpPayloadFreshness({
        ok: true,
        observed_at: '2026-12-16T03:30:00.000Z',
        items: [
          {
            slug: 'apple-iphone-16-256gb',
            observed_at: '2026-12-15T20:00:00.000Z',
            price_observed_at: '2026-12-15T20:00:00.000Z',
          },
          {
            slug: 'samsung-galaxy-s25-256gb',
            observed_at: '2026-12-15T22:45:00.000Z',
            price_observed_at: '2026-12-15T22:45:00.000Z',
          },
        ],
      }),
      '2026-12-15T22:45:00.000Z'
    );
    assert.equal(
      extractMcpPayloadFreshness(
        { ok: false, observed_at: '2026-12-16T03:30:00.000Z' },
        true
      ),
      DATA_FRESHNESS_UNKNOWN
    );

    // Response generation time (generatedAt) must NEVER spoof X-Rate-Data-Freshness.
    assert.equal(
      extractRecordsFreshness({
        generatedAt: '2026-12-16T04:10:00.000Z',
        genuineDeals: [{ id: 'd1', priceCurrent: 10_000_000 }],
        fakeSaleTraps: [],
        priceSpreadLeaders: [],
      }),
      DATA_FRESHNESS_UNKNOWN
    );

    const radarMaster = {
      id: '11111111-2222-4333-8444-555555554158',
      slug: 'deal-radar-phone-4158',
      name: 'Deal Radar Phone 4158',
      brand: 'Alpha',
      model: 'Phone 4158',
      status: 'published',
      min_price: 15_000_000,
      max_price: 17_500_000,
      merchant_count: 2,
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'smartphones' },
    };

    // Radar built from offers without source observation timestamps returns 'unknown' despite fresh generatedAt.
    const radarWithoutSourceObs = computeCrossPlatformDealRadarFromData([
      {
        master: radarMaster as never,
        offers: [
          {
            id: 'off-1',
            platform: 'shopee',
            url: 'https://shopee.vn/product/1/101',
            price_current: 15_000_000,
            price_original: 16_000_000,
            availability: 'in_stock',
            merchant: {
              id: 'm-1',
              name: 'Alpha Mall',
              platform: 'shopee',
              is_official: true,
              risk_score: 5,
            },
          },
          {
            id: 'off-2',
            platform: 'lazada',
            url: 'https://www.lazada.vn/products/p-i102.html',
            price_current: 17_500_000,
            price_original: 21_500_000,
            availability: 'in_stock',
            merchant: {
              id: 'm-2',
              name: 'Beta Store',
              platform: 'lazada',
              is_official: false,
              risk_score: 20,
            },
          },
        ] as never,
      },
    ]);
    assert.ok(radarWithoutSourceObs.genuineDeals.length === 1);
    assert.ok(radarWithoutSourceObs.priceSpreadLeaders.length === 1);
    assert.ok(radarWithoutSourceObs.fakeSaleTraps.length === 1);
    assert.equal(
      Object.hasOwn(radarWithoutSourceObs.genuineDeals[0]!, 'observed_at'),
      false
    );
    assert.ok(
      parseValidIsoTimestampMs(radarWithoutSourceObs.generatedAt) !== null
    );
    assert.equal(
      extractRecordsFreshness(radarWithoutSourceObs),
      DATA_FRESHNESS_UNKNOWN
    );

    // Radar built from offers with real source timestamps selects newest underlying offer observation over generatedAt.
    const radarNowMs = Date.now();
    const OLDER_OFFER_OBS = new Date(radarNowMs - 86_400_000).toISOString();
    const NEWER_OFFER_OBS = new Date(radarNowMs - 3_600_000).toISOString();
    const radarWithSourceObs = computeCrossPlatformDealRadarFromData([
      {
        master: radarMaster as never,
        offers: [
          {
            id: 'off-1',
            platform: 'shopee',
            url: 'https://shopee.vn/product/1/101',
            price_current: 15_000_000,
            price_original: 16_000_000,
            availability: 'in_stock',
            observed_at: OLDER_OFFER_OBS,
            merchant: {
              id: 'm-1',
              name: 'Alpha Mall',
              platform: 'shopee',
              is_official: true,
              risk_score: 5,
            },
          },
          {
            id: 'off-2',
            platform: 'lazada',
            url: 'https://www.lazada.vn/products/p-i102.html',
            price_current: 17_500_000,
            price_original: 21_500_000,
            availability: 'in_stock',
            last_crawled_at: NEWER_OFFER_OBS,
            merchant: {
              id: 'm-2',
              name: 'Beta Store',
              platform: 'lazada',
              is_official: false,
              risk_score: 20,
            },
          },
        ] as never,
      },
    ]);
    assert.equal(
      radarWithSourceObs.genuineDeals[0]?.observed_at,
      OLDER_OFFER_OBS
    );
    assert.equal(
      radarWithSourceObs.fakeSaleTraps[0]?.observed_at,
      NEWER_OFFER_OBS
    );
    assert.equal(
      radarWithSourceObs.priceSpreadLeaders[0]?.observed_at,
      NEWER_OFFER_OBS
    );
    assert.notEqual(radarWithSourceObs.generatedAt, NEWER_OFFER_OBS);
    assert.equal(extractRecordsFreshness(radarWithSourceObs), NEWER_OFFER_OBS);
  });

  test('/api/mcp emits bounded metrics and exposes X-Rate-Data-Freshness header', async () => {
    const captured: CapturedMetric[] = [];
    setTelemetryMetricSinkForTests((name, value, attributes) => {
      captured.push({ name, value, attributes });
    });

    try {
      // 1. Protocol ping -> freshness is "unknown", 2 metrics emitted.
      const pingRes = await handleMcpHttpPost(
        new Request('https://rate.vn/api/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': 'ClaudeBot/1.0 (+https://anthropic.com)',
            'x-forwarded-for': '198.51.100.71',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        })
      );
      assert.equal(pingRes.status, 200);
      assert.equal(
        pingRes.headers.get('x-rate-data-freshness'),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.match(
        pingRes.headers.get('access-control-expose-headers') ?? '',
        /X-Rate-Data-Freshness/
      );
      assert.equal(captured.length, 2);
      assert.deepEqual(captured[0]!.attributes, {
        method: 'ping',
        tool: 'none',
        client_group: 'claude',
        outcome: 'success',
      });

      // 2. tools/call search_verified_catalog -> freshness reflects product updated_at, 2 metrics emitted.
      captured.length = 0;
      const toolRes = await handleMcpHttpPost(
        new Request('https://rate.vn/api/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': 'ChatGPT-User/1.0',
            'x-forwarded-for': '198.51.100.72',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'search_verified_catalog',
              arguments: { category: 'smartphones', limit: 2 },
            },
          }),
        }),
        {
          readers: {
            nowIso: () => '2026-12-16T03:50:00.000Z',
            getCachedMasterProducts: async () =>
              [
                {
                  id: '11111111-1111-4111-8111-111111114158',
                  slug: 'apple-iphone-16-256gb',
                  name: 'Apple iPhone 16 256GB',
                  brand: 'Apple',
                  model: 'iPhone 16',
                  status: 'published',
                  rating_score: 4.7,
                  authentic_review_count: 18,
                  updated_at: '2026-12-15T18:30:00.000Z',
                  metadata: { category_slug: 'smartphones' },
                  specifications: { category_slug: 'smartphones' },
                  key_specs: {},
                },
              ] as never,
            getCachedMasterProductOffers: async () => [],
          } as never,
        }
      );
      assert.equal(toolRes.status, 200);
      assert.equal(
        toolRes.headers.get('x-rate-data-freshness'),
        '2026-12-15T18:30:00.000Z'
      );
      assert.equal(captured.length, 2);
      assert.equal(captured[0]!.name, MCP_CALLS_METRIC);
      assert.equal(captured[1]!.name, MCP_DURATION_METRIC);
      assert.deepEqual(captured[0]!.attributes, {
        method: 'tools/call',
        tool: 'search_verified_catalog',
        client_group: 'chatgpt',
        outcome: 'success',
      });

      // 3. tools/call get_genuine_deals -> freshness reflects underlying deal offer observed_at, not radar.generatedAt.
      captured.length = 0;
      const mcpDealsRes = await handleMcpHttpPost(
        new Request('https://rate.vn/api/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': 'Claude-User/1.0',
            'x-forwarded-for': '198.51.100.73',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: {
              name: 'get_genuine_deals',
              arguments: { category: 'smartphones', limit: 2 },
            },
          }),
        }),
        {
          readers: {
            nowIso: () => '2026-12-16T04:05:00.000Z',
            getCrossPlatformDealRadar: async () => ({
              generatedAt: '2026-12-16T04:05:00.000Z',
              categoryFilter: 'smartphones',
              platformFilter: 'all',
              totalClustersAnalyzed: 1,
              totalOffersAnalyzed: 2,
              totalMerchantsAnalyzed: 2,
              genuineDeals: [
                {
                  id: 'deal-iphone-16-shopee',
                  verdict: 'best_market_deal',
                  verdictBadgeVi: 'Gia Tot Nhat Hien Co',
                  productSlug: 'apple-iphone-16-256gb',
                  productName: 'Apple iPhone 16 256GB',
                  brand: 'Apple',
                  categorySlug: 'smartphones',
                  productHref: '/smartphones/apple-iphone-16-256gb',
                  imageUrl: null,
                  platform: 'shopee',
                  merchantId: 'dddddddd-4444-4444-8444-444444444158',
                  merchantName: 'Alpha Official Mall',
                  isOfficialMall: true,
                  merchantRiskScore: 5,
                  offerUrl: 'https://shopee.vn/product/88201679/41580001',
                  priceCurrent: 15_000_000,
                  priceOriginal: 16_000_000,
                  marketMedianPrice: 15_700_000,
                  marketMinPrice: 15_000_000,
                  marketMaxPrice: 16_400_000,
                  savingsVsMedianVnd: 700_000,
                  savingsVsMedianPct: 4.5,
                  marketOfferCount: 2,
                  claimedDiscountPct: 6,
                  fakeMarkupPct: 0,
                  jreviewsScore10: 9.2,
                  explanationVi: 'Deal',
                  observed_at: '2026-12-15T21:10:00.000Z',
                },
              ],
              fakeSaleTraps: [],
              priceSpreadLeaders: [],
            }),
          } as never,
        }
      );
      assert.equal(mcpDealsRes.status, 200);
      assert.equal(
        mcpDealsRes.headers.get('x-rate-data-freshness'),
        '2026-12-15T21:10:00.000Z'
      );
      assert.equal(captured.length, 2);
      assert.deepEqual(captured[0]!.attributes, {
        method: 'tools/call',
        tool: 'get_genuine_deals',
        client_group: 'claude',
        outcome: 'success',
      });

      // 4. GET/DELETE/PUT/PATCH /api/mcp 405 -> http_method_not_allowed + X-Rate-Data-Freshness: unknown.
      for (const method of ['GET', 'DELETE', 'PUT', 'PATCH'] as const) {
        captured.length = 0;
        const res405 = await mcpRoute[method](
          new NextRequest('https://rate.vn/api/mcp', {
            method,
            headers: { 'User-Agent': 'PerplexityBot/1.0' },
          })
        );
        assert.equal(res405.status, 405, `${method} /api/mcp status`);
        assert.equal(
          res405.headers.get('allow'),
          'POST, OPTIONS',
          `${method} /api/mcp Allow header`
        );
        assert.equal(
          res405.headers.get('x-rate-data-freshness'),
          DATA_FRESHNESS_UNKNOWN,
          `${method} /api/mcp X-Rate-Data-Freshness header`
        );
        assert.equal(captured.length, 2, `${method} /api/mcp metric count`);
        assert.deepEqual(
          captured[0]!.attributes,
          {
            method: 'http_method_not_allowed',
            tool: 'none',
            client_group: 'perplexity',
            outcome: 'client_error',
          },
          `${method} /api/mcp metric attributes`
        );
      }
    } finally {
      setTelemetryMetricSinkForTests(null);
    }
  });

  test('instrumented public read API routes emit bounded metrics and X-Rate-Data-Freshness', async () => {
    const originalFetch = globalThis.fetch;
    const originalSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const originalSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    const fixtureNowMs = Date.now();
    const FIXTURE_PRODUCT_UPDATED = new Date(
      fixtureNowMs - 2 * 86_400_000
    ).toISOString();
    const FIXTURE_OFFER_OBSERVED = new Date(
      fixtureNowMs - 3_600_000
    ).toISOString();
    const FIXTURE_OFFER_2_OBSERVED = new Date(
      fixtureNowMs - 2 * 3_600_000
    ).toISOString();
    const FIXTURE_MERCHANT_UPDATED = new Date(
      fixtureNowMs - 12 * 3_600_000
    ).toISOString();

    const phoneA = {
      id: 'aaaaaaaa-1111-4111-8111-111111114158',
      slug: 'phone-alpha-4158',
      name: 'Phone Alpha 4158',
      brand: 'Alpha',
      model: 'Alpha',
      status: 'published',
      category_id: 'cat-smartphones',
      rating_score: 4.6,
      user_rating_weighted: 4.6,
      average_rating: 4.6,
      expert_rating: null,
      total_reviews: 12,
      authentic_review_count: 12,
      min_price: 15_000_000,
      max_price: 16_000_000,
      merchant_count: 1,
      updated_at: FIXTURE_PRODUCT_UPDATED,
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'smartphones' },
      key_specs: {},
      images: [],
    };
    const phoneB = {
      ...phoneA,
      id: 'bbbbbbbb-2222-4222-8222-222222224158',
      slug: 'phone-beta-4158',
      name: 'Phone Beta 4158',
    };
    const offerRow = {
      id: 'cccccccc-3333-4333-8333-333333334158',
      cluster_id: phoneA.id,
      master_product_id: phoneA.id,
      merchant_id: 'dddddddd-4444-4444-8444-444444444158',
      merchant_name: 'Alpha Official Mall',
      merchant_is_official: true,
      threat_risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 5,
      platform: 'shopee',
      title: 'Phone Alpha 4158 Official',
      price: 15_000_000,
      original_price: 16_500_000,
      price_current: 15_000_000,
      price_original: 16_500_000,
      in_stock: true,
      stock: 10,
      availability: 'in_stock',
      rating_star: 4.9,
      rating_count: 50,
      url: 'https://shopee.vn/product/88201679/41580001',
      scraped_at: FIXTURE_OFFER_OBSERVED,
      last_crawled_at: FIXTURE_OFFER_OBSERVED,
      updated_at: FIXTURE_PRODUCT_UPDATED,
      merchants: {
        id: 'dddddddd-4444-4444-8444-444444444158',
        name: 'Alpha Official Mall',
        platform: 'shopee',
        platform_shop_id: '88201679',
        is_official: true,
        rating_star: 4.9,
        follower_count: 5000,
        location: 'TP.HCM',
        risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: { total_reviews: 12 },
        updated_at: FIXTURE_MERCHANT_UPDATED,
      },
    };
    const offerRow2 = {
      id: 'ffffffff-6666-4666-8666-666666664158',
      cluster_id: phoneA.id,
      master_product_id: phoneA.id,
      merchant_id: 'eeeeeeee-5555-4555-8555-555555554158',
      merchant_name: 'Beta Authorized Store',
      merchant_is_official: false,
      threat_risk_score: 15,
      dosafe_risk_score: 15,
      review_risk_score: 15,
      platform: 'lazada',
      title: 'Phone Alpha 4158 Lazada',
      price: 16_400_000,
      original_price: 19_200_000,
      price_current: 16_400_000,
      price_original: 19_200_000,
      in_stock: true,
      stock: 6,
      availability: 'in_stock',
      rating_star: 4.8,
      rating_count: 22,
      url: 'https://www.lazada.vn/products/phone-alpha-4158-i41580002.html',
      scraped_at: FIXTURE_OFFER_2_OBSERVED,
      last_crawled_at: FIXTURE_OFFER_2_OBSERVED,
      updated_at: FIXTURE_PRODUCT_UPDATED,
      merchants: {
        id: 'eeeeeeee-5555-4555-8555-555555554158',
        name: 'Beta Authorized Store',
        platform: 'lazada',
        platform_shop_id: '99104158',
        is_official: false,
        rating_star: 4.8,
        follower_count: 1800,
        location: 'Ha Noi',
        risk_score: 15,
        review_risk_score: 15,
        review_risk_breakdown: { total_reviews: 8 },
        updated_at: FIXTURE_MERCHANT_UPDATED,
      },
    };
    const merchantRow = {
      id: 'dddddddd-4444-4444-8444-444444444158',
      platform: 'shopee',
      platform_shop_id: '88201679',
      name: 'Alpha Official Mall',
      slug: 'alpha-official-mall-4158',
      url: 'https://shopee.vn/alpha-official-mall',
      is_official: true,
      rating_star: 4.9,
      follower_count: 5000,
      location: 'TP.HCM',
      risk_score: 5,
      dosafe_risk_score: 5,
      review_risk_score: 5,
      trust_score: 95,
      product_count: 8,
      min_price: 15_000_000,
      max_price: 16_000_000,
      review_risk_breakdown: { total_reviews: 12 },
      updated_at: FIXTURE_MERCHANT_UPDATED,
    };

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub-4158.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-4158-key';
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const reqHeaders = new Headers(init?.headers);
      const accept = reqHeaders.get('accept') ?? '';
      const isSingle = accept.includes('application/vnd.pgrst.object+json');
      const rangeHeader = reqHeaders.get('range') ?? '';
      const rangeMatch = /^(\d+)-/.exec(rangeHeader);
      const offset =
        Number(url.searchParams.get('offset') ?? 0) ||
        (rangeMatch ? Number(rangeMatch[1]) : 0);

      if (url.pathname === '/rest/v1/categories') {
        const categories = [
          {
            id: 'cat-smartphones',
            slug: 'smartphones',
            name: 'Smartphones',
          },
          {
            id: 'cat-laptops',
            slug: 'laptops',
            name: 'Laptops',
          },
        ];
        const slugParam = url.searchParams.get('slug') ?? '';
        const matched = slugParam.startsWith('eq.')
          ? categories.filter((c) => c.slug === slugParam.slice(3))
          : categories;
        return jsonStubResponse(
          200,
          isSingle ? (matched[0] ?? null) : offset > 0 ? [] : matched,
          matched.length
        );
      }
      if (url.pathname === '/rest/v1/master_products') {
        const slugParam = url.searchParams.get('slug') ?? '';
        const idParam = url.searchParams.get('id') ?? '';
        const catIdParam = url.searchParams.get('category_id') ?? '';
        let rows = [phoneA, phoneB];
        if (catIdParam && catIdParam !== 'eq.cat-smartphones') {
          rows = [];
        } else if (
          slugParam.startsWith('eq.phone-alpha-4158') ||
          idParam === `eq.${phoneA.id}`
        ) {
          rows = [phoneA];
        } else if (
          slugParam.startsWith('eq.phone-beta-4158') ||
          idParam === `eq.${phoneB.id}`
        ) {
          rows = [phoneB];
        }
        return jsonStubResponse(
          200,
          isSingle ? (rows[0] ?? null) : offset > 0 ? [] : rows,
          rows.length
        );
      }
      if (
        url.pathname === '/rest/v1/products' ||
        url.pathname === '/rest/v1/v_products_with_merchant_trust'
      ) {
        const platformParam = url.searchParams.get('platform') ?? '';
        let offers = [offerRow, offerRow2];
        if (platformParam === 'eq.shopee') {
          offers = [offerRow];
        } else if (platformParam === 'eq.lazada') {
          offers = [offerRow2];
        }
        return jsonStubResponse(
          200,
          isSingle ? (offers[0] ?? null) : offset > 0 ? [] : offers,
          offers.length
        );
      }
      if (
        url.pathname === '/rest/v1/merchants' ||
        url.pathname === '/rest/v1/merchants_public_safe' ||
        url.pathname === '/rest/v1/rpc/get_merchants_directory_summary'
      ) {
        return jsonStubResponse(
          200,
          isSingle ? merchantRow : offset > 0 ? [] : [merchantRow],
          1
        );
      }
      if (url.pathname === '/rest/v1/rpc/search_master_products') {
        let rpcCategoryId: string | null = null;
        if (typeof init?.body === 'string' && init.body.length > 0) {
          try {
            const parsed = JSON.parse(init.body) as {
              p_category_id?: string | null;
            };
            rpcCategoryId = parsed.p_category_id ?? null;
          } catch {
            rpcCategoryId = null;
          }
        }
        const rpcRows =
          rpcCategoryId && rpcCategoryId !== 'cat-smartphones' ? [] : [phoneA];
        return jsonStubResponse(200, offset > 0 ? [] : rpcRows, rpcRows.length);
      }
      return jsonStubResponse(200, isSingle ? null : [], 0);
    }) as typeof globalThis.fetch;

    const captured: CapturedMetric[] = [];
    setTelemetryMetricSinkForTests((name, value, attributes) => {
      captured.push({ name, value, attributes });
    });

    try {
      const productsRoute = await import('@/app/api/v1/rate/products/route');
      const dealsRoute = await import('@/app/api/v1/rate/deals/route');
      const compareRoute = await import('@/app/api/v1/rate/compare/route');
      const inspectRoute = await import('@/app/api/v1/rate/inspect/route');
      const merchantsRoute = await import('@/app/api/v1/rate/merchants/route');

      // 1. /api/v1/rate/products
      captured.length = 0;
      const prodRes = await productsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/products?category=smartphones&limit=2',
          {
            headers: {
              'User-Agent': 'ChatGPT-User/1.0',
              'x-forwarded-for': '198.51.100.81',
            },
          }
        )
      );
      assert.equal(prodRes.status, 200);
      assert.equal(
        prodRes.headers.get(DATA_FRESHNESS_HEADER),
        FIXTURE_OFFER_OBSERVED
      );
      assert.match(
        prodRes.headers.get('access-control-expose-headers') ?? '',
        /X-Rate-Data-Freshness/
      );
      assert.equal(captured.length, 2);
      assert.deepEqual(captured[0]!.attributes, {
        endpoint: '/api/v1/rate/products',
        client_group: 'chatgpt',
        outcome: 'success',
      });

      // 2. /api/v1/rate/deals (real offer freshness selected over generatedAt; empty radar -> 'unknown')
      captured.length = 0;
      const dealsRes = await dealsRoute.GET(
        new Request('https://rate.vn/api/v1/rate/deals?category=smartphones', {
          headers: { 'User-Agent': 'Google-Extended/1.0' },
        })
      );
      assert.equal(dealsRes.status, 200);
      const dealsBody = (await dealsRes.json()) as {
        ok: boolean;
        data: { generatedAt: string; genuineDeals: unknown[] };
      };
      assert.equal(dealsBody.ok, true);
      assert.ok(dealsBody.data.genuineDeals.length >= 1);
      const dealsFreshness = dealsRes.headers.get(DATA_FRESHNESS_HEADER);
      assert.equal(
        dealsFreshness,
        FIXTURE_OFFER_OBSERVED,
        'deals freshness must match newest underlying offer observation, not generatedAt'
      );
      assert.notEqual(dealsFreshness, dealsBody.data.generatedAt);
      assert.match(
        dealsRes.headers.get('access-control-expose-headers') ?? '',
        /X-Rate-Data-Freshness/
      );
      assert.equal(captured.length, 2);
      assert.deepEqual(captured[0]!.attributes, {
        endpoint: '/api/v1/rate/deals',
        client_group: 'gemini',
        outcome: 'success',
      });

      captured.length = 0;
      const emptyDealsRes = await dealsRoute.GET(
        new Request('https://rate.vn/api/v1/rate/deals?category=laptops', {
          headers: { 'User-Agent': 'Google-Extended/1.0' },
        })
      );
      assert.equal(emptyDealsRes.status, 200);
      const emptyDealsBody = (await emptyDealsRes.json()) as {
        ok: boolean;
        data: { generatedAt: string; genuineDeals: unknown[] };
      };
      assert.equal(emptyDealsBody.data.genuineDeals.length, 0);
      assert.ok(
        parseValidIsoTimestampMs(emptyDealsBody.data.generatedAt) !== null
      );
      assert.equal(
        emptyDealsRes.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN,
        'empty deal radar with fresh generatedAt must report X-Rate-Data-Freshness: unknown'
      );
      assert.equal(captured.length, 2);

      // 3. /api/v1/rate/compare (200 + 400 missing slugs)
      captured.length = 0;
      const cmpRes = await compareRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/compare?slugs=phone-alpha-4158,phone-beta-4158',
          {
            headers: { 'User-Agent': 'Perplexity-User/1.0' },
          }
        )
      );
      assert.equal(cmpRes.status, 200);
      assert.equal(
        cmpRes.headers.get(DATA_FRESHNESS_HEADER),
        FIXTURE_OFFER_OBSERVED
      );
      assert.equal(captured.length, 2);
      assert.deepEqual(captured[0]!.attributes, {
        endpoint: '/api/v1/rate/compare',
        client_group: 'perplexity',
        outcome: 'success',
      });

      captured.length = 0;
      const cmp400 = await compareRoute.GET(
        new NextRequest('https://rate.vn/api/v1/rate/compare', {
          headers: { 'User-Agent': 'curl/8.7.1' },
        })
      );
      assert.equal(cmp400.status, 400);
      assert.equal(
        cmp400.headers.get(DATA_FRESHNESS_HEADER),
        DATA_FRESHNESS_UNKNOWN
      );
      assert.equal(captured.length, 2);
      assert.deepEqual(captured[0]!.attributes, {
        endpoint: '/api/v1/rate/compare',
        client_group: 'bot',
        outcome: 'client_error',
      });

      // 4. /api/v1/rate/inspect
      captured.length = 0;
      const inspectRes = await inspectRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/inspect?url=https%3A%2F%2Fshopee.vn%2Fproduct%2F88201679%2F41580001',
          {
            headers: {
              'User-Agent': 'Cursor/0.49.6',
              'x-forwarded-for': '198.51.100.82',
            },
          }
        )
      );
      assert.equal(inspectRes.status, 200);
      assert.equal(
        inspectRes.headers.get(DATA_FRESHNESS_HEADER),
        FIXTURE_OFFER_OBSERVED
      );
      assert.match(
        inspectRes.headers.get('access-control-expose-headers') ?? '',
        /X-Rate-Data-Freshness/
      );
      assert.equal(captured.length, 2);
      assert.deepEqual(captured[0]!.attributes, {
        endpoint: '/api/v1/rate/inspect',
        client_group: 'mcp-client',
        outcome: 'success',
      });

      // 5. /api/v1/rate/merchants
      captured.length = 0;
      const merchantsRes = await merchantsRoute.GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/merchants?platform=shopee',
          {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            },
          }
        )
      );
      assert.equal(merchantsRes.status, 200);
      const merchantsFreshness = merchantsRes.headers.get(
        DATA_FRESHNESS_HEADER
      );
      assert.ok(
        merchantsFreshness === FIXTURE_MERCHANT_UPDATED ||
          merchantsFreshness === DATA_FRESHNESS_UNKNOWN
      );
      assert.match(
        merchantsRes.headers.get('access-control-expose-headers') ?? '',
        /X-Rate-Data-Freshness/
      );
      assert.equal(captured.length, 2);
      assert.deepEqual(captured[0]!.attributes, {
        endpoint: '/api/v1/rate/merchants',
        client_group: 'browser',
        outcome: 'success',
      });
    } finally {
      setTelemetryMetricSinkForTests(null);
      globalThis.fetch = originalFetch;
      if (originalSupabaseUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = originalSupabaseUrl;
      }
      if (originalSupabaseAnonKey === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = originalSupabaseAnonKey;
      }
    }
  });

  test('/developers renders Commercial Data API & Freshness SLA (Early Access) across vi, en, and cs with zero guardrail violations', () => {
    const pageSrc = fs.readFileSync(
      path.join(webRoot, 'src/app/[locale]/developers/page.tsx'),
      'utf8'
    );

    assert.ok(
      pageSrc.includes('id="commercial-api"'),
      'developers/page.tsx must include #commercial-api section'
    );
    assert.ok(
      pageSrc.includes(
        'mailto:security@rate.vn?subject=Rate%20Commercial%20Data%20API%20Early%20Access'
      ),
      'developers/page.tsx must include official Rate Early Access mailto CTA'
    );
    assert.ok(
      pageSrc.includes('<IntentLink href="/contact-us">'),
      'developers/page.tsx must link partnership channels via IntentLink'
    );

    const commercialKeys = [
      'commercialBadge',
      'commercialTitle',
      'commercialSubtitle',
      'commercialFreeBadge',
      'commercialFreePrice',
      'commercialFreeTitle',
      'commercialFreeDesc',
      'commercialFreePoint1',
      'commercialFreePoint2',
      'commercialFreePoint3',
      'commercialFreePoint4',
      'commercialFreeCta',
      'commercialProBadge',
      'commercialProPrice',
      'commercialProTitle',
      'commercialProDesc',
      'commercialProPoint1',
      'commercialProPoint2',
      'commercialProPoint3',
      'commercialProPoint4',
      'commercialProCtaEmail',
      'commercialProCtaContact',
    ] as const;

    for (const key of commercialKeys) {
      assert.ok(
        pageSrc.includes(`t('${key}')`),
        `developers/page.tsx must render localized key ${key}`
      );
    }

    const catalogs = Object.fromEntries(
      (['vi', 'en'] as const).map((locale) => [
        locale,
        JSON.parse(
          fs.readFileSync(path.join(webRoot, `locales/${locale}.json`), 'utf8')
        ) as Record<string, Record<string, unknown>>,
      ])
    );

    for (const locale of ['vi', 'en'] as const) {
      const dev = catalogs[locale]!.developers!;
      for (const key of commercialKeys) {
        const val = dev[key];
        assert.ok(
          typeof val === 'string' && val.trim().length > 0,
          `${locale}.developers.${key} must be a non-empty string`
        );
        assert.equal(
          /[\u2013\u2014]/.test(val),
          false,
          `${locale}.developers.${key} must not contain em-dashes or en-dashes`
        );
        assert.equal(
          /\/10\b|thang\s*10|jreviews/i.test(val),
          false,
          `${locale}.developers.${key} must respect 5-star and plain-wording rules`
        );
      }

      assert.ok(
        String(dev.commercialFreePoint3).includes('X-Rate-Data-Freshness') &&
          String(dev.commercialProPoint3).includes('X-Rate-Data-Freshness'),
        `${locale}.developers commercial comparison must document X-Rate-Data-Freshness`
      );
    }

    // Verify prose localization (not left in English on vi).
    for (const locale of ['vi'] as const) {
      for (const proseKey of [
        'commercialBadge',
        'commercialSubtitle',
        'commercialFreeBadge',
        'commercialFreeTitle',
        'commercialFreeDesc',
        'commercialFreeCta',
        'commercialProDesc',
        'commercialProCtaEmail',
        'commercialProCtaContact',
      ] as const) {
        assert.notEqual(
          catalogs[locale]!.developers![proseKey],
          catalogs.en!.developers![proseKey],
          `${locale}.developers.${proseKey} must be localized`
        );
      }
    }
  });
});

describe('Shared timer and freshness helpers (DOS/Rate#6195)', () => {
  test('startMonotonicTimer prefers performance.now, clamps negative deltas, and falls back to Date.now', () => {
    const origPerfDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      'performance'
    );
    const origDateNow = Date.now;

    try {
      let perfSamples = [100, 142.5];
      Object.defineProperty(globalThis, 'performance', {
        configurable: true,
        writable: true,
        value: {
          now: () => perfSamples.shift() ?? 200,
        },
      });
      const elapsed = startMonotonicTimer();
      assert.equal(elapsed(), 42.5);

      // Negative delta clamps to +0 (never -0).
      perfSamples = [500, 490];
      const clampedElapsed = startMonotonicTimer();
      const clampedValue = clampedElapsed();
      assert.equal(Object.is(clampedValue, 0), true);

      // Falls back to Date.now when performance.now throws.
      Object.defineProperty(globalThis, 'performance', {
        configurable: true,
        writable: true,
        value: {
          now: () => {
            throw new Error('clock failure');
          },
        },
      });
      const dateSamples = [1000, 1075];
      Date.now = () => dateSamples.shift() ?? 1100;
      const fallbackElapsed = startMonotonicTimer();
      assert.equal(fallbackElapsed(), 75);

      // Returns +0 when both clocks throw.
      Date.now = () => {
        throw new Error('date failure');
      };
      const brokenElapsed = startMonotonicTimer();
      assert.equal(Object.is(brokenElapsed(), 0), true);
    } finally {
      Date.now = origDateNow;
      if (origPerfDesc) {
        Object.defineProperty(globalThis, 'performance', origPerfDesc);
      } else {
        delete (globalThis as { performance?: unknown }).performance;
      }
    }
  });

  test('safeExtractRecordsFreshness supports chunked scanning beyond 200 records', () => {
    const olderIso = '2026-10-01T00:00:00.000Z';
    const newestIso = '2026-12-20T12:34:56.000Z';
    const records: Array<{ updated_at: string }> = [];
    for (let i = 0; i < 450; i += 1) {
      records.push({ updated_at: i === 420 ? newestIso : olderIso });
    }

    // Without chunked mode, extractRecordsFreshness caps at the first 200 records.
    assert.equal(safeExtractRecordsFreshness(records), olderIso);
    // With chunked mode, scans every 200-record slice and finds index 420.
    assert.equal(
      safeExtractRecordsFreshness(records, undefined, { chunked: true }),
      newestIso
    );

    // Empty array still evaluates offersByMasterId when provided.
    const offerIso = '2026-12-21T01:02:03.000Z';
    const offersMap = new Map([['master-1', [{ observed_at: offerIso }]]]);
    assert.equal(
      safeExtractRecordsFreshness([], offersMap, { chunked: true }),
      offerIso
    );
    assert.equal(
      safeExtractRecordsFreshness([], undefined, { chunked: true }),
      DATA_FRESHNESS_UNKNOWN
    );

    // Hostile getter safely degrades to unknown.
    const hostile = new Proxy([], {
      get(target, prop) {
        if (prop === 'length') throw new Error('length boom');
        return Reflect.get(target, prop);
      },
    });
    assert.equal(
      safeExtractRecordsFreshness(hostile, undefined, { chunked: true }),
      DATA_FRESHNESS_UNKNOWN
    );
  });

  test('safeExtractComboCartFreshness prefers selected allocations and filters case-insensitive unsafe keys', () => {
    const allocIso = '2026-12-22T08:00:00.000Z';
    const masterIso = '2026-11-15T00:00:00.000Z';
    const poisonedIso = '2099-01-01T00:00:00.000Z';

    const selectedResult = {
      data: {
        singleStoreBest: {
          allocations: [
            { itemSlug: 'Alpha-Phone', offerId: 'offer-1' },
            { itemSlug: 'Constructor', offerId: 'offer-2' },
            { itemSlug: 'beta-phone', offerId: 'PROTOTYPE' },
          ],
        },
        alternatives: [
          {
            allocations: [{ itemSlug: 'gamma-phone', offerId: 'offer-3' }],
          },
        ],
      },
      offerObservedAtByAllocationKey: {
        'alpha-phone::offer-1': allocIso,
        'constructor::offer-2': poisonedIso,
        'beta-phone::PROTOTYPE': poisonedIso,
        'gamma-phone::offer-3': '2026-12-20T00:00:00.000Z',
      },
      masterUpdatedAtById: {
        'm-1': poisonedIso,
      },
    };
    assert.equal(safeExtractComboCartFreshness(selectedResult), allocIso);

    // Fallback to masterUpdatedAtById ignores case-insensitive unsafe keys.
    const fallbackMasterMap: Record<string, string> = {};
    Object.defineProperty(fallbackMasterMap, 'Constructor', {
      enumerable: true,
      value: poisonedIso,
    });
    Object.defineProperty(fallbackMasterMap, '__PROTO__', {
      enumerable: true,
      value: poisonedIso,
    });
    Object.defineProperty(fallbackMasterMap, 'PROTOTYPE', {
      enumerable: true,
      value: poisonedIso,
    });
    fallbackMasterMap['m-safe'] = masterIso;

    assert.equal(
      safeExtractComboCartFreshness({
        data: {},
        offerObservedAtByAllocationKey: {},
        masterUpdatedAtById: fallbackMasterMap,
      }),
      masterIso
    );

    // Non-plain inputs degrade safely.
    assert.equal(safeExtractComboCartFreshness(null), DATA_FRESHNESS_UNKNOWN);
    assert.equal(safeExtractComboCartFreshness([]), DATA_FRESHNESS_UNKNOWN);
  });

  test('safeFilterPlausibleCurrentOffers guards throwing getters, applies deps, and bounds output', () => {
    interface TestOffer {
      availability?: string;
      observed_at?: string;
      platform?: string;
      title?: string;
      price_current?: number;
    }

    const throwingOffer: TestOffer = {
      availability: 'in_stock',
      observed_at: '2026-12-20T00:00:00.000Z',
      platform: 'shopee',
      title: 'Throwing Offer',
    };
    Object.defineProperty(throwingOffer, 'price_current', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });

    const usedOffer: TestOffer = {
      availability: 'in_stock',
      observed_at: '2026-12-20T00:00:00.000Z',
      platform: 'shopee',
      title: 'Used Phone',
      price_current: 10_000_000,
    };
    const outOfStockOffer: TestOffer = {
      availability: 'out_of_stock',
      observed_at: '2026-12-20T00:00:00.000Z',
      platform: 'shopee',
      title: 'OOS Phone',
      price_current: 15_000_000,
    };
    const goodOffer1: TestOffer = {
      availability: 'in_stock',
      observed_at: '2026-12-20T00:00:00.000Z',
      platform: 'shopee',
      title: 'New Phone 1',
      price_current: 15_000_000,
    };
    const goodOffer2: TestOffer = {
      availability: 'in_stock',
      observed_at: '2026-12-21T00:00:00.000Z',
      platform: 'tiki',
      title: 'New Phone 2',
      price_current: 16_000_000,
    };

    const sparseInput: Array<TestOffer | undefined> = [];
    sparseInput[0] = throwingOffer;
    sparseInput[2] = usedOffer;
    sparseInput[4] = outOfStockOffer;
    sparseInput[6] = goodOffer1;
    sparseInput[8] = goodOffer2;

    const filtered = safeFilterPlausibleCurrentOffers<TestOffer>(sparseInput, {
      isOfferCurrent: (offer) => offer.availability === 'in_stock',
      isOfferNonNew: (offer) =>
        typeof offer.title === 'string' && offer.title.includes('Used'),
      plausibleOffers: (offers) =>
        offers.filter((o) => (o.price_current ?? 0) >= 12_000_000),
      maxOffers: 10,
    });
    assert.deepEqual(filtered, [goodOffer1, goodOffer2]);

    // Bounded maxOffers caps scanned input before filtering.
    const capped = safeFilterPlausibleCurrentOffers<TestOffer>(
      [goodOffer1, goodOffer2],
      {
        isOfferCurrent: () => true,
        isOfferNonNew: () => false,
        plausibleOffers: (offers) => offers,
        maxOffers: 1,
      }
    );
    assert.deepEqual(capped, [goodOffer1]);

    // Throwing plausibleOffers returns [] instead of throwing.
    const thrown = safeFilterPlausibleCurrentOffers<TestOffer>([goodOffer1], {
      isOfferCurrent: () => true,
      isOfferNonNew: () => false,
      plausibleOffers: () => {
        throw new Error('plausible boom');
      },
    });
    assert.deepEqual(thrown, []);
  });
});

describe('Full offersByMasterId Map freshness scanning (DOS/Rate#6228)', () => {
  test('scans beyond 64 offers in a single product group including sparse arrays', () => {
    const olderIso = '2026-10-01T00:00:00.000Z';
    const newestIso = '2026-12-27T18:45:00.000Z';

    const offers: Array<{ observed_at: string }> = [];
    for (let i = 0; i < 90; i += 1) {
      offers.push({ observed_at: i === 75 ? newestIso : olderIso });
    }
    const offersMap = new Map([['master-1', offers]]);

    assert.equal(extractRecordsFreshness([], offersMap), newestIso);
    assert.equal(safeExtractRecordsFreshness([], offersMap), newestIso);
    assert.equal(
      safeExtractRecordsFreshness([], offersMap, { chunked: true }),
      newestIso
    );

    // Sparse array past index 64 must never touch holes and still find index 80.
    const sparseOffers = new Array<{ price_observed_at: string }>(120);
    sparseOffers[2] = { price_observed_at: olderIso };
    sparseOffers[80] = { price_observed_at: newestIso };
    const sparseProxy = new Proxy(sparseOffers, {
      get(target, prop, receiver) {
        if (
          typeof prop === 'string' &&
          /^\d+$/.test(prop) &&
          !Object.hasOwn(target, prop)
        ) {
          throw new Error(`Sparse hole accessed at index ${prop}`);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.equal(
      safeExtractRecordsFreshness([], new Map([['m-sparse', sparseProxy]]), {
        chunked: true,
      }),
      newestIso
    );
  });

  test('scans beyond 200 groups, 600 total offers, and 1024 timestamp candidates', () => {
    const olderIso = '2026-10-01T00:00:00.000Z';
    const newestIso = '2026-12-28T09:15:30.000Z';

    const offersMap = new Map<string, Array<Record<string, string>>>();
    const recordList: Array<{ updated_at: string }> = [];
    // 250 groups * 3 offers = 750 offers; 5 timestamp keys each = 3,750 candidates (> 1024).
    for (let g = 0; g < 250; g += 1) {
      recordList.push({ updated_at: olderIso });
      const groupOffers: Array<Record<string, string>> = [];
      for (let o = 0; o < 3; o += 1) {
        const isNewest = g === 249 && o === 2;
        groupOffers.push({
          price_observed_at: olderIso,
          observed_at: olderIso,
          last_crawled_at: olderIso,
          updated_at: olderIso,
          review_risk_updated_at: isNewest ? newestIso : olderIso,
        });
      }
      offersMap.set(`master-${g}`, groupOffers);
    }

    assert.equal(extractRecordsFreshness([], offersMap), newestIso);
    assert.equal(safeExtractRecordsFreshness([], offersMap), newestIso);
    assert.equal(
      safeExtractRecordsFreshness(recordList, offersMap, { chunked: true }),
      newestIso
    );
    assert.equal(safeExtractRecordsFreshness(recordList, offersMap), newestIso);
  });

  test('preserves fail-open behavior, prototype safety, and DEFAULT_MAX_FRESHNESS_OFFERS bound', () => {
    const recordIso = '2026-11-10T00:00:00.000Z';
    const offerIso = '2026-12-10T00:00:00.000Z';
    const poisonedIso = '2099-01-01T00:00:00.000Z';

    // Hostile values() getter falls back to valid record timestamp or unknown.
    const hostileGetterMap = {};
    Object.defineProperty(hostileGetterMap, 'values', {
      enumerable: true,
      get() {
        throw new Error('values getter boom');
      },
    });
    assert.equal(
      extractRecordsFreshness([{ updated_at: recordIso }], hostileGetterMap),
      recordIso
    );
    assert.equal(
      extractRecordsFreshness([], hostileGetterMap),
      DATA_FRESHNESS_UNKNOWN
    );

    // Mid-iteration throw preserves timestamps already scanned before the throw.
    const partialThrowingMap = {
      *values() {
        yield [{ observed_at: offerIso }];
        throw new Error('iterator boom');
      },
    };
    assert.equal(
      extractRecordsFreshness([{ updated_at: recordIso }], partialThrowingMap),
      offerIso
    );

    // Array passed as offersByMasterId is ignored safely.
    assert.equal(
      extractRecordsFreshness([], [[{ observed_at: poisonedIso }]]),
      DATA_FRESHNESS_UNKNOWN
    );

    // Non-plain offers, throwing offer getters, and inherited prototype timestamps are ignored.
    const inheritedOffer = Object.create({
      observed_at: poisonedIso,
    }) as Record<string, unknown>;
    const throwingOffer: Record<string, unknown> = {};
    Object.defineProperty(throwingOffer, 'observed_at', {
      enumerable: true,
      get() {
        throw new Error('offer getter boom');
      },
    });
    const safeOffer = { observed_at: offerIso };
    assert.equal(
      extractRecordsFreshness(
        [],
        new Map([
          ['m-1', [null, 'bad', inheritedOffer, throwingOffer, safeOffer]],
        ])
      ),
      offerIso
    );

    // Total visited offer entries are bounded by DEFAULT_MAX_FRESHNESS_OFFERS.
    const fillerCount = DEFAULT_MAX_FRESHNESS_OFFERS;
    const boundedOffers: Array<{ observed_at: string } | null> = new Array(
      fillerCount + 1
    ).fill(null);
    boundedOffers[fillerCount] = { observed_at: poisonedIso };
    assert.equal(
      extractRecordsFreshness([], new Map([['m-bound', boundedOffers]])),
      DATA_FRESHNESS_UNKNOWN
    );

    // First entry after a hostile group whose length getter throws is still scanned.
    const badGroup = new Proxy([], {
      get(target, prop) {
        if (prop === 'length') throw new Error('length boom');
        return Reflect.get(target, prop);
      },
    });
    assert.equal(
      extractRecordsFreshness(
        [],
        new Map<string, unknown>([
          ['m-bad', badGroup],
          ['m-good', [{ observed_at: offerIso }]],
        ])
      ),
      offerIso
    );
  });
});

describe('Created/edited/seller-reply freshness scanning (DOS/Rate#6244)', () => {
  test('prefers seller_reply_at when newer than created_at, edited_at, and updated_at', () => {
    const createdIso = '2026-10-01T00:00:00.000Z';
    const editedIso = '2026-11-01T00:00:00.000Z';
    const updatedIso = '2026-11-15T00:00:00.000Z';
    const replyIso = '2026-12-28T15:30:45.000Z';

    assert.equal(
      safeExtractCreatedRecordsFreshness([
        {
          created_at: createdIso,
          edited_at: editedIso,
          updated_at: updatedIso,
          seller_reply_at: replyIso,
        },
      ]),
      replyIso
    );

    assert.equal(
      safeExtractCreatedRecordsFreshness({
        created_at: createdIso,
        edited_at: editedIso,
        seller_reply_at: replyIso,
      }),
      replyIso
    );
  });

  test('scans beyond 500 records and 1,024 timestamp candidates without truncation', () => {
    const olderIso = '2026-10-01T00:00:00.000Z';
    const newestReplyIso = '2026-12-28T19:00:00.000Z';
    const newestCreatedIso = '2026-12-28T19:10:00.000Z';
    const newestEditedIso = '2026-12-28T19:20:00.000Z';

    // 600 records * 3 timestamp fields = 1,800 candidates (> 1,024).
    const makeRecords = (
      override: Record<string, string>
    ): Array<Record<string, string>> => {
      const list: Array<Record<string, string>> = [];
      for (let i = 0; i < 600; i += 1) {
        list.push(
          i === 599
            ? {
                created_at: olderIso,
                edited_at: olderIso,
                seller_reply_at: olderIso,
                ...override,
              }
            : {
                created_at: olderIso,
                edited_at: olderIso,
                seller_reply_at: olderIso,
              }
        );
      }
      return list;
    };

    assert.equal(
      safeExtractCreatedRecordsFreshness(
        makeRecords({ seller_reply_at: newestReplyIso })
      ),
      newestReplyIso
    );
    assert.equal(
      safeExtractCreatedRecordsFreshness(
        makeRecords({ created_at: newestCreatedIso })
      ),
      newestCreatedIso
    );
    assert.equal(
      safeExtractCreatedRecordsFreshness(
        makeRecords({ edited_at: newestEditedIso })
      ),
      newestEditedIso
    );
  });

  test('skips sparse array holes and handles large sparse arrays safely', () => {
    const olderIso = '2026-10-01T00:00:00.000Z';
    const newestIso = '2026-12-28T20:00:00.000Z';

    const sparse = new Array<Record<string, string>>(1_000_000);
    sparse[10] = { created_at: olderIso };
    sparse[999_999] = { seller_reply_at: newestIso };

    const sparseProxy = new Proxy(sparse, {
      get(target, prop, receiver) {
        if (
          typeof prop === 'string' &&
          /^\d+$/.test(prop) &&
          !Object.hasOwn(target, prop)
        ) {
          throw new Error(`Sparse hole accessed at index ${prop}`);
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    assert.equal(safeExtractCreatedRecordsFreshness(sparseProxy), newestIso);
  });

  test('preserves fail-open behavior and ignores inherited or invalid seller_reply_at', () => {
    const validCreatedIso = '2026-11-20T00:00:00.000Z';
    const poisonedIso = '2099-01-01T00:00:00.000Z';

    const inheritedReply = Object.create({
      seller_reply_at: poisonedIso,
    }) as Record<string, unknown>;
    inheritedReply.created_at = validCreatedIso;
    assert.equal(
      safeExtractCreatedRecordsFreshness([inheritedReply]),
      DATA_FRESHNESS_UNKNOWN
    );

    const origProtoDesc = Object.getOwnPropertyDescriptor(
      Object.prototype,
      'seller_reply_at'
    );
    Object.defineProperty(Object.prototype, 'seller_reply_at', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: poisonedIso,
    });
    try {
      assert.equal(
        safeExtractCreatedRecordsFreshness([{ created_at: validCreatedIso }]),
        validCreatedIso
      );
    } finally {
      if (origProtoDesc) {
        Object.defineProperty(
          Object.prototype,
          'seller_reply_at',
          origProtoDesc
        );
      } else {
        delete (Object.prototype as Record<string, unknown>).seller_reply_at;
      }
    }

    const throwingReply: Record<string, unknown> = {
      created_at: validCreatedIso,
    };
    Object.defineProperty(throwingReply, 'seller_reply_at', {
      enumerable: true,
      get() {
        throw new Error('reply getter boom');
      },
    });

    assert.equal(
      safeExtractCreatedRecordsFreshness([
        null,
        'bad',
        inheritedReply,
        throwingReply,
        { seller_reply_at: 'not-a-timestamp' },
      ]),
      validCreatedIso
    );

    const hostileLength = new Proxy([], {
      get(target, prop) {
        if (prop === 'length') throw new Error('length boom');
        return Reflect.get(target, prop);
      },
    });
    assert.equal(
      safeExtractCreatedRecordsFreshness(hostileLength),
      DATA_FRESHNESS_UNKNOWN
    );
  });
});

describe('Flat offer freshness scanning (DOS/Rate#6261)', () => {
  test('never probes nested-array keys on offers inside offersByMasterId while resolving newest flat timestamp', () => {
    const nestedArrayKeys = new Set([
      'variants',
      'genuineDeals',
      'fakeSaleTraps',
      'priceSpreadLeaders',
    ]);
    const olderIso = '2026-11-01T10:00:00.000Z';
    const newestIso = '2026-12-28T18:30:00.000Z';
    const nestedIso = '2099-01-01T00:00:00.000Z';
    const accessedNestedKeys: string[] = [];

    const createGuardedOffer = (base: Record<string, unknown>) =>
      new Proxy(base, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && nestedArrayKeys.has(prop)) {
            accessedNestedKeys.push(`get:${prop}`);
          }
          return Reflect.get(target, prop, receiver);
        },
        getOwnPropertyDescriptor(target, prop) {
          if (typeof prop === 'string' && nestedArrayKeys.has(prop)) {
            accessedNestedKeys.push(`gopd:${prop}`);
          }
          return Reflect.getOwnPropertyDescriptor(target, prop);
        },
        has(target, prop) {
          if (typeof prop === 'string' && nestedArrayKeys.has(prop)) {
            accessedNestedKeys.push(`has:${prop}`);
          }
          return Reflect.has(target, prop);
        },
      });

    const offerWithOwnNestedGetters: Record<string, unknown> = {
      observed_at: olderIso,
    };
    for (const key of nestedArrayKeys) {
      Object.defineProperty(offerWithOwnNestedGetters, key, {
        enumerable: true,
        get() {
          accessedNestedKeys.push(`getter:${key}`);
          return [{ observed_at: nestedIso }];
        },
      });
    }

    const plainOfferWithoutNestedKeys = createGuardedOffer({
      price_observed_at: olderIso,
      last_crawled_at: '2026-12-28T12:00:00.000Z',
      updated_at: newestIso,
    });

    const offersMap = new Map([
      [
        'master-1',
        [
          createGuardedOffer(offerWithOwnNestedGetters),
          plainOfferWithoutNestedKeys,
        ],
      ],
    ]);

    assert.equal(extractRecordsFreshness([], offersMap), newestIso);
    assert.equal(
      safeExtractRecordsFreshness([], offersMap, { chunked: true }),
      newestIso
    );
    assert.deepEqual(accessedNestedKeys, []);

    // Non-offer record scans still inspect nested record arrays.
    assert.equal(
      extractRecordsFreshness([
        {
          updated_at: olderIso,
          genuineDeals: [{ observed_at: nestedIso }],
        },
      ]),
      nestedIso
    );
  });
});

describe('Index sort avoidance (DOS/Rate#6307)', () => {
  function countArraySorts<T>(fn: () => T): { result: T; sortCalls: number } {
    const originalSort = Array.prototype.sort;
    let sortCalls = 0;
    Array.prototype.sort = function sortSpy(
      this: unknown[],
      compareFn?: (a: unknown, b: unknown) => number
    ) {
      sortCalls += 1;
      return originalSort.call(this, compareFn);
    } as typeof Array.prototype.sort;
    try {
      return { result: fn(), sortCalls };
    } finally {
      Array.prototype.sort = originalSort;
    }
  }

  function withOutOfOrderOwnKeys<T extends object>(
    target: T,
    orderedIndexKeys: string[]
  ): T {
    return new Proxy(target, {
      ownKeys() {
        return [...orderedIndexKeys, 'length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        return Reflect.getOwnPropertyDescriptor(t, prop);
      },
    });
  }

  test('skips Array.prototype.sort on ordered and large dense arrays', () => {
    const size = 5_000;
    const baseMs = Date.parse('2026-10-01T00:00:00.000Z');
    const newestIso = new Date(baseMs + (size - 1) * 1_000).toISOString();
    const records = Array.from({ length: size }, (_, i) => ({
      created_at: new Date(baseMs + i * 1_000).toISOString(),
    }));

    const freshnessRun = countArraySorts(() =>
      safeExtractCreatedRecordsFreshness(records)
    );
    assert.equal(freshnessRun.result, newestIso);
    assert.equal(freshnessRun.sortCalls, 0);

    const offers = Array.from({ length: size }, (_, i) => ({
      id: i,
      availability: 'in_stock',
      observed_at: newestIso,
      platform: 'shopee',
      title: `Item ${i}`,
      price_current: 100_000 + i,
    }));
    const offersRun = countArraySorts(() =>
      safeFilterPlausibleCurrentOffers<(typeof offers)[number]>(offers, {
        isOfferCurrent: () => true,
        isOfferNonNew: () => false,
        plausibleOffers: (list) => list,
      })
    );
    assert.equal(offersRun.result.length, size);
    assert.equal(offersRun.result[0]?.id, 0);
    assert.equal(offersRun.result[size - 1]?.id, size - 1);
    assert.equal(offersRun.sortCalls, 0);
  });

  test('sorts and preserves ascending order when ownKeys are out of order for default callers', () => {
    const offers = [
      { id: 0, availability: 'in_stock', title: 'first' },
      { id: 1, availability: 'in_stock', title: 'second' },
      { id: 2, availability: 'in_stock', title: 'third' },
    ];
    const shuffledProxy = withOutOfOrderOwnKeys(offers, ['2', '0', '1']);
    const seenOrder: number[] = [];

    const run = countArraySorts(() =>
      safeFilterPlausibleCurrentOffers<(typeof offers)[number]>(shuffledProxy, {
        isOfferCurrent: (offer) => {
          seenOrder.push(offer.id);
          return true;
        },
        isOfferNonNew: () => false,
        plausibleOffers: (list) => list,
      })
    );

    assert.deepEqual(seenOrder, [0, 1, 2]);
    assert.deepEqual(
      run.result.map((item) => item.id),
      [0, 1, 2]
    );
    assert.equal(run.sortCalls, 1);
  });

  test('skips sort in safeExtractCreatedRecordsFreshness even for out-of-order and large sparse arrays', () => {
    const olderIso = '2026-10-01T00:00:00.000Z';
    const middleIso = '2026-11-01T00:00:00.000Z';
    const newestIso = '2026-12-28T22:00:00.000Z';

    const outOfOrderRecords = [
      { created_at: middleIso },
      { created_at: newestIso },
      { created_at: olderIso },
    ];
    const shuffledProxy = withOutOfOrderOwnKeys(outOfOrderRecords, [
      '2',
      '0',
      '1',
    ]);

    const smallRun = countArraySorts(() =>
      safeExtractCreatedRecordsFreshness(shuffledProxy)
    );
    assert.equal(smallRun.result, newestIso);
    assert.equal(smallRun.sortCalls, 0);

    const sparse = new Array<Record<string, string>>(1_000_000);
    sparse[5] = { created_at: olderIso };
    sparse[999_995] = { seller_reply_at: newestIso };
    sparse[500_000] = { edited_at: middleIso };
    const sparseShuffledProxy = new Proxy(sparse, {
      ownKeys() {
        return ['999995', '5', '500000', 'length'];
      },
      getOwnPropertyDescriptor(t, prop) {
        return Reflect.getOwnPropertyDescriptor(t, prop);
      },
      get(target, prop, receiver) {
        if (
          typeof prop === 'string' &&
          /^\d+$/.test(prop) &&
          !Object.hasOwn(target, prop)
        ) {
          throw new Error(`Sparse hole accessed at index ${prop}`);
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const sparseRun = countArraySorts(() =>
      safeExtractCreatedRecordsFreshness(sparseShuffledProxy)
    );
    assert.equal(sparseRun.result, newestIso);
    assert.equal(sparseRun.sortCalls, 0);
  });
});
