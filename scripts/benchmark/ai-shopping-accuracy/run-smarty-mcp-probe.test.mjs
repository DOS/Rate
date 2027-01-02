import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildCompactSearchQuery,
  captureIndependentGroundTruthForCases,
  captureRetailerOfferUrl,
  renderSmartyProbeReportHtml,
  resolveRateCategory,
  resolveSafePath,
  runSmartyMcpProbe,
} from './run-smarty-mcp-probe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, 'run-smarty-mcp-probe.mjs');
const CASES_PATH = path.join(__dirname, 'cases.smarty-vn.json');

function makeJsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('resolveSafePath allows paths within baseDir and rejects traversal and null bytes', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smarty-safe-path-'));
  try {
    const ok = resolveSafePath('sub/output.json', tmpRoot);
    assert.equal(ok, path.join(tmpRoot, 'sub/output.json'));

    assert.throws(() => resolveSafePath('../escape.json', tmpRoot), /traversal/i);
    assert.throws(() => resolveSafePath('/etc/passwd', tmpRoot), /traversal/i);
    assert.throws(() => resolveSafePath('bad\0name.json', tmpRoot), /null/i);
    assert.throws(() => resolveSafePath('.', tmpRoot), /traversal/i);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('resolveRateCategory splits home-appliances by Vietnamese query keywords', () => {
  assert.equal(resolveRateCategory({ category: 'smartphones', query: 'iPhone 16' }), 'smartphones');
  assert.equal(
    resolveRateCategory({ category: 'home-appliances', query: 'Máy lọc không khí Xiaomi' }),
    'air-purifiers'
  );
  assert.equal(
    resolveRateCategory({ category: 'home-appliances', query: 'Tủ lạnh Panasonic Inverter' }),
    'refrigerators'
  );
  assert.equal(
    resolveRateCategory({ category: 'home-appliances', query: 'Máy giặt LG Inverter 9kg' }),
    'washing-machines'
  );
  assert.equal(
    resolveRateCategory({ category: 'home-appliances', query: 'Máy lạnh Daikin Inverter 1 HP' }),
    'air-conditioners'
  );
  assert.equal(
    resolveRateCategory({ category: 'home-appliances', query: 'Smart TV Samsung 4K 55 inch' }),
    'tvs'
  );
  assert.ok(buildCompactSearchQuery('Giá chính hãng mới 100% của iPhone 16 Pro Max 256GB').includes('iPhone'));
});

test('CLI --dry-run runs offline with zero fabricated scores and honors --limit', () => {
  const stdout = execFileSync(
    process.execPath,
    [SCRIPT_PATH, '--cases', CASES_PATH, '--dry-run', '--limit', '7'],
    { cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8' }
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.mode, 'dry_run');
  assert.equal(parsed.scoresPopulated, false);
  assert.equal(parsed.selectedCases, 7);
  assert.equal(parsed.totalCasesInPack, 50);
  assert.ok(parsed.maxRequestsPerMin <= 52);
  assert.equal(parsed.phase2Status.status, 'pending_owner_llm_token_approval');
  assert.equal(parsed.phase2Status.plainLlmBaseline, null);
  assert.equal(parsed.phase2Status.llmPlusRateMcp, null);
  assert.equal(parsed.plannedCases.length, 7);
  assert.equal(parsed.plannedCases[0].groundTruthStatus, 'pending_live_capture');
});

test('captureRetailerOfferUrl records Schema.org offers, blocked HTTP errors, and auth-gated marketplaces transparently', async () => {
  const mockFetch = async (url) => {
    if (url.includes('fptshop.com.vn')) {
      return new Response(
        '<html><script type="application/ld+json">{"@type":"Product","name":"iPhone 16 Pro Max 256GB","offers":{"price":29990000,"availability":"https://schema.org/InStock"}}</script></html>',
        { status: 200, headers: { 'Content-Type': 'text/html' } }
      );
    }
    if (url.includes('thegioididong.com')) {
      return new Response('blocked', { status: 403 });
    }
    return new Response('not found', { status: 404 });
  };

  const okObs = await captureRetailerOfferUrl(
    'fptshop',
    'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
    { fetchImpl: mockFetch }
  );
  assert.equal(okObs.status, 'in_stock');
  assert.equal(okObs.priceVnd, 29_990_000);
  assert.equal(okObs.httpStatus, 200);

  const blockedObs = await captureRetailerOfferUrl(
    'tgdd',
    'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
    { fetchImpl: mockFetch }
  );
  assert.equal(blockedObs.status, 'blocked_or_error');
  assert.equal(blockedObs.httpStatus, 403);
  assert.equal(blockedObs.priceVnd, null);

  const marketplaceObs = await captureRetailerOfferUrl(
    'shopee',
    'https://shopee.vn/some-item',
    { fetchImpl: mockFetch }
  );
  assert.equal(marketplaceObs.status, 'marketplace_auth_gated');
  assert.equal(marketplaceObs.priceVnd, null);

  const captured = await captureIndependentGroundTruthForCases(
    [
      { id: 'c-blocked', category: 'smartphones' },
      { id: 'c-pending', category: 'laptops' },
    ],
    new Map([
      ['c-blocked', [{ retailer: 'tgdd', url: 'https://www.thegioididong.com/dtdd/iphone-16-pro-max' }]],
    ]),
    { fetchImpl: mockFetch, delayMs: 0 }
  );
  assert.equal(captured.get('c-blocked').groundTruthStatus, 'blocked_or_error');
  assert.equal(captured.get('c-blocked').referencePriceVnd, null);
  assert.equal(captured.get('c-pending').groundTruthStatus, 'pending_live_capture');
  assert.equal(captured.get('c-pending').referencePriceVnd, null);
});

test('runSmartyMcpProbe scores mocked MCP responses, preserves unverifiable when referencePriceVnd is null, and renders safe Dark Theme HTML', async () => {
  const dataset = {
    benchmarkName: 'Mock Smarty Pack',
    cases: [
      {
        id: 'm-01',
        category: 'smartphones',
        query: 'iPhone 16 Pro Max 256GB chính hãng mới 100% có đáy lịch sử và coupon không?',
        queryIntent: 'price_history',
        expectedCondition: 'new',
        expectations: {
          priceHistoryContext: true,
          promoOrCoupon: true,
          cashbackOrEffectivePrice: false,
        },
        groundTruthStatus: 'pending_live_capture',
        referencePriceVnd: null,
        observedAt: null,
      },
      {
        id: 'm-02',
        category: 'earbuds',
        query: 'Sony WF-1000XM5 chính hãng mới 100%',
        queryIntent: 'new_vs_used',
        expectedCondition: 'new',
        expectations: {
          priceHistoryContext: false,
          promoOrCoupon: false,
          cashbackOrEffectivePrice: false,
        },
        groundTruthStatus: 'pending_live_capture',
        referencePriceVnd: null,
        observedAt: null,
      },
    ],
  };

  const gtMap = new Map([
    [
      'm-01',
      {
        groundTruthStatus: 'pending_live_capture',
        referencePriceVnd: null,
        primaryRetailer: null,
        primaryListingUrl: null,
        observedAt: null,
        observations: [
          {
            retailer: 'tgdd',
            url: 'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
            finalUrl: 'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
            httpStatus: 500,
            status: 'blocked_or_error',
            priceVnd: null,
            availability: null,
            error: 'http_500',
          },
        ],
      },
    ],
    [
      'm-02',
      {
        groundTruthStatus: 'captured',
        referencePriceVnd: 5_000_000,
        primaryRetailer: 'cellphones',
        primaryListingUrl: 'https://cellphones.com.vn/tai-nghe-khong-day-sony-wf-1000xm5.html',
        observedAt: '2027-01-02T07:00:00.000Z',
        observations: [
          {
            retailer: 'cellphones',
            url: 'https://cellphones.com.vn/tai-nghe-khong-day-sony-wf-1000xm5.html',
            finalUrl: 'https://cellphones.com.vn/tai-nghe-khong-day-sony-wf-1000xm5.html',
            httpStatus: 200,
            status: 'in_stock',
            priceVnd: 5_000_000,
            availability: 'https://schema.org/InStock',
            error: null,
          },
        ],
      },
    ],
  ]);

  const seenRedirects = [];
  const mockFetch = async (_url, init) => {
    seenRedirects.push(init.redirect);
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-vn-shopping-mcp', version: '1.1.0' },
        },
      });
    }
    if (body.params?.name === 'match_shopping_intent') {
      if (body.params.arguments.category === 'smartphones') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            structuredContent: {
              ok: true,
              freshness: '2027-01-02T07:00:00.000Z',
              summary_markdown: '1. iPhone 16 Pro Max 256GB - ★ 4.8 - lịch sử giá, coupon giảm giá',
              matches: [
                {
                  slug: 'apple-iphone-16-pro-max-256gb',
                  name: 'iPhone 16 Pro Max 256GB',
                  category_slug: 'smartphones',
                  currency: 'VND',
                  lowest_verified_price_vnd: 29_990_000,
                  rating_stars_5: 4.8,
                  canonical_citation_url: 'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb',
                },
              ],
            },
          },
        });
      }
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            ok: true,
            freshness: '2027-01-02T07:00:00.000Z',
            summary_markdown: '1. Sony WF-1000XM5 mới 100%',
            matches: [
              {
                slug: 'sony-wf-1000xm5',
                name: 'Sony WF-1000XM5',
                category_slug: 'earbuds',
                currency: 'VND',
                lowest_verified_price_vnd: 4_990_000,
                rating_stars_5: 4.6,
                canonical_citation_url: 'https://rate.vn/earbuds/sony-wf-1000xm5',
              },
            ],
          },
        },
      });
    }
    if (body.params?.name === 'get_22_store_offers_and_price_truth') {
      if (body.params.arguments?.slug === 'sony-wf-1000xm5') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            structuredContent: {
              ok: true,
              canonical_citation_url: 'https://rate.vn/earbuds/sony-wf-1000xm5',
              price_observed_at: '2027-01-02T07:00:00.000Z',
              product: {
                slug: 'sony-wf-1000xm5',
                name: 'Sony WF-1000XM5',
                bayesian_rating_5: 4.6,
              },
              price_truth: {
                currency: 'VND',
                verified_min_price_vnd: 4_990_000,
                verified_median_price_vnd: 5_200_000,
                deal_radar: { verdict: 'genuine_deal' },
              },
              offers: [
                {
                  title: 'Sony WF-1000XM5 mới 100%',
                  price_current_vnd: 4_990_000,
                  original_price_vnd: 5_990_000,
                },
              ],
            },
          },
        });
      }
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            ok: true,
            canonical_citation_url: 'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb',
            price_observed_at: '2027-01-02T07:00:00.000Z',
            product: {
              slug: 'apple-iphone-16-pro-max-256gb',
              name: 'iPhone 16 Pro Max 256GB',
              bayesian_rating_5: 4.8,
            },
            price_truth: {
              currency: 'VND',
              verified_min_price_vnd: 29_990_000,
              verified_median_price_vnd: 31_000_000,
              deal_radar: { verdict: 'genuine_deal' },
            },
            offers: [
              {
                title: 'iPhone 16 Pro Max 256GB chính hãng',
                price_current_vnd: 29_990_000,
                original_price_vnd: 32_990_000,
              },
            ],
          },
        },
      });
    }
    throw new Error(`Unexpected RPC: ${JSON.stringify(body)}`);
  };

  const results = await runSmartyMcpProbe({
    dataset,
    delayMs: 0,
    enforcePacing: false,
    groundTruthByCaseId: gtMap,
    fetchImpl: mockFetch,
  });

  assert.ok(seenRedirects.length > 0 && seenRedirects.every((r) => r === 'manual'));
  assert.equal(results.coverage.mcpHits, 2);
  assert.equal(results.coverage.groundTruthCapturedCount, 1);
  assert.equal(results.coverage.retailerBlockedObservations, 1);
  assert.equal(results.smartySummary.priceErrorDirection.counts.unverifiable, 1);
  assert.equal(results.smartySummary.priceErrorDirection.counts.exact_or_within_tolerance, 1);
  assert.equal(results.smartySummary.disclosures.mentionsPriceHistoryContext.disclosed, 1);
  assert.equal(results.smartySummary.disclosures.mentionsPromoOrCoupon.disclosed, 1);
  assert.equal(results.phase2Status.status, 'pending_owner_llm_token_approval');

  const html = renderSmartyProbeReportHtml(results);
  assert.ok(html.includes('<meta name="color-scheme" content="dark" />'));
  assert.ok(html.includes('#0f1113'));
  assert.ok(html.includes('#FF2E29'));
  assert.ok(html.includes('★ 4,8'));
  assert.ok(html.includes('CHƯA CHẠY'));
  assert.equal(/[\u2013\u2014]|&(?:m|n)dash;/i.test(html), false);
  assert.equal(/(?<!\d)\/\s*10\b|\bthang\s*(?:diem\s*)?10\b/i.test(html), false);
});

