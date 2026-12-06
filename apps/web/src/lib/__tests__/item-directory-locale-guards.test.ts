import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';
import {
  localizeBankSavingsText,
  localizeBankTenorLabel,
} from '../bank-savings-locale';
import {
  catalogRowSlug,
  countBrandsByItem,
  countCatalogEntriesByCategory,
  displayPlaceBrand,
  groupRowsByItem,
  hasDistinctVariantPrices,
  itemSizeChips,
  resolveVariantLabelKind,
  sitemapRowsByItem,
  sortItemRows,
  sumCountsByItemRow,
  type ItemCatalogRow,
  type ItemLinkInput,
} from '../item-directory';
import {
  NBSP,
  collapseRun,
  collapseWhitespace,
  formatDate,
  formatDecimal,
  formatDecimalMachine,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainDecimal,
  formatPlainNumber,
  formatPlainPercent,
  formatPriceVnd,
  hasListingUnitSuffix,
  localizeDecimalPoints,
  localizeMeasuredDecimals,
  normalizePriceCurrency,
  resolveListingUnitSuffix,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
} from '../locale-format';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

class CustomCatalogRow {
  id = 'custom-1';
  slug = 'custom-slug';
  item_slug = 'custom-item-slug';
  name = 'Custom Row';
  brand = 'CustomBrand';
  key = 'item:custom-1';
  categoryId = 'cat-1';
  min_price = 10_000_000;
  max_price = 12_000_000;
  merchant_count = 3;
  updated_at = '2026-10-01T00:00:00Z';
  item_variants = [
    { id: 'v1', variant_key: '128gb', storage_gb: 128, min_price: 10_000_000 },
    { id: 'v2', variant_key: '256gb', storage_gb: 256, min_price: 12_000_000 },
  ];
}

class CustomOptions {
  symbol = 'USD';
  grouping = true;
  spaced = true;
  digits = 2;
  placeCategory = true;
  includeUnitSuffix = false;
  categorySlug = 'internet-telecom';
  priceUnit = 'vnd_per_month';
  month = 'long' as const;
}

function makeMasterRow(
  id: string,
  slug: string,
  minPrice: number,
  maxPrice = minPrice,
  extra: Record<string, unknown> = {}
): MasterProduct {
  return {
    id,
    slug,
    name: slug,
    brand: 'Apple',
    min_price: minPrice,
    max_price: maxPrice,
    merchant_count: 1,
    ...extra,
  } as unknown as MasterProduct;
}

