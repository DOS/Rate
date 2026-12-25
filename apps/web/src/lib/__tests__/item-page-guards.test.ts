import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildCanonicalMasterHrefs,
  buildItemProductGroupNode,
  buildPeerCompareHref,
  buildPeerCompareLink,
  buildPeerItemSlugMap,
  canonicalizeMasterRouteHrefs,
  cleanVariantKey,
  freshItemFromStats,
  freshItemGroupStats,
  isPeerItemGroupingDegraded,
  itemFromStats,
  itemVariantLabel,
  resolveCanonicalItemHref,
  resolveCanonicalItemTarget,
  resolveCanonicalPeerSlug,
  resolvePeerCompareToken,
  resolvePeerVersusHref,
  withoutCurrentItemPeers,
  withoutItemSiblings,
  type ItemJsonLdVariant,
  type MasterItemLinkLike,
  type PeerCompareRowInput,
} from '../item-page';
import { createHoleWatch } from './sparse-guard';

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class CustomVariantClass {
  variant_key = '256gb';
  variant_name = 'Class Variant';
  storage_gb = 256;
  min_price = 10_000_000;
  max_price = 12_000_000;
  merchant_count = 3;
}

class CustomPeerClass {
  id = 'p-1';
  slug = 'class-peer';
  item_slug = 'class-item';
}

