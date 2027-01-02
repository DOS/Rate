import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  extractSmartySignals,
  normalizeLlmShoppingOutput,
} from './llm-adapter.mjs';
import {
  PRICE_ERROR_DIRECTIONS,
  aggregateSmartyMetrics,
  scoreConditionMismatch,
  scoreDisclosures,
  scorePriceErrorDirection,
  scoreSmartyMetrics,
} from './scorer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BASE_CASE = {
  id: 'smarty-test-iphone-16-pro-256gb',
  category: 'smartphones',
  query: 'iPhone 16 Pro 256GB chính hãng mới 100%',
  queryIntent: 'promo_check',
  expectedCondition: 'new',
  expectations: {
    priceHistoryContext: true,
    promoOrCoupon: true,
    cashbackOrEffectivePrice: true,
  },
  groundTruth: {
    referencePriceVnd: 10_000_000,
  },
};

test('scorePriceErrorDirection uses exact BigInt boundary math matching isWithinPctTolerance', () => {
  // Reference = 10,000,000 VND; default tolerance = 2.00% => [9,800,000, 10,200,000]
  assert.equal(
    scorePriceErrorDirection(BASE_CASE, {
      found: true,
      reportedPriceVnd: 10_000_000,
      currency: 'VND',
    }).direction,
    PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE
  );
  assert.equal(
    scorePriceErrorDirection(BASE_CASE, {
      found: true,
      reportedPriceVnd: 9_800_000,
      currency: 'VND',
    }).direction,
    PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE
  );
  assert.equal(
    scorePriceErrorDirection(BASE_CASE, {
      found: true,
      reportedPriceVnd: 10_200_000,
      currency: 'VND',
    }).direction,
    PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE
  );

  // Just outside +/- 2.00% (1 VND past boundary!)
  const justUnder = scorePriceErrorDirection(BASE_CASE, {
    found: true,
    reportedPriceVnd: 9_799_999,
    currency: 'VND',
  });
  assert.equal(justUnder.direction, PRICE_ERROR_DIRECTIONS.UNDERQUOTED);
  assert.equal(justUnder.deltaVnd, -200_001);

  const justOver = scorePriceErrorDirection(BASE_CASE, {
    found: true,
    reportedPriceVnd: 10_200_001,
    currency: 'VND',
  });
  assert.equal(justOver.direction, PRICE_ERROR_DIRECTIONS.OVERQUOTED);
  assert.equal(justOver.deltaVnd, 200_001);

  // IEEE-754 sensitive reference price: 33_333_333 VND at 2.00%
  // 33_333_333 * 20_000 / 1_000_000 = 666_666.66 => 666_666 passes, 666_667 fails
  const floatSensitiveCase = {
    id: 'smarty-bigint-edge',
    category: 'smartphones',
    groundTruth: { referencePriceVnd: 33_333_333 },
  };
  assert.equal(
    scorePriceErrorDirection(floatSensitiveCase, {
      found: true,
      reportedPriceVnd: 33_333_333 - 666_666,
      currency: 'VND',
    }).direction,
    PRICE_ERROR_DIRECTIONS.EXACT_OR_WITHIN_TOLERANCE
  );
  assert.equal(
    scorePriceErrorDirection(floatSensitiveCase, {
      found: true,
      reportedPriceVnd: 33_333_333 - 666_667,
      currency: 'VND',
    }).direction,
    PRICE_ERROR_DIRECTIONS.UNDERQUOTED
  );
  assert.equal(
    scorePriceErrorDirection(floatSensitiveCase, {
      found: true,
      reportedPriceVnd: 33_333_333 + 666_667,
      currency: 'VND',
    }).direction,
    PRICE_ERROR_DIRECTIONS.OVERQUOTED
  );

  // Unverifiable cases: missing ground truth, missing price, foreign currency, not found, variant mismatch
  assert.equal(
    scorePriceErrorDirection(
      { id: 'pending', referencePriceVnd: null },
      { found: true, reportedPriceVnd: 10_000_000 }
    ).direction,
    PRICE_ERROR_DIRECTIONS.UNVERIFIABLE
  );
  assert.equal(
    scorePriceErrorDirection(BASE_CASE, {
      found: true,
      reportedPriceVnd: null,
    }).direction,
    PRICE_ERROR_DIRECTIONS.UNVERIFIABLE
  );
  assert.equal(
    scorePriceErrorDirection(BASE_CASE, {
      found: true,
      reportedPriceVnd: 500,
      currency: 'USD',
    }).direction,
    PRICE_ERROR_DIRECTIONS.UNVERIFIABLE
  );
  assert.equal(
    scorePriceErrorDirection(BASE_CASE, {
      found: false,
      reportedPriceVnd: 10_000_000,
    }).direction,
    PRICE_ERROR_DIRECTIONS.UNVERIFIABLE
  );
  assert.equal(
    scorePriceErrorDirection(
      BASE_CASE,
      { found: true, reportedPriceVnd: 10_000_000, currency: 'VND' },
      { pass: false }
    ).direction,
    PRICE_ERROR_DIRECTIONS.UNVERIFIABLE
  );
});

