import assert from 'node:assert/strict';
import {
  evaluateMerchantTrustBadge,
  resolveMerchantProfileTrustSummary,
  summarizeMerchantProfileOfferAudit,
  type MerchantTrustBadgeInput,
} from '../merchant-trust-badge';

function main() {
  console.warn('Testing merchant-trust-badge guards (DOS/Rate#2763)');

  // 1. Valid verified_safe cases (official and non-official)
  {
    const officialSafe = evaluateMerchantTrustBadge({
      dosafe_risk_score: 10,
      dosafe_risk_known: true,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 20 },
      is_official: true,
      offerCount: 3,
      activeFakeDiscountCount: 0,
    });
    assert.equal(officialSafe.verifiedSafe, true);
    assert.equal(officialSafe.badgeCode, 'verified_safe');
    assert.deepEqual(officialSafe.failedReasons, []);
    assert.ok(officialSafe.reasons.includes('official_store'));
    assert.ok(officialSafe.reasons.includes('dosafe_low_risk'));
    assert.ok(officialSafe.reasons.includes('review_risk_clean'));
    assert.ok(officialSafe.reasons.includes('active_offers_present'));
    assert.ok(officialSafe.reasons.includes('no_active_fake_discounts'));

    const nonOfficialSafe = evaluateMerchantTrustBadge({
      dosafe_risk_score: 8,
      review_risk_score: 14,
      review_risk_breakdown: { total_reviews: 12 },
      trust_score: 86,
      is_official: false,
      product_count: 4,
      fakeDiscountCount: 0,
    });
    assert.equal(nonOfficialSafe.verifiedSafe, true);
    assert.equal(nonOfficialSafe.badgeCode, 'verified_safe');
    assert.equal(nonOfficialSafe.signals.offerCount, 4);
    assert.equal(nonOfficialSafe.signals.activeFakeDiscountCount, 0);
    assert.equal(nonOfficialSafe.signals.combinedTrustScore, 86);
    assert.ok(nonOfficialSafe.reasons.includes('combined_trust_high'));
    assert.equal(nonOfficialSafe.reasons.includes('official_store'), false);
  }

  // 2. Fallback precedence: offerCount: 0 vs product_count, activeFakeDiscountCount: 0 vs fakeDiscountCount, trust_score vs risk_score
  {
    const zeroOfferOverridesProductCount = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: 5,
      is_official: true,
      offerCount: 0,
      product_count: 10,
      activeFakeDiscountCount: 0,
    });
    assert.equal(zeroOfferOverridesProductCount.verifiedSafe, false);
    assert.equal(zeroOfferOverridesProductCount.signals.offerCount, 0);
    assert.ok(
      zeroOfferOverridesProductCount.failedReasons.includes('no_active_offers')
    );

    const zeroFakeOverridesFallback = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: 5,
      is_official: true,
      offerCount: 2,
      activeFakeDiscountCount: 0,
      fakeDiscountCount: 3,
    });
    assert.equal(zeroFakeOverridesFallback.verifiedSafe, true);
    assert.equal(zeroFakeOverridesFallback.signals.activeFakeDiscountCount, 0);

    const fallbackFakeDetected = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: 5,
      is_official: true,
      offerCount: 2,
      fakeDiscountCount: 2,
    });
    assert.equal(fallbackFakeDetected.verifiedSafe, false);
    assert.equal(fallbackFakeDetected.signals.activeFakeDiscountCount, 2);
    assert.ok(
      fallbackFakeDetected.failedReasons.includes(
        'active_fake_discounts_detected'
      )
    );

    const trustOverridesRisk = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: 5,
      trust_score: 90,
      risk_score: 40,
      is_official: false,
      offerCount: 2,
      activeFakeDiscountCount: 0,
    });
    assert.equal(trustOverridesRisk.verifiedSafe, true);
    assert.equal(trustOverridesRisk.signals.combinedTrustScore, 90);
  }

  // 3. Warning / unmeasured and official-but-unsafe cases
  {
    const unmeasuredReview = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: 35,
      review_risk_breakdown: { total_reviews: 0 },
      is_official: true,
      offerCount: 2,
      activeFakeDiscountCount: 0,
    });
    assert.equal(unmeasuredReview.verifiedSafe, true);
    assert.equal(unmeasuredReview.signals.reviewRiskScore, null);
    assert.ok(unmeasuredReview.reasons.includes('review_risk_unmeasured'));

    const officialHighDosafe = evaluateMerchantTrustBadge({
      dosafe_risk_score: 25,
      review_risk_score: 0,
      is_official: true,
      offerCount: 5,
      activeFakeDiscountCount: 0,
    });
    assert.equal(officialHighDosafe.verifiedSafe, false);
    assert.equal(officialHighDosafe.badgeCode, null);
    assert.deepEqual(officialHighDosafe.failedReasons, [
      'dosafe_risk_too_high',
    ]);

    const officialHighReviewRisk = evaluateMerchantTrustBadge({
      dosafe_risk_score: 0,
      review_risk_score: 30,
      review_risk_breakdown: { total_reviews: 10 },
      is_official: true,
      offerCount: 5,
      activeFakeDiscountCount: 0,
    });
    assert.equal(officialHighReviewRisk.verifiedSafe, false);
    assert.deepEqual(officialHighReviewRisk.failedReasons, [
      'review_risk_too_high',
    ]);

    const officialUnknownDosafe = evaluateMerchantTrustBadge({
      dosafe_risk_score: 0,
      dosafe_risk_known: false,
      review_risk_score: 0,
      is_official: true,
      offerCount: 5,
      activeFakeDiscountCount: 0,
    });
    assert.equal(officialUnknownDosafe.verifiedSafe, false);
    assert.equal(officialUnknownDosafe.signals.dosafeRiskScore, null);
    assert.deepEqual(officialUnknownDosafe.failedReasons, [
      'missing_dosafe_score',
    ]);
  }

  // 4. Non-record and array-shaped rawInput (including expando arrays) fail closed
  {
    const expandoArray = Object.assign([], {
      is_official: true,
      dosafe_risk_score: 0,
      dosafe_risk_known: true,
      review_risk_score: 0,
      review_risk_breakdown: { total_reviews: 50 },
      trust_score: 99,
      offerCount: 10,
      activeFakeDiscountCount: 0,
    });

    for (const badInput of [
      null,
      undefined,
      'shop',
      123,
      true,
      [],
      expandoArray,
    ]) {
      const res = evaluateMerchantTrustBadge(
        badInput as unknown as MerchantTrustBadgeInput
      );
      assert.equal(res.verifiedSafe, false);
      assert.equal(res.badgeCode, null);
      assert.deepEqual(res.signals, {
        dosafeRiskScore: null,
        reviewRiskScore: null,
        combinedTrustScore: null,
        isOfficial: false,
        offerCount: 0,
        activeFakeDiscountCount: null,
      });
      assert.deepEqual(res.failedReasons, [
        'missing_dosafe_score',
        'trust_score_below_threshold',
        'no_active_offers',
        'missing_fake_discount_audit',
      ]);
      assert.deepEqual(res.reasons, res.failedReasons);
    }
  }

  // 5. Array-shaped review_risk_breakdown is rejected/ignored cleanly
  {
    const arrayBreakdownSpoofZero = Object.assign([], { total_reviews: 0 });
    const res = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: 45,
      review_risk_breakdown: arrayBreakdownSpoofZero as unknown as {
        total_reviews?: unknown;
      },
      is_official: true,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    });
    assert.equal(res.verifiedSafe, false);
    assert.equal(res.signals.reviewRiskScore, 45);
    assert.deepEqual(res.failedReasons, ['review_risk_too_high']);
  }

  // 6. Prototype-inherited properties cannot spoof any signal or badge reason
  {
    const protoInput = Object.create({
      is_official: true,
      dosafe_risk_score: 0,
      dosafe_risk_known: true,
      trust_score: 99,
      offerCount: 10,
      activeFakeDiscountCount: 0,
      review_risk_score: 0,
      review_risk_breakdown: { total_reviews: 25 },
    }) as MerchantTrustBadgeInput;

    const res = evaluateMerchantTrustBadge(protoInput);
    assert.equal(res.verifiedSafe, false);
    assert.equal(res.badgeCode, null);
    assert.deepEqual(res.signals, {
      dosafeRiskScore: null,
      reviewRiskScore: null,
      combinedTrustScore: null,
      isOfficial: false,
      offerCount: 0,
      activeFakeDiscountCount: null,
    });
    assert.deepEqual(res.failedReasons, [
      'missing_dosafe_score',
      'trust_score_below_threshold',
      'no_active_offers',
      'missing_fake_discount_audit',
    ]);
    assert.deepEqual(res.reasons, res.failedReasons);

    // Inherited offerCount / activeFakeDiscountCount / trust_score cannot shadow own fields
    const partialProto = Object.create({
      offerCount: 10,
      activeFakeDiscountCount: 0,
      trust_score: 99,
      is_official: true,
    }) as MerchantTrustBadgeInput;
    Object.assign(partialProto, {
      dosafe_risk_score: 5,
      review_risk_score: 5,
      risk_score: 40,
      product_count: 0,
      fakeDiscountCount: 2,
    });
    const partialRes = evaluateMerchantTrustBadge(partialProto);
    assert.equal(partialRes.verifiedSafe, false);
    assert.equal(partialRes.signals.isOfficial, false);
    assert.equal(partialRes.signals.offerCount, 0);
    assert.equal(partialRes.signals.activeFakeDiscountCount, 2);
    assert.equal(partialRes.signals.combinedTrustScore, 60);
    assert.deepEqual(partialRes.failedReasons, [
      'trust_score_below_threshold',
      'no_active_offers',
      'active_fake_discounts_detected',
    ]);

    // Inherited review_risk_breakdown.total_reviews = 0 cannot mask high review_risk_score
    const inheritedBreakdown = Object.create({ total_reviews: 0 }) as {
      total_reviews?: unknown;
    };
    const breakdownRes = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: 55,
      review_risk_breakdown: inheritedBreakdown,
      is_official: true,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    });
    assert.equal(breakdownRes.verifiedSafe, false);
    assert.equal(breakdownRes.signals.reviewRiskScore, 55);
    assert.deepEqual(breakdownRes.failedReasons, ['review_risk_too_high']);

    // Own __proto__ key in breakdown is ignored by sanitizer
    const protoKeyBreakdown = Object.defineProperty({}, '__proto__', {
      value: { total_reviews: 0 },
      enumerable: true,
      configurable: true,
    }) as { total_reviews?: unknown };
    const protoKeyRes = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      review_risk_score: 55,
      review_risk_breakdown: protoKeyBreakdown,
      is_official: true,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    });
    assert.equal(protoKeyRes.verifiedSafe, false);
    assert.equal(protoKeyRes.signals.reviewRiskScore, 55);
  }

  // 7. Object.create(null) inputs and nested Object.create(null) breakdowns evaluate accurately
  {
    const nullProtoBreakdown = Object.assign(Object.create(null), {
      total_reviews: 18,
    }) as { total_reviews?: unknown };
    const nullProtoMerchant = Object.assign(Object.create(null), {
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 10,
      review_risk_breakdown: nullProtoBreakdown,
      trust_score: 92,
      is_official: false,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    }) as MerchantTrustBadgeInput;

    const res = evaluateMerchantTrustBadge(nullProtoMerchant);
    assert.equal(res.verifiedSafe, true);
    assert.equal(res.badgeCode, 'verified_safe');
    assert.deepEqual(res.failedReasons, []);
    assert.deepEqual(res.signals, {
      dosafeRiskScore: 5,
      reviewRiskScore: 10,
      combinedTrustScore: 92,
      isOfficial: false,
      offerCount: 4,
      activeFakeDiscountCount: 0,
    });

    const nullProtoUnmeasured = Object.assign(Object.create(null), {
      dosafe_risk_score: 5,
      review_risk_score: 35,
      review_risk_breakdown: Object.assign(Object.create(null), {
        total_reviews: 0,
      }),
      is_official: true,
      offerCount: 2,
      activeFakeDiscountCount: 0,
    }) as MerchantTrustBadgeInput;

    const unmeasuredRes = evaluateMerchantTrustBadge(nullProtoUnmeasured);
    assert.equal(unmeasuredRes.verifiedSafe, true);
    assert.equal(unmeasuredRes.signals.reviewRiskScore, null);
    assert.ok(unmeasuredRes.reasons.includes('review_risk_unmeasured'));
  }

  // 6. Merchant profile trust summary reserves verified-safe ("trustHigh" / 'g')
  // strictly for merchants passing evaluateMerchantTrustBadge (DOS/Rate#4817, #4818).
  {
    const missingDosafeBadge = evaluateMerchantTrustBadge({
      dosafe_risk_score: null,
      dosafe_risk_known: false,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
      pricing_risk_score: 5,
      trust_score: 95,
      is_official: false,
      offerCount: 10,
      activeFakeDiscountCount: 0,
    });
    assert.equal(missingDosafeBadge.verifiedSafe, false);
    const missingDosafeSummary = resolveMerchantProfileTrustSummary({
      trustScore: 95,
      trustBadge: missingDosafeBadge,
      pricingRiskScore: 5,
    });
    assert.equal(missingDosafeSummary.levelKey, 'trustHighUnverified');
    assert.equal(missingDosafeSummary.badgeVariant, 's');
    assert.equal(missingDosafeSummary.verifiedSafe, false);

    const highPricingBadge = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
      pricing_risk_score: 70,
      trust_score: 95,
      is_official: true,
      offerCount: 10,
      activeFakeDiscountCount: 0,
    });
    assert.equal(highPricingBadge.verifiedSafe, false);
    const highPricingSummary = resolveMerchantProfileTrustSummary({
      trustScore: 95,
      trustBadge: highPricingBadge,
      pricingRiskScore: 70,
    });
    assert.equal(highPricingSummary.levelKey, 'trustHighUnverified');
    assert.equal(highPricingSummary.badgeVariant, 'w');
    assert.equal(highPricingSummary.verifiedSafe, false);

    const cleanVerifiedBadge = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
      pricing_risk_score: 10,
      trust_score: 95,
      is_official: true,
      offerCount: 10,
      activeFakeDiscountCount: 0,
    });
    assert.equal(cleanVerifiedBadge.verifiedSafe, true);
    const cleanVerifiedSummary = resolveMerchantProfileTrustSummary({
      trustScore: 95,
      trustBadge: cleanVerifiedBadge,
      pricingRiskScore: 10,
    });
    assert.equal(cleanVerifiedSummary.levelKey, 'trustHigh');
    assert.equal(cleanVerifiedSummary.badgeVariant, 'g');
    assert.equal(cleanVerifiedSummary.verifiedSafe, true);

    // Official store at trust score 82 passes evaluateMerchantTrustBadge via
    // is_official authority and must receive trustHigh / 'g' (not trustModerate).
    const official82Badge = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 18,
      review_risk_breakdown: { total_reviews: 25 },
      pricing_risk_score: 10,
      trust_score: 82,
      is_official: true,
      offerCount: 5,
      activeFakeDiscountCount: 0,
    });
    assert.equal(official82Badge.verifiedSafe, true);
    const official82Summary = resolveMerchantProfileTrustSummary({
      trustScore: 82,
      trustBadge: official82Badge,
      pricingRiskScore: 10,
    });
    assert.equal(official82Summary.levelKey, 'trustHigh');
    assert.equal(official82Summary.badgeVariant, 'g');
    assert.equal(official82Summary.verifiedSafe, true);

    // Official store with a low combined trustScore (e.g. 20 or 60 from stored
    // combined_risk_score) must NEVER receive trustHigh / 'g' even if the
    // is_official authority check passed.
    const officialLow20Summary = resolveMerchantProfileTrustSummary({
      trustScore: 20,
      trustBadge: official82Badge,
      pricingRiskScore: 10,
    });
    assert.equal(officialLow20Summary.levelKey, 'trustRisk');
    assert.equal(officialLow20Summary.badgeVariant, 'd');
    assert.equal(officialLow20Summary.verifiedSafe, false);

    const officialMid60Summary = resolveMerchantProfileTrustSummary({
      trustScore: 60,
      trustBadge: official82Badge,
      pricingRiskScore: 10,
    });
    assert.equal(officialMid60Summary.levelKey, 'trustModerate');
    assert.equal(officialMid60Summary.badgeVariant, 'w');
    assert.equal(officialMid60Summary.verifiedSafe, false);

    // Fake discount on a current listing missing from Deal Radar's top 50 must
    // block verifiedSafe; unaudited strikethrough discounts fail closed to null;
    // sold-out-only stores report activeOfferCount = 0.
    const fakeListingAudit = summarizeMerchantProfileOfferAudit({
      listings: [
        {
          availability: 'in_stock',
          price_current: 23_990_000,
          price_original: 29_990_000,
          discount_analysis: { verdict: 'fake_discount' },
        },
      ],
      isCurrentOffer: (l) => l.availability === 'in_stock',
      radarFakeTrapCount: 0,
    });
    assert.equal(fakeListingAudit.activeOfferCount, 1);
    assert.equal(fakeListingAudit.activeFakeDiscountCount, 1);
    const fakeListingBadge = evaluateMerchantTrustBadge({
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 20 },
      pricing_risk_score: 5,
      trust_score: 95,
      is_official: true,
      offerCount: fakeListingAudit.activeOfferCount,
      activeFakeDiscountCount: fakeListingAudit.activeFakeDiscountCount,
    });
    assert.equal(fakeListingBadge.verifiedSafe, false);
    const fakeListingSummary = resolveMerchantProfileTrustSummary({
      trustScore: 95,
      trustBadge: fakeListingBadge,
      pricingRiskScore: 5,
    });
    assert.equal(fakeListingSummary.levelKey, 'trustHighUnverified');
    assert.equal(fakeListingSummary.badgeVariant, 'w');

    const unauditedAudit = summarizeMerchantProfileOfferAudit({
      listings: [
        {
          availability: 'in_stock',
          price_current: 23_990_000,
          price_original: 26_990_000,
          discount_analysis: null,
        },
      ],
      isCurrentOffer: (l) => l.availability === 'in_stock',
      radarFakeTrapCount: 0,
    });
    assert.equal(unauditedAudit.activeOfferCount, 1);
    assert.equal(unauditedAudit.activeFakeDiscountCount, null);

    const soldOutAudit = summarizeMerchantProfileOfferAudit({
      listings: [
        {
          availability: 'out_of_stock',
          price_current: 23_990_000,
          price_original: null,
          discount_analysis: null,
        },
      ],
      isCurrentOffer: (l) => l.availability === 'in_stock',
      radarFakeTrapCount: 0,
    });
    assert.equal(soldOutAudit.activeOfferCount, 0);
    assert.equal(soldOutAudit.activeFakeDiscountCount, 0);
  }

  console.warn('All merchant-trust-badge guard tests passed');
}

main();