describe('item-directory, locale-format, and bank-savings-locale guards (DOS/Rate#3137)', () => {
  it('stays client-safe with zero node:* imports, server imports, or non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const rel of [
      '../item-directory.ts',
      '../locale-format.ts',
      '../bank-savings-locale.ts',
    ]) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:*`);
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"][^'"]*server\/rate/,
        `${rel} must not import server/rate`
      );
      assert.equal(
        src.includes('\u2014'),
        false,
        `${rel} must not contain em-dash`
      );
      assert.equal(
        src.includes('\u2013'),
        false,
        `${rel} must not contain en-dash`
      );
      assert.equal(
        src.includes('&mdash;'),
        false,
        `${rel} must not contain &mdash;`
      );
    }
  });

  describe('item-directory hardening', () => {
    it('resists Object.prototype pollution, throwing accessors, and unsafe keys', () => {
      const pollutedKeys = [
        'get',
        'set',
        '0',
        'id',
        'slug',
        'item_slug',
        'name',
        'brand',
        'key',
        'min_price',
        'max_price',
        'merchant_count',
        'storage_gb',
        'item_variants',
        'categoryId',
        'itemId',
        'updated_at',
        'placeCategory',
        'label',
        'href',
        'count',
      ];
      const throwGet = () => {
        throw new Error('polluted prototype getter');
      };
      const throwSet = () => {
        throw new Error('polluted prototype setter');
      };
      const rowA = makeMasterRow('m-128', 'iphone-128', 18_000_000, 19_000_000);
      const rowB = makeMasterRow('m-256', 'iphone-256', 21_000_000, 22_000_000);
      const link: ItemLinkInput = {
        item: {
          id: 'item-1',
          slug: 'iphone',
          name: 'iPhone',
          merchant_count: 5,
        },
        variants: [
          {
            id: 'm-128',
            variant_key: '128gb',
            storage_gb: 128,
            min_price: 18_000_000,
          },
          {
            id: 'm-256',
            variant_key: '256gb',
            storage_gb: 256,
            min_price: 21_000_000,
          },
        ],
      };
      const links = new Map<string, ItemLinkInput>([
        ['m-128', link],
        ['m-256', link],
      ]);
      const emptyObj = {};
      const counts = Object.assign(
        Object.create(null) as Record<string, number>,
        {
          'm-128': 2,
          'm-256': 3,
        }
      );
      defineRaw(counts, '__proto__', {
        value: 99,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      defineRaw(counts, 'constructor', {
        value: 88,
        enumerable: true,
        configurable: true,
        writable: true,
      });

      try {
        for (const k of pollutedKeys) {
          defineRaw(Object.prototype, k, {
            get: throwGet,
            set: throwSet,
            configurable: true,
          });
        }

        const grouped = groupRowsByItem([rowB, rowA], links);
        assert.equal(grouped.length, 1);
        assert.equal(grouped[0]!.item_slug, 'iphone');
        assert.equal(grouped[0]!.min_price, 18_000_000);
        assert.equal(grouped[0]!.max_price, 22_000_000);

        assert.equal(catalogRowSlug(emptyObj as { slug: string }), '');
        assert.equal(catalogRowSlug(grouped[0]!), 'iphone');

        const facets = countBrandsByItem([
          { brand: 'Apple', key: 'item:1' },
          emptyObj as { brand: string; key: string },
        ]);
        assert.deepEqual(facets, [{ name: 'Apple', count: 1 }]);

        const catCounts = countCatalogEntriesByCategory(
          [
            { id: 'm-128', categoryId: 'smartphones', itemId: 'item-1' },
            emptyObj as { id: string; categoryId: string },
          ],
          new Set(['item-1'])
        );
        assert.equal(catCounts.get('smartphones'), 1);

        const sitemap = sitemapRowsByItem(
          [
            { slug: 'iphone-128', updated_at: '2026-10-01T00:00:00Z' },
            { slug: 'iphone-256', updated_at: '2026-10-05T00:00:00Z' },
          ],
          new Map([
            ['iphone-128', 'iphone'],
            ['iphone-256', 'iphone'],
          ])
        );
        assert.equal(sitemap.length, 1);
        assert.equal(sitemap[0]!.slug, 'iphone');
        assert.equal(sitemap[0]!.updated_at, '2026-10-05T00:00:00Z');

        assert.equal(hasDistinctVariantPrices(grouped[0]!), true);
        assert.equal(
          hasDistinctVariantPrices(emptyObj as ItemCatalogRow),
          false
        );

        const chips = itemSizeChips(
          grouped[0]!,
          '/smartphones/iphone',
          (gb) => `${gb}GB`
        );
        assert.equal(chips.length, 2);
        assert.equal(chips[0]!.label, '128GB');

        const sorted = sortItemRows([rowB, rowA], 'price_asc');
        assert.equal(sorted[0]!.id, 'm-128');

        const summed = sumCountsByItemRow(grouped, counts);
        assert.equal(summed['m-128'], 5);
        assert.equal(Object.hasOwn(summed, '__proto__'), false);
        assert.equal(Object.hasOwn(summed, 'constructor'), false);
      } finally {
        for (const k of pollutedKeys) {
          delete (Object.prototype as Record<string, unknown>)[k];
        }
      }
    });

    it('handles revoked Proxies, non-plain instances, and throwing getters safely', () => {
      const { proxy: revokedObj, revoke: revokeObj } = Proxy.revocable({}, {});
      revokeObj();
      const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable([], {});
      revokeArr();
      const { proxy: revokedMap, revoke: revokeMap } = Proxy.revocable(
        new Map<string, ItemLinkInput>(),
        {}
      );
      revokeMap();
      const { proxy: revokedSet, revoke: revokeSet } = Proxy.revocable(
        new Set<string>(),
        {}
      );
      revokeSet();

      const custom = new CustomCatalogRow();
      const throwingRow = {};
      defineRaw(throwingRow, 'id', {
        get() {
          throw new Error('boom id');
        },
        enumerable: true,
        configurable: true,
      });
      defineRaw(throwingRow, 'slug', {
        get() {
          throw new Error('boom slug');
        },
        enumerable: true,
        configurable: true,
      });
      defineRaw(throwingRow, 'min_price', {
        get() {
          throw new Error('boom price');
        },
        enumerable: true,
        configurable: true,
      });
      defineRaw(throwingRow, 'item_variants', {
        get() {
          throw new Error('boom variants');
        },
        enumerable: true,
        configurable: true,
      });

      assert.deepEqual(
        groupRowsByItem(
          revokedArr as unknown as MasterProduct[],
          revokedMap as unknown as Map<string, ItemLinkInput>
        ),
        []
      );
      assert.deepEqual(
        groupRowsByItem(
          [revokedObj, custom, throwingRow] as unknown as MasterProduct[],
          revokedMap as unknown as Map<string, ItemLinkInput>
        ).length,
        1
      );

      assert.equal(catalogRowSlug(revokedObj as { slug: string }), '');
      assert.equal(catalogRowSlug(custom as unknown as { slug: string }), '');
      assert.equal(catalogRowSlug(throwingRow as { slug: string }), '');

      assert.equal(displayPlaceBrand(revokedObj as unknown as string), null);
      assert.deepEqual(
        countBrandsByItem(
          [revokedObj, custom, throwingRow] as unknown as {
            brand: string;
            key: string;
          }[],
          revokedObj as { placeCategory?: boolean }
        ),
        []
      );
      assert.deepEqual(
        countBrandsByItem(
          [{ brand: 'Anytime Fitness Sec-7 Dwarka Delhi', key: 'item:1' }],
          new CustomOptions() as unknown as { placeCategory?: boolean }
        ),
        [{ name: 'Anytime Fitness Sec-7 Dwarka Delhi', count: 1 }]
      );

      assert.equal(
        countCatalogEntriesByCategory(
          [revokedObj, custom, throwingRow] as unknown as {
            id: string;
            categoryId: string;
          }[],
          revokedSet as unknown as Set<string>
        ).size,
        0
      );

      assert.deepEqual(
        sitemapRowsByItem(
          revokedArr as unknown as {
            slug: string;
            updated_at: string | null;
          }[],
          revokedMap as unknown as Map<string, string>
        ),
        []
      );
      assert.equal(
        sitemapRowsByItem(
          [revokedObj, custom, throwingRow] as unknown as {
            slug: string;
            updated_at: string | null;
          }[],
          revokedMap as unknown as Map<string, string>
        ).length,
        1
      );

      assert.equal(
        resolveVariantLabelKind(revokedObj as unknown as string),
        'storage'
      );
      assert.equal(
        hasDistinctVariantPrices(
          revokedObj as unknown as ItemCatalogRow,
          revokedArr as unknown as number[]
        ),
        false
      );
      assert.equal(
        hasDistinctVariantPrices(custom as unknown as ItemCatalogRow),
        false
      );
      assert.equal(
        hasDistinctVariantPrices(throwingRow as unknown as ItemCatalogRow),
        false
      );

      assert.deepEqual(
        itemSizeChips(
          revokedObj as unknown as ItemCatalogRow,
          '/x',
          (gb) => `${gb}GB`,
          revokedArr as unknown as number[]
        ),
        []
      );
      assert.deepEqual(
        itemSizeChips(
          custom as unknown as ItemCatalogRow,
          '/x',
          (gb) => `${gb}GB`
        ),
        []
      );
      assert.deepEqual(
        itemSizeChips(throwingRow as unknown as ItemCatalogRow, '/x', () => {
          throw new Error('formatter boom');
        }),
        []
      );

      assert.deepEqual(
        sortItemRows(revokedArr as unknown as MasterProduct[], 'price_asc'),
        []
      );
      assert.deepEqual(
        sumCountsByItemRow(
          revokedArr as unknown as ItemCatalogRow[],
          revokedObj as unknown as Record<string, number>
        ),
        {}
      );
    });

    it('iterates sparse arrays by own index keys without scanning holes', () => {
      const watch = createHoleWatch();

      const sparseRows = new Array<MasterProduct>(10_000_000);
      sparseRows[0] = makeMasterRow('m-1', 'slug-1', 10_000_000);
      sparseRows[9_999_999] = makeMasterRow('m-2', 'slug-2', 5_000_000);
      const trackedRows = watch.track(sparseRows);

      const sparseVariants = new Array<ItemLinkInput['variants'][number]>(
        10_000_000
      );
      sparseVariants[5] = {
        id: 'm-1',
        variant_key: '128gb',
        storage_gb: 128,
        min_price: 10_000_000,
      };
      sparseVariants[5_000_000] = {
        id: 'm-2',
        variant_key: '256gb',
        storage_gb: 256,
        min_price: 15_000_000,
      };
      const trackedVariants = watch.track(sparseVariants);

      const link: ItemLinkInput = {
        item: {
          id: 'item-s',
          slug: 'item-s',
          name: 'Item S',
          merchant_count: 2,
        },
        variants: trackedVariants,
      };
      const grouped = groupRowsByItem(
        trackedRows,
        new Map([
          ['m-1', link],
          ['m-2', link],
        ])
      );
      assert.equal(grouped.length, 1);
      assert.equal(grouped[0]!.item_variants?.length, 2);

      const sparseBrands = new Array<{ brand: string; key: string }>(
        10_000_000
      );
      sparseBrands[42] = { brand: 'Apple', key: 'item:1' };
      assert.deepEqual(countBrandsByItem(watch.track(sparseBrands)), [
        { name: 'Apple', count: 1 },
      ]);

      const sparseCat = new Array<{
        id: string;
        categoryId: string;
        itemId?: string;
      }>(10_000_000);
      sparseCat[99] = {
        id: 'm-1',
        categoryId: 'smartphones',
        itemId: 'item-s',
      };
      assert.equal(
        countCatalogEntriesByCategory(
          watch.track(sparseCat),
          new Set(['item-s'])
        ).get('smartphones'),
        1
      );

      const sparseSitemap = new Array<{
        slug: string;
        updated_at: string | null;
      }>(10_000_000);
      sparseSitemap[7] = { slug: 'slug-1', updated_at: '2026-10-01T00:00:00Z' };
      assert.equal(
        sitemapRowsByItem(
          watch.track(sparseSitemap),
          new Map([['slug-1', 'item-s']])
        ).length,
        1
      );

      const sparseOnlyStorage = new Array<number>(10_000_000);
      sparseOnlyStorage[1] = 128;
      sparseOnlyStorage[2] = 256;
      const trackedFilter = watch.track(sparseOnlyStorage);
      assert.equal(hasDistinctVariantPrices(grouped[0]!, trackedFilter), true);
      assert.equal(
        itemSizeChips(
          grouped[0]!,
          '/smartphones/item-s',
          (gb) => `${gb}GB`,
          trackedFilter
        ).length,
        2
      );

      const sorted = sortItemRows(trackedRows, 'price_asc');
      assert.equal(sorted.length, 2);
      assert.equal(sorted[0]!.id, 'm-2');

      const sparseForSum = new Array<ItemCatalogRow>(10_000_000);
      sparseForSum[10] = grouped[0]!;
      const summed = sumCountsByItemRow(watch.track(sparseForSum), {
        'm-1': 3,
        'm-2': 4,
      });
      assert.equal(summed['m-2'], 7);

      watch.assertNoHoleScan();
    });

    it('normalizes -0/non-finite numbers and strips lone UTF-16 surrogates', () => {
      const dirtyRow = makeMasterRow(
        'm-\uD800-1',
        'slug-\uDC00-1',
        -0,
        Number.POSITIVE_INFINITY,
        { name: 'Phone\uD800Name', merchant_count: Number.NaN }
      );
      const link: ItemLinkInput = {
        item: {
          id: 'item-\uD800-1',
          slug: 'item-\uDC00-slug',
          name: 'Clean\uD800Item',
          merchant_count: -0,
        },
        variants: [
          {
            id: 'm-\uD800-1',
            variant_key: 'plan-\uDC00-a',
            variant_name: 'Plan\uD800 A',
            storage_gb: -0,
            min_price: -0,
          },
          {
            id: 'm-2',
            variant_key: 'plan-b',
            variant_name: 'Plan B',
            storage_gb: Number.NaN,
            min_price: Number.POSITIVE_INFINITY,
          },
        ],
      };
      const grouped = groupRowsByItem([dirtyRow], new Map([['m--1', link]]));
      assert.equal(grouped.length, 1);
      assert.equal(Object.is(grouped[0]!.min_price, -0), false);
      assert.equal(grouped[0]!.min_price, 0);
      assert.equal(grouped[0]!.max_price, 0);
      assert.equal(Object.is(grouped[0]!.merchant_count, -0), false);
      assert.equal(LONE_SURROGATE_RE.test(grouped[0]!.name), false);
      assert.equal(LONE_SURROGATE_RE.test(grouped[0]!.item_slug ?? ''), false);
      assert.equal(
        Object.is(grouped[0]!.item_variants![0]!.storage_gb, -0),
        false
      );
      assert.equal(grouped[0]!.item_variants![1]!.storage_gb, null);

      const chips1 = itemSizeChips(
        grouped[0]!,
        '/vps/\uD800item',
        (gb) => `${gb}GB`
      );
      const chips2 = itemSizeChips(
        grouped[0]!,
        '/vps/\uD800item',
        (gb) => `${gb}GB`
      );
      assert.deepEqual(chips1, chips2);
      assert.equal(chips1.length, 2);
      for (const c of chips1) {
        assert.equal(LONE_SURROGATE_RE.test(c.label), false);
        assert.equal(LONE_SURROGATE_RE.test(c.href), false);
      }

      const brand = displayPlaceBrand('Anytime\uD800 Fitness');
      assert.equal(LONE_SURROGATE_RE.test(brand), false);
      assert.equal(resolveVariantLabelKind('smartphones\uD800'), 'storage');
    });
  });

  describe('locale-format hardening', () => {
    it('resists Object.prototype pollution, throwing accessors, and unsafe keys', () => {
      const pollutedKeys = [
        'get',
        'set',
        'symbol',
        'categorySlug',
        'includeUnitSuffix',
        'priceUnit',
        'grouping',
        'digits',
        'spaced',
        'style',
        'currency',
        'month',
        'day',
        'year',
        'hour',
        'timeZone',
      ];
      const throwGet = () => {
        throw new Error('polluted getter');
      };
      const throwSet = () => {
        throw new Error('polluted setter');
      };
      const sampleDate = new Date(2026, 9, 29);

      try {
        for (const k of pollutedKeys) {
          defineRaw(Object.prototype, k, {
            get: throwGet,
            set: throwSet,
            configurable: true,
          });
        }

        assert.equal(formatNumber(1_550_000, 'cs'), `1${NBSP}550${NBSP}000`);
        assert.equal(formatPriceVnd(1_550_000, 'vi'), '1.550.000 ₫');
        assert.equal(formatPriceVnd(1_550_000, 'en'), '1,550,000 ₫');
        assert.equal(formatListingPrice(5.4, 'PCT', 'cs'), `5,4${NBSP}%/rok`);
        assert.equal(formatDecimal(4.92, 'cs', 2), '4,92');
        assert.equal(formatDecimalMachine(4.92, 'en', 2), '4.92');
        assert.equal(formatPercent(13.1, 'vi'), '13,1%');
        assert.equal(formatDate(sampleDate, 'en'), 'Oct 29, 2026');
        assert.equal(formatDate(sampleDate, 'vi'), '29/10/2026');
      } finally {
        for (const k of pollutedKeys) {
          delete (Object.prototype as Record<string, unknown>)[k];
        }
      }
    });

    it('handles revoked Proxies, non-plain options, and throwing getters safely', () => {
      const { proxy: revokedObj, revoke } = Proxy.revocable({}, {});
      revoke();
      const customOpts = new CustomOptions();
      const throwingOpts = {};
      for (const k of [
        'symbol',
        'grouping',
        'digits',
        'spaced',
        'includeUnitSuffix',
        'categorySlug',
        'priceUnit',
        'month',
      ]) {
        defineRaw(throwingOpts, k, {
          get() {
            throw new Error(`boom ${k}`);
          },
          enumerable: true,
          configurable: true,
        });
      }

      assert.equal(toFormatLocale(revokedObj as unknown as string), 'vi');
      assert.equal(formatNumber(revokedObj as unknown as number, 'en'), 'NaN');
      assert.equal(
        formatPriceVnd(1000, 'en', revokedObj as { symbol?: string }),
        '1,000 ₫'
      );
      assert.equal(
        formatPriceVnd(
          1000,
          'en',
          customOpts as unknown as { symbol?: string }
        ),
        '1,000 ₫'
      );
      assert.equal(
        formatPriceVnd(1000, 'en', throwingOpts as { symbol?: string }),
        '1,000 ₫'
      );
      assert.equal(
        formatListingPrice(
          100_000,
          'VND',
          'vi',
          customOpts as unknown as { includeUnitSuffix?: boolean }
        ),
        '100.000 ₫'
      );
      assert.equal(
        formatListingPrice(
          100_000,
          'VND',
          'vi',
          throwingOpts as { includeUnitSuffix?: boolean }
        ),
        '100.000 ₫'
      );
      assert.equal(
        formatDecimal(
          1234.5,
          'cs',
          1,
          customOpts as unknown as { grouping?: boolean }
        ),
        '1234,5'
      );
      assert.equal(
        formatPercent(
          13.1,
          'en',
          throwingOpts as { digits?: number; spaced?: boolean }
        ),
        '13.1%'
      );
      assert.equal(
        formatPlainNumber(revokedObj as unknown as string, 'cs'),
        ''
      );
      assert.equal(
        formatDate(revokedObj as unknown as Date, 'en'),
        'Invalid Date'
      );
      assert.equal(
        formatDate(
          new Date(2026, 9, 29),
          'en',
          throwingOpts as Intl.DateTimeFormatOptions
        ),
        'Oct 29, 2026'
      );
      assert.equal(
        formatDate(
          new Date(2026, 9, 29),
          'en',
          customOpts as unknown as Intl.DateTimeFormatOptions
        ),
        'Oct 29, 2026'
      );
      assert.equal(
        localizeDecimalPoints(revokedObj as unknown as string, 'cs'),
        ''
      );
      assert.equal(
        localizeMeasuredDecimals(revokedObj as unknown as string, 'cs'),
        ''
      );
      assert.equal(
        collapseWhitespace(revokedObj as unknown as string, 'cs'),
        ''
      );
      assert.equal(collapseRun(revokedObj as unknown as string, 'cs'), ' ');
    });

    it('guards -0, non-finite numbers, out-of-range digits, lone surrogates, and consecutive regex calls', () => {
      assert.equal(formatNumber(-0, 'vi'), '0');
      assert.equal(formatNumber(-0, 'en'), '0');
      assert.equal(formatNumber(-0, 'cs'), '0');
      assert.equal(formatNumber(Number.POSITIVE_INFINITY, 'en'), 'Infinity');
      assert.equal(formatNumber(Number.NaN, 'cs'), 'NaN');

      assert.equal(Object.is(sanitizeCurrencyPriceValue(-0, 'VND'), -0), false);
      assert.equal(sanitizeCurrencyPriceValue(-0, 'VND'), 0);
      assert.equal(sanitizeCurrencyPriceValue(Number.NaN, 'PCT'), 0);
      assert.equal(
        sanitizeCurrencyPriceValue(Number.POSITIVE_INFINITY, 'VND'),
        0
      );

      assert.equal(formatDecimal(-0, 'en', 1), '0.0');
      assert.equal(formatDecimal(-0, 'vi', 1), '0,0');
      assert.equal(formatDecimal(-0, 'cs', 1), '0,0');
      assert.equal(formatDecimal(4.5, 'en', -5), '5');
      assert.equal(formatDecimal(4.5, 'en', Number.NaN), '5');
      assert.equal(formatDecimal(4.5, 'cs', 999), formatDecimal(4.5, 'cs', 20));
      assert.equal(formatDecimalMachine(-0, 'en', 2), '0.00');

      assert.equal(formatPlainNumber(-0, 'en'), '0');
      assert.equal(formatPlainNumber(-0, 'cs'), '0');
      assert.equal(formatPlainDecimal('4.5\uD800', 'vi'), '4,5');
      assert.equal(formatPlainPercent('12.5\uDC00', 'vi'), '12,5');
      assert.equal(formatPercent(-0, 'vi'), '0%');
      assert.equal(
        formatPercent(Number.POSITIVE_INFINITY, 'cs'),
        `Infinity${NBSP}%`
      );

      assert.equal(toFormatLocale('en\uD800-US'), 'en');
      assert.equal(normalizePriceCurrency('pct\uDC00'), 'PCT');
      assert.equal(
        resolveListingUnitSuffix('VND', 'internet-telecom\uD800', 'en'),
        '/mo'
      );
      assert.equal(hasListingUnitSuffix('PCT', null), true);
      assert.equal(
        LONE_SURROGATE_RE.test(
          formatPriceVnd(1000, 'en', { symbol: '₫\uD800' })
        ),
        false
      );

      for (let i = 0; i < 4; i += 1) {
        assert.equal(
          localizeDecimalPoints('6.1"\uD800 OLED', 'cs'),
          '6,1" OLED'
        );
        assert.equal(
          localizeMeasuredDecimals('2.6GHz\uDC00 f/1.8 Bluetooth 5.3', 'cs'),
          '2,6GHz f/1,8 Bluetooth 5.3'
        );
        assert.equal(
          collapseWhitespace(`1${NBSP}${NBSP}000\uD800  x`, 'cs'),
          `1${NBSP}000 x`
        );
        assert.equal(collapseRun(`${NBSP}${NBSP}`, 'cs'), NBSP);
      }
    });
  });

  describe('bank-savings-locale hardening', () => {
    it('resists Object.prototype pollution and unsafe lookups', () => {
      const pollutedKeys = [
        'get',
        'set',
        'style',
        'currency',
        'maximumFractionDigits',
        'en',
        'cs',
        'month',
      ];
      const throwGet = () => {
        throw new Error('polluted getter');
      };
      const throwSet = () => {
        throw new Error('polluted setter');
      };
      try {
        for (const k of pollutedKeys) {
          defineRaw(Object.prototype, k, {
            get: throwGet,
            set: throwSet,
            configurable: true,
          });
        }
        assert.equal(localizeBankTenorLabel('12 tháng', 'en'), '12 months');
        assert.equal(localizeBankTenorLabel('3 tháng', 'cs'), `3${NBSP}měsíce`);
        assert.equal(localizeBankTenorLabel('Không kỳ hạn', 'en'), 'No term');
        assert.equal(
          localizeBankSavingsText('BIDV Tiết kiệm VND 12 tháng', 'en'),
          'BIDV VND Savings 12 months'
        );
      } finally {
        for (const k of pollutedKeys) {
          delete (Object.prototype as Record<string, unknown>)[k];
        }
      }
    });

    it('handles revoked Proxies, non-strings, lone surrogates, and consecutive regex calls', () => {
      const { proxy: revokedObj, revoke } = Proxy.revocable({}, {});
      revoke();

      assert.equal(
        localizeBankTenorLabel(revokedObj as unknown as string, 'en'),
        null
      );
      assert.equal(
        localizeBankTenorLabel(null as unknown as string, 'en'),
        null
      );
      assert.equal(
        localizeBankSavingsText(revokedObj as unknown as string, 'en'),
        ''
      );
      assert.equal(
        localizeBankSavingsText(undefined as unknown as string, 'en'),
        ''
      );

      for (let i = 0; i < 4; i += 1) {
        assert.equal(
          localizeBankTenorLabel('12\uD800 tháng', 'en'),
          '12 months'
        );
        assert.equal(
          localizeBankTenorLabel('Dưới 1\uDC00 tháng', 'en'),
          'Under 1 month'
        );
        const out = localizeBankSavingsText(
          'BIDV Tiết kiệm\uD800 VND 12 tháng',
          'en'
        );
        assert.equal(out, 'BIDV VND Savings 12 months');
        assert.equal(LONE_SURROGATE_RE.test(out), false);
      }
    });
  });
});