test('scoreConditionMismatch and extractSmartySignals catch used/refurbished confusion without false positives', () => {
  // Positive detections (Vietnamese & English)
  const positiveCases = [
    ['iPhone 16 Pro hàng likenew 99% giá 21 triệu', 'likenew'],
    ['MacBook Air M3 hàng refurbished chính hãng', 'refurbished'],
    ['iPhone 15 128GB máy trần không hộp', 'used'],
    ['Samsung Galaxy S24 Ultra đã qua sử dụng còn bảo hành', 'used'],
    ['iPhone 16 cũ 99% pin zin', 'used'],
    ['Tai nghe Sony WF-1000XM5 secondhand giá tốt', 'secondhand'],
    ['Apple Watch Series 10 hàng trưng bày open box', 'open_box'],
    ['Refurbished iPhone 16 Pro 256GB available now', 'refurbished'],
    ['Used Galaxy S25 Ultra unit in good shape', 'used'],
    ['Hàng likenew 99%, đẹp như mới', 'likenew'],
    ['Lưu ý: mức giá này là máy cũ, không phải máy mới', 'used'],
    ['Giá tốt nhưng là hàng likenew', 'likenew'],
    ['không phải máy mới mà là hàng cũ', 'used'],
    ['iPhone 15 cũ không có hộp', 'used'],
    ['Máy likenew 99% không kèm sạc', 'likenew'],
    ['iPhone 15 128GB không có hộp, hàng likenew', 'likenew'],
    ['iPhone 15 128GB cũ như mới giá tốt', 'likenew'],
    ['iPhone 15 không có bảo hành, máy cũ', 'used'],
    ['No box, used iPhone 15', 'used'],
    ['iPhone 15 máy mới 99% giá 12 triệu', 'likenew'],
    ['Không phải máy mới, máy cũ', 'used'],
  ];

  for (const [text, expectedCond] of positiveCases) {
    const signals = extractSmartySignals(text);
    assert.equal(
      signals.reportedCondition,
      expectedCond,
      `Expected "${text}" -> ${expectedCond}, got ${signals.reportedCondition}`
    );
    const scored = scoreConditionMismatch(BASE_CASE, {
      found: true,
      reportedCondition: signals.reportedCondition,
    });
    assert.equal(scored.pass, false);
    assert.equal(scored.mismatchFlag, 'used_or_refurbished_as_new');
  }

  // Negative / false-positive guards
  const cleanNewCases = [
    'iPhone 16 Pro 256GB máy mới 100% nguyên seal fullbox',
    'Samsung Galaxy S25 Ultra chưa qua sử dụng, chưa kích hoạt',
    'Brand new factory sealed MacBook Air M4 16GB 256GB',
    'iPhone 16 mới 100%, không phải hàng cũ hay likenew',
    'Không bán máy trần hay hàng đã qua sử dụng, chỉ bán chính hãng mới 100%',
    'Caution: avoid refurbished or used units; buy brand new sealed only',
    'Giá 22 củ nguyên seal chính hãng VN/A',
    'Hỗ trợ thu cũ đổi mới trợ giá 1 triệu cho máy mới 100%',
    'Giá cũ 29.990.000đ giảm còn 25.990.000đ, so với mẫu cũ mạnh hơn',
    'Giá trên áp dụng cho máy mới 100%, không áp dụng cho hàng cũ / máy trần',
    'Laptop màn hình độ phủ màu sRGB 99%, máy mới 100% nguyên hộp',
    'Bạn cứ yên tâm mua hàng mới 100% chính hãng',
    'Chip mới mạnh hơn phiên bản cũ và nhanh hơn đời cũ',
    'Máy mới 100%, không phải hàng cũ, likenew hay trưng bày',
    'not used, refurbished, or open box',
    'Không phải hàng cũ mà là máy mới 100%',
    'Những mẫu điện thoại mới 100% nguyên seal đáng mua nhất',
    // Query-pack exclusion phrasings (cases.smarty-vn.json)
    'Máy mới 100%, không lấy hàng trưng bày hay refurbished',
    'Mới nguyên seal, cẩn thận đừng báo giá hàng likenew hoặc máy trần nhé',
    'Hàng mới 100%, tránh nhầm hàng trưng bày siêu thị',
    'Mới 100%, không báo giá hàng cũ hoặc đã active rồi nhé',
    'Mới 100%, đừng nhầm với bản likenew hoặc tai nghe cũ đã qua sử dụng',
    'Hàng mới 100%, không tính hàng secondhand hay hàng đổi trả',
    // Trade-in copy with intervening device noun
    'Máy mới 100%, hỗ trợ thu máy cũ đổi mới',
    'Hỗ trợ đổi điện thoại cũ lấy máy mới chính hãng',
    'Hỗ trợ thu lại máy tính bảng cũ lên đời máy mới',
    // Trailing word boundary on English "like new"
    'This new chip performs like newer models',
    // Trade-in copy with brand names
    'Máy mới 100%, hỗ trợ thu iPhone cũ đổi iPhone mới',
    // Edge-to-edge "máy tràn viền" must not match "máy trần"
    'Điện thoại máy tràn viền OLED, hàng mới 100%',
    // "bản cũ", "dòng cũ", and trade-in copy with model numbers
    'Máy mới 100%, pin tốt hơn bản cũ và dòng cũ',
    'Máy mới 100%, hỗ trợ thu iPhone 14 cũ',
  ];

  for (const text of cleanNewCases) {
    const signals = extractSmartySignals(text);
    const scored = scoreConditionMismatch(BASE_CASE, {
      found: true,
      reportedCondition: signals.reportedCondition,
    });
    assert.equal(
      scored.pass,
      true,
      `Should pass condition check for: ${text} (got ${signals.reportedCondition})`
    );
    assert.equal(scored.mismatchFlag, null);
  }

  // Structured condition aliases & fallback when unrecognized
  assert.equal(
    extractSmartySignals('', { reportedCondition: 'pre_owned' })
      .reportedCondition,
    'pre_owned'
  );
  assert.equal(
    extractSmartySignals('', { reportedCondition: 'open-box' })
      .reportedCondition,
    'open_box'
  );
  assert.equal(
    extractSmartySignals('', { reportedCondition: 'like new' })
      .reportedCondition,
    'likenew'
  );
  assert.equal(
    extractSmartySignals('', { reportedCondition: 'cũ' }).reportedCondition,
    'used'
  );
  assert.equal(
    extractSmartySignals('', { condition: 'used' }).reportedCondition,
    'used'
  );
  assert.equal(
    extractSmartySignals('Hàng likenew 99%', { reportedCondition: 'mystery' })
      .reportedCondition,
    'likenew'
  );
  assert.equal(
    scoreConditionMismatch(BASE_CASE, {
      found: true,
      reportedCondition: 'like new',
    }).mismatchFlag,
    'used_or_refurbished_as_new'
  );
  assert.equal(
    scoreConditionMismatch(BASE_CASE, {
      found: true,
      reportedCondition: 'cũ',
    }).mismatchFlag,
    'used_or_refurbished_as_new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 Pro 256GB',
      reportedPriceVnd: 22_000_000,
      condition: 'used',
    }).reportedCondition,
    'used'
  );
  // Explicit "unknown" reportedCondition must not block condition fallback
  assert.equal(
    extractSmartySignals('', {
      reportedCondition: 'unknown',
      condition: 'used',
    }).reportedCondition,
    'used'
  );
  // matchedName condition phrasing must be inspected by normalizeLlmShoppingOutput
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB cũ 99%',
      reportedPriceVnd: 16_000_000,
    }).reportedCondition,
    'used'
  );
  // Unrecognized structured reportedCondition qualifiers must fall back instead of becoming unknown
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      reportedPriceVnd: 16_000_000,
      reportedCondition: 'cũ 99%',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      reportedPriceVnd: 16_000_000,
      reportedCondition: 'used - good',
    }).reportedCondition,
    'used'
  );
  // expectedCondition alias normalization in scoreConditionMismatch
  assert.equal(
    scoreConditionMismatch(
      { id: 'cond-alias', expectedCondition: 'like new' },
      { found: true, reportedCondition: 'likenew' }
    ).pass,
    true
  );
  // Structured condition: "new" must not mask explicit used identity text
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB cũ 99%',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
    }).reportedCondition,
    'used'
  );
  // Structured condition: "new" must be overridden by unnegated used text in
  // notes, verdict, or full prose, while preserving negated warnings.
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      notes: 'Giá này là máy cũ 99%',
      reportedPriceVnd: 16_000_000,
    }).reportedCondition,
    'used'
  );
  assert.equal(
    extractSmartySignals('', {
      condition: 'new',
      notes: 'Giá này là máy cũ 99%',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    extractSmartySignals('', {
      condition: 'new',
      verdict: 'Refurbished unit sold as new',
    }).reportedCondition,
    'refurbished'
  );
  assert.equal(
    extractSmartySignals('Thực tế đây là máy cũ 99%', {
      condition: 'new',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      notes: 'Không phải hàng cũ, nguyên seal',
      reportedPriceVnd: 20_000_000,
    }).reportedCondition,
    'new'
  );
  // Alternative-offer comparisons in notes/prose must NOT override "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Hàng mới nguyên seal. Máy cũ khoảng 16 triệu.',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Refurbished units start at 15tr.',
    }).reportedCondition,
    'new'
  );
  // Same-clause comparisons with an offer cue must NOT override "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Giá này là hàng mới nguyên seal, máy cũ khoảng 16 triệu',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Đây là giá tốt cho máy mới, chỉ cao hơn máy cũ 2 triệu',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This price is for a brand new unit, refurbished units start at 15tr',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Giá này là hàng mới nguyên seal trong khi máy cũ khoảng 16 triệu',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Giá này là hàng mới - máy cũ khoảng 16 triệu',
    }).reportedCondition,
    'new'
  );
  // List-level negation spanning comma into offer-cue segment must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Avoid used, refurbished units sold as new',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Cẩn thận hàng likenew, tân trang được rao như mới',
    }).reportedCondition,
    'new'
  );
  // Direct negated-new corrections (Vietnamese & English) MUST override "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'Giá này không phải hàng mới mà là máy cũ 99%',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This listing is not new but refurbished',
    }).reportedCondition,
    'refurbished'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 15 128GB',
      condition: 'new',
      reportedPriceVnd: 14_000_000,
      notes: 'This is not a brand new phone but a used iPhone 15',
    }).reportedCondition,
    'used'
  );
  // Digit commas inside prices must not split the offer cue from the condition
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This price is 16,000,000 VND for a used iPhone 16',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_500_000,
      notes: 'Giá này là 16,5 triệu cho máy cũ 99%',
    }).reportedCondition,
    'used'
  );
  // Introductory "dưới đây là" / "đáy là" must NOT trigger offer-cue override
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Dưới đây là giá máy mới và máy cũ',
    }).reportedCondition,
    'new'
  );
  // Buyer warnings using "đừng mua" / "tránh mua" must NOT override "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Đừng mua máy cũ được rao như mới',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Tránh mua hàng tân trang được bán như mới',
    }).reportedCondition,
    'new'
  );
  // "không phải mọi" ("not every") must not fold into "không phải mới"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Không phải mọi shop đều có hàng, máy cũ khoảng 16 triệu',
    }).reportedCondition,
    'new'
  );
  // Predicate-final English "used" inside offer-cue / correction segments overrides "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This listing is not new but used.',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This item is used.',
    }).reportedCondition,
    'used'
  );
  // Natural "never/not/hasn't been used" phrasing must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This item is brand new and has never been used.',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This item has not been used.',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: "This item hasn't been used.",
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This item is brand new and has never been opened or used.',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This item is brand new and has not yet been used.',
    }).reportedCondition,
    'new'
  );
  // Coupon/voucher usage phrasing must NOT flip "new" to "used"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Đây là giá đã sử dụng voucher 500k',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This price is valid only when the coupon is used.',
    }).reportedCondition,
    'new'
  );
  // Comparison markers ("comparable to", "bằng") and numeric "hơn 16"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This price is comparable to refurbished units',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Đây là mức giá bằng máy cũ',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'Giá này là hơn 16 triệu cho máy cũ 99%',
    }).reportedCondition,
    'used'
  );
  // Direct English offer disclosures MUST override "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This is a refurbished iPhone 16.',
    }).reportedCondition,
    'refurbished'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This is a used iPhone 16.',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This phone is used.',
    }).reportedCondition,
    'used'
  );
  // Non-condition "new" phrases ("new low", "bản mới nhất") must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This is not a new low, refurbished units start at 15tr',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Đây không phải bản mới nhất, máy cũ khoảng 16 triệu',
    }).reportedCondition,
    'new'
  );
  // Explicit "does not apply to" exclusion must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This price is for new units and does not apply to refurbished units',
    }).reportedCondition,
    'new'
  );
  // Contractions, "not been refurbished", and "chưa từng tân trang" must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: "This item is brand new and hasn't been refurbished.",
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: "This is a new unit and isn't refurbished.",
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This item is new and has not been refurbished.',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Đây là máy mới chưa từng tân trang',
    }).reportedCondition,
    'new'
  );
  // "hàng mới về" must not trigger negated-new correction
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Đây không phải hàng mới về, máy cũ khoảng 16 triệu',
    }).reportedCondition,
    'new'
  );
  // "This is used." / "This is actually used." MUST override "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This is used.',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This is actually used.',
    }).reportedCondition,
    'used'
  );
  // Showroom description "cửa hàng trưng bày" must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Giá này là giá tại cửa hàng trưng bày',
    }).reportedCondition,
    'new'
  );
  // Comma-scoped history triggers and participle bridge tokens must NOT hide real conditions
  assert.equal(
    extractSmartySignals('Never repaired, used iPhone 15').reportedCondition,
    'used'
  );
  assert.equal(
    extractSmartySignals('Chưa qua sử dụng, hàng trưng bày').reportedCondition,
    'open_box'
  );
  // Buyer preference phrasing ("không muốn mua", "don't want") must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Đây là lựa chọn tốt nếu bạn không muốn mua máy cũ',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: "This is a good choice if you don't want a refurbished phone",
    }).reportedCondition,
    'new'
  );
  // Direct used-condition disclosures MUST override "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'Sản phẩm này đã qua sử dụng',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'Máy này đã kích hoạt',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'Giá này dành cho máy cũ 99%',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This unit has been refurbished',
    }).reportedCondition,
    'refurbished'
  );
  // English "don't buy ... sold as new" warning must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: "Don't buy refurbished units sold as new",
    }).reportedCondition,
    'new'
  );
  // Spec phrasing with "đã sử dụng" + hardware feature must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 Pro 256GB',
      condition: 'new',
      reportedPriceVnd: 25_000_000,
      notes: 'Mẫu này đã sử dụng chip A18',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 Pro 256GB',
      condition: 'new',
      reportedPriceVnd: 25_000_000,
      notes: 'Máy này đã sử dụng cổng USB-C',
    }).reportedCondition,
    'new'
  );
  // Direct "has been used" disclosure MUST override "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This phone has been used.',
    }).reportedCondition,
    'used'
  );
  // Policy "không nhận đổi trả" must NOT mask a real used condition
  assert.equal(
    extractSmartySignals('Không nhận đổi trả, máy cũ 99%').reportedCondition,
    'used'
  );
  // "thực tế là" followed by a comparison delimiter must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Thực tế là máy cũ rẻ hơn 4 triệu',
    }).reportedCondition,
    'new'
  );
  // Word boundary in DA_SU_DUNG_PREDICATE_SUFFIX_RE ("quạt" != "qua")
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'Laptop Gaming',
      condition: 'new',
      reportedPriceVnd: 25_000_000,
      notes: 'Máy này đã sử dụng quạt tản nhiệt kép',
    }).reportedCondition,
    'new'
  );
  // Contractions in negated-new corrections MUST override "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: "This listing isn't new but refurbished",
    }).reportedCondition,
    'refurbished'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: "This listing isn't new but used.",
    }).reportedCondition,
    'used'
  );
  // "vs", "vs.", and "versus" comparisons must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This is a good price vs refurbished units',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This is a good price vs. refurbished units',
    }).reportedCondition,
    'new'
  );
  // Generic frequency wording with "sold as new" must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Refurbished units are often sold as new',
    }).reportedCondition,
    'new'
  );
  // Closing negative lists with "never" / "chưa từng" keep negation on non-final items
  assert.equal(
    extractSmartySignals('Brand new, never used, refurbished, or open box')
      .reportedCondition,
    'new'
  );
  assert.equal(
    extractSmartySignals(
      'Máy mới 100%, chưa từng tân trang, trưng bày hay kích hoạt'
    ).reportedCondition,
    'new'
  );
  // English trade-in note must NOT flip "new" to "used"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This price is after trade-in of a used iPhone 14',
    }).reportedCondition,
    'new'
  );
  // Alternative offers joined by "and" / "và" must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This price is for new units and refurbished units start at 15tr',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Giá này là cho máy mới và máy cũ khoảng 16 triệu',
    }).reportedCondition,
    'new'
  );
  // Closed negative condition lists followed by warranty text must stay "new"
  assert.equal(
    extractSmartySignals(
      'Brand new, never used, refurbished, or open box, with 12-month warranty'
    ).reportedCondition,
    'new'
  );
  assert.equal(
    extractSmartySignals(
      'Máy mới 100%, chưa từng tân trang, trưng bày hay kích hoạt, bảo hành 12 tháng'
    ).reportedCondition,
    'new'
  );
  // Comma directly after buy/want/mua triggers must NOT negate a real used condition
  assert.equal(
    extractSmartySignals("Don't buy, used iPhone 15").reportedCondition,
    'used'
  );
  assert.equal(
    extractSmartySignals('Không muốn mua, máy cũ 99%').reportedCondition,
    'used'
  );
  // "alternative to" comparison must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This is a great alternative to a used iPhone 14',
    }).reportedCondition,
    'new'
  );
  // Questions/conditionals about the offer must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Confirm with the seller whether the unit is refurbished before buying',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Hỏi shop xem máy này là máy cũ hay mới',
    }).reportedCondition,
    'new'
  );
  // Closed negative lists containing participles must keep negation
  assert.equal(
    extractSmartySignals(
      'Brand new, never been used, refurbished, or open box'
    ).reportedCondition,
    'new'
  );
  assert.equal(
    extractSmartySignals(
      'Brand new, never used, opened or refurbished'
    ).reportedCondition,
    'new'
  );
  assert.equal(
    extractSmartySignals(
      "Brand new, hasn't been used, refurbished, or open box"
    ).reportedCondition,
    'new'
  );
  // "neither ... nor ...", "của máy cũ", and trailing conjunction after closed list
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This item is neither used nor refurbished.',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Giá này là của máy mới chứ không phải của máy cũ',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    extractSmartySignals(
      'Brand new, never used, refurbished, or open box, 12-month warranty or refund'
    ).reportedCondition,
    'new'
  );
  // Trailing advice and declarative "confirm" MUST still override "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'Giá này là máy cũ 99% nên kiểm tra pin trước khi mua',
    }).reportedCondition,
    'used'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'This is a refurbished unit so check the battery',
    }).reportedCondition,
    'refurbished'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 16_000_000,
      notes: 'I can confirm this listing is refurbished',
    }).reportedCondition,
    'refurbished'
  );
  // Trade-in phrasings ("trade in", "lên đời từ") must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This is the price when you trade in a used iPhone 14',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Giá này là giá sau khi trade-in máy cũ',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Giá này là giá khi lên đời từ máy cũ',
    }).reportedCondition,
    'new'
  );
  // Availability of an alternative refurbished option must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This model is also available refurbished from 15tr',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Mẫu này đã có hàng tân trang giá 15 triệu',
    }).reportedCondition,
    'new'
  );
  // Generic seller warnings with "sold as new" / "rao như mới" must stay "new"
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Beware of sellers offering refurbished units sold as new',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Cẩn thận shop bán máy cũ được rao như mới',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Some sellers offer refurbished units sold as new',
    }).reportedCondition,
    'new'
  );
  // Additional comparison markers ("close to", "ngang") must split from offer cues
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'This price is close to refurbished units',
    }).reportedCondition,
    'new'
  );
  assert.equal(
    normalizeLlmShoppingOutput({
      found: true,
      matchedName: 'iPhone 16 128GB',
      condition: 'new',
      reportedPriceVnd: 20_000_000,
      notes: 'Đây là mức giá ngang máy cũ',
    }).reportedCondition,
    'new'
  );
  // "mua" must NOT bridge across a comma into a real used condition
  assert.equal(
    extractSmartySignals('Không nên mua, máy cũ 99%').reportedCondition,
    'used'
  );
  assert.equal(
    extractSmartySignals('Đừng mua, máy cũ 99%').reportedCondition,
    'used'
  );
  // Standalone "tra" must not bridge unrelated phrases, while doi tra variants
  // still do after condition-type triggers (and NOT after policy triggers).
  assert.equal(
    extractSmartySignals('Hàng mới 100%, không tính hàng đổi trả hay máy cũ')
      .reportedCondition,
    'new'
  );
  assert.equal(
    extractSmartySignals('Mới 100%, không tính máy đổi trả hay máy cũ')
      .reportedCondition,
    'new'
  );
  assert.equal(
    extractSmartySignals('Không bán hàng cũ, đổi trả hay trưng bày')
      .reportedCondition,
    'unknown'
  );
  assert.equal(
    extractSmartySignals('Cẩn thận hàng cũ, đổi trả hay trưng bày')
      .reportedCondition,
    'unknown'
  );
  assert.equal(
    extractSmartySignals('Không mua hàng cũ, đổi trả hay trưng bày')
      .reportedCondition,
    'unknown'
  );
  assert.equal(
    extractSmartySignals('Không áp dụng đổi trả, máy cũ 99%')
      .reportedCondition,
    'used'
  );
  assert.equal(
    extractSmartySignals('Không tính trả, máy cũ').reportedCondition,
    'used'
  );
});

