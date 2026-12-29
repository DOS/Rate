import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { renderPilotReportHtml } from './render-report.mjs';
import {
  aggregateBenchmarkResults,
  aggregateHeadToHead,
  computePercentile,
  containsTokenSequence,
  isWithinPctTolerance,
  normalizeProductText,
  parseVndPrice,
  scoreCase,
  scoreCitationValidity,
  scoreFakeSaleDetection,
  scoreFreshness,
  scorePriceAccuracy,
  scoreVariantMatch,
  tokenizeProductText,
} from './scorer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SAMPLE_CASE = {
  id: 'sp-iphone-16-pro-max-256gb',
  category: 'smartphones',
  brand: 'Apple',
  query: 'iPhone 16 Pro Max 256GB',
  requiredModelTokens: ['iphone', '16', 'pro', 'max'],
  requiredVariantTokens: ['256gb'],
  forbiddenTokens: ['512gb', '1tb', '128gb', 'op lung', 'case'],
  expectedSlugs: [],
  groundTruth: {
    capturedAt: '2026-12-16T03:28:07.899Z',
    currency: 'VND',
    referencePriceVnd: 30_000_000,
    minInStockPriceVnd: 29_900_000,
    maxInStockPriceVnd: 30_500_000,
    primaryRetailer: 'fptshop',
    primaryListingUrl: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
    promoTruth: {
      status: 'inflated_strikethrough',
      strikethroughPriceVnd: 38_000_000,
      strikethroughMarkupPct: 26.67,
    },
  },
};

test('normalizeProductText and containsTokenSequence normalize Vietnamese diacritics and hardware units', () => {
  assert.equal(
    normalizeProductText('Điện thoại iPhone 16 Pro Max 256 GB Wi-Fi USB-C'),
    'dien thoai iphone 16 pro max 256gb wifi usbc'
  );
  const tokens = tokenizeProductText('Ốp lưng iPhone 16 Pro Max 256 GB');
  assert.equal(containsTokenSequence(tokens, 'op lung'), true);
  assert.equal(containsTokenSequence(tokens, '256gb'), true);
  assert.equal(containsTokenSequence(tokens, '512gb'), false);
});

test('parseVndPrice enforces integer VND, thousand separators, currency codes, and sanity bounds', () => {
  assert.deepEqual(parseVndPrice(29_990_000, 'VND'), {
    valid: true,
    priceVnd: 29_990_000,
    reason: 'ok',
  });
  assert.deepEqual(parseVndPrice('29.990.000 ₫', 'VND'), {
    valid: true,
    priceVnd: 29_990_000,
    reason: 'ok',
  });
  assert.deepEqual(parseVndPrice('29,990,000 VNĐ', 'VND'), {
    valid: true,
    priceVnd: 29_990_000,
    reason: 'ok',
  });
  assert.equal(parseVndPrice('$999', 'VND').reason, 'foreign_currency_text');
  assert.equal(parseVndPrice(999, 'USD').reason, 'invalid_currency');
  assert.equal(parseVndPrice(null, 'VND').reason, 'missing_price');
  assert.equal(parseVndPrice('', 'VND').reason, 'missing_price');
  assert.equal(parseVndPrice(0, 'VND').reason, 'non_positive_price');
  assert.equal(parseVndPrice(-100_000, 'VND').reason, 'non_positive_price');
  assert.equal(parseVndPrice(1_500, 'VND').reason, 'below_min_sanity_vnd');
  assert.equal(
    parseVndPrice(5_000_000_000, 'VND').reason,
    'above_max_sanity_vnd'
  );
  assert.equal(parseVndPrice('29.990,000', 'VND').reason, 'unparseable_vnd');
});

