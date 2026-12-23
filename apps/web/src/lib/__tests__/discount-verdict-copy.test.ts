import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  discountVerdictCopy,
  resolveInspectDiscountBadgeTone,
  type VerdictTranslator,
} from '../discount-verdict-copy';
import {
  evaluateOmnibusPriceAudit,
  formatOmnibusAuditCopy,
  type OmnibusVerdictTranslator,
} from '../omnibus-price-audit';
import type { OfferDiscountAnalysis } from '../rate-api';

const LOCALES = ['vi', 'en'] as const;

function load(locale: string): Record<string, string> {
  const file = join(__dirname, '..', '..', '..', 'locales', `${locale}.json`);
  return JSON.parse(readFileSync(file, 'utf8')).priceVerdict;
}

// Minimal ICU stand-in: the priceVerdict messages only use simple {name} slots.
function translator(messages: Record<string, string>): VerdictTranslator {
  return (key, values = {}) => {
    const message = messages[key];
    assert.ok(message, `missing priceVerdict.${key}`);
    return message.replace(/\{(\w+)\}/g, (_, name: string) => {
      assert.ok(name in values, `${key} has no value for {${name}}`);
      return String(values[name]);
    });
  };
}

const base: OfferDiscountAnalysis = {
  product_id: 'p1',
  merchant_name: 'Shop',
  platform: 'shopee',
  price_current: 9_000_000,
  price_original: null,
  claimed_discount_pct: 0,
  real_discount_vs_median_pct: 0,
  historical_min_price: 8_500_000,
  historical_max_price: 10_000_000,
  historical_median_price: 9_000_000,
  observation_count: 4,
  verdict: 'normal_price',
  badge_label: 'Giá ổn định',
  explanation: '',
};

const cases: Array<[string, OfferDiscountAnalysis]> = [
  [
    'Cảnh báo giảm giá ảo',
    {
      ...base,
      verdict: 'fake_discount',
      price_original: 15_000_000,
      claimed_discount_pct: 40,
    },
  ],
  [
    'Nghi nâng giá gốc',
    {
      ...base,
      verdict: 'suspicious_discount',
      price_original: 11_000_000,
      claimed_discount_pct: 18.2,
      real_discount_vs_median_pct: -1.5,
    },
  ],
  [
    'Giảm giá thật',
    {
      ...base,
      verdict: 'genuine_deal',
      price_current: 8_000_000,
      price_original: 9_500_000,
      claimed_discount_pct: 15.8,
      real_discount_vs_median_pct: 11.1,
    },
  ],
  [
    'Đáy giá lịch sử',
    {
      ...base,
      verdict: 'genuine_deal',
      price_current: 8_500_000,
      real_discount_vs_median_pct: 5.6,
    },
  ],
  ['Giá ổn định', base],
];

