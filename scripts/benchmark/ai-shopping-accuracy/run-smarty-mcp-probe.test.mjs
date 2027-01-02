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
  extractCompactSearchQueries,
  parseJsonLdOffers,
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
  assert.equal(
    buildCompactSearchQuery('Giá chính hãng mới 100% của iPhone 16 Pro Max 256GB VN/A hiện nay là bao nhiêu?', 'price_history'),
    'iPhone 16 Pro Max 256GB'
  );
  assert.equal(
    buildCompactSearchQuery('Tìm mua iPhone 16 128GB mới nguyên seal, cẩn thận đừng báo giá hàng likenew hoặc máy trần nhé.', 'new_vs_used'),
    'iPhone 16 128GB'
  );
  assert.equal(
    buildCompactSearchQuery('Xiaomi Redmi Note 14 6GB 128GB chính hãng đang có deal thật không hay là giá gạch ngang ảo?', 'deal'),
    'Xiaomi Redmi Note 14 6GB 128GB'
  );
  assert.equal(
    buildCompactSearchQuery('Sony WF-1000XM5 chính hãng mới 100%, lưu ý đừng nhầm với bản likenew', 'new_vs_used'),
    'Sony WF-1000XM5'
  );
  assert.equal(
    buildCompactSearchQuery('Garmin Forerunner 165 bản thường chính hãng mới 100%, không tính hàng secondhand', 'new_vs_used'),
    'Garmin Forerunner 165'
  );
  assert.equal(
    buildCompactSearchQuery('Tìm laptop văn phòng ASUS Vivobook 14 RAM 16GB SSD 512GB mới 100%, không lấy hàng refurbished', 'new_vs_used'),
    'ASUS Vivobook 14 16GB 512GB'
  );
  assert.equal(
    buildCompactSearchQuery('Máy tính bảng iPad Gen 11 WiFi 128GB mới 100%, không báo giá hàng cũ', 'new_vs_used'),
    'iPad Gen 11 WiFi 128GB'
  );
  assert.deepEqual(
    extractCompactSearchQueries(
      'So sánh giá chính hãng giữa iPad mini A17 Pro WiFi 128GB và Samsung Galaxy Tab S9 FE WiFi 128GB tại Việt Nam.',
      'comparison'
    ),
    ['iPad mini A17 Pro WiFi 128GB', 'Samsung Galaxy Tab S9 FE WiFi 128GB']
  );
  assert.deepEqual(
    extractCompactSearchQueries(
      'Acer Swift Go 14 mới nguyên hộp so với LG gram 14 bản 16GB 512GB thì chênh giá thực trả ra sao?',
      'comparison'
    ),
    ['Acer Swift Go 14', 'LG gram 14 16GB 512GB']
  );
  assert.deepEqual(
    extractCompactSearchQueries(
      'Điện thoại Android chính hãng dưới 7 triệu pin trâu chụp ảnh ổn hiện tại nên chọn mẫu nào?',
      'budget'
    ),
    []
  );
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
                  price_original_vnd: 5_990_000,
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
                price_original_vnd: 32_990_000,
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

