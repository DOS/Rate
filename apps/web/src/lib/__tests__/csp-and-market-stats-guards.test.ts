import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  MAX_CSP_BATCH_ENTRIES,
  parseCspViolations,
  parsePositiveSafeLine,
  sanitizeCspShortUrl,
} from '@/lib/csp-report-parser';
import {
  freshMarketStats,
  isOfferCurrent,
  isOfferStale,
  isOfferUnavailable,
  productMarketStats,
  toOfferAvailability,
  type OfferFreshnessInput,
  type ProductMarketStats,
} from '@/lib/product-market-stats';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-06T00:00:00Z');
const daysAgo = (n: number) => new Date(NOW - n * DAY_MS).toISOString();

function defineRaw(
  target: object,
  key: PropertyKey,
  props: Record<string, unknown>
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(props)) {
    desc[k] = v;
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class FakeCspPayload {
  type = 'csp-violation';
  body = {
    effectiveDirective: 'script-src',
    documentURL: 'https://rate.vn/class',
  };
  'csp-report' = {
    'effective-directive': 'script-src',
    'document-uri': 'https://rate.vn/class',
  };
  effectiveDirective = 'script-src';
  'effective-directive' = 'script-src';
  documentURL = 'https://rate.vn/class';
  'document-uri' = 'https://rate.vn/class';
}

class FakeMarketRecord {
  min_price = 1_000_000;
  max_price = 2_000_000;
  merchant_count = 3;
  minPrice = 1_000_000;
  maxPrice = 2_000_000;
  sellerCount = 3;
  availability = 'out_of_stock' as const;
  platform = 'shopee';
  observed_at = daysAgo(20);
  price_current = 1_500_000;
  id = 'class-merchant';
}

describe('csp-report-parser hardening guards (DOS/Rate#3052)', () => {
  it('rejects non-plain records (Date, Map, Set, RegExp, Error, class instances, revoked Proxies)', () => {
    const revArr = Proxy.revocable([], {});
    revArr.revoke();
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();

    const dateObj = Object.assign(new Date(), {
      type: 'csp-violation',
      body: { effectiveDirective: 'script-src' },
      'csp-report': { 'effective-directive': 'script-src' },
      effectiveDirective: 'script-src',
      'effective-directive': 'script-src',
    });
    const mapObj = Object.assign(new Map(), {
      type: 'csp-violation',
      body: { effectiveDirective: 'script-src' },
      'csp-report': { 'effective-directive': 'script-src' },
    });
    const setObj = Object.assign(new Set(), {
      type: 'csp-violation',
      body: { effectiveDirective: 'script-src' },
      'csp-report': { 'effective-directive': 'script-src' },
    });
    const regexObj = Object.assign(/csp/, {
      type: 'csp-violation',
      body: { effectiveDirective: 'script-src' },
      'csp-report': { 'effective-directive': 'script-src' },
    });
    const errObj = Object.assign(new Error('boom'), {
      type: 'csp-violation',
      body: { effectiveDirective: 'script-src' },
      'csp-report': { 'effective-directive': 'script-src' },
    });
    const classObj = new FakeCspPayload();

    const nonPlain = [
      dateObj,
      mapObj,
      setObj,
      regexObj,
      errObj,
      classObj,
      revObj.proxy,
      revArr.proxy,
    ];

    for (const bad of nonPlain) {
      assert.deepEqual(parseCspViolations(bad), []);
      assert.deepEqual(parseCspViolations([bad]), []);
      assert.deepEqual(
        parseCspViolations([{ type: 'csp-violation', body: bad }]),
        []
      );
      assert.deepEqual(parseCspViolations({ 'csp-report': bad }), []);
    }
  });

  it('survives throwing getters on entries, bodies, legacy reports, and array slots', () => {
    const throwingEntry: Record<string, unknown> = {};
    Object.defineProperty(throwingEntry, 'type', {
      enumerable: true,
      get() {
        throw new Error('type boom');
      },
    });

    const throwingBody: Record<string, unknown> = {
      violatedDirective: 'img-src',
      documentURL: 'https://rate.vn/ok',
    };
    Object.defineProperty(throwingBody, 'effectiveDirective', {
      enumerable: true,
      get() {
        throw new Error('directive boom');
      },
    });
    Object.defineProperty(throwingBody, 'lineNumber', {
      enumerable: true,
      get() {
        throw new Error('line boom');
      },
    });

    const arr: unknown[] = [];
    Object.defineProperty(arr, 0, {
      enumerable: true,
      get() {
        throw new Error('slot boom');
      },
    });
    arr[1] = throwingEntry;
    arr[2] = { type: 'csp-violation', body: throwingBody };

    const result = parseCspViolations(arr);
    assert.deepEqual(result, [
      {
        directive: 'img-src',
        page: 'https://rate.vn/ok',
        blocked: undefined,
        source: undefined,
        line: undefined,
      },
    ]);

    const throwingLegacy: Record<string, unknown> = {};
    Object.defineProperty(throwingLegacy, 'csp-report', {
      enumerable: true,
      get() {
        throw new Error('legacy boom');
      },
    });
    assert.deepEqual(parseCspViolations(throwingLegacy), []);
  });

  it('handles sparse/huge arrays without hanging and ignores Array.prototype pollution', () => {
    const hugeEmpty = new Array(10_000_000);
    assert.deepEqual(parseCspViolations(hugeEmpty), []);

    const sparse: unknown[] = [];
    sparse[1_000_000] = {
      type: 'csp-violation',
      body: {
        effectiveDirective: 'script-src',
        documentURL: 'https://rate.vn/sparse',
        lineNumber: 7,
      },
    };
    (sparse as unknown as Record<string, unknown>).extra = {
      type: 'csp-violation',
      body: { effectiveDirective: 'style-src' },
    };

    const origProto0 = Object.getOwnPropertyDescriptor(Array.prototype, 0);
    Object.defineProperty(Array.prototype, 0, {
      configurable: true,
      enumerable: true,
      get() {
        return {
          type: 'csp-violation',
          body: { effectiveDirective: 'polluted-src' },
        };
      },
      set() {
        throw new Error('Array.prototype[0] setter triggered');
      },
    });
    try {
      const parsed = parseCspViolations(sparse);
      assert.deepEqual(parsed, [
        {
          directive: 'script-src',
          page: 'https://rate.vn/sparse',
          blocked: undefined,
          source: undefined,
          line: 7,
        },
      ]);
      // Legacy single-element return also immune to Array.prototype[0] setter.
      const legacy = parseCspViolations({
        'csp-report': {
          'effective-directive': 'frame-src',
          'document-uri': 'https://rate.vn/legacy',
        },
      });
      assert.equal(legacy.length, 1);
      assert.equal(legacy[0]!.directive, 'frame-src');
    } finally {
      if (origProto0) {
        Object.defineProperty(Array.prototype, 0, origProto0);
      } else {
        delete (Array.prototype as unknown as Record<number, unknown>)[0];
      }
    }
  });

  it('survives Object.prototype get/set descriptor pollution and enforces MAX_CSP_BATCH_ENTRIES', () => {
    const origGet = Object.getOwnPropertyDescriptor(Object.prototype, 'get');
    const origSet = Object.getOwnPropertyDescriptor(Object.prototype, 'set');
    try {
      defineRaw(Object.prototype, 'get', {
        configurable: true,
        value() {
          return 'polluted';
        },
      });
      defineRaw(Object.prototype, 'set', {
        configurable: true,
        value() {
          throw new Error('Object.prototype.set trap');
        },
      });
      const batch = Array.from(
        { length: MAX_CSP_BATCH_ENTRIES + 5 },
        (_, i) => ({
          type: 'csp-violation',
          body: {
            effectiveDirective: 'script-src',
            documentURL: `https://rate.vn/item/${i}`,
            lineNumber: i + 1,
          },
        })
      );
      const parsed = parseCspViolations(batch);
      assert.equal(parsed.length, MAX_CSP_BATCH_ENTRIES);
      assert.equal(parsed[0]!.line, 1);
      assert.equal(
        parsed[MAX_CSP_BATCH_ENTRIES - 1]!.line,
        MAX_CSP_BATCH_ENTRIES
      );
    } finally {
      if (origGet) {
        defineRaw(
          Object.prototype,
          'get',
          origGet as unknown as Record<string, unknown>
        );
      } else {
        delete (Object.prototype as Record<string, unknown>).get;
      }
      if (origSet) {
        defineRaw(
          Object.prototype,
          'set',
          origSet as unknown as Record<string, unknown>
        );
      } else {
        delete (Object.prototype as Record<string, unknown>).set;
      }
    }
  });

  it('strips lone UTF-16 surrogates and never splits surrogate pairs on truncation', () => {
    const cleanUrl = sanitizeCspShortUrl('inline\uD800bad\uDC00end');
    assert.equal(cleanUrl, 'inlinebadend');
    assert.equal(HAS_LONE_SURROGATE_RE.test(cleanUrl!), false);

    assert.equal(sanitizeCspShortUrl('\uD800\uD800'), undefined);

    // Surrogate pair sitting across the 40-code-unit boundary must not be split.
    const emojiBoundary = `${'a'.repeat(39)}\u{1F600}tail`;
    const clipped = sanitizeCspShortUrl(emojiBoundary);
    assert.ok(clipped !== undefined);
    assert.equal(clipped.length, 39);
    assert.equal(HAS_LONE_SURROGATE_RE.test(clipped), false);

    // Directive with lone surrogates and surrogate pair across 60-code-unit boundary.
    const parsed = parseCspViolations([
      {
        type: 'csp-violation',
        body: {
          effectiveDirective: '\uD800',
          violatedDirective: `${'a'.repeat(59)}\u{1F600}z`,
          documentURL: 'https://rate.vn/ok\uDC00path',
        },
      },
    ]);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.directive.length, 59);
    assert.equal(HAS_LONE_SURROGATE_RE.test(parsed[0]!.directive), false);
    assert.equal(parsed[0]!.page, 'https://rate.vn/okpath');

    // parsePositiveSafeLine rejects -0, lone surrogates, and non-decimal strings.
    assert.equal(parsePositiveSafeLine(-0), undefined);
    assert.equal(parsePositiveSafeLine('42\uD800'), undefined);
    assert.equal(parsePositiveSafeLine('0x10'), undefined);
  });
});

