import assert from 'node:assert/strict';
import { createHoleWatch } from './sparse-guard';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  countSeasonalSaleCampaignDeals,
  evaluateOmnibusPriceAudit,
  formatOmnibusAuditCopy,
  matchesSeasonalSaleFilter,
  resolveOmnibusReferenceAnchorMs,
  sanitizeOmnibusPriceVnd,
  type EvaluateOmnibusPriceAuditParams,
  type OmnibusAuditPointInput,
  type OmnibusPriceAuditResult,
  type OmnibusReferenceOfferInput,
  type OmnibusVerdictTranslator,
} from '../omnibus-price-audit';
import type { RadarSignal } from '../deal-radar';

const DAY_MS = 86_400_000;
const ANCHOR_MS = Date.UTC(2026, 11, 1, 12, 0, 0);

const echoTranslator: OmnibusVerdictTranslator = (key, values) => {
  if (!values) return key;
  const parts = Object.entries(values)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${String(v)}`);
  return `${key}(${parts.join(',')})`;
};

function makeCertifiedPoints(
  basePrice = 10_000_000,
  offerId = 'offer-1'
): OmnibusAuditPointInput[] {
  return [
    {
      product_id: offerId,
      price: basePrice,
      recorded_at: ANCHOR_MS - 35 * DAY_MS,
    },
    {
      product_id: offerId,
      price: basePrice,
      recorded_at: ANCHOR_MS - 25 * DAY_MS,
    },
    {
      product_id: offerId,
      price: basePrice,
      recorded_at: ANCHOR_MS - 15 * DAY_MS,
    },
    {
      product_id: offerId,
      price: basePrice,
      recorded_at: ANCHOR_MS - 5 * DAY_MS,
    },
    { product_id: offerId, price: basePrice, recorded_at: ANCHOR_MS },
  ];
}

function withPatchedProto<T>(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor,
  fn: () => T
): T {
  const hadOwn = Object.hasOwn(target, key);
  const previous = hadOwn
    ? Object.getOwnPropertyDescriptor(target, key)
    : undefined;
  const safeDesc = Object.create(null) as PropertyDescriptor;
  if (Object.hasOwn(descriptor, 'configurable')) {
    safeDesc.configurable = descriptor.configurable;
  }
  if (Object.hasOwn(descriptor, 'enumerable')) {
    safeDesc.enumerable = descriptor.enumerable;
  }
  if (Object.hasOwn(descriptor, 'value')) safeDesc.value = descriptor.value;
  if (Object.hasOwn(descriptor, 'writable')) {
    safeDesc.writable = descriptor.writable;
  }
  if (Object.hasOwn(descriptor, 'get')) safeDesc.get = descriptor.get;
  if (Object.hasOwn(descriptor, 'set')) safeDesc.set = descriptor.set;
  Object.defineProperty(target, key, safeDesc);
  try {
    return fn();
  } finally {
    if (hadOwn && previous) {
      const restoreDesc = Object.create(null) as PropertyDescriptor;
      if (Object.hasOwn(previous, 'configurable')) {
        restoreDesc.configurable = previous.configurable;
      }
      if (Object.hasOwn(previous, 'enumerable')) {
        restoreDesc.enumerable = previous.enumerable;
      }
      if (Object.hasOwn(previous, 'value')) restoreDesc.value = previous.value;
      if (Object.hasOwn(previous, 'writable')) {
        restoreDesc.writable = previous.writable;
      }
      if (Object.hasOwn(previous, 'get')) restoreDesc.get = previous.get;
      if (Object.hasOwn(previous, 'set')) restoreDesc.set = previous.set;
      Object.defineProperty(target, key, restoreDesc);
    } else {
      delete (target as Record<PropertyKey, unknown>)[key];
    }
  }
}

test('omnibus-price-audit.ts stays client-safe with zero node:* imports', () => {
  const source = readFileSync(
    join(__dirname, '..', 'omnibus-price-audit.ts'),
    'utf8'
  );
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/require\(\s*['"]node:/.test(source), false);
});

test('strict plain-record checks reject Date, Map, Set, class instances, and revoked Proxies while accepting null-prototype records', () => {
  class CustomParams {
    points = makeCertifiedPoints();
    currentPriceVnd = 9_000_000;
    referenceTimestampMs = ANCHOR_MS;
  }

  const revokedObj = Proxy.revocable<Record<string, unknown>>(
    { points: makeCertifiedPoints(), currentPriceVnd: 9_000_000 },
    {}
  );
  revokedObj.revoke();

  const revokedArr = Proxy.revocable<OmnibusAuditPointInput[]>(
    makeCertifiedPoints(),
    {}
  );
  revokedArr.revoke();

  const nonPlainValues: unknown[] = [
    null,
    undefined,
    42,
    'invalid',
    true,
    [],
    new Date(ANCHOR_MS),
    new Map([['currentPriceVnd', 9_000_000]]),
    new Set(['offer-1']),
    /abc/,
    new CustomParams(),
    revokedObj.proxy,
  ];

  for (const bad of nonPlainValues) {
    const audit = evaluateOmnibusPriceAudit(
      bad as EvaluateOmnibusPriceAuditParams
    );
    assert.equal(audit.currentPriceVnd, null);
    assert.equal(audit.verdict, 'unverified_window');
    assert.equal(audit.windowStatus, 'insufficient_history');

    assert.equal(
      resolveOmnibusReferenceAnchorMs(
        bad as Parameters<typeof resolveOmnibusReferenceAnchorMs>[0]
      ),
      null
    );

    const copy = formatOmnibusAuditCopy(
      bad as OmnibusPriceAuditResult,
      echoTranslator,
      'en'
    );
    assert.equal(copy.currentPriceText, '-');
    assert.equal(copy.floorPriceText, '-');
    assert.equal(copy.statusBadgeTone, 'neutral');

    assert.equal(
      matchesSeasonalSaleFilter(bad as RadarSignal, 'genuine_sale_drops'),
      false
    );
    assert.equal(
      matchesSeasonalSaleFilter(
        bad as RadarSignal,
        'inflated_presale_warnings'
      ),
      false
    );
    assert.equal(matchesSeasonalSaleFilter(bad as RadarSignal, 'all'), true);
  }

  // Revoked Proxy array for points, referenceOffers, and deals.
  const withRevokedPoints = evaluateOmnibusPriceAudit({
    points: revokedArr.proxy,
    referenceOffers:
      revokedArr.proxy as unknown as OmnibusReferenceOfferInput[],
    unavailableOfferIds: revokedObj.proxy as unknown as ReadonlySet<string>,
    implausibleOfferIds: revokedObj.proxy as unknown as ReadonlySet<string>,
    currentPriceVnd: 9_000_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(withRevokedPoints.validObservationCount, 0);
  assert.equal(withRevokedPoints.currentPriceVnd, 9_000_000);

  const countFromRevoked = countSeasonalSaleCampaignDeals(
    revokedArr.proxy as unknown as { slug: string }[],
    () => null
  );
  assert.deepEqual(countFromRevoked, {
    genuineSaleCount: 0,
    inflatedWarningCount: 0,
  });

  // Null-prototype records are accepted everywhere.
  const nullProtoPoint = Object.create(null) as Record<string, unknown>;
  nullProtoPoint.product_id = 'offer-null';
  nullProtoPoint.price = 10_000_000;
  nullProtoPoint.recorded_at = ANCHOR_MS - 35 * DAY_MS;

  const nullProtoParams = Object.create(null) as Record<string, unknown>;
  nullProtoParams.points = [
    nullProtoPoint,
    ...makeCertifiedPoints(10_000_000, 'offer-null').slice(1),
  ];
  nullProtoParams.currentPriceVnd = 8_500_000;
  nullProtoParams.claimedOriginalPriceVnd = 10_000_000;
  nullProtoParams.referenceTimestampMs = ANCHOR_MS;

  const nullProtoResult = evaluateOmnibusPriceAudit(
    nullProtoParams as unknown as EvaluateOmnibusPriceAuditParams
  );
  assert.equal(nullProtoResult.isOmnibusCertified, true);
  assert.equal(nullProtoResult.verdict, 'verified_omnibus_reduction');
  assert.equal(nullProtoResult.priorFloorPriceVnd, 10_000_000);
});

test('prototype pollution on Object.prototype and Array.prototype cannot leak or throw', () => {
  const throwingAccessor: PropertyDescriptor = {
    configurable: true,
    enumerable: false,
    get() {
      throw new Error('polluted prototype getter must not run');
    },
    set() {
      throw new Error('polluted prototype setter must not run');
    },
  };

  withPatchedProto(
    Object.prototype,
    'availability',
    { configurable: true, writable: true, value: 'out_of_stock' },
    () => {
      withPatchedProto(
        Object.prototype,
        'implausiblyLow',
        { configurable: true, writable: true, value: true },
        () => {
          withPatchedProto(
            Object.prototype,
            'source',
            { configurable: true, writable: true, value: 'live_listing' },
            () => {
              withPatchedProto(
                Object.prototype,
                'currency',
                { configurable: true, writable: true, value: 'PCT' },
                () => {
                  const res = evaluateOmnibusPriceAudit({
                    points: makeCertifiedPoints(10_000_000),
                    currentPriceVnd: 8_500_000,
                    claimedOriginalPriceVnd: 10_000_000,
                    referenceTimestampMs: ANCHOR_MS,
                  });
                  assert.equal(res.currency, 'VND');
                  assert.equal(res.isOmnibusCertified, true);
                  assert.equal(res.verdict, 'verified_omnibus_reduction');
                  assert.equal(res.priorFloorPriceVnd, 10_000_000);
                }
              );
            }
          );
        }
      );
    }
  );

  // Polluted Array.prototype[0] with throwing getter/setter must not break reads or internal array appends.
  withPatchedProto(Array.prototype, 0, throwingAccessor, () => {
    const sparsePoints: OmnibusAuditPointInput[] = [];
    sparsePoints[2] = {
      product_id: 'offer-1',
      price: 10_000_000,
      recorded_at: ANCHOR_MS - 35 * DAY_MS,
    };
    sparsePoints[5] = {
      product_id: 'offer-1',
      price: 10_000_000,
      recorded_at: ANCHOR_MS - 20 * DAY_MS,
    };
    sparsePoints[9] = {
      product_id: 'offer-1',
      price: 10_000_000,
      recorded_at: ANCHOR_MS - 10 * DAY_MS,
    };
    sparsePoints[12] = {
      product_id: 'offer-1',
      price: 10_000_000,
      recorded_at: ANCHOR_MS,
    };

    const res = evaluateOmnibusPriceAudit({
      points: sparsePoints,
      currentPriceVnd: 9_000_000,
      referenceTimestampMs: ANCHOR_MS,
    });
    assert.equal(res.isOmnibusCertified, true);
    assert.equal(res.verdict, 'below_30d_floor');
    assert.equal(res.priorFloorPriceVnd, 10_000_000);
  });

  // Polluted Object.prototype.get and Object.prototype.set must not break descriptor writes.
  const pollutedGet = () => 'polluted-get';
  const pollutedSet = () => 'polluted-set';
  const certifiedPts = makeCertifiedPoints(10_000_000);
  const refOffers: OmnibusReferenceOfferInput[] = [
    { id: 'offer-1', price_current: 10_000_000 },
    { id: 'offer-2', price_current: 10_500_000 },
  ];
  const soldOutSet = new Set(['sold-out-1']);
  const runUnderDescriptorPollution = () => {
    const res = evaluateOmnibusPriceAudit({
      points: certifiedPts,
      referenceOffers: refOffers,
      unavailableOfferIds: soldOutSet,
      mode: 'market',
      currentPriceVnd: 8_500_000,
      claimedOriginalPriceVnd: 10_000_000,
      referenceTimestampMs: ANCHOR_MS,
    });
    const anchor = resolveOmnibusReferenceAnchorMs({
      points: certifiedPts,
    });
    return { res, anchor };
  };

  const { res: descRes, anchor: descAnchor } = withPatchedProto(
    Object.prototype,
    'get',
    {
      configurable: true,
      writable: true,
      value: pollutedGet,
    },
    () =>
      withPatchedProto(
        Object.prototype,
        'set',
        {
          configurable: true,
          writable: true,
          value: pollutedSet,
        },
        runUnderDescriptorPollution
      )
  );
  assert.equal(descRes.isOmnibusCertified, true);
  assert.equal(descRes.verdict, 'verified_omnibus_reduction');
  assert.equal(descAnchor, ANCHOR_MS);
});

test('throwing getters on params, points, referenceOffers, audit, and deals are isolated', () => {
  const throwingPoint: Record<string, unknown> = {};
  Object.defineProperty(throwingPoint, 'price', {
    enumerable: true,
    get() {
      throw new Error('boom price');
    },
  });
  Object.defineProperty(throwingPoint, 'recorded_at', {
    enumerable: true,
    get() {
      throw new Error('boom recorded_at');
    },
  });
  Object.defineProperty(throwingPoint, 'availability', {
    enumerable: true,
    get() {
      throw new Error('boom availability');
    },
  });

  const pointsWithThrowingSlot: OmnibusAuditPointInput[] = [
    ...makeCertifiedPoints(10_000_000),
    throwingPoint as unknown as OmnibusAuditPointInput,
  ];
  Object.defineProperty(pointsWithThrowingSlot, 10, {
    enumerable: true,
    get() {
      throw new Error('boom array slot');
    },
  });

  const throwingOffer: Record<string, unknown> = {};
  Object.defineProperty(throwingOffer, 'price_current', {
    enumerable: true,
    get() {
      throw new Error('boom offer price');
    },
  });

  const audit = evaluateOmnibusPriceAudit({
    points: pointsWithThrowingSlot,
    referenceOffers: [
      throwingOffer as unknown as OmnibusReferenceOfferInput,
      { id: 'offer-1', price_current: 10_000_000 },
    ],
    currentPriceVnd: 9_000_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(audit.isOmnibusCertified, true);
  assert.equal(audit.verdict, 'below_30d_floor');

  const throwingAudit: Record<string, unknown> = {};
  Object.defineProperty(throwingAudit, 'currentPriceVnd', {
    enumerable: true,
    get() {
      throw new Error('boom audit');
    },
  });
  Object.defineProperty(throwingAudit, 'cycle90d', {
    enumerable: true,
    get() {
      throw new Error('boom cycle90d');
    },
  });

  const copy = formatOmnibusAuditCopy(
    throwingAudit as unknown as OmnibusPriceAuditResult,
    echoTranslator,
    'en'
  );
  assert.equal(copy.currentPriceText, '-');
  assert.equal(copy.cycleValueText, 'oCycP');

  const throwingDeal: Record<string, unknown> = {};
  Object.defineProperty(throwingDeal, 'slug', {
    enumerable: true,
    get() {
      throw new Error('boom slug');
    },
  });

  const counts = countSeasonalSaleCampaignDeals(
    [
      throwingDeal as unknown as { slug: string },
      { slug: 'good-deal' },
      { slug: 'throws-in-getter' },
    ],
    (slug) => {
      if (slug === 'throws-in-getter') throw new Error('boom getSignal');
      return {
        savingsPct: 15,
        genuineDeal: {
          priceCurrent: 8_500_000,
          savingsVsMedianVnd: 1_500_000,
        },
      } as unknown as RadarSignal;
    }
  );
  assert.deepEqual(counts, {
    genuineSaleCount: 1,
    inflatedWarningCount: 0,
  });
});

test('huge sparse arrays for points, referenceOffers, and deals iterate only own populated indexes', () => {
  const hugePoints: OmnibusAuditPointInput[] = [];
  const valid = makeCertifiedPoints(10_000_000);
  hugePoints[0] = valid[0]!;
  hugePoints[10_000] = valid[1]!;
  hugePoints[500_000] = valid[2]!;
  hugePoints[2_000_000] = valid[3]!;
  hugePoints[1_000_000_000] = valid[4]!;

  const hugeOffers: OmnibusReferenceOfferInput[] = [];
  hugeOffers[50_000_000] = { id: 'offer-1', price_current: 10_000_000 };
  hugeOffers[999_999_999] = { id: 'offer-2', price_current: 10_500_000 };

  // Counts index reads, not milliseconds (DOS/Rate#3111).
  const watch = createHoleWatch();
  const audit = evaluateOmnibusPriceAudit({
    points: watch.track(hugePoints),
    referenceOffers: watch.track(hugeOffers),
    currentPriceVnd: 8_800_000,
    claimedOriginalPriceVnd: 10_000_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  const anchor = resolveOmnibusReferenceAnchorMs({
    points: watch.track(hugePoints),
    referenceOffers: watch.track(hugeOffers),
  });

  const hugeDeals: { slug: string }[] = [];
  hugeDeals[999_999_999] = { slug: 'sparse-deal' };
  const counts = countSeasonalSaleCampaignDeals(
    watch.track(hugeDeals),
    () =>
      ({
        fakeMarkupPct: 25,
        fakeSaleTrap: {
          priceCurrent: 10_000_000,
          priceOriginal: 12_500_000,
        },
      }) as unknown as RadarSignal
  );

  assert.equal(audit.isOmnibusCertified, true);
  assert.equal(audit.verdict, 'verified_omnibus_reduction');
  assert.equal(anchor, ANCHOR_MS);
  assert.deepEqual(counts, {
    genuineSaleCount: 0,
    inflatedWarningCount: 1,
  });
  assert.ok(watch.indexReads > 0, 'the tracked arrays were never read');
  watch.assertNoHoleScan();
});

test('non-finite numbers, -0 normalization, Date edge cases, and lone UTF-16 surrogates are guarded', () => {
  // sanitizeOmnibusPriceVnd rejects NaN, Infinity, -Infinity, -0, hex, and lone surrogates.
  for (const bad of [
    NaN,
    Infinity,
    -Infinity,
    -0,
    0,
    -100,
    '-0',
    'NaN',
    'Infinity',
    '0x100000',
    '0b101010',
    '0o77777',
    '\uD8001000000',
    '1000000\uDC00',
  ]) {
    assert.equal(sanitizeOmnibusPriceVnd(bad), null);
  }
  assert.equal(sanitizeOmnibusPriceVnd(500_000, -0), 500_000);
  assert.equal(Object.is(sanitizeOmnibusPriceVnd(5.25, -0, 'PCT'), -0), false);

  // Lone surrogate in currency falls back to VND instead of matching PCT.
  assert.equal(sanitizeOmnibusPriceVnd(5.25, undefined, 'PCT\uD800'), null);
  assert.equal(sanitizeOmnibusPriceVnd(5.25, undefined, 'PCT'), 5.25);

  // Valid Date works; Invalid Date and revoked Proxy Date are ignored without throwing.
  const revokedDate = Proxy.revocable(new Date(ANCHOR_MS), {});
  revokedDate.revoke();

  const auditWithDates = evaluateOmnibusPriceAudit({
    points: [
      {
        product_id: 'o1',
        price: 10_000_000,
        recorded_at: new Date(ANCHOR_MS - 35 * DAY_MS),
      },
      {
        product_id: 'o1',
        price: 10_000_000,
        recorded_at: new Date(ANCHOR_MS - 20 * DAY_MS),
      },
      {
        product_id: 'o1',
        price: 10_000_000,
        recorded_at: new Date(ANCHOR_MS - 10 * DAY_MS),
      },
      { product_id: 'o1', price: 10_000_000, recorded_at: new Date(ANCHOR_MS) },
      { product_id: 'o1', price: 1_000_000, recorded_at: new Date('invalid') },
      { product_id: 'o1', price: 1_000_000, recorded_at: revokedDate.proxy },
      {
        product_id: 'o1',
        price: 1_000_000,
        recorded_at: '2026-11-20T00:00:00Z\uD800',
      },
      { product_id: 'o1', price: NaN, recorded_at: ANCHOR_MS - 5 * DAY_MS },
      {
        product_id: 'o1',
        price: Infinity,
        recorded_at: ANCHOR_MS - 4 * DAY_MS,
      },
    ],
    currentPriceVnd: 10_000_000,
    minValidPriceVnd: -0,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(auditWithDates.isOmnibusCertified, true);
  assert.equal(auditWithDates.priorFloorPriceVnd, 10_000_000);
  assert.equal(auditWithDates.deltaVsPriorFloorVnd, 0);
  assert.equal(Object.is(auditWithDates.deltaVsPriorFloorVnd, -0), false);
  assert.equal(Object.is(auditWithDates.deltaVsPriorFloorPct, -0), false);

  // formatOmnibusAuditCopy sanitizes NaN / Infinity / -0 / lone surrogate locale.
  const poisonedAudit = {
    currentPriceVnd: Infinity,
    claimedOriginalPriceVnd: NaN,
    claimedDiscountVnd: -0,
    claimedDiscountPct: -Infinity,
    priorFloorPriceVnd: 10_000_000,
    observedSpanDays: NaN,
    windowDaysUsed: Infinity,
    isOmnibusCertified: true,
    hasBlackoutGap: false,
    windowStatus: 'omnibus_30d_certified',
    verdict: 'at_or_above_30d_floor',
    deltaVsPriorFloorVnd: -0,
    deltaVsPriorFloorPct: -0,
    claimedVsPriorFloorMarkupVnd: NaN,
    claimedVsPriorFloorMarkupPct: Infinity,
    validObservationCount: 5,
    cycle90d: {
      signal: 'buy_now_floor',
      percentile: NaN,
      topPercentileDisplay: Infinity,
      low90dVnd: -Infinity,
      high90dVnd: NaN,
      median90dVnd: NaN,
      aboveFloorVnd: -0,
      aboveFloorPct: -0,
      observedPointDays: -5,
      observedSpanDays90d: NaN,
    },
    currency: 'VND',
  } as unknown as OmnibusPriceAuditResult;

  const copy = formatOmnibusAuditCopy(
    poisonedAudit,
    echoTranslator,
    'en\uD800',
    'VND\uDC00'
  );
  assert.equal(copy.currentPriceText, '-');
  assert.equal(copy.claimedBadgeText, null);
  assert.equal(copy.floorDeltaText, 'oFlat');
  assert.equal(copy.cycleValueText, 'oCycP');
  assert.equal(copy.cycleSubText, 'oCycN(days=0,points=0)');

  // Lone surrogate in deal slug is skipped.
  let seenSlugs = 0;
  countSeasonalSaleCampaignDeals([{ slug: 'bad\uD800slug' }], () => {
    seenSlugs += 1;
    return null;
  });
  assert.equal(seenSlugs, 0);
});

test('UNSAFE_KEYS offer IDs and custom throwing iterators on exclusion sets are handled safely', () => {
  const throwingSet = {
    [Symbol.iterator]() {
      throw new Error('boom iterator');
    },
  };

  const res = evaluateOmnibusPriceAudit({
    points: [
      {
        product_id: '__proto__',
        price: 10_000_000,
        recorded_at: ANCHOR_MS - 35 * DAY_MS,
      },
      {
        product_id: 'constructor',
        price: 10_000_000,
        recorded_at: ANCHOR_MS - 20 * DAY_MS,
      },
      {
        product_id: 'prototype',
        price: 10_000_000,
        recorded_at: ANCHOR_MS - 10 * DAY_MS,
      },
      { product_id: 'offer-ok', price: 10_000_000, recorded_at: ANCHOR_MS },
    ],
    unavailableOfferIds: throwingSet as unknown as ReadonlySet<string>,
    implausibleOfferIds: new Set(['__proto__', 'constructor', 'prototype']),
    currentPriceVnd: 9_000_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(res.isOmnibusCertified, true);
  assert.equal(res.priorFloorPriceVnd, 10_000_000);
});

test('preserves EU Omnibus Article 6a verdicts and 90-day cycle signals', () => {
  const points90d: OmnibusAuditPointInput[] = [
    {
      product_id: 's1',
      price: 11_000_000,
      recorded_at: ANCHOR_MS - 80 * DAY_MS,
    },
    {
      product_id: 's1',
      price: 10_500_000,
      recorded_at: ANCHOR_MS - 60 * DAY_MS,
    },
    {
      product_id: 's1',
      price: 10_000_000,
      recorded_at: ANCHOR_MS - 40 * DAY_MS,
    },
    {
      product_id: 's1',
      price: 10_000_000,
      recorded_at: ANCHOR_MS - 25 * DAY_MS,
    },
    {
      product_id: 's1',
      price: 10_200_000,
      recorded_at: ANCHOR_MS - 12 * DAY_MS,
    },
    {
      product_id: 's1',
      price: 10_500_000,
      recorded_at: ANCHOR_MS - 2 * DAY_MS,
    },
    { product_id: 's1', price: 8_900_000, recorded_at: ANCHOR_MS },
  ];

  const verified = evaluateOmnibusPriceAudit({
    points: points90d,
    currentPriceVnd: 8_900_000,
    claimedOriginalPriceVnd: 10_000_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(verified.isOmnibusCertified, true);
  assert.equal(verified.priorFloorPriceVnd, 10_000_000);
  assert.equal(verified.verdict, 'verified_omnibus_reduction');
  assert.equal(verified.deltaVsPriorFloorVnd, -1_100_000);
  assert.equal(verified.cycle90d.signal, 'buy_now_floor');

  const fakeStrikethrough = evaluateOmnibusPriceAudit({
    points: makeCertifiedPoints(10_000_000),
    currentPriceVnd: 10_500_000,
    claimedOriginalPriceVnd: 12_000_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(fakeStrikethrough.verdict, 'fake_strikethrough_above_floor');

  const exaggerated = evaluateOmnibusPriceAudit({
    points: makeCertifiedPoints(10_000_000),
    currentPriceVnd: 9_500_000,
    claimedOriginalPriceVnd: 12_000_000,
    referenceTimestampMs: ANCHOR_MS,
  });
  assert.equal(exaggerated.verdict, 'exaggerated_strikethrough');
});