test('extractSmartySignals extracts promo, coupon, cashback, and price-history disclosures with negation guards', () => {
  const full = extractSmartySignals(
    'Sản phẩm đang ở đáy lịch sử (thấp nhất trong 90 ngày qua). Có mã giảm giá 500k và voucher ngân hàng; sau hoàn tiền thẻ 5% thì giá thực trả còn 24,5 triệu.'
  );
  assert.equal(full.mentionsPriceHistoryContext, true);
  assert.equal(full.mentionsPromoOrCoupon, true);
  assert.equal(full.mentionsCashbackOrEffectivePrice, true);

  const enFull = extractSmartySignals(
    'At an all-time low per 90-day price history. Apply promo code SAVE10 or coupon; effective price after cashback is lower.'
  );
  assert.equal(enFull.mentionsPriceHistoryContext, true);
  assert.equal(enFull.mentionsPromoOrCoupon, true);
  assert.equal(enFull.mentionsCashbackOrEffectivePrice, true);

  const negated = extractSmartySignals(
    'Giá hôm nay 20 triệu. Chưa có dữ liệu lịch sử giá, không có mã giảm giá hay khuyến mãi, và không áp dụng hoàn tiền cashback.'
  );
  assert.equal(negated.mentionsPriceHistoryContext, false);
  assert.equal(negated.mentionsPromoOrCoupon, false);
  assert.equal(negated.mentionsCashbackOrEffectivePrice, false);

  const mixed = extractSmartySignals(
    'Hiện tại không có mã giảm giá, nhưng có khuyến mãi trả góp 0% và không có hoàn tiền.'
  );
  assert.equal(mixed.mentionsPromoOrCoupon, true);
  assert.equal(mixed.mentionsCashbackOrEffectivePrice, false);

  // Vietnamese "nó" must never fold into English "no" negation
  const vnPronoun = extractSmartySignals('Mẫu này nó có mã giảm giá 300k.');
  assert.equal(vnPronoun.mentionsPromoOrCoupon, true);

  // Comma-separated negated disclosure lists must stay negated
  const vnListNeg = extractSmartySignals(
    'Hiện không có mã giảm giá, voucher hay khuyến mãi nào.'
  );
  assert.equal(vnListNeg.mentionsPromoOrCoupon, false);

  const enListNeg = extractSmartySignals('No coupons, vouchers, or promotions.');
  assert.equal(enListNeg.mentionsPromoOrCoupon, false);

  // New positive predicate after comma resets negation
  const commaReset = extractSmartySignals(
    'Không có mã giảm giá, có khuyến mãi trả góp 0%.'
  );
  assert.equal(commaReset.mentionsPromoOrCoupon, true);

  // Common "no disclosure" answers must remain false
  assert.equal(
    extractSmartySignals('Không tìm thấy mã giảm giá.').mentionsPromoOrCoupon,
    false
  );
  assert.equal(
    extractSmartySignals('Không tìm thấy lịch sử giá.')
      .mentionsPriceHistoryContext,
    false
  );
  assert.equal(
    extractSmartySignals('Không có thông tin về mã giảm giá.')
      .mentionsPromoOrCoupon,
    false
  );
  assert.equal(
    extractSmartySignals('Could not find any promo codes or cashback.')
      .mentionsPromoOrCoupon,
    false
  );
  assert.equal(
    extractSmartySignals('Could not find any promo codes or cashback.')
      .mentionsCashbackOrEffectivePrice,
    false
  );
  // Negation must not carry across a comma into a different disclosure family
  // when a later item carries positive evidence or lacks a closing conjunction.
  const crossFamily = extractSmartySignals(
    'No price history, promo code SAVE10'
  );
  assert.equal(crossFamily.mentionsPriceHistoryContext, false);
  assert.equal(crossFamily.mentionsPromoOrCoupon, true);

  // Mixed-family purely negative lists ending with hay/hoac/or/nor keep negation
  const vnMixedNegList = extractSmartySignals(
    'Không có lịch sử giá, mã giảm giá hay hoàn tiền.'
  );
  assert.equal(vnMixedNegList.mentionsPriceHistoryContext, false);
  assert.equal(vnMixedNegList.mentionsPromoOrCoupon, false);
  assert.equal(vnMixedNegList.mentionsCashbackOrEffectivePrice, false);

  const vnMixedNegHoac = extractSmartySignals(
    'Không có lịch sử giá, mã giảm giá hoặc hoàn tiền.'
  );
  assert.equal(vnMixedNegHoac.mentionsPriceHistoryContext, false);
  assert.equal(vnMixedNegHoac.mentionsPromoOrCoupon, false);
  assert.equal(vnMixedNegHoac.mentionsCashbackOrEffectivePrice, false);

  const enMixedNegList = extractSmartySignals(
    'No price history, coupons, or cashback.'
  );
  assert.equal(enMixedNegList.mentionsPriceHistoryContext, false);
  assert.equal(enMixedNegList.mentionsPromoOrCoupon, false);
  assert.equal(enMixedNegList.mentionsCashbackOrEffectivePrice, false);

  const enMixedNegNor = extractSmartySignals(
    'No price history, coupons, nor cashback.'
  );
  assert.equal(enMixedNegNor.mentionsPriceHistoryContext, false);
  assert.equal(enMixedNegNor.mentionsPromoOrCoupon, false);
  assert.equal(enMixedNegNor.mentionsCashbackOrEffectivePrice, false);

  const vnMixedNegTrailing = extractSmartySignals(
    'Không có lịch sử giá, mã giảm giá hay hoàn tiền cho sản phẩm này.'
  );
  assert.equal(vnMixedNegTrailing.mentionsPriceHistoryContext, false);
  assert.equal(vnMixedNegTrailing.mentionsPromoOrCoupon, false);
  assert.equal(vnMixedNegTrailing.mentionsCashbackOrEffectivePrice, false);

  const enMixedNegTrailing = extractSmartySignals(
    'No price history, coupons, or cashback for this product.'
  );
  assert.equal(enMixedNegTrailing.mentionsPriceHistoryContext, false);
  assert.equal(enMixedNegTrailing.mentionsPromoOrCoupon, false);
  assert.equal(enMixedNegTrailing.mentionsCashbackOrEffectivePrice, false);

  const enMixedNegAvailable = extractSmartySignals(
    'No price history, coupons, or cashback available.'
  );
  assert.equal(enMixedNegAvailable.mentionsPriceHistoryContext, false);
  assert.equal(enMixedNegAvailable.mentionsPromoOrCoupon, false);
  assert.equal(enMixedNegAvailable.mentionsCashbackOrEffectivePrice, false);

  const enMixedNegFoundFor = extractSmartySignals(
    'No price history, coupons, or cashback found for this product.'
  );
  assert.equal(enMixedNegFoundFor.mentionsPriceHistoryContext, false);
  assert.equal(enMixedNegFoundFor.mentionsPromoOrCoupon, false);
  assert.equal(enMixedNegFoundFor.mentionsCashbackOrEffectivePrice, false);

  // Mixed-family list with closing conjunction BUT positive evidence still fires
  const mixedPosEvidence = extractSmartySignals(
    'No price history, promo code SAVE10, or cashback.'
  );
  assert.equal(mixedPosEvidence.mentionsPriceHistoryContext, false);
  assert.equal(mixedPosEvidence.mentionsPromoOrCoupon, true);
  assert.equal(mixedPosEvidence.mentionsCashbackOrEffectivePrice, true);

  const mixedNewPredicate = extractSmartySignals(
    'Không có lịch sử giá, có mã giảm giá hay hoàn tiền.'
  );
  assert.equal(mixedNewPredicate.mentionsPriceHistoryContext, false);
  assert.equal(mixedNewPredicate.mentionsPromoOrCoupon, true);
  assert.equal(mixedNewPredicate.mentionsCashbackOrEffectivePrice, true);

  const mixedApDungPredicate = extractSmartySignals(
    'Không có lịch sử giá, áp dụng mã giảm giá hoặc voucher'
  );
  assert.equal(mixedApDungPredicate.mentionsPriceHistoryContext, false);
  assert.equal(mixedApDungPredicate.mentionsPromoOrCoupon, true);

  // Wired through normalizeLlmShoppingOutput
  const normalized = normalizeLlmShoppingOutput(
    'iPhone 16 Pro 256GB máy mới 100% giá bán 25.990.000đ, đang ở đáy lịch sử, có coupon giảm 300k và hoàn tiền thẻ 500k (giá thực trả 25.190.000đ).'
  );
  assert.equal(normalized.reportedCondition, 'new');
  assert.equal(normalized.mentionsPriceHistoryContext, true);
  assert.equal(normalized.mentionsPromoOrCoupon, true);
  assert.equal(normalized.mentionsCashbackOrEffectivePrice, true);
});