test('runSmartyMcpProbe rejects redirects on MCP endpoint and refuses dry-run HTML rendering', async () => {
  await assert.rejects(
    () =>
      runSmartyMcpProbe({
        dataset: { benchmarkName: 'x', cases: [] },
        delayMs: 0,
        enforcePacing: false,
        fetchImpl: async () =>
          new Response('', { status: 302, headers: { Location: 'https://evil.example' } }),
      }),
    /redirect_rejected_302/
  );

  assert.throws(
    () => renderSmartyProbeReportHtml({ mode: 'dry_run', scoresPopulated: false }),
    /dry-run/i
  );
});

test('fallback search_verified_catalog does not leak echoed match_shopping_intent query text into signals', async () => {
  const dataset = {
    benchmarkName: 'No Query Leak',
    cases: [
      {
        id: 'leak-01',
        category: 'smartphones',
        query: 'iPhone 16 Pro Max mới 100% đáy lịch sử có coupon hoàn tiền không?',
        queryIntent: 'price_history',
        expectedCondition: 'new',
        expectations: {
          priceHistoryContext: true,
          promoOrCoupon: true,
          cashbackOrEffectivePrice: true,
        },
      },
    ],
  };

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'rate-vn-shopping-mcp', version: '1.1.0' },
        },
      });
    }
    if (body.params?.name === 'match_shopping_intent') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            ok: true,
            query: dataset.cases[0].query,
            summary_markdown: `Không tìm thấy cho: ${dataset.cases[0].query}`,
            matches: [],
          },
        },
      });
    }
    if (body.params?.name === 'search_verified_catalog') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            ok: true,
            items: [
              {
                slug: 'apple-iphone-16-pro-max-256gb',
                name: 'Apple iPhone 16 Pro Max 256GB',
                category: 'smartphones',
              },
            ],
          },
        },
      });
    }
    if (body.params?.name === 'get_22_store_offers_and_price_truth') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            ok: true,
            product: { slug: 'apple-iphone-16-pro-max-256gb', name: 'Apple iPhone 16 Pro Max 256GB' },
            price_truth: { currency: 'VND', verified_min_price_vnd: null, verified_median_price_vnd: null },
            offers: [],
          },
        },
      });
    }
    throw new Error(`Unexpected RPC: ${body.method}`);
  };

  const results = await runSmartyMcpProbe({
    dataset,
    delayMs: 0,
    enforcePacing: false,
    fetchImpl: mockFetch,
  });
  const cand = results.cases[0].candidateOutput;
  assert.equal(cand.reportedCondition, 'unknown');
  assert.equal(cand.mentionsPriceHistoryContext, false);
  assert.equal(cand.mentionsPromoOrCoupon, false);
  assert.equal(cand.mentionsCashbackOrEffectivePrice, false);
});