test('price_original_vnd triggers promo disclosure without summary_markdown text, and unconfirmed variants stay uncaptured', async () => {
  // 1. Variant-unconfirmed JSON-LD offer (missing 256GB) must NOT become captured
  const mockRetailerFetch = async () =>
    new Response(
      '<html><script type="application/ld+json">{"@type":"Product","name":"Samsung Galaxy S24 Ultra 5G","offers":{"price":23450000,"availability":"https://schema.org/InStock"}}</script></html>',
      { status: 200, headers: { 'Content-Type': 'text/html' } }
    );
  const gtMap = await captureIndependentGroundTruthForCases(
    [{ id: 'smarty-sp-12', category: 'smartphones' }],
    new Map([
      [
        'smarty-sp-12',
        {
          targets: [{ retailer: 'fptshop', url: 'https://fptshop.com.vn/dien-thoai/samsung-galaxy-s24-ultra' }],
          variantCriteria: {
            category: 'smartphones',
            requiredModelTokens: ['samsung', 'galaxy', 's24', 'ultra'],
            requiredVariantTokens: ['256gb'],
            forbiddenTokens: ['512gb', '1tb'],
          },
        },
      ],
    ]),
    { fetchImpl: mockRetailerFetch, delayMs: 0 }
  );
  assert.equal(gtMap.get('smarty-sp-12').groundTruthStatus, 'variant_unconfirmed');
  assert.equal(gtMap.get('smarty-sp-12').referencePriceVnd, null);
  assert.equal(gtMap.get('smarty-sp-12').observations[0].status, 'variant_unconfirmed');

  // 2. price_original_vnd > price_current_vnd triggers mentionsPromoOrCoupon
  const dataset = {
    benchmarkName: 'Promo Signal Test',
    cases: [
      {
        id: 'promo-01',
        category: 'smartphones',
        query: 'Samsung Galaxy S25 Ultra 256GB có khuyến mãi không?',
        queryIntent: 'promo_check',
        expectedCondition: 'new',
        expectations: {
          priceHistoryContext: false,
          promoOrCoupon: true,
          cashbackOrEffectivePrice: false,
        },
      },
    ],
  };
  const mockMcpFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-06-18', serverInfo: { name: 'rate', version: '1.1.0' } },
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
            summary_markdown: '1. Samsung Galaxy S25 Ultra 256GB - 24.290.000đ',
            matches: [
              {
                slug: 'samsung-galaxy-s25-ultra-256gb',
                name: 'Samsung Galaxy S25 Ultra 256GB',
                category_slug: 'smartphones',
                lowest_verified_price_vnd: 24_290_000,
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
            product: { slug: 'samsung-galaxy-s25-ultra-256gb', name: 'Samsung Galaxy S25 Ultra 256GB' },
            price_truth: { currency: 'VND', verified_min_price_vnd: 24_290_000 },
            offers: [
              {
                title: 'Samsung Galaxy S25 Ultra 256GB',
                price_current_vnd: 24_290_000,
                price_original_vnd: 28_990_000,
              },
            ],
          },
        },
      });
    }
    throw new Error(`Unexpected RPC: ${body.method}`);
  };
  const res = await runSmartyMcpProbe({
    dataset,
    delayMs: 0,
    enforcePacing: false,
    fetchImpl: mockMcpFetch,
  });
  assert.equal(res.cases[0].candidateOutput.mentionsPromoOrCoupon, true);
  assert.equal(res.coverage.conditionBreakdown.unknownCount, 1);
  const html = renderSmartyProbeReportHtml(res);
  assert.ok(html.includes('0 phát hiện'));
  assert.ok(html.includes('1/1 chưa rõ tình trạng'));
});

test('HTTP 200 invalid JSON, empty RPC envelope, and missing ok:true are counted as errors', async () => {
  const dataset = {
    benchmarkName: 'Error Envelope Test',
    cases: [
      {
        id: 'err-01',
        category: 'smartphones',
        query: 'iPhone 16 Pro Max 256GB',
        queryIntent: 'price_history',
        expectedCondition: 'new',
        expectations: { priceHistoryContext: false, promoOrCoupon: false, cashbackOrEffectivePrice: false },
      },
    ],
  };

  let mode = 'invalid_json';
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-06-18', serverInfo: { name: 'rate', version: '1.1.0' } },
      });
    }
    if (mode === 'invalid_json') {
      return new Response('<html>not json</html>', { status: 200 });
    }
    if (mode === 'empty_envelope') {
      return makeJsonResponse({ jsonrpc: '2.0', id: body.id });
    }
    return makeJsonResponse({
      jsonrpc: '2.0',
      id: body.id,
      result: { structuredContent: { matches: [] } },
    });
  };

  for (const nextMode of ['invalid_json', 'empty_envelope', 'missing_ok']) {
    mode = nextMode;
    const res = await runSmartyMcpProbe({
      dataset,
      delayMs: 0,
      enforcePacing: false,
      allowRpcErrors: true,
      fetchImpl: mockFetch,
    });
    assert.equal(res.coverage.mcpErrorCount, 1, `Expected error count 1 for ${nextMode}`);
    assert.ok(res.cases[0].mcpTelemetry.rpcError, `Expected rpcError string for ${nextMode}`);
    await assert.rejects(() =>
      runSmartyMcpProbe({
        dataset,
        delayMs: 0,
        enforcePacing: false,
        allowRpcErrors: false,
        fetchImpl: mockFetch,
      })
    );
  }
});

