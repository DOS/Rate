import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
  buildMerchantDirectoryHistoryUrl,
  hasMerchantDirectoryUrlParams,
  isDefaultMerchantDirectoryUrlState,
  mergeMerchantDirectorySearchParams,
  parseMerchantDirectoryUrlState,
  syncMerchantDirectoryHistory,
  type MerchantDirectoryHistoryLike,
  type MerchantDirectoryLocationLike,
  type MerchantDirectoryUrlState,
  type ParseMerchantDirectoryUrlOptions,
} from '@/lib/merchant-directory-url';
import {
  buildComboTruthCardFilename,
  buildWatchlistComboHref,
  isValidComboSlugToken,
  sanitizeSlugFileToken,
} from '@/lib/combo-cart-links';
import {
  buildKeySpecLine,
  peerPriceDelta,
  rankRelatedCompetitors,
} from '@/lib/product-competitors';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

class FakeRecord {
  query = 'Apple';
  platform = 'shopee';
  officialOnly = true;
  verifiedSafeOnly = true;
  riskTier = 'safe';
  seedingTier = 'low';
  sortBy = 'followers_desc';
  validPlatforms = ['shopee'];
  minItems = 1;
  maxItems = 1;
  slug = 'fake-phone';
  min_price = 15_000_000;
  key_specs = { chip: 'Fake SoC', ram: '16GB' };
  ram_gb = 16;
}

class HostLocation {
  #pathname: string;
  #search: string;
  #hash: string;
  constructor(pathname: string, search: string, hash: string) {
    this.#pathname = pathname;
    this.#search = search;
    this.#hash = hash;
  }
  get pathname() {
    return this.#pathname;
  }
  get search() {
    return this.#search;
  }
  get hash() {
    return this.#hash;
  }
}

class HostHistory {
  #state: unknown;
  calls: Array<{ state: unknown; url: string | URL | null | undefined }> = [];
  constructor(state: unknown) {
    this.#state = state;
  }
  get state() {
    return this.#state;
  }
  replaceState(data: unknown, _unused: string, url?: string | URL | null) {
    this.calls.push({ state: data, url });
  }
}

