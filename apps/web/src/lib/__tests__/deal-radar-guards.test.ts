import assert from 'node:assert/strict';
import { createHoleWatch } from './sparse-guard';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  EMPTY_RADAR_SIGNAL,
  buildRadarIndex,
  getRadarSignal,
  isMultiPlatformFloor,
  radarCsvCells,
  radarExportFields,
  radarLabel,
  radarMarkdownCell,
  resolveRadarProductHref,
  selectMerchantRadar,
  unwrapRadarPayload,
  type CrossPlatformDealRadarItem,
  type CrossPlatformDealRadarResponse,
  type CrossPlatformPriceSpreadItem,
  type RadarIndex,
  type RadarSignal,
} from '@/lib/deal-radar';
import { toSafeRadarPct } from '@/lib/deal-radar-format';

function makeDeal(
  overrides: Partial<CrossPlatformDealRadarItem> = {}
): CrossPlatformDealRadarItem {
  return {
    productId: 'prod-1',
    productSlug: 'apple-iphone-16-pro',
    productName: 'Apple iPhone 16 Pro',
    categorySlug: 'smartphones',
    platform: 'shopee',
    merchantId: 'merchant-alpha',
    merchantName: 'Alpha Official Store',
    priceCurrent: 25_000_000,
    priceOriginal: 30_000_000,
    medianPrice: 28_000_000,
    savingsVsMedianPct: 12.5,
    claimedDiscountPct: 16.7,
    fakeMarkupPct: 0,
    verdict: 'genuine_all_time_low',
    offerCount: 4,
    currency: 'VND',
    ...overrides,
  } as CrossPlatformDealRadarItem;
}

function makeTrap(
  overrides: Partial<CrossPlatformDealRadarItem> = {}
): CrossPlatformDealRadarItem {
  return makeDeal({
    productSlug: 'fake-sale-phone',
    savingsVsMedianPct: 0,
    fakeMarkupPct: 24.5,
    claimedDiscountPct: 45,
    verdict: 'fake_sale_trap' as CrossPlatformDealRadarItem['verdict'],
    ...overrides,
  });
}

function makeSpread(
  overrides: Partial<CrossPlatformPriceSpreadItem> = {}
): CrossPlatformPriceSpreadItem {
  return {
    productId: 'prod-spread',
    productSlug: 'spread-phone',
    productName: 'Spread Phone',
    categorySlug: 'smartphones',
    minPrice: 10_000_000,
    maxPrice: 14_000_000,
    spreadPct: 40,
    offerCount: 3,
    currency: 'VND',
    ...overrides,
  } as CrossPlatformPriceSpreadItem;
}

function makePayload(
  overrides: Partial<CrossPlatformDealRadarResponse> = {}
): CrossPlatformDealRadarResponse {
  return {
    genuineDeals: [],
    fakeSaleTraps: [],
    priceSpreadLeaders: [],
    ...overrides,
  } as CrossPlatformDealRadarResponse;
}

class FakeRadarRecord {
  productSlug = 'class-slug';
  productHref = '/smartphones/class-slug?v=256gb';
  categorySlug = 'smartphones';
  itemSlug = 'class-slug';
  variantKey = '256gb';
  merchantId = 'merchant-alpha';
  merchantName = 'Alpha Official Store';
  savingsVsMedianPct = 50;
  fakeMarkupPct = 50;
  spreadPct = 50;
  verdict = 'genuine_all_time_low';
  savingsPct = 50;
  genuineDeals = [makeDeal()];
  fakeSaleTraps = [makeTrap()];
  priceSpreadLeaders = [makeSpread()];
  id = 'merchant-alpha';
  name = 'Alpha Official Store';
}

