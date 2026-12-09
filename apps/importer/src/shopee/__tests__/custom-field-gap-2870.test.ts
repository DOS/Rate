import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GAP_FILL_KEYS_BY_CATEGORY,
  GAP_KEY_ALIASES,
  coerceAttributeValue,
  planCustomFieldGapFill,
} from '../custom-field-gap.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';
import {
  extractConsumableAttributeCustomFields,
  originCountryFromMarketplaceValue,
} from '../product-normalizer.js';
import { MIN_SPEC_ROWS, countSpecRows } from '../jobs/backfill-custom-fields.js';

/**
 * DOS/Rate#2870: published masters that show fewer than 3 spec rows. The listings below carry
 * the shapes the audit read from Production (listing `metadata.custom_fields`, `custom:*`
 * attributes and the Tiki Vietnamese "Made in" attribute).
 */

const madeIn = (value: string) => [{ name: 'Xuất xứ (Made in)', value }];
const brandOrigin = (value: string) => [{ name: 'Xuất xứ thương hiệu', value }];

describe('extractConsumableAttributeCustomFields (Tiki Made-in)', () => {
  it('reads the country the product is made in', () => {
    // The stored value is the English canonical name the page localizes.
    for (const [raw, stored] of [
      ['Việt Nam', 'Vietnam'],
      ['Nhật Bản', 'Japan'],
      ['Đức', 'Germany'],
      ['Thái Lan', 'Thailand'],
    ] as const) {
      assert.deepEqual(extractConsumableAttributeCustomFields(madeIn(raw)), {
        origin_country: stored,
      });
    }
  });

  it('never reads the brand origin as the made-in country', () => {
    assert.deepEqual(extractConsumableAttributeCustomFields(brandOrigin('Nhật Bản')), {});
    assert.deepEqual(
      extractConsumableAttributeCustomFields([
        ...brandOrigin('Thụy Sĩ'),
        { name: 'Hạn sử dụng', value: '36 tháng' },
      ]),
      {}
    );
  });

  it('ignores malformed attribute lists and unknown countries', () => {
    assert.deepEqual(extractConsumableAttributeCustomFields(undefined), {});
    assert.deepEqual(extractConsumableAttributeCustomFields('Việt Nam'), {});
    assert.deepEqual(extractConsumableAttributeCustomFields([null, 7, { name: 5 }]), {});
    assert.equal(originCountryFromMarketplaceValue('khong ro'), undefined);
    assert.equal(originCountryFromMarketplaceValue(undefined), undefined);
  });
});

describe('coerceAttributeValue', () => {
  it('types the text of a custom:* attribute by key', () => {
    assert.equal(coerceAttributeValue('capacity_btu', '12000'), 12000);
    assert.equal(coerceAttributeValue('screen_size_inch', '55'), 55);
    assert.equal(coerceAttributeValue('inverter', 'true'), true);
    assert.equal(coerceAttributeValue('inverter', 'False'), false);
    assert.equal(coerceAttributeValue('product_form', 'cleanser'), 'cleanser');
  });

  it('refuses text that is not the key type', () => {
    assert.equal(coerceAttributeValue('capacity_btu', '12000 BTU'), undefined);
    assert.equal(coerceAttributeValue('inverter', 'có'), undefined);
    assert.equal(coerceAttributeValue('product_form', '   '), undefined);
    assert.equal(coerceAttributeValue('capacity_btu', 12000), undefined);
  });
});