describe('merchant-directory-url, combo-cart-links, and product-competitors guards (DOS/Rate#3079)', () => {
  it('keeps all 3 modules client-safe with zero node:* imports, em/en-dashes, or /10 displays', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const file of [
      '../merchant-directory-url.ts',
      '../combo-cart-links.ts',
      '../product-competitors.ts',
    ]) {
      const src = readFileSync(path.resolve(dir, file), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${file} must not import node:*`);
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&mdash;|&ndash;/,
        `${file} must not contain em/en-dashes`
      );
      assert.doesNotMatch(src, /\/10\b/, `${file} must not emit /10 ratings`);
    }
  });

  describe('merchant-directory-url guards', () => {
    it('rejects non-plain records and revoked Proxies while preserving native URLSearchParams and Set', () => {
      const revObj = Proxy.revocable({}, {});
      revObj.revoke();
      const revArr = Proxy.revocable([], {});
      revArr.revoke();
      const revParams = Proxy.revocable(
        new URLSearchParams('platform=shopee'),
        {}
      );
      revParams.revoke();
      const revSet = Proxy.revocable(new Set(['shopee']), {});
      revSet.revoke();

      const dateObj = Object.assign(new Date(), {
        platform: 'shopee',
        verifiedSafeOnly: true,
      });
      const mapObj = Object.assign(new Map(), {
        platform: 'shopee',
        verifiedSafeOnly: true,
      });
      const setObj = Object.assign(new Set(['shopee']), {
        platform: 'shopee',
        verifiedSafeOnly: true,
      });
      const classObj = new FakeRecord();
      const arrObj = Object.assign(['shopee'], {
        platform: 'shopee',
        verifiedSafeOnly: true,
      });

      const badInputs: unknown[] = [
        null,
        undefined,
        123,
        dateObj,
        mapObj,
        setObj,
        classObj,
        arrObj,
        revObj.proxy,
        revArr.proxy,
        revParams.proxy,
        revSet.proxy,
      ];

      for (const bad of badInputs) {
        assert.deepEqual(
          parseMerchantDirectoryUrlState(bad as string),
          DEFAULT_MERCHANT_DIRECTORY_URL_STATE
        );
        assert.equal(hasMerchantDirectoryUrlParams(bad as string), false);
        assert.equal(
          isDefaultMerchantDirectoryUrlState(bad as MerchantDirectoryUrlState),
          true
        );
        assert.equal(
          mergeMerchantDirectorySearchParams(
            bad as string,
            bad as MerchantDirectoryUrlState
          ).toString(),
          ''
        );
        assert.equal(
          buildMerchantDirectoryHistoryUrl(
            bad as MerchantDirectoryLocationLike,
            bad as MerchantDirectoryUrlState
          ),
          '/merchants'
        );
        assert.equal(
          syncMerchantDirectoryHistory(
            bad as MerchantDirectoryLocationLike,
            bad as MerchantDirectoryHistoryLike,
            bad as MerchantDirectoryUrlState
          ),
          false
        );
        // Non-plain options are ignored cleanly.
        assert.equal(
          parseMerchantDirectoryUrlState(
            '?platform=shopee',
            bad as ParseMerchantDirectoryUrlOptions
          ).platform,
          'shopee'
        );
        // Invalid validPlatforms fails closed for non-default platforms.
        if (bad !== undefined && bad !== setObj && bad !== arrObj) {
          assert.equal(
            parseMerchantDirectoryUrlState('?platform=shopee', {
              validPlatforms: bad as readonly string[],
            }).platform,
            'all'
          );
        }
      }

      // Legitimate URLSearchParams with shadowed toString and Set with shadowed has still work.
      const shadowedParams = new URLSearchParams(
        'platform=shopee&verifiedSafe=1&utm_source=test'
      );
      defineRaw(shadowedParams, 'toString', {
        value: () => {
          throw new Error('shadowed toString');
        },
        configurable: true,
      });
      assert.equal(
        parseMerchantDirectoryUrlState(shadowedParams).platform,
        'shopee'
      );
      assert.equal(
        parseMerchantDirectoryUrlState(shadowedParams).verifiedSafeOnly,
        true
      );
      assert.equal(hasMerchantDirectoryUrlParams(shadowedParams), true);
      assert.equal(
        mergeMerchantDirectorySearchParams(
          shadowedParams,
          DEFAULT_MERCHANT_DIRECTORY_URL_STATE
        ).get('utm_source'),
        'test'
      );

      const shadowedSet = new Set(['shopee', 'lazada']);
      defineRaw(shadowedSet, 'has', {
        value: () => {
          throw new Error('shadowed has');
        },
        configurable: true,
      });
      assert.equal(
        parseMerchantDirectoryUrlState('?platform=lazada', {
          validPlatforms: shadowedSet,
        }).platform,
        'lazada'
      );

      // Host-like Location and History objects (prototype getters/methods) continue to work.
      const hostLoc = new HostLocation(
        '/merchants',
        '?utm_source=ref&platform=shopee',
        '#list'
      );
      const hostHist = new HostHistory({ key: 'host-state' });
      assert.equal(
        syncMerchantDirectoryHistory(
          hostLoc,
          hostHist,
          DEFAULT_MERCHANT_DIRECTORY_URL_STATE
        ),
        true
      );
      assert.deepEqual(hostHist.calls, [
        { state: { key: 'host-state' }, url: '/merchants?utm_source=ref#list' },
      ]);
    });

    it('handles sparse huge validPlatforms arrays, throwing getters, and prototype pollution', () => {
      const sparsePlatforms = new Array<string>(1_000_000);
      defineRaw(sparsePlatforms, '1', {
        enumerable: true,
        get() {
          throw new Error('boom slot');
        },
      });
      sparsePlatforms[500_000] = 'lazada';

      const t0 = Date.now();
      const parsed = parseMerchantDirectoryUrlState('?platform=lazada', {
        validPlatforms: sparsePlatforms,
      });
      assert.equal(parsed.platform, 'lazada');
      assert.ok(
        Date.now() - t0 < 2_000,
        'sparse validPlatforms scan must be fast'
      );

      const throwingState = {} as MerchantDirectoryUrlState;
      for (const key of [
        'query',
        'platform',
        'officialOnly',
        'verifiedSafeOnly',
        'riskTier',
        'seedingTier',
        'sortBy',
      ]) {
        defineRaw(throwingState, key, {
          enumerable: true,
          get() {
            throw new Error(`boom:${key}`);
          },
        });
      }
      assert.equal(isDefaultMerchantDirectoryUrlState(throwingState), true);
      assert.equal(
        mergeMerchantDirectorySearchParams(
          '?utm_source=x',
          throwingState
        ).toString(),
        'utm_source=x'
      );

      const throwingHistory: MerchantDirectoryHistoryLike = {
        state: null,
        replaceState() {
          throw new Error('SecurityError');
        },
      };
      assert.equal(
        syncMerchantDirectoryHistory(
          { pathname: '/merchants', search: '?platform=shopee', hash: '' },
          throwingHistory,
          DEFAULT_MERCHANT_DIRECTORY_URL_STATE
        ),
        false
      );

      const pollutedGet = () => 'polluted';
      const pollutedSet = () => {};
      const arrayProtoGet = () => 'shopee';
      const arrayProtoSet = () => {
        throw new Error('Array.prototype[0] setter triggered');
      };

      defineRaw(Object.prototype, 'platform', {
        value: 'shopee',
        configurable: true,
      });
      defineRaw(Object.prototype, 'verifiedSafeOnly', {
        value: true,
        configurable: true,
      });
      defineRaw(Object.prototype, 'get', {
        value: pollutedGet,
        configurable: true,
      });
      defineRaw(Object.prototype, 'set', {
        value: pollutedSet,
        configurable: true,
      });
      defineRaw(Array.prototype, '0', {
        get: arrayProtoGet,
        set: arrayProtoSet,
        configurable: true,
      });
      try {
        assert.equal(
          isDefaultMerchantDirectoryUrlState({} as MerchantDirectoryUrlState),
          true
        );
        assert.equal(
          parseMerchantDirectoryUrlState('?platform=shopee', {
            validPlatforms: new Array<string>(3),
          }).platform,
          'all'
        );
        assert.equal(hasMerchantDirectoryUrlParams('?platform=shopee'), true);
      } finally {
        delete (Array.prototype as unknown as Record<string, unknown>)['0'];
      }
      try {
        assert.equal(
          mergeMerchantDirectorySearchParams(
            '?__proto__=evil&constructor=bad&utm_source=ok',
            {
              ...DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
              platform: 'lazada',
              verifiedSafeOnly: true,
            }
          ).toString(),
          'utm_source=ok&platform=lazada&verifiedSafe=true'
        );
      } finally {
        delete (Object.prototype as Record<string, unknown>).platform;
        delete (Object.prototype as Record<string, unknown>).verifiedSafeOnly;
        delete (Object.prototype as Record<string, unknown>).get;
        delete (Object.prototype as Record<string, unknown>).set;
      }
    });

    it('strips lone UTF-16 surrogates and clips emoji queries without splitting surrogate pairs', () => {
      const emojiQuery = `${'a'.repeat(159)}🔥tail`;
      const parsed = parseMerchantDirectoryUrlState(
        `?q=Apple\uD800Store\uDC00&platform=shopee\uD800&verifiedSafe=true\uDC00`
      );
      assert.equal(parsed.query, 'AppleStore');
      assert.equal(HAS_LONE_SURROGATE_RE.test(parsed.query), false);
      assert.equal(parsed.platform, 'all');
      assert.equal(parsed.verifiedSafeOnly, false);

      const clipped = parseMerchantDirectoryUrlState(
        new URLSearchParams({ q: emojiQuery })
      );
      assert.equal(HAS_LONE_SURROGATE_RE.test(clipped.query), false);
      assert.equal(clipped.query.length, 159);

      assert.equal(
        buildMerchantDirectoryHistoryUrl(
          {
            pathname: '/merchants\uD800',
            search: '?utm_source=ok',
            hash: '#sec\uDC00',
          },
          DEFAULT_MERCHANT_DIRECTORY_URL_STATE
        ),
        '/merchants?utm_source=ok'
      );
    });
  });

  describe('combo-cart-links guards', () => {
    it('guards buildWatchlistComboHref against non-plain options, revoked Proxies, sparse huge arrays, and prototype pollution', () => {
      const revArr = Proxy.revocable(['iphone-16', 'airpods-pro'], {});
      revArr.revoke();
      const revObj = Proxy.revocable({ minItems: 1, maxItems: 3 }, {});
      revObj.revoke();

      assert.equal(buildWatchlistComboHref(revArr.proxy as string[]), null);
      assert.equal(
        buildWatchlistComboHref(new Date() as unknown as string[]),
        null
      );

      // Non-plain options fall back to defaults (minItems=2, maxItems=5).
      for (const badOpt of [
        new Date(),
        new Map(),
        new Set(),
        new FakeRecord(),
        revObj.proxy,
      ]) {
        assert.equal(
          buildWatchlistComboHref(
            ['iphone-16'],
            badOpt as { minItems?: number; maxItems?: number }
          ),
          null
        );
        assert.equal(
          buildWatchlistComboHref(
            ['iphone-16', 'airpods-pro'],
            badOpt as { minItems?: number; maxItems?: number }
          ),
          '/watchlist?items=iphone-16,airpods-pro'
        );
      }

      // Non-finite and -0 options fall back safely.
      assert.equal(
        buildWatchlistComboHref(['iphone-16', 'airpods-pro'], {
          minItems: Number.NaN,
          maxItems: Number.POSITIVE_INFINITY,
        }),
        '/watchlist?items=iphone-16,airpods-pro'
      );
      assert.equal(
        buildWatchlistComboHref(['iphone-16'], {
          minItems: -0,
          maxItems: -5,
        }),
        null
      );

      // Sparse huge array with throwing slot getter and lone surrogate tokens.
      const sparseSlugs = new Array<string>(1_000_000);
      defineRaw(sparseSlugs, '2', {
        enumerable: true,
        get() {
          throw new Error('boom slug slot');
        },
      });
      sparseSlugs[100_000] = 'iphone-16\uD800';
      sparseSlugs[200_000] = 'iphone-16';
      sparseSlugs[900_000] = 'airpods-pro';

      const t0 = Date.now();
      assert.equal(
        buildWatchlistComboHref(sparseSlugs),
        '/watchlist?items=iphone-16,airpods-pro'
      );
      assert.ok(Date.now() - t0 < 2_000, 'sparse slugs scan must be fast');

      assert.equal(isValidComboSlugToken('iphone-16\uD800'), false);
      assert.equal(isValidComboSlugToken('__proto__'), false);
      assert.equal(isValidComboSlugToken('constructor'), false);

      defineRaw(Object.prototype, 'minItems', {
        value: 1,
        configurable: true,
      });
      defineRaw(Object.prototype, 'maxItems', {
        value: 1,
        configurable: true,
      });
      defineRaw(Array.prototype, '0', {
        get() {
          return 'polluted-slug';
        },
        set() {
          throw new Error('Array.prototype[0] setter triggered');
        },
        configurable: true,
      });
      try {
        assert.equal(buildWatchlistComboHref(['iphone-16'], {}), null);
        assert.equal(
          buildWatchlistComboHref(['iphone-16', 'airpods-pro'], {}),
          '/watchlist?items=iphone-16,airpods-pro'
        );
        assert.equal(buildWatchlistComboHref(new Array<string>(5)), null);
      } finally {
        delete (Object.prototype as Record<string, unknown>).minItems;
        delete (Object.prototype as Record<string, unknown>).maxItems;
        delete (Array.prototype as unknown as Record<string, unknown>)['0'];
      }
    });

    it('hardens sanitizeSlugFileToken and buildComboTruthCardFilename against non-finite bounds, lone surrogates, and sparse/revoked arrays', () => {
      assert.equal(
        sanitizeSlugFileToken('iPhone\uD800 16\uDC00', 'combo', Number.NaN),
        'iphone-16'
      );
      assert.equal(
        sanitizeSlugFileToken('iPhone 16', 'combo', Number.POSITIVE_INFINITY),
        'iphone-16'
      );
      assert.equal(sanitizeSlugFileToken('iPhone 16', 'combo', 0), 'combo');
      assert.equal(sanitizeSlugFileToken('iPhone 16', 'combo', -0), 'combo');
      assert.equal(sanitizeSlugFileToken('iPhone 16', 'combo', -10), 'combo');
      assert.equal(
        sanitizeSlugFileToken(null, 'safe\uD800fallback'),
        'safefallback'
      );
      assert.equal(
        sanitizeSlugFileToken(null, 123 as unknown as string),
        'combo'
      );

      const revArr = Proxy.revocable(['iphone-16'], {});
      revArr.revoke();
      assert.equal(
        buildComboTruthCardFilename(revArr.proxy as string[]),
        'rate-truth-card-combo-4x5.png'
      );
      assert.equal(
        buildComboTruthCardFilename(null as unknown as string[], 'og'),
        'rate-truth-card-combo.png'
      );

      const sparseNames = new Array<string>(1_000_000);
      defineRaw(sparseNames, '0', {
        enumerable: true,
        get() {
          throw new Error('boom slot');
        },
      });
      sparseNames[400_000] = 'iphone-16\uD800';
      sparseNames[800_000] = 'airpods-pro';

      const t0 = Date.now();
      assert.equal(
        buildComboTruthCardFilename(sparseNames, 'social'),
        'rate-truth-card-combo-iphone-16-airpods-pro-4x5.png'
      );
      assert.ok(Date.now() - t0 < 2_000, 'sparse filename scan must be fast');
    });
  });

  describe('product-competitors guards', () => {
    it('rejects non-plain records, revoked Proxies, sparse huge arrays, throwing getters, and prototype pollution', () => {
      const revArr = Proxy.revocable([], {});
      revArr.revoke();
      const revObj = Proxy.revocable(
        { slug: 'pixel-9', min_price: 20_000_000 },
        {}
      );
      revObj.revoke();

      assert.deepEqual(
        rankRelatedCompetitors(revArr.proxy as never, 'self', 20_000_000),
        []
      );
      assert.equal(buildKeySpecLine(revObj.proxy as never), '');

      const badRecords: unknown[] = [
        null,
        undefined,
        new Date(),
        new Map(),
        new Set(),
        new FakeRecord(),
        revObj.proxy,
      ];
      for (const bad of badRecords) {
        assert.equal(buildKeySpecLine(bad as never), '');
      }

      // Sparse huge array with non-plain items, throwing getters, unsafe slugs, and valid peers.
      const throwingPeer: Record<string, unknown> = {};
      defineRaw(throwingPeer, 'slug', {
        enumerable: true,
        get() {
          throw new Error('boom slug');
        },
      });
      const throwingPricePeer: Record<string, unknown> = {
        slug: 'galaxy-s25',
      };
      defineRaw(throwingPricePeer, 'min_price', {
        enumerable: true,
        get() {
          throw new Error('boom price');
        },
      });

      const sparsePeers = new Array<unknown>(1_000_000);
      defineRaw(sparsePeers, '1', {
        enumerable: true,
        get() {
          throw new Error('boom array slot');
        },
      });
      sparsePeers[10] = new FakeRecord();
      sparsePeers[20] = Object.assign(new Date(), {
        slug: 'date-phone',
        min_price: 20_000_000,
      });
      sparsePeers[30] = { slug: 'constructor', min_price: 20_000_000 };
      sparsePeers[40] = { slug: 'prototype', min_price: 20_000_000 };
      sparsePeers[50] = { slug: 'bad\uD800slug', min_price: 20_000_000 };
      sparsePeers[60] = throwingPeer;
      sparsePeers[70] = throwingPricePeer;
      sparsePeers[500_000] = { slug: 'xiaomi-15', min_price: 21_000_000 };
      sparsePeers[900_000] = { slug: 'pixel-9', min_price: 19_500_000 };

      const t0 = Date.now();
      const ranked = rankRelatedCompetitors(
        sparsePeers as never,
        'self',
        20_000_000,
        5
      );
      assert.ok(Date.now() - t0 < 2_000, 'sparse peers scan must be fast');
      assert.deepEqual(
        ranked.map((p) => p.slug),
        ['pixel-9', 'xiaomi-15', 'galaxy-s25']
      );

      // Non-finite and -0 limit/price bounds.
      assert.deepEqual(
        rankRelatedCompetitors(
          [{ slug: 'pixel-9', min_price: 20_000_000 }] as never,
          'self',
          Number.NaN,
          -0
        ),
        []
      );
      assert.equal(
        rankRelatedCompetitors(
          [{ slug: 'pixel-9', min_price: 20_000_000 }] as never,
          'self',
          Number.POSITIVE_INFINITY,
          Number.NaN
        ).length,
        1
      );

      // peerPriceDelta handles non-finite, -0, hex/octal/binary, and lone surrogates.
      assert.equal(Object.is(peerPriceDelta(-0, 10_000_000), 0), true);
      assert.equal(Object.is(peerPriceDelta(10_000_000, 10_000_000), 0), true);
      assert.equal(peerPriceDelta(Number.POSITIVE_INFINITY, 10_000_000), 0);
      assert.equal(peerPriceDelta('0x100' as unknown as number, 10_000_000), 0);
      assert.equal(
        peerPriceDelta('1000000\uD800' as unknown as number, 10_000_000),
        0
      );

      // Prototype pollution (Object.prototype.get/set/slug + Array.prototype[0] setter).
      const pollutedGet = () => 'polluted';
      const pollutedSet = () => {};
      const arrayProtoGet = () => ({
        slug: 'array-proto-peer',
        min_price: 20_000_000,
      });
      const arrayProtoSet = () => {
        throw new Error('Array.prototype[0] setter triggered');
      };

      defineRaw(Object.prototype, 'slug', {
        value: 'polluted-slug',
        configurable: true,
      });
      defineRaw(Object.prototype, 'min_price', {
        value: 20_000_000,
        configurable: true,
      });
      defineRaw(Object.prototype, 'chip', {
        value: 'Polluted SoC',
        configurable: true,
      });
      defineRaw(Object.prototype, 'get', {
        value: pollutedGet,
        configurable: true,
      });
      defineRaw(Object.prototype, 'set', {
        value: pollutedSet,
        configurable: true,
      });
      defineRaw(Array.prototype, '0', {
        get: arrayProtoGet,
        set: arrayProtoSet,
        configurable: true,
      });
      try {
        assert.deepEqual(
          rankRelatedCompetitors(
            [{}, { slug: 'valid-peer', min_price: 18_000_000 }] as never,
            'self',
            20_000_000
          ).map((p) => p.slug),
          ['valid-peer']
        );
        assert.deepEqual(
          rankRelatedCompetitors(new Array(3) as never, 'self', 20_000_000),
          []
        );
        assert.equal(
          buildKeySpecLine({
            key_specs: {},
            specifications: {},
            ram_gb: null,
            storage_gb: null,
            battery_mah: null,
          } as never),
          ''
        );
      } finally {
        delete (Object.prototype as Record<string, unknown>).slug;
        delete (Object.prototype as Record<string, unknown>).min_price;
        delete (Object.prototype as Record<string, unknown>).chip;
        delete (Object.prototype as Record<string, unknown>).get;
        delete (Object.prototype as Record<string, unknown>).set;
        delete (Array.prototype as unknown as Record<string, unknown>)['0'];
      }
    });

    it('sanitizes lone UTF-16 surrogates, emoji clipping, and non-finite specs in buildKeySpecLine', () => {
      const emojiChip = `${'A'.repeat(79)}🔥Z`;
      const line = buildKeySpecLine(
        {
          key_specs: {
            chip: emojiChip,
            ram: '12GB\uD800',
            storage: '256GB\uDC00',
            battery: '5000 mAh',
          },
          specifications: {},
          ram_gb: Number.NaN,
          storage_gb: Number.POSITIVE_INFINITY,
          battery_mah: -0,
        } as never,
        'smartphones\uD800'
      );
      assert.equal(HAS_LONE_SURROGATE_RE.test(line), false);
      assert.equal(line, `${'A'.repeat(79)} • 12GB • 256GB • 5000 mAh`);

      // Non-finite top-level numeric specs never emit NaN or Infinity.
      assert.equal(
        buildKeySpecLine({
          key_specs: {},
          specifications: {},
          ram_gb: Number.NaN,
          storage_gb: Number.POSITIVE_INFINITY,
          battery_mah: -5000,
        } as never),
        ''
      );
    });
  });
});
