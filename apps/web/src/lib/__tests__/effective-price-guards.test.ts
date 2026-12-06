import assert from 'node:assert/strict';
import { createHoleWatch } from './sparse-guard';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_VALID_VND_PRICE } from '@repo/shared-data/rules';
import {
  computeEffectivePrice,
  MAX_INSTALLMENT_FEE_PERCENT,
  MAX_VOUCHER_PERCENT,
  pickEffectivePriceCandidates,
  sanitizeVndAmount,
  selectEffectivePriceBaseOffers,
  type EffectivePriceInput,
  type EffectivePriceOfferCandidate,
} from '@/lib/effective-price';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

class FakeOfferRecord {
  id = 'class-offer';
  platform = 'topzone';
  title = 'iPhone 16 Pro Max 256GB Chinh hang VN/A';
  price_current = 20_000_000;
  availability = 'in_stock' as const;
  name = 'Class Merchant';
  is_official = true;
  risk_score = 0;
  basePriceVnd = 25_000_000;
  discountMode = 'percent' as const;
  discountPercent = 20;
  tradeInEnabled = true;
  oldDeviceResaleBenchmarkVnd = 10_000_000;
  installmentTerm = 12 as const;
  installmentFeePercent = 5;
}

function makeOffer(
  id: string,
  price: number,
  opts?: {
    platform?: string;
    title?: string;
    availability?: EffectivePriceOfferCandidate['availability'];
    merchant?: EffectivePriceOfferCandidate['merchant'];
  }
): EffectivePriceOfferCandidate {
  return {
    id,
    platform: opts?.platform ?? 'shopee',
    title: opts?.title ?? `iPhone 16 Pro Max 256GB Chinh hang VN/A ${id}`,
    price_current: price,
    availability: opts?.availability ?? 'in_stock',
    merchant:
      opts?.merchant === undefined
        ? { name: 'Official Store', is_official: true, risk_score: 10 }
        : opts.merchant,
  };
}

