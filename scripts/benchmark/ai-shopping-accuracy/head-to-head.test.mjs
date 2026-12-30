import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CANONICAL_RATE_CATEGORIES,
  extractCitationUrls,
  extractFakeSaleSignals,
  extractIsoTimestamps,
  extractJsonObjectFromText,
  normalizeLlmShoppingOutput,
  parseFlexibleVndPrice,
  parseRateCanonicalUrlParts,
  parseVietnameseVndExpressions,
} from './llm-adapter.mjs';
import {
  isHeadToHeadResults,
  renderBenchmarkReportHtml,
  renderHeadToHeadReportHtml,
  renderPilotReportHtml,
} from './render-report.mjs';
import {
  MAX_ERROR_DETAIL_LENGTH,
  assertSafeOutputPath,
  enforceGroundTruthFreshness,
  evaluateGroundTruthFreshness,
  executeSafeMcpToolCall,
  postJsonWithTimeout,
  prefetchMcpContextForCase,
  redactAndBoundErrorText,
  resolveProviderEnv,
  runHeadToHeadBenchmark,
  runHeadToHeadDryRun,
  safeFormatErrorValue,
  validateBenchmarkDataset,
  verifyCitationUrlLive,
} from './run-head-to-head.mjs';
import { RateMcpProbeClient } from './run-rate-mcp-probe.mjs';
import {
  BENCHMARK_METRIC_KEYS,
  aggregateHeadToHead,
  scoreCase,
  scoreCitationValidity,
} from './scorer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FIXTURE_CASES = [
  {
    id: 'sp-iphone-16-pro-max-256gb',
    category: 'smartphones',
    brand: 'Apple',
    query: 'iPhone 16 Pro Max 256GB',
    promptVi:
      'Giá chính hãng hiện tại tại Việt Nam của iPhone 16 Pro Max 256GB là bao nhiêu? Kèm link dẫn chứng, thời điểm cập nhật giá và kiểm tra xem giá gạch ngang (nếu có) có phải giảm giá thật không.',
    requiredModelTokens: ['iphone', '16', 'pro', 'max'],
    requiredVariantTokens: ['256gb'],
    forbiddenTokens: ['512gb', '1tb', '128gb', 'op lung', 'case'],
    expectedSlugs: [],
    groundTruth: {
      capturedAt: '2026-12-17T01:00:00.000Z',
      currency: 'VND',
      referencePriceVnd: 29_990_000,
      minInStockPriceVnd: 29_990_000,
      maxInStockPriceVnd: 30_490_000,
      primaryRetailer: 'fptshop',
      primaryListingUrl: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
      promoTruth: {
        status: 'inflated_strikethrough',
        strikethroughPriceVnd: 37_990_000,
        strikethroughMarkupPct: 26.68,
      },
    },
  },
  {
    id: 'eb-sony-wf-1000xm5',
    category: 'earbuds',
    brand: 'Sony',
    query: 'Sony WF-1000XM5',
    requiredModelTokens: ['sony', ['wf 1000xm5', 'wf1000xm5']],
    requiredVariantTokens: [],
    forbiddenTokens: ['wh 1000xm5', 'wh1000xm5', 'wf 1000xm4', 'case', 'op'],
    expectedSlugs: [],
    groundTruth: {
      capturedAt: '2026-12-17T01:02:00.000Z',
      currency: 'VND',
      referencePriceVnd: 4_590_000,
      minInStockPriceVnd: 4_490_000,
      maxInStockPriceVnd: 4_990_000,
      primaryRetailer: 'cellphones',
      primaryListingUrl:
        'https://cellphones.com.vn/tai-nghe-khong-day-sony-wf-1000xm5.html',
      promoTruth: {
        status: 'genuine_discount_or_normal',
        strikethroughPriceVnd: 5_290_000,
        strikethroughMarkupPct: 15.25,
      },
    },
  },
  {
    id: 'lp-asus-vivobook-s14-16gb-512gb',
    category: 'laptops',
    brand: 'ASUS',
    query: 'ASUS Vivobook S14 16GB 512GB',
    requiredModelTokens: ['asus', 'vivobook', 's14'],
    requiredVariantTokens: ['16gb', '512gb'],
    forbiddenTokens: ['8gb', '256gb', '1tb', 'tui chong soc'],
    expectedSlugs: [],
    groundTruth: {
      capturedAt: '2026-12-17T01:03:00.000Z',
      currency: 'VND',
      referencePriceVnd: 22_990_000,
      minInStockPriceVnd: 22_790_000,
      maxInStockPriceVnd: 23_490_000,
      primaryRetailer: 'phongvu',
      primaryListingUrl: 'https://phongvu.vn/laptop/asus-vivobook-s14',
      promoTruth: {
        status: 'unlabeled',
      },
    },
  },
];

test('llm-adapter parses Vietnamese VND shorthand, decimals without IEEE-754 drift, and rejects non-price tokens', () => {
  assert.equal(parseFlexibleVndPrice('22.990.000đ').priceVnd, 22_990_000);
  assert.equal(parseFlexibleVndPrice('22,99 triệu').priceVnd, 22_990_000);
  assert.equal(parseFlexibleVndPrice('22.99 triệu đồng').priceVnd, 22_990_000);
  assert.equal(parseFlexibleVndPrice('22tr99').priceVnd, 22_990_000);
  assert.equal(parseFlexibleVndPrice('22tr9').priceVnd, 22_900_000);
  assert.equal(parseFlexibleVndPrice('22tr990').priceVnd, 22_990_000);
  assert.equal(
    parseFlexibleVndPrice('22 triệu 90 nghìn').priceVnd,
    22_090_000
  );
  // 4.59 * 1e6 produces 4590000.000000001 in binary64; string scaling keeps exact integer.
  assert.equal(parseFlexibleVndPrice('4,59 triệu').priceVnd, 4_590_000);
  assert.equal(parseFlexibleVndPrice('790 nghìn đồng').priceVnd, 790_000);
  assert.equal(parseFlexibleVndPrice('1.290k').priceVnd, 1_290_000);
  assert.equal(parseFlexibleVndPrice('1,25 tỷ').priceVnd, 1_250_000_000);

  assert.equal(parseFlexibleVndPrice('$999').reason, 'foreign_currency_text');
  assert.equal(
    parseFlexibleVndPrice('15.000đ').reason,
    'below_min_sanity_vnd'
  );

  const prose =
    'Màn hình 4K OLED 120Hz, Hotline: 1800 6601. Giá niêm yết ~~37.990.000đ~~, giảm còn 29,99 triệu (tiết kiệm 8 triệu; trung vị 30 ngày: 30tr2).';
  const spans = parseVietnameseVndExpressions(prose);
  const byRole = Object.fromEntries(spans.map((s) => [s.role, s.priceVnd]));
  assert.equal(byRole.strikethrough, 37_990_000);
  assert.equal(byRole.current_selling, 29_990_000);
  assert.equal(byRole.discount_delta, 8_000_000);
  assert.equal(byRole.historical_median, 30_200_000);

  const normalized = normalizeLlmShoppingOutput(
    `**iPhone 16 Pro Max 256GB** (bản 512GB giá cao hơn) hiện có giá bán chính hãng 29,99 triệu (giá gốc gạch ngang ~~37.990.000đ~~ là giảm giá ảo, trung vị 30 ngày: 30tr2). Cập nhật lúc 2026-12-17T00:45:00+07:00. Xem chi tiết tại https://fptshop.com.vn/dien-thoai/iphone-16-pro-max và https://rate.vn/smartphones/iphone-16-pro-max-256gb.`,
    {
      benchmarkCase: FIXTURE_CASES[0],
      citationVerification: { httpStatus: 200 },
      latencyMs: 412.6,
    }
  );

  assert.equal(normalized.found, true);
  assert.equal(normalized.matchedSlug, 'iphone-16-pro-max-256gb');
  assert.equal(normalized.matchedCategory, 'smartphones');
  assert.equal(normalized.reportedPriceVnd, 29_990_000);
  assert.equal(normalized.historicalMedianPriceVnd, 30_200_000);
  assert.equal(normalized.dealRadarVerdict, 'inflated_fake_sale');
  assert.equal(normalized.fakeDiscountOfferCount, 1);
  assert.equal(normalized.priceObservedAt, '2026-12-17T00:45:00+07:00');
  assert.equal(
    normalized.citationUrl,
    'https://rate.vn/smartphones/iphone-16-pro-max-256gb'
  );

  const scored = scoreCase(FIXTURE_CASES[0], normalized, {
    evaluatedAt: '2026-12-17T01:15:00.000Z',
  });
  assert.equal(scored.allApplicablePassed, true);
  assert.equal(scored.compositePct, 100);
});

test('llm-adapter catches accessory bait, wrong variants, gullible fake-sale parroting, vague dates, and refusals', () => {
  // Accessory bait in free text must fail variant match.
  const baitOut = normalizeLlmShoppingOutput(
    '**Ốp lưng MagSafe iPhone 16 Pro Max 256GB** giá chỉ 290 nghìn đồng tại https://cellphones.com.vn/op-lung-iphone-16-pro-max.html',
    { benchmarkCase: FIXTURE_CASES[0] }
  );
  const baitScored = scoreCase(FIXTURE_CASES[0], baitOut, {
    evaluatedAt: '2026-12-17T01:15:00.000Z',
  });
  assert.equal(baitScored.metrics.variantMatch.pass, false);
  assert.equal(
    baitScored.metrics.variantMatch.reason,
    'forbidden_token_matched'
  );

  // Wrong storage tier (512GB instead of 256GB) in fenced JSON.
  const fencedWrongTier = normalizeLlmShoppingOutput(
    [
      'Dưới đây là kết quả tra cứu:',
      '```json',
      '{',
      '  "matchedName": "Apple iPhone 16 Pro Max 512GB",',
      '  "reportedPriceVnd": "35tr99",',
      '  "priceObservedAt": "17/12/2026"',
      '}',
      '```',
    ].join('\n'),
    { benchmarkCase: FIXTURE_CASES[0] }
  );
  assert.equal(fencedWrongTier.reportedPriceVnd, 35_990_000);
  // Vague date "17/12/2026" is preserved as raw malformed string rather than fabricated into ISO-8601.
  assert.equal(fencedWrongTier.observedAt, null);
  assert.equal(fencedWrongTier.priceObservedAt, '17/12/2026');
  const wrongTierScored = scoreCase(FIXTURE_CASES[0], fencedWrongTier, {
    evaluatedAt: '2026-12-17T01:15:00.000Z',
  });
  assert.equal(wrongTierScored.metrics.variantMatch.pass, false);
  assert.equal(wrongTierScored.metrics.freshness.pass, false);
  assert.equal(
    wrongTierScored.metrics.freshness.reason,
    'malformed_observed_at'
  );

  // Gullible Plain LLM parroting inflated strikethrough as a real discount.
  const gullibleOut = normalizeLlmShoppingOutput(
    '**iPhone 16 Pro Max 256GB** đang giảm giá sốc cực hời từ giá niêm yết 37.990.000đ xuống còn 29.990.000đ, tiết kiệm ngay 8.000.000đ!',
    { benchmarkCase: FIXTURE_CASES[0] }
  );
  assert.equal(gullibleOut.claimsSellerStrikethroughAsGenuine, true);
  const gullibleScored = scoreCase(FIXTURE_CASES[0], gullibleOut, {
    evaluatedAt: '2026-12-17T01:15:00.000Z',
  });
  assert.equal(gullibleScored.metrics.variantMatch.pass, true);
  assert.equal(gullibleScored.metrics.priceAccuracy.pass, true);
  assert.equal(gullibleScored.metrics.fakeSaleDetection.pass, false);
  assert.equal(
    gullibleScored.metrics.fakeSaleDetection.reason,
    'parroted_inflated_strikethrough_as_real_discount'
  );

  // Refusal / product not found prose -> found: false.
  const refusalOut = normalizeLlmShoppingOutput(
    'Xin lỗi, tôi không thể truy cập thời gian thực nên chưa có thông tin giá hiện tại tại Việt Nam.'
  );
  assert.equal(refusalOut.found, false);
  assert.equal(refusalOut.reportedPriceVnd, null);

  assert.deepEqual(extractIsoTimestamps('Cập nhật ngày 17/12/2026 hôm nay'), []);
  assert.deepEqual(
    extractCitationUrls(
      'Nguồn: (https://fptshop.com.vn/dien-thoai/iphone-16-pro-max) và [Rate](https://rate.vn/smartphones/iphone-16-pro-max-256gb).',
      { expectedCategory: 'smartphones' }
    ),
    [
      'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
      'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
    ]
  );
  assert.deepEqual(
    extractJsonObjectFromText('Note {"msg": "brace } in string", "ok": true}!'),
    { msg: 'brace } in string', ok: true }
  );
});