describe('planCustomFieldGapFill', () => {
  it('fills air-conditioner keys from the union of its listings (Daikin)', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'air-conditioners',
      name: 'Máy lạnh Daikin Inverter 1 HP FTKB25ZVMV',
      storedCustomFields: { inverter: true },
      listings: [
        {
          title: 'Máy lạnh Daikin Inverter 1 HP FTKB25ZVMV',
          metadata: { custom_fields: { capacity_btu: 9000 } },
        },
        {
          title: 'Máy lạnh Daikin 1HP FTKB25ZVMV chính hãng',
          metadata: { custom_fields: { hp_rating: 1 } },
        },
      ],
    });
    assert.deepEqual(plan.add, { capacity_btu: 9000, hp_rating: 1 });
    assert.equal(plan.sources.capacity_btu, 'listing-metadata');
  });

  it('never replaces a stored value', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'air-conditioners',
      name: 'Máy lạnh LG Inverter 1.5 HP V13ENS1',
      storedCustomFields: { capacity_btu: 12000 },
      listings: [{ metadata: { custom_fields: { capacity_btu: 18000, hp_rating: 1.5 } } }],
    });
    assert.equal(plan.add.capacity_btu, undefined);
    assert.equal(plan.add.hp_rating, 1.5);
    assert.equal(plan.sources.hp_rating, 'listing-metadata');
  });

  describe('alias-aware (DOS/Rate#3461)', () => {
    const purifier = 'Máy lọc không khí Sharp FP-J40E-W lọc HEPA H13 diện tích 40m2 CADR 300 m3/h';

    it('a stored coverage_m2 blocks room_area_m2, and the other way round', () => {
      const stored = planCustomFieldGapFill({
        categorySlug: 'air-purifiers',
        name: purifier,
        storedCustomFields: { coverage_m2: 50 },
        listings: [{ metadata: { custom_fields: { room_area_m2: 40 } } }],
      });
      assert.equal(stored.add.room_area_m2, undefined);
      assert.equal(stored.add.coverage_m2, undefined);
      const reverse = planCustomFieldGapFill({
        categorySlug: 'air-purifiers',
        name: purifier,
        storedCustomFields: { room_area_m2: 50 },
        listings: [{ metadata: { custom_fields: { coverage_m2: 40 } } }],
      });
      assert.equal(reverse.add.coverage_m2, undefined);
      assert.equal(reverse.add.room_area_m2, undefined);
    });

    it('a stored hepa_grade blocks filter_grades, and a stored btu blocks capacity_btu', () => {
      const air = planCustomFieldGapFill({
        categorySlug: 'air-purifiers',
        name: purifier,
        storedCustomFields: { hepa_grade: 'H13' },
        listings: [{ metadata: { custom_fields: { filter_grades: 'HEPA' } } }],
      });
      assert.equal(air.add.filter_grades, undefined);
      assert.equal(air.add.hepa_grade, undefined);
      const ac = planCustomFieldGapFill({
        categorySlug: 'air-conditioners',
        name: 'Máy lạnh LG Inverter 1.5 HP V13ENS1',
        storedCustomFields: { btu: 12000 },
        listings: [{ metadata: { custom_fields: { capacity_btu: 18000 } } }],
      });
      assert.equal(ac.add.capacity_btu, undefined);
      assert.equal(ac.add.btu, undefined);
    });

    it('fills the alias key a title states, once, under the name the title gives', () => {
      const plan = planCustomFieldGapFill({
        categorySlug: 'air-purifiers',
        name: purifier,
        storedCustomFields: { noise_db_min: 25 },
        listings: [{ title: purifier }],
      });
      assert.equal(plan.add.coverage_m2, 40);
      assert.equal(plan.add.room_area_m2, undefined, 'one fact is stored once');
      assert.equal(plan.sources.coverage_m2, 'title');
      assert.equal(plan.add.hepa_grade, 'H13');
      assert.equal(plan.add.filter_grades, undefined);
    });

    it('still adds a fact the master does not hold under either name', () => {
      const plan = planCustomFieldGapFill({
        categorySlug: 'air-purifiers',
        name: purifier,
        storedCustomFields: { coverage_m2: 50 },
        listings: [],
      });
      assert.equal(plan.add.coverage_m2, undefined);
      assert.equal(plan.add.hepa_grade, 'H13');
      assert.equal(plan.add.cadr_m3h, 300);
    });

    it('types a custom:* attribute under an alias name like the page name', () => {
      assert.equal(coerceAttributeValue('coverage_m2', '52.8'), 52.8);
      assert.equal(coerceAttributeValue('btu', '12000'), 12000);
      assert.equal(coerceAttributeValue('hepa_grade', 'H13'), 'H13');
    });

    it('keeps GAP_KEY_ALIASES in step with the web display', () => {
      const file = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../../../../web/src/lib/custom-fields-display.ts'
      );
      const text = readFileSync(file, 'utf8');
      const start = text.indexOf('CUSTOM_FIELD_KEY_ALIASES');
      assert.ok(start >= 0, 'CUSTOM_FIELD_KEY_ALIASES not found in the web display');
      const block = text.slice(text.indexOf('{', start), text.indexOf('};', start));
      const web = Object.fromEntries(
        [...block.matchAll(/([a-z0-9_]+):\s*'([a-z0-9_]+)'/g)].map(m => [m[1], m[2]])
      );
      assert.deepEqual({ ...GAP_KEY_ALIASES }, web);
    });
  });

  it('adds nothing for a key the page does not show', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'washing-machines',
      name: 'Máy giặt Aqua 9 kg AQD-A902G',
      listings: [
        {
          metadata: {
            custom_fields: { capacity_kg: 9, energy_rating: '5 sao', warranty_months: 24 },
          },
        },
      ],
    });
    assert.deepEqual(plan.add, { capacity_kg: 9 });
  });

  it('reads custom:* attributes with their types (Electrolux washer)', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'washing-machines',
      name: 'Máy giặt Electrolux 10 kg EWF1024P5WB',
      listings: [
        {
          attributes: [
            { name: 'custom:capacity_kg', value: '10' },
            { name: 'custom:inverter', value: 'true' },
            { name: 'custom:spin_rpm', value: '1400' },
            { name: 'custom:drum_type', value: 'front' },
          ],
        },
      ],
    });
    assert.deepEqual(plan.add, {
      capacity_kg: 10,
      inverter: true,
      spin_rpm: 1400,
      drum_type: 'front',
    });
    assert.equal(plan.sources.spin_rpm, 'listing-attribute');
  });

  it('adds the Tiki made-in country for consumable categories', () => {
    const cocoon = planCustomFieldGapFill({
      categorySlug: 'cosmetics',
      name: 'Cocoon nước tẩy trang bí đao 500ml',
      storedCustomFields: { product_form: 'cleanser' },
      listings: [{ title: 'Cocoon nước tẩy trang bí đao 500ml', attributes: madeIn('Việt Nam') }],
    });
    assert.equal(cocoon.add.origin_country, 'Vietnam');
    assert.equal(cocoon.sources.origin_country, 'marketplace-attribute');
    assert.equal(cocoon.add.volume_ml_g, '500ml');

    const blackmores = planCustomFieldGapFill({
      categorySlug: 'supplements',
      name: 'Blackmores Bio C 1000mg 150 viên',
      listings: [{ attributes: madeIn('Úc') }],
    });
    assert.equal(blackmores.add.origin_country, 'Australia');
  });

  it('does not take the brand origin as the origin country (Enchanteur)', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'cosmetics',
      name: 'Enchanteur sữa tắm hương nước hoa 650g',
      listings: [{ attributes: brandOrigin('Anh, Việt Nam') }],
    });
    assert.equal(Object.hasOwn(plan.add, 'origin_country'), false);
  });

  it('keeps 5G out of the weight of a formula tin (Similac)', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'mother-baby',
      name: 'Sữa bột Similac Total Protection 5G số 4 lon 850g',
      storedCustomFields: { product_type: 'formula_milk' },
      listings: [{ title: 'Sữa bột Similac Total Protection 5G số 4 lon 850g' }],
    });
    assert.notEqual(plan.add.weight_or_size, '5g');
    assert.equal(plan.add.weight_or_size, '850g');
  });

  it('adds no keys when no source states them', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'cameras',
      name: 'Sản phẩm chính hãng bảo hành 12 tháng',
      listings: [{ title: 'Sản phẩm chính hãng bảo hành 12 tháng', metadata: {}, attributes: [] }],
    });
    assert.deepEqual(plan.add, {});
  });

  it('does nothing for a category outside the list', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'smartphones',
      name: 'iPhone 16',
      listings: [{ metadata: { custom_fields: { capacity_btu: 9000 } } }],
    });
    assert.deepEqual(plan, { add: {}, sources: {} });
  });

  it('survives hostile listing data', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'air-conditioners',
      name: 'Máy lạnh Casper 1 HP SC-09FS32',
      storedCustomFields: 'x',
      metadataCustomFields: ['y'],
      listings: [
        { metadata: JSON.parse('{"custom_fields":{"__proto__":{"capacity_btu":1}}}') },
        { metadata: 7, attributes: [{ name: 'custom:__proto__', value: 'x' }, null] },
        { attributes: 'nope' },
      ],
    });
    // Only the real "1 HP" of the name is read; nothing comes from the polluted keys.
    assert.deepEqual(plan.add, { hp_rating: 1 });
    assert.equal(({} as Record<string, unknown>).capacity_btu, undefined);
  });
});

