import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_VALID_VND_PRICE } from '@repo/shared-data/rules';
import {
  COMBO_CART_DEFAULT_MAX_STORES,
  COMBO_CART_DEFAULT_MIN_TRUST,
  COMBO_CART_DEFAULT_SHIPPING_VND,
  optimizeComboCart,
  resolveComboStoreIdentity,
  type ComboCartItemInput,
  type ComboCartOfferInput,
  type ComboCartOptimizeOptions,
} from '@/lib/combo-cart-optimizer';
import {
  computeEffectivePrice,
  pickEffectivePriceCandidates,
  sanitizeVndAmount,
  selectEffectivePriceBaseOffers,
  type EffectivePriceInput,
  type EffectivePriceOfferCandidate,
} from '@/lib/effective-price';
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
  type OmnibusVerdictTranslator,
} from '@/lib/omnibus-price-audit';
import type { RadarSignal } from '@/lib/deal-radar';
import { createHoleWatch } from './sparse-guard';

const DAY_MS = 86_400_000;
const ANCHOR_MS = Date.UTC(2026, 11, 1, 12, 0, 0);
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defineRaw(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  if (Object.hasOwn(descriptor, 'configurable')) {
    desc.configurable = descriptor.configurable;
  }
  if (Object.hasOwn(descriptor, 'enumerable')) {
    desc.enumerable = descriptor.enumerable;
  }
  if (Object.hasOwn(descriptor, 'value')) desc.value = descriptor.value;
  if (Object.hasOwn(descriptor, 'writable')) {
    desc.writable = descriptor.writable;
  }
  if (Object.hasOwn(descriptor, 'get')) desc.get = descriptor.get;
  if (Object.hasOwn(descriptor, 'set')) desc.set = descriptor.set;
  Object.defineProperty(target, key, desc);
}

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

function makeComboOffer(
  id: string,
  storeId: string,
  price: number,
  overrides?: Partial<ComboCartOfferInput>
): ComboCartOfferInput {
  return {
    id,
    platform: 'shopee',
    title: `Offer ${id}`,
    price_current: price,
    url: `https://shopee.vn/product/1/${id}`,
    availability: 'in_stock',
    merchant: {
      id: storeId,
      name: `Store ${storeId}`,
      platform: 'shopee',
      is_official: true,
      risk_score: 10,
    },
    ...overrides,
  };
}

function makeEffectiveOffer(
  id: string,
  price: number,
  overrides?: Partial<EffectivePriceOfferCandidate>
): EffectivePriceOfferCandidate {
  return {
    id,
    platform: 'topzone',
    title: `iPhone 16 Pro Max 256GB Chinh hang VN/A ${id}`,
    price_current: price,
    availability: 'in_stock',
    merchant: {
      name: 'TopZone Official',
      is_official: true,
      risk_score: 5,
    },
    ...overrides,
  };
}