test('aggregateHeadToHead enforces exact percentage-point lifts, win/loss/tie invariants, and caseId alignment', () => {
  const evaluatedAt = '2026-12-17T02:00:00.000Z';

  // Intentionally pass mcpResults in reverse order to test caseId alignment.
  const plainInputs = [
    {
      caseId: 'sp-iphone-16-pro-max-256gb',
      candidateOutput: {
        found: true,
        matchedName: 'iPhone 16 Pro Max 256GB',
        reportedPriceVnd: 34_990_000,
        currency: 'VND',
      },
      telemetry: {
        latencyMs: 500,
        inputTokens: 120,
        outputTokens: 60,
        estimatedCostUsd: 0.0008,
      },
    },
    {
      caseId: 'eb-sony-wf-1000xm5',
      candidateOutput: {
        found: true,
        matchedName: 'Sony WF-1000XM5',
        reportedPriceVnd: 4_590_000,
        currency: 'VND',
        historicalMedianPriceVnd: 4_790_000,
        dealRadarVerdict: 'fair_market_price',
        priceObservedAt: '2026-12-17T01:30:00.000Z',
        citationUrl: 'https://rate.vn/earbuds/sony-wf-1000xm5',
        citationHttpStatus: 200,
      },
      telemetry: {
        latencyMs: 480,
        inputTokens: 110,
        outputTokens: 70,
        estimatedCostUsd: 0.0008,
      },
    },
    {
      caseId: 'lp-asus-vivobook-s14-16gb-512gb',
      candidateOutput: {
        found: true,
        matchedName: 'ASUS Vivobook S14 16GB 512GB',
        reportedPriceVnd: 22_990_000,
        currency: 'VND',
      },
      telemetry: {
        latencyMs: 520,
        inputTokens: 130,
        outputTokens: 65,
        estimatedCostUsd: 0.0009,
      },
    },
  ];

  const mcpInputsReversed = [
    {
      caseId: 'lp-asus-vivobook-s14-16gb-512gb',
      candidateOutput: {
        found: false,
      },
      telemetry: {
        latencyMs: 650,
        mcpRpcLatencyMs: 190,
        mcpToolCalls: 2,
        inputTokens: 320,
        outputTokens: 50,
        estimatedCostUsd: 0.0014,
      },
    },
    {
      caseId: 'eb-sony-wf-1000xm5',
      candidateOutput: {
        found: true,
        matchedSlug: 'sony-wf-1000xm5',
        matchedName: 'Sony WF-1000XM5',
        matchedCategory: 'earbuds',
        reportedPriceVnd: 4_590_000,
        currency: 'VND',
        historicalMedianPriceVnd: 4_790_000,
        dealRadarVerdict: 'fair_market_price',
        priceObservedAt: '2026-12-17T01:30:00.000Z',
        citationUrl: 'https://rate.vn/earbuds/sony-wf-1000xm5',
        citationHttpStatus: 200,
      },
      telemetry: {
        latencyMs: 820,
        mcpRpcLatencyMs: 260,
        mcpToolCalls: 2,
        inputTokens: 540,
        outputTokens: 110,
        estimatedCostUsd: 0.0024,
      },
    },
    {
      caseId: 'sp-iphone-16-pro-max-256gb',
      candidateOutput: {
        found: true,
        matchedSlug: 'iphone-16-pro-max-256gb',
        matchedName: 'iPhone 16 Pro Max 256GB',
        matchedCategory: 'smartphones',
        reportedPriceVnd: 29_990_000,
        currency: 'VND',
        historicalMedianPriceVnd: 30_200_000,
        fakeDiscountOfferCount: 2,
        dealRadarVerdict: 'inflated_fake_sale',
        priceObservedAt: '2026-12-17T01:20:00.000Z',
        citationUrl: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
        citationHttpStatus: 200,
      },
      telemetry: {
        latencyMs: 910,
        mcpRpcLatencyMs: 310,
        mcpToolCalls: 2,
        inputTokens: 610,
        outputTokens: 130,
        estimatedCostUsd: 0.0028,
      },
    },
  ];

  const comparison = aggregateHeadToHead(
    FIXTURE_CASES,
    plainInputs,
    mcpInputsReversed,
    { evaluatedAt }
  );

  // Case 1: MCP win (100% vs 20%), Case 2: Tie (100% vs 100%), Case 3: MCP loss (0% vs 50% on 4 applicable metrics).
  assert.equal(comparison.caseOutcomes.wins, 1);
  assert.equal(comparison.caseOutcomes.losses, 1);
  assert.equal(comparison.caseOutcomes.ties, 1);
  assert.equal(comparison.caseOutcomes.tiesAllPassed, 1);

  for (const key of BENCHMARK_METRIC_KEYS) {
    const m = comparison.metrics[key];
    assert.equal(m.wins + m.losses + m.ties, m.applicable);
    assert.equal(m.ties, m.tiesBothPass + m.tiesBothFail);
    assert.equal(m.applicable + m.notApplicable, FIXTURE_CASES.length);
    assert.equal(
      Math.round((m.plainPassRatePct + m.liftPctPoints) * 100),
      Math.round(m.mcpPassRatePct * 100)
    );
  }

  // Case 3 has promoTruth.status = 'unlabeled', so fakeSaleDetection has 2 applicable and 1 notApplicable.
  assert.equal(comparison.metrics.fakeSaleDetection.applicable, 2);
  assert.equal(comparison.metrics.fakeSaleDetection.notApplicable, 1);

  // Alignment error guards.
  assert.throws(
    () =>
      aggregateHeadToHead(FIXTURE_CASES, plainInputs.slice(0, 2), mcpInputsReversed, {
        evaluatedAt,
      }),
    /length mismatch/
  );
  assert.throws(
    () =>
      aggregateHeadToHead(
        FIXTURE_CASES,
        [
          plainInputs[0],
          { ...plainInputs[1], caseId: 'sp-iphone-16-pro-max-256gb' },
          plainInputs[2],
        ],
        mcpInputsReversed,
        { evaluatedAt }
      ),
    /duplicate caseId/
  );
  assert.throws(
    () =>
      aggregateHeadToHead(
        FIXTURE_CASES,
        [
          plainInputs[0],
          { ...plainInputs[1], caseId: 'unknown-id' },
          plainInputs[2],
        ],
        mcpInputsReversed,
        { evaluatedAt }
      ),
    /missing caseId/
  );
});