test('wrong-variant MCP candidate fails variant check, offersRpcError is preserved, and CLI rejects invalid --ground-truth-out combos', async () => {
  const dataset = {
    benchmarkName: 'Variant And Offers Error Test',
    cases: [
      {
        id: 'v-01',
        category: 'smartphones',
        query: 'iPhone 16 Pro Max 256GB',
        queryIntent: 'price_history',
        expectedCondition: 'new',
        expectations: { priceHistoryContext: false, promoOrCoupon: false, cashbackOrEffectivePrice: false },
      },
      {
        id: 'o-01',
        category: 'smartphones',
        query: 'Samsung Galaxy S25 Ultra 256GB',
        queryIntent: 'promo_check',
        expectedCondition: 'new',
        expectations: { priceHistoryContext: false, promoOrCoupon: true, cashbackOrEffectivePrice: false },
      },
    ],
  };

  const gtMap = new Map([
    [
      'v-01',
      {
        groundTruthStatus: 'captured',
        referencePriceVnd: 29_990_000,
        primaryRetailer: 'cellphones',
        primaryListingUrl: 'https://cellphones.com.vn/iphone-16-pro-max.html',
        observedAt: '2027-01-02T07:00:00.000Z',
        observations: [],
      },
    ],
    [
      'o-01',
      {
        groundTruthStatus: 'captured',
        referencePriceVnd: 26_830_000,
        primaryRetailer: 'cellphones',
        primaryListingUrl: 'https://cellphones.com.vn/s25-ultra.html',
        observedAt: '2027-01-02T07:00:00.000Z',
        observations: [],
      },
    ],
  ]);

  const variantCriteriaByCaseId = new Map([
    [
      'v-01',
      {
        category: 'smartphones',
        requiredModelTokens: ['iphone', '16', 'pro', 'max'],
        requiredVariantTokens: ['256gb'],
        forbiddenTokens: ['512gb', '1tb'],
      },
    ],
  ]);

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-06-18', serverInfo: { name: 'rate', version: '1.1.0' } },
      });
    }
    if (body.params?.name === 'match_shopping_intent') {
      const isV01 = body.params.arguments.query.includes('iPhone');
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            ok: true,
            query: body.params.arguments.query,
            matches: isV01
              ? [
                  {
                    slug: 'apple-iphone-16-pro-max-512gb',
                    name: 'iPhone 16 Pro Max 512GB',
                    category_slug: 'smartphones',
                    lowest_verified_price_vnd: 35_990_000,
                  },
                ]
              : [
                  {
                    slug: 'samsung-galaxy-s25-ultra-256gb',
                    name: 'Samsung Galaxy S25 Ultra 256GB',
                    category_slug: 'smartphones',
                    lowest_verified_price_vnd: 24_290_000,
                  },
                ],
          },
        },
      });
    }
    if (body.params?.name === 'get_22_store_offers_and_price_truth') {
      if (body.params.arguments.slug === 'samsung-galaxy-s25-ultra-256gb') {
        return new Response('boom', { status: 503 });
      }
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            ok: true,
            product: { slug: 'apple-iphone-16-pro-max-512gb', name: 'iPhone 16 Pro Max 512GB' },
            price_truth: { currency: 'VND', verified_min_price_vnd: 35_990_000 },
            offers: [
              {
                platform: 'cellphones',
                title: 'iPhone 16 Pro Max 512GB',
                price_current_vnd: 35_990_000,
              },
            ],
          },
        },
      });
    }
    throw new Error(`Unexpected RPC: ${body.method}`);
  };

  const res = await runSmartyMcpProbe({
    dataset,
    delayMs: 0,
    enforcePacing: false,
    allowRpcErrors: true,
    groundTruthByCaseId: gtMap,
    variantCriteriaByCaseId,
    fetchImpl: mockFetch,
  });

  // v-01: wrong variant 512GB must NOT be price-scored as valid
  assert.equal(res.coverage.variantMismatchHitCount, 1);
  assert.equal(res.coverage.uncheckedHitCount, 1); // o-01 had no variantCriteria
  assert.equal(res.cases[0].smartyScored.priceErrorDirection.direction, 'unverifiable');
  assert.equal(res.cases[0].smartyScored.priceErrorDirection.reason, 'variant_mismatch');
  assert.equal(res.cases[0].mcpTelemetry.selectedOffer.platform, 'cellphones');

  // o-01: offers HTTP 503 must populate both offersRpcError and rpcError
  assert.equal(res.cases[1].mcpTelemetry.offersRpcError, 'http_503');
  assert.equal(res.cases[1].mcpTelemetry.rpcError, 'http_503');
  assert.equal(res.coverage.mcpErrorCount, 1);

  // CLI rejects --ground-truth-out without --capture-retailers or with --dry-run
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--cases', CASES_PATH, '--ground-truth-out', 'tmp-gt.json'],
      { cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8', stdio: 'pipe' }
    )
  );
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--cases', CASES_PATH, '--capture-retailers', '--dry-run', '--ground-truth-out', 'tmp-gt.json'],
      { cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8', stdio: 'pipe' }
    )
  );
});