describe('pricing-audit-optimizer-guards (DOS/Rate#3267)', () => {
  it('enforces client-safety, zero dashes, zero /10 strings, and zero unbounded spreads across all three modules', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../omnibus-price-audit.ts',
      '../combo-cart-optimizer.ts',
      '../effective-price.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:*`);
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"][^'"]*server\/rate/,
        `${rel} must not import server/rate`
      );
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&mdash;|&ndash;/,
        `${rel} must not contain em-dash or en-dash`
      );
      assert.doesNotMatch(src, /\/10\b/, `${rel} must not contain /10`);
      assert.doesNotMatch(
        src,
        /thang\s+10/i,
        `${rel} must not contain thang 10`
      );
      assert.doesNotMatch(
        src,
        /Math\.(min|max)\(\.\.\.|\.push\(\.\.\./,
        `${rel} must not use unbounded spreads`
      );
    }
  });

  describe('omnibus-price-audit hardening', () => {
    it('bounds infinite custom iterables in unavailableOfferIds and implausibleOfferIds', () => {
      let steps = 0;
      const infiniteIterable = {
        [Symbol.iterator]() {
          return {
            next() {
              steps += 1;
              return { value: `bait-${steps}`, done: false };
            },
          };
        },
      };

      const res = evaluateOmnibusPriceAudit({
        points: makeCertifiedPoints(10_000_000, 'safe-offer'),
        currentPriceVnd: 9_000_000,
        referenceTimestampMs: ANCHOR_MS,
        unavailableOfferIds: infiniteIterable as unknown as ReadonlySet<string>,
        implausibleOfferIds: infiniteIterable as unknown as ReadonlySet<string>,
      });

      assert.equal(res.verdict, 'below_30d_floor');
      assert.equal(res.priorFloorPriceVnd, 10_000_000);
      assert.ok(steps > 0 && steps <= 40_000);
    });

    it('uses sparse-safe iteration without probing holes on [1e7] points, referenceOffers, and deals', () => {
      const sparsePoints = new Array<OmnibusAuditPointInput>(10_000_005);
      sparsePoints[0] = {
        product_id: 'o1',
        price: 10_000_000,
        recorded_at: ANCHOR_MS - 35 * DAY_MS,
      };
      sparsePoints[2_500_000] = {
        product_id: 'o1',
        price: 10_000_000,
        recorded_at: ANCHOR_MS - 20 * DAY_MS,
      };
      sparsePoints[5_000_000] = {
        product_id: 'o1',
        price: 10_000_000,
        recorded_at: ANCHOR_MS - 10 * DAY_MS,
      };
      sparsePoints[10_000_000] = {
        product_id: 'o1',
        price: 10_000_000,
        recorded_at: ANCHOR_MS,
      };

      const pointsWatch = createHoleWatch();
      const trackedPoints = pointsWatch.track(sparsePoints);
      const anchor = resolveOmnibusReferenceAnchorMs({
        points: trackedPoints,
      });
      assert.equal(anchor, ANCHOR_MS);
      pointsWatch.assertNoHoleScan();

      const audit = evaluateOmnibusPriceAudit({
        points: trackedPoints,
        currentPriceVnd: 9_000_000,
        referenceTimestampMs: ANCHOR_MS,
      });
      assert.equal(audit.priorFloorPriceVnd, 10_000_000);
      pointsWatch.assertNoHoleScan();

      const sparseDeals = new Array<{ slug: string }>(10_000_005);
      sparseDeals[10_000_000] = { slug: 'deal-1' };
      const dealsWatch = createHoleWatch();
      const counts = countSeasonalSaleCampaignDeals(
        dealsWatch.track(sparseDeals),
        () =>
          ({
            savingsPct: 15,
            genuineDeal: {
              priceCurrent: 1_000_000,
              savingsVsMedianVnd: 200_000,
            },
          }) as unknown as RadarSignal
      );
      assert.equal(counts.genuineSaleCount, 1);
      dealsWatch.assertNoHoleScan();
    });

    it('rejects overflow timestamps and non-finite numeric values safely', () => {
      assert.equal(sanitizeOmnibusPriceVnd(Number.NaN), null);
      assert.equal(sanitizeOmnibusPriceVnd(Number.POSITIVE_INFINITY), null);
      assert.equal(sanitizeOmnibusPriceVnd(-0), null);
      assert.equal(sanitizeOmnibusPriceVnd(-500_000), null);
      assert.equal(sanitizeOmnibusPriceVnd(MAX_VALID_VND_PRICE + 1), null);
      assert.equal(sanitizeOmnibusPriceVnd('0x100000'), null);

      const audit = evaluateOmnibusPriceAudit({
        points: [
          {
            product_id: 'o1',
            price: 10_000_000,
            recorded_at: Number.MAX_VALUE,
          },
          {
            product_id: 'o1',
            price: 10_000_000,
            recorded_at: 1e300,
          },
          {
            product_id: 'o1',
            price: 10_000_000,
            recorded_at: Number.POSITIVE_INFINITY,
          },
          {
            product_id: 'o1',
            price: 10_000_000,
            recorded_at: -0,
          },
        ],
        currentPriceVnd: 10_000_000,
        referenceTimestampMs: Number.MAX_VALUE,
      });
      assert.equal(audit.validObservationCount, 0);
      assert.equal(audit.verdict, 'unverified_window');
    });

    it('guards formatOmnibusAuditCopy against throwing translators, lone surrogates, and overflow numbers', () => {
      const throwingTranslator: OmnibusVerdictTranslator = () => {
        throw new Error('translator boom');
      };
      const dirtyTranslator: OmnibusVerdictTranslator = (key) =>
        `${key}-\uD800-ok-\uDC00`;

      const hostileAudit = {
        currentPriceVnd: Number.MAX_VALUE,
        claimedOriginalPriceVnd: Number.MAX_VALUE,
        claimedDiscountPct: Number.POSITIVE_INFINITY,
        priorFloorPriceVnd: Number.MAX_VALUE,
        windowDaysUsed: 1e25,
        isOmnibusCertified: true,
        windowStatus: 'omnibus_30d_certified',
        verdict: 'fake_strikethrough_above_floor',
        deltaVsPriorFloorVnd: Number.MAX_VALUE,
        deltaVsPriorFloorPct: Number.NaN,
        claimedVsPriorFloorMarkupVnd: Number.MAX_VALUE,
        claimedVsPriorFloorMarkupPct: Number.POSITIVE_INFINITY,
        cycle90d: {
          signal: 'above_recent_floor',
          percentile: Number.NaN,
          topPercentileDisplay: Number.POSITIVE_INFINITY,
          low90dVnd: Number.MAX_VALUE,
          high90dVnd: Number.MAX_VALUE,
          median90dVnd: -100,
          aboveFloorVnd: Number.MAX_VALUE,
          aboveFloorPct: Number.NaN,
          observedPointDays: 1e25,
          observedSpanDays90d: -5,
        },
      } as unknown as OmnibusPriceAuditResult;

      const copyFromThrowing = formatOmnibusAuditCopy(
        hostileAudit,
        throwingTranslator,
        `en\u0000${'x'.repeat(100)}`
      );
      assert.equal(copyFromThrowing.cardTitle, 'oTitle');
      assert.equal(copyFromThrowing.currentPriceText, '-');
      assert.equal(copyFromThrowing.floorPriceText, '-');

      const copyFromDirty = formatOmnibusAuditCopy(
        hostileAudit,
        dirtyTranslator,
        'en'
      );
      assert.equal(LONE_SURROGATE_RE.test(copyFromDirty.cardTitle), false);
      assert.equal(
        LONE_SURROGATE_RE.test(copyFromDirty.statusBadgeText),
        false
      );
    });

    it('truncates overlong offer IDs without splitting UTF-16 surrogate pairs and rejects overlong deal slugs', () => {
      const emojiPrefix = 'a'.repeat(255);
      const longOfferId = `${emojiPrefix}\uD83D\uDE00tail`;
      const audit = evaluateOmnibusPriceAudit({
        points: makeCertifiedPoints(10_000_000, longOfferId),
        currentPriceVnd: 9_000_000,
        referenceTimestampMs: ANCHOR_MS,
      });
      assert.equal(audit.verdict, 'below_30d_floor');

      let called = 0;
      const counts = countSeasonalSaleCampaignDeals(
        [{ slug: 's'.repeat(600) }, { slug: 'ok-slug' }],
        () => {
          called += 1;
          return {
            savingsPct: 10,
            genuineDeal: { priceCurrent: 500_000, savingsVsMedianVnd: 50_000 },
          } as unknown as RadarSignal;
        }
      );
      assert.equal(called, 1);
      assert.equal(counts.genuineSaleCount, 1);
      assert.equal(
        matchesSeasonalSaleFilter(null, 'genuine_sale_drops'),
        false
      );
    });

    it('handles throwing getters and revoked Proxies without throwing', () => {
      const rev = Proxy.revocable({}, {});
      rev.revoke();
      const throwingParams: Record<string, unknown> = {};
      defineRaw(throwingParams, 'points', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      defineRaw(throwingParams, 'currentPriceVnd', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });

      const res1 = evaluateOmnibusPriceAudit(
        rev.proxy as unknown as EvaluateOmnibusPriceAuditParams
      );
      assert.equal(res1.verdict, 'unverified_window');

      const res2 = evaluateOmnibusPriceAudit(
        throwingParams as unknown as EvaluateOmnibusPriceAuditParams
      );
      assert.equal(res2.verdict, 'unverified_window');
    });
  });

  describe('combo-cart-optimizer hardening', () => {
    it('bounds infinite custom values() iterables in implausiblyLowOfferIds', () => {
      let steps = 0;
      const infiniteBait = {
        values() {
          return {
            [Symbol.iterator]() {
              return {
                next() {
                  steps += 1;
                  return { value: `bait-${steps}`, done: false };
                },
              };
            },
          };
        },
      };

      const res = optimizeComboCart([
        {
          slug: 'item-a',
          name: 'Item A',
          implausiblyLowOfferIds:
            infiniteBait as unknown as ReadonlySet<string>,
          offers: [makeComboOffer('ok-a', 'store-1', 1_000_000)],
        },
        {
          slug: 'item-b',
          name: 'Item B',
          offers: [makeComboOffer('ok-b', 'store-1', 2_000_000)],
        },
      ]);

      assert.ok(res.singleStoreBest);
      assert.equal(res.singleStoreBest.totalVnd, 3_000_000);
      assert.ok(steps > 0 && steps <= 25_000);
    });

    it('handles __proto__, constructor, and prototype string values safely via Map without polluting Object.prototype', () => {
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        const identity = resolveComboStoreIdentity(
          {
            id: key,
            platform: 'shopee',
            merchant: {
              id: key,
              platform: 'shopee',
              name: 'Safe Store Name',
            },
          },
          'fallback'
        );
        assert.equal(identity.internalKey, `id:${key}`);
        assert.equal(identity.storeKey, key);
      }

      const res = optimizeComboCart([
        {
          slug: '__proto__',
          name: 'Proto Item',
          offers: [makeComboOffer('a', '__proto__', 1_000_000)],
        },
        {
          slug: 'constructor',
          name: 'Ctor Item',
          offers: [makeComboOffer('b', '__proto__', 2_000_000)],
        },
      ]);
      assert.ok(res.singleStoreBest);
      assert.equal(res.singleStoreBest.totalVnd, 3_000_000);
      assert.equal(
        Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'),
        false
      );
    });

    it('uses sparse-safe iteration without probing holes on [1e7] items and offers arrays', () => {
      const sparseOffersA = new Array<ComboCartOfferInput>(10_000_005);
      sparseOffersA[10_000_000] = makeComboOffer('ok-a', 'store-1', 1_000_000);
      const offersAWatch = createHoleWatch();

      const sparseItems = new Array<ComboCartItemInput>(10_000_005);
      sparseItems[100] = {
        slug: 'item-a',
        name: 'Item A',
        offers: offersAWatch.track(sparseOffersA),
      };
      sparseItems[10_000_000] = {
        slug: 'item-b',
        name: 'Item B',
        offers: [makeComboOffer('ok-b', 'store-1', 2_000_000)],
      };
      const itemsWatch = createHoleWatch();

      const res = optimizeComboCart(itemsWatch.track(sparseItems));
      itemsWatch.assertNoHoleScan();
      offersAWatch.assertNoHoleScan();
      assert.ok(res.singleStoreBest);
      assert.equal(res.singleStoreBest.totalVnd, 3_000_000);
    });

    it('heals lone surrogates, truncates safely, and normalizes non-finite options and prices', () => {
      const emojiBoundary = `${'x'.repeat(127)}\uD83D\uDE00suffix`;
      const identity = resolveComboStoreIdentity(
        {
          id: `id-\uD800-${emojiBoundary}`,
          platform: 'shopee\uDC00',
          merchant: { id: emojiBoundary, name: `Name\uD800${emojiBoundary}` },
        },
        'fallback'
      );
      assert.equal(LONE_SURROGATE_RE.test(identity.storeKey), false);
      assert.equal(LONE_SURROGATE_RE.test(identity.offerId), false);
      assert.equal(LONE_SURROGATE_RE.test(identity.merchantName), false);

      const res = optimizeComboCart(
        [
          {
            slug: 'item-a',
            name: 'Item A',
            offers: [
              makeComboOffer('bad-nan', 's1', Number.NaN),
              makeComboOffer('bad-inf', 's1', Number.POSITIVE_INFINITY),
              makeComboOffer('bad-neg', 's1', -500_000),
              makeComboOffer('bad-over', 's1', MAX_VALID_VND_PRICE + 1),
              makeComboOffer('ok-a\uD800', 'store-1', 1_000_000, {
                title: `Title\uDC00 ${'z'.repeat(400)}`,
              }),
            ],
          },
          {
            slug: 'item-b',
            name: 'Item B',
            offers: [makeComboOffer('ok-b', 'store-1', 2_000_000)],
          },
        ],
        {
          minTrust: Number.NaN,
          maxStores: Number.POSITIVE_INFINITY,
          shippingVndPerOrder: -0,
        } as unknown as ComboCartOptimizeOptions
      );

      assert.equal(res.diagnostics.minTrust, COMBO_CART_DEFAULT_MIN_TRUST);
      assert.equal(res.diagnostics.maxStores, COMBO_CART_DEFAULT_MAX_STORES);
      assert.equal(
        res.diagnostics.shippingVndPerOrder,
        COMBO_CART_DEFAULT_SHIPPING_VND
      );
      assert.equal(Object.is(res.savingsVsSingleStoreVnd, -0), false);
      assert.ok(res.singleStoreBest);
      assert.equal(
        LONE_SURROGATE_RE.test(res.singleStoreBest.allocations[0]!.offerTitle),
        false
      );
    });
  });

  describe('effective-price hardening', () => {
    it('truncates overlong strings without splitting UTF-16 surrogate pairs and bounds cloned keys', () => {
      const emojiBoundaryTitle = `${'a'.repeat(511)}\uD83D\uDE00tail`;
      const emojiBoundaryId = `${'b'.repeat(255)}\uD83D\uDE00tail`;
      const bloatedOffer: Record<string, unknown> = {
        id: emojiBoundaryId,
        platform: 'topzone',
        title: `iPhone 16 Pro Max Chinh hang VN/A ${emojiBoundaryTitle}`,
        price_current: 28_000_000,
        availability: 'in_stock',
        merchant: {
          name: `${'m'.repeat(255)}\uD83D\uDE00tail`,
          is_official: true,
          risk_score: 5,
        },
      };
      for (let i = 0; i < 400; i += 1) {
        bloatedOffer[`extra_${i}`] = i;
      }

      const selection = selectEffectivePriceBaseOffers(
        [bloatedOffer as unknown as EffectivePriceOfferCandidate],
        30_000_000
      );
      assert.ok(selection.bestPlausibleOffer);
      assert.ok(selection.bestOfficialVnaOffer);

      const outOffer = selection.bestPlausibleOffer.offer;
      assert.equal(LONE_SURROGATE_RE.test(outOffer.id), false);
      assert.equal(LONE_SURROGATE_RE.test(outOffer.title), false);
      assert.ok(outOffer.id.length <= 256);
      assert.ok(outOffer.title.length <= 512);
      assert.ok(Object.keys(outOffer).length <= 270);
      assert.equal(
        LONE_SURROGATE_RE.test(outOffer.merchant?.name ?? ''),
        false
      );
      assert.ok((outOffer.merchant?.name ?? '').length <= 256);

      const picked = pickEffectivePriceCandidates(
        [bloatedOffer as unknown as EffectivePriceOfferCandidate],
        30_000_000
      );
      assert.equal(picked.length, 1);
      assert.equal(LONE_SURROGATE_RE.test(picked[0]!.title), false);
    });

    it('uses sparse-safe iteration without probing holes on [1e7] offers array', () => {
      const sparseOffers = new Array<EffectivePriceOfferCandidate>(10_000_005);
      sparseOffers[10_000_000] = makeEffectiveOffer('sparse-1', 25_000_000);
      const watch = createHoleWatch();

      const selection = selectEffectivePriceBaseOffers(
        watch.track(sparseOffers),
        30_000_000
      );
      watch.assertNoHoleScan();
      assert.equal(selection.bestPlausiblePriceVnd, 25_000_000);
      assert.equal(selection.bestOfficialVnaPriceVnd, 25_000_000);
    });

    it('sanitizes NaN, Infinity, -0, negative, overflow, and non-decimal inputs without throwing', () => {
      assert.equal(sanitizeVndAmount(Number.NaN), 0);
      assert.equal(sanitizeVndAmount(Number.POSITIVE_INFINITY), 0);
      assert.equal(sanitizeVndAmount(Number.NEGATIVE_INFINITY), 0);
      assert.equal(Object.is(sanitizeVndAmount(-0), -0), false);
      assert.equal(sanitizeVndAmount(-1_000), 0);
      assert.equal(sanitizeVndAmount('0x1000'), 0);
      assert.equal(sanitizeVndAmount('1000\uD800'), 0);
      assert.equal(
        sanitizeVndAmount(MAX_VALID_VND_PRICE + 999_999),
        MAX_VALID_VND_PRICE
      );

      const res = computeEffectivePrice({
        basePriceVnd: MAX_VALID_VND_PRICE,
        discountMode: 'percent',
        discountPercent: 999,
        discountMaxCapVnd: -0,
        tradeInEnabled: true,
        oldDeviceResaleBenchmarkVnd: Number.POSITIVE_INFINITY,
        tradeInConditionTier:
          '__proto__' as EffectivePriceInput['tradeInConditionTier'],
        tradeInBonusVnd: Number.NaN,
        installmentTerm: 12,
        installmentFeePercent: 999,
      });

      assert.equal(res.basePriceVnd, MAX_VALID_VND_PRICE);
      assert.equal(res.discountPercentApplied, 80);
      assert.equal(res.tradeInConditionTier, 'grade_1_mint');
      assert.equal(res.installmentFeePercent, 15);
      assert.equal(Number.isFinite(res.totalPaidVnd), true);
      assert.equal(Object.is(res.netCashPayableVnd, -0), false);
    });

    it('stays immune to Object.prototype.get/set and Array.prototype[0] pollution', () => {
      const objProto = Object.prototype as Record<string, unknown>;
      const arrProto = Array.prototype as unknown as Record<string, unknown>;
      const throwProtoGet = () => {
        throw new Error('Object.prototype.get must not run');
      };
      const throwProtoSet = () => {
        throw new Error('Object.prototype.set must not run');
      };
      const throwArrSet = () => {
        throw new Error('Array.prototype[2] setter must not run');
      };
      try {
        defineRaw(arrProto, '0', {
          configurable: true,
          value: makeEffectiveOffer('polluted-hole', 1_000_000),
        });
        defineRaw(arrProto, '2', {
          configurable: true,
          set: throwArrSet,
        });
        defineRaw(objProto, 'get', {
          configurable: true,
          value: throwProtoGet,
        });
        defineRaw(objProto, 'set', {
          configurable: true,
          value: throwProtoSet,
        });

        const sparse = new Array<EffectivePriceOfferCandidate>(5);
        sparse[3] = makeEffectiveOffer('safe-1', 26_000_000);
        const sel = selectEffectivePriceBaseOffers(sparse, 30_000_000);
        assert.equal(sel.bestPlausiblePriceVnd, 26_000_000);
        assert.equal(sel.bestPlausibleOffer?.offer.id, 'safe-1');

        const picked = pickEffectivePriceCandidates(sparse, 30_000_000);
        assert.equal(picked.length, 1);
        assert.equal(picked[0]!.id, 'safe-1');
      } finally {
        delete objProto.get;
        delete objProto.set;
        delete arrProto['0'];
        delete arrProto['2'];
      }
    });
  });
});