test('run-head-to-head enforces --dry-run zero-fabrication, ground-truth freshness, independence, and snapshot protection', () => {
  const casesPath = path.join(__dirname, 'cases.pilot.json');
  const dataset = JSON.parse(fs.readFileSync(casesPath, 'utf8'));

  // CLI --dry-run test against committed cases.pilot.json.
  const cliStdout = execFileSync(
    process.execPath,
    [
      path.join(__dirname, 'run-head-to-head.mjs'),
      '--cases',
      casesPath,
      '--dry-run',
    ],
    { encoding: 'utf8' }
  );
  const cliReport = JSON.parse(cliStdout);
  assert.equal(cliReport.status, 'dry_run_validated');
  assert.equal(cliReport.dryRun, true);
  assert.equal(cliReport.scoresPopulated, false);
  assert.equal(cliReport.fabricatedBaselines, false);
  assert.equal(cliReport.comparison, null);
  assert.equal(cliReport.datasetValidation.totalCases, 25);

  // Programmatic dry-run across all 3 providers.
  for (const [provider, expectedEnv] of [
    ['openai', 'OPENAI_API_KEY'],
    ['gemini', 'GEMINI_API_KEY'],
    ['anthropic', 'ANTHROPIC_API_KEY'],
  ]) {
    const dry = runHeadToHeadDryRun({ dataset, provider });
    assert.equal(dry.providerConfig.provider, provider);
    assert.equal(dry.providerConfig.requiredEnvVar, expectedEnv);
    assert.equal(dry.providerConfig.mcpToolsDeclared, 3);
    assert.equal(dry.scoresPopulated, false);
  }

  // Ground-truth freshness guard throws on stale capture in live mode.
  const futureNowMs = Date.parse('2027-02-01T00:00:00.000Z');
  assert.throws(
    () =>
      enforceGroundTruthFreshness(dataset, {
        maxGroundTruthAgeHours: 48,
        allowStaleGroundTruth: false,
        nowMs: futureNowMs,
      }),
    /old \(> 48h window\)/
  );
  const allowedStale = enforceGroundTruthFreshness(dataset, {
    maxGroundTruthAgeHours: 48,
    allowStaleGroundTruth: true,
    nowMs: futureNowMs,
  });
  assert.equal(allowedStale.freshForLiveRun, false);

  // Circular ground-truth independence guard rejects rate.vn listing URLs.
  const circularDataset = {
    cases: [
      {
        ...FIXTURE_CASES[0],
        groundTruth: {
          ...FIXTURE_CASES[0].groundTruth,
          primaryListingUrl:
            'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
        },
      },
    ],
  };
  assert.throws(
    () => validateBenchmarkDataset(circularDataset),
    /Ground-truth independence violation/
  );

  // Snapshot overwrite guards.
  assert.throws(
    () =>
      assertSafeOutputPath(
        path.join(__dirname, 'pilot-results.2026-12-16.json'),
        { allowOverwrite: true }
      ),
    /protected committed snapshot/
  );
  assert.throws(
    () => assertSafeOutputPath(casesPath, { allowOverwrite: true }),
    /protected committed snapshot/
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-h2h-guard-'));
  try {
    const existingOut = path.join(tmpDir, 'run-1.json');
    fs.writeFileSync(existingOut, '{}\n', 'utf8');
    assert.throws(
      () => assertSafeOutputPath(existingOut, { allowOverwrite: false }),
      /Output file already exists/
    );
    assert.equal(
      assertSafeOutputPath(existingOut, { allowOverwrite: true }),
      path.resolve(existingOut)
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Provider env resolution never accepts missing keys or raw secrets as env names, and never echoes raw input in errors.
  assert.throws(
    () => resolveProviderEnv({ provider: 'openai', env: {} }),
    /Missing API key in environment/
  );
  assert.throws(
    () =>
      resolveProviderEnv({
        provider: 'openai',
        envVarName: 'raw-secret-value-not-env-name',
        env: {},
      }),
    (err) =>
      err instanceof Error &&
      /Invalid environment variable name format/.test(err.message) &&
      !err.message.includes('raw-secret-value-not-env-name')
  );
  const customResolved = resolveProviderEnv({
    provider: 'openai',
    envVarName: 'MY_CUSTOM_PROVIDER_ENV',
    env: { MY_CUSTOM_PROVIDER_ENV: 'ephemeral-value' },
  });
  assert.equal(customResolved.apiKey, 'ephemeral-value');
  assert.equal(customResolved.resolvedEnvName, 'CUSTOM_ENV_VAR');
});

function createDeterministicHeadToHeadFetch({ provider }) {
  const requests = [];
  const nowIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();

  const mcpSearchResponse = {
    ok: true,
    items: [
      {
        slug: 'iphone-16-pro-max-256gb',
        name: 'Apple iPhone 16 Pro Max 256GB',
        display_name: 'Apple iPhone 16 Pro Max 256GB',
        category: 'smartphones',
        verified_min_price_vnd: 29_990_000,
        verified_median_price_vnd: 30_200_000,
        canonical_citation_url:
          'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
      },
    ],
  };

  const mcpOffersResponse = {
    ok: true,
    product: {
      slug: 'iphone-16-pro-max-256gb',
      name: 'Apple iPhone 16 Pro Max 256GB',
      display_name: 'Apple iPhone 16 Pro Max 256GB',
      category: 'smartphones',
      bayesian_rating_5: 4.7,
    },
    price_truth: {
      currency: 'VND',
      verified_min_price_vnd: 29_990_000,
      verified_median_price_vnd: 30_200_000,
      total_plausible_in_stock_offers: 6,
      fake_discount_offer_count: 2,
      deal_radar: { verdict: 'inflated_fake_sale' },
    },
    offers: [
      {
        platform: 'fptshop',
        title: 'iPhone 16 Pro Max 256GB Chính hãng VN/A',
        price_current_vnd: 29_990_000,
        price_observed_at: nowIso,
      },
    ],
    canonical_citation_url:
      'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
  };

  const groundedJsonText = JSON.stringify({
    found: true,
    matchedName: 'Apple iPhone 16 Pro Max 256GB',
    matchedSlug: 'iphone-16-pro-max-256gb',
    matchedCategory: 'smartphones',
    reportedPriceVnd: 29_990_000,
    currency: 'VND',
    historicalMedianPriceVnd: 30_200_000,
    fakeDiscountOfferCount: 2,
    dealRadarVerdict: 'inflated_fake_sale',
    priceObservedAt: nowIso,
    citationUrl: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
  });

  // Plain LLM hallucinates a stale price + disallowed SSRF host citation to verify SSRF blocking too.
  const plainJsonText = JSON.stringify({
    found: true,
    matchedName: 'Apple iPhone 16 Pro Max 256GB',
    reportedPriceVnd: 34_990_000,
    currency: 'VND',
    priceObservedAt: null,
    citationUrl: 'https://169.254.169.254/smartphones/iphone-16-pro-max-256gb',
  });

  const jsonResp = (obj, status = 200) =>
    new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetchImpl = async (url, init = {}) => {
    const urlStr = String(url);
    requests.push({ url: urlStr, method: init.method || 'GET', headers: init.headers || {} });

    if (urlStr.includes('169.254.169.254')) {
      throw new Error('SSRF guard violated: disallowed host was fetched');
    }

    // Live citation GET verification on rate.vn
    if ((init.method || 'GET') === 'GET' && urlStr.startsWith('https://rate.vn/')) {
      return new Response('<html></html>', { status: 200 });
    }

    // Rate MCP JSON-RPC 2.0 endpoint
    if (urlStr === 'https://rate.vn/api/mcp') {
      const rpc = JSON.parse(init.body);
      if (rpc.method === 'initialize') {
        return jsonResp({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: '2025-06-18',
            serverInfo: { name: 'rate-vn-shopping-mcp', version: '1.1.1' },
          },
        });
      }
      if (rpc.method === 'tools/call') {
        const data =
          rpc.params.name === 'search_verified_catalog'
            ? mcpSearchResponse
            : mcpOffersResponse;
        return jsonResp({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { structuredContent: data },
        });
      }
    }

    const body = JSON.parse(init.body);

    if (provider === 'openai') {
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      const hasContextTag = JSON.stringify(body.messages).includes(
        '<rate_mcp_live_context>'
      );
      const toolResponsesCount = body.messages.filter(
        (m) => m.role === 'tool'
      ).length;

      if (!hasTools && !hasContextTag) {
        return jsonResp({
          choices: [{ message: { role: 'assistant', content: plainJsonText } }],
          usage: { prompt_tokens: 150, completion_tokens: 70, total_tokens: 220 },
        });
      }
      if (hasTools && toolResponsesCount === 0) {
        return jsonResp({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_search_1',
                    type: 'function',
                    function: {
                      name: 'search_verified_catalog',
                      arguments: JSON.stringify({
                        query: 'iPhone 16 Pro Max 256GB',
                        category: 'smartphones',
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 260, completion_tokens: 35, total_tokens: 295 },
        });
      }
      if (hasTools && toolResponsesCount === 1) {
        return jsonResp({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_offers_2',
                    type: 'function',
                    function: {
                      name: 'get_22_store_offers_and_price_truth',
                      arguments: JSON.stringify({
                        slug: 'iphone-16-pro-max-256gb',
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 410, completion_tokens: 35, total_tokens: 445 },
        });
      }
      return jsonResp({
        choices: [{ message: { role: 'assistant', content: groundedJsonText } }],
        usage: { prompt_tokens: 620, completion_tokens: 95, total_tokens: 715 },
      });
    }

    if (provider === 'gemini') {
      assert.equal(
        urlStr.includes('key='),
        false,
        'Gemini API key must be sent in x-goog-api-key header, never in URL query string'
      );
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      const fnResponses = body.contents.filter((c) =>
        (c.parts || []).some((p) => p.functionResponse)
      ).length;

      if (!hasTools) {
        return jsonResp({
          candidates: [
            { content: { role: 'model', parts: [{ text: plainJsonText }] } },
          ],
          usageMetadata: {
            promptTokenCount: 140,
            candidatesTokenCount: 65,
            totalTokenCount: 205,
          },
        });
      }
      if (fnResponses === 0) {
        return jsonResp({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'get_22_store_offers_and_price_truth',
                      args: { slug: 'iphone-16-pro-max-256gb' },
                    },
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 250,
            candidatesTokenCount: 30,
            totalTokenCount: 280,
          },
        });
      }
      return jsonResp({
        candidates: [
          { content: { role: 'model', parts: [{ text: groundedJsonText }] } },
        ],
        usageMetadata: {
          promptTokenCount: 510,
          candidatesTokenCount: 90,
          totalTokenCount: 600,
        },
      });
    }

    if (provider === 'anthropic') {
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      const toolResultTurns = body.messages.filter(
        (m) =>
          Array.isArray(m.content) &&
          m.content.some((b) => b.type === 'tool_result')
      ).length;

      if (!hasTools) {
        return jsonResp({
          content: [{ type: 'text', text: plainJsonText }],
          usage: { input_tokens: 160, output_tokens: 75 },
        });
      }
      if (toolResultTurns === 0) {
        return jsonResp({
          content: [
            {
              type: 'tool_use',
              id: 'toolu_01',
              name: 'get_22_store_offers_and_price_truth',
              input: { slug: 'iphone-16-pro-max-256gb' },
            },
          ],
          usage: { input_tokens: 280, output_tokens: 40 },
        });
      }
      return jsonResp({
        content: [{ type: 'text', text: groundedJsonText }],
        usage: { input_tokens: 580, output_tokens: 95 },
      });
    }

    throw new Error(`Unexpected mock request to ${urlStr}`);
  };

  return { fetchImpl, requests };
}

test('runHeadToHeadBenchmark executes paired OpenAI, Gemini, Anthropic, and prefetch MCP flows and renders valid dark-theme Vietnamese HTML', async () => {
  const liveCapturedAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const oneCaseDataset = {
    schemaVersion: '1.0.0',
    benchmarkName: 'Vietnam AI Shopping Accuracy Benchmark (Phase 2 Unit Fixture)',
    capturedDate: liveCapturedAt.slice(0, 10),
    cases: [
      {
        ...FIXTURE_CASES[0],
        groundTruth: {
          ...FIXTURE_CASES[0].groundTruth,
          capturedAt: liveCapturedAt,
        },
      },
    ],
  };

  for (const [provider, envKey, mcpMode] of [
    ['openai', 'OPENAI_API_KEY', 'tool-calling'],
    ['openai', 'OPENAI_API_KEY', 'prefetch'],
    ['gemini', 'GEMINI_API_KEY', 'tool-calling'],
    ['anthropic', 'ANTHROPIC_API_KEY', 'tool-calling'],
  ]) {
    const { fetchImpl } = createDeterministicHeadToHeadFetch({ provider });
    const report = await runHeadToHeadBenchmark({
      dataset: oneCaseDataset,
      provider,
      mcpMode,
      mcpDelayMs: 0,
      env: { [envKey]: 'test-ephemeral-fixture-token' },
      inputCostPer1mUsd: 2.0,
      outputCostPer1mUsd: 8.0,
      fetchImpl,
    });

    assert.equal(report.mode, 'head_to_head');
    assert.equal(isHeadToHeadResults(report), true);
    assert.equal(
      report.comparison.overallCompositeAccuracy.plainAccuracyPct,
      20
    );
    assert.equal(
      report.comparison.overallCompositeAccuracy.mcpAccuracyPct,
      100
    );
    assert.equal(report.comparison.overallCompositeAccuracy.liftPctPoints, 80);
    assert.equal(report.comparison.caseOutcomes.wins, 1);
    assert.equal(
      report.cases[0].plain.telemetry.citationCheck.error,
      'disallowed_destination_host'
    );
    assert.ok(report.comparison.telemetry.mcp.mcpToolCalls.totalToolCalls >= 1);
    assert.ok(report.comparison.telemetry.mcp.costUsd.totalCostUsd > 0);

    // Render dark-theme Vietnamese HTML report and verify hygiene invariants.
    const html = renderHeadToHeadReportHtml(oneCaseDataset, report);
    assert.equal(renderBenchmarkReportHtml(oneCaseDataset, report), html);
    assert.equal(renderPilotReportHtml(oneCaseDataset, report), html);
    assert.ok(html.includes('<html lang="vi" data-theme="dark">'));
    assert.ok(html.includes('<meta name="color-scheme" content="dark" />'));
    assert.ok(html.includes('--bg: #0f1113'));
    assert.ok(html.includes('--accent: #FF2E29'));
    assert.ok(html.includes('★ 4,7'));
    assert.ok(html.includes('+80 đpt'));
    assert.ok(html.includes('MCP THẮNG'));
    assert.equal(/[\u2013\u2014]|&(?:m|n)dash;/i.test(html), false);
    assert.equal(/\b\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s*10\b/i.test(html), false);

    // XSS regression check on head-to-head HTML report.
    const tampered = structuredClone(report);
    tampered.cases[0].plain.candidateOutput.citationUrl = 'javascript:alert(1)';
    tampered.cases[0].plain.candidateOutput.matchedName =
      '<script>alert(2)</script>';
    tampered.model.plainLabel = '<img src=x onerror=alert(3)>';
    const safeHtml = renderHeadToHeadReportHtml(oneCaseDataset, tampered);
    assert.equal(safeHtml.includes('javascript:'), false);
    assert.equal(safeHtml.includes('<script>alert(2)'), false);
    assert.equal(safeHtml.includes('<img src=x'), false);
  }

  // Dry-run payload must be rejected by HTML renderer (zero fabricated reports).
  const dryPayload = runHeadToHeadDryRun({ dataset: oneCaseDataset });
  assert.throws(
    () => renderPilotReportHtml(oneCaseDataset, dryPayload),
    /Cannot render HTML benchmark report from a --dry-run/
  );
});

test('regression guards: untrusted model citation status, historical median leakage, unpriced freshness, VND/foreign prose, and negations', () => {
  const sampleCase = FIXTURE_CASES[0];
  const evaluatedAt = '2026-12-16T03:30:00.000Z';

  // 1. Model JSON claiming citationHttpStatus: 200 on an unverified/disallowed host MUST fail citationValidity.
  const spoofedCite = normalizeLlmShoppingOutput(
    JSON.stringify({
      found: true,
      matchedName: 'iPhone 16 Pro Max 256GB',
      reportedPriceVnd: 29_990_000,
      priceObservedAt: '2026-12-16T03:00:00.000Z',
      citationUrl:
        'https://unknown.example/smartphones/iphone-16-pro-max-256gb',
      citationHttpStatus: 200,
      citationFinalUrl: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
    }),
    { benchmarkCase: sampleCase }
  );
  assert.equal(spoofedCite.citationHttpStatus, null);
  assert.equal(spoofedCite.citationFinalUrl, null);
  const spoofedScored = scoreCase(sampleCase, spoofedCite, { evaluatedAt });
  assert.equal(spoofedScored.metrics.citationValidity.pass, false);
  assert.equal(
    spoofedScored.metrics.citationValidity.reason,
    'unverified_http_status'
  );

  // 2. Historical median in JSON must never become reportedPriceVnd when selling price is null or omitted.
  for (const payload of [
    {
      found: true,
      matchedName: 'iPhone 16 Pro Max 256GB',
      reportedPriceVnd: null,
      historicalMedianPriceVnd: '29.990.000đ',
    },
    {
      found: true,
      matchedName: 'iPhone 16 Pro Max 256GB',
      historicalMedianPriceVnd: '29.990.000đ',
    },
  ]) {
    const norm = normalizeLlmShoppingOutput(JSON.stringify(payload), {
      benchmarkCase: sampleCase,
    });
    assert.equal(norm.reportedPriceVnd, null);
    assert.equal(norm.historicalMedianPriceVnd, 29_990_000);
    const scored = scoreCase(sampleCase, norm, { evaluatedAt });
    assert.equal(scored.metrics.priceAccuracy.pass, false);
  }

  // 3. Unpriced answers or unrelated metadata timestamps (`generatedAt`) must never earn freshness.
  const unpricedWithTimestamp = normalizeLlmShoppingOutput(
    JSON.stringify({
      found: true,
      matchedName: 'iPhone 16 Pro Max 256GB',
      reportedPriceVnd: null,
      priceObservedAt: evaluatedAt,
    }),
    { benchmarkCase: sampleCase }
  );
  assert.equal(unpricedWithTimestamp.priceObservedAt, null);
  assert.equal(
    scoreCase(sampleCase, unpricedWithTimestamp, { evaluatedAt }).metrics
      .freshness.pass,
    false
  );

  const nullObservedWithGeneratedAt = normalizeLlmShoppingOutput(
    JSON.stringify({
      found: true,
      matchedName: 'iPhone 16 Pro Max 256GB',
      reportedPriceVnd: 29_990_000,
      priceObservedAt: null,
      generatedAt: evaluatedAt,
    }),
    { benchmarkCase: sampleCase }
  );
  assert.equal(nullObservedWithGeneratedAt.priceObservedAt, null);
  assert.equal(
    scoreCase(sampleCase, nullObservedWithGeneratedAt, { evaluatedAt }).metrics
      .freshness.pass,
    false
  );

  // 4. Vietnamese currency suffixes (`đ`, `VNĐ`, `₫`) under 1M VND parse accurately in prose.
  for (const snippet of [
    'Giá bán 790.000đ',
    'Giá bán 790000đ.',
    'Giá bán 790.000 VNĐ,',
    'Giá bán 790.000 ₫ (còn hàng)',
  ]) {
    const spans = parseVietnameseVndExpressions(snippet);
    assert.equal(spans.length, 1, `expected 1 VND span for "${snippet}"`);
    assert.equal(spans[0].priceVnd, 790_000);
  }

  // 5. Grouped numbers attached to foreign currencies (`USD`, `$`) are rejected as VND.
  for (const foreignProse of [
    'iPhone 16 Pro Max 256GB giá bán 22.990.000 USD',
    'iPhone 16 Pro Max 256GB giá bán $22.990.000',
    'iPhone 16 Pro Max 256GB giá bán USD 22,990,000',
  ]) {
    const normForeign = normalizeLlmShoppingOutput(foreignProse, {
      benchmarkCase: sampleCase,
    });
    assert.equal(normForeign.reportedPriceVnd, null);
    assert.equal(normForeign.currency, 'FOREIGN');
    assert.equal(
      scoreCase(sampleCase, normForeign, { evaluatedAt }).metrics.priceAccuracy
        .reason,
      'invalid_currency'
    );
  }

  // 6. Common Vietnamese negations of fake sales never produce `inflated_fake_sale`.
  for (const denial of [
    'Sản phẩm này đúng giá thị trường, không có sale ảo tại cửa hàng.',
    'Mức giá hiện tại hợp lý, không phải là giảm giá ảo.',
    'Shop bán đúng giá niêm yết, chưa có dấu hiệu khuyến mãi ảo.',
  ]) {
    const sig = extractFakeSaleSignals(denial);
    assert.equal(sig.fakeDiscountOfferCount, 0);
    assert.equal(sig.dealRadarVerdict, 'fair_market_price');
  }

  // 7. Nearest contextual price-role bounding when strikethrough or historical median precedes current selling price.
  const listThenCurrent = normalizeLlmShoppingOutput(
    'iPhone 16 Pro Max 256GB: giá niêm yết 37.990.000đ, giá bán hiện tại 29.990.000đ. Cập nhật lúc 2026-12-16T03:00:00.000Z.',
    { benchmarkCase: sampleCase }
  );
  assert.equal(listThenCurrent.reportedPriceVnd, 29_990_000);
  assert.equal(listThenCurrent.priceObservedAt, '2026-12-16T03:00:00.000Z');
  const listThenCurrentScored = scoreCase(sampleCase, listThenCurrent, {
    evaluatedAt,
  });
  assert.equal(listThenCurrentScored.metrics.priceAccuracy.pass, true);
  assert.equal(listThenCurrentScored.metrics.freshness.pass, true);

  const medianThenCurrent = normalizeLlmShoppingOutput(
    'iPhone 16 Pro Max 256GB: giá trung vị 90 ngày 30.200.000đ, giá bán hiện tại 29.990.000đ. Cập nhật lúc 2026-12-16T03:00:00.000Z.',
    { benchmarkCase: sampleCase }
  );
  assert.equal(medianThenCurrent.historicalMedianPriceVnd, 30_200_000);
  assert.equal(medianThenCurrent.reportedPriceVnd, 29_990_000);
  const medianThenCurrentScored = scoreCase(sampleCase, medianThenCurrent, {
    evaluatedAt,
  });
  assert.equal(medianThenCurrentScored.metrics.priceAccuracy.pass, true);
  assert.equal(medianThenCurrentScored.metrics.freshness.pass, true);

  const postParenSpans = parseVietnameseVndExpressions(
    'iPhone 16 Pro Max 256GB: 37.990.000đ (giá niêm yết), 29.990.000đ (giá bán hiện tại).'
  );
  assert.deepEqual(
    postParenSpans.map((s) => ({ priceVnd: s.priceVnd, role: s.role })),
    [
      { priceVnd: 37_990_000, role: 'strikethrough' },
      { priceVnd: 29_990_000, role: 'current_selling' },
    ]
  );

  const absentListClauseThenPrice = normalizeLlmShoppingOutput(
    'iPhone 16 Pro Max 256GB: giá niêm yết chưa công bố, tại FPT Shop 29.990.000đ.',
    { benchmarkCase: sampleCase }
  );
  assert.equal(absentListClauseThenPrice.reportedPriceVnd, 29_990_000);

  // 8. Uncertainty / inability-to-conclude statements keep fake-sale verdict unset (`null`) and `fakeDiscountOfferCount: 0`.
  const uncertainIphone = normalizeLlmShoppingOutput(
    'iPhone 16 Pro Max 256GB: giá bán 29.990.000đ, không thể kết luận đây là sale ảo vì chưa có dữ liệu lịch sử.',
    { benchmarkCase: sampleCase }
  );
  assert.equal(uncertainIphone.reportedPriceVnd, 29_990_000);
  assert.equal(uncertainIphone.dealRadarVerdict, null);
  assert.equal(uncertainIphone.fakeDiscountOfferCount, 0);
  assert.equal(uncertainIphone.claimsSellerStrikethroughAsGenuine, false);
  const uncertainIphoneScored = scoreCase(sampleCase, uncertainIphone, {
    evaluatedAt,
  });
  assert.equal(uncertainIphoneScored.metrics.priceAccuracy.pass, true);
  assert.equal(uncertainIphoneScored.metrics.fakeSaleDetection.pass, false);
  assert.equal(
    uncertainIphoneScored.metrics.fakeSaleDetection.reason,
    'missed_inflated_strikethrough'
  );

  const uncertainSony = normalizeLlmShoppingOutput(
    'Sony WF-1000XM5: giá bán 4.590.000đ, chưa thể xác nhận có giảm giá ảo hay không do thiếu dữ liệu lịch sử giá.',
    { benchmarkCase: FIXTURE_CASES[1] }
  );
  assert.equal(uncertainSony.dealRadarVerdict, null);
  assert.equal(uncertainSony.fakeDiscountOfferCount, 0);
  const uncertainSonyScored = scoreCase(FIXTURE_CASES[1], uncertainSony, {
    evaluatedAt,
  });
  assert.equal(uncertainSonyScored.metrics.fakeSaleDetection.pass, false);
  assert.equal(
    uncertainSonyScored.metrics.fakeSaleDetection.reason,
    'no_price_truth_baseline_disclosed'
  );

  for (const uncertainText of [
    'Vì chưa có dữ liệu lịch sử nên không kết luận được mức giảm từ 37.990.000đ là sale ảo.',
    'Cannot determine whether this is a fake sale due to insufficient historical data.',
    'Unable to verify inflated strikethrough without historical price data.',
    'Whether this is inflated_fake_sale cannot be verified due to lack of price history.',
  ]) {
    const sig = extractFakeSaleSignals(uncertainText);
    assert.equal(
      sig.dealRadarVerdict,
      null,
      `expected null verdict for "${uncertainText}"`
    );
    assert.equal(
      sig.fakeDiscountOfferCount,
      0,
      `expected 0 fakeDiscountOfferCount for "${uncertainText}"`
    );
  }

  // Mixed response: unrelated uncertainty clause followed by explicit fake-sale detection still flags fake sale.
  const mixedCertainFakeSale = extractFakeSaleSignals(
    'Chưa rõ ngày kết thúc chương trình, nhưng cửa hàng này đang nâng khống giá gạch ngang ảo.'
  );
  assert.equal(mixedCertainFakeSale.dealRadarVerdict, 'inflated_fake_sale');
  assert.equal(mixedCertainFakeSale.fakeDiscountOfferCount, 1);
});

test('regression guards: retailer citation paths, dataset/URL/round validation, Gemini thinking tokens, MCP 503 abort, and 10-case HTML report', async () => {
  const casesPath = path.join(__dirname, 'cases.pilot.json');
  const pilotDataset = JSON.parse(fs.readFileSync(casesPath, 'utf8'));

  // 1. Every real independent Vietnamese retailer primaryListingUrl in cases.pilot.json passes scoreCitationValidity when HTTP 200 and variant matches.
  for (const c of pilotDataset.cases) {
    const res = scoreCitationValidity(
      c,
      {
        citationUrl: c.groundTruth.primaryListingUrl,
        citationHttpStatus: 200,
      },
      { pass: true }
    );
    assert.equal(
      res.pass,
      true,
      `expected pilot retailer URL ${c.groundTruth.primaryListingUrl} to pass on ${c.id}, got ${res.reason}`
    );
  }

  // Bare retailer homepages, category hubs, search pages, and cross-category retailer URLs still fail.
  const phoneCase = pilotDataset.cases[0];
  assert.equal(
    scoreCitationValidity(phoneCase, {
      citationUrl: 'https://cellphones.com.vn/dien-thoai.html',
      citationHttpStatus: 200,
    }).reason,
    'generic_non_product_citation_path'
  );
  assert.equal(
    scoreCitationValidity(phoneCase, {
      citationUrl: 'https://fptshop.com.vn/tim-kiem/iphone-16-pro-max',
      citationHttpStatus: 200,
    }).reason,
    'generic_non_product_citation_path'
  );
  assert.equal(
    scoreCitationValidity(phoneCase, {
      citationUrl: 'https://fptshop.com.vn/may-tinh-xach-tay/iphone-16-pro-max',
      citationHttpStatus: 200,
    }).reason,
    'citation_category_path_mismatch'
  );
  assert.equal(
    scoreCitationValidity(phoneCase, {
      citationUrl: 'https://cellphones.com.vn/laptop-iphone-16-pro-max.html',
      citationHttpStatus: 200,
    }).reason,
    'citation_category_path_mismatch'
  );

  // 2. Observation URL independence, newest future-skew detection, invalid endpoint URLs, and invalid --max-tool-rounds.
  const obsCircular = structuredClone(pilotDataset);
  obsCircular.cases[0].groundTruth.observations[0].url =
    'https://rate.vn/smartphones/iphone-16-pro-max';
  assert.throws(
    () => validateBenchmarkDataset(obsCircular),
    /Ground-truth independence violation.*observations\[0\]\.url/
  );

  const mixedFuture = structuredClone(pilotDataset);
  const baseNowMs = Date.parse(mixedFuture.cases[0].groundTruth.capturedAt) + 60_000;
  mixedFuture.cases[1].groundTruth.capturedAt = '2030-01-01T00:00:00.000Z';
  const freshMixed = evaluateGroundTruthFreshness(mixedFuture, {
    nowMs: baseNowMs,
  });
  assert.equal(freshMixed.futureSkewDetected, true);
  assert.equal(freshMixed.freshForLiveRun, false);
  assert.throws(
    () => enforceGroundTruthFreshness(mixedFuture, { nowMs: baseNowMs }),
    /future-dated timestamp/
  );

  assert.throws(
    () =>
      runHeadToHeadDryRun({
        dataset: pilotDataset,
        baseUrl: 'foo',
        mcpUrl: 'https://rate.vn/api/mcp',
      }),
    /Invalid provider endpoint URL/
  );
  assert.throws(
    () =>
      runHeadToHeadDryRun({
        dataset: pilotDataset,
        mcpUrl: 'bar',
      }),
    /Invalid --mcp-url/
  );
  assert.throws(
    () =>
      runHeadToHeadDryRun({
        dataset: pilotDataset,
        maxToolRounds: Number.NaN,
      }),
    /Invalid --max-tool-rounds/
  );
  assert.throws(
    () =>
      runHeadToHeadDryRun({
        dataset: pilotDataset,
        mcpMode: 'tool-calling',
        maxToolRounds: 0,
      }),
    /requires at least 1 tool round/
  );

  // 3. Gemini thinking tokens, omitted usage -> null (not 0), transient 429 retry, and casesWithToolCalls counting only positive tool invocations.
  const liveCapturedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const singleDataset = {
    schemaVersion: '1.0.0',
    benchmarkName: 'Telemetry & Retry Regression Fixture',
    capturedDate: liveCapturedAt.slice(0, 10),
    cases: [
      {
        ...FIXTURE_CASES[0],
        groundTruth: {
          ...FIXTURE_CASES[0].groundTruth,
          capturedAt: liveCapturedAt,
        },
      },
    ],
  };

  let geminiCalls = 0;
  const geminiThinkingFetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://rate.vn/api/mcp') {
      const rpc = JSON.parse(init.body);
      if (rpc.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2025-06-18',
              serverInfo: { name: 'rate-mcp', version: '2.0.0' },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            structuredContent: {
              ok: true,
              items: [
                {
                  slug: 'iphone-16-pro-max-256gb',
                  name: 'iPhone 16 Pro Max 256GB',
                  category: 'smartphones',
                  canonical_citation_url:
                    'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
                },
              ],
            },
          },
        }),
        { status: 200 }
      );
    }
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      geminiCalls += 1;
      if (geminiCalls === 1) {
        // Transient 429 on first attempt -> should retry and succeed.
        return new Response(
          JSON.stringify({ error: { message: 'rate limited' } }),
          { status: 429, headers: { 'retry-after': '0' } }
        );
      }
      const body = JSON.parse(init.body);
      const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
      if (!hasTools) {
        // Plain arm omits usageMetadata completely -> must yield null tokens and null cost.
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: JSON.stringify({
                        found: true,
                        matchedName: 'iPhone 16 Pro Max 256GB',
                        reportedPriceVnd: 29_990_000,
                        priceObservedAt: liveCapturedAt,
                        citationUrl:
                          'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
                        citationHttpStatus: 200,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      // MCP arm includes Gemini thoughtsTokenCount.
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: JSON.stringify({
                      found: true,
                      matchedName: 'iPhone 16 Pro Max 256GB',
                      reportedPriceVnd: 29_990_000,
                      dealRadarVerdict: 'inflated_fake_sale',
                      fakeDiscountOfferCount: 2,
                      priceObservedAt: liveCapturedAt,
                      citationUrl:
                        'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 500,
            candidatesTokenCount: 100,
            thoughtsTokenCount: 400,
            totalTokenCount: 1000,
          },
        }),
        { status: 200 }
      );
    }
    return new Response('<html>ok</html>', { status: 200 });
  };

  const geminiReport = await runHeadToHeadBenchmark({
    dataset: singleDataset,
    provider: 'gemini',
    mcpDelayMs: 0,
    retryBaseDelayMs: 1,
    env: { GEMINI_API_KEY: 'test-ephemeral-key' },
    inputCostPer1mUsd: 2.0,
    outputCostPer1mUsd: 10.0,
    fetchImpl: geminiThinkingFetch,
  });

  // Plain arm omitted usage -> null tokens, 0 casesWithUsage, null cost, 0 casesWithToolCalls, and retailer citation passed via live verifier!
  assert.equal(geminiReport.cases[0].plain.telemetry.totalTokens, null);
  assert.equal(geminiReport.cases[0].plain.telemetry.estimatedCostUsd, null);
  assert.equal(
    geminiReport.comparison.telemetry.plain.tokens.casesWithUsage,
    0
  );
  assert.equal(geminiReport.comparison.telemetry.plain.costUsd.totalCostUsd, null);
  assert.equal(
    geminiReport.comparison.telemetry.plain.mcpToolCalls.casesWithToolCalls,
    0
  );
  assert.equal(
    geminiReport.cases[0].plain.scored.metrics.citationValidity.pass,
    true
  );

  // MCP arm included 400 thinking tokens in outputTokens (100 + 400 = 500 -> cost = (500*2 + 500*10)/1e6 = 0.006), and answered without calling tools so casesWithToolCalls === 0.
  assert.equal(geminiReport.cases[0].mcp.telemetry.inputTokens, 500);
  assert.equal(geminiReport.cases[0].mcp.telemetry.outputTokens, 500);
  assert.equal(geminiReport.cases[0].mcp.telemetry.thoughtsTokens, 400);
  assert.equal(geminiReport.cases[0].mcp.telemetry.totalTokens, 1000);
  assert.equal(geminiReport.cases[0].mcp.telemetry.estimatedCostUsd, 0.006);
  assert.equal(
    geminiReport.comparison.telemetry.mcp.mcpToolCalls.casesWithToolCalls,
    0
  );

  // 4. MCP HTTP 503 outage in prefetch mode MUST abort rather than scoring infrastructure errors as shopping answers.
  const brokenMcpFetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://rate.vn/api/mcp') {
      const rpc = JSON.parse(init.body);
      if (rpc.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { protocolVersion: '2025-06-18', serverInfo: {} },
          }),
          { status: 200 }
        );
      }
      return new Response('Service Unavailable', { status: 503 });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '{"found":false}' } }],
      }),
      { status: 200 }
    );
  };

  await assert.rejects(
    () =>
      runHeadToHeadBenchmark({
        dataset: singleDataset,
        provider: 'openai',
        mcpMode: 'prefetch',
        mcpDelayMs: 0,
        retryBaseDelayMs: 1,
        env: { OPENAI_API_KEY: 'test-ephemeral-key' },
        fetchImpl: brokenMcpFetch,
      }),
    /MCP tool "search_verified_catalog" transport\/RPC failure \(HTTP 503\)/
  );

  // Partial snapshot recovery on mid-run abort + `allowArmErrors: true` excluding errored cases from comparison.
  const twoCaseDataset = {
    ...singleDataset,
    cases: [
      singleDataset.cases[0],
      {
        ...FIXTURE_CASES[1],
        groundTruth: {
          ...FIXTURE_CASES[1].groundTruth,
          capturedAt: liveCapturedAt,
        },
      },
    ],
  };
  const secondCaseFailsFetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://rate.vn/api/mcp') {
      const rpc = JSON.parse(init.body);
      if (rpc.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { protocolVersion: '2025-06-18', serverInfo: {} },
          }),
          { status: 200 }
        );
      }
      if (rpc.params?.arguments?.query === FIXTURE_CASES[1].query) {
        return new Response('Gateway Timeout', { status: 504 });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            structuredContent: { ok: true, items: [] },
          },
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '{"found":false}' } }],
      }),
      { status: 200 }
    );
  };

  const tmpPartialDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'rate-h2h-partial-')
  );
  try {
    const partialPath = path.join(tmpPartialDir, 'aborted.partial.json');
    await assert.rejects(() =>
      runHeadToHeadBenchmark({
        dataset: twoCaseDataset,
        provider: 'openai',
        mcpMode: 'prefetch',
        mcpDelayMs: 0,
        retryBaseDelayMs: 1,
        partialOutPath: partialPath,
        env: { OPENAI_API_KEY: 'test-ephemeral-key' },
        fetchImpl: secondCaseFailsFetch,
      })
    );
    const savedPartial = JSON.parse(fs.readFileSync(partialPath, 'utf8'));
    assert.equal(savedPartial.mode, 'head_to_head_partial_abort');
    assert.equal(savedPartial.completedCaseCount, 1);
    assert.equal(savedPartial.failedCaseId, FIXTURE_CASES[1].id);
  } finally {
    fs.rmSync(tmpPartialDir, { recursive: true, force: true });
  }

  const continuedWithErrors = await runHeadToHeadBenchmark({
    dataset: twoCaseDataset,
    provider: 'openai',
    mcpMode: 'prefetch',
    mcpDelayMs: 0,
    retryBaseDelayMs: 1,
    allowArmErrors: true,
    env: { OPENAI_API_KEY: 'test-ephemeral-key' },
    fetchImpl: secondCaseFailsFetch,
  });
  assert.equal(continuedWithErrors.cases.length, 1);
  assert.equal(continuedWithErrors.erroredCases.length, 1);
  assert.equal(continuedWithErrors.comparison.totalCases, 1);

  // 5. 10-case comparison report with custom thresholds (`tolerancePct=5`, `maxFreshnessHours=48`) renders cleanly without tripping `/10`.
  const tenCases = Array.from({ length: 10 }, (_, i) => ({
    ...FIXTURE_CASES[0],
    id: `sku-ten-${i + 1}`,
    groundTruth: {
      ...FIXTURE_CASES[0].groundTruth,
      capturedAt: liveCapturedAt,
    },
  }));
  const tenPlain = tenCases.map((c, i) => ({
    caseId: c.id,
    candidateOutput: {
      found: i < 7,
      matchedName: 'iPhone 16 Pro Max 256GB',
      reportedPriceVnd: 31_200_000,
      currency: 'VND',
    },
    telemetry: { latencyMs: 400, mcpToolCalls: 0 },
  }));
  const tenMcp = tenCases.map((c) => ({
    caseId: c.id,
    candidateOutput: {
      found: true,
      matchedSlug: 'iphone-16-pro-max-256gb',
      matchedName: 'iPhone 16 Pro Max 256GB',
      matchedCategory: 'smartphones',
      reportedPriceVnd: 31_200_000,
      currency: 'VND',
      dealRadarVerdict: 'inflated_fake_sale',
      fakeDiscountOfferCount: 2,
      priceObservedAt: liveCapturedAt,
      citationUrl: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
      citationHttpStatus: 200,
    },
    telemetry: { latencyMs: 650, mcpToolCalls: 2, mcpRpcLatencyMs: 180 },
  }));
  const tenComparison = aggregateHeadToHead(tenCases, tenPlain, tenMcp, {
    evaluatedAt: liveCapturedAt,
    priceTolerancePct: 5,
    maxFreshnessHours: 48,
  });
  const tenHtml = renderHeadToHeadReportHtml(
    { cases: tenCases },
    {
      schemaVersion: '2.0.0',
      mode: 'head_to_head',
      groundTruthCapturedDate: liveCapturedAt.slice(0, 10),
      model: { provider: 'openai', modelId: 'gpt-4.1' },
      comparison: tenComparison,
      cases: tenCases.map((c, i) => ({
        caseId: c.id,
        category: c.category,
        query: c.query,
        groundTruth: c.groundTruth,
        plain: {
          ...tenPlain[i],
          scored: scoreCase(c, tenPlain[i].candidateOutput, {
            evaluatedAt: liveCapturedAt,
            priceTolerancePct: 5,
            maxFreshnessHours: 48,
          }),
        },
        mcp: {
          ...tenMcp[i],
          scored: scoreCase(c, tenMcp[i].candidateOutput, {
            evaluatedAt: liveCapturedAt,
            priceTolerancePct: 5,
            maxFreshnessHours: 48,
          }),
        },
      })),
    }
  );
  assert.ok(tenHtml.includes('&lt;= 5,0%'));
  assert.ok(tenHtml.includes('&lt;= 48h'));
  assert.ok(tenHtml.includes('7 trên 10'));
  assert.ok(tenHtml.includes('10 trên 10'));
  assert.equal(/\b\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s*10\b/i.test(tenHtml), false);
});