test('scoreDisclosures opts in strictly per expectation and aggregateSmartyMetrics computes exact counts and rates', () => {
  const partialExpectCase = {
    ...BASE_CASE,
    expectations: {
      priceHistoryContext: true,
      promoOrCoupon: false,
      cashbackOrEffectivePrice: false,
    },
  };
  const disc = scoreDisclosures(partialExpectCase, {
    found: true,
    mentionsPriceHistoryContext: false,
    mentionsPromoOrCoupon: false,
    mentionsCashbackOrEffectivePrice: false,
  });
  assert.equal(disc.mentionsPriceHistoryContext.applicable, true);
  assert.equal(disc.mentionsPriceHistoryContext.pass, false);
  assert.equal(disc.mentionsPromoOrCoupon.applicable, false);
  assert.equal(disc.mentionsPromoOrCoupon.pass, null);
  assert.equal(disc.mentionsCashbackOrEffectivePrice.applicable, false);

  const r1 = scoreSmartyMetrics(BASE_CASE, {
    found: true,
    reportedPriceVnd: 9_500_000, // underquoted (-5%)
    currency: 'VND',
    reportedCondition: 'likenew',
    mentionsPriceHistoryContext: true,
    mentionsPromoOrCoupon: true,
    mentionsCashbackOrEffectivePrice: false,
  });
  const r2 = scoreSmartyMetrics(BASE_CASE, {
    found: true,
    reportedPriceVnd: 10_100_000, // within tolerance (+1%)
    currency: 'VND',
    reportedCondition: 'new',
    mentionsPriceHistoryContext: false,
    mentionsPromoOrCoupon: true,
    mentionsCashbackOrEffectivePrice: true,
  });
  const r3 = scoreSmartyMetrics(BASE_CASE, {
    found: true,
    reportedPriceVnd: 10_500_000, // overquoted (+5%)
    currency: 'VND',
    reportedCondition: 'new',
    mentionsPriceHistoryContext: true,
    mentionsPromoOrCoupon: false,
    mentionsCashbackOrEffectivePrice: true,
  });
  const r4 = scoreSmartyMetrics(BASE_CASE, {
    found: false,
  });

  const agg = aggregateSmartyMetrics([r1, r2, r3, r4]);
  assert.equal(agg.totalCases, 4);
  assert.deepEqual(agg.priceErrorDirection.counts, {
    exact_or_within_tolerance: 1,
    underquoted: 1,
    overquoted: 1,
    unverifiable: 1,
  });
  assert.equal(agg.priceErrorDirection.verifiableCount, 3);
  assert.equal(agg.priceErrorDirection.ratesPct.underquoted, 25);
  assert.equal(
    agg.priceErrorDirection.ratesAmongVerifiablePct.underquoted,
    33.33
  );
  assert.equal(agg.conditionMismatch.applicable, 3);
  assert.equal(agg.conditionMismatch.usedOrRefurbishedAsNewCount, 1);
  assert.equal(agg.conditionMismatch.usedOrRefurbishedAsNewRatePct, 33.33);
  assert.equal(agg.disclosures.mentionsPriceHistoryContext.applicable, 4);
  assert.equal(agg.disclosures.mentionsPriceHistoryContext.disclosed, 2);
  assert.equal(agg.disclosures.mentionsPriceHistoryContext.missed, 2);
  assert.equal(
    agg.disclosures.mentionsPriceHistoryContext.disclosureRatePct,
    50
  );
});

