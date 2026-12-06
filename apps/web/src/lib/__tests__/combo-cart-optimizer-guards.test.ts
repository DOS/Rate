import assert from 'node:assert/strict';
import { createHoleWatch } from './sparse-guard';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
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

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeOffer(
  id: string,
  storeId: string,
  price: number,
  opts?: {
    platform?: string;
    isOfficial?: boolean;
    riskScore?: number | null;
    merchantName?: string;
    title?: string;
    url?: string;
  }
): ComboCartOfferInput {
  const platform = opts?.platform ?? 'shopee';
  return {
    id,
    platform,
    title: opts?.title ?? `Offer ${id}`,
    price_current: price,
    url: opts?.url ?? `https://shopee.vn/product/1/${id}`,
    availability: 'in_stock',
    merchant: {
      id: storeId,
      name: opts?.merchantName ?? `Store ${storeId}`,
      platform,
      is_official: opts?.isOfficial ?? true,
      risk_score: opts?.riskScore === undefined ? 10 : opts.riskScore,
    },
  };
}

class FakeRecord {
  slug = 'class-slug';
  name = 'Class Item';
  id = 'class-id';
  platform = 'tiki';
  price_current = 500_000;
  availability = 'in_stock';
  is_official = true;
  risk_score = 0;
  officialOnly = true;
  minTrust = 99;
  maxStores = 1;
  shippingVndPerOrder = 123_000;
  offers = [makeOffer('cls-1', 'cls-store', 500_000)];
}