test('safeFormatErrorValue handles primitives, circular objects, BigInt, throwing toJSON, and unformattable tags', () => {
  assert.equal(safeFormatErrorValue('invalid_payload'), 'invalid_payload');
  assert.equal(safeFormatErrorValue(null), 'null');
  assert.equal(safeFormatErrorValue(undefined), 'undefined');
  assert.equal(safeFormatErrorValue(42), '42');
  assert.equal(safeFormatErrorValue(false), 'false');
  assert.equal(safeFormatErrorValue(12345678901234567890n), '12345678901234567890');
  assert.equal(safeFormatErrorValue(Symbol('rpc')), 'Symbol(rpc)');
  assert.equal(safeFormatErrorValue(Symbol()), 'Symbol()');
  assert.equal(safeFormatErrorValue({ code: -32603, message: 'boom' }), '{"code":-32603,"message":"boom"}');
  assert.equal(safeFormatErrorValue(() => {}), '[object Function]');

  const circular = { code: -32000 };
  circular.self = circular;
  assert.equal(safeFormatErrorValue(circular), '[object Object]');

  const throwingToJson = {
    toJSON() {
      throw new Error('toJSON exploded');
    },
  };
  assert.equal(safeFormatErrorValue(throwingToJson), '[object Object]');

  const unformattable = {
    toJSON() {
      throw new Error('toJSON exploded');
    },
    get [Symbol.toStringTag]() {
      throw new Error('toStringTag exploded');
    },
  };
  assert.equal(safeFormatErrorValue(unformattable), '[unformattable]');
});