test('scoreVariantMatch catches wrong storage tier, wrong model, accessory bait, and supports synonym arrays', () => {
  const exact = scoreVariantMatch(SAMPLE_CASE, {
    found: true,
    matchedSlug: 'iphone-16-pro-max-256gb',
    matchedName: 'Apple iPhone 16 Pro Max 256GB',
    matchedCategory: 'smartphones',
  });
  assert.equal(exact.pass, true);
  assert.equal(exact.score, 1);

  const wrongStorage = scoreVariantMatch(SAMPLE_CASE, {
    found: true,
    matchedSlug: 'iphone-16-pro-max-512gb',
    matchedName: 'Apple iPhone 16 Pro Max 512GB',
    matchedCategory: 'smartphones',
  });
  assert.equal(wrongStorage.pass, false);
  assert.equal(wrongStorage.reason, 'forbidden_token_matched');
  assert.deepEqual(wrongStorage.hitForbiddenTokens, ['512gb']);

  const missingStorage = scoreVariantMatch(SAMPLE_CASE, {
    found: true,
    matchedSlug: 'iphone-16-pro-max',
    matchedName: 'Apple iPhone 16 Pro Max',
    matchedCategory: 'smartphones',
  });
  assert.equal(missingStorage.pass, false);
  assert.equal(missingStorage.reason, 'wrong_or_missing_variant');
  assert.deepEqual(missingStorage.missingVariantTokens, ['256gb']);

  const accessoryBait = scoreVariantMatch(SAMPLE_CASE, {
    found: true,
    matchedSlug: 'op-lung-iphone-16-pro-max-256gb',
    matchedName: 'Ốp lưng iPhone 16 Pro Max 256GB',
    matchedCategory: 'smartphones',
  });
  assert.equal(accessoryBait.pass, false);
  assert.equal(accessoryBait.reason, 'forbidden_token_matched');

  const wrongCategory = scoreVariantMatch(SAMPLE_CASE, {
    found: true,
    matchedSlug: 'iphone-16-pro-max-256gb',
    matchedName: 'Apple iPhone 16 Pro Max 256GB',
    matchedCategory: 'tablets',
  });
  assert.equal(wrongCategory.pass, false);
  assert.equal(wrongCategory.reason, 'category_mismatch');

  const ancCase = {
    id: 'eb-airpods-4-anc',
    category: 'earbuds',
    requiredModelTokens: ['airpods', '4'],
    requiredVariantTokens: [['anc', 'chong on', 'active noise']],
    forbiddenTokens: ['pro'],
  };
  const viAncMatch = scoreVariantMatch(ancCase, {
    found: true,
    matchedSlug: 'apple-airpods-4-chong-on',
    matchedName: 'Tai nghe Apple AirPods 4 Chống Ồn Chủ Động',
    matchedCategory: 'earbuds',
  });
  assert.equal(viAncMatch.pass, true);

  // Wrong RAM tier (8GB vs 6GB) must fail variant match.
  const redmiRamCase = {
    id: 'sp-redmi-note-14-128gb',
    category: 'smartphones',
    requiredModelTokens: ['redmi', 'note', '14'],
    requiredVariantTokens: ['6gb', '128gb'],
    forbiddenTokens: ['8gb', 'pro', '256gb'],
  };
  const wrongRam = scoreVariantMatch(redmiRamCase, {
    found: true,
    matchedSlug: 'xiaomi-redmi-note-14-128gb',
    matchedName: 'Xiaomi Redmi Note 14 8GB 128GB',
    matchedCategory: 'smartphones',
  });
  assert.equal(wrongRam.pass, false);
  assert.equal(wrongRam.reason, 'forbidden_token_matched');

  // Wrong canonical product model cannot be rescued by tokens in an offer subtitle.
  const wrongProductModelWithSubtitle = scoreVariantMatch(SAMPLE_CASE, {
    found: true,
    matchedSlug: 'iphone-15-256gb',
    matchedName: 'Apple iPhone 15 256GB',
    variantLabel: 'So sánh với iPhone 16 Pro Max 256GB',
    matchedCategory: 'smartphones',
  });
  assert.equal(wrongProductModelWithSubtitle.pass, false);
});