describe('effective-price prototype, sparse-array, and calculation guards (DOS/Rate#3097)', () => {
  it('stays client-safe with zero node:* imports, server imports, dashes, or /10 displays', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(
      path.resolve(dir, '../effective-price.ts'),
      'utf8'
    );
    assert.doesNotMatch(src, /['"]node:/);
    assert.doesNotMatch(src, /\bfrom\s+['"][^'"]*server\/rate/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;|&ndash;/);
    assert.doesNotMatch(src, /\/10\b/);
  });

  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, revoked Proxies)', () => {
    const revInput = Proxy.revocable({}, {});
    revInput.revoke();
    const revOffers = Proxy.revocable([], {});
    revOffers.revoke();
    const revOffer = Proxy.revocable({}, {});
    revOffer.revoke();
    const revMerchant = Proxy.revocable({}, {});
    revMerchant.revoke();

    const dateObj = Object.assign(new Date(), {
      basePriceVnd: 20_000_000,
      discountMode: 'percent',
      discountPercent: 10,
      id: 'date-offer',
      platform: 'topzone',
      title: 'iPhone 16 Pro Max Chinh hang VN/A',
      price_current: 19_000_000,
      availability: 'in_stock',
      name: 'Date Store',
      is_official: true,
      risk_score: 0,
    });
    const mapObj = Object.assign(new Map(), {
      basePriceVnd: 20_000_000,
      id: 'map-offer',
      platform: 'topzone',
      title: 'iPhone 16 Pro Max Chinh hang VN/A',
      price_current: 19_000_000,
      availability: 'in_stock',
      name: 'Map Store',
      is_official: true,
      risk_score: 0,
    });
    const setObj = Object.assign(new Set(), {
      basePriceVnd: 20_000_000,
      id: 'set-offer',
      platform: 'topzone',
      title: 'iPhone 16 Pro Max Chinh hang VN/A',
      price_current: 19_000_000,
      availability: 'in_stock',
      name: 'Set Store',
      is_official: true,
      risk_score: 0,
    });
    const regexObj = Object.assign(/abc/, {
      basePriceVnd: 20_000_000,
      id: 'regex-offer',
      platform: 'topzone',
      title: 'iPhone 16 Pro Max Chinh hang VN/A',
      price_current: 19_000_000,
      availability: 'in_stock',
    });
    const classObj = new FakeOfferRecord();

    const badRecords = [
      null,
      undefined,
      123,
      'text',
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      revInput.proxy,
    ];

    for (const bad of badRecords) {
      const result = computeEffectivePrice(
        bad as unknown as EffectivePriceInput
      );
      assert.equal(result.basePriceVnd, 0);
      assert.equal(result.discountMode, 'fixed');
      assert.equal(result.tradeInEnabled, false);
      assert.equal(result.installmentTerm, 'cash');
      assert.equal(result.netCashPayableVnd, 0);
      assert.equal(result.totalPaidVnd, 0);
    }

    // Revoked Proxy as offers array falls back safely
    const revokedSelection = selectEffectivePriceBaseOffers(
      revOffers.proxy as unknown as EffectivePriceOfferCandidate[],
      27_500_000
    );
    assert.equal(revokedSelection.bestPlausibleOffer, null);
    assert.equal(revokedSelection.bestOfficialVnaOffer, null);
    assert.equal(revokedSelection.bestPlausiblePriceVnd, 27_500_000);
    assert.equal(revokedSelection.bestOfficialVnaPriceVnd, null);

    assert.deepEqual(
      pickEffectivePriceCandidates(
        revOffers.proxy as unknown as EffectivePriceOfferCandidate[],
        27_500_000
      ),
      []
    );

    // Non-plain offers are ignored; non-plain merchants resolve to null
    const validOfferWithBadMerchant = makeOffer('valid-bad-merch', 28_000_000, {
      merchant:
        revMerchant.proxy as unknown as EffectivePriceOfferCandidate['merchant'],
    });
    const validOfferWithClassMerchant = makeOffer(
      'valid-class-merch',
      28_500_000,
      {
        merchant:
          classObj as unknown as EffectivePriceOfferCandidate['merchant'],
      }
    );

    const selection = selectEffectivePriceBaseOffers(
      [
        dateObj as unknown as EffectivePriceOfferCandidate,
        mapObj as unknown as EffectivePriceOfferCandidate,
        setObj as unknown as EffectivePriceOfferCandidate,
        regexObj as unknown as EffectivePriceOfferCandidate,
        classObj as unknown as EffectivePriceOfferCandidate,
        revOffer.proxy as unknown as EffectivePriceOfferCandidate,
        validOfferWithBadMerchant,
        validOfferWithClassMerchant,
      ],
      30_000_000
    );
    assert.equal(selection.bestPlausibleOffer?.offer.id, 'valid-bad-merch');
    assert.equal(selection.bestPlausibleOffer?.offer.merchant, null);
    assert.equal(selection.bestPlausibleOffer?.trustScore, null);
    assert.equal(
      selection.bestPlausibleOffer?.sellerChannel,
      'independent_shop'
    );

    const picked = pickEffectivePriceCandidates(
      [
        dateObj as unknown as EffectivePriceOfferCandidate,
        classObj as unknown as EffectivePriceOfferCandidate,
        revOffer.proxy as unknown as EffectivePriceOfferCandidate,
        validOfferWithBadMerchant,
      ],
      30_000_000
    );
    assert.equal(picked.length, 1);
    assert.equal(picked[0]?.id, 'valid-bad-merch');
    assert.equal(picked[0]?.merchant, null);
  });

  it('survives throwing getters across inputs, offers, merchants, and array slots', () => {
    const throwingInput: Record<string, unknown> = {
      basePriceVnd: 20_000_000,
    };
    for (const key of [
      'discountMode',
      'discountAmountVnd',
      'discountPercent',
      'discountMaxCapVnd',
      'tradeInEnabled',
      'oldDeviceResaleBenchmarkVnd',
      'tradeInConditionTier',
      'tradeInBonusVnd',
      'installmentTerm',
      'installmentFeePercent',
    ]) {
      Object.defineProperty(throwingInput, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }

    const calc = computeEffectivePrice(
      throwingInput as unknown as EffectivePriceInput
    );
    assert.equal(calc.basePriceVnd, 20_000_000);
    assert.equal(calc.discountMode, 'fixed');
    assert.equal(calc.voucherSavingsVnd, 0);
    assert.equal(calc.tradeInEnabled, false);
    assert.equal(calc.installmentTerm, 'cash');
    assert.equal(calc.netCashPayableVnd, 20_000_000);

    const throwingOffer: Record<string, unknown> = {
      price_current: 29_000_000,
    };
    for (const key of [
      'id',
      'platform',
      'title',
      'availability',
      'observed_at',
      'merchant',
      'extra',
    ]) {
      Object.defineProperty(throwingOffer, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:offer:${key}`);
        },
      });
    }

    const throwingMerchant: Record<string, unknown> = {};
    for (const key of ['name', 'is_official', 'risk_score', 'extra']) {
      Object.defineProperty(throwingMerchant, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:merchant:${key}`);
        },
      });
    }

    const offersWithThrowingSlot: unknown[] = [
      throwingOffer,
      makeOffer('offer-throwing-merch', 28_000_000, {
        merchant:
          throwingMerchant as unknown as EffectivePriceOfferCandidate['merchant'],
      }),
    ];
    Object.defineProperty(offersWithThrowingSlot, '2', {
      enumerable: true,
      get() {
        throw new Error('boom:slot-2');
      },
    });
    offersWithThrowingSlot[3] = makeOffer('offer-clean', 27_000_000);

    const selection = selectEffectivePriceBaseOffers(
      offersWithThrowingSlot as unknown as EffectivePriceOfferCandidate[],
      30_000_000
    );
    assert.equal(selection.bestPlausibleOffer?.offer.id, 'offer-clean');
    assert.equal(selection.bestPlausiblePriceVnd, 27_000_000);

    // Proxy whose ownKeys throws
    const throwingKeysProxy = new Proxy([], {
      ownKeys() {
        throw new Error('boom:ownKeys');
      },
    });
    const proxySelection = selectEffectivePriceBaseOffers(
      throwingKeysProxy as unknown as EffectivePriceOfferCandidate[],
      25_000_000
    );
    assert.equal(proxySelection.bestPlausibleOffer, null);
    assert.equal(proxySelection.bestPlausiblePriceVnd, 25_000_000);
  });

  it('blocks prototype pollution, unsafe keys, Object.prototype.get/set, and Array.prototype index setters', () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;

    let pollutedSetterHits = 0;
    const defineRaw = (
      target: object,
      key: PropertyKey,
      attrs: PropertyDescriptor
    ) => {
      const desc = Object.create(null) as Record<string, unknown>;
      for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
        desc[k] = attrs[k];
      }
      Object.defineProperty(target, key, desc as PropertyDescriptor);
    };

    try {
      defineRaw(objProto, 'get', {
        configurable: true,
        value() {
          throw new Error('Object.prototype.get must never interfere');
        },
      });
      defineRaw(objProto, 'set', {
        configurable: true,
        value() {
          throw new Error('Object.prototype.set must never interfere');
        },
      });
      defineRaw(objProto, 'id', {
        configurable: true,
        get() {
          return 'polluted-id';
        },
        set() {
          pollutedSetterHits += 1;
          throw new Error('Object.prototype.id setter must never run');
        },
      });
      defineRaw(objProto, 'name', {
        configurable: true,
        get() {
          return 'Polluted Name';
        },
        set() {
          pollutedSetterHits += 1;
          throw new Error('Object.prototype.name setter must never run');
        },
      });
      defineRaw(objProto, 'discountPercent', {
        configurable: true,
        value: 80,
      });
      defineRaw(arrProto, '0', {
        configurable: true,
        writable: true,
        value: makeOffer('polluted-arr-0', 1_000_000),
      });
      defineRaw(arrProto, '2', {
        configurable: true,
        set() {
          pollutedSetterHits += 1;
          throw new Error('Array.prototype[2] setter must never run');
        },
      });

      const calc = computeEffectivePrice({
        basePriceVnd: 20_000_000,
        discountMode: 'percent',
      });
      assert.equal(calc.discountPercentApplied, 0);
      assert.equal(calc.voucherSavingsVnd, 0);
      assert.equal(calc.netCashPayableVnd, 20_000_000);

      // Unsafe keys on offer & merchant from JSON.parse are stripped on clone
      const unsafeOffer = JSON.parse(
        '{"id":"safe-1","platform":"topzone","title":"iPhone 16 Pro Max Chinh hang VN/A","price_current":28000000,"availability":"in_stock","__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true},"merchant":{"name":"TopZone","is_official":true,"risk_score":5,"__proto__":{"p":1},"constructor":{"p":1},"prototype":{"p":1}}}'
      ) as EffectivePriceOfferCandidate;
      const offer2 = makeOffer('safe-2', 26_500_000, {
        platform: 'shopee',
        title: 'iPhone 16 Pro Max 256GB Xach tay LL/A',
        merchant: { name: 'Import Shop', is_official: false, risk_score: 20 },
      });

      const selection = selectEffectivePriceBaseOffers(
        [unsafeOffer, offer2],
        30_000_000
      );
      assert.equal(pollutedSetterHits, 0);
      assert.equal(selection.bestPlausibleOffer?.offer.id, 'safe-2');
      assert.equal(selection.bestOfficialVnaOffer?.offer.id, 'safe-1');
      assert.equal(
        Object.hasOwn(selection.bestOfficialVnaOffer!.offer, '__proto__'),
        false
      );
      assert.equal(
        Object.hasOwn(selection.bestOfficialVnaOffer!.offer, 'constructor'),
        false
      );
      assert.equal(
        Object.hasOwn(selection.bestOfficialVnaOffer!.offer, 'prototype'),
        false
      );
      assert.equal(
        Object.hasOwn(
          selection.bestOfficialVnaOffer!.offer.merchant!,
          '__proto__'
        ),
        false
      );
      assert.equal(
        Object.hasOwn(
          selection.bestOfficialVnaOffer!.offer.merchant!,
          'constructor'
        ),
        false
      );

      const picked = pickEffectivePriceCandidates(
        [unsafeOffer, offer2],
        30_000_000
      );
      assert.equal(pollutedSetterHits, 0);
      assert.deepEqual(
        picked.map((o) => o.id),
        ['safe-2', 'safe-1']
      );

      // Sparse array with hole at index 0 must not read Array.prototype[0]
      const sparseWithHole = new Array<EffectivePriceOfferCandidate>(5);
      sparseWithHole[4] = offer2;
      const sparseSel = selectEffectivePriceBaseOffers(
        sparseWithHole,
        30_000_000
      );
      assert.equal(sparseSel.bestPlausibleOffer?.offer.id, 'safe-2');
      assert.equal(sparseSel.bestPlausiblePriceVnd, 26_500_000);

      // Unsafe condition tier keys fall back to grade_1_mint
      for (const unsafeTier of ['__proto__', 'constructor', 'prototype']) {
        const res = computeEffectivePrice({
          basePriceVnd: 20_000_000,
          tradeInEnabled: true,
          oldDeviceResaleBenchmarkVnd: 10_000_000,
          tradeInConditionTier:
            unsafeTier as unknown as EffectivePriceInput['tradeInConditionTier'],
        });
        assert.equal(res.tradeInConditionTier, 'grade_1_mint');
        assert.equal(res.tradeInConditionPct, 100);
      }
    } finally {
      delete objProto.get;
      delete objProto.set;
      delete objProto.id;
      delete objProto.name;
      delete objProto.discountPercent;
      delete arrProto['0'];
      delete arrProto['2'];
    }
  });

  it('handles sparse/huge arrays in dense own-index loops without hanging or reading holes', () => {
    const sparse = new Array<EffectivePriceOfferCandidate>(10_000_000);
    sparse[9_999_998] = makeOffer('sparse-imp', 26_000_000, {
      title: 'iPhone 16 Pro Max Xach tay LL/A',
      merchant: { name: 'Import Shop', is_official: false, risk_score: 20 },
    });
    sparse[9_999_999] = makeOffer('sparse-vna', 28_500_000, {
      platform: 'topzone',
      title: 'iPhone 16 Pro Max Chinh hang VN/A',
      merchant: { name: 'TopZone', is_official: true, risk_score: 5 },
    });
    (sparse as unknown as Record<string, unknown>)['-1'] = makeOffer(
      'neg-idx',
      1_000_000
    );
    (sparse as unknown as Record<string, unknown>)['01'] = makeOffer(
      'leading-zero',
      1_000_000
    );
    (sparse as unknown as Record<string, unknown>).extra = makeOffer(
      'extra-prop',
      1_000_000
    );

    // Counts index reads, not milliseconds (DOS/Rate#3111).
    const watch = createHoleWatch();
    const selection = selectEffectivePriceBaseOffers(
      watch.track(sparse),
      30_000_000
    );

    assert.ok(watch.indexReads > 0, 'the tracked array was never read');
    watch.assertNoHoleScan();
    assert.equal(selection.bestPlausibleOffer?.offer.id, 'sparse-imp');
    assert.equal(selection.bestOfficialVnaOffer?.offer.id, 'sparse-vna');
    assert.equal(selection.bestPlausiblePriceVnd, 26_000_000);
    assert.equal(selection.bestOfficialVnaPriceVnd, 28_500_000);
  });

  it('rejects non-finite numbers and normalizes -0 to +0 across all calculations and outputs', () => {
    assert.equal(Object.is(sanitizeVndAmount(-0), -0), false);
    assert.equal(sanitizeVndAmount(-0), 0);
    assert.equal(sanitizeVndAmount('-0'), 0);
    assert.equal(sanitizeVndAmount(Number.NaN), 0);
    assert.equal(sanitizeVndAmount(Number.POSITIVE_INFINITY), 0);
    assert.equal(sanitizeVndAmount(Number.NEGATIVE_INFINITY), 0);
    assert.equal(sanitizeVndAmount('0x1000'), 0);
    assert.equal(sanitizeVndAmount('0b1010'), 0);
    assert.equal(sanitizeVndAmount('0o777'), 0);
    assert.equal(sanitizeVndAmount('1'.repeat(40)), 0);
    assert.equal(
      sanitizeVndAmount(MAX_VALID_VND_PRICE + 1),
      MAX_VALID_VND_PRICE
    );

    const negZeroCalc = computeEffectivePrice({
      basePriceVnd: -0,
      discountMode: 'percent',
      discountPercent: -0,
      discountMaxCapVnd: -0,
      tradeInEnabled: true,
      oldDeviceResaleBenchmarkVnd: -0,
      tradeInBonusVnd: -0,
      installmentTerm: 6,
      installmentFeePercent: -0,
    });
    for (const [key, value] of Object.entries(negZeroCalc)) {
      if (typeof value === 'number') {
        assert.equal(Object.is(value, -0), false, `${key} must never be -0`);
        assert.equal(Number.isFinite(value), true, `${key} must be finite`);
      }
    }

    // Merchant risk_score -0 normalizes to +0; non-decimal string risk_score is rejected
    const offerNegZeroRisk = makeOffer('neg-zero-risk', 27_000_000, {
      merchant: { name: 'Clean Store', is_official: true, risk_score: -0 },
    });
    const offerHexRisk = makeOffer('hex-risk', 27_500_000, {
      merchant: {
        name: 'Hex Risk Store',
        is_official: true,
        risk_score: '0x10' as unknown as number,
      },
    });
    const sel = selectEffectivePriceBaseOffers(
      [offerNegZeroRisk, offerHexRisk],
      30_000_000
    );
    assert.equal(
      Object.is(sel.bestPlausibleOffer?.offer.merchant?.risk_score, 0),
      true
    );
    assert.equal(sel.bestPlausibleOffer?.trustScore, 100);

    const selHex = selectEffectivePriceBaseOffers([offerHexRisk], 30_000_000);
    assert.equal(selHex.bestPlausibleOffer?.trustScore, null);
    assert.equal(selHex.bestPlausibleOffer?.offer.merchant?.risk_score, null);

    const picked = pickEffectivePriceCandidates([offerNegZeroRisk], 30_000_000);
    assert.equal(Object.is(picked[0]?.merchant?.risk_score, 0), true);
  });

  it('strips lone UTF-16 surrogates deterministically across repeated calls while preserving valid emoji', () => {
    const high = '\uD800';
    const low = '\uDC00';
    const validEmoji = '📱';

    // Repeated calls verify stateless non-global regex for .test()
    for (let i = 0; i < 4; i += 1) {
      assert.equal(sanitizeVndAmount(`25000000${high}`), 0);
      assert.equal(sanitizeVndAmount(`${low}25000000`), 0);

      const badTier = computeEffectivePrice({
        basePriceVnd: 20_000_000,
        tradeInEnabled: true,
        oldDeviceResaleBenchmarkVnd: 10_000_000,
        tradeInConditionTier:
          `grade_2_light_wear${high}` as unknown as EffectivePriceInput['tradeInConditionTier'],
      });
      assert.equal(badTier.tradeInConditionTier, 'grade_1_mint');

      const offerWithSurrogates = makeOffer(`id-${high}-1-${low}`, 28_000_000, {
        platform: `topzone${high}`,
        title: `iPhone 16 Pro Max ${validEmoji} ${high}Chinh hang VN/A${low}`,
        merchant: {
          name: `TopZone ${validEmoji} ${high}Store${low}`,
          is_official: true,
          risk_score: 5,
        },
      });
      const sel = selectEffectivePriceBaseOffers(
        [offerWithSurrogates],
        30_000_000
      );
      assert.ok(sel.bestPlausibleOffer);
      const outOffer = sel.bestPlausibleOffer.offer;
      for (const text of [
        outOffer.id,
        outOffer.platform,
        outOffer.title,
        outOffer.merchant?.name ?? '',
      ]) {
        assert.equal(
          LONE_SURROGATE_RE.test(text),
          false,
          `must not contain lone surrogates: ${JSON.stringify(text)}`
        );
      }
      assert.equal(outOffer.id, 'id--1-');
      assert.equal(outOffer.platform, 'topzone');
      assert.ok(outOffer.title.includes(validEmoji));
      assert.ok(outOffer.merchant?.name?.includes(validEmoji));

      const picked = pickEffectivePriceCandidates(
        [offerWithSurrogates],
        30_000_000
      );
      assert.equal(picked.length, 1);
      assert.equal(LONE_SURROGATE_RE.test(picked[0]!.id), false);
      assert.equal(LONE_SURROGATE_RE.test(picked[0]!.title), false);
      assert.equal(
        LONE_SURROGATE_RE.test(picked[0]!.merchant?.name ?? ''),
        false
      );
    }
  });

  it('preserves exact effective-price, voucher, trade-in, and installment math', () => {
    const res = computeEffectivePrice({
      basePriceVnd: 30_000_000,
      discountMode: 'percent',
      discountPercent: 95,
      discountMaxCapVnd: 2_000_000,
      tradeInEnabled: true,
      oldDeviceResaleBenchmarkVnd: 10_000_000,
      tradeInConditionTier: 'grade_2_light_wear',
      tradeInBonusVnd: 1_500_000,
      installmentTerm: 12,
      installmentFeePercent: 25,
    });
    assert.equal(res.discountPercentApplied, MAX_VOUCHER_PERCENT);
    assert.equal(res.discountCapAppliedVnd, 2_000_000);
    assert.equal(res.voucherSavingsVnd, 2_000_000);
    assert.equal(res.priceAfterVoucherVnd, 28_000_000);
    assert.equal(res.conditionAdjustedTradeInVnd, 8_500_000);
    assert.equal(res.storeTradeInCreditVnd, 10_000_000);
    assert.equal(res.selfResaleComparisonDeltaVnd, 0);
    assert.equal(res.netCashPayableVnd, 18_000_000);
    assert.equal(res.installmentFeePercent, MAX_INSTALLMENT_FEE_PERCENT);
    assert.equal(res.conversionFeeVnd, 2_700_000);
    assert.equal(res.totalPaidVnd, 20_700_000);
    assert.equal(res.monthlyPaymentVnd, 1_725_000);
    assert.equal(res.totalDiffVsCashVnd, 2_700_000);
  });
});