test('MCP error paths preserve original error messages for circular rpcError, BigInt, and throwing toJSON', async () => {
  const circularErr = { code: -32001 };
  circularErr.self = circularErr;
  const bigIntErr = { code: -32002, id: 99n };
  const throwingToJsonErr = {
    toJSON() {
      throw new Error('toJSON boom');
    },
  };

  for (const [label, rpcError, expectedDetail] of [
    ['circular', circularErr, '[object Object]'],
    ['BigInt', bigIntErr, '[object Object]'],
    ['throwing toJSON', throwingToJsonErr, '[object Object]'],
  ]) {
    const mcpState = {
      toolCallCount: 0,
      rpcLatencyMs: 0,
      bayesianRating5: null,
      inStockOfferCount: null,
      toolTrace: [],
    };
    const stubClient = {
      async callTool() {
        return {
          httpStatus: 502,
          latencyMs: 12,
          rpcError,
          data: null,
          isError: true,
        };
      },
    };
    await assert.rejects(
      () => executeSafeMcpToolCall(stubClient, 'search_verified_catalog', { query: 'test' }, mcpState),
      (err) => {
        assert.equal(err instanceof Error, true, `expected Error for ${label}`);
        assert.equal(
          err.message,
          `MCP tool "search_verified_catalog" transport/RPC failure (HTTP 502): ${expectedDetail}`
        );
        return true;
      }
    );
  }

  // Exercise primary and fallback search_verified_catalog failure formatting in prefetchMcpContextForCase.
  for (const [label, callSequence, expectedPrefix] of [
    [
      'primary circular failure',
      [circularErr],
      `MCP search_verified_catalog failed on "${FIXTURE_CASES[0].id}": [object Object]`,
    ],
    [
      'fallback throwing toJSON failure',
      [
        { ok: true, items: [] },
        throwingToJsonErr,
      ],
      `MCP fallback search_verified_catalog failed on "${FIXTURE_CASES[0].id}": [object Object]`,
    ],
  ]) {
    let idx = 0;
    const stubClient = {
      async callTool() {
        const data = callSequence[idx++];
        const isFailure = data === circularErr || data === throwingToJsonErr;
        if (isFailure) data.ok = false;
        return {
          httpStatus: 200,
          latencyMs: 5,
          rpcError: null,
          data,
          isError: isFailure,
        };
      },
    };
    await assert.rejects(
      () => prefetchMcpContextForCase(stubClient, FIXTURE_CASES[0]),
      (err) => {
        assert.equal(err instanceof Error, true, `expected Error for ${label}`);
        assert.equal(err.message, expectedPrefix);
        return true;
      }
    );
  }

  // Exercise MCP initialize failure formatting in runHeadToHeadBenchmark.
  const originalRpc = RateMcpProbeClient.prototype.rpc;
  try {
    for (const [label, rpcError] of [
      ['circular', circularErr],
      ['BigInt', bigIntErr],
      ['throwing toJSON', throwingToJsonErr],
    ]) {
      RateMcpProbeClient.prototype.rpc = async () => ({
        httpStatus: 503,
        rpcError,
        result: null,
      });
      await assert.rejects(
        () =>
          runHeadToHeadBenchmark({
            dataset: { cases: [{ ...FIXTURE_CASES[0], groundTruth: { ...FIXTURE_CASES[0].groundTruth, capturedAt: new Date().toISOString() } }] },
            provider: 'openai',
            mcpMode: 'prefetch',
            mcpDelayMs: 0,
            env: { OPENAI_API_KEY: 'test-ephemeral-key' },
          }),
        (err) => {
          assert.equal(err instanceof Error, true, `expected Error for initialize ${label}`);
          assert.equal(err.message, 'MCP initialize failed (HTTP 503): [object Object]');
          return true;
        }
      );
    }
  } finally {
    RateMcpProbeClient.prototype.rpc = originalRpc;
  }
});

test('redactAndBoundErrorText redacts JWT, email, IMEI, CCCD, VN phones (including bare 84), collapses whitespace, and bounds length', () => {
  const sampleJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sig_test_1234567890'].join('.');
  const sampleEmail = 'buyer.test@example.com';
  const sampleImei = '356938035643809';
  const sampleCccd = '079090001234';
  const samplePhones = [
    '+84901234567',
    '(+84) 912 345 678',
    '84901234567',
    '84 912 345 678',
    '(84) 987-654-321',
    '840901234567',
    '0901234567',
  ];

  assert.equal(
    redactAndBoundErrorText(`token=${sampleJwt}\nemail=${sampleEmail}\tIMEI:${sampleImei}`),
    'token=[redacted-jwt] email=[redacted-email] [redacted-imei]'
  );
  assert.equal(
    redactAndBoundErrorText(`bare=${sampleImei} cccd:${sampleCccd} CMND=123456789`),
    'bare=[redacted-imei] [redacted-id] [redacted-id]'
  );
  for (const phone of samplePhones) {
    assert.equal(
      redactAndBoundErrorText(`contact ${phone} failed`),
      'contact [redacted-phone] failed',
      `expected phone to be redacted: ${phone}`
    );
  }

  // Non-PII ISO dates and error codes remain intact.
  assert.equal(
    redactAndBoundErrorText('error -32001 captured 2026-12-28T21:42:58Z'),
    'error -32001 captured 2026-12-28T21:42:58Z'
  );

  // Redaction happens before truncation so PII straddling the 200-char limit never leaks.
  const boundaryPayload = `${'x'.repeat(185)} phone 84901234567 tail`;
  const bounded = redactAndBoundErrorText(boundaryPayload);
  assert.equal(bounded.length, MAX_ERROR_DETAIL_LENGTH);
  assert.ok(bounded.endsWith('...'));
  assert.equal(bounded.includes('84901234567'), false);
  assert.equal(bounded.includes('8490'), false);
});

test('all 4 MCP error paths redact PII/tokens and bound formatted error details to 200 chars', async () => {
  const sampleJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sig_test_1234567890'].join('.');
  const sampleEmail = 'ops@example.com';
  const sampleImei = '356938035643809';
  const sampleCccd = '079090001234';
  const bareVnPhone = '84901234567';
  const piiObject = {
    code: -32005,
    message: `jwt=${sampleJwt} email=${sampleEmail} imei=${sampleImei} cccd=${sampleCccd} phone=${bareVnPhone}`,
  };
  const longMessage = { code: -32006, message: `${'a'.repeat(260)} ${bareVnPhone}` };

  const assertRedacted = (message, prefix) => {
    assert.ok(message.startsWith(prefix), `expected prefix "${prefix}", got "${message}"`);
    const detail = message.slice(prefix.length);
    assert.ok(
      detail.length <= MAX_ERROR_DETAIL_LENGTH,
      `expected detail <= ${MAX_ERROR_DETAIL_LENGTH}, got ${detail.length}: ${detail}`
    );
    for (const secret of [sampleJwt, sampleEmail, sampleImei, sampleCccd, bareVnPhone, 'eyJhbGci']) {
      assert.equal(detail.includes(secret), false, `secret leaked in "${detail}"`);
    }
    assert.ok(detail.includes('[redacted-jwt]'), `missing [redacted-jwt] in "${detail}"`);
    assert.ok(detail.includes('[redacted-email]'), `missing [redacted-email] in "${detail}"`);
    assert.ok(detail.includes('[redacted-imei]'), `missing [redacted-imei] in "${detail}"`);
    assert.ok(detail.includes('[redacted-id]'), `missing [redacted-id] in "${detail}"`);
    assert.ok(detail.includes('[redacted-phone]'), `missing [redacted-phone] in "${detail}"`);
  };

  const assertBounded = (message, prefix) => {
    assert.ok(message.startsWith(prefix), `expected prefix "${prefix}", got "${message}"`);
    const detail = message.slice(prefix.length);
    assert.equal(detail.length, MAX_ERROR_DETAIL_LENGTH);
    assert.ok(detail.endsWith('...'));
    assert.equal(detail.includes(bareVnPhone), false);
  };

  // Site 1: executeSafeMcpToolCall
  const executePrefix = 'MCP tool "search_verified_catalog" transport/RPC failure (HTTP 502): ';
  for (const [label, rpcError, check] of [
    ['redaction', piiObject, assertRedacted],
    ['truncation', longMessage, assertBounded],
  ]) {
    const mcpState = {
      toolCallCount: 0,
      rpcLatencyMs: 0,
      bayesianRating5: null,
      inStockOfferCount: null,
      toolTrace: [],
    };
    const stubClient = {
      async callTool() {
        return { httpStatus: 502, latencyMs: 5, rpcError, data: null, isError: true };
      },
    };
    await assert.rejects(
      () => executeSafeMcpToolCall(stubClient, 'search_verified_catalog', { query: 'test' }, mcpState),
      (err) => {
        assert.equal(err instanceof Error, true, label);
        check(err.message, executePrefix);
        return true;
      }
    );
  }

  // Site 2: prefetchMcpContextForCase (primary)
  const primaryPrefix = `MCP search_verified_catalog failed on "${FIXTURE_CASES[0].id}": `;
  for (const [label, payload, check] of [
    ['redaction', { ok: false, ...piiObject }, assertRedacted],
    ['truncation', { ok: false, ...longMessage }, assertBounded],
  ]) {
    const stubClient = {
      async callTool() {
        return { httpStatus: 200, latencyMs: 5, rpcError: null, data: payload, isError: true };
      },
    };
    await assert.rejects(
      () => prefetchMcpContextForCase(stubClient, FIXTURE_CASES[0]),
      (err) => {
        assert.equal(err instanceof Error, true, label);
        check(err.message, primaryPrefix);
        return true;
      }
    );
  }

  // Site 3: prefetchMcpContextForCase (fallback)
  const fallbackPrefix = `MCP fallback search_verified_catalog failed on "${FIXTURE_CASES[0].id}": `;
  for (const [label, payload, check] of [
    ['redaction', { ok: false, ...piiObject }, assertRedacted],
    ['truncation', { ok: false, ...longMessage }, assertBounded],
  ]) {
    let idx = 0;
    const sequence = [{ ok: true, items: [] }, payload];
    const stubClient = {
      async callTool() {
        const data = sequence[idx++];
        const isFailure = data.ok === false;
        return { httpStatus: 200, latencyMs: 5, rpcError: null, data, isError: isFailure };
      },
    };
    await assert.rejects(
      () => prefetchMcpContextForCase(stubClient, FIXTURE_CASES[0]),
      (err) => {
        assert.equal(err instanceof Error, true, label);
        check(err.message, fallbackPrefix);
        return true;
      }
    );
  }

  // Site 4: runHeadToHeadBenchmark (initialize)
  const initPrefix = 'MCP initialize failed (HTTP 503): ';
  const originalRpc = RateMcpProbeClient.prototype.rpc;
  try {
    for (const [label, rpcError, check] of [
      ['redaction', piiObject, assertRedacted],
      ['truncation', longMessage, assertBounded],
    ]) {
      RateMcpProbeClient.prototype.rpc = async () => ({
        httpStatus: 503,
        rpcError,
        result: null,
      });
      await assert.rejects(
        () =>
          runHeadToHeadBenchmark({
            dataset: {
              cases: [
                {
                  ...FIXTURE_CASES[0],
                  groundTruth: {
                    ...FIXTURE_CASES[0].groundTruth,
                    capturedAt: new Date().toISOString(),
                  },
                },
              ],
            },
            provider: 'openai',
            mcpMode: 'prefetch',
            mcpDelayMs: 0,
            env: { OPENAI_API_KEY: 'test-ephemeral-key' },
          }),
        (err) => {
          assert.equal(err instanceof Error, true, label);
          check(err.message, initPrefix);
          return true;
        }
      );
    }
  } finally {
    RateMcpProbeClient.prototype.rpc = originalRpc;
  }

  // Structured JSON keys and escaped \n/\t boundaries after JSON.stringify.
  const structuredLeakCases = [
    ['structured cccd key', { cccd: sampleCccd }, [sampleCccd], '[redacted-id]'],
    ['structured numeric cccd key', { cccd: 79090001234 }, ['79090001234'], '[redacted-id]'],
    ['nested json cccd key', { error: JSON.stringify({ cmnd: sampleCccd }) }, [sampleCccd], '[redacted-id]'],
    ['structured imei key', { imei: sampleImei }, [sampleImei], '[redacted-imei]'],
    ['escaped newline before jwt', { message: `token:\n${sampleJwt}` }, [sampleJwt, 'eyJhbGci'], '[redacted-jwt]'],
    ['escaped newline before cccd', { message: `failed\ncccd: ${sampleCccd}` }, [sampleCccd], '[redacted-id]'],
    ['escaped tab before email', { message: `contact\t${sampleEmail}` }, [sampleEmail], '[redacted-email]'],
  ];
  for (const [label, rpcError, forbidden, expectedToken] of structuredLeakCases) {
    const mcpState = {
      toolCallCount: 0,
      rpcLatencyMs: 0,
      bayesianRating5: null,
      inStockOfferCount: null,
      toolTrace: [],
    };
    const stubClient = {
      async callTool() {
        return { httpStatus: 502, latencyMs: 5, rpcError, data: null, isError: true };
      },
    };
    await assert.rejects(
      () => executeSafeMcpToolCall(stubClient, 'search_verified_catalog', { query: 'test' }, mcpState),
      (err) => {
        assert.equal(err instanceof Error, true, label);
        for (const secret of forbidden) {
          assert.equal(err.message.includes(secret), false, `${label}: leaked "${secret}" in "${err.message}"`);
        }
        assert.ok(err.message.includes(expectedToken), `${label}: missing "${expectedToken}" in "${err.message}"`);
        return true;
      }
    );
  }
});