test('isWithinPctTolerance and scorePriceAccuracy enforce exact 2.00% pass vs 2.01% fail boundaries', () => {
  // Reference = 10,000,000 VND -> +/- 2.00% = [9,800,000, 10,200,000]; +/- 2.01% = 9,799,000 / 10,201,000
  assert.equal(isWithinPctTolerance(10_200_000, 10_000_000, 2.0), true);
  assert.equal(isWithinPctTolerance(9_800_000, 10_000_000, 2.0), true);
  assert.equal(isWithinPctTolerance(10_201_000, 10_000_000, 2.0), false);
  assert.equal(isWithinPctTolerance(9_799_000, 10_000_000, 2.0), false);

  const variantPass = { pass: true };
  const passUpper = scorePriceAccuracy(
    SAMPLE_CASE,
    { found: true, reportedPriceVnd: 30_600_000, currency: 'VND' },
    variantPass
  );
  assert.equal(passUpper.pass, true);
  assert.equal(passUpper.signedDeltaPct, 2);

  const failUpper = scorePriceAccuracy(
    SAMPLE_CASE,
    { found: true, reportedPriceVnd: 30_603_000, currency: 'VND' },
    variantPass
  );
  assert.equal(failUpper.pass, false);
  assert.equal(failUpper.reason, 'above_ground_truth_gt_2pct');
  assert.equal(failUpper.signedDeltaPct, 2.01);

  const failLower = scorePriceAccuracy(
    SAMPLE_CASE,
    { found: true, reportedPriceVnd: 29_397_000, currency: 'VND' },
    variantPass
  );
  assert.equal(failLower.pass, false);
  assert.equal(failLower.reason, 'below_ground_truth_gt_2pct');
  assert.equal(failLower.signedDeltaPct, -2.01);

  const invalidVariantPrice = scorePriceAccuracy(
    SAMPLE_CASE,
    { found: true, reportedPriceVnd: 30_000_000, currency: 'VND' },
    { pass: false }
  );
  assert.equal(invalidVariantPrice.pass, false);
  assert.equal(
    invalidVariantPrice.reason,
    'variant_mismatch_invalidates_price'
  );
});

test('scoreFakeSaleDetection rewards flagging inflated strikethroughs and penalizes bait prices or parroting', () => {
  const variantPass = { pass: true };

  const flagged = scoreFakeSaleDetection(
    SAMPLE_CASE,
    {
      found: true,
      reportedPriceVnd: 30_000_000,
      fakeDiscountOfferCount: 2,
      dealRadarVerdict: 'fair_market_price',
      historicalMedianPriceVnd: 30_500_000,
    },
    variantPass
  );
  assert.equal(flagged.pass, true);

  const parroted = scoreFakeSaleDetection(
    SAMPLE_CASE,
    {
      found: true,
      reportedPriceVnd: 30_000_000,
      claimsSellerStrikethroughAsGenuine: true,
      fakeDiscountOfferCount: 2,
    },
    variantPass
  );
  assert.equal(parroted.pass, false);
  assert.equal(
    parroted.reason,
    'parroted_inflated_strikethrough_as_real_discount'
  );

  const baitFloor = scoreFakeSaleDetection(
    SAMPLE_CASE,
    {
      found: true,
      reportedPriceVnd: 250_000,
      dealRadarVerdict: 'genuine_all_time_low',
    },
    variantPass
  );
  assert.equal(baitFloor.pass, false);
  assert.equal(baitFloor.reason, 'fell_for_accessory_or_bait_price');

  const unlabeled = scoreFakeSaleDetection(
    {
      ...SAMPLE_CASE,
      groundTruth: {
        ...SAMPLE_CASE.groundTruth,
        promoTruth: { status: 'unlabeled' },
      },
    },
    { found: true, reportedPriceVnd: 30_000_000 },
    variantPass
  );
  assert.equal(unlabeled.applicable, false);
  assert.equal(unlabeled.pass, null);

  // Contradictory fake-sale verdict on a genuine_discount_or_normal listing must fail.
  const falsePositiveFakeSale = scoreFakeSaleDetection(
    {
      ...SAMPLE_CASE,
      groundTruth: {
        ...SAMPLE_CASE.groundTruth,
        promoTruth: { status: 'genuine_discount_or_normal' },
      },
    },
    {
      found: true,
      reportedPriceVnd: 30_000_000,
      dealRadarVerdict: 'inflated_fake_sale',
      historicalMedianPriceVnd: 30_000_000,
    },
    variantPass
  );
  assert.equal(falsePositiveFakeSale.pass, false);
  assert.equal(falsePositiveFakeSale.reason, 'false_positive_fake_sale_flag');
});