describe('combo-cart-optimizer prototype and input guards (DOS/Rate#3046)', () => {
  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, revoked Proxies)', () => {
    const revItems = Proxy.revocable([], {});
    revItems.revoke();
    assert.throws(
      () =>
        optimizeComboCart(revItems.proxy as unknown as ComboCartItemInput[]),
      RangeError
    );

    const revItem = Proxy.revocable({}, {});
    revItem.revoke();
    const revOffer = Proxy.revocable({}, {});
    revOffer.revoke();
    const revMerchant = Proxy.revocable({}, {});
    revMerchant.revoke();
    const revOptions = Proxy.revocable({}, {});
    revOptions.revoke();
    const revBait = Proxy.revocable([], {});
    revBait.revoke();

    const dateObj = Object.assign(new Date(), {
      slug: 'date-slug',
      name: 'Date Item',
      offers: [makeOffer('d-1', 'd-store', 100_000)],
      officialOnly: true,
      minTrust: 99,
      maxStores: 1,
      shippingVndPerOrder: 99_000,
    });
    const mapObj = Object.assign(new Map<string, unknown>(), {
      slug: 'map-slug',
      id: 'map-id',
      platform: 'lazada',
      price_current: 100_000,
      is_official: true,
      risk_score: 0,
    });
    const setObj = Object.assign(new Set<string>(), {
      slug: 'set-slug',
      id: 'set-id',
      platform: 'tiki',
      price_current: 100_000,
      is_official: true,
      risk_score: 0,
    });
    const regexObj = Object.assign(/abc/, {
      slug: 're-slug',
      id: 're-id',
      price_current: 100_000,
    });
    const classObj = new FakeRecord();

    // Non-plain options fall back to defaults
    for (const badOpts of [
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      revOptions.proxy,
    ]) {
      const res = optimizeComboCart(
        [
          {
            slug: 'item-a',
            name: 'Item A',
            implausiblyLowOfferIds: revBait.proxy as unknown as string[],
            offers: [
              dateObj as unknown as ComboCartOfferInput,
              mapObj as unknown as ComboCartOfferInput,
              setObj as unknown as ComboCartOfferInput,
              regexObj as unknown as ComboCartOfferInput,
              classObj as unknown as ComboCartOfferInput,
              revOffer.proxy as unknown as ComboCartOfferInput,
              {
                id: 'bad-merch-offer',
                platform: 'shopee',
                price_current: 500_000,
                availability: 'in_stock',
                merchant:
                  revMerchant.proxy as unknown as ComboCartOfferInput['merchant'],
              },
              {
                id: 'class-merch-offer',
                platform: 'shopee',
                price_current: 500_000,
                availability: 'in_stock',
                merchant:
                  classObj as unknown as ComboCartOfferInput['merchant'],
              },
              makeOffer('ok-a', 'store-shared', 1_000_000, {
                isOfficial: false,
                riskScore: 15,
              }),
            ],
          },
          dateObj as unknown as ComboCartItemInput,
          mapObj as unknown as ComboCartItemInput,
          setObj as unknown as ComboCartItemInput,
          regexObj as unknown as ComboCartItemInput,
          classObj as unknown as ComboCartItemInput,
          revItem.proxy as unknown as ComboCartItemInput,
          {
            slug: 'item-b',
            name: 'Item B',
            offers: [
              makeOffer('ok-b', 'store-shared', 2_000_000, {
                isOfficial: false,
                riskScore: 15,
              }),
            ],
          },
        ],
        badOpts as unknown as ComboCartOptimizeOptions
      );

      assert.equal(res.diagnostics.itemCount, 2);
      assert.equal(res.diagnostics.officialOnly, false);
      assert.equal(res.diagnostics.minTrust, COMBO_CART_DEFAULT_MIN_TRUST);
      assert.equal(res.diagnostics.maxStores, COMBO_CART_DEFAULT_MAX_STORES);
      assert.equal(
        res.diagnostics.shippingVndPerOrder,
        COMBO_CART_DEFAULT_SHIPPING_VND
      );
      assert.ok(res.singleStoreBest);
      assert.equal(res.singleStoreBest.totalVnd, 3_000_000);
      assert.equal(res.singleStoreBest.allocations[0]!.offerId, 'ok-a');
    }

    // resolveComboStoreIdentity handles non-plain offers and merchants
    for (const badOffer of [
      dateObj,
      mapObj,
      setObj,
      classObj,
      revOffer.proxy,
    ]) {
      const id = resolveComboStoreIdentity(
        badOffer as unknown as ComboCartOfferInput,
        'safe-fallback'
      );
      assert.equal(id.offerId, 'safe-fallback');
      assert.equal(id.merchantId, null);
      assert.equal(id.platform, 'shopee');
      assert.equal(id.storeKey, 'shopee:offer:safe-fallback');
    }
  });

  it('survives throwing getters across options, items, offers, merchants, and bait sets', () => {
    const throwingOptions = {};
    for (const key of [
      'officialOnly',
      'minTrust',
      'maxStores',
      'shippingVndPerOrder',
    ]) {
      Object.defineProperty(throwingOptions, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }

    const throwingOffer: Record<string, unknown> = { price_current: 1_500_000 };
    for (const key of [
      'id',
      'platform',
      'title',
      'url',
      'availability',
      'observed_at',
      'merchant',
    ]) {
      Object.defineProperty(throwingOffer, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }

    const throwingMerchant: Record<string, unknown> = {};
    for (const key of ['id', 'name', 'platform', 'is_official', 'risk_score']) {
      Object.defineProperty(throwingMerchant, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }

    const throwingItem: Record<string, unknown> = {};
    Object.defineProperty(throwingItem, 'slug', {
      enumerable: true,
      get() {
        throw new Error('boom:slug');
      },
    });

    const throwingBaitIterable = {
      values() {
        return {
          [Symbol.iterator]() {
            return {
              next() {
                throw new Error('boom:bait-iter');
              },
            };
          },
        };
      },
    };

    const res = optimizeComboCart(
      [
        throwingItem as unknown as ComboCartItemInput,
        {
          slug: 'safe-1',
          name: 'Safe 1',
          implausiblyLowOfferIds:
            throwingBaitIterable as unknown as ReadonlySet<string>,
          offers: [
            throwingOffer as unknown as ComboCartOfferInput,
            {
              id: 'throw-merch',
              platform: 'shopee',
              price_current: 1_200_000,
              availability: 'in_stock',
              merchant:
                throwingMerchant as unknown as ComboCartOfferInput['merchant'],
            },
            makeOffer('s1-ok', 'store-1', 1_000_000),
          ],
        },
        {
          slug: 'safe-2',
          name: 'Safe 2',
          offers: [makeOffer('s2-ok', 'store-1', 2_000_000)],
        },
      ],
      throwingOptions as ComboCartOptimizeOptions
    );

    assert.equal(res.diagnostics.itemCount, 2);
    assert.ok(res.singleStoreBest);
    assert.equal(res.singleStoreBest.totalVnd, 3_000_000);
    assert.equal(res.singleStoreBest.allocations[0]!.offerId, 's1-ok');
  });

  it('handles huge sparse arrays and stays immune to Array.prototype / Object.prototype pollution', () => {
    const sparseOffersA: ComboCartOfferInput[] = [];
    sparseOffersA[1_000_000_000] = makeOffer('sparse-a1', 'store-s', 1_000_000);
    sparseOffersA[1_000_000_005] = makeOffer('sparse-a2', 'store-s', 900_000);
    (sparseOffersA as unknown as Record<string, unknown>)['-1'] = makeOffer(
      'neg-idx',
      'store-bad',
      10_000
    );
    (sparseOffersA as unknown as Record<string, unknown>)['01'] = makeOffer(
      'leading-zero',
      'store-bad',
      10_000
    );
    (sparseOffersA as unknown as Record<string, unknown>).extra = makeOffer(
      'extra-prop',
      'store-bad',
      10_000
    );

    const sparseBaitIds: string[] = [];
    sparseBaitIds[1_000_000_000] = 'sparse-a2';

    const sparseItems: ComboCartItemInput[] = [];
    sparseItems[500_000_000] = {
      slug: 'sparse-item-1',
      name: 'Sparse Item 1',
      offers: sparseOffersA,
      implausiblyLowOfferIds: sparseBaitIds,
    };
    sparseItems[750_000_000] = {
      slug: 'sparse-item-2',
      name: 'Sparse Item 2',
      offers: [makeOffer('sparse-b1', 'store-s', 2_000_000)],
    };
    sparseItems[1_000_000_000] = {
      slug: 'sparse-item-3',
      name: 'Sparse Item 3',
      offers: [makeOffer('sparse-c1', 'store-s', 3_000_000)],
    };
    (sparseItems as unknown as Record<string, unknown>).extra = {
      slug: 'non-index-item',
      name: 'Non Index',
      offers: [],
    };

    // Pollute Array.prototype index 0 (sparse hole poisoning), index 2 (throwing setter
    // exercised by all 3-item output/internal arrays), and Object.prototype get/set.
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
    optimizeComboCart(watch.track(sparseItems), {
      minTrust: 80,
      maxStores: 3,
      shippingVndPerOrder: 30_000,
    });
    assert.ok(watch.indexReads > 0, 'the tracked array was never read');
    watch.assertNoHoleScan();

    try {
      defineRaw(Array.prototype, '0', {
        configurable: true,
        writable: true,
        value: {
          slug: 'polluted-item',
          name: 'Polluted Item',
          offers: [makeOffer('polluted-offer', 'polluted-store', 1)],
        },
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

      const res = optimizeComboCart(sparseItems, {
        minTrust: 80,
        maxStores: 3,
        shippingVndPerOrder: 30_000,
      });

      assert.equal(pollutedSetterHits, 0);
      assert.equal(res.diagnostics.itemCount, 3);
      assert.equal(res.diagnostics.itemDiagnostics[0]!.totalOffers, 2);
      assert.equal(res.diagnostics.itemDiagnostics[0]!.baitExcludedCount, 1);
      assert.ok(res.singleStoreBest);
      assert.equal(res.singleStoreBest.totalVnd, 6_030_000);
      assert.equal(res.singleStoreBest.allocations.length, 3);
      assert.equal(res.singleStoreBest.allocations[0]!.offerId, 'sparse-a1');
      assert.equal(res.singleStoreBest.allocations[2]!.offerId, 'sparse-c1');
      assert.ok(res.multiStoreOptimal);
      assert.equal(res.multiStoreOptimal.totalVnd, 6_030_000);
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
      delete (Array.prototype as unknown as Record<string, unknown>)['2'];
      delete (Object.prototype as unknown as Record<string, unknown>).get;
      delete (Object.prototype as unknown as Record<string, unknown>).set;
    }
  });

  it('normalizes non-finite numbers and -0 across options, prices, risk scores, and outputs', () => {
    const res = optimizeComboCart(
      [
        {
          slug: 'num-1',
          name: 'Num 1',
          offers: [
            makeOffer('nan-price', 's-bad', Number.NaN),
            makeOffer('inf-price', 's-bad', Number.POSITIVE_INFINITY),
            makeOffer('neg-inf-price', 's-bad', Number.NEGATIVE_INFINITY),
            makeOffer('neg-zero-price', 's-bad', -0),
            makeOffer('nan-risk', 's-nan-risk', 500_000, {
              riskScore: Number.NaN,
            }),
            makeOffer('inf-risk', 's-inf-risk', 500_000, {
              riskScore: Number.POSITIVE_INFINITY,
            }),
            makeOffer('neg-zero-risk', 's-zero', 1_000_000, {
              riskScore: -0,
            }),
          ],
        },
        {
          slug: 'num-2',
          name: 'Num 2',
          offers: [
            makeOffer('n2-ok', 's-zero', 2_000_000, {
              riskScore: -0,
            }),
          ],
        },
      ],
      {
        minTrust: Number.NaN,
        maxStores: Number.POSITIVE_INFINITY,
        shippingVndPerOrder: Number.NEGATIVE_INFINITY,
      }
    );

    assert.equal(res.diagnostics.minTrust, COMBO_CART_DEFAULT_MIN_TRUST);
    assert.equal(res.diagnostics.maxStores, COMBO_CART_DEFAULT_MAX_STORES);
    assert.equal(
      res.diagnostics.shippingVndPerOrder,
      COMBO_CART_DEFAULT_SHIPPING_VND
    );
    assert.ok(res.singleStoreBest);
    assert.equal(res.singleStoreBest.totalVnd, 3_000_000);
    assert.equal(
      Object.is(res.singleStoreBest.allocations[0]!.riskScore, 0),
      true
    );
    assert.equal(Object.is(res.savingsVsSingleStoreVnd, 0), true);
    assert.equal(Object.is(res.savingsVsSingleStorePct, 0), true);

    // Explicit -0 options normalize to +0
    const negZeroOptsRes = optimizeComboCart(
      [
        {
          slug: 'nz-1',
          name: 'NZ 1',
          offers: [makeOffer('nz-o1', 's1', 1_000_000, { riskScore: -0 })],
        },
        {
          slug: 'nz-2',
          name: 'NZ 2',
          offers: [makeOffer('nz-o2', 's1', 1_000_000, { riskScore: 100 })],
        },
      ],
      {
        minTrust: -0,
        shippingVndPerOrder: -0,
      }
    );
    assert.equal(Object.is(negZeroOptsRes.diagnostics.minTrust, 0), true);
    assert.equal(
      Object.is(negZeroOptsRes.diagnostics.shippingVndPerOrder, 0),
      true
    );
    assert.equal(
      Object.is(negZeroOptsRes.singleStoreBest!.allocations[1]!.trustScore, 0),
      true
    );
  });

  it('strips lone UTF-16 surrogates and clips surrogate pairs cleanly without splitting', () => {
    const emojiPad = '😀'.repeat(100); // 200 UTF-16 code units
    const res = optimizeComboCart([
      {
        slug: `slug-\uD800-a-\uDC00`,
        name: `Name \uD83D ${emojiPad}`,
        offers: [
          makeOffer(`id-\uD800-1`, `store-\uDC00-x`, 1_000_000, {
            platform: `shopee\uD800`,
            merchantName: `Mall \uD800 ${emojiPad}`,
            title: `Title \uDC00 ${emojiPad}`,
            url: `https://shopee.vn/item/\uD800/bad`,
          }),
        ],
      },
      {
        slug: `slug-b-${'a'.repeat(159)}😀`, // emoji starts at code unit 166 -> clipped safely
        name: 'Item B',
        offers: [
          makeOffer('id-2', `store-\uDC00-x`, 2_000_000, {
            platform: 'shopee',
            merchantName: 'Mall Clean',
            title: 'Clean Title',
            url: 'https://shopee.vn/item/clean',
          }),
        ],
      },
    ]);

    assert.ok(res.singleStoreBest);
    const alloc0 = res.singleStoreBest.allocations[0]!;
    const alloc1 = res.singleStoreBest.allocations[1]!;

    for (const text of [
      alloc0.itemSlug,
      alloc0.itemName,
      alloc0.offerId,
      alloc0.offerTitle,
      alloc0.offerUrl,
      alloc0.platform,
      alloc0.storeKey,
      alloc0.merchantId ?? '',
      alloc0.merchantName,
      alloc1.itemSlug,
    ]) {
      assert.equal(
        LONE_SURROGATE_RE.test(text),
        false,
        `output must not contain lone surrogates: ${JSON.stringify(text)}`
      );
    }
    assert.equal(alloc0.offerUrl, '');
    assert.equal(alloc0.itemSlug, 'slug--a-');
    assert.equal(alloc0.merchantId, 'store--x');
    assert.equal(alloc0.platform, 'shopee');

    const fallbackIdentity = resolveComboStoreIdentity({}, 'fb-\uD800-1');
    assert.equal(LONE_SURROGATE_RE.test(fallbackIdentity.offerId), false);
    assert.equal(fallbackIdentity.offerId, 'fb--1');

    // Consecutive identical lone-surrogate URLs must all be rejected (stateless regex)
    const badUrl = 'https://shopee.vn/item/\uD800';
    const consecutiveRes = optimizeComboCart([
      {
        slug: 'stateless-1',
        name: 'Stateless 1',
        offers: [makeOffer('st-1', 'store-st', 1_000_000, { url: badUrl })],
      },
      {
        slug: 'stateless-2',
        name: 'Stateless 2',
        offers: [makeOffer('st-2', 'store-st', 2_000_000, { url: badUrl })],
      },
      {
        slug: 'stateless-3',
        name: 'Stateless 3',
        offers: [makeOffer('st-3', 'store-st', 3_000_000, { url: badUrl })],
      },
    ]);
    assert.ok(consecutiveRes.singleStoreBest);
    for (const alloc of consecutiveRes.singleStoreBest.allocations) {
      assert.equal(alloc.offerUrl, '');
    }
  });

  it('stays client-safe with zero node:* imports', () => {
    const src = readFileSync(
      path.resolve(__dirname, '../combo-cart-optimizer.ts'),
      'utf8'
    );
    assert.equal(/['"]node:/.test(src), false);
  });
});