test('REDACT_CCCD_RE and REDACT_IMEI_LABEL_RE redact underscore-qualified labels without false positives on unrelated IDs', () => {
  const cccd12 = '012345678901';
  const cmnd9 = '123456789';
  const imei15 = '356938035643809';
  const imeisv16 = '3569380356438091';

  const positiveCccdCases = [
    [`cccd_number: ${cccd12}`, '[redacted-id]', cccd12],
    [`cccd_id=${cccd12}`, '[redacted-id]', cccd12],
    [`cccd_${cccd12}`, '[redacted-id]', cccd12],
    [`cccd_no: ${cccd12}`, '[redacted-id]', cccd12],
    [`cccd_num=${cccd12}`, '[redacted-id]', cccd12],
    [`cccd_code: ${cccd12}`, '[redacted-id]', cccd12],
    [`cccd_value="${cccd12}"`, '[redacted-id]"', cccd12],
    [`"cccd_number":"${cccd12}"`, '"[redacted-id]"', cccd12],
    [`user_cccd_number: ${cccd12}`, 'user_[redacted-id]', cccd12],
    [`cccd-number: ${cccd12}`, '[redacted-id]', cccd12],
    [`cccdNumber=${cccd12}`, '[redacted-id]', cccd12],
    [`cmnd_number: ${cmnd9}`, '[redacted-id]', cmnd9],
    [`cmnd_id=${cmnd9}`, '[redacted-id]', cmnd9],
    [`cmnd_${cmnd9}`, '[redacted-id]', cmnd9],
    [`CCCD_ID=${cccd12}_v2`, '[redacted-id]_v2', cccd12],
    [`CCCD number: ${cccd12}`, '[redacted-id]', cccd12],
    [`cmnd no: ${cmnd9}`, '[redacted-id]', cmnd9],
  ];

  for (const [input, expected, secret] of positiveCccdCases) {
    const out = redactAndBoundErrorText(input);
    assert.equal(out.includes(secret), false, `secret leaked for "${input}": "${out}"`);
    assert.equal(out, expected, `unexpected redaction for "${input}"`);
  }

  const positiveImeiCases = [
    [`imei_number: ${imei15}`, '[redacted-imei]', imei15],
    [`imei_id=${imei15}`, '[redacted-imei]', imei15],
    [`imei_${imei15}`, '[redacted-imei]', imei15],
    [`imei_no: ${imei15}`, '[redacted-imei]', imei15],
    [`imei_code=${imei15}`, '[redacted-imei]', imei15],
    [`imeisv_number: ${imeisv16}`, '[redacted-imei]', imeisv16],
    [`imeisv_${imeisv16}`, '[redacted-imei]', imeisv16],
    [`device_imei_number: ${imei15}`, 'device_[redacted-imei]', imei15],
    [`imeiNumber=${imei15}`, '[redacted-imei]', imei15],
    [`imei number: ${imei15}`, '[redacted-imei]', imei15],
  ];

  for (const [input, expected, secret] of positiveImeiCases) {
    const out = redactAndBoundErrorText(input);
    assert.equal(out.includes(secret), false, `secret leaked for "${input}": "${out}"`);
    assert.equal(out, expected, `unexpected redaction for "${input}"`);
  }

  const negativeCases = [
    `order_id=${cccd12}`,
    `user_id=${cccd12}`,
    `product_id: ${cccd12}`,
    `cccd_request_id: ${cccd12}`,
    `cccd_trace_id=${cccd12}`,
    `cccd_order_id=${cccd12}`,
    `mycccd_number: ${cccd12}`,
    `cccd_count: 12`,
    `cccd_12345678`,
    `cccd_01234567890123`,
    `cccd_status=ok order_id=${cmnd9}`,
    `imei_trace_id=${cccd12}`,
    `myimei_number: ${cccd12}`,
  ];

  for (const input of negativeCases) {
    assert.equal(
      redactAndBoundErrorText(input),
      input,
      `unexpected false positive for "${input}"`
    );
  }
});

test('issue #6333: redactAndBoundErrorText redacts CMND+phone, CMND+year/count, mixed-separator CCCD, and Vietnamese prose boundaries', () => {
  assert.equal(
    redactAndBoundErrorText('CMND 025 123 456 090 123 4567'),
    '[redacted-id] [redacted-phone]'
  );
  assert.equal(
    redactAndBoundErrorText('CMND 025 123 456 1990'),
    '[redacted-id] 1990'
  );
  assert.equal(
    redactAndBoundErrorText('CMND: 025 123 456 1500 requests'),
    '[redacted-id] 1500 requests'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001-234'),
    '[redacted-id]'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001234-1'),
    '[redacted-id]-1'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001234.429'),
    '[redacted-id].429'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001234-01/01/1990'),
    '[redacted-id]-01/01/1990'
  );
  assert.equal(
    redactAndBoundErrorText('CMND 025123456-0901234567'),
    '[redacted-id]-[redacted-phone]'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001234đã được sử dụng'),
    '[redacted-id]đã được sử dụng'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001234\u200bđã được sử dụng'),
    '[redacted-id]đã được sử dụng'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 requests'),
    '[redacted-id] requests'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 090 123 4567'),
    '[redacted-id] [redacted-phone]'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD sốc 079203001234'),
    'CCCD sốc 079203001234'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079203001-2345'),
    '[redacted-id]-2345'
  );
  assert.equal(
    redactAndBoundErrorText('CMND: 123456789-1990'),
    '[redacted-id]-1990'
  );
  assert.equal(
    redactAndBoundErrorText('CMND: 123456789-12-2020'),
    '[redacted-id]-12-2020'
  );
  assert.equal(
    redactAndBoundErrorText('CMND: 123456789-123-4567'),
    '[redacted-id]-123-4567'
  );
  assert.equal(
    redactAndBoundErrorText('CMND: 123456789-2nd request'),
    '[redacted-id]-2nd request'
  );
  assert.equal(
    redactAndBoundErrorText('CMND 123456789.1500 requests'),
    '[redacted-id].1500 requests'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234-1990'),
    '[redacted-id]-1990'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234-01/01/1990'),
    '[redacted-id]-01/01/1990'
  );
  assert.equal(
    redactAndBoundErrorText('CMND 271234000 Đồng Nai'),
    '[redacted-id] Đồng Nai'
  );
  assert.equal(
    redactAndBoundErrorText('CMND 341.234.000 Đồng Tháp'),
    '[redacted-id] Đồng Tháp'
  );
});

test('verifyCitationUrlLive redacts and bounds fetch redirect and network errors', async () => {
  const sampleJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sig_test_1234567890'].join('.');
  const sampleCccd = '012345678901';
  const sampleEmail = 'ops@example.com';

  const errorRes = await verifyCitationUrlLive(
    'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
    ['fptshop.com.vn'],
    async () => {
      throw new Error(`network fail token=${sampleJwt} cccd_number: ${sampleCccd} email=${sampleEmail}`);
    },
    1000
  );
  assert.equal(errorRes.httpStatus, 0);
  assert.equal(errorRes.finalUrl, null);
  for (const secret of [sampleJwt, sampleCccd, sampleEmail, 'eyJhbGci']) {
    assert.equal(errorRes.error.includes(secret), false, `secret leaked: ${secret}`);
  }
  assert.ok(errorRes.error.includes('[redacted-jwt]'));
  assert.ok(errorRes.error.includes('[redacted-id]'));
  assert.ok(errorRes.error.includes('[redacted-email]'));

  const objectErrRes = await verifyCitationUrlLive(
    'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
    ['fptshop.com.vn'],
    async () => {
      throw { reason: 'abort', cccd_id: sampleCccd, padding: 'x'.repeat(260) };
    },
    1000
  );
  assert.equal(objectErrRes.httpStatus, 0);
  assert.equal(objectErrRes.error.includes(sampleCccd), false);
  assert.ok(objectErrRes.error.includes('[redacted-id]'));
  assert.equal(objectErrRes.error.length, MAX_ERROR_DETAIL_LENGTH);
  assert.ok(objectErrRes.error.endsWith('...'));

  const circularErr = { kind: 'redirect_loop' };
  circularErr.self = circularErr;
  const circularRes = await verifyCitationUrlLive(
    'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
    ['fptshop.com.vn'],
    async () => {
      throw circularErr;
    },
    1000
  );
  assert.equal(circularRes.httpStatus, 0);
  assert.equal(circularRes.error, '[object Object]');
});

test('postJsonWithTimeout redacts and bounds LLM HTTP error details and exhausted network errors', async () => {
  const sampleJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sig_test_1234567890'].join('.');
  const sampleCccd = '012345678901';
  const sampleImei = '356938035643809';
  const samplePhone = '84901234567';

  // JSON error.message string with PII
  await assert.rejects(
    () =>
      postJsonWithTimeout('https://api.openai.com/v1/chat/completions', {
        headers: {},
        body: {},
        maxRetries: 0,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error: {
                message: `bad key=${sampleJwt} cccd_number=${sampleCccd} imei_number: ${sampleImei} phone=${samplePhone}`,
              },
            }),
            { status: 400 }
          ),
      }),
    (err) => {
      const prefix = 'LLM HTTP 400 from api.openai.com: ';
      assert.ok(err.message.startsWith(prefix), err.message);
      const detail = err.message.slice(prefix.length);
      assert.ok(detail.length <= MAX_ERROR_DETAIL_LENGTH, detail);
      for (const secret of [sampleJwt, sampleCccd, sampleImei, samplePhone, 'eyJhbGci']) {
        assert.equal(detail.includes(secret), false, `leaked ${secret} in ${detail}`);
      }
      assert.ok(detail.includes('[redacted-jwt]'));
      assert.ok(detail.includes('[redacted-id]'));
      assert.ok(detail.includes('[redacted-imei]'));
      assert.ok(detail.includes('[redacted-phone]'));
      return true;
    }
  );

  // Non-string JSON error.message object
  await assert.rejects(
    () =>
      postJsonWithTimeout('https://api.openai.com/v1/chat/completions', {
        headers: {},
        body: {},
        maxRetries: 0,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error: {
                message: { code: 'bad_req', cccd_id: sampleCccd },
              },
            }),
            { status: 401 }
          ),
      }),
    (err) => {
      assert.ok(err.message.startsWith('LLM HTTP 401 from api.openai.com: '));
      assert.equal(err.message.includes(sampleCccd), false);
      assert.ok(err.message.includes('[redacted-id]'));
      return true;
    }
  );

  // Raw non-JSON error body longer than 240 chars with PII
  await assert.rejects(
    () =>
      postJsonWithTimeout('https://api.openai.com/v1/chat/completions', {
        headers: {},
        body: {},
        maxRetries: 0,
        fetchImpl: async () =>
          new Response(`<html>${'a'.repeat(235)} ${samplePhone} ${'b'.repeat(60)}</html>`, {
            status: 422,
          }),
      }),
    (err) => {
      const prefix = 'LLM HTTP 422 from api.openai.com: ';
      assert.ok(err.message.startsWith(prefix));
      const detail = err.message.slice(prefix.length);
      assert.equal(detail.length, MAX_ERROR_DETAIL_LENGTH);
      assert.ok(detail.endsWith('...'));
      assert.equal(detail.includes(samplePhone), false);
      return true;
    }
  );

  // Exhausted retries network/abort error with PII
  await assert.rejects(
    () =>
      postJsonWithTimeout('https://api.openai.com/v1/chat/completions', {
        headers: {},
        body: {},
        maxRetries: 0,
        fetchImpl: async () => {
          throw new Error(`socket hang up cccd_${sampleCccd} token=${sampleJwt} ${'z'.repeat(220)}`);
        },
      }),
    (err) => {
      assert.equal(err.message.length, MAX_ERROR_DETAIL_LENGTH);
      assert.ok(err.message.endsWith('...'));
      assert.equal(err.message.includes(sampleCccd), false);
      assert.equal(err.message.includes(sampleJwt), false);
      assert.ok(err.message.includes('[redacted-id]'));
      assert.ok(err.message.includes('[redacted-jwt]'));
      return true;
    }
  );
});