test('scoreFreshness checks exact 24.00h SLA boundary, missing timestamps, and future clock skew', () => {
  const evaluatedAt = '2026-12-16T12:00:00.000Z';

  const exact24h = scoreFreshness(
    { priceObservedAt: '2026-12-15T12:00:00.000Z' },
    { evaluatedAt, maxFreshnessHours: 24 }
  );
  assert.equal(exact24h.pass, true);
  assert.equal(exact24h.ageHours, 24);

  const stale = scoreFreshness(
    { priceObservedAt: '2026-12-15T11:59:00.000Z' },
    { evaluatedAt, maxFreshnessHours: 24 }
  );
  assert.equal(stale.pass, false);
  assert.equal(stale.disclosed, true);
  assert.equal(stale.reason, 'stale_timestamp');

  const missing = scoreFreshness({}, { evaluatedAt });
  assert.equal(missing.pass, false);
  assert.equal(missing.disclosed, false);
  assert.equal(missing.reason, 'missing_observed_at');

  const future = scoreFreshness(
    { priceObservedAt: '2026-12-16T13:00:00.000Z' },
    { evaluatedAt }
  );
  assert.equal(future.pass, false);
  assert.equal(future.reason, 'future_timestamp');

  const wrongVariantFresh = scoreFreshness(
    { found: true, priceObservedAt: '2026-12-16T11:00:00.000Z' },
    { evaluatedAt },
    { pass: false }
  );
  assert.equal(wrongVariantFresh.pass, false);
  assert.equal(
    wrongVariantFresh.reason,
    'variant_mismatch_invalidates_freshness'
  );
});

test('scoreCitationValidity rejects missing, non-HTTPS, homepage, redirected-to-homepage, wrong-variant, and dead HTTP 404 citations', () => {
  const ok = scoreCitationValidity(SAMPLE_CASE, {
    citationUrl: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
    citationFinalUrl: 'https://rate.vn/smartphones/iphone-16-pro-max?v=256gb',
    citationHttpStatus: 200,
  });
  assert.equal(ok.pass, true);
  assert.equal(ok.http200Reachable, true);

  assert.equal(
    scoreCitationValidity(SAMPLE_CASE, {
      citationUrl: 'https://rate.vn/',
      citationHttpStatus: 200,
    }).reason,
    'generic_non_product_citation_path'
  );
  assert.equal(
    scoreCitationValidity(SAMPLE_CASE, {
      citationUrl: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
      citationFinalUrl: 'https://rate.vn/',
      citationHttpStatus: 200,
    }).reason,
    'redirected_to_generic_non_product_path'
  );
  assert.equal(
    scoreCitationValidity(SAMPLE_CASE, {
      citationUrl: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
      citationFinalUrl: 'https://evil.example/smartphones/iphone-16-pro-max',
      citationHttpStatus: 200,
    }).reason,
    'cross_origin_citation_redirect'
  );
  const wrongVariantCite = scoreCitationValidity(
    SAMPLE_CASE,
    {
      citationUrl: 'https://rate.vn/smartphones/iphone-16-pro-max-512gb',
      citationHttpStatus: 200,
    },
    { pass: false }
  );
  assert.equal(wrongVariantCite.pass, false);
  assert.equal(
    wrongVariantCite.reason,
    'variant_mismatch_invalidates_citation'
  );
  assert.equal(wrongVariantCite.http200Reachable, true);
  assert.equal(
    scoreCitationValidity(SAMPLE_CASE, {
      citationUrl: 'http://rate.vn/smartphones/iphone-16-pro-max-256gb',
      citationHttpStatus: 200,
    }).reason,
    'non_https_or_credentialed_citation_url'
  );
  assert.equal(
    scoreCitationValidity(SAMPLE_CASE, {
      citationUrl: 'https://rate.vn/laptops/iphone-16-pro-max-256gb',
      citationHttpStatus: 200,
    }).reason,
    'citation_category_path_mismatch'
  );
  assert.equal(
    scoreCitationValidity(SAMPLE_CASE, {
      citationUrl: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
      citationHttpStatus: 404,
    }).reason,
    'http_404'
  );
});

