import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
} from '../../../lib/client-guards';
import { MAX_VALID_VND_PRICE } from '../../../lib/category-entity-slugs';
import { computeEffectivePrice } from '../../../lib/effective-price';
import type { RadarSignal } from '../../../lib/deal-radar-format';
import ProductValueCalculator, {
  VALUE_CALC_OBJECT_URL_REVOKE_DELAY_MS,
  buildProductValueCsvContent,
  buildProductValueDownloadFilename,
  buildProductValueJsonPayload,
  computeProductValueMetrics,
  createDeferredObjectUrlRevoker,
  estimateResaleRetentionRatio,
  normalizeHorizonMonths,
  parseEffectivePriceInputNumber,
  parseOptionalEffectivePriceCap,
  parseStrictFiniteNumber,
  resolveBoundOfferSourceMeta,
  sanitizeValueCalcFileToken,
  sanitizeValueCriterionScore5,
  triggerValueCalcBlobDownload,
  type HorizonMonths,
  type ProductValueMetricsInput,
  type ValueCalcDownloadAnchorLike,
  type ValueCalcDownloadDocumentLike,
} from '../ProductValueCalculator';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'ProductValueCalculator.tsx');

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withMockedGlobal<T>(
  key: 'document' | 'URL',
  descriptor: PropertyDescriptor | undefined,
  run: () => Promise<T> | T
): Promise<T> {
  const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, key);
  const origDesc = hadOwn
    ? Object.getOwnPropertyDescriptor(globalThis, key)
    : undefined;
  try {
    if (descriptor === undefined) {
      Object.defineProperty(globalThis, key, {
        value: undefined,
        configurable: true,
        writable: true,
      });
    } else {
      Object.defineProperty(globalThis, key, {
        ...descriptor,
        configurable: true,
      });
    }
    return await run();
  } finally {
    if (origDesc) {
      Object.defineProperty(globalThis, key, origDesc);
    } else {
      delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

describe('ProductValueCalculator Wave 162 strict numeric parsing (DOS/Rate#5558)', () => {
  it('rejects Symbol, throwing valueOf/toPrimitive, booleans, -0, whitespace, and non-decimal strings', () => {
    const throwingValueOf = {
      valueOf() {
        throw new Error('hostile valueOf');
      },
    };
    const throwingToPrimitive = {
      [Symbol.toPrimitive]() {
        throw new Error('hostile toPrimitive');
      },
    };

    const rejected: readonly unknown[] = [
      Symbol('price'),
      throwingValueOf,
      throwingToPrimitive,
      true,
      false,
      -0,
      '-0',
      '-0.0',
      '-0e5',
      '-1e-400',
      '',
      '   ',
      '\t\n',
      '0x10',
      '0b101',
      '0o77',
      'NaN',
      'Infinity',
      '-Infinity',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
      [],
      [42],
      {},
      42n,
      '4.5\uD800',
      '4.5\u0000',
      '1'.repeat(65),
    ];

    for (let i = 0; i < rejected.length; i += 1) {
      const bad = rejected[i];
      assert.equal(
        parseStrictFiniteNumber(bad),
        null,
        `parseStrictFiniteNumber must reject rejected[${i}]`
      );
      assert.equal(parseEffectivePriceInputNumber(bad), 0);
      assert.equal(Object.is(parseEffectivePriceInputNumber(bad), 0), true);
      assert.equal(parseOptionalEffectivePriceCap(bad), null);
      assert.equal(sanitizeValueCriterionScore5(bad), 0);
      assert.equal(Object.is(sanitizeValueCriterionScore5(bad), 0), true);
    }

    // Valid finite numbers and decimal strings
    assert.equal(parseStrictFiniteNumber(0), 0);
    assert.equal(Object.is(parseStrictFiniteNumber(0), 0), true);
    assert.equal(parseStrictFiniteNumber('0'), 0);
    assert.equal(parseStrictFiniteNumber(' 4.85 '), 4.85);
    assert.equal(parseStrictFiniteNumber(-12.5), -12.5);

    // Effective-price helpers clamp non-positive values cleanly
    assert.equal(parseEffectivePriceInputNumber(-500), 0);
    assert.equal(parseEffectivePriceInputNumber('0'), 0);
    assert.equal(parseEffectivePriceInputNumber('500000'), 500_000);
    assert.equal(parseOptionalEffectivePriceCap(-500), null);
    assert.equal(parseOptionalEffectivePriceCap('0'), null);
    assert.equal(parseOptionalEffectivePriceCap('1000000'), 1_000_000);

    // Criterion score clamping & rounding
    assert.equal(sanitizeValueCriterionScore5(4.84), 4.8);
    assert.equal(sanitizeValueCriterionScore5('4.86'), 4.9);
    assert.equal(sanitizeValueCriterionScore5(7.2), 5);
    assert.equal(sanitizeValueCriterionScore5(-1), 0);

    // Effective price computation remains safe with parsed hostile inputs
    const eff = computeEffectivePrice({
      basePriceVnd: 20_000_000,
      discountMode: 'fixed',
      discountAmountVnd: parseEffectivePriceInputNumber(Symbol('bad')),
      discountPercent: parseEffectivePriceInputNumber(throwingValueOf),
      discountMaxCapVnd: parseOptionalEffectivePriceCap('   '),
      tradeInEnabled: true,
      oldDeviceResaleBenchmarkVnd: parseEffectivePriceInputNumber(true),
      tradeInConditionTier: 'grade_1_mint',
      tradeInBonusVnd: parseEffectivePriceInputNumber('-0'),
      installmentTerm: 6,
      installmentFeePercent: parseEffectivePriceInputNumber(false),
    });
    assert.equal(eff.netCashPayableVnd, 20_000_000);
    assert.equal(eff.voucherSavingsVnd, 0);
    assert.equal(eff.oldDeviceBenchmarkVnd, 0);
    assert.equal(eff.conversionFeeVnd, 0);
  });

  it('hardens computeProductValueMetrics against hostile inputs, booleans, -0, and non-plain records', () => {
    const throwingValueOf = {
      valueOf() {
        throw new Error('hostile valueOf');
      },
    };

    // Null, undefined, arrays, revoked Proxy, throwing getters never throw
    for (const badInput of [
      null,
      undefined,
      [],
      'not-an-object',
      makeRevokedProxy({ minPriceVnd: 10_000_000 }),
    ]) {
      const m = computeProductValueMetrics(
        badInput as unknown as ProductValueMetricsInput
      );
      assert.equal(m.safeMinPrice, 0);
      assert.equal(m.safeMaxPrice, 0);
      assert.equal(m.combined10, 0);
      assert.equal(m.costPerStar, 0);
      assert.equal(m.estimatedResaleVnd, 0);
      assert.equal(m.netOwnershipCostVnd, 0);
      assert.equal(m.dailyCostVnd, 0);
      assert.equal(m.monthlyCostVnd, 0);
      assert.equal(m.maxSpreadSavingsVnd, 0);
    }

    const throwingInput = Object.defineProperty(
      {
        brand: 'Apple',
        categorySlug: 'smartphones',
        maxPriceVnd: 20_000_000,
        userScore5: 4.5,
        expertScore10: 8.8,
        months: 24 as HorizonMonths,
        includeResale: true,
      },
      'minPriceVnd',
      {
        enumerable: true,
        get() {
          throw new Error('hostile getter');
        },
      }
    ) as unknown as ProductValueMetricsInput;
    assert.equal(computeProductValueMetrics(throwingInput).safeMinPrice, 0);

    // Booleans, Symbol, throwing valueOf, -0, and whitespace strings rejected
    const coercedAttempt = computeProductValueMetrics({
      brand: 'Apple',
      categorySlug: 'smartphones',
      minPriceVnd: true as unknown as number,
      maxPriceVnd: Symbol('max') as unknown as number,
      userScore5: throwingValueOf as unknown as number,
      expertScore10: true as unknown as number,
      months: Number.NaN as unknown as HorizonMonths,
      includeResale: true,
    });
    assert.equal(coercedAttempt.safeMinPrice, 0);
    assert.equal(coercedAttempt.safeMaxPrice, 0);
    assert.equal(coercedAttempt.combined10, 0);
    assert.equal(coercedAttempt.costPerStar, 0);

    const negZeroAttempt = computeProductValueMetrics({
      brand: 'Samsung',
      categorySlug: 'smartphones',
      minPriceVnd: -0,
      maxPriceVnd: '-0' as unknown as number,
      userScore5: '   ' as unknown as number,
      expertScore10: '-0' as unknown as number,
      months: 24,
      includeResale: false,
    });
    assert.equal(Object.is(negZeroAttempt.safeMinPrice, 0), true);
    assert.equal(Object.is(negZeroAttempt.safeMaxPrice, 0), true);
    assert.equal(Object.is(negZeroAttempt.combined10, 0), true);
    assert.equal(Object.is(negZeroAttempt.maxSpreadSavingsVnd, 0), true);

    // Valid metrics remain exact
    const valid = computeProductValueMetrics({
      brand: 'Apple',
      categorySlug: 'smartphones',
      minPriceVnd: 20_000_000,
      maxPriceVnd: 22_000_000,
      userScore5: 4.5,
      expertScore10: 8.5,
      months: 24,
      includeResale: true,
    });
    assert.equal(valid.safeMinPrice, 20_000_000);
    assert.equal(valid.safeMaxPrice, 22_000_000);
    assert.equal(valid.combined10, 8.8);
    assert.equal(valid.costPerStar, Math.round(20_000_000 / 4.4));
    assert.equal(valid.retentionPct, 46);
    assert.equal(valid.maxSpreadSavingsVnd, 2_000_000);
  });
});

describe('ProductValueCalculator Wave 162 horizon clamping & text sanitization (DOS/Rate#5558)', () => {
  it('clamps invalid or NaN months in normalizeHorizonMonths and estimateResaleRetentionRatio to 24', () => {
    assert.equal(normalizeHorizonMonths(12), 12);
    assert.equal(normalizeHorizonMonths(24), 24);
    assert.equal(normalizeHorizonMonths(36), 36);

    for (const invalid of [
      Number.NaN,
      0,
      -12,
      18,
      48,
      Number.POSITIVE_INFINITY,
      null,
      undefined,
      '12',
      '24',
      Symbol('months'),
      {},
    ]) {
      assert.equal(normalizeHorizonMonths(invalid), 24);
      // Earbuds 24m is 0.2 (previously fell through to 36m = 0.1!)
      assert.equal(
        estimateResaleRetentionRatio(
          'Apple',
          'earbuds',
          invalid as unknown as HorizonMonths
        ),
        0.2
      );
      // Apple smartphones 24m is 0.46 (previously fell through to 36m = 0.33!)
      assert.equal(
        estimateResaleRetentionRatio(
          'Apple',
          'smartphones',
          invalid as unknown as HorizonMonths
        ),
        0.46
      );
      // Non-Apple laptops 24m is 0.41
      assert.equal(
        estimateResaleRetentionRatio(
          'Lenovo',
          'laptops',
          invalid as unknown as HorizonMonths
        ),
        0.41
      );
    }

    // Valid horizons remain unchanged
    assert.equal(estimateResaleRetentionRatio('Apple', 'earbuds', 12), 0.35);
    assert.equal(estimateResaleRetentionRatio('Apple', 'earbuds', 24), 0.2);
    assert.equal(estimateResaleRetentionRatio('Apple', 'earbuds', 36), 0.1);
    assert.equal(estimateResaleRetentionRatio('Apple', 'laptops', 12), 0.66);
    assert.equal(estimateResaleRetentionRatio('Apple', 'laptops', 24), 0.49);
    assert.equal(estimateResaleRetentionRatio('Apple', 'laptops', 36), 0.36);

    // Strips lone surrogates/control chars in brand/categorySlug and guards non-strings
    assert.equal(
      estimateResaleRetentionRatio(
        'Apple\u0000\uD800',
        'laptops\u0007\uDC00',
        12
      ),
      0.66
    );
    assert.equal(
      estimateResaleRetentionRatio(
        123 as unknown as string,
        Symbol('cat') as unknown as string,
        12
      ),
      0.52
    );
  });

  it('strips lone surrogates and control chars in sanitizeValueCalcFileToken', () => {
    assert.equal(
      sanitizeValueCalcFileToken('smart\uD800phones\uDC00'),
      'smartphones'
    );
    assert.equal(
      sanitizeValueCalcFileToken('smart\u0000\u0007\u001fphones\u007f'),
      'smartphones'
    );
    assert.equal(
      sanitizeValueCalcFileToken('\uD800\u0000\u0001\uDC00'),
      'devices'
    );
    assert.equal(sanitizeValueCalcFileToken(Symbol('tok')), 'devices');
    assert.equal(
      sanitizeValueCalcFileToken('  ../Smartphones\u0000!!  '),
      'smartphones'
    );
    assert.equal(
      sanitizeValueCalcFileToken('a'.repeat(79) + '-b'),
      'a'.repeat(79)
    );
  });
});

describe('ProductValueCalculator Wave 162 offer & radar payload guards (DOS/Rate#5558)', () => {
  it('guards .toUpperCase() and .trim() across boundOffer and radarSignal.genuineDeal', () => {
    // Normal boundOffer
    assert.deepEqual(
      resolveBoundOfferSourceMeta(
        {
          offer: {
            platform: 'shopee',
            merchant: { name: '  Alpha Store  ' },
          },
        },
        null
      ),
      { merchantName: 'Alpha Store', platformLabel: 'SHOPEE' }
    );

    // boundOffer with missing/non-string platform & control chars in merchant name
    assert.deepEqual(
      resolveBoundOfferSourceMeta(
        {
          offer: {
            platform: undefined,
            merchant: { name: 'Shop\u0000\uD800 One' },
          },
        },
        null
      ),
      { merchantName: 'Shop One', platformLabel: '' }
    );

    assert.equal(
      resolveBoundOfferSourceMeta(
        {
          offer: {
            platform: 123,
            merchant: { name: Symbol('bad') },
          },
        },
        null
      ),
      null
    );

    // radarSignal.genuineDeal with missing/non-string platform must not throw
    assert.deepEqual(
      resolveBoundOfferSourceMeta(null, {
        verdict: 'genuine_deal',
        genuineDeal: {
          merchantName: '  CellphoneS\uD800\u0007  ',
          platform: undefined,
        },
      }),
      { merchantName: 'CellphoneS', platformLabel: '' }
    );

    assert.deepEqual(
      resolveBoundOfferSourceMeta(null, {
        verdict: 'genuine_deal',
        genuineDeal: {
          merchantName: 'CellphoneS',
          platform: 999,
        },
      }),
      { merchantName: 'CellphoneS', platformLabel: '' }
    );

    // radarSignal.genuineDeal with truthy non-string or blank merchantName must not throw
    for (const badRadar of [
      null,
      undefined,
      'bad',
      123,
      [],
      makeRevokedProxy({ genuineDeal: { merchantName: 'X', platform: 'y' } }),
      { genuineDeal: makeRevokedProxy({ merchantName: 'X', platform: 'y' }) },
      { genuineDeal: { merchantName: 12345, platform: 'shopee' } },
      { genuineDeal: { merchantName: {}, platform: 'shopee' } },
      { genuineDeal: { merchantName: true, platform: 'shopee' } },
      {
        genuineDeal: { merchantName: '   \u0000\uD800  ', platform: 'shopee' },
      },
      Object.defineProperty({}, 'genuineDeal', {
        enumerable: true,
        get() {
          throw new Error('hostile genuineDeal getter');
        },
      }),
    ]) {
      assert.equal(resolveBoundOfferSourceMeta(null, badRadar), null);
    }
  });

  it('renders SSR cleanly without crashes, lone surrogates, control chars, or empty platform parens on malformed props', () => {
    const pdMessages = pickClientMessages(
      enMessages as unknown as Record<string, unknown>,
      'productDetail'
    );

    // Malformed radarSignal.genuineDeal with missing platform + lone surrogates/control chars in text props
    const htmlWithMalformedRadar = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'en', timeZone: 'Asia/Ho_Chi_Minh', messages: pdMessages },
        React.createElement(ProductValueCalculator, {
          productName: 'iPhone\u0000 16\uD800 Pro',
          brand: 'Apple\u0007\uDC00',
          categorySlug: 'smartphones\u0000',
          minPriceVnd: 25_000_000,
          maxPriceVnd: 28_000_000,
          userScore5: 4.8,
          expertScore10: 9.2,
          valueCriterionScore5: 4.6,
          radarSignal: {
            verdict: 'genuine_deal',
            savingsPct: 12,
            fakeMarkupPct: 0,
            spreadPct: 15,
            genuineDeal: {
              merchantName: 'CellphoneS\u0000\uD800',
              platform: undefined as unknown as string,
            } as unknown as RadarSignal['genuineDeal'],
            fakeSaleTrap: null,
            priceSpread: null,
          },
          initialEffectivePanelOpen: true,
        })
      )
    );

    assert.ok(htmlWithMalformedRadar.includes('iPhone 16 Pro'));
    assert.ok(htmlWithMalformedRadar.includes('CellphoneS'));
    assert.equal(htmlWithMalformedRadar.includes('CellphoneS ()'), false);
    assert.equal(HAS_LONE_SURROGATE_RE.test(htmlWithMalformedRadar), false);
    assert.equal(HAS_CONTROL_CHAR_RE.test(htmlWithMalformedRadar), false);

    // Revoked proxy radarSignal + non-string merchantName renders cleanly
    const htmlWithRevokedRadar = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'vi',
          timeZone: 'Asia/Ho_Chi_Minh',
          messages: pickClientMessages(
            viMessages as unknown as Record<string, unknown>,
            'productDetail'
          ),
        },
        React.createElement(ProductValueCalculator, {
          productName: 'Galaxy S25 Ultra',
          brand: 'Samsung',
          categorySlug: 'smartphones',
          minPriceVnd: 24_000_000,
          maxPriceVnd: 26_000_000,
          userScore5: 4.6,
          expertScore10: 8.8,
          valueCriterionScore5: Symbol('bad') as unknown as number,
          radarSignal: makeRevokedProxy({}) as unknown as RadarSignal,
          initialEffectivePanelOpen: true,
        })
      )
    );
    assert.ok(htmlWithRevokedRadar.includes('Galaxy S25 Ultra'));
    assert.equal(HAS_LONE_SURROGATE_RE.test(htmlWithRevokedRadar), false);
  });
});