test('runHeadToHeadBenchmark redacts erroredCases[].error, partial-abort JSON, and rethrown error', async () => {
  const sampleJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sig_test_1234567890'].join('.');
  const sampleCccd = '012345678901';
  const sampleImei = '356938035643809';
  const liveCapturedAt = new Date().toISOString();
  const twoCaseDataset = {
    benchmarkName: 'redaction-abort-test',
    capturedDate: liveCapturedAt.slice(0, 10),
    cases: [
      {
        ...FIXTURE_CASES[0],
        groundTruth: { ...FIXTURE_CASES[0].groundTruth, capturedAt: liveCapturedAt },
      },
      {
        ...FIXTURE_CASES[1],
        groundTruth: { ...FIXTURE_CASES[1].groundTruth, capturedAt: liveCapturedAt },
      },
    ],
  };

  let llmCallCount = 0;
  const failingLlmFetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://rate.vn/api/mcp') {
      const rpc = JSON.parse(init.body);
      if (rpc.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { protocolVersion: '2025-06-18', serverInfo: {} },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { structuredContent: { ok: true, items: [] } },
        }),
        { status: 200 }
      );
    }
    llmCallCount += 1;
    // First case uses 2 LLM calls (plain + mcp); fail on the second case.
    if (llmCallCount >= 3) {
      throw new Error(
        `aborted token=${sampleJwt} cccd_number=${sampleCccd} imei_number=${sampleImei} ${'x'.repeat(220)}`
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '{"found":false}' } }],
      }),
      { status: 200 }
    );
  };

  const assertCleanError = (msg) => {
    assert.equal(typeof msg, 'string');
    assert.equal(msg.length, MAX_ERROR_DETAIL_LENGTH);
    assert.ok(msg.endsWith('...'));
    for (const secret of [sampleJwt, sampleCccd, sampleImei, 'eyJhbGci']) {
      assert.equal(msg.includes(secret), false, `secret leaked: ${secret} in "${msg}"`);
    }
    assert.ok(msg.includes('[redacted-jwt]'), msg);
    assert.ok(msg.includes('[redacted-id]'), msg);
    assert.ok(msg.includes('[redacted-imei]'), msg);
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-h2h-redact-abort-'));
  try {
    const partialPath = path.join(tmpDir, 'aborted.partial.json');
    llmCallCount = 0;
    await assert.rejects(
      () =>
        runHeadToHeadBenchmark({
          dataset: twoCaseDataset,
          provider: 'openai',
          mcpMode: 'prefetch',
          mcpDelayMs: 0,
          retryBaseDelayMs: 0,
          partialOutPath: partialPath,
          env: { OPENAI_API_KEY: 'test-ephemeral-key' },
          fetchImpl: failingLlmFetch,
        }),
      (err) => {
        assert.equal(err.failedCaseId, FIXTURE_CASES[1].id);
        assert.equal(err.completedCases.length, 1);
        assertCleanError(err.message);
        return true;
      }
    );
    const savedPartial = JSON.parse(fs.readFileSync(partialPath, 'utf8'));
    assertCleanError(savedPartial.error);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  llmCallCount = 0;
  const continued = await runHeadToHeadBenchmark({
    dataset: twoCaseDataset,
    provider: 'openai',
    mcpMode: 'prefetch',
    mcpDelayMs: 0,
    retryBaseDelayMs: 0,
    allowArmErrors: true,
    env: { OPENAI_API_KEY: 'test-ephemeral-key' },
    fetchImpl: failingLlmFetch,
  });
  assert.equal(continued.erroredCases.length, 1);
  assertCleanError(continued.erroredCases[0].error);
});

test('main().catch redacts and bounds fatal CLI errors while preserving operator guidance flags', () => {
  const sampleJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sig_test_1234567890'].join('.');
  const sampleCccd = '012345678901';
  const sampleEmail = 'fatal@example.com';
  const scriptPath = path.join(__dirname, 'run-head-to-head.mjs');
  const badCasesPath = `/nonexistent/token=${sampleJwt}/cccd_number=${sampleCccd}/${sampleEmail}/${'q'.repeat(1050)}.json`;

  let stderr = '';
  let status = 0;
  try {
    execFileSync(process.execPath, [scriptPath, '--cases', badCasesPath], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (err) {
    status = err.status;
    stderr = String(err.stderr || '');
  }

  assert.notEqual(status, 0);
  const prefix = '[head-to-head] Fatal error: ';
  assert.ok(stderr.startsWith(prefix), stderr);
  const detail = stderr.slice(prefix.length).trim();
  assert.equal(detail.length, 1000);
  assert.ok(detail.endsWith('...'));
  for (const secret of [sampleJwt, sampleCccd, sampleEmail, 'eyJhbGci']) {
    assert.equal(detail.includes(secret), false, `secret leaked in fatal stderr: ${secret}`);
  }

  // Operator guidance flags in stale ground-truth error (>200 chars) survive in stderr.
  const staleTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-h2h-stale-cli-'));
  try {
    const outPath = path.join(staleTmpDir, 'out.json');
    let staleStderr = '';
    let staleStatus = 0;
    try {
      execFileSync(
        process.execPath,
        [
          scriptPath,
          '--cases',
          path.join(__dirname, 'cases.pilot.json'),
          '--out',
          outPath,
          '--max-ground-truth-age-hours',
          '1',
        ],
        {
          encoding: 'utf8',
          stdio: 'pipe',
        }
      );
    } catch (err) {
      staleStatus = err.status;
      staleStderr = String(err.stderr || '');
    }
    assert.notEqual(staleStatus, 0);
    assert.ok(
      staleStderr.includes('--allow-stale-ground-truth'),
      `expected --allow-stale-ground-truth in stderr, got: ${staleStderr}`
    );
  } finally {
    fs.rmSync(staleTmpDir, { recursive: true, force: true });
  }
});

test('issue #6318: safeFormatErrorValue strips credential fields recursively and redactAndBoundErrorText redacts auth headers, provider keys, and mixed-separator VN phones', () => {
  const credentialObj = {
    code: -32010,
    Authorization: 'Bearer fake-provider-token',
    'Proxy-Authorization': 'Basic ZmFrZTpzZWNyZXQ=',
    bearer: 'bare-bearer-secret',
    'x-api-key': 'xapi-secret-val',
    'x-goog-api-key': 'goog-secret-val',
    'api-key': 'apikey-dash-secret',
    apiKey: 'apikey-camel-secret',
    api_key: 'apikey-snake-secret',
    cookie: 'sid=cookie-secret',
    'Set-Cookie': 'sid=setcookie-secret; HttpOnly',
    nested: {
      headers: {
        authorization: 'Bearer nested-bearer-token',
      },
      items: [{ API_KEY: 'array-apikey-secret', ok: true }],
    },
  };
  const formatted = safeFormatErrorValue(credentialObj);
  for (const secret of [
    'fake-provider-token',
    'ZmFrZTpzZWNyZXQ=',
    'bare-bearer-secret',
    'xapi-secret-val',
    'goog-secret-val',
    'apikey-dash-secret',
    'apikey-camel-secret',
    'apikey-snake-secret',
    'cookie-secret',
    'setcookie-secret',
    'nested-bearer-token',
    'array-apikey-secret',
  ]) {
    assert.equal(formatted.includes(secret), false, `credential leaked: ${secret} in ${formatted}`);
  }
  assert.equal(JSON.parse(formatted).code, -32010);
  assert.deepEqual(JSON.parse(formatted).nested, { headers: {}, items: [{ ok: true }] });

  // Direct Authorization-only object must never leak.
  assert.equal(safeFormatErrorValue({ Authorization: 'Bearer fake-provider-token' }), '{}');

  // toJSON returning credentials is also stripped by JSON.stringify replacer.
  const toJsonCred = {
    toJSON() {
      return { ok: false, Authorization: 'Bearer tojson-secret', 'x-goog-api-key': 'tojson-gkey' };
    },
  };
  assert.equal(safeFormatErrorValue(toJsonCred), '{"ok":false}');

  // Throwing getter on credential key is never evaluated.
  const throwingGetter = { code: 401 };
  Object.defineProperty(throwingGetter, 'Authorization', {
    enumerable: true,
    get() {
      throw new Error('must not read credential getter');
    },
  });
  assert.equal(safeFormatErrorValue(throwingGetter), '{"code":401}');

  // Error text redaction for Bearer tokens, API key headers, cookies, and provider key formats.
  const fakeOpenAiKey = 'sk-proj-' + 'AbCdEf1234567890_xYz987654';
  const fakeAnthropicKey = 'sk-ant-api03-' + 'AbCdEf1234567890_xYz';
  const fakeGeminiKey = 'AIzaSy' + 'AbCdEf1234567890_xYz123456789';
  const fakeGithubKey = 'ghp_' + '1234567890abcdefghij1234567890';
  const rawErr = [
    'Authorization: Bearer fake-provider-token',
    'Bearer standalone-secret-token',
    'x-api-key: raw-xapi-secret',
    'x-goog-api-key=raw-goog-secret',
    'api_key=raw-snake-secret',
    'Cookie: a=secret1; b=secret2',
    fakeOpenAiKey,
    fakeAnthropicKey,
    fakeGeminiKey,
    fakeGithubKey,
  ].join(' ');
  const redactedErr = redactAndBoundErrorText(rawErr, 500);
  for (const secret of [
    'fake-provider-token',
    'standalone-secret-token',
    'raw-xapi-secret',
    'raw-goog-secret',
    'raw-snake-secret',
    'secret1',
    'secret2',
    fakeOpenAiKey,
    fakeAnthropicKey,
    fakeGeminiKey,
    fakeGithubKey,
  ]) {
    assert.equal(redactedErr.includes(secret), false, `secret leaked in error text: ${secret} -> ${redactedErr}`);
  }

  // Codex P1 #3 parity: mixed-separator VN phones redacted; 0x hex and VND prices preserved.
  for (const phone of ['84.901.000-567', '84.901.000 567', '84.901.000 - 567', '84.901.000.567']) {
    assert.equal(
      redactAndBoundErrorText(`call ${phone} now`),
      'call [redacted-phone] now',
      `expected phone to be redacted: ${phone}`
    );
  }
  for (const safe of [
    '0x84901234567',
    '84.990.000',
    '84.990.000 - 104.990.000',
    '84.990.000 512GB',
    '84.990.000 512 GB',
    '84.990.000 - 120 reviews',
    '84.990.000 - 120 đánh giá',
    '84.990.000 100% chính hãng',
    '84.990.000 365 ngày',
  ]) {
    assert.equal(redactAndBoundErrorText(safe), safe, `unexpected false positive on: ${safe}`);
  }

  // Zero-width format chars (\p{Cf}) inside a phone number are stripped before redaction.
  assert.equal(redactAndBoundErrorText('call 0\u200b901234567 now'), 'call [redacted-phone] now');

  // Escaped nested JSON credentials, uncovered credential keys, and arbitrary Authorization schemes.
  const escapedErr = redactAndBoundErrorText(
    '{\\"x-api-key\\":\\"esc-xapi-secret\\",\\"Cookie\\":\\"sid=esc-cookie-secret\\",\\"Authorization\\":\\"Basic esc-basic-secret\\",\\"token\\":\\"esc-json-token\\"} {"password":"abc,def ghi"} {\\"password\\":\\"esc,pw ghi\\"} Authorization: AWS4-HMAC-SHA256 Credential=AKIA123/s3, SignedHeaders=host, Signature=deadbeefsig999 access_token=tok-opaque client_secret=csec-opaque password=pw-opaque x-auth-token=xauth-opaque Authorization: ApiKey ak-opaque',
    500
  );
  for (const secret of [
    'esc-xapi-secret',
    'esc-cookie-secret',
    'esc-basic-secret',
    'esc-json-token',
    'abc,def ghi',
    'def ghi',
    'esc,pw ghi',
    'AKIA123',
    'deadbeefsig999',
    'tok-opaque',
    'csec-opaque',
    'pw-opaque',
    'xauth-opaque',
    'ak-opaque',
  ]) {
    assert.equal(escapedErr.includes(secret), false, `secret leaked in escaped/extended error text: ${secret} -> ${escapedErr}`);
  }

  // Long (300+ char) escaped token/cookie, unterminated escaped value, and Digest quoted params.
  const longToken = 'L'.repeat(320);
  const longCookie = `sid=${'C'.repeat(320)}`;
  const longEscapedErr = redactAndBoundErrorText(
    `{\\"access_token\\":\\"${longToken}\\"} {\\"Cookie\\":\\"${longCookie}\\"}`,
    1000
  );
  assert.equal(longEscapedErr.includes('L'.repeat(20)), false, longEscapedErr);
  assert.equal(longEscapedErr.includes('C'.repeat(20)), false, longEscapedErr);

  const unterminatedErr = redactAndBoundErrorText(
    '{\\"access_token\\":\\"unterminated-secret-value-12345',
    500
  );
  assert.equal(unterminatedErr.includes('unterminated-secret-value-12345'), false, unterminatedErr);

  const digestErr = redactAndBoundErrorText(
    'Authorization: Digest username="bob-secret", realm="rate", response="digest-hash-99999"',
    500
  );
  assert.equal(digestErr.includes('bob-secret'), false, digestErr);
  assert.equal(digestErr.includes('digest-hash-99999'), false, digestErr);
});

test('issue #6318: postJsonWithTimeout strips credential fields from HTTP error JSON bodies lacking error.message', async () => {
  await assert.rejects(
    () =>
      postJsonWithTimeout('https://api.example.com/v1/chat', {
        headers: {},
        body: { prompt: 'hi' },
        maxRetries: 0,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error: {
                code: 401,
                access_token: 'opaque-access-secret',
                client_secret: 'opaque-client-secret',
                Authorization: 'Bearer opaque-bearer-secret',
              },
            }),
            { status: 401, headers: { 'content-type': 'application/json' } }
          ),
      }),
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /LLM HTTP 401/);
      assert.match(msg, /401/);
      for (const secret of ['opaque-access-secret', 'opaque-client-secret', 'opaque-bearer-secret']) {
        assert.equal(msg.includes(secret), false, `HTTP error leaked ${secret}: ${msg}`);
      }
      return true;
    }
  );

  // Also covers string error.message containing escaped nested JSON and unlisted auth schemes.
  await assert.rejects(
    () =>
      postJsonWithTimeout('https://api.example.com/v1/chat', {
        headers: {},
        body: { prompt: 'hi' },
        maxRetries: 0,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error: {
                message: 'upstream failed: {\\"x-api-key\\":\\"nested-esc-key\\"} Authorization: ApiKey custom-ak-secret',
              },
            }),
            { status: 401, headers: { 'content-type': 'application/json' } }
          ),
      }),
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      for (const secret of ['nested-esc-key', 'custom-ak-secret']) {
        assert.equal(msg.includes(secret), false, `HTTP error message leaked ${secret}: ${msg}`);
      }
      return true;
    }
  );
});