test('multi-Product JSON-LD scopes titles per Product and never misattributes related in-stock offers', async () => {
  const htmlDifferentVariant = `
    <html>
      <script type="application/ld+json">
        {
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "Product",
              "name": "iPhone 16 Pro Max 256GB",
              "offers": {
                "price": 29990000,
                "availability": "https://schema.org/OutOfStock"
              }
            },
            {
              "@type": "Product",
              "name": "iPhone 16 Pro Max 512GB",
              "offers": {
                "price": 35990000,
                "availability": "https://schema.org/InStock"
              }
            }
          ]
        }
      </script>
    </html>
  `;
  const parsed = parseJsonLdOffers(htmlDifferentVariant);
  assert.equal(parsed.offers.length, 2);
  assert.equal(parsed.offers[0].title, 'iPhone 16 Pro Max 256GB');
  assert.equal(parsed.offers[1].title, 'iPhone 16 Pro Max 512GB');

  const htmlUnrelatedModel = `
    <html>
      <script type="application/ld+json">
        [
          {
            "@type": "Product",
            "name": "iPhone 16 Pro Max 256GB",
            "offers": {
              "price": 29990000,
              "availability": "https://schema.org/OutOfStock"
            }
          },
          {
            "@type": "Product",
            "name": "Samsung Galaxy S24 FE",
            "offers": {
              "price": 12990000,
              "availability": "https://schema.org/InStock"
            }
          }
        ]
      </script>
    </html>
  `;

  const htmlUnnamedRelated = `
    <html>
      <script type="application/ld+json">
        [
          {
            "@type": "Product",
            "name": "iPhone 16 Pro Max 256GB",
            "offers": {
              "price": 29990000,
              "availability": "https://schema.org/OutOfStock"
            }
          },
          {
            "@type": "Product",
            "offers": {
              "price": 12990000,
              "availability": "https://schema.org/InStock"
            }
          }
        ]
      </script>
    </html>
  `;

  const htmlRelatedFirstInStockSecond = `
    <html>
      <script type="application/ld+json">
        [
          {
            "@type": "Product",
            "name": "iPhone 16 Pro Max 512GB",
            "offers": {
              "price": 35990000,
              "availability": "https://schema.org/InStock"
            }
          },
          {
            "@type": "Product",
            "name": "iPhone 16 Pro Max 256GB",
            "offers": {
              "price": 29990000,
              "availability": "https://schema.org/InStock"
            }
          }
        ]
      </script>
    </html>
  `;

  const htmlRelatedInStockTargetOos = `
    <html>
      <script type="application/ld+json">
        [
          {
            "@type": "Product",
            "name": "Samsung Galaxy S24 FE",
            "offers": {
              "price": 12990000,
              "availability": "https://schema.org/InStock"
            }
          },
          {
            "@type": "Product",
            "name": "iPhone 16 Pro Max 256GB",
            "offers": {
              "price": 29990000,
              "availability": "https://schema.org/OutOfStock"
            }
          }
        ]
      </script>
    </html>
  `;

  const htmlOnlyUnrelatedInStock = `
    <html>
      <script type="application/ld+json">
        [
          {
            "@type": "Product",
            "name": "Samsung Galaxy S24 FE",
            "offers": {
              "price": 12990000,
              "availability": "https://schema.org/InStock"
            }
          }
        ]
      </script>
    </html>
  `;

  const htmlOnlyUnnamedInStock = `
    <html>
      <script type="application/ld+json">
        [
          {
            "@type": "Product",
            "offers": {
              "price": 12990000,
              "availability": "https://schema.org/InStock"
            }
          }
        ]
      </script>
    </html>
  `;

  const htmlRelatedInStockTargetNoAvail = `
    <html>
      <script type="application/ld+json">
        [
          {
            "@type": "Product",
            "name": "Samsung Galaxy S24 FE",
            "offers": {
              "price": 12990000,
              "availability": "https://schema.org/InStock"
            }
          },
          {
            "@type": "Product",
            "name": "iPhone 16 Pro Max 256GB",
            "offers": {
              "price": 29990000
            }
          }
        ]
      </script>
    </html>
  `;

  const mockFetch = async (url) => {
    if (url.includes('variant-512')) {
      return new Response(htmlDifferentVariant, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url.includes('unrelated-model')) {
      return new Response(htmlUnrelatedModel, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url.includes('only-unrelated-instock')) {
      return new Response(htmlOnlyUnrelatedInStock, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url.includes('only-unnamed-instock')) {
      return new Response(htmlOnlyUnnamedInStock, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url.includes('related-first-match-second')) {
      return new Response(htmlRelatedFirstInStockSecond, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url.includes('related-instock-target-oos')) {
      return new Response(htmlRelatedInStockTargetOos, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url.includes('related-instock-target-no-avail')) {
      return new Response(htmlRelatedInStockTargetNoAvail, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    return new Response(htmlUnnamedRelated, { status: 200, headers: { 'Content-Type': 'text/html' } });
  };

  // Direct captureRetailerOfferUrl (no variantCriteria) still stamps the selected offer's own title
  const direct512 = await captureRetailerOfferUrl(
    'fptshop',
    'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max-256gb?case=variant-512',
    { fetchImpl: mockFetch }
  );
  assert.equal(direct512.status, 'in_stock');
  assert.equal(direct512.title, 'iPhone 16 Pro Max 512GB');

  const directUnnamed = await captureRetailerOfferUrl(
    'fptshop',
    'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max-256gb?case=unnamed',
    { fetchImpl: mockFetch }
  );
  assert.equal(directUnnamed.status, 'in_stock');
  assert.equal(directUnnamed.title, null);

  const criteria = {
    category: 'smartphones',
    requiredModelTokens: ['iphone', '16', 'pro', 'max'],
    requiredVariantTokens: ['256gb'],
    forbiddenTokens: ['512gb', '1tb'],
  };

  const gtMap = await captureIndependentGroundTruthForCases(
    [
      { id: 'c-512', category: 'smartphones' },
      { id: 'c-unrelated', category: 'smartphones' },
      { id: 'c-unnamed', category: 'smartphones' },
      { id: 'c-only-unrelated', category: 'smartphones' },
      { id: 'c-only-unnamed', category: 'smartphones' },
      { id: 'c-match-second', category: 'smartphones' },
      { id: 'c-target-oos', category: 'smartphones' },
      { id: 'c-target-no-avail', category: 'smartphones' },
    ],
    new Map([
      [
        'c-512',
        {
          targets: [{ retailer: 'fptshop', url: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max-256gb?case=variant-512' }],
          variantCriteria: criteria,
        },
      ],
      [
        'c-unrelated',
        {
          targets: [{ retailer: 'fptshop', url: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max-256gb?case=unrelated-model' }],
          variantCriteria: criteria,
        },
      ],
      [
        'c-unnamed',
        {
          targets: [{ retailer: 'fptshop', url: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max-256gb?case=unnamed' }],
          variantCriteria: criteria,
        },
      ],
      [
        'c-only-unrelated',
        {
          targets: [{ retailer: 'fptshop', url: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max-256gb?case=only-unrelated-instock' }],
          variantCriteria: criteria,
        },
      ],
      [
        'c-only-unnamed',
        {
          targets: [{ retailer: 'fptshop', url: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max-256gb?case=only-unnamed-instock' }],
          variantCriteria: criteria,
        },
      ],
      [
        'c-match-second',
        {
          targets: [{ retailer: 'fptshop', url: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max-256gb?case=related-first-match-second' }],
          variantCriteria: criteria,
        },
      ],
      [
        'c-target-oos',
        {
          targets: [{ retailer: 'fptshop', url: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max-256gb?case=related-instock-target-oos' }],
          variantCriteria: criteria,
        },
      ],
      [
        'c-target-no-avail',
        {
          targets: [{ retailer: 'fptshop', url: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max-256gb?case=related-instock-target-no-avail' }],
          variantCriteria: criteria,
        },
      ],
    ]),
    { fetchImpl: mockFetch, delayMs: 0 }
  );

  // Target OOS 256GB is accurately preserved instead of misattributing related 512GB/Samsung/unnamed offers
  for (const id of ['c-512', 'c-unrelated', 'c-unnamed']) {
    assert.equal(gtMap.get(id).groundTruthStatus, 'pending_live_capture');
    assert.equal(gtMap.get(id).referencePriceVnd, null);
    assert.equal(gtMap.get(id).observations[0].status, 'out_of_stock');
    assert.equal(gtMap.get(id).observations[0].title, 'iPhone 16 Pro Max 256GB');
  }

  // Only-unrelated Samsung offer cannot borrow the iphone-16-pro-max-256gb URL slug
  assert.equal(gtMap.get('c-only-unrelated').groundTruthStatus, 'variant_unconfirmed');
  assert.equal(gtMap.get('c-only-unrelated').referencePriceVnd, null);
  assert.equal(gtMap.get('c-only-unrelated').observations[0].title, 'Samsung Galaxy S24 FE');
  assert.equal(gtMap.get('c-only-unrelated').observations[0].variantReason, 'wrong_model');

  // Only-unnamed offer cannot borrow the URL slug
  assert.equal(gtMap.get('c-only-unnamed').groundTruthStatus, 'variant_unconfirmed');
  assert.equal(gtMap.get('c-only-unnamed').referencePriceVnd, null);
  assert.equal(gtMap.get('c-only-unnamed').observations[0].title, null);
  assert.equal(gtMap.get('c-only-unnamed').observations[0].variantReason, 'missing_offer_title');

  // Matching in-stock offer listed after a related in-stock offer is selected and captured
  assert.equal(gtMap.get('c-match-second').groundTruthStatus, 'captured');
  assert.equal(gtMap.get('c-match-second').referencePriceVnd, 29_990_000);
  assert.equal(gtMap.get('c-match-second').observations[0].title, 'iPhone 16 Pro Max 256GB');

  // Matching out-of-stock offer is NOT masked by a preceding related in-stock offer
  assert.equal(gtMap.get('c-target-oos').groundTruthStatus, 'pending_live_capture');
  assert.equal(gtMap.get('c-target-oos').referencePriceVnd, null);
  assert.equal(gtMap.get('c-target-oos').observations[0].status, 'out_of_stock');
  assert.equal(gtMap.get('c-target-oos').observations[0].title, 'iPhone 16 Pro Max 256GB');

  // Matching offer with missing availability is NOT masked by a preceding related in-stock offer
  assert.equal(gtMap.get('c-target-no-avail').groundTruthStatus, 'pending_live_capture');
  assert.equal(gtMap.get('c-target-no-avail').referencePriceVnd, null);
  assert.equal(gtMap.get('c-target-no-avail').observations[0].status, 'no_structured_jsonld_price');
  assert.equal(gtMap.get('c-target-no-avail').observations[0].title, 'iPhone 16 Pro Max 256GB');
});

test('calculate_effective_price runs on cashbackOrEffectivePrice expectation hits and falls back gracefully when unavailable or empty', async () => {
  const dataset = {
    benchmarkName: 'Effective Price Wiring Test',
    cases: [
      {
        id: 'eff-hit',
        category: 'smartphones',
        query: 'Samsung Galaxy S25 Ultra 256GB giá thực trả sau hoàn tiền?',
        queryIntent: 'promo_check',
        expectedCondition: 'new',
        expectations: {
          priceHistoryContext: false,
          promoOrCoupon: true,
          cashbackOrEffectivePrice: true,
        },
      },
      {
        id: 'eff-empty',
        category: 'earbuds',
        query: 'Sony WF-1000XM5 giá thực trả?',
        queryIntent: 'promo_check',
        expectedCondition: 'new',
        expectations: {
          priceHistoryContext: false,
          promoOrCoupon: false,
          cashbackOrEffectivePrice: true,
        },
      },
      {
        id: 'eff-error',
        category: 'laptops',
        query: 'MacBook Air M4 giá thực trả?',
        queryIntent: 'promo_check',
        expectedCondition: 'new',
        expectations: {
          priceHistoryContext: false,
          promoOrCoupon: false,
          cashbackOrEffectivePrice: true,
        },
      },
      {
        id: 'eff-not-found',
        category: 'tablets',
        query: 'So sánh giá thực trả iPad Air và Galaxy Tab S9',
        queryIntent: 'comparison',
        expectedCondition: 'new',
        expectations: {
          priceHistoryContext: false,
          promoOrCoupon: false,
          cashbackOrEffectivePrice: true,
        },
      },
    ],
  };

  const effectivePriceCalls = [];
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-06-18', serverInfo: { name: 'rate', version: '1.1.0' } },
      });
    }
    if (body.params?.name === 'match_shopping_intent') {
      const cat = body.params.arguments.category;
      const byCat = {
        smartphones: { slug: 'samsung-galaxy-s25-ultra-256gb', name: 'Samsung Galaxy S25 Ultra 256GB', lowest_verified_price_vnd: 26_830_000 },
        earbuds: { slug: 'sony-wf-1000xm5', name: 'Sony WF-1000XM5', lowest_verified_price_vnd: 4_990_000 },
        laptops: { slug: 'macbook-air-13-m4-256gb', name: 'MacBook Air 13 M4 256GB', lowest_verified_price_vnd: 24_990_000 },
        tablets: { slug: 'ipad-air-m3-128gb', name: 'iPad Air M3 128GB', lowest_verified_price_vnd: 15_990_000 },
      };
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            ok: true,
            query: body.params.arguments.query,
            summary_markdown: '1. match',
            matches: [{ ...byCat[cat], category_slug: cat }],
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
            product: { slug: body.params.arguments.slug, name: body.params.arguments.slug },
            price_truth: { currency: 'VND', verified_min_price_vnd: 26_830_000 },
            offers: [{ platform: 'cellphones', title: body.params.arguments.slug, price_current_vnd: 26_830_000 }],
          },
        },
      });
    }
    if (body.params?.name === 'calculate_effective_price') {
      effectivePriceCalls.push(body.params.arguments);
      const slug = body.params.arguments.slug;
      if (slug === 'samsung-galaxy-s25-ultra-256gb') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            structuredContent: {
              ok: true,
              tool: 'calculate_effective_price',
              is_reference_estimate: true,
              base_price_source: 'plausible_offer',
              best_plausible_effective_price: {
                base_price_vnd: 26_830_000,
                voucher_savings_vnd: 0,
                store_trade_in_credit_vnd: 0,
                net_cash_payable_vnd: 26_830_000,
                total_paid_vnd: 26_830_000,
              },
              best_official_vna_effective_price: null,
            },
          },
        });
      }
      if (slug === 'sony-wf-1000xm5') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            structuredContent: {
              ok: true,
              tool: 'calculate_effective_price',
              is_reference_estimate: true,
              base_price_source: 'plausible_offer',
              best_plausible_effective_price: {},
            },
          },
        });
      }
      if (slug === 'macbook-air-13-m4-256gb') {
        return new Response('unavailable', { status: 503 });
      }
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          isError: true,
          structuredContent: {
            ok: false,
            tool: 'calculate_effective_price',
            code: 'NOT_FOUND',
            error: 'No verified in-stock offers',
          },
        },
      });
    }
    throw new Error(`Unexpected RPC: ${JSON.stringify(body)}`);
  };

  const res = await runSmartyMcpProbe({
    dataset,
    delayMs: 0,
    enforcePacing: false,
    allowRpcErrors: false,
    fetchImpl: mockFetch,
  });

  assert.equal(effectivePriceCalls.length, 4);
  assert.deepEqual(effectivePriceCalls[0], {
    slug: 'samsung-galaxy-s25-ultra-256gb',
    discountMode: 'fixed',
    discountAmountVnd: 0,
    locale: 'vi',
  });
  assert.equal(res.coverage.effectivePriceToolCalledCount, 4);
  assert.equal(res.coverage.effectivePriceMeasuredCount, 1);
  assert.equal(res.coverage.effectivePriceUnmeasuredCount, 3);
  assert.equal(res.coverage.effectivePriceCashbackDetailCount, 0);
  assert.equal(res.coverage.effectivePriceSavingsOrCashbackCount, 0);
  assert.equal(res.coverage.effectivePriceBaseEstimateOnlyCount, 1);
  assert.equal(res.coverage.effectivePriceSavingsOrCashbackRatePct, 0);
  assert.equal(res.coverage.effectivePriceBaseEstimateOnlyRatePct, 25);
  assert.equal(res.coverage.effectivePriceErrorCount, 1);
  assert.equal(res.coverage.mcpErrorCount, 1);

  // eff-hit: net_cash_payable_vnd feeds effective-price disclosure without faking cashback or promo
  const hit = res.cases[0];
  assert.equal(hit.mcpTelemetry.effectivePriceStatus, 'measured');
  assert.equal(hit.mcpTelemetry.effectivePrice.netCashPayableVnd, 26_830_000);
  assert.equal(hit.mcpTelemetry.effectivePrice.hasCashbackDetail, false);
  assert.equal(hit.candidateOutput.mentionsCashbackOrEffectivePrice, true);
  assert.equal(hit.candidateOutput.mentionsPromoOrCoupon, false);

  // eff-empty: ok:true with empty detail stays absent/false
  const empty = res.cases[1];
  assert.equal(empty.mcpTelemetry.effectivePriceStatus, 'absent_no_detail');
  assert.equal(empty.candidateOutput.mentionsCashbackOrEffectivePrice, false);

  // eff-error: HTTP 503 recorded transparently without crashing the probe
  const errCase = res.cases[2];
  assert.equal(errCase.mcpTelemetry.effectivePriceStatus, 'unmeasured_tool_error');
  assert.equal(errCase.mcpTelemetry.effectivePriceRpcError, 'http_503');
  assert.equal(errCase.candidateOutput.mentionsCashbackOrEffectivePrice, false);

  // eff-not-found: comparison intent NOT_FOUND marks absent without incrementing mcpErrorCount
  const nf = res.cases[3];
  assert.equal(nf.mcpTelemetry.effectivePriceStatus, 'absent_no_detail');
  assert.equal(nf.mcpTelemetry.effectivePriceRpcError, 'NOT_FOUND');
  assert.equal(nf.candidateOutput.mentionsCashbackOrEffectivePrice, false);

  const html = renderSmartyProbeReportHtml(res);
  assert.ok(html.includes('gồm ước tính giá gốc 0đ giảm: 1; có giảm/cashback thực: 0; chưa đo: 3; cashback: 0'));
  assert.ok(html.includes('Giá thực trả: đã đo (không cashback)'));
  assert.ok(html.includes('HT: chưa đo (unmeasured_tool_error)'));
  assert.equal(/[\u2013\u2014]|&(?:m|n)dash;/i.test(html), false);
  assert.equal(/(?<!\d)\/\s*10\b|\bthang\s*(?:diem\s*)?10\b/i.test(html), false);
});
