import assert from 'node:assert/strict';
import {
  INTERNAL_KEY_SPEC_KEYS,
  REQUIRED_KEY_SPECS_BY_CATEGORY,
  missingRequiredKeySpecs,
} from '../rules/index.js';

function testRuleShape(): void {
  const cats = Object.keys(REQUIRED_KEY_SPECS_BY_CATEGORY);
  assert.equal(cats.length, 15);
  for (const [slug, rule] of Object.entries(REQUIRED_KEY_SPECS_BY_CATEGORY)) {
    // A short list: what a buyer compares first.
    assert.ok(
      rule.keys.length >= 1 && rule.keys.length <= 4,
      `${slug}: 1-4 keys`
    );
    const names = rule.keys.flatMap((k) => [k.key, ...(k.aliases ?? [])]);
    assert.equal(
      new Set(names).size,
      names.length,
      `${slug}: no duplicate name`
    );
    for (const n of names)
      assert.match(n, /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/, `${slug}: ${n}`);
    assert.equal(
      names.some((n) => INTERNAL_KEY_SPEC_KEYS.has(n)),
      false,
      `${slug}: the audit key is never a required spec`
    );
  }
  assert.equal(REQUIRED_KEY_SPECS_BY_CATEGORY.smartphones!.store, 'key_specs');
  assert.equal(
    REQUIRED_KEY_SPECS_BY_CATEGORY.refrigerators!.store,
    'custom_fields'
  );
}

function testKeySpecsCategories(): void {
  const full = {
    chip: 'A18',
    ram: '8GB',
    storage: '256GB',
    battery: '4000 mAh',
  };
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'smartphones',
      brand: 'Samsung',
      keySpecs: full,
    }),
    []
  );
  // The audit key does not make an empty master look filled.
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'smartphones',
      brand: 'Honor',
      keySpecs: { price_spread_audit: { n: 1 } },
    }),
    ['chip', 'ram', 'storage', 'battery']
  );
  // Empty strings do not count; the custom_fields store is not read for a key_specs category.
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'earbuds',
      keySpecs: { battery: '  ' },
      customFields: { battery: '6 h' },
    }),
    ['battery']
  );
}

function testMakerDoesNotPublish(): void {
  const noRam = { chip: 'M4', storage: '256GB', screen: '11"' };
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'tablets',
      brand: 'Apple',
      keySpecs: noRam,
    }),
    []
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'tablets',
      brand: ' APPLE ',
      keySpecs: noRam,
    }),
    []
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'tablets',
      brand: 'Samsung',
      keySpecs: noRam,
    }),
    ['ram']
  );
  // The exception is per key: Apple still needs a chip.
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'tablets',
      brand: 'Apple',
      keySpecs: { storage: '1TB', screen: '13"' },
    }),
    ['chip']
  );
  assert.deepEqual(
    missingRequiredKeySpecs({ categorySlug: 'tablets', keySpecs: noRam }),
    ['ram']
  );
}

function testExceptionsForWhatTheMakerDoesNotState(): void {
  const noRam = { chip: 'x', storage: '256GB', battery: 'b' };
  // A phone sold in several RAM sizes for one storage variant: exempt by model key only.
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'smartphones',
      brand: 'Honor',
      modelKey: 'honor:600:256gb',
      keySpecs: noRam,
    }),
    []
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'smartphones',
      brand: 'Honor',
      modelKey: 'honor:600:512gb',
      keySpecs: noRam,
    }),
    ['ram']
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'smartphones',
      brand: 'Xiaomi',
      modelKey: 'xiaomi:17-pro-max:512gb',
      keySpecs: {
        chip: 'Snapdragon 8 Elite Gen 5',
        storage: '512GB',
        battery: '7500 mAh',
      },
    }),
    []
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'smartphones',
      brand: 'Xiaomi',
      modelKey: 'xiaomi:17-pro-max:1024gb',
      keySpecs: {
        chip: 'Snapdragon 8 Elite Gen 5',
        storage: '1TB',
        battery: '7500 mAh',
      },
    }),
    ['ram']
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'smartphones',
      brand: 'Honor',
      keySpecs: noRam,
    }),
    ['ram']
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'smartphones',
      modelKey: '__proto__',
      keySpecs: noRam,
    }),
    ['ram']
  );
  // Huawei's watch pages state no chip; another maker still needs one.
  const watch = { screen: 's', battery: 'b' };
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'smartwatches',
      brand: 'Huawei',
      keySpecs: watch,
    }),
    []
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'smartwatches',
      brand: 'Garmin',
      keySpecs: watch,
    }),
    ['chip']
  );
}

function testCustomFieldCategories(): void {
  // `false` is a stated fact ("no inverter"); aliases count.
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'refrigerators',
      customFields: {
        capacity_liters: 217,
        fridge_style: 'Ngăn đá trên',
        inverter: false,
      },
    }),
    []
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'refrigerators',
      customFields: { capacity_liters: 0 },
    }),
    ['door_style', 'inverter']
  );
  // Either capacity name states the air conditioner's size.
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'air-conditioners',
      customFields: { capacity_btu: 9000, inverter: true, two_way: false },
    }),
    []
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'air-conditioners',
      customFields: { inverter: true },
    }),
    ['hp_rating', 'two_way']
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'air-purifiers',
      customFields: { coverage_m2: 30 },
    }),
    ['cadr_m3h']
  );
  assert.deepEqual(missingRequiredKeySpecs({ categorySlug: 'cosmetics' }), [
    'volume_ml_g',
    'origin_country',
  ]);
}

function testUnknownCategoryAndHostileInput(): void {
  assert.deepEqual(missingRequiredKeySpecs({ categorySlug: 'places' }), []);
  assert.deepEqual(missingRequiredKeySpecs({ categorySlug: '__proto__' }), []);
  assert.deepEqual(
    missingRequiredKeySpecs({ categorySlug: 'constructor' }),
    []
  );
  assert.deepEqual(
    missingRequiredKeySpecs({
      categorySlug: 'earbuds',
      keySpecs: ['battery'] as unknown,
    }),
    ['battery']
  );
}

testRuleShape();
testKeySpecsCategories();
testMakerDoesNotPublish();
testExceptionsForWhatTheMakerDoesNotState();
testCustomFieldCategories();
testUnknownCategoryAndHostileInput();
console.log('required-key-specs tests passed');
