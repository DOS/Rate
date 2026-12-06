import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { KeySpecs, ProductSpecifications } from '@repo/shared-data';
import {
  getCategorySpecTemplate,
  type CategorySpecTemplate,
  type CriteriaRatings,
} from '@repo/shared-data/rules';
import {
  buildProductSpecGroups,
  compareRowIsShown,
  isEmptySpecValue,
  known5g,
  localizeSpecParts,
} from '@/lib/product-spec-rows';
import {
  getSpecUiDictionary,
  type SpecUiDictionary,
} from '@/lib/spec-localizer';
import {
  parseReviewV2Draft,
  reviewV2Errors,
  reviewV2InputFromDraft,
  reviewV2Star,
  splitEditCriteria,
  type ReviewV2Draft,
  type ReviewV2Input,
} from '@/lib/review-form-v2';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

class FakeRecord {
  display = { size_inch: 6.7, type: 'OLED' };
  hardware = { chipset: 'A18' };
  battery = { capacity_mah: 5000 };
  cellular = { has_5g: true };
  groups = ['display', 'hardware'];
  fields = getSpecUiDictionary('vi').fields;
  yes = 'Yes';
  no = 'No';
  supported = 'Supported';
  has5gYes = '5G';
  camera = 5;
  value = 5;
  sound = 5;
  verdict = 'Class verdict that is long enough to be valid.';
  pros = ['Class pro line that is valid'];
  cons = ['Class con line that is valid'];
  ratings = { sound: 5, value: 4 };
  points = { sound: { pros: ['Class sound pro'], cons: [] } };
}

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