describe('product-market-stats hardening guards (DOS/Rate#3052)', () => {
  it('rejects non-plain records (Date, Map, Set, RegExp, Error, class instances, revoked Proxies)', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      min_price: 1_000_000,
      max_price: 2_000_000,
      merchant_count: 2,
      availability: 'out_of_stock',
      observed_at: daysAgo(20),
      price_current: 1_000_000,
      id: 'date-m',
    });
    const mapObj = Object.assign(new Map(), {
      min_price: 1_000_000,
      availability: 'discontinued',
      observed_at: daysAgo(20),
    });
    const setObj = Object.assign(new Set(), {
      min_price: 1_000_000,
      availability: 'out_of_stock',
      observed_at: daysAgo(20),
    });
    const regexObj = Object.assign(/rate/, {
      min_price: 1_000_000,
      availability: 'out_of_stock',
    });
    const errObj = Object.assign(new Error('x'), {
      min_price: 1_000_000,
      availability: 'discontinued',
    });
    const classObj = new FakeMarketRecord();

    const nonPlain = [
      dateObj,
      mapObj,
      setObj,
      regexObj,
      errObj,
      classObj,
      revObj.proxy,
      revArr.proxy,
    ];

    for (const bad of nonPlain) {
      assert.deepEqual(productMarketStats(bad as never), {
        minPrice: 0,
        maxPrice: 0,
        sellerCount: 0,
      });
      assert.equal(isOfferUnavailable(bad as never), false);
      assert.equal(isOfferStale(bad as never, NOW), false);
      assert.equal(isOfferCurrent(bad as never, NOW), false);
      assert.deepEqual(freshMarketStats(bad as never, [], NOW), {
        minPrice: 0,
        maxPrice: 0,
        sellerCount: 0,
      });
    }

    const validStored: ProductMarketStats = {
      minPrice: 1_000_000,
      maxPrice: 2_000_000,
      sellerCount: 2,
    };
    assert.equal(
      freshMarketStats(validStored, revArr.proxy as never, NOW),
      validStored
    );
    assert.equal(
      freshMarketStats(validStored, nonPlain as never, NOW),
      validStored
    );
  });

  it('guards against Symbol, throwing valueOf, throwing getters, and non-decimal/non-finite numbers', () => {
    const throwingToPrimitive = {
      [Symbol.toPrimitive]() {
        throw new Error('toPrimitive boom');
      },
    };
    assert.deepEqual(
      productMarketStats({
        min_price: 500_000,
        max_price: throwingToPrimitive,
        merchant_count: Symbol('sellers'),
      }),
      { minPrice: 500_000, maxPrice: 500_000, sellerCount: 1 }
    );
    assert.deepEqual(
      productMarketStats({
        min_price: '0x1000',
        max_price: '0b1010',
        merchant_count: '0o77',
      }),
      { minPrice: 0, maxPrice: 0, sellerCount: 0 }
    );
    assert.deepEqual(
      productMarketStats({
        min_price: -0,
        max_price: Number.POSITIVE_INFINITY,
        merchant_count: Number.NaN,
      }),
      { minPrice: 0, maxPrice: 0, sellerCount: 0 }
    );
    const negZeroStats = productMarketStats({
      min_price: -0,
      max_price: -0,
      merchant_count: -0,
    });
    assert.equal(Object.is(negZeroStats.minPrice, 0), true);
    assert.equal(Object.is(negZeroStats.maxPrice, 0), true);
    assert.equal(Object.is(negZeroStats.sellerCount, 0), true);

    // Lone surrogates in numeric strings, observed_at, platform, merchant.id.
    assert.deepEqual(
      productMarketStats({
        min_price: '500000\uD800',
        max_price: '600000',
        merchant_count: '2\uDC00',
      }),
      { minPrice: 0, maxPrice: 0, sellerCount: 0 }
    );
    assert.equal(
      isOfferStale(
        {
          availability: 'in_stock',
          observed_at: `${daysAgo(20)}\uD800`,
          platform: 'shopee',
        },
        NOW
      ),
      false
    );
    assert.equal(
      isOfferStale(
        {
          availability: 'in_stock',
          observed_at: daysAgo(20),
          platform: 'shopee',
        },
        Number.NaN
      ),
      false
    );

    // Throwing getters on product and offer records.
    const throwingProduct: Record<string, unknown> = {};
    Object.defineProperty(throwingProduct, 'min_price', {
      enumerable: true,
      get() {
        throw new Error('min boom');
      },
    });
    assert.deepEqual(productMarketStats(throwingProduct), {
      minPrice: 0,
      maxPrice: 0,
      sellerCount: 0,
    });

    const throwingOffer: Record<string, unknown> = {};
    Object.defineProperty(throwingOffer, 'availability', {
      enumerable: true,
      get() {
        throw new Error('avail boom');
      },
    });
    assert.equal(
      isOfferUnavailable(throwingOffer as OfferFreshnessInput),
      false
    );
    assert.equal(
      isOfferStale(throwingOffer as OfferFreshnessInput, NOW),
      false
    );
    assert.equal(toOfferAvailability(Symbol('x')), null);
  });

  it('handles sparse/huge arrays and prototype pollution in freshMarketStats', () => {
    const stored: ProductMarketStats = {
      minPrice: 1_000_000,
      maxPrice: 2_000_000,
      sellerCount: 2,
    };

    const sparseOffers: unknown[] = [];
    sparseOffers[1_000_000] = {
      availability: 'in_stock',
      platform: 'shopee',
      observed_at: daysAgo(20),
      price_current: 1_000_000,
      merchant: { id: 'm-stale' },
    };
    sparseOffers[1_000_001] = {
      availability: 'in_stock',
      platform: 'shopee',
      observed_at: daysAgo(1),
      price_current: 1_500_000,
      merchant: { id: 'm-fresh-1' },
    };
    sparseOffers[1_000_002] = {
      availability: 'in_stock',
      platform: 'shopee',
      observed_at: daysAgo(2),
      price_current: 1_800_000,
      merchant: { id: 'bad\uD800id' },
    };

    const origProto0 = Object.getOwnPropertyDescriptor(Array.prototype, 0);
    const origGet = Object.getOwnPropertyDescriptor(Object.prototype, 'get');
    const origSet = Object.getOwnPropertyDescriptor(Object.prototype, 'set');
    try {
      defineRaw(Array.prototype, 0, {
        configurable: true,
        enumerable: true,
        get() {
          return {
            availability: 'in_stock',
            platform: 'shopee',
            observed_at: daysAgo(1),
            price_current: 500_000,
            merchant: { id: 'polluted' },
          };
        },
        set() {
          throw new Error('Array.prototype[0] setter triggered');
        },
      });
      defineRaw(Object.prototype, 'get', {
        configurable: true,
        value() {
          return 'polluted';
        },
      });
      defineRaw(Object.prototype, 'set', {
        configurable: true,
        value() {
          throw new Error('Object.prototype.set trap');
        },
      });

      const stats = freshMarketStats(stored, sparseOffers as never, NOW);
      assert.deepEqual(stats, {
        minPrice: 1_500_000,
        maxPrice: 1_800_000,
        sellerCount: 2,
      });
    } finally {
      if (origGet) {
        defineRaw(
          Object.prototype,
          'get',
          origGet as unknown as Record<string, unknown>
        );
      } else {
        delete (Object.prototype as Record<string, unknown>).get;
      }
      if (origSet) {
        defineRaw(
          Object.prototype,
          'set',
          origSet as unknown as Record<string, unknown>
        );
      } else {
        delete (Object.prototype as Record<string, unknown>).set;
      }
      if (origProto0) {
        defineRaw(
          Array.prototype,
          0,
          origProto0 as unknown as Record<string, unknown>
        );
      } else {
        delete (Array.prototype as unknown as Record<number, unknown>)[0];
      }
    }
  });

  it('ignores inherited Object.prototype properties on product and offer objects', () => {
    const origAvail = Object.getOwnPropertyDescriptor(
      Object.prototype,
      'availability'
    );
    const origMin = Object.getOwnPropertyDescriptor(
      Object.prototype,
      'min_price'
    );
    Object.defineProperty(Object.prototype, 'availability', {
      configurable: true,
      value: 'out_of_stock',
    });
    Object.defineProperty(Object.prototype, 'min_price', {
      configurable: true,
      value: 999_000,
    });
    try {
      assert.equal(isOfferUnavailable({}), false);
      assert.deepEqual(productMarketStats({}), {
        minPrice: 0,
        maxPrice: 0,
        sellerCount: 0,
      });
    } finally {
      if (origAvail) {
        Object.defineProperty(Object.prototype, 'availability', origAvail);
      } else {
        delete (Object.prototype as Record<string, unknown>).availability;
      }
      if (origMin) {
        Object.defineProperty(Object.prototype, 'min_price', origMin);
      } else {
        delete (Object.prototype as Record<string, unknown>).min_price;
      }
    }
  });

  it('keeps both target modules client-safe with zero node:* imports and zero em/en dashes', () => {
    const libDir = path.resolve(import.meta.dirname, '..');
    const dashesRe = /[\u2013\u2014]|&mdash;/;
    for (const file of ['csp-report-parser.ts', 'product-market-stats.ts']) {
      const source = readFileSync(path.join(libDir, file), 'utf8');
      assert.equal(
        /\bfrom\s+['"]node:/.test(source),
        false,
        `${file} must not import node:*`
      );
      assert.equal(
        dashesRe.test(source),
        false,
        `${file} must not contain em/en dashes`
      );
    }
  });
});