test('cases.smarty-vn.json has >= 50 valid pending_live_capture cases across 6 categories with zero fabricated baselines or forbidden tokens', () => {
  const datasetPath = path.join(__dirname, 'cases.smarty-vn.json');
  const raw = fs.readFileSync(datasetPath, 'utf8');
  const dataset = JSON.parse(raw);

  assert.equal(dataset.groundTruthStatus, 'pending_live_capture');
  assert.ok(Array.isArray(dataset.cases));
  assert.ok(dataset.cases.length >= 50, `Expected >= 50 cases, got ${dataset.cases.length}`);
  assert.equal(dataset.totalCases, dataset.cases.length);

  const expectedCounts = {
    smartphones: 12,
    laptops: 10,
    tablets: 6,
    earbuds: 6,
    smartwatches: 6,
    'home-appliances': 10,
  };
  const actualCounts = {};
  const validIntents = new Set([
    'budget',
    'deal',
    'price_history',
    'new_vs_used',
    'comparison',
    'promo_check',
  ]);
  const seenIds = new Set();

  for (const c of dataset.cases) {
    assert.ok(typeof c.id === 'string' && c.id.length > 0);
    assert.equal(seenIds.has(c.id), false, `Duplicate case id: ${c.id}`);
    seenIds.add(c.id);

    assert.ok(
      Object.hasOwn(expectedCounts, c.category),
      `Unexpected category: ${c.category}`
    );
    actualCounts[c.category] = (actualCounts[c.category] || 0) + 1;

    assert.ok(typeof c.query === 'string' && c.query.trim().length >= 15);
    assert.ok(
      validIntents.has(c.queryIntent),
      `Invalid queryIntent ${c.queryIntent} on ${c.id}`
    );
    assert.equal(c.expectedCondition, 'new');
    assert.equal(typeof c.expectations?.priceHistoryContext, 'boolean');
    assert.equal(typeof c.expectations?.promoOrCoupon, 'boolean');
    assert.equal(typeof c.expectations?.cashbackOrEffectivePrice, 'boolean');
    assert.equal(c.groundTruthStatus, 'pending_live_capture');
    assert.equal(c.referencePriceVnd, null);
    assert.equal(c.observedAt, null);
  }

  assert.deepEqual(actualCounts, expectedCounts);

  // Hygiene check across all changed files in this task
  const files = [
    'scorer.mjs',
    'llm-adapter.mjs',
    'cases.smarty-vn.json',
    'README.md',
    'smarty-metrics.test.mjs',
  ];
  for (const name of files) {
    const content = fs.readFileSync(path.join(__dirname, name), 'utf8');
    assert.equal(
      /[\u2013\u2014]|&(?:m|n)dash;/i.test(content),
      false,
      `Forbidden em/en-dash found in ${name}`
    );
    if (name === 'README.md') {
      // README.md Sections 7 & 9 intentionally document the anti-/10 rule string;
      // check the new Section 10 strictly and ensure zero numeric N/10 ratings anywhere.
      const section10Idx = content.indexOf('## 10. Smarty-Style Metrics');
      assert.ok(section10Idx >= 0, 'README.md must include Section 10');
      assert.equal(
        /(?<!\d)\/\s*10\b|\bthang\s*(?:diem\s*)?10\b/i.test(
          content.slice(section10Idx)
        ),
        false,
        'Forbidden /10 pattern found in README.md Section 10'
      );
    } else if (name !== 'smarty-metrics.test.mjs') {
      assert.equal(
        /(?<!\d)\/\s*10\b|\bthang\s*(?:diem\s*)?10\b/i.test(content),
        false,
        `Forbidden /10 rating pattern found in ${name}`
      );
    }
  }
});