describe('item-page presentation guards', () => {
  it('guards itemVariantLabel against non-plain inputs, throwing getters, inherited props, and non-finite sizes', () => {
    assert.equal(itemVariantLabel(null as never), '');
    assert.equal(itemVariantLabel(undefined as never), '');
    assert.equal(itemVariantLabel('256gb' as never), '');
    assert.equal(itemVariantLabel(new Date() as never), '');
    assert.equal(itemVariantLabel(new CustomVariantClass() as never), '');

    const { proxy: revoked, revoke } = Proxy.revocable(
      { variant_key: '256gb' },
      {}
    );
    revoke();
    assert.equal(itemVariantLabel(revoked as never), '');

    const inherited = Object.create({
      variant_name: 'Inherited Name',
      storage_gb: 512,
      variant_key: '512gb',
    }) as { variant_key: string };
    assert.equal(itemVariantLabel(inherited), '');

    const throwing = {};
    defineRaw(throwing, 'variant_name', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    defineRaw(throwing, 'storage_gb', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    defineRaw(throwing, 'variant_key', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.equal(itemVariantLabel(throwing as never), '');

    assert.equal(
      itemVariantLabel({
        variant_key: 123 as unknown as string,
        storage_gb: Number.NaN,
      }),
      ''
    );
    assert.equal(
      itemVariantLabel({
        variant_key: '512gb',
        storage_gb: Number.POSITIVE_INFINITY,
      }),
      '512GB'
    );
    assert.equal(
      itemVariantLabel({
        variant_key: '1024gb',
        storage_gb: -128,
      }),
      '1TB'
    );
    const hugeKey = `${'9'.repeat(400)}gb`;
    assert.equal(itemVariantLabel({ variant_key: hugeKey }), hugeKey);
    assert.equal(cleanVariantKey('  256GB  '), '256gb');
  });

  it('guards itemFromStats against sparse arrays, non-finite prices, throwing getters, and >150k items without spread RangeError', () => {
    assert.deepEqual(itemFromStats(null as never), {
      minPrice: 0,
      maxPrice: 0,
      sellerCount: 0,
    });

    const watch = createHoleWatch();
    const sparse = new Array<{
      min_price?: number | null;
      max_price?: number | null;
      merchant_count?: number | null;
    }>(10_000_000);
    sparse[9_999_999] = {
      min_price: 15_000_000,
      max_price: 18_000_000,
      merchant_count: 4,
    };
    const trackedSparse = watch.track(sparse);
    assert.deepEqual(itemFromStats(trackedSparse), {
      minPrice: 15_000_000,
      maxPrice: 18_000_000,
      sellerCount: 4,
    });
    watch.assertNoHoleScan();

    const throwingRow = {};
    defineRaw(throwingRow, 'min_price', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.deepEqual(
      itemFromStats([
        null as never,
        new CustomVariantClass() as never,
        throwingRow as never,
        { min_price: Number.NaN, max_price: 100, merchant_count: 5 },
        {
          min_price: Number.POSITIVE_INFINITY,
          max_price: 200,
          merchant_count: 5,
        },
        { min_price: -500, max_price: 200, merchant_count: 5 },
        { min_price: 0, max_price: 200, merchant_count: 5 },
        {
          min_price: 10_000_000,
          max_price: Number.POSITIVE_INFINITY,
          merchant_count: Number.NaN,
        },
        {
          min_price: 12_000_000,
          max_price: 14_000_000,
          merchant_count: 7.9,
        },
      ]),
      {
        minPrice: 10_000_000,
        maxPrice: 14_000_000,
        sellerCount: 7,
      }
    );

    // Regression test: >150,000 items must not throw RangeError from Math.min/max spread.
    const large: Array<{
      min_price: number;
      max_price: number;
      merchant_count: number;
    }> = [];
    for (let i = 0; i < 160_000; i += 1) {
      large.push({
        min_price: 1_000_000 + i,
        max_price: 2_000_000 + i,
        merchant_count: (i % 9) + 1,
      });
    }
    assert.deepEqual(itemFromStats(large), {
      minPrice: 1_000_000,
      maxPrice: 2_159_999,
      sellerCount: 9,
    });
  });

  it('guards freshItemFromStats and freshItemGroupStats against sparse arrays, bad read callbacks, and non-finite now', async () => {
    assert.deepEqual(freshItemFromStats(null as never, Number.NaN), {
      minPrice: 0,
      maxPrice: 0,
      sellerCount: 0,
    });

    const watch = createHoleWatch();
    const sparseFresh = new Array<{
      product: null;
      offers: never[];
    }>(10_000_000);
    sparseFresh[1234] = {
      product: {
        min_price: 20_000_000,
        max_price: 22_000_000,
        merchant_count: 3,
      } as never,
      offers: [],
    };
    const trackedFresh = watch.track(sparseFresh);
    assert.deepEqual(freshItemFromStats(trackedFresh, Number.NaN), {
      minPrice: 20_000_000,
      maxPrice: 22_000_000,
      sellerCount: 3,
    });

    const sparseGroup = new Array<{
      min_price?: number | null;
      max_price?: number | null;
      merchant_count?: number | null;
    }>(10_000_000);
    sparseGroup[500] = {
      min_price: 11_000_000,
      max_price: 13_000_000,
      merchant_count: 2,
    };
    const trackedGroup = watch.track(sparseGroup);
    assert.deepEqual(
      await freshItemGroupStats(trackedGroup, null as never, Number.NaN),
      {
        minPrice: 11_000_000,
        maxPrice: 13_000_000,
        sellerCount: 2,
      }
    );
    assert.deepEqual(
      await freshItemGroupStats(
        [{ min_price: 9_000_000, max_price: 9_500_000, merchant_count: 1 }],
        async () => {
          throw new Error('upstream failed');
        }
      ),
      {
        minPrice: 9_000_000,
        maxPrice: 9_500_000,
        sellerCount: 1,
      }
    );
    watch.assertNoHoleScan();
  });

  it('guards withoutItemSiblings against non-arrays, sparse arrays, throwing iterables, and malformed peers', () => {
    assert.deepEqual(withoutItemSiblings(null as never, ['a']), []);

    const watch = createHoleWatch();
    const sparsePeers = new Array<{ slug: string }>(10_000_000);
    sparsePeers[42] = { slug: 'keep-me' };
    sparsePeers[99] = { slug: 'skip-me' };
    const sparseSkip = new Array<string>(10_000_000);
    sparseSkip[7] = 'skip-me';
    const result = withoutItemSiblings(
      watch.track(sparsePeers),
      watch.track(sparseSkip)
    );
    assert.deepEqual(result, [{ slug: 'keep-me' }]);
    watch.assertNoHoleScan();

    const throwingIterable = {};
    defineRaw(throwingIterable, Symbol.iterator, {
      get() {
        throw new Error('iterator getter failed');
      },
    });
    assert.deepEqual(
      withoutItemSiblings(
        [{ slug: 'alpha' }],
        throwingIterable as Iterable<string>
      ),
      [{ slug: 'alpha' }]
    );

    const midThrowIterable: Iterable<string> = {
      [Symbol.iterator]() {
        let count = 0;
        return {
          next() {
            if (count === 0) {
              count += 1;
              return { value: 'alpha', done: false };
            }
            throw new Error('next failed');
          },
        };
      },
    };
    assert.deepEqual(
      withoutItemSiblings(
        [{ slug: 'alpha' }, { slug: 'beta' }],
        midThrowIterable
      ),
      [{ slug: 'beta' }]
    );

    const throwingPeer = {};
    defineRaw(throwingPeer, 'slug', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.deepEqual(
      withoutItemSiblings(
        [
          null as never,
          new CustomPeerClass() as never,
          throwingPeer as never,
          { slug: 'ok' },
        ],
        123 as never
      ),
      [{ slug: 'ok' }]
    );
  });

  it('guards canonical peer slug, peer filtering, item slug map, and versus/compare helpers', () => {
    assert.equal(resolveCanonicalPeerSlug(null as never), '');
    assert.equal(resolveCanonicalPeerSlug(new CustomPeerClass() as never), '');
    assert.equal(
      resolveCanonicalPeerSlug({
        slug: '__proto__',
        item_slug: 'constructor',
      }),
      ''
    );

    const watch = createHoleWatch();
    const sparsePeers = new Array<{
      id?: string;
      slug: string;
      item_slug?: string;
      item_variants?: readonly { id: string }[];
    }>(10_000_000);
    const sparseVariants = new Array<{ id: string }>(10_000_000);
    sparseVariants[5] = { id: 'rival-var-1' };
    sparsePeers[10] = {
      id: 'self-id',
      slug: 'self-slug',
      item_slug: 'self-item',
    };
    sparsePeers[20] = {
      id: 'rival-id',
      slug: 'rival-slug',
      item_slug: 'rival-item',
      item_variants: watch.track(sparseVariants),
    };
    const filtered = withoutCurrentItemPeers(watch.track(sparsePeers), {
      productId: 'self-id',
      productSlug: 'self-slug',
      siblingSlugs: watch.track(new Array<string>(10_000_000)),
      siblingIds: watch.track(new Array<string>(10_000_000)),
    });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]!.slug, 'rival-slug');

    const map = buildPeerItemSlugMap(
      { slug: '__proto__', itemSlug: 'safe-a' },
      watch.track(sparsePeers)
    );
    assert.ok(map !== null);
    assert.equal(Object.getPrototypeOf(map), null);
    assert.equal(map!['rival-slug'], 'rival-item');
    assert.equal(map!['__proto__'], 'safe-a');

    assert.equal(isPeerItemGroupingDegraded(null as never), false);
    const degradedInherited = Object.create({ degraded: true });
    assert.equal(isPeerItemGroupingDegraded(degradedInherited), false);

    const throwingMap = {};
    defineRaw(throwingMap, 'iphone-16', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.equal(
      resolvePeerVersusHref('iphone-16', 'galaxy-s25', throwingMap as never),
      '/compare/galaxy-s25-vs-iphone-16'
    );

    const sparseCompareRows = new Array<PeerCompareRowInput>(10_000_000);
    const sparseCompareVariants = new Array<{
      id: string;
      variant_key: string;
    }>(10_000_000);
    sparseCompareVariants[1] = { id: 'v1', variant_key: '256gb' };
    sparseCompareVariants[2] = { id: 'v2', variant_key: '512gb' };
    sparseCompareRows[3] = {
      id: 'v1',
      slug: 'iphone-16-256gb',
      item_slug: 'iphone-16',
      item_variants: watch.track(sparseCompareVariants),
    };
    assert.equal(
      resolvePeerCompareToken(sparseCompareRows[3]!),
      'iphone-16@256gb'
    );
    const link = buildPeerCompareLink(
      'smartphones',
      watch.track(sparseCompareRows),
      Number.NaN
    );
    assert.equal(link.count, 1);
    assert.deepEqual(link.tokens, ['iphone-16@256gb']);
    assert.equal(
      buildPeerCompareHref('smartphones', [sparseCompareRows[3]!]),
      link.href
    );
    watch.assertNoHoleScan();
  });

  it('guards buildItemProductGroupNode, buildCanonicalMasterHrefs, and canonicalizeMasterRouteHrefs', () => {
    const emptyNode = buildItemProductGroupNode(null as never);
    assert.equal(emptyNode['@type'], 'Product');
    assert.equal(emptyNode.name, '');
    assert.equal('brand' in emptyNode, false);
    assert.equal('variesBy' in emptyNode, false);
    assert.equal('productGroupID' in emptyNode, false);
    assert.equal('hasVariant' in emptyNode, false);

    const watch = createHoleWatch();
    const sparseImages = new Array<string>(10_000_000);
    sparseImages[1] = 'https://rate.vn/img/phone.jpg';
    const sparseVariants = new Array<ItemJsonLdVariant>(10_000_000);
    sparseVariants[2] = {
      variantKey: '256gb',
      label: '256GB',
      minPrice: 20_000_000,
      maxPrice: Number.POSITIVE_INFINITY,
      sellerCount: Number.NaN,
    };
    const sparseReviews = new Array<Record<string, unknown>>(10_000_000);
    sparseReviews[3] = { '@type': 'Review', reviewBody: 'Great battery' };

    const node = buildItemProductGroupNode({
      itemKey: 'iphone-16',
      name: 'iPhone 16',
      brand: 'Apple',
      canonicalUrl: 'https://rate.vn/smartphones/iphone-16',
      description: 'Flagship phone',
      images: watch.track(sparseImages),
      variants: watch.track(sparseVariants),
      review: watch.track(sparseReviews),
      categorySlug: 'smartphones',
    });
    assert.equal(node['@type'], 'ProductGroup');
    assert.equal((node.hasVariant as unknown[]).length, 1);
    assert.equal((node.review as unknown[]).length, 1);

    const sparseMasters = new Array<{
      id: string;
      slug: string;
      categorySlug: string;
    }>(10_000_000);
    sparseMasters[5] = {
      id: 'm-1',
      slug: 'iphone-16-256gb',
      categorySlug: 'smartphones',
    };
    sparseMasters[6] = {
      id: '__proto__',
      slug: 'iphone-16-512gb',
      categorySlug: 'smartphones',
    };
    const sparseLinkVariants = new Array<{
      id: string;
      slug: string;
      variant_key: string | null;
    }>(10_000_000);
    sparseLinkVariants[1] = {
      id: 'm-1',
      slug: 'iphone-16-256gb',
      variant_key: '256gb',
    };
    const links = new Map<string, MasterItemLinkLike>([
      [
        'm-1',
        {
          item: { slug: 'iphone-16' },
          variants: watch.track(sparseLinkVariants),
        },
      ],
    ]);
    const hrefMap = buildCanonicalMasterHrefs(
      watch.track(sparseMasters),
      links
    );
    assert.equal(hrefMap['m-1'], '/smartphones/iphone-16');
    assert.equal(Object.hasOwn(hrefMap, '__proto__'), false);

    const throwingLinks = {
      get() {
        throw new Error('map get failed');
      },
    } as unknown as ReadonlyMap<string, MasterItemLinkLike>;
    assert.deepEqual(
      buildCanonicalMasterHrefs(
        [{ id: 'm-1', slug: 'iphone-16-256gb', categorySlug: 'smartphones' }],
        throwingLinks
      ),
      {}
    );

    const sparseRows = new Array<{
      masterId: string;
      masterSlug: string;
      masterRouteHref: string;
    }>(10_000_000);
    sparseRows[7] = {
      masterId: 'm-1',
      masterSlug: 'iphone-16-256gb',
      masterRouteHref: '/smartphones/iphone-16-256gb',
    };
    const rewritten = canonicalizeMasterRouteHrefs(
      watch.track(sparseRows),
      links
    );
    assert.equal(rewritten.length, 1);
    assert.equal(rewritten[0]!.masterRouteHref, '/smartphones/iphone-16');
    watch.assertNoHoleScan();

    assert.equal(
      resolveCanonicalItemTarget({
        slug: 'iphone-16-256gb',
        categorySlug: 'smartphones',
        itemSlug: 'iphone-16',
      }).href,
      '/smartphones/iphone-16'
    );
    assert.equal(
      resolveCanonicalItemHref({
        slug: 'iphone-16-256gb',
        categorySlug: 'smartphones',
      }),
      '/smartphones/iphone-16-256gb'
    );
  });

  it('survives Object.prototype descriptor pollution cleanly', () => {
    const pollutedGetter = () => 'polluted';
    const pollutedSetter = () => {
      throw new Error('polluted setter');
    };
    defineRaw(Object.prototype, 'get', {
      configurable: true,
      writable: true,
      value: pollutedGetter,
    });
    defineRaw(Object.prototype, 'set', {
      configurable: true,
      writable: true,
      value: pollutedSetter,
    });
    defineRaw(Object.prototype, 'min_price', {
      configurable: true,
      get: pollutedGetter,
    });
    try {
      const stats = itemFromStats([
        {},
        { min_price: 5_000_000, max_price: 6_000_000 },
      ]);
      assert.deepEqual(stats, {
        minPrice: 5_000_000,
        maxPrice: 6_000_000,
        sellerCount: 1,
      });
    } finally {
      delete (Object.prototype as Record<string, unknown>).get;
      delete (Object.prototype as Record<string, unknown>).set;
      delete (Object.prototype as Record<string, unknown>).min_price;
    }
  });
});