describe('deal-radar prototype and price-series guards (DOS/Rate#3050)', () => {
  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, revoked Proxies)', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      genuineDeals: [makeDeal()],
      productSlug: 'date-slug',
      productHref: '/smartphones/date-slug',
      verdict: 'genuine_all_time_low',
      savingsPct: 30,
      id: 'merchant-alpha',
      name: 'Alpha Official Store',
    });
    const mapObj = Object.assign(new Map<string, unknown>(), {
      genuineDeals: [makeDeal()],
      productSlug: 'map-slug',
      productHref: '/smartphones/map-slug',
      verdict: 'genuine_all_time_low',
      savingsPct: 30,
      id: 'merchant-alpha',
      name: 'Alpha Official Store',
    });
    const setObj = Object.assign(new Set<string>(), {
      genuineDeals: [makeDeal()],
      productSlug: 'set-slug',
      verdict: 'genuine_all_time_low',
      savingsPct: 30,
    });
    const regexObj = Object.assign(/abc/, {
      genuineDeals: [makeDeal()],
      productSlug: 're-slug',
      verdict: 'genuine_all_time_low',
      savingsPct: 30,
    });
    const classObj = new FakeRadarRecord();

    for (const bad of [
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      revObj.proxy,
      revArr.proxy,
    ]) {
      assert.equal(unwrapRadarPayload(bad), null);
      assert.equal(unwrapRadarPayload({ data: bad }), null);
      assert.equal(unwrapRadarPayload({ genuineDeals: revArr.proxy }), null);
      assert.equal(
        buildRadarIndex(bad as unknown as CrossPlatformDealRadarResponse).size,
        0
      );
      assert.equal(
        resolveRadarProductHref(bad as unknown as CrossPlatformDealRadarItem),
        '/deals'
      );
      assert.equal(
        isMultiPlatformFloor(bad as unknown as CrossPlatformDealRadarItem),
        false
      );
      assert.deepEqual(radarExportFields(bad as unknown as RadarSignal), {
        verdict: 'none',
        savingsPct: 0,
        fakeMarkupPct: 0,
        spreadPct: 0,
      });
      assert.equal(radarLabel(bad as unknown as RadarSignal, 0, 'en'), '');
      assert.deepEqual(radarCsvCells(bad as unknown as RadarSignal), [
        'none',
        '0.0',
        '0.0',
        '0.0',
      ]);
      assert.equal(radarMarkdownCell(bad as unknown as RadarSignal, 'en'), '-');
      assert.equal(
        getRadarSignal(bad as unknown as RadarIndex, 'apple-iphone-16-pro'),
        EMPTY_RADAR_SIGNAL
      );
      assert.deepEqual(
        selectMerchantRadar(
          makePayload({ genuineDeals: [makeDeal()] }),
          bad as unknown as { id: string; name: string }
        ),
        {
          genuineDeals: [],
          fakeSaleTraps: [],
          genuineDealCount: 0,
          fakeTrapCount: 0,
          bestSavingsPct: 0,
        }
      );
    }

    // Non-plain entries inside valid arrays are skipped cleanly
    const idx = buildRadarIndex(
      makePayload({
        genuineDeals: [
          dateObj as unknown as CrossPlatformDealRadarItem,
          mapObj as unknown as CrossPlatformDealRadarItem,
          setObj as unknown as CrossPlatformDealRadarItem,
          classObj as unknown as CrossPlatformDealRadarItem,
          revObj.proxy as unknown as CrossPlatformDealRadarItem,
          makeDeal({ productSlug: 'clean-phone', savingsVsMedianPct: 20 }),
        ],
        fakeSaleTraps: [
          classObj as unknown as CrossPlatformDealRadarItem,
          revObj.proxy as unknown as CrossPlatformDealRadarItem,
        ],
        priceSpreadLeaders: [
          classObj as unknown as CrossPlatformPriceSpreadItem,
          revObj.proxy as unknown as CrossPlatformPriceSpreadItem,
        ],
      })
    );
    assert.equal(idx.size, 1);
    assert.equal(getRadarSignal(idx, 'clean-phone').savingsPct, 20);
  });

  it('rejects prototype-pollution keys and survives throwing getters', () => {
    const throwingPayload = {};
    for (const key of [
      'data',
      'genuineDeals',
      'fakeSaleTraps',
      'priceSpreadLeaders',
    ]) {
      Object.defineProperty(throwingPayload, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }
    assert.equal(unwrapRadarPayload(throwingPayload), null);
    assert.equal(
      buildRadarIndex(
        throwingPayload as unknown as CrossPlatformDealRadarResponse
      ).size,
      0
    );

    const dealWithThrowingExtra = makeDeal({
      productSlug: 'safe-with-bad-getter',
      savingsVsMedianPct: 18,
    }) as unknown as Record<string, unknown>;
    Object.defineProperty(dealWithThrowingExtra, 'explosiveField', {
      enumerable: true,
      get() {
        throw new Error('boom:explosiveField');
      },
    });
    // Also attach own __proto__ property (as from JSON.parse)
    Object.defineProperty(dealWithThrowingExtra, '__proto__', {
      enumerable: true,
      value: { polluted: true },
    });

    const throwingDeal = {};
    for (const key of [
      'productSlug',
      'savingsVsMedianPct',
      'priceCurrent',
      'currency',
      'merchantId',
      'merchantName',
    ]) {
      Object.defineProperty(throwingDeal, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }

    const idx = buildRadarIndex(
      makePayload({
        genuineDeals: [
          throwingDeal as unknown as CrossPlatformDealRadarItem,
          makeDeal({ productSlug: '__proto__' }),
          makeDeal({ productSlug: 'constructor' }),
          makeDeal({ productSlug: 'prototype' }),
          dealWithThrowingExtra as unknown as CrossPlatformDealRadarItem,
        ],
      })
    );

    assert.equal(idx.size, 1);
    assert.equal(getRadarSignal(idx, '__proto__'), EMPTY_RADAR_SIGNAL);
    assert.equal(getRadarSignal(idx, 'constructor'), EMPTY_RADAR_SIGNAL);
    assert.equal(getRadarSignal(idx, 'prototype'), EMPTY_RADAR_SIGNAL);
    const sig = getRadarSignal(idx, 'safe-with-bad-getter');
    assert.equal(sig.verdict, 'genuine_deal');
    assert.equal(sig.savingsPct, 18);
    assert.equal(Object.hasOwn(sig.genuineDeal as object, '__proto__'), false);

    // Throwing getters on entry, merchant, signal, and custom index
    const throwingEntry = {};
    for (const key of [
      'productHref',
      'itemSlug',
      'variantKey',
      'productSlug',
      'categorySlug',
    ]) {
      Object.defineProperty(throwingEntry, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }
    assert.equal(
      resolveRadarProductHref(
        throwingEntry as unknown as CrossPlatformDealRadarItem
      ),
      '/smartphones'
    );

    const throwingMerchant = {};
    for (const key of ['id', 'name']) {
      Object.defineProperty(throwingMerchant, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }
    assert.equal(
      selectMerchantRadar(
        makePayload({ genuineDeals: [makeDeal()] }),
        throwingMerchant as unknown as { id: string; name: string }
      ).genuineDealCount,
      0
    );

    const throwingSignal = {};
    for (const key of [
      'verdict',
      'savingsPct',
      'fakeMarkupPct',
      'spreadPct',
      'genuineDeal',
    ]) {
      Object.defineProperty(throwingSignal, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }
    assert.deepEqual(
      radarExportFields(throwingSignal as unknown as RadarSignal),
      { verdict: 'none', savingsPct: 0, fakeMarkupPct: 0, spreadPct: 0 }
    );
    assert.equal(
      isMultiPlatformFloor(
        throwingSignal as unknown as CrossPlatformDealRadarItem
      ),
      false
    );

    const throwingIndex = {
      get() {
        throw new Error('boom:index.get');
      },
    };
    assert.equal(
      getRadarSignal(
        throwingIndex as unknown as RadarIndex,
        'safe-with-bad-getter'
      ),
      EMPTY_RADAR_SIGNAL
    );
  });

  it('handles huge sparse arrays and stays immune to Array.prototype / Object.prototype pollution', () => {
    const sparseDeals: CrossPlatformDealRadarItem[] = [];
    sparseDeals[1_000_000_000] = makeDeal({
      productSlug: 'sparse-deal-1',
      merchantId: 'merchant-sparse',
      savingsVsMedianPct: 22,
    });
    sparseDeals[1_000_000_001] = makeDeal({
      productSlug: 'sparse-deal-2',
      merchantId: 'merchant-sparse',
      savingsVsMedianPct: 15,
    });
    sparseDeals[1_000_000_002] = makeDeal({
      productSlug: 'sparse-deal-3',
      merchantId: 'merchant-sparse',
      savingsVsMedianPct: 30,
    });
    // Non-index own keys must be ignored
    (sparseDeals as unknown as Record<string, unknown>)['-1'] = makeDeal({
      productSlug: 'neg-index-deal',
      merchantId: 'merchant-sparse',
      savingsVsMedianPct: 99,
    });
    (sparseDeals as unknown as Record<string, unknown>)['01'] = makeDeal({
      productSlug: 'leading-zero-deal',
      merchantId: 'merchant-sparse',
      savingsVsMedianPct: 99,
    });
    (sparseDeals as unknown as Record<string, unknown>).extra = makeDeal({
      productSlug: 'extra-prop-deal',
      merchantId: 'merchant-sparse',
      savingsVsMedianPct: 99,
    });

    let pollutedSetterHits = 0;
    const defineRaw = (
      target: object,
      key: PropertyKey,
      props: Record<string, unknown>
    ) => {
      const desc = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(props)) {
        desc[k] = v;
      }
      Object.defineProperty(target, key, desc as PropertyDescriptor);
    };

    // The sparse-scan proof counts index reads, not milliseconds (DOS/Rate#3111), on the clean
    // prototypes: a Proxy cannot share a test with a polluted `Object.prototype.get`.
    const watch = createHoleWatch();
    buildRadarIndex(makePayload({ genuineDeals: watch.track(sparseDeals) }));
    assert.ok(watch.indexReads > 0, 'the tracked array was never read');
    watch.assertNoHoleScan();

    try {
      defineRaw(Array.prototype, '0', {
        configurable: true,
        writable: true,
        value: makeDeal({
          productSlug: 'polluted-proto-deal',
          merchantId: 'merchant-sparse',
          savingsVsMedianPct: 95,
        }),
      });
      defineRaw(Array.prototype, '2', {
        configurable: true,
        set() {
          pollutedSetterHits += 1;
          throw new Error('Array.prototype[2] setter must never run');
        },
      });
      defineRaw(Object.prototype, 'get', {
        configurable: true,
        value() {
          throw new Error('Object.prototype.get must never interfere');
        },
      });
      defineRaw(Object.prototype, 'set', {
        configurable: true,
        value() {
          throw new Error('Object.prototype.set must never interfere');
        },
      });

      const payload = makePayload({ genuineDeals: sparseDeals });
      const idx = buildRadarIndex(payload);
      const merchantSel = selectMerchantRadar(payload, {
        id: 'merchant-sparse',
        name: '',
      });

      assert.equal(pollutedSetterHits, 0);
      assert.equal(idx.size, 3);
      assert.equal(
        getRadarSignal(idx, 'polluted-proto-deal'),
        EMPTY_RADAR_SIGNAL
      );
      assert.equal(getRadarSignal(idx, 'neg-index-deal'), EMPTY_RADAR_SIGNAL);
      assert.equal(
        getRadarSignal(idx, 'leading-zero-deal'),
        EMPTY_RADAR_SIGNAL
      );
      assert.equal(getRadarSignal(idx, 'extra-prop-deal'), EMPTY_RADAR_SIGNAL);
      assert.equal(getRadarSignal(idx, 'sparse-deal-3').savingsPct, 30);

      // Plain object without own .get must not invoke polluted Object.prototype.get
      assert.equal(
        getRadarSignal({} as unknown as RadarIndex, 'sparse-deal-1'),
        EMPTY_RADAR_SIGNAL
      );

      assert.equal(merchantSel.genuineDealCount, 3);
      assert.equal(merchantSel.bestSavingsPct, 30);
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
      delete (Array.prototype as unknown as Record<string, unknown>)['2'];
      delete (Object.prototype as unknown as Record<string, unknown>).get;
      delete (Object.prototype as unknown as Record<string, unknown>).set;
    }
  });

  it('normalizes non-finite numbers and -0 while preserving exact signal math', () => {
    assert.equal(Object.is(toSafeRadarPct(-0), 0), true);
    assert.equal(toSafeRadarPct(Number.NaN), 0);
    assert.equal(toSafeRadarPct(Number.POSITIVE_INFINITY), 0);
    assert.equal(toSafeRadarPct(Number.NEGATIVE_INFINITY), 0);
    assert.equal(toSafeRadarPct(50, Number.NaN), 0);
    assert.equal(toSafeRadarPct(50, -0), 0);
    assert.equal(toSafeRadarPct('0x10'), 0);

    const idx = buildRadarIndex(
      makePayload({
        genuineDeals: [
          makeDeal({
            productSlug: 'tie-product',
            savingsVsMedianPct: 15,
            priceCurrent: Number.NaN,
          }),
          makeDeal({
            productSlug: 'tie-product',
            savingsVsMedianPct: 15,
            priceCurrent: 12_000_000,
          }),
          makeDeal({
            productSlug: 'tie-product',
            savingsVsMedianPct: 15,
            priceCurrent: Number.POSITIVE_INFINITY,
          }),
          makeDeal({
            productSlug: 'tie-product',
            savingsVsMedianPct: 15,
            priceCurrent: -0,
          }),
          makeDeal({
            productSlug: 'neg-zero-product',
            savingsVsMedianPct: -0,
            priceCurrent: 5_000_000,
          }),
        ],
        fakeSaleTraps: [
          makeTrap({
            productSlug: 'neg-zero-product',
            fakeMarkupPct: Number.NaN,
            claimedDiscountPct: Number.POSITIVE_INFINITY,
          }),
          makeTrap({
            productSlug: 'trap-only',
            fakeMarkupPct: 20,
            claimedDiscountPct: 30,
          }),
          makeTrap({
            productSlug: 'trap-only',
            fakeMarkupPct: 20,
            claimedDiscountPct: 55,
          }),
        ],
        priceSpreadLeaders: [
          makeSpread({
            productSlug: 'neg-zero-product',
            spreadPct: -0,
          }),
          makeSpread({
            productSlug: 'trap-only',
            spreadPct: 35,
          }),
        ],
      })
    );

    const tieSig = getRadarSignal(idx, 'tie-product');
    assert.equal(tieSig.verdict, 'genuine_deal');
    assert.equal(tieSig.savingsPct, 15);
    assert.equal(tieSig.genuineDeal?.priceCurrent, 12_000_000);

    // Genuine deal wins over fake sale trap; -0 normalizes to +0
    const nzSig = getRadarSignal(idx, 'neg-zero-product');
    assert.equal(nzSig.verdict, 'genuine_deal');
    assert.equal(Object.is(nzSig.savingsPct, 0), true);
    assert.equal(Object.is(nzSig.fakeMarkupPct, 0), true);
    assert.equal(Object.is(nzSig.spreadPct, 0), true);

    // Trap tie-break on claimedDiscountPct
    const trapSig = getRadarSignal(idx, 'trap-only');
    assert.equal(trapSig.verdict, 'fake_sale_trap');
    assert.equal(trapSig.fakeMarkupPct, 20);
    assert.equal(trapSig.fakeSaleTrap?.claimedDiscountPct, 55);
    assert.equal(trapSig.spreadPct, 35);
  });

  it('rejects lone UTF-16 surrogates consistently across consecutive calls (stateless regex)', () => {
    const badSlug = 'phone-\uD800-bad';
    const badPct = '25\uDC00';
    const badHref = '/smartphones/apple-iphone-16\uD800';
    const badMerchantId = 'merchant-\uD800';
    const badMerchantName = 'Alpha \uDC00 Store';

    // Repeated calls must give identical results (no /g lastIndex drift)
    for (let i = 0; i < 4; i += 1) {
      assert.equal(toSafeRadarPct(badPct), 0);
      assert.equal(
        resolveRadarProductHref({
          productHref: badHref,
          productSlug: badSlug,
          categorySlug: 'smartphones\uD800',
          itemSlug: badSlug,
          variantKey: '256gb\uDC00',
        }),
        '/smartphones'
      );
    }

    const payload = makePayload({
      genuineDeals: [
        makeDeal({
          productSlug: badSlug,
          savingsVsMedianPct: badPct as unknown as number,
          merchantId: badMerchantId,
          merchantName: badMerchantName,
        }),
        makeDeal({
          productSlug: 'clean-surrogate-peer',
          savingsVsMedianPct: 14,
          merchantId: 'merchant-clean',
          merchantName: 'Clean Store',
        }),
      ],
    });
    const idx = buildRadarIndex(payload);
    assert.equal(idx.size, 1);
    assert.equal(getRadarSignal(idx, badSlug), EMPTY_RADAR_SIGNAL);
    assert.equal(getRadarSignal(idx, 'clean-surrogate-peer').savingsPct, 14);

    for (let i = 0; i < 4; i += 1) {
      const sel = selectMerchantRadar(payload, {
        id: badMerchantId,
        name: badMerchantName,
      });
      assert.equal(sel.genuineDealCount, 0);
    }
  });

  it('stays client-safe with zero node:* imports', () => {
    const dealRadarSrc = readFileSync(
      path.resolve(__dirname, '../deal-radar.ts'),
      'utf8'
    );
    const dealRadarFormatSrc = readFileSync(
      path.resolve(__dirname, '../deal-radar-format.ts'),
      'utf8'
    );
    assert.equal(/['"]node:/.test(dealRadarSrc), false);
    assert.equal(/['"]node:/.test(dealRadarFormatSrc), false);
  });
});