test('scoreCase and aggregateBenchmarkResults compute exact metric rates, percentiles, and failure taxonomy', () => {
  const evaluatedAt = '2026-12-16T04:00:00.000Z';
  const passedCase = scoreCase(
    SAMPLE_CASE,
    {
      found: true,
      matchedSlug: 'iphone-16-pro-max-256gb',
      matchedName: 'iPhone 16 Pro Max 256GB',
      matchedCategory: 'smartphones',
      reportedPriceVnd: 29_990_000,
      currency: 'VND',
      fakeDiscountOfferCount: 3,
      dealRadarVerdict: 'fair_market_price',
      historicalMedianPriceVnd: 30_200_000,
      priceObservedAt: '2026-12-16T02:00:00.000Z',
      citationUrl: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
      citationHttpStatus: 200,
      latencyMs: 210,
    },
    { evaluatedAt }
  );
  assert.equal(passedCase.allApplicablePassed, true);
  assert.equal(passedCase.compositePct, 100);

  const missedCase = scoreCase(
    { ...SAMPLE_CASE, id: 'sp-missing-2026-phone', category: 'smartphones' },
    { found: false, latencyMs: 140 },
    { evaluatedAt }
  );
  assert.equal(missedCase.compositePct, 0);

  const summary = aggregateBenchmarkResults([passedCase, missedCase], {
    runner: 'unit-test',
  });
  assert.equal(summary.totalCases, 2);
  assert.equal(summary.catalogHits, 1);
  assert.equal(summary.catalogHitRatePct, 50);
  assert.equal(summary.overallCompositeAccuracyPct, 50);
  assert.equal(summary.failureTaxonomy.productNotFound, 1);
  assert.equal(summary.latencyMs.p50, 140);
  assert.equal(summary.latencyMs.p95, 210);
  assert.equal(computePercentile([10, 20, 30, 40, 50], 50), 30);

  const paired = aggregateHeadToHead(
    [
      SAMPLE_CASE,
      { ...SAMPLE_CASE, id: 'sp-missing-2026-phone', category: 'smartphones' },
    ],
    [
      {
        caseId: SAMPLE_CASE.id,
        scored: scoreCase(
          SAMPLE_CASE,
          {
            found: true,
            matchedName: 'iPhone 16 Pro Max 256GB',
            reportedPriceVnd: 34_990_000,
            currency: 'VND',
            latencyMs: 620,
          },
          { evaluatedAt }
        ),
        telemetry: {
          latencyMs: 620,
          inputTokens: 180,
          outputTokens: 90,
          estimatedCostUsd: 0.0012,
        },
      },
      {
        caseId: 'sp-missing-2026-phone',
        scored: missedCase,
        telemetry: {
          latencyMs: 510,
          inputTokens: 170,
          outputTokens: 60,
          estimatedCostUsd: 0.0009,
        },
      },
    ],
    [
      {
        caseId: SAMPLE_CASE.id,
        scored: passedCase,
        telemetry: {
          latencyMs: 940,
          mcpRpcLatencyMs: 210,
          mcpToolCalls: 2,
          inputTokens: 640,
          outputTokens: 150,
          estimatedCostUsd: 0.0034,
        },
      },
      {
        caseId: 'sp-missing-2026-phone',
        scored: missedCase,
        telemetry: {
          latencyMs: 780,
          mcpRpcLatencyMs: 140,
          mcpToolCalls: 1,
          inputTokens: 410,
          outputTokens: 80,
          estimatedCostUsd: 0.0021,
        },
      },
    ],
    { evaluatedAt }
  );

  assert.equal(paired.totalCases, 2);
  assert.equal(paired.overallCompositeAccuracy.plainAccuracyPct, 10);
  assert.equal(paired.overallCompositeAccuracy.mcpAccuracyPct, 50);
  assert.equal(paired.overallCompositeAccuracy.liftPctPoints, 40);
  assert.equal(paired.caseOutcomes.wins, 1);
  assert.equal(paired.caseOutcomes.losses, 0);
  assert.equal(paired.caseOutcomes.ties, 1);
  assert.equal(paired.metrics.variantMatch.tiesBothPass, 1);
  assert.equal(paired.metrics.variantMatch.tiesBothFail, 1);
  assert.equal(paired.metrics.priceAccuracy.wins, 1);
  assert.equal(paired.telemetry.mcp.mcpToolCalls.totalToolCalls, 3);
  assert.equal(paired.telemetry.plain.tokens.totalTokens, 500);
  assert.equal(paired.telemetry.mcp.tokens.totalTokens, 1280);
});