describe('countSpecRows', () => {
  it('counts filled leaves and skips availability and category_slug', () => {
    assert.equal(
      countSpecRows({
        category_slug: 'cosmetics',
        availability: { in_stock: true },
        custom_fields: { product_form: 'cleanser', volume_ml_g: '100g', skin_type: '' },
        general: { brand: 'Acnes', note: '-' },
        top: 'x',
      }),
      4
    );
    assert.equal(countSpecRows(null), 0);
    assert.equal(MIN_SPEC_ROWS, 3);
  });
});

describe('GAP_FILL_KEYS_BY_CATEGORY', () => {
  it('matches the keys the product page shows per category', () => {
    const file = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../../web/src/lib/custom-fields-display.ts'
    );
    const text = readFileSync(file, 'utf8');
    const start = text.indexOf('CATEGORY_CUSTOM_FIELD_ORDER');
    assert.ok(start >= 0, 'CATEGORY_CUSTOM_FIELD_ORDER not found in the web display');
    const block = text.slice(start, text.indexOf('};', start));
    for (const [category, keys] of Object.entries(GAP_FILL_KEYS_BY_CATEGORY)) {
      const re = new RegExp(`['"]?${category.replace('-', '[-]')}['"]?\\s*:\\s*\\[([^\\]]*)\\]`);
      const m = re.exec(block);
      assert.ok(m, `${category} not listed in CATEGORY_CUSTOM_FIELD_ORDER`);
      const shown = [...m![1]!.matchAll(/['"]([a-z0-9_]+)['"]/g)].map(x => x[1]);
      assert.deepEqual([...keys], shown, `${category} keys drifted from the web display`);
    }
  });
});

describe('ProductNormalizer.normalize carries the Tiki Made-in attribute', () => {
  const product = (over: Partial<ShopeeProduct>): ShopeeProduct => ({
    platform: 'shopee',
    itemId: 'tiki-2870-1',
    shopId: 'shop-2870',
    url: 'https://tiki.vn/p/2870',
    title: 'Cocoon nước tẩy trang bí đao 500ml',
    priceMin: 250_000,
    priceMax: 250_000,
    currency: 'VND',
    historicalSold: 10,
    ratingStar: 4.9,
    ratingCount: 5,
    images: ['https://cf.shopee.vn/file/sample.jpg'],
    models: [],
    attributes: [],
    shop: { shopId: 'shop-2870', name: 'Official Store', isMall: true },
    reviews: [],
    categorySlug: 'cosmetics',
    ...over,
  });

  it('stores the made-in country, not the brand origin', () => {
    const out = new ProductNormalizer().normalize(
      product({ attributes: [...madeIn('Việt Nam'), ...brandOrigin('Nhật Bản')] })
    );
    const custom = out.specifications.custom_fields as Record<string, unknown>;
    assert.equal(custom.origin_country, 'Vietnam');
    assert.equal(custom.volume_ml_g, '500ml');
  });

  it('stores no origin when only the brand origin is listed', () => {
    const out = new ProductNormalizer().normalize(product({ attributes: brandOrigin('Nhật Bản') }));
    const custom = (out.specifications.custom_fields ?? {}) as Record<string, unknown>;
    assert.equal(Object.hasOwn(custom, 'origin_country'), false);
  });

  it('keeps the Similac 5G out of weight_or_size', () => {
    const out = new ProductNormalizer().normalize(
      product({
        categorySlug: 'mother-baby',
        title: 'Sữa bột Similac Total Protection 5G số 4 lon 850g',
      })
    );
    const custom = (out.specifications.custom_fields ?? {}) as Record<string, unknown>;
    assert.notEqual(custom.weight_or_size, '5g');
  });
});