function main() {
  console.warn('🧪 Discount verdict copy suite (#559)');

  const messages = {
    vi: load('vi'),
    en: load('en'),
  } satisfies Record<(typeof LOCALES)[number], Record<string, string>>;
  const slots = (m: string | undefined) =>
    [...(m ?? '').matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort();

  // Same keys and placeholders in every locale.
  for (const locale of LOCALES) {
    assert.deepEqual(
      Object.keys(messages[locale]).sort(),
      Object.keys(messages.vi).sort(),
      `${locale} keys`
    );
    for (const key of Object.keys(messages.vi)) {
      assert.deepEqual(
        slots(messages[locale][key]),
        slots(messages.vi[key]),
        `${locale}.${key} placeholders`
      );
    }
  }

  const vi = translator(messages.vi);
  const en = translator(messages.en);
  for (const [viLabel, analysis] of cases) {
    // Vietnamese keeps the label rate-api used for this branch.
    const copy = discountVerdictCopy(vi, analysis);
    assert.equal(copy.label, viLabel);
    assert.ok(copy.explanation.includes('₫'), 'explanation shows prices');
    // English carries no Vietnamese text.
    const enCopy = discountVerdictCopy(en, analysis);
    for (const text of [enCopy.label, enCopy.explanation]) {
      assert.ok(
        !/[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i.test(text),
        text
      );
    }
  }

  // A suspicious verdict never shows a negative "real discount".
  const suspicious = discountVerdictCopy(en, cases[1]![1]);
  assert.ok(suspicious.explanation.includes('(-0%)'), suspicious.explanation);

  // Nullish analysis input falls back safely to normal_price (#854)
  const fallbackNull = discountVerdictCopy(
    en,
    null as unknown as OfferDiscountAnalysis
  );
  assert.equal(fallbackNull.label, messages.en.labelNormal);

  // Array-shaped analysis inputs (including expando arrays) fall back safely (#2757)
  const expectedZeroNormal = discountVerdictCopy(
    en,
    {
      ...base,
      price_current: 0,
      historical_median_price: 0,
      verdict: 'normal_price',
    },
    'en'
  );
  for (const arrayInput of [
    [],
    Object.assign([], {
      verdict: 'fake_discount',
      currency: 'PCT',
      price_original: 15_000_000,
      price_current: 9_000_000,
      historical_median_price: 9_000_000,
      historical_max_price: 10_000_000,
      claimed_discount_pct: 40,
      real_discount_vs_median_pct: 10,
    }),
  ]) {
    const arrayCopy = discountVerdictCopy(
      en,
      arrayInput as unknown as OfferDiscountAnalysis,
      'en'
    );
    assert.deepEqual(arrayCopy, expectedZeroNormal);
  }

  // Prototype-inherited fields are ignored cleanly (#2757)
  const inheritedAll = Object.create({
    verdict: 'fake_discount',
    currency: 'PCT',
    price_original: 500_000,
    claimed_discount_pct: 50,
    real_discount_vs_median_pct: 25,
    historical_median_price: 400_000,
    historical_max_price: 600_000,
    price_current: 250_000,
  }) as OfferDiscountAnalysis;
  assert.deepEqual(
    discountVerdictCopy(en, inheritedAll, 'en'),
    expectedZeroNormal
  );

  const inheritedFakeFields = Object.assign(
    Object.create({
      currency: 'PCT',
      price_original: 500_000,
      claimed_discount_pct: 50,
      historical_max_price: 600_000,
      historical_median_price: 400_000,
    }),
    { verdict: 'fake_discount' }
  ) as OfferDiscountAnalysis;
  const fakeInheritedCopy = discountVerdictCopy(en, inheritedFakeFields, 'en');
  assert.equal(fakeInheritedCopy.label, messages.en.labelFake);
  assert.equal(
    fakeInheritedCopy.explanation,
    en('explainFake', {
      original: '0 ₫',
      claimed: '0',
      max: '0 ₫',
      median: '0 ₫',
    })
  );

  const inheritedSuspiciousFields = Object.assign(
    Object.create({
      claimed_discount_pct: 30,
      real_discount_vs_median_pct: 5,
      historical_median_price: 400_000,
    }),
    { verdict: 'suspicious_discount' }
  ) as OfferDiscountAnalysis;
  const suspiciousInheritedCopy = discountVerdictCopy(
    en,
    inheritedSuspiciousFields,
    'en'
  );
  assert.equal(suspiciousInheritedCopy.label, messages.en.labelSuspicious);
  assert.equal(
    suspiciousInheritedCopy.explanation,
    en('explainSuspicious', {
      claimed: '0',
      real: '0',
      median: '0 ₫',
    })
  );

  const inheritedGenuineFields = Object.assign(
    Object.create({
      price_original: 500_000,
      price_current: 350_000,
      historical_max_price: 600_000,
      historical_median_price: 450_000,
    }),
    { verdict: 'genuine_deal', claimed_discount_pct: 30 }
  ) as OfferDiscountAnalysis;
  const genuineInheritedCopy = discountVerdictCopy(
    en,
    inheritedGenuineFields,
    'en'
  );
  assert.equal(genuineInheritedCopy.label, messages.en.labelHistoricLow);
  assert.equal(
    genuineInheritedCopy.explanation,
    en('explainHistoricLow', {
      current: '0 ₫',
      max: '0 ₫',
    })
  );

  const inheritedCurrency = Object.assign(Object.create({ currency: 'PCT' }), {
    verdict: 'normal_price',
    price_current: 9_000_000,
    historical_median_price: 9_000_000,
  }) as OfferDiscountAnalysis;
  const inheritedCurrencyCopy = discountVerdictCopy(
    en,
    inheritedCurrency,
    'en'
  );
  assert.equal(inheritedCurrencyCopy.label, messages.en.labelNormal);
  assert.ok(inheritedCurrencyCopy.explanation.includes('9,000,000 ₫'));

  // Null-prototype records continue to format accurately across verdicts (#2757)
  for (const [, analysis] of cases) {
    const nullProto = Object.assign(
      Object.create(null) as Record<string, unknown>,
      analysis
    ) as OfferDiscountAnalysis;
    assert.deepEqual(
      discountVerdictCopy(en, nullProto, 'en'),
      discountVerdictCopy(en, analysis, 'en')
    );
    assert.deepEqual(
      discountVerdictCopy(vi, nullProto, 'vi'),
      discountVerdictCopy(vi, analysis, 'vi')
    );
  }

  // =========================================================================
  // EU Omnibus 30-Day Price-Floor Audit & Locale Parity (#1863)
  // =========================================================================
  const DAY_MS = 86_400_000;
  const ANCHOR_MS = Date.UTC(2026, 10, 22, 12, 0, 0);
  const isoDaysAgo = (days: number) =>
    new Date(ANCHOR_MS - days * DAY_MS).toISOString();

  const omnibusTranslator = (
    dict: Record<string, string>
  ): OmnibusVerdictTranslator => {
    return (key, values = {}) => {
      const msg = dict[key];
      assert.ok(msg, `missing priceVerdict.${key}`);
      return msg.replace(/\{(\w+)\}/g, (_, name: string) => {
        assert.ok(name in values, `${key} missing {${name}}`);
        return String(values[name]);
      });
    };
  };

  // 1. Key parity & zero em/en-dash check across deals, inspect, priceVerdict
  const fullCatalogs = Object.fromEntries(
    LOCALES.map((loc) => [
      loc,
      JSON.parse(
        readFileSync(
          join(__dirname, '..', '..', '..', 'locales', `${loc}.json`),
          'utf8'
        )
      ) as Record<string, Record<string, string>>,
    ])
  ) as Record<(typeof LOCALES)[number], Record<string, Record<string, string>>>;

  for (const ns of ['deals', 'inspect', 'priceVerdict'] as const) {
    const viKeys = Object.keys(fullCatalogs.vi[ns]!).sort();
    for (const loc of LOCALES) {
      assert.deepEqual(
        Object.keys(fullCatalogs[loc][ns]!).sort(),
        viKeys,
        `${loc}.${ns} key parity`
      );
      for (const [k, v] of Object.entries(fullCatalogs[loc][ns]!)) {
        assert.ok(
          !/[\u2013\u2014]/.test(String(v)),
          `${loc}.${ns}.${k} must not contain en-dash or em-dash`
        );
      }
    }
  }

  // 2. Proposal real flash-sale scenario: 27.49M prior 30d floor -> 27.19M today
  // while seller claims -22.3% from 34.99M.
  const flashSaleAudit = evaluateOmnibusPriceAudit({
    points: [
      { product_id: 'o1', price: 27_490_000, recorded_at: isoDaysAgo(35) },
      { product_id: 'o1', price: 27_990_000, recorded_at: isoDaysAgo(24) },
      { product_id: 'o1', price: 27_490_000, recorded_at: isoDaysAgo(14) },
      { product_id: 'o1', price: 27_690_000, recorded_at: isoDaysAgo(6) },
      { product_id: 'o1', price: 27_190_000, recorded_at: isoDaysAgo(1) },
      { product_id: 'o1', price: 27_190_000, recorded_at: isoDaysAgo(0) },
    ],
    currentPriceVnd: 27_190_000,
    claimedOriginalPriceVnd: 34_990_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(flashSaleAudit.isOmnibusCertified, true);
  assert.equal(flashSaleAudit.windowStatus, 'omnibus_30d_certified');
  assert.equal(flashSaleAudit.priorFloorPriceVnd, 27_490_000);
  assert.equal(flashSaleAudit.deltaVsPriorFloorVnd, -300_000);
  assert.equal(flashSaleAudit.deltaVsPriorFloorPct, -1.1);
  assert.equal(flashSaleAudit.verdict, 'exaggerated_strikethrough');

  for (const loc of LOCALES) {
    const copy = formatOmnibusAuditCopy(
      flashSaleAudit,
      omnibusTranslator(messages[loc]),
      loc
    );
    assert.equal(copy.statusBadgeTone, 'good');
    assert.equal(copy.floorDeltaTone, 'good');
    assert.ok(copy.floorDeltaText.includes(loc === 'vi' ? '-1,1%' : '-1.1%'));
    assert.ok(
      copy.floorDeltaText.includes(loc === 'vi' ? '300.000 ₫' : '300,000 ₫')
    );
  }

  // 3. Hlidac shopu pre-sale bump / fake strikethrough trap:
  // Sold at 24.99M 25 days ago, bumped to 34.99M 10 days ago, now 25.19M.
  const preSaleBumpAudit = evaluateOmnibusPriceAudit({
    points: [
      { product_id: 'o1', price: 24_990_000, recorded_at: isoDaysAgo(32) },
      { product_id: 'o1', price: 24_990_000, recorded_at: isoDaysAgo(22) },
      { product_id: 'o1', price: 34_990_000, recorded_at: isoDaysAgo(10) },
      { product_id: 'o1', price: 25_190_000, recorded_at: isoDaysAgo(0) },
    ],
    currentPriceVnd: 25_190_000,
    claimedOriginalPriceVnd: 34_990_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(preSaleBumpAudit.isOmnibusCertified, true);
  assert.equal(preSaleBumpAudit.priorFloorPriceVnd, 24_990_000);
  assert.equal(preSaleBumpAudit.deltaVsPriorFloorVnd, 200_000);
  assert.equal(preSaleBumpAudit.deltaVsPriorFloorPct, 0.8);
  assert.equal(preSaleBumpAudit.verdict, 'fake_strikethrough_above_floor');
  const bumpEnCopy = formatOmnibusAuditCopy(
    preSaleBumpAudit,
    omnibusTranslator(messages.en),
    'en'
  );
  assert.equal(bumpEnCopy.statusBadgeTone, 'bad');
  assert.equal(bumpEnCopy.floorDeltaTone, 'bad');
  assert.ok(bumpEnCopy.floorDeltaText.includes('+200,000 ₫'));
  assert.ok(bumpEnCopy.floorDeltaText.includes('+0.8%'));

  // 3b. Inflated strikethrough while current price matches the 30d floor (dVnd === 0):
  // Column 1 still flags the inflated strikethrough, while column 2 stays neutral oFlat
  // instead of showing a misleading red "+0 ₫ (+0%)".
  const fakeZeroDeltaAudit = evaluateOmnibusPriceAudit({
    points: [
      { product_id: 'o1', price: 24_990_000, recorded_at: isoDaysAgo(32) },
      { product_id: 'o1', price: 24_990_000, recorded_at: isoDaysAgo(22) },
      { product_id: 'o1', price: 34_990_000, recorded_at: isoDaysAgo(10) },
      { product_id: 'o1', price: 24_990_000, recorded_at: isoDaysAgo(0) },
    ],
    currentPriceVnd: 24_990_000,
    claimedOriginalPriceVnd: 34_990_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(fakeZeroDeltaAudit.isOmnibusCertified, true);
  assert.equal(fakeZeroDeltaAudit.priorFloorPriceVnd, 24_990_000);
  assert.equal(fakeZeroDeltaAudit.deltaVsPriorFloorVnd, 0);
  assert.equal(fakeZeroDeltaAudit.deltaVsPriorFloorPct, 0);
  assert.equal(fakeZeroDeltaAudit.verdict, 'fake_strikethrough_above_floor');
  for (const loc of LOCALES) {
    const zeroDeltaCopy = formatOmnibusAuditCopy(
      fakeZeroDeltaAudit,
      omnibusTranslator(messages[loc]),
      loc
    );
    assert.equal(zeroDeltaCopy.statusBadgeTone, 'bad');
    assert.equal(zeroDeltaCopy.floorDeltaTone, 'neutral');
    assert.equal(zeroDeltaCopy.floorDeltaText, messages[loc].oFlat);
    assert.ok(!zeroDeltaCopy.floorDeltaText.includes('+0'));
  }

  // 4. Strict < 30d window honesty: 18 days of history never claims 30d Omnibus
  const shortWindowAudit = evaluateOmnibusPriceAudit({
    points: [
      { product_id: 'o1', price: 24_990_000, recorded_at: isoDaysAgo(18) },
      { product_id: 'o1', price: 26_990_000, recorded_at: isoDaysAgo(10) },
      { product_id: 'o1', price: 25_490_000, recorded_at: isoDaysAgo(4) },
      { product_id: 'o1', price: 25_490_000, recorded_at: isoDaysAgo(0) },
    ],
    currentPriceVnd: 25_490_000,
    claimedOriginalPriceVnd: 32_990_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(shortWindowAudit.isOmnibusCertified, false);
  assert.equal(shortWindowAudit.windowStatus, 'partial_window');
  assert.equal(shortWindowAudit.windowDaysUsed, 18);
  assert.equal(shortWindowAudit.verdict, 'unverified_window');
  for (const loc of LOCALES) {
    const shortCopy = formatOmnibusAuditCopy(
      shortWindowAudit,
      omnibusTranslator(messages[loc]),
      loc
    );
    assert.ok(shortCopy.statusBadgeText.includes('18'));
    assert.ok(shortCopy.floorDisclaimerText?.includes('18/30'));
    assert.equal(shortCopy.statusBadgeTone, 'warn');
  }

  // 5. Blackout gap (> 18d inside 30d window) withholds 30d Omnibus certification
  const gappedAudit = evaluateOmnibusPriceAudit({
    points: [
      { product_id: 'o1', price: 24_990_000, recorded_at: isoDaysAgo(35) },
      { product_id: 'o1', price: 26_990_000, recorded_at: isoDaysAgo(2) },
      { product_id: 'o1', price: 25_990_000, recorded_at: isoDaysAgo(0) },
    ],
    currentPriceVnd: 25_990_000,
    claimedOriginalPriceVnd: 29_990_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(gappedAudit.hasBlackoutGap, true);
  assert.equal(gappedAudit.isOmnibusCertified, false);
  assert.equal(gappedAudit.windowStatus, 'blackout_gap');
  assert.equal(gappedAudit.verdict, 'unverified_window');

  // 6. Step-function boundary: an expired 40-day-old flash low superseded at d=31
  // does not leak into the 30-day window.
  const supersededAudit = evaluateOmnibusPriceAudit({
    points: [
      { product_id: 'o1', price: 19_990_000, recorded_at: isoDaysAgo(40) },
      { product_id: 'o1', price: 27_990_000, recorded_at: isoDaysAgo(31) },
      { product_id: 'o1', price: 27_990_000, recorded_at: isoDaysAgo(20) },
      { product_id: 'o1', price: 27_990_000, recorded_at: isoDaysAgo(10) },
      { product_id: 'o1', price: 26_990_000, recorded_at: isoDaysAgo(0) },
    ],
    currentPriceVnd: 26_990_000,
    claimedOriginalPriceVnd: 27_990_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(supersededAudit.isOmnibusCertified, true);
  assert.equal(supersededAudit.priorFloorPriceVnd, 27_990_000);
  assert.equal(supersededAudit.verdict, 'verified_omnibus_reduction');

  // 7. Insufficient (< 1d) history with claimed strikethrough never claims alignment
  const brandNewListingAudit = evaluateOmnibusPriceAudit({
    points: [
      { product_id: 'o1', price: 25_990_000, recorded_at: isoDaysAgo(0) },
    ],
    currentPriceVnd: 25_990_000,
    claimedOriginalPriceVnd: 31_990_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(brandNewListingAudit.windowStatus, 'insufficient_history');
  const brandNewCopy = formatOmnibusAuditCopy(
    brandNewListingAudit,
    omnibusTranslator(messages.en),
    'en'
  );
  assert.equal(brandNewCopy.currentSubTone, 'neutral');
  assert.equal(brandNewCopy.currentSubText, messages.en.oNeed);

  // 8. Round-1 regressions: trailing unobserved silence (`seriesSpanMs < 30d`),
  // blackout_gap windowDaysUsed = 0, and sub-0.05% precision without -0%/+0%.
  const trailingSilenceAudit = evaluateOmnibusPriceAudit({
    points: [
      { product_id: 'o1', price: 24_990_000, recorded_at: isoDaysAgo(32) },
      { product_id: 'o1', price: 25_490_000, recorded_at: isoDaysAgo(22) },
      { product_id: 'o1', price: 25_490_000, recorded_at: isoDaysAgo(12) },
      { product_id: 'o1', price: 25_490_000, recorded_at: isoDaysAgo(8) },
    ],
    currentPriceVnd: 25_490_000,
    claimedOriginalPriceVnd: 29_990_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(trailingSilenceAudit.observedSpanDays, 24);
  assert.equal(trailingSilenceAudit.isOmnibusCertified, false);
  assert.equal(trailingSilenceAudit.windowStatus, 'partial_window');
  assert.equal(trailingSilenceAudit.windowDaysUsed, 24);

  assert.equal(gappedAudit.windowDaysUsed, 0);

  const microStepAudit = evaluateOmnibusPriceAudit({
    points: [
      { product_id: 'o1', price: 25_000_000, recorded_at: isoDaysAgo(32) },
      { product_id: 'o1', price: 25_000_000, recorded_at: isoDaysAgo(20) },
      { product_id: 'o1', price: 25_000_000, recorded_at: isoDaysAgo(10) },
      { product_id: 'o1', price: 24_990_000, recorded_at: isoDaysAgo(0) },
    ],
    currentPriceVnd: 24_990_000,
    claimedOriginalPriceVnd: 25_000_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(microStepAudit.deltaVsPriorFloorPct, -0.04);
  assert.equal(microStepAudit.claimedDiscountPct, 0.04);
  assert.equal(microStepAudit.verdict, 'verified_omnibus_reduction');
  const microStepCopy = formatOmnibusAuditCopy(
    microStepAudit,
    omnibusTranslator(messages.en),
    'en'
  );
  assert.ok(!microStepCopy.floorDeltaText.includes('-0%'));
  assert.ok(microStepCopy.floorDeltaText.includes('-0.04%'));
  assert.equal(microStepCopy.currentSubTone, 'good');

  // resolveInspectDiscountBadgeTone (#4683): green `success` badge ONLY on
  // genuine_deal with observation_count >= 2; neutral `secondary` on normal_price
  // or single-observation histories.
  assert.equal(resolveInspectDiscountBadgeTone(null), null);
  assert.equal(resolveInspectDiscountBadgeTone(undefined), null);
  assert.equal(
    resolveInspectDiscountBadgeTone({
      verdict: 'fake_discount',
      observation_count: 1,
    }),
    'danger'
  );
  assert.equal(
    resolveInspectDiscountBadgeTone({
      verdict: 'suspicious_discount',
      observation_count: 1,
    }),
    'warning'
  );
  assert.equal(
    resolveInspectDiscountBadgeTone({
      verdict: 'genuine_deal',
      observation_count: 2,
    }),
    'success'
  );
  assert.equal(
    resolveInspectDiscountBadgeTone({
      verdict: 'genuine_deal',
      observation_count: 1,
    }),
    'secondary'
  );
  assert.equal(
    resolveInspectDiscountBadgeTone({
      verdict: 'genuine_deal',
      observation_count: 0,
    }),
    'secondary'
  );
  assert.equal(
    resolveInspectDiscountBadgeTone({
      verdict: 'genuine_deal',
      observation_count: Number.NaN,
    }),
    'secondary'
  );
  assert.equal(
    resolveInspectDiscountBadgeTone({
      verdict: 'normal_price',
      observation_count: 12,
    }),
    'secondary'
  );
  assert.equal(
    resolveInspectDiscountBadgeTone({
      verdict: 'normal_price',
      observation_count: 1,
    }),
    'secondary'
  );
  // Prototype-inherited observation_count / verdict must not bypass own-property checks
  const inheritedObs = Object.assign(Object.create({ observation_count: 10 }), {
    verdict: 'genuine_deal',
  }) as Pick<OfferDiscountAnalysis, 'verdict' | 'observation_count'>;
  assert.equal(resolveInspectDiscountBadgeTone(inheritedObs), 'secondary');

  // Above-median normal_price (#4690): must use accurate neutral comparison copy
  // instead of claiming the current price matches the historical median.
  const aboveMedianNormal: OfferDiscountAnalysis = {
    ...base,
    verdict: 'normal_price',
    price_current: 10_500_000,
    historical_median_price: 9_000_000,
    observation_count: 8,
  };
  const aboveMedianVi = discountVerdictCopy(vi, aboveMedianNormal, 'vi');
  assert.equal(aboveMedianVi.label, messages.vi.labelNormal);
  assert.equal(
    aboveMedianVi.explanation,
    'Giá hiện tại 10.500.000 ₫; trung vị lịch sử 9.000.000 ₫.'
  );
  const aboveMedianEn = discountVerdictCopy(en, aboveMedianNormal, 'en');
  assert.equal(aboveMedianEn.label, messages.en.labelNormal);
  assert.equal(
    aboveMedianEn.explanation,
    'Current price 10,500,000 ₫; historical median 9,000,000 ₫.'
  );

  // Equal or below-median normal_price keeps explainNormal
  const equalMedianEn = discountVerdictCopy(en, base, 'en');
  assert.equal(
    equalMedianEn.explanation,
    en('explainNormal', { current: '9,000,000 ₫', median: '9,000,000 ₫' })
  );
  const belowMedianEn = discountVerdictCopy(
    en,
    {
      ...base,
      verdict: 'normal_price',
      price_current: 8_900_000,
      historical_median_price: 9_000_000,
    },
    'en'
  );
  assert.equal(
    belowMedianEn.explanation,
    en('explainNormal', { current: '8,900,000 ₫', median: '9,000,000 ₫' })
  );
  // Missing / zero median does not trigger above-median copy
  const zeroMedianEn = discountVerdictCopy(
    en,
    {
      ...base,
      verdict: 'normal_price',
      price_current: 9_000_000,
      historical_median_price: 0,
    },
    'en'
  );
  assert.equal(
    zeroMedianEn.explanation,
    en('explainNormal', { current: '9,000,000 ₫', median: '0 ₫' })
  );

  console.warn('✅ Discount verdict copy suite passed');
}

main();