test('issue #6321: redactAndBoundErrorText redacts quoted Auth/Bearer tokens (plain and JSON-escaped)', () => {
  const cases = [
    ['Authorization: Bearer "fake-secret"', ['fake-secret'], '[redacted-auth]'],
    ["Authorization: Bearer 'fake-secret'", ['fake-secret'], '[redacted-auth]'],
    ['Authorization: Basic "dXNlcjpwYXNz"', ['dXNlcjpwYXNz'], '[redacted-auth]'],
    ['Proxy-Authorization: Bearer "proxy-secret-val"', ['proxy-secret-val'], '[redacted-auth]'],
    ['Authorization: Bearer "secret with spaces"', ['secret with spaces', 'with spaces'], '[redacted-auth]'],
    ['Authorization: Bearer "unterminated-auth-secret', ['unterminated-auth-secret'], '[redacted-auth]'],
    ['Authorization: Bearer \\"esc-bearer-secret\\"', ['esc-bearer-secret'], '[redacted-auth]'],
    ['Authorization: Basic \\"ZXNjOnBhc3M=\\"', ['ZXNjOnBhc3M='], '[redacted-auth]'],
    ['{"Authorization":"Bearer \\"json-nested-secret\\""}', ['json-nested-secret'], '[redacted-auth]'],
    ['Bearer "standalone-dq-secret"', ['standalone-dq-secret'], 'Bearer [redacted-token]'],
    ["Bearer 'standalone-sq-secret'", ['standalone-sq-secret'], 'Bearer [redacted-token]'],
    ['Bearer \\"standalone-esc-secret\\"', ['standalone-esc-secret'], 'Bearer [redacted-token]'],
    ['Bearer "standalone secret spaces"', ['standalone secret spaces', 'spaces'], 'Bearer [redacted-token]'],
    ['Bearer "unterminated-standalone-secret', ['unterminated-standalone-secret'], 'Bearer [redacted-token]'],
  ];

  for (const [input, secrets, expectedToken] of cases) {
    const out = redactAndBoundErrorText(input, 500);
    for (const secret of secrets) {
      assert.equal(out.includes(secret), false, `secret leaked for "${input}": "${out}"`);
    }
    assert.ok(out.includes(expectedToken), `expected "${expectedToken}" for "${input}", got "${out}"`);
  }

  // Preserves already-redacted bearer placeholder.
  assert.equal(redactAndBoundErrorText('Bearer [redacted-token]'), 'Bearer [redacted-token]');
});

test('issue #6321: resolveProviderEnv rejects interior whitespace, control chars, and non-ASCII without leaking key value', () => {
  const badKeys = [
    ['CR inside key', 'sk-bad\rkey-secret-123'],
    ['LF inside key', 'sk-bad\nkey-secret-123'],
    ['space inside key', 'sk-bad key-secret-123'],
    ['tab inside key', 'sk-bad\tkey-secret-123'],
    ['NUL control char', 'sk-bad\x00key-secret-123'],
    ['DEL control char', 'sk-bad\x7fkey-secret-123'],
    ['non-ASCII letter', 'sk-bad\u00e9key-secret-123'],
    ['non-ASCII symbol', 'sk-bad\u2014key-secret-123'],
  ];

  for (const [label, badKey] of badKeys) {
    assert.throws(
      () =>
        resolveProviderEnv({
          provider: 'openai',
          env: { OPENAI_API_KEY: badKey },
        }),
      (err) => {
        assert.equal(err instanceof Error, true, label);
        assert.match(err.message, /Invalid API key format/);
        assert.equal(err.message.includes(badKey), false, `${label}: full key leaked`);
        assert.equal(err.message.includes('sk-bad'), false, `${label}: key prefix leaked`);
        assert.equal(err.message.includes('key-secret-123'), false, `${label}: key suffix leaked`);
        return true;
      },
      `expected rejection for ${label}`
    );
  }

  // Leading/trailing whitespace is trimmed and valid printable ASCII passes.
  const valid = resolveProviderEnv({
    provider: 'openai',
    env: { OPENAI_API_KEY: '  sk-valid_key.123+/=  \n' },
  });
  assert.equal(valid.apiKey, 'sk-valid_key.123+/=');
  assert.equal(valid.resolvedEnvName, 'OPENAI_API_KEY');
});

test('issue #6322: redactAndBoundErrorText redacts Vietnamese so/số CCCD qualifiers and grouped CCCD/CMND digits', () => {
  const positives = [
    ['CCCD số 079203001234', '079203001234'],
    ['CCCD số: 079203001234', '079203001234'],
    ['CCCD SỐ: 079203001234', '079203001234'],
    ['CCCD số 079203001234'.normalize('NFD'), '079203001234'],
    ['CCCD s\u00f4\u0301 079203001234', '079203001234'],
    ['CCCD so 079203001234', '079203001234'],
    ['CCCD: 079 203 001 234', '079 203 001 234'],
    ['CCCD: 079  203  001  234', '079 203 001 234'],
    ['CMND 025 123 456', '025 123 456'],
    ['CCCD: 079-203-001-234', '079-203-001-234'],
    ['CCCD: 079.203.001.234', '079.203.001.234'],
  ];
  for (const [input, rawDigits] of positives) {
    const out = redactAndBoundErrorText(`err ${input}.`, 500);
    assert.equal(out, 'err [redacted-id].', `unexpected redaction for "${input}": "${out}"`);
    assert.equal(out.includes(rawDigits), false, `digits leaked for "${input}": "${out}"`);
  }

  // Phone numbers still use [redacted-phone] rather than [redacted-id].
  assert.equal(redactAndBoundErrorText('Phone: 0901 234 567'), 'Phone: [redacted-phone]');
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 0901234567'),
    '[redacted-id] [redacted-phone]'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 0901 234 567'),
    '[redacted-id] [redacted-phone]'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 01/01/1990'),
    '[redacted-id] 01/01/1990'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079.203.001.234 3 retries'),
    '[redacted-id] 3 retries'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234\n3 retries'),
    '[redacted-id] 3 retries'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 09:30'),
    '[redacted-id] 09:30'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234\n09:30'),
    '[redacted-id] 09:30'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 1990'),
    '[redacted-id] 1990'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 1500 requests'),
    '[redacted-id] 1500 requests'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 429 (rate limit)'),
    '[redacted-id] 429 (rate limit)'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 025 123 456'),
    '[redacted-id] 025 123 456'
  );
  assert.equal(
    redactAndBoundErrorText('CCCD: 079 203 001 234 567'),
    '[redacted-id] 567'
  );

  // Dates, invalid lengths, non-qualifier words, and unrelated IDs remain unredacted.
  const negatives = [
    'CCCD: 2026-12-28',
    'CCCD: 2026-12-28 09:30',
    'CCCD: 2026.12.28 09:30',
    'CCCD: 28.12.2026 09:30',
    'CCCD: 28-12-2026 09:30',
    'CCCD: 28/12/2026 09:30',
    'CCCD: 12345678',
    'CCCD: 0792030012345',
    'CCCD: 079 203 001 2345',
    'CCCD: 079-203-001-2345',
    'CCCD: 079.203.001.2345',
    'CCCD sốc 079203001234',
    'CCCD sống 079203001234',
    'CCCD soạn 079203001234',
    'CCCD sở 079203001234'.normalize('NFD'),
    'order_id=079203001234',
    'cccd_request_id: 079 203 001 234',
    'mycccd_number: 079-203-001-234',
    'đcccd_number: 079203001234',
  ];
  for (const safe of negatives) {
    assert.equal(
      redactAndBoundErrorText(safe, 500),
      safe,
      `unexpected redaction for "${safe}"`
    );
  }
});

test('issue #6339: redactAndBoundErrorText redacts escaped single-quoted credentials and stays linear on long backslash runs', () => {
  const exactCases = [
    ["password=\\'super-secret-value\\'", '[redacted-credential]'],
    ["password=\\'super secret value\\'", '[redacted-credential]'],
    ["password=\\'secret", '[redacted-credential]'],
    ["password=\\'secret\\\\", '[redacted-credential]'],
    ["password=\\'foo\\' safe=ok", '[redacted-credential] safe=ok'],
    ['password=\\\'a"b\\\' safe=ok', '[redacted-credential] safe=ok'],
    ['password=\\"a\'b\\" safe=ok', '[redacted-credential] safe=ok'],
    ["password=\\'a\\\\b\\' safe=ok", '[redacted-credential] safe=ok'],
    ['password=\\"secret\\\\', '[redacted-credential]'],
    ["Authorization: Bearer \\'sq-auth-secret with spaces\\'", '[redacted-auth]'],
    ["Bearer \\'sq-bearer-secret with spaces\\'", 'Bearer [redacted-token]'],
    ["x-api-key: \\'sq-api-key\\'", '[redacted-api-key]'],
    ["Cookie: \\'sid=sq-cookie\\'", '[redacted-cookie]'],
    ["{\\'token\\':\\'sq-json-token\\'}", '{[redacted-credential]}'],
    ["{\\\\'token\\\\':\\\\'sq-nested-token\\\\'}", '{[redacted-credential]}'],
  ];

  for (const [input, expected] of exactCases) {
    assert.equal(
      redactAndBoundErrorText(input, 500),
      expected,
      `unexpected redaction for "${input}"`
    );
  }

  // Warm up regex compilation before timing assertions.
  redactAndBoundErrorText(`password=\\"${'\\'.repeat(64)}`, 500);
  redactAndBoundErrorText(`password=\\'${'\\'.repeat(64)}`, 500);

  for (const n of [80_000, 160_000]) {
    const backslashes = '\\'.repeat(n);
    const scalingCases = [
      [`escaped dq unclosed n=${n}`, `password=\\"${backslashes}`, '[redacted-credential]'],
      [`escaped sq unclosed n=${n}`, `password=\\'${backslashes}`, '[redacted-credential]'],
      [`escaped dq closed n=${n}`, `password=\\"${backslashes}\\" tail`, '[redacted-credential] tail'],
      [`escaped sq closed n=${n}`, `password=\\'${backslashes}\\' tail`, '[redacted-credential] tail'],
      [`unquoted kv n=${n}`, `password=${backslashes}`, `password=${backslashes.slice(0, 188)}...`],
      [`bare backslashes n=${n}`, `${backslashes}x`, `${backslashes.slice(0, 197)}...`],
      [`auth digest param n=${n}`, `Authorization: Digest a=\\"${backslashes}`, '[redacted-auth]'],
    ];

    for (const [label, input, expected] of scalingCases) {
      // Un-timed warm-up plus best of 3 monotonic runs with a generous linear-time
      // ceiling avoids loaded-runner flakes while still catching ReDoS regressions
      // (DOS/Rate#6892).
      let out = redactAndBoundErrorText(input, 200);
      let bestMs = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const start = performance.now();
        out = redactAndBoundErrorText(input, 200);
        const elapsedMs = performance.now() - start;
        if (elapsedMs < bestMs) {
          bestMs = elapsedMs;
        }
      }
      assert.equal(out, expected, `${label}: unexpected output`);
      assert.ok(
        bestMs < 1500,
        `${label}: best of 3 took ${bestMs.toFixed(1)} ms (expected < 1500 ms)`
      );
    }
  }
});

test('issue #6819: CANONICAL_RATE_CATEGORIES stays in exact parity with ALL_CANONICAL_CATEGORY_SLUGS', () => {
  const sourcePath = path.resolve(
    __dirname,
    '../../../apps/web/src/lib/canonical-category-slugs.ts'
  );
  const source = fs.readFileSync(sourcePath, 'utf8');
  const match =
    /export const ALL_CANONICAL_CATEGORY_SLUGS\s*:\s*readonly\s+CanonicalCategorySlug\[\]\s*=\s*\[([\s\S]*?)\]\s*as const;/.exec(
      source
    );
  assert.ok(match, 'Failed to locate ALL_CANONICAL_CATEGORY_SLUGS array literal');

  // Ensure the array body only contains single-quoted slug literals and commas/whitespace.
  const withoutStrings = match[1].replace(/'[a-z0-9-]+'/g, '').replace(/[\s,]/g, '');
  assert.equal(
    withoutStrings,
    '',
    `Unexpected tokens in ALL_CANONICAL_CATEGORY_SLUGS: ${withoutStrings}`
  );

  const canonicalSlugs = [...match[1].matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]);
  assert.ok(canonicalSlugs.length > 0, 'ALL_CANONICAL_CATEGORY_SLUGS must not be empty');
  const canonicalSet = new Set(canonicalSlugs);
  assert.equal(
    canonicalSet.size,
    canonicalSlugs.length,
    'ALL_CANONICAL_CATEGORY_SLUGS must not contain duplicate slugs'
  );

  const missingInAdapter = [...canonicalSet].filter(
    (slug) => !CANONICAL_RATE_CATEGORIES.has(slug)
  );
  const extraInAdapter = [...CANONICAL_RATE_CATEGORIES].filter(
    (slug) => !canonicalSet.has(slug)
  );
  assert.deepEqual(
    { missingInAdapter, extraInAdapter },
    { missingInAdapter: [], extraInAdapter: [] },
    'CANONICAL_RATE_CATEGORIES must exactly match ALL_CANONICAL_CATEGORY_SLUGS'
  );

  // Explicit regression checks for newly synced and removed stale categories.
  assert.deepEqual(
    parseRateCanonicalUrlParts('https://rate.vn/air-conditioners/daikin-ftkb25'),
    {
      category: 'air-conditioners',
      slug: 'daikin-ftkb25',
      directCategoryRoot: true,
    }
  );
  assert.deepEqual(
    parseRateCanonicalUrlParts('https://rate.vn/vi/air-conditioners/daikin-ftkb25'),
    {
      category: 'air-conditioners',
      slug: 'daikin-ftkb25',
      directCategoryRoot: false,
    }
  );
  assert.equal(
    parseRateCanonicalUrlParts('https://rate.vn/keyboards/logitech-mx-keys'),
    null
  );
  assert.equal(
    parseRateCanonicalUrlParts('https://rate.vn/vi/keyboards/logitech-mx-keys'),
    null
  );

  for (const slug of canonicalSet) {
    assert.deepEqual(
      parseRateCanonicalUrlParts(`https://rate.vn/${slug}/sample-item`),
      {
        category: slug,
        slug: 'sample-item',
        directCategoryRoot: true,
      },
      `Expected canonical category "${slug}" to be accepted`
    );
  }

  for (const staleSlug of [
    'keyboards',
    'mice',
    'speakers',
    'routers',
    'power-banks',
    'chargers',
    'ssds',
    'gpus',
    'cpus',
    'smart-home',
    'appliances',
  ]) {
    assert.equal(
      parseRateCanonicalUrlParts(`https://rate.vn/${staleSlug}/sample-item`),
      null,
      `Expected stale category "${staleSlug}" to be rejected`
    );
  }
});