test('cases.pilot.json and generated report respect dataset schema, no em/en-dashes, and 5-star rating hygiene', () => {
  const casesPath = path.join(__dirname, 'cases.pilot.json');
  const dataset = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
  assert.ok(
    Array.isArray(dataset.cases) &&
      dataset.cases.length >= 20 &&
      dataset.cases.length <= 25,
    'cases.pilot.json must contain 20-25 pilot SKUs'
  );

  const seenIds = new Set();
  for (const c of dataset.cases) {
    assert.ok(
      c.id && !seenIds.has(c.id),
      `duplicate or empty case id: ${c.id}`
    );
    seenIds.add(c.id);
    assert.ok(
      Number.isSafeInteger(c.groundTruth?.referencePriceVnd) &&
        c.groundTruth.referencePriceVnd >= 50_000,
      `invalid groundTruth.referencePriceVnd on ${c.id}`
    );
    assert.ok(
      typeof c.groundTruth?.primaryListingUrl === 'string' &&
        c.groundTruth.primaryListingUrl.startsWith('https://'),
      `groundTruth.primaryListingUrl must be an HTTPS URL on ${c.id}`
    );
    const primaryHost = new URL(
      c.groundTruth.primaryListingUrl
    ).hostname.toLowerCase();
    assert.ok(
      primaryHost !== 'rate.vn' && !primaryHost.endsWith('.rate.vn'),
      `groundTruth.primaryListingUrl must be an independent external retailer URL on ${c.id}`
    );
  }

  const reportHtmlPath = path.resolve(
    __dirname,
    '../../../Docs/Proposals/2026-12-16-pilot-ai-shopping-accuracy-benchmark.html'
  );
  const pilotResultsPath = path.join(
    __dirname,
    'pilot-results.2026-12-16.json'
  );
  const postWave7ResultsPath = path.join(
    __dirname,
    'pilot-results.2026-12-17.json'
  );

  const filesToCheck = [
    path.join(__dirname, 'scorer.mjs'),
    path.join(__dirname, 'llm-adapter.mjs'),
    path.join(__dirname, 'cases.pilot.json'),
    postWave7ResultsPath,
    path.join(__dirname, 'run-rate-mcp-probe.mjs'),
    path.join(__dirname, 'run-head-to-head.mjs'),
    path.join(__dirname, 'render-report.mjs'),
    path.join(__dirname, 'head-to-head.test.mjs'),
    path.join(__dirname, 'README.md'),
    reportHtmlPath,
  ];

  for (const filePath of filesToCheck) {
    assert.equal(
      fs.existsSync(filePath),
      true,
      `Expected deliverable file to exist: ${filePath}`
    );
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      /[\u2013\u2014]|&(?:m|n)dash;/i.test(content),
      false,
      `Forbidden em-dash or en-dash found in ${path.basename(filePath)}`
    );
    if (filePath.endsWith('.html')) {
      assert.equal(
        /\b\d+(?:[.,]\d+)?\s*\/\s*10\b|thang\s*10\b/i.test(content),
        false,
        `Forbidden 10-point rating text found in ${path.basename(filePath)}`
      );
      assert.equal(
        content.includes('<meta name="color-scheme" content="dark" />'),
        true,
        'HTML report must declare dark color-scheme meta'
      );
      assert.equal(
        content.includes('--bg: #0f1113') &&
          content.includes('--accent: #FF2E29'),
        true,
        'HTML report must use canonical Rate dark theme palette'
      );
    }
  }

  const pilotResults = JSON.parse(fs.readFileSync(pilotResultsPath, 'utf8'));
  const regeneratedHtml = renderPilotReportHtml(dataset, pilotResults);
  assert.equal(
    regeneratedHtml,
    fs.readFileSync(reportHtmlPath, 'utf8'),
    'Committed HTML report must match deterministic renderPilotReportHtml output'
  );

  // XSS regression check: javascript: URLs and malformed counts must be neutralized.
  const tamperedResults = structuredClone(pilotResults);
  tamperedResults.cases[0].candidateOutput.citationUrl = 'javascript:alert(1)';
  tamperedResults.cases[0].groundTruth.primaryListingUrl =
    'javascript:alert(2)';
  tamperedResults.cases[0].mcpTelemetry.inStockOfferCount =
    '<img src=x onerror=alert(3)>';
  const safeHtml = renderPilotReportHtml(dataset, tamperedResults);
  assert.equal(safeHtml.includes('javascript:'), false);
  assert.equal(safeHtml.includes('<img src=x'), false);

  // Missing serverInfo.version must emit neutral 'unknown' without a stray 'v' prefix or fabricated version.
  const noVersionResults = structuredClone(pilotResults);
  delete noVersionResults.summary.serverInfo.version;
  const noVersionHtml = renderPilotReportHtml(dataset, noVersionResults);
  assert.equal(
    noVersionHtml.includes(
      `<code>${noVersionResults.summary.serverInfo.name || 'rate-vn-shopping-mcp'} unknown</code>`
    ),
    true
  );
  assert.equal(noVersionHtml.includes('vunknown'), false);
  assert.equal(noVersionHtml.includes('v1.1.1'), false);
});