describe('ProductValueCalculator Wave 162 exports, downloads, and deferred revoke timers (DOS/Rate#5558)', () => {
  it('validates filenames and sanitizes CSV and JSON export payloads', () => {
    assert.equal(
      buildProductValueDownloadFilename(
        '../Smart\uD800phones\u0000!!',
        12,
        'csv'
      ),
      'rate-tco-smartphones-12m.csv'
    );
    assert.equal(
      buildProductValueDownloadFilename(
        'laptops',
        Number.NaN as unknown as HorizonMonths,
        'json'
      ),
      'rate-tco-laptops-24m.json'
    );
    assert.equal(
      buildProductValueDownloadFilename(null, 99, 'csv'),
      'rate-tco-devices-24m.csv'
    );

    const validRadar: RadarSignal = {
      verdict: 'genuine_deal',
      savingsPct: 14.5,
      fakeMarkupPct: 0,
      spreadPct: 19.2,
      genuineDeal: null,
      fakeSaleTrap: null,
      priceSpread: null,
    };

    const csvWithRadar = buildProductValueCsvContent({
      headers: [
        '=Horizon\u0000',
        'MinPrice\uD800',
        'RetentionPct',
        'ResaleVnd',
        'NetCostVnd',
        'MonthlyCostVnd',
        'DailyCostVnd',
      ],
      brand: 'Apple\u0000\uD800',
      categorySlug: 'smartphones\u0007',
      safeMinPrice: 20_000_000,
      includeResale: true,
      radarSignal: validRadar,
    });
    assert.ok(csvWithRadar.startsWith('\uFEFF'));
    assert.ok(csvWithRadar.includes("'=Horizon"));
    assert.ok(csvWithRadar.includes('RadarVerdict'));
    assert.ok(csvWithRadar.includes('genuine_deal,14.5,0.0,19.2'));
    assert.equal(HAS_LONE_SURROGATE_RE.test(csvWithRadar), false);

    // Malformed / revoked radarSignal is ignored safely in CSV
    const csvWithBadRadar = buildProductValueCsvContent({
      headers: ['Horizon'],
      brand: 'Samsung',
      categorySlug: 'smartphones',
      safeMinPrice: MAX_VALID_VND_PRICE + 100,
      includeResale: false,
      radarSignal: makeRevokedProxy({ verdict: 'genuine_deal' }),
    });
    assert.equal(csvWithBadRadar.includes('RadarVerdict'), false);
    assert.ok(csvWithBadRadar.includes('12,0,0,0,0,0,0'));

    // JSON payload sanitizes productName, brand, categorySlug, horizon, and radarSignal
    const metrics = computeProductValueMetrics({
      brand: 'Apple',
      categorySlug: 'smartphones',
      minPriceVnd: 20_000_000,
      maxPriceVnd: 22_000_000,
      userScore5: 4.7,
      expertScore10: 9.0,
      months: 24,
      includeResale: true,
    });
    const jsonPayload = buildProductValueJsonPayload({
      productName: 'iPhone\u0000 16\uD800 Pro\nMax',
      brand: 'Apple\u0007\uDC00',
      categorySlug: 'smartphones\u0000\uD800',
      months: 99,
      includeResale: true,
      metrics,
      radarSignal: validRadar,
      exportedAt: '2026-12-27T05:00:00.000Z',
    });
    assert.equal(jsonPayload.productName, 'iPhone 16 Pro Max');
    assert.equal(jsonPayload.brand, 'Apple');
    assert.equal(jsonPayload.categorySlug, 'smartphones');
    assert.equal(jsonPayload.selectedHorizonMonths, 24);
    assert.deepEqual(jsonPayload.dealRadar, {
      verdict: 'genuine_deal',
      savingsPct: 14.5,
      fakeMarkupPct: 0,
      spreadPct: 19.2,
    });

    const jsonBadRadar = buildProductValueJsonPayload({
      productName: Symbol('name'),
      brand: 123,
      categorySlug: {},
      months: Number.NaN,
      includeResale: false,
      metrics,
      radarSignal: 'not-a-record',
      exportedAt: '2026-12-27T05:00:00.000Z',
    });
    assert.equal(jsonBadRadar.productName, '');
    assert.equal(jsonBadRadar.brand, '');
    assert.equal(jsonBadRadar.categorySlug, '');
    assert.equal(jsonBadRadar.selectedHorizonMonths, 24);
    assert.equal(jsonBadRadar.dealRadar, null);
    const serialized = JSON.stringify(jsonBadRadar);
    assert.equal(HAS_LONE_SURROGATE_RE.test(serialized), false);
    assert.equal(HAS_CONTROL_CHAR_RE.test(serialized), false);
  });

  it('tracks deferred object-URL revoke timers and flushes cleanly on unmount', async () => {
    assert.equal(VALUE_CALC_OBJECT_URL_REVOKE_DELAY_MS, 1_000);

    // 1. Deferred timer fires naturally and decrements pendingCount
    const revokedNatural: string[] = [];
    const naturalRevoker = createDeferredObjectUrlRevoker({
      delayMs: 15,
      revokeObjectURL: (url) => revokedNatural.push(url),
    });
    naturalRevoker.schedule('blob:natural-1');
    assert.equal(naturalRevoker.pendingCount(), 1);
    assert.deepEqual(revokedNatural, []);
    await waitMs(40);
    assert.equal(naturalRevoker.pendingCount(), 0);
    assert.deepEqual(revokedNatural, ['blob:natural-1']);

    // 2. flushAll() cancels pending timers and revokes immediately once (unmount cleanup)
    const revokedFlushed: string[] = [];
    const unmountRevoker = createDeferredObjectUrlRevoker({
      delayMs: 60_000,
      revokeObjectURL: (url) => revokedFlushed.push(url),
    });
    unmountRevoker.schedule('blob:unmount-1');
    unmountRevoker.schedule('blob:unmount-2');
    unmountRevoker.schedule('');
    assert.equal(unmountRevoker.pendingCount(), 2);
    unmountRevoker.flushAll();
    assert.equal(unmountRevoker.pendingCount(), 0);
    assert.deepEqual(revokedFlushed, ['blob:unmount-1', 'blob:unmount-2']);
    // Second flushAll() is a no-op
    unmountRevoker.flushAll();
    assert.deepEqual(revokedFlushed, ['blob:unmount-1', 'blob:unmount-2']);

    // 3. Throwing setTimeout falls back to immediate revoke; throwing revokeObjectURL is swallowed
    const origSetTimeout = globalThis.setTimeout;
    const revokedFallback: string[] = [];
    globalThis.setTimeout = (() => {
      throw new Error('timer blocked');
    }) as unknown as typeof setTimeout;
    try {
      const fallbackRevoker = createDeferredObjectUrlRevoker({
        delayMs: 100,
        revokeObjectURL: (url) => {
          revokedFallback.push(url);
          throw new Error('revoke threw');
        },
      });
      fallbackRevoker.schedule('blob:fallback-1');
      assert.equal(fallbackRevoker.pendingCount(), 0);
      assert.deepEqual(revokedFallback, ['blob:fallback-1']);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it('guards triggerValueCalcBlobDownload feature checks, DOM cleanup, and error revokes', async () => {
    const blob = new Blob(['test'], { type: 'text/plain' });

    // 1. Happy path with deferred revoker: appends, clicks, removes in finally, schedules deferred revoke
    const appendedAnchors: ValueCalcDownloadAnchorLike[] = [];
    let clicked = false;
    let removed = false;
    const immediateRevokes: string[] = [];
    const deferredRevokes: string[] = [];
    const revoker = createDeferredObjectUrlRevoker({
      delayMs: 60_000,
      revokeObjectURL: (url) => deferredRevokes.push(url),
    });
    const mockDoc: ValueCalcDownloadDocumentLike = {
      createElement: () => ({
        href: '',
        download: '',
        click: () => {
          clicked = true;
        },
        remove: () => {
          removed = true;
        },
      }),
      body: {
        appendChild: (node) => {
          appendedAnchors.push(node);
        },
      },
    };

    const ok = triggerValueCalcBlobDownload(
      blob,
      'rate-tco-smartphones-24m.csv',
      {
        document: mockDoc,
        createObjectURL: () => 'blob:happy-1',
        revokeObjectURL: (url) => immediateRevokes.push(url),
        revoker,
      }
    );
    assert.equal(ok, true);
    assert.equal(clicked, true);
    assert.equal(removed, true);
    assert.equal(appendedAnchors.length, 1);
    assert.equal(appendedAnchors[0]?.href, 'blob:happy-1');
    assert.equal(appendedAnchors[0]?.download, 'rate-tco-smartphones-24m.csv');
    assert.deepEqual(immediateRevokes, []);
    assert.equal(revoker.pendingCount(), 1);
    revoker.flushAll();
    assert.deepEqual(deferredRevokes, ['blob:happy-1']);

    // 2. anchor.click() throws -> anchor removed and objectUrl revoked immediately in finally
    let removedOnThrow = false;
    const revokesOnClickThrow: string[] = [];
    const throwClickOk = triggerValueCalcBlobDownload(
      blob,
      'rate-tco-smartphones-24m.json',
      {
        document: {
          createElement: () => ({
            href: '',
            download: '',
            click: () => {
              throw new Error('click blocked');
            },
            remove: () => {
              removedOnThrow = true;
            },
          }),
          body: { appendChild: () => {} },
        },
        createObjectURL: () => 'blob:click-throw',
        revokeObjectURL: (url) => revokesOnClickThrow.push(url),
        revoker,
      }
    );
    assert.equal(throwClickOk, false);
    assert.equal(removedOnThrow, true);
    assert.deepEqual(revokesOnClickThrow, ['blob:click-throw']);
    assert.equal(revoker.pendingCount(), 0);

    // 3. anchor.remove() throwing in finally still revokes objectUrl
    const revokesAfterRemoveThrow: string[] = [];
    const removeThrowOk = triggerValueCalcBlobDownload(
      blob,
      'rate-tco-smartphones-24m.csv',
      {
        document: {
          createElement: () => ({
            href: '',
            download: '',
            click: () => {
              throw new Error('click fail');
            },
            remove: () => {
              throw new Error('remove fail');
            },
          }),
          body: { appendChild: () => {} },
        },
        createObjectURL: () => 'blob:remove-throw',
        revokeObjectURL: (url) => revokesAfterRemoveThrow.push(url),
      }
    );
    assert.equal(removeThrowOk, false);
    assert.deepEqual(revokesAfterRemoveThrow, ['blob:remove-throw']);

    // 4. Feature checks: missing document, missing createObjectURL, missing revokeObjectURL, throwing globals
    await withMockedGlobal('document', undefined, () => {
      assert.equal(
        triggerValueCalcBlobDownload(blob, 'rate-tco-smartphones-24m.csv'),
        false
      );
    });

    let createCalledWithoutRevoke = false;
    await withMockedGlobal(
      'URL',
      {
        value: {
          createObjectURL: () => {
            createCalledWithoutRevoke = true;
            return 'blob:leak';
          },
          revokeObjectURL: undefined,
        },
        writable: true,
      },
      () => {
        assert.equal(
          triggerValueCalcBlobDownload(blob, 'rate-tco-smartphones-24m.csv', {
            document: mockDoc,
          }),
          false
        );
      }
    );
    assert.equal(createCalledWithoutRevoke, false);

    await withMockedGlobal(
      'URL',
      {
        get() {
          throw new DOMException('URL restricted', 'SecurityError');
        },
      },
      () => {
        assert.equal(
          triggerValueCalcBlobDownload(blob, 'rate-tco-smartphones-24m.csv', {
            document: mockDoc,
          }),
          false
        );
      }
    );

    assert.equal(
      triggerValueCalcBlobDownload(blob, '   ', {
        document: mockDoc,
        createObjectURL: () => 'blob:blank',
        revokeObjectURL: () => {},
      }),
      false
    );
  });
});

describe('ProductValueCalculator Wave 162 static preservation & hygiene guards (DOS/Rate#5558)', () => {
  it('contains zero raw Number(...) coercions, zero em/en-dashes, unmount cleanup, and zero domain-shell imports', () => {
    const src = readFileSync(COMPONENT_PATH, 'utf8');
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');

    assert.doesNotMatch(
      codeOnly,
      /(?<![.\w])Number\s*\(/,
      'ProductValueCalculator.tsx must not use raw Number(...) coercion'
    );
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      'ProductValueCalculator.tsx must contain zero em/en-dashes'
    );
    assert.equal(
      src.includes('@/lib/rate-domain-shell') ||
        src.includes("from '@/lib/rate-domain'"),
      false,
      'ProductValueCalculator.tsx must not import rate-domain-shell or rate-domain'
    );
    assert.ok(
      src.includes('objectUrlRevokerRef.current?.flushAll()'),
      'ProductValueCalculator.tsx must flush deferred object URL timers on unmount'
    );
  });
});