describe('product-spec-rows and review-form-v2 guards (DOS/Rate#3122)', () => {
  it('stays client-safe with zero node:* imports, server imports, dashes, or /10 displays', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const rel of ['../product-spec-rows.ts', '../review-form-v2.ts']) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:*`);
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"][^'"]*server\/rate/,
        `${rel} must not import server/rate`
      );
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&mdash;|&ndash;/,
        `${rel} must not contain em/en dashes`
      );
      assert.doesNotMatch(
        src,
        /\/10\b/,
        `${rel} must not contain /10 rating displays`
      );
    }
  });

  it('rejects non-plain records and revoked Proxies in product-spec-rows', () => {
    const template = getCategorySpecTemplate('smartphones');
    const ui = getSpecUiDictionary('vi');

    const revArg = Proxy.revocable({}, {});
    revArg.revoke();
    const revSpecs = Proxy.revocable({}, {});
    revSpecs.revoke();
    const revSection = Proxy.revocable({}, {});
    revSection.revoke();
    const revTemplate = Proxy.revocable({}, {});
    revTemplate.revoke();
    const revUi = Proxy.revocable({}, {});
    revUi.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      display: { size_inch: 6.7 },
      screen_size_inch: 6.7,
      groups: ['display'],
    });
    const mapObj = Object.assign(new Map(), {
      display: { size_inch: 6.7 },
      groups: ['display'],
    });
    const setObj = Object.assign(new Set(), {
      display: { size_inch: 6.7 },
      groups: ['display'],
    });
    const regexObj = Object.assign(/abc/, {
      display: { size_inch: 6.7 },
    });
    const classObj = new FakeRecord();

    // Non-plain top-level arg, template, or ui returns []
    for (const bad of [
      null,
      undefined,
      123,
      'bad',
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      revArg.proxy,
    ]) {
      assert.deepEqual(
        buildProductSpecGroups(
          bad as unknown as Parameters<typeof buildProductSpecGroups>[0]
        ),
        []
      );
      assert.deepEqual(
        buildProductSpecGroups({
          specs: { display: { type: 'OLED' } } as ProductSpecifications,
          keySpecs: {},
          product: {},
          template: bad as unknown as CategorySpecTemplate,
          ui,
          locale: 'vi',
        }),
        []
      );
      assert.deepEqual(
        buildProductSpecGroups({
          specs: { display: { type: 'OLED' } } as ProductSpecifications,
          keySpecs: {},
          product: {},
          template,
          ui: bad as unknown as SpecUiDictionary,
          locale: 'vi',
        }),
        []
      );
    }

    // Non-plain specs / nested sections / keySpecs / product are ignored
    for (const bad of [
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      revSpecs.proxy,
    ]) {
      assert.deepEqual(
        buildProductSpecGroups({
          specs: bad as unknown as ProductSpecifications,
          keySpecs: bad as unknown as KeySpecs,
          product: bad as unknown as { screen_size_inch?: number },
          template,
          ui,
          locale: 'vi',
        }),
        []
      );
    }

    const withBadSection = buildProductSpecGroups({
      specs: {
        display: revSection.proxy,
        hardware: classObj,
        battery: { capacity_mah: 5000 },
      } as unknown as ProductSpecifications,
      keySpecs: {},
      product: {},
      template,
      ui,
      locale: 'vi',
    });
    assert.deepEqual(
      withBadSection.map((g) => g.group),
      ['battery']
    );

    // compareRowIsShown & localizeSpecParts reject non-arrays & revoked Proxies
    assert.equal(
      compareRowIsShown(revArr.proxy as unknown as string[], false),
      false
    );
    assert.equal(compareRowIsShown(null as unknown as string[], true), false);
    assert.equal(
      compareRowIsShown(classObj as unknown as string[], false),
      false
    );
    assert.deepEqual(
      localizeSpecParts(revArr.proxy as unknown as string[], 'cs'),
      { value: '' }
    );
    assert.deepEqual(localizeSpecParts(dateObj as unknown as string[], 'vi'), {
      value: '',
    });
    assert.equal(isEmptySpecValue(revArg.proxy as unknown as string), true);
    assert.equal(known5g(revArg.proxy, dateObj), null);
  });

  it('survives throwing getters across product-spec-rows inputs and array slots', () => {
    const template = getCategorySpecTemplate('smartphones');
    const ui = getSpecUiDictionary('vi');

    const throwingSpecs: Record<string, unknown> = {
      battery: { capacity_mah: 4500 },
    };
    for (const key of ['display', 'hardware', 'camera', 'cellular', 'design']) {
      Object.defineProperty(throwingSpecs, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }
    const throwingDisplay: Record<string, unknown> = {};
    Object.defineProperty(throwingDisplay, 'size_inch', {
      enumerable: true,
      get() {
        throw new Error('boom:size_inch');
      },
    });
    const throwingProduct: Record<string, unknown> = { ram_gb: 12 };
    Object.defineProperty(throwingProduct, 'screen_size_inch', {
      enumerable: true,
      get() {
        throw new Error('boom:screen');
      },
    });

    const groups = buildProductSpecGroups({
      specs: throwingSpecs as unknown as ProductSpecifications,
      keySpecs: {} as KeySpecs,
      product: throwingProduct,
      template,
      ui,
      locale: 'vi',
    });
    assert.deepEqual(
      groups.map((g) => g.group),
      ['hardware', 'battery']
    );

    // Throwing slots in compareRowIsShown and localizeSpecParts
    const throwingArr: unknown[] = ['LTE'];
    Object.defineProperty(throwingArr, '1', {
      enumerable: true,
      get() {
        throw new Error('boom:slot-1');
      },
    });
    throwingArr[2] = '5G';
    assert.equal(compareRowIsShown(throwingArr as string[], true), true);
    assert.equal(
      localizeSpecParts(throwingArr as string[], 'en').value,
      'LTE | 5G'
    );

    // Proxy whose ownKeys throws
    const throwingKeysProxy = new Proxy(['LTE'], {
      ownKeys() {
        throw new Error('boom:ownKeys');
      },
    });
    assert.equal(
      compareRowIsShown(throwingKeysProxy as unknown as string[], false),
      false
    );
    assert.deepEqual(
      localizeSpecParts(throwingKeysProxy as unknown as string[], 'en'),
      { value: '' }
    );
  });

  it('blocks prototype pollution, unsafe keys, Object.prototype.get/set, and Array.prototype setters in product-spec-rows', () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;
    const template = getCategorySpecTemplate('smartphones');
    const ui = getSpecUiDictionary('vi');
    let pollutedSetterHits = 0;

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
      defineRaw(objProto, 'display', {
        configurable: true,
        value: { type: 'Polluted OLED' },
      });
      defineRaw(objProto, 'chipset', {
        configurable: true,
        value: 'Polluted Chip',
      });
      defineRaw(objProto, 'has_5g', {
        configurable: true,
        value: true,
      });
      defineRaw(arrProto, '0', {
        configurable: true,
        writable: true,
        value: 'Polluted Array Slot 0',
      });
      defineRaw(arrProto, '1', {
        configurable: true,
        set() {
          pollutedSetterHits += 1;
          throw new Error('Array.prototype[1] setter must never run');
        },
      });

      // Empty specs must not inherit Object.prototype.display / chipset / has_5g
      const emptyGroups = buildProductSpecGroups({
        specs: { hardware: {} } as ProductSpecifications,
        keySpecs: {},
        product: {},
        template,
        ui,
        locale: 'vi',
      });
      assert.deepEqual(emptyGroups, []);
      assert.equal(pollutedSetterHits, 0);

      // Unsafe group names in template.groups are ignored
      const unsafeTemplate = {
        ...template,
        groups: [
          '__proto__',
          'constructor',
          'prototype',
          'battery',
          'hardware',
        ],
      } as unknown as CategorySpecTemplate;
      const safeGroups = buildProductSpecGroups({
        specs: {
          battery: { capacity_mah: 5000 },
          hardware: { chipset: 'Snapdragon 8' },
        } as ProductSpecifications,
        keySpecs: {},
        product: {},
        template: unsafeTemplate,
        ui,
        locale: 'vi',
      });
      assert.deepEqual(
        safeGroups.map((g) => g.group),
        ['battery', 'hardware']
      );
      assert.equal(pollutedSetterHits, 0);

      // Sparse arrays with hole at index 0 must not read Array.prototype[0]
      const sparseCompare = new Array<string>(3);
      sparseCompare[2] = '-';
      assert.equal(compareRowIsShown(sparseCompare, false), false);

      const sparseParts = new Array<string>(3);
      sparseParts[2] = 'Titanium frame';
      assert.equal(
        localizeSpecParts(sparseParts, 'en').value,
        'Titanium frame'
      );
      assert.equal(pollutedSetterHits, 0);
    } finally {
      delete objProto.get;
      delete objProto.set;
      delete objProto.display;
      delete objProto.chipset;
      delete objProto.has_5g;
      delete arrProto['0'];
      delete arrProto['1'];
    }
  });

  it('handles sparse/huge arrays in product-spec-rows without scanning holes', () => {
    const watch = createHoleWatch();

    const sparseCompare = new Array<string>(10_000_000);
    sparseCompare[9_999_998] = 'LTE';
    sparseCompare[9_999_999] = '5G';
    (sparseCompare as unknown as Record<string, unknown>)['-1'] = 'ignored';
    (sparseCompare as unknown as Record<string, unknown>)['01'] = 'ignored';
    (sparseCompare as unknown as Record<string, unknown>).extra = 'ignored';
    assert.equal(compareRowIsShown(watch.track(sparseCompare), true), true);

    const sparseParts = new Array<string>(10_000_000);
    sparseParts[9_999_998] = '4K@60fps';
    sparseParts[9_999_999] = 'Dual LED';
    (sparseParts as unknown as Record<string, unknown>)['01'] = 'ignored';
    assert.equal(
      localizeSpecParts(watch.track(sparseParts), 'en').value,
      '4K@60fps | Dual LED'
    );

    const sparseGroups = new Array<string>(10_000_000);
    sparseGroups[9_999_999] = 'battery';
    const baseTemplate = getCategorySpecTemplate('smartphones');
    const result = buildProductSpecGroups({
      specs: { battery: { capacity_mah: 5200 } } as ProductSpecifications,
      keySpecs: {},
      product: {},
      template: {
        ...baseTemplate,
        groups: watch.track(sparseGroups),
      } as unknown as CategorySpecTemplate,
      ui: getSpecUiDictionary('vi'),
      locale: 'vi',
    });
    assert.deepEqual(
      result.map((g) => g.group),
      ['battery']
    );

    assert.ok(watch.indexReads > 0, 'tracked sparse arrays were never read');
    watch.assertNoHoleScan();
  });

  it('rejects non-finite numbers, normalizes -0, and strips lone surrogates in product-spec-rows', () => {
    const high = '\uD800';
    const low = '\uDC00';
    const emoji = '📱';

    // Non-finite numbers and -0 are rejected from unit-formatted fields
    const nonFiniteGroups = buildProductSpecGroups({
      specs: {
        display: {
          size_inch: Number.POSITIVE_INFINITY,
          refresh_rate_hz: Number.NaN,
          ppi: Number.NEGATIVE_INFINITY,
        },
        hardware: { ram_gb: -0, storage_gb: Number.POSITIVE_INFINITY },
        battery: {
          capacity_mah: Number.NaN,
          fast_charging_w: Number.POSITIVE_INFINITY,
        },
        design: { weight_g: Number.NEGATIVE_INFINITY },
        regulatory: { sar_head: Number.NaN as unknown as string },
      } as unknown as ProductSpecifications,
      keySpecs: {},
      product: {
        screen_size_inch: Number.NaN,
        ram_gb: Number.POSITIVE_INFINITY,
        storage_gb: -0,
        battery_mah: Number.NEGATIVE_INFINITY,
      },
      template: getCategorySpecTemplate('smartphones'),
      ui: getSpecUiDictionary('vi'),
      locale: 'vi',
    });
    assert.deepEqual(nonFiniteGroups, []);

    // localizeSpecParts drops non-finite numbers and symbols, normalizes -0 to "0"
    assert.equal(
      localizeSpecParts(
        [
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
          -0,
          Symbol('x') as unknown as string,
        ],
        'en'
      ).value,
      '0'
    );

    // Repeated calls verify stateless non-global regex for .test()
    for (let i = 0; i < 4; i += 1) {
      assert.equal(isEmptySpecValue(`${high}`), true);
      assert.equal(isEmptySpecValue(`${low}-${high}`), true);
      assert.equal(isEmptySpecValue(`${emoji}`), false);
      assert.equal(known5g(`yes${high}`, null), null);
      assert.equal(known5g(`${low}true`, false), false);
      assert.equal(known5g('yes', false), true);

      const parts = localizeSpecParts(
        [`Glass ${emoji}${high}`, `${low}Titanium`],
        'en'
      );
      assert.equal(LONE_SURROGATE_RE.test(parts.value), false);
      assert.ok(parts.value.includes(emoji));

      const built = buildProductSpecGroups({
        specs: {
          hardware: { chipset: `Apple A18 ${emoji}${high}` },
          camera: {
            video_recording: `4K${high}`,
            flash: `${low}LED`,
          },
        } as ProductSpecifications,
        keySpecs: {},
        product: {},
        template: getCategorySpecTemplate('smartphones'),
        ui: getSpecUiDictionary('en'),
        locale: `en${high}`,
      });
      for (const group of built) {
        for (const row of group.rows) {
          assert.equal(LONE_SURROGATE_RE.test(row.label), false);
          assert.equal(LONE_SURROGATE_RE.test(row.value), false);
        }
      }
      assert.ok(
        built
          .find((g) => g.group === 'hardware')
          ?.rows[0]?.value.includes(emoji)
      );
    }
  });

  it('rejects non-plain records and revoked Proxies in review-form-v2', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      sound: 5,
      value: 4,
      verdict: 'Date verdict that is long enough.',
    });
    const mapObj = Object.assign(new Map(), { sound: 5, value: 4 });
    const setObj = Object.assign(new Set(), { sound: 5, value: 4 });
    const regexObj = Object.assign(/abc/, { sound: 5, value: 4 });
    const classObj = new FakeRecord();

    for (const bad of [
      null,
      undefined,
      123,
      'text',
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      revObj.proxy,
    ]) {
      const errs = reviewV2Errors('earbuds', bad as unknown as ReviewV2Input);
      assert.ok(errs.length > 0);
      assert.equal(
        reviewV2Star('earbuds', bad as unknown as CriteriaRatings),
        null
      );
      const split = splitEditCriteria(
        'earbuds',
        bad as unknown as Record<string, unknown>,
        bad as unknown as Record<
          string,
          { pros?: readonly string[]; cons?: readonly string[] }
        >,
        7
      );
      assert.deepEqual(split, { ratings: {}, points: {}, dropped: [] });

      const fromDraft = reviewV2InputFromDraft(bad as unknown as ReviewV2Draft);
      assert.deepEqual(fromDraft, {
        criteriaRatings: {},
        verdict: '',
        pros: [],
        cons: [],
      });
    }

    // Revoked Proxy inside criterionPoints or pros/cons never throws
    const nestedBadErrs = reviewV2Errors('smartphones', {
      criteriaRatings: {
        performance: 4,
        camera: 4,
        battery: 5,
        display: 4,
        design: 4,
        value: 4,
      },
      verdict: 'Hợp người chụp ảnh nhiều, không hợp người chơi game nặng.',
      pros: ['Pin dùng trọn ngày'],
      cons: ['Giá hơi cao so với cấu hình'],
      criterionPoints: {
        battery: {
          pros: revArr.proxy as unknown as string[],
          cons: classObj as unknown as string[],
        },
        camera: revObj.proxy as unknown as { pros: string[] },
      },
    });
    assert.ok(nestedBadErrs.some((e) => e.field === 'points.battery'));
    assert.ok(nestedBadErrs.some((e) => e.field === 'points.camera'));
  });

  it('survives throwing getters across review-form-v2 functions', () => {
    const throwingInput: Record<string, unknown> = {};
    for (const key of [
      'criteriaRatings',
      'verdict',
      'pros',
      'cons',
      'criterionPoints',
    ]) {
      Object.defineProperty(throwingInput, key, {
        enumerable: true,
        get() {
          throw new Error(`boom:${key}`);
        },
      });
    }
    assert.ok(
      reviewV2Errors('smartphones', throwingInput as unknown as ReviewV2Input)
        .length > 0
    );

    const throwingRatings: Record<string, unknown> = { sound: 5 };
    Object.defineProperty(throwingRatings, 'value', {
      enumerable: true,
      get() {
        throw new Error('boom:value');
      },
    });
    assert.equal(
      reviewV2Star('earbuds', throwingRatings as CriteriaRatings),
      5
    );

    const throwingPoints: Record<string, unknown> = {};
    Object.defineProperty(throwingPoints, 'sound', {
      enumerable: true,
      get() {
        throw new Error('boom:points.sound');
      },
    });
    const split = splitEditCriteria(
      'earbuds',
      throwingRatings,
      throwingPoints as Record<
        string,
        { pros?: readonly string[]; cons?: readonly string[] }
      >,
      7
    );
    assert.deepEqual(split.ratings, { sound: 5 });
    assert.deepEqual(split.points, {});

    const throwingDraft: Record<string, unknown> = {
      ratings: throwingRatings,
      points: throwingPoints,
      verdict: '  Valid draft verdict  ',
      pros: ['Pin trâu'],
      cons: ['Hơi nặng'],
    };
    Object.defineProperty(throwingDraft, 'comment', {
      enumerable: true,
      get() {
        throw new Error('boom:comment');
      },
    });
    const input = reviewV2InputFromDraft(
      throwingDraft as unknown as ReviewV2Draft
    );
    assert.deepEqual(input.criteriaRatings, { sound: 5 });
    assert.equal(input.verdict, 'Valid draft verdict');

    // Throwing Proxy ownKeys
    const throwingKeysObj = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('boom:ownKeys');
        },
      }
    );
    assert.equal(
      reviewV2Star('earbuds', throwingKeysObj as CriteriaRatings),
      null
    );
    assert.deepEqual(
      splitEditCriteria('earbuds', throwingKeysObj, throwingKeysObj, 7),
      { ratings: {}, points: {}, dropped: [] }
    );
  });

  it('blocks prototype pollution, unsafe keys, Object.prototype.get/set, and Array.prototype setters in review-form-v2', () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;
    let pollutedSetterHits = 0;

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
      defineRaw(objProto, 'sound', {
        configurable: true,
        get() {
          return 5;
        },
        set() {
          pollutedSetterHits += 1;
          throw new Error('Object.prototype.sound setter must never run');
        },
      });
      defineRaw(objProto, 'battery', {
        configurable: true,
        get() {
          return 5;
        },
        set() {
          pollutedSetterHits += 1;
          throw new Error('Object.prototype.battery setter must never run');
        },
      });
      defineRaw(arrProto, '0', {
        configurable: true,
        writable: true,
        value: 'Polluted line from Array.prototype[0]',
      });
      defineRaw(arrProto, '1', {
        configurable: true,
        set() {
          pollutedSetterHits += 1;
          throw new Error('Array.prototype[1] setter must never run');
        },
      });

      const parsed = parseReviewV2Draft(
        '{"ratings":{"sound":4.5,"__proto__":5,"constructor":4},"points":{"sound":{"pros":["Pin tot","Am ro"],"cons":["Hoi nang"]},"__proto__":{"pros":["x"],"cons":[]}},"verdict":"Tot trong tam gia","pros":["Pin tot","Am ro"],"cons":["Hoi nang"],"comment":"Ghi chu"}',
        'earbuds'
      );
      assert.ok(parsed);
      assert.deepEqual(parsed.ratings, { sound: 4.5 });
      assert.deepEqual(parsed.points, {
        sound: { pros: ['Pin tot', 'Am ro'], cons: ['Hoi nang'] },
      });
      assert.equal(pollutedSetterHits, 0);

      const fromDraft = reviewV2InputFromDraft(parsed);
      assert.deepEqual(fromDraft.criteriaRatings, { sound: 4.5 });
      assert.deepEqual(fromDraft.criterionPoints, {
        sound: { pros: ['Pin tot', 'Am ro'], cons: ['Hoi nang'] },
      });
      assert.equal(pollutedSetterHits, 0);

      const split = splitEditCriteria(
        'earbuds',
        { sound: 4.5 },
        { sound: { pros: ['Pin tot', 'Am ro'], cons: ['Hoi nang'] } },
        7
      );
      assert.deepEqual(split.ratings, { sound: 4.5 });
      assert.deepEqual(split.points, {
        sound: { pros: ['Pin tot', 'Am ro'], cons: ['Hoi nang'] },
      });
      assert.equal(pollutedSetterHits, 0);

      // Sparse criterionPoints pros with hole at 0 must not read Array.prototype[0]
      const sparsePros = new Array<string>(3);
      defineRaw(sparsePros, '2', {
        value: 'Sạc nhanh ổn định',
        writable: true,
        enumerable: true,
        configurable: true,
      });
      const errs = reviewV2Errors('smartphones', {
        criteriaRatings: {
          performance: 4,
          camera: 4,
          battery: 5,
          display: 4,
          design: 4,
          value: 4,
        },
        verdict: 'Hợp người chụp ảnh nhiều, không hợp người chơi game nặng.',
        pros: ['Pin dùng trọn ngày', 'Camera chụp đêm tốt'],
        cons: ['Giá hơi cao so với cấu hình'],
        criterionPoints: {
          battery: { pros: sparsePros, cons: [] },
        },
      });
      assert.deepEqual(errs, []);
      assert.equal(pollutedSetterHits, 0);

      // reviewV2Star must not read polluted Object.prototype.sound on empty ratings
      assert.equal(reviewV2Star('earbuds', {}), null);
      assert.equal(pollutedSetterHits, 0);
    } finally {
      delete objProto.get;
      delete objProto.set;
      delete objProto.sound;
      delete objProto.battery;
      delete arrProto['0'];
      delete arrProto['1'];
    }
  });

  it('handles sparse/huge arrays in review-form-v2 without scanning holes', () => {
    const watch = createHoleWatch();

    const sparseCritPros = new Array<string>(10_000_000);
    sparseCritPros[9_999_999] = 'Sạc rất nhanh';
    const sparseCritCons = new Array<string>(10_000_000);
    sparseCritCons[9_999_999] = 'Hơi nóng khi sạc';

    const errs = reviewV2Errors('smartphones', {
      criteriaRatings: {
        performance: 4,
        camera: 4,
        battery: 5,
        display: 4,
        design: 4,
        value: 4,
      },
      verdict: 'Hợp người chụp ảnh nhiều, không hợp người chơi game nặng.',
      pros: ['Pin dùng trọn ngày'],
      cons: ['Giá hơi cao so với cấu hình'],
      criterionPoints: {
        battery: {
          pros: watch.track(sparseCritPros),
          cons: watch.track(sparseCritCons),
        },
      },
    });
    assert.ok(errs.some((e) => e.field === 'points.battery.pros'));
    assert.ok(errs.some((e) => e.field === 'points.battery.cons'));

    const sparseSplitPros = new Array<string>(10_000_000);
    sparseSplitPros[9_999_999] = 'Pin bền lâu';
    (sparseSplitPros as unknown as Record<string, unknown>)['-1'] = 'ignored';
    (sparseSplitPros as unknown as Record<string, unknown>)['01'] = 'ignored';
    const split = splitEditCriteria(
      'smartphones',
      { battery: 5 },
      { battery: { pros: watch.track(sparseSplitPros), cons: [] } },
      7
    );
    assert.deepEqual(split.points, {
      battery: { pros: ['Pin bền lâu'], cons: [] },
    });

    const sparseDraftPros = new Array<string>(10_000_000);
    sparseDraftPros[9_999_999] = '  Màn hình sáng  ';
    const fromDraft = reviewV2InputFromDraft({
      ratings: { battery: 5 },
      verdict: 'Tot trong tam gia',
      pros: watch.track(sparseDraftPros),
      cons: ['Hơi nặng'],
      points: {},
      comment: '',
    });
    assert.deepEqual(fromDraft.pros, ['Màn hình sáng']);

    assert.ok(watch.indexReads > 0, 'tracked sparse arrays were never read');
    watch.assertNoHoleScan();
  });

  it('rejects non-finite numbers, normalizes -0, and strips lone surrogates in review-form-v2', () => {
    const high = '\uD800';
    const low = '\uDC00';
    const emoji = '🎧';

    assert.equal(
      reviewV2Star('earbuds', {
        sound: Number.NaN,
        value: Number.POSITIVE_INFINITY,
      }),
      null
    );

    const splitNonFinite = splitEditCriteria(
      'earbuds',
      {
        sound: Number.NaN,
        value: Number.POSITIVE_INFINITY,
        comfort: Number.NEGATIVE_INFINITY,
        battery: -0,
      },
      null,
      Number.NaN
    );
    assert.deepEqual(splitNonFinite, { ratings: {}, points: {}, dropped: [] });

    const draftNonFinite = reviewV2InputFromDraft({
      ratings: {
        sound: -0,
        value: Number.NaN,
        battery: Number.POSITIVE_INFINITY,
      },
      verdict: `Verdict ${emoji}${high}`,
      pros: [`Pro ${emoji}${low}`],
      cons: [`Con ${high}`],
      points: {
        sound: { pros: [`Sound ${high}${emoji}`], cons: [] },
      },
      comment: '',
    });
    assert.equal(Object.is(draftNonFinite.criteriaRatings.sound, 0), true);
    assert.equal('value' in draftNonFinite.criteriaRatings, false);
    assert.equal('battery' in draftNonFinite.criteriaRatings, false);

    // Repeated calls verify stateless non-global regex for .test()
    for (let i = 0; i < 4; i += 1) {
      assert.equal(LONE_SURROGATE_RE.test(draftNonFinite.verdict), false);
      assert.ok(draftNonFinite.verdict.includes(emoji));
      assert.equal(LONE_SURROGATE_RE.test(draftNonFinite.pros[0]!), false);
      assert.ok(draftNonFinite.pros[0]!.includes(emoji));

      // Surrogate pair straddling MAX_DRAFT_LINE_LENGTH (1000) is not split into a lone surrogate
      const boundaryStr = `${'a'.repeat(999)}${emoji}tail`;
      const parsed = parseReviewV2Draft(
        JSON.stringify({
          ratings: { sound: 4.5 },
          verdict: `Verdict ${emoji}${high}`,
          pros: [boundaryStr],
          cons: [`Con ${low}`],
          points: {
            sound: { pros: [`Point ${high}${emoji}`], cons: [] },
          },
          comment: `Comment ${low}${emoji}`,
        }),
        `earbuds${high}`
      );
      assert.ok(parsed);
      assert.deepEqual(parsed.ratings, { sound: 4.5 });
      assert.equal(LONE_SURROGATE_RE.test(parsed.verdict), false);
      assert.equal(LONE_SURROGATE_RE.test(parsed.pros[0]!), false);
      assert.equal(LONE_SURROGATE_RE.test(parsed.cons[0]!), false);
      assert.equal(LONE_SURROGATE_RE.test(parsed.comment), false);
      assert.equal(
        LONE_SURROGATE_RE.test(parsed.points.sound?.pros[0] ?? ''),
        false
      );
      assert.ok(parsed.verdict.includes(emoji));
    }
  });
});
