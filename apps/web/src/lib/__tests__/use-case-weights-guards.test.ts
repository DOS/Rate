import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  RatingCriterionKey,
  UseCasePresetId,
} from '@repo/shared-data/rules';
import {
  availableCategoryUseCasePresets,
  computeCustomWeightedScore5,
  defaultCategoryWeights,
  extractCategoryCriteriaScores,
  formatNormalizedWeightSummary,
  isDefaultCategoryWeights,
  mergeUseCaseQueryIntoSearch,
  normalizeCategoryWeights,
  parseUseCaseWeightsFromParams,
  parseWeightsParam,
  resolveCategoryPreset,
  resolveLocalizedPresetName,
  sanitizeSliderWeight,
  scoredCategoryCriteriaForProducts,
  serializeWeightsParam,
  sharedCategoryCriteriaForPair,
  toLegacyCriteriaWeights,
  toLegacyVersusPersona,
  type ActiveWeightMode,
  type CategoryCriteriaScores,
} from '@/lib/use-case-weights';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

class FakeWeightRecord {
  camera = 90;
  battery = 10;
  display = 50;
  performance = 50;
  screen = 4.9;
  rating_score = 4.9;
  officialScore5 = 4.9;
  preset = 'gaming';
  weights = 'camera:90,battery:10';
  gaming = 'Class Gaming';
  onlyCriteria = ['camera'];
  criteria_scores = {
    camera: { score: 4.9, writers: 20 },
  };
  expert_criteria_scores = {
    camera: 9.6,
  };
}

describe('use-case-weights prototype, sparse-array, and scoring guards (DOS/Rate#3077)', () => {
  it('stays client-safe with zero node:* imports, server imports, dashes, or /10 displays', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(
      path.resolve(dir, '../use-case-weights.ts'),
      'utf8'
    );
    assert.doesNotMatch(src, /['"]node:/);
    assert.doesNotMatch(src, /\bfrom\s+['"][^'"]*server\/rate/);
    assert.doesNotMatch(src, /[\u2013\u2014]|&mdash;|&ndash;/);
    assert.doesNotMatch(src, /\/10\b/);
  });

  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, revoked Proxies)', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      camera: 80,
      battery: 20,
      screen: 4.8,
      preset: 'gaming',
      weights: 'camera:80,battery:20',
      rating_score: 4.8,
      officialScore5: 4.8,
      criteria_scores: { camera: { score: 4.8, writers: 12 } },
    });
    const mapObj = Object.assign(new Map(), {
      camera: 80,
      battery: 20,
      preset: 'gaming',
      gaming: 'Map Gaming',
    });
    const setObj = Object.assign(new Set(), {
      camera: 80,
      battery: 20,
      preset: 'gaming',
    });
    const regexObj = Object.assign(/abc/, {
      camera: 80,
      battery: 20,
      preset: 'gaming',
    });
    const classObj = new FakeWeightRecord();

    const badRecords = [
      null,
      undefined,
      42,
      'text',
      dateObj,
      mapObj,
      setObj,
      regexObj,
      classObj,
      revObj.proxy,
    ];

    for (const bad of badRecords) {
      const norm = normalizeCategoryWeights(
        'smartphones',
        bad,
        revArr.proxy as unknown as readonly RatingCriterionKey[]
      );
      assert.equal(norm.wasAllZeroReset, true);
      assert.deepEqual(
        norm.sliderWeights,
        defaultCategoryWeights('smartphones')
      );

      assert.equal(
        isDefaultCategoryWeights('smartphones', 'custom', bad),
        true
      );
      assert.equal(serializeWeightsParam('smartphones', bad), '');

      const parsedState = parseUseCaseWeightsFromParams(
        'smartphones',
        bad as unknown as Record<string, string>,
        revArr.proxy as unknown as readonly RatingCriterionKey[]
      );
      assert.equal(parsedState.mode, 'default');

      const merged = mergeUseCaseQueryIntoSearch(
        '?slugs=a,b',
        'smartphones',
        'custom',
        bad
      );
      assert.equal(merged, '?slugs=a%2Cb');

      const extracted = extractCategoryCriteriaScores(
        bad as never,
        'smartphones',
        5,
        bad as never
      );
      assert.equal(extracted.camera, null);
      assert.equal(extracted.display, null);

      const shared = sharedCategoryCriteriaForPair(
        'smartphones',
        bad as unknown as CategoryCriteriaScores,
        bad as unknown as CategoryCriteriaScores
      );
      assert.deepEqual(shared, []);

      const scored = computeCustomWeightedScore5(
        'smartphones',
        bad as unknown as CategoryCriteriaScores,
        bad,
        bad as never
      );
      assert.equal(scored.customScore5, null);
      assert.equal(scored.displayedCustomScore5, null);
      assert.equal(scored.officialScore5, 0);

      const summary = formatNormalizedWeightSummary(
        'smartphones',
        bad as unknown as Record<RatingCriterionKey, number>,
        'en',
        bad as unknown as Record<RatingCriterionKey, string>,
        revArr.proxy as unknown as readonly RatingCriterionKey[]
      );
      assert.equal(summary, '');

      const presetName = resolveLocalizedPresetName(
        'smartphones',
        'gaming',
        'en',
        bad as unknown as Record<UseCasePresetId, string>
      );
      assert.ok(presetName.length > 0);
      assert.notEqual(presetName, 'Class Gaming');
      assert.notEqual(presetName, 'Map Gaming');

      const legacy = toLegacyCriteriaWeights('smartphones', bad);
      assert.equal(
        legacy.screen +
          legacy.performance +
          legacy.camera +
          legacy.battery +
          legacy.value,
        100
      );
    }

    assert.deepEqual(
      availableCategoryUseCasePresets(
        'smartphones',
        revArr.proxy as unknown as readonly RatingCriterionKey[]
      ),
      []
    );
    assert.deepEqual(
      scoredCategoryCriteriaForProducts('smartphones', revArr.proxy as never),
      []
    );
    assert.deepEqual(
      scoredCategoryCriteriaForProducts('smartphones', [
        revObj.proxy as never,
        dateObj as never,
        classObj as never,
      ]),
      []
    );
  });

  it('survives throwing getters on plain objects and array slots', () => {
    const throwingWeights: Record<string, unknown> = {};
    Object.defineProperty(throwingWeights, 'camera', {
      enumerable: true,
      get() {
        throw new Error('boom-camera');
      },
    });
    throwingWeights.battery = 100;

    const norm = normalizeCategoryWeights('smartphones', throwingWeights);
    assert.equal(norm.wasAllZeroReset, false);
    assert.equal(norm.sliderWeights.camera, 0);
    assert.equal(norm.sliderWeights.battery, 100);
    assert.equal(norm.normalizedPercent.battery, 100);

    const throwingProduct: Record<string, unknown> = {};
    Object.defineProperty(throwingProduct, 'criteria_scores', {
      enumerable: true,
      get() {
        throw new Error('boom-criteria');
      },
    });
    Object.defineProperty(throwingProduct, 'expert_criteria_scores', {
      enumerable: true,
      get() {
        throw new Error('boom-expert');
      },
    });
    Object.defineProperty(throwingProduct, 'metadata', {
      enumerable: true,
      get() {
        throw new Error('boom-meta');
      },
    });
    Object.defineProperty(throwingProduct, 'rating_score', {
      enumerable: true,
      get() {
        throw new Error('boom-rating');
      },
    });

    const throwingBreakdown: Record<string, unknown> = {};
    Object.defineProperty(throwingBreakdown, 'camera', {
      enumerable: true,
      get() {
        throw new Error('boom-breakdown');
      },
    });
    throwingBreakdown.battery = 4.4;

    const extracted = extractCategoryCriteriaScores(
      throwingProduct as never,
      undefined,
      5,
      throwingBreakdown as never
    );
    assert.equal(extracted.camera, null);
    assert.equal(extracted.battery, 4.4);

    const throwingCriteriaArr: unknown[] = ['camera'];
    Object.defineProperty(throwingCriteriaArr, '1', {
      enumerable: true,
      get() {
        throw new Error('boom-slot');
      },
    });
    const offered = availableCategoryUseCasePresets(
      'smartphones',
      throwingCriteriaArr as unknown as readonly RatingCriterionKey[]
    );
    assert.ok(offered.some((p) => p.id === 'camera'));

    const throwingParams: Record<string, unknown> = {};
    Object.defineProperty(throwingParams, 'weights', {
      enumerable: true,
      get() {
        throw new Error('boom-weights');
      },
    });
    Object.defineProperty(throwingParams, 'preset', {
      enumerable: true,
      get() {
        throw new Error('boom-preset');
      },
    });
    assert.equal(
      parseUseCaseWeightsFromParams('smartphones', throwingParams as never)
        .mode,
      'default'
    );

    const throwingOptions: Record<string, unknown> = {
      product: throwingProduct,
    };
    Object.defineProperty(throwingOptions, 'officialScore5', {
      enumerable: true,
      get() {
        throw new Error('boom-official');
      },
    });
    const customRes = computeCustomWeightedScore5(
      'smartphones',
      { battery: 4.5 },
      throwingWeights,
      throwingOptions as never
    );
    assert.equal(customRes.customScore5, 4.5);
    assert.equal(customRes.officialScore5, 0);
  });

  it('blocks Object.prototype pollution, Object.prototype.get/set, and Array.prototype index setters', () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;

    const defineNullProto = (
      target: object,
      key: PropertyKey,
      attrs: PropertyDescriptor
    ) => {
      const desc = Object.create(null) as PropertyDescriptor;
      for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
        (desc as Record<string, unknown>)[k] = attrs[k];
      }
      Object.defineProperty(target, key, desc);
    };

    try {
      defineNullProto(objProto, 'ambiance', {
        configurable: true,
        value: 99,
      });
      defineNullProto(objProto, 'camera', {
        configurable: true,
        value: 99,
      });
      defineNullProto(objProto, 'gaming', {
        configurable: true,
        value: 'Polluted Gaming Label',
      });
      defineNullProto(arrProto, '0', {
        configurable: true,
        get() {
          return 'camera';
        },
        set() {
          throw new Error('polluted Array.prototype[0] setter');
        },
      });
      defineNullProto(objProto, 'get', {
        configurable: true,
        value() {
          throw new Error('polluted Object.prototype.get');
        },
      });
      defineNullProto(objProto, 'set', {
        configurable: true,
        value() {
          throw new Error('polluted Object.prototype.set');
        },
      });
      const defaults = defaultCategoryWeights('smartphones');
      assert.equal(defaults.camera, 22);

      const norm = normalizeCategoryWeights('smartphones', {
        battery: 50,
        display: 50,
      });
      assert.equal(norm.wasAllZeroReset, false);
      assert.equal(norm.sliderWeights.camera, 0);
      assert.equal(norm.normalizedPercent.battery, 50);
      assert.equal(norm.normalizedPercent.display, 50);

      const legacy = toLegacyCriteriaWeights('smartphones', {
        battery: 100,
      });
      assert.equal(legacy.screen, 0);
      assert.equal(legacy.battery, 100);
      assert.equal(
        legacy.screen +
          legacy.performance +
          legacy.camera +
          legacy.battery +
          legacy.value,
        100
      );

      const emptyScores = extractCategoryCriteriaScores({}, 'smartphones');
      assert.equal(emptyScores.camera, null);

      const shared = sharedCategoryCriteriaForPair('smartphones', {}, {});
      assert.deepEqual(shared, []);

      const custom = computeCustomWeightedScore5(
        'smartphones',
        { battery: 4.6 },
        { battery: 100 },
        { officialScore5: 4.5 }
      );
      assert.equal(custom.customScore5, 4.6);
      assert.equal(custom.effectiveSharesPercent.battery, 100);

      // Sparse array must NOT read Array.prototype[0] = 'camera'
      const sparse = new Array<RatingCriterionKey>(5);
      assert.deepEqual(
        availableCategoryUseCasePresets('smartphones', sparse),
        []
      );
      assert.equal(
        parseUseCaseWeightsFromParams('smartphones', {
          preset: sparse as unknown as string[],
        }).mode,
        'default'
      );

      const presetName = resolveLocalizedPresetName(
        'smartphones',
        'gaming',
        'en',
        {}
      );
      assert.notEqual(presetName, 'Polluted Gaming Label');

      const summary = formatNormalizedWeightSummary(
        'smartphones',
        { battery: 100 },
        'en'
      );
      assert.ok(summary.includes('100%'));
      assert.ok(!summary.includes('99%'));

      const parsedWeights = parseWeightsParam('smartphones', 'battery:100');
      assert.ok(parsedWeights);
      assert.equal(parsedWeights.battery, 100);
      assert.equal(parsedWeights.camera, 0);
    } finally {
      delete objProto.get;
      delete objProto.set;
      delete objProto.ambiance;
      delete objProto.camera;
      delete objProto.gaming;
      delete arrProto['0'];
    }
  });

  it('handles sparse/huge arrays in dense own-index loops without hanging', () => {
    const hugeCriteria = new Array<RatingCriterionKey>(10_000_000);
    hugeCriteria[9_999_999] = 'camera';

    const presets = availableCategoryUseCasePresets(
      'smartphones',
      hugeCriteria
    );
    assert.ok(presets.some((p) => p.id === 'default'));
    assert.ok(presets.some((p) => p.id === 'camera'));

    const norm = normalizeCategoryWeights(
      'smartphones',
      { camera: 60, battery: 40 },
      hugeCriteria
    );
    assert.equal(norm.normalizedPercent.camera, 100);
    assert.equal(norm.normalizedPercent.battery, 0);

    const hugeItems = new Array<{
      product?: Record<string, unknown>;
    }>(10_000_000);
    hugeItems[5_000_000] = {
      product: {
        criteria_scores: {
          battery: { score: 4.5, writers: 10 },
        },
      },
    };
    const scoredKeys = scoredCategoryCriteriaForProducts(
      'smartphones',
      hugeItems as never
    );
    assert.deepEqual(scoredKeys, ['battery']);
  });

  it('rejects non-finite numbers and normalizes -0 to +0 across all scoring helpers', () => {
    assert.equal(Object.is(sanitizeSliderWeight(-0, 0), -0), false);
    assert.equal(sanitizeSliderWeight(-0, 0), 0);
    assert.equal(Object.is(sanitizeSliderWeight(-0.1, 0), -0), false);
    assert.equal(Object.is(sanitizeSliderWeight('-0', 0), -0), false);
    assert.equal(Object.is(sanitizeSliderWeight(Number.NaN, -0), -0), false);
    assert.equal(sanitizeSliderWeight(Number.POSITIVE_INFINITY, 25), 25);
    assert.equal(sanitizeSliderWeight(Number.NEGATIVE_INFINITY, 25), 25);
    assert.equal(sanitizeSliderWeight(25, Number.NaN), 25);

    const norm = normalizeCategoryWeights('smartphones', {
      camera: Number.NaN,
      battery: Number.POSITIVE_INFINITY,
      display: Number.NEGATIVE_INFINITY,
      performance: -0,
      value: 50,
    });
    assert.equal(norm.wasAllZeroReset, false);
    assert.equal(norm.sliderWeights.camera, 0);
    assert.equal(norm.sliderWeights.battery, 0);
    assert.equal(norm.sliderWeights.display, 0);
    assert.equal(Object.is(norm.sliderWeights.performance, -0), false);
    assert.equal(norm.normalizedPercent.value, 100);

    const shared = sharedCategoryCriteriaForPair(
      'smartphones',
      {
        camera: Number.POSITIVE_INFINITY,
        battery: Number.NaN,
        display: 6,
        performance: -0,
        value: 4.2,
      },
      {
        camera: 4.5,
        battery: 4.5,
        display: 4.5,
        performance: 4.5,
        value: 4.1,
      }
    );
    assert.deepEqual(shared, ['value']);

    const custom = computeCustomWeightedScore5(
      'smartphones',
      {
        camera: Number.NaN,
        battery: Number.POSITIVE_INFINITY,
        value: 4.4,
      },
      { camera: 50, battery: 50, value: 50 },
      { officialScore5: -0 }
    );
    assert.equal(custom.customScore5, 4.4);
    assert.equal(Object.is(custom.officialScore5, -0), false);
    assert.equal(Object.is(custom.displayedOfficialScore5, -0), false);

    const summary = formatNormalizedWeightSummary(
      'smartphones',
      {
        camera: Number.NaN,
        battery: Number.POSITIVE_INFINITY,
        value: 100,
      },
      'en'
    );
    assert.ok(summary.includes('100%'));
    assert.ok(!summary.includes('NaN'));
    assert.ok(!summary.includes('Infinity'));
  });

  it('rejects lone UTF-16 surrogates deterministically on repeated calls', () => {
    const high = 'camera\uD800';
    const low = '\uDC00gaming';

    for (let i = 0; i < 4; i += 1) {
      assert.equal(sanitizeSliderWeight(`50\uD800`, 12), 12);
      assert.equal(sanitizeSliderWeight(`\uDC0050`, 12), 12);
      assert.equal(resolveCategoryPreset('smartphones', high).id, 'default');
      assert.equal(resolveCategoryPreset('smartphones', low).id, 'default');
      assert.equal(
        resolveCategoryPreset(`laptops\uD800`, 'gaming').id,
        'gaming'
      );
      assert.equal(parseWeightsParam('smartphones', 'camera:50\uD800'), null);
      assert.equal(parseWeightsParam('smartphones', '\uDC00camera:50'), null);
      assert.equal(
        parseUseCaseWeightsFromParams('smartphones', `?preset=${low}`).mode,
        'default'
      );
      assert.equal(
        parseUseCaseWeightsFromParams('smartphones', { preset: high }).mode,
        'default'
      );
    }

    const merged = mergeUseCaseQueryIntoSearch(
      '?slugs=a\uD800,b',
      'smartphones',
      '__proto__' as unknown as ActiveWeightMode,
      { camera: 90, battery: 10 }
    );
    assert.equal(LONE_SURROGATE_RE.test(merged), false);
    assert.ok(!merged.includes('preset=__proto__'));

    const customName = resolveLocalizedPresetName(
      'smartphones',
      'custom',
      'en\uD800',
      undefined,
      'My\uD800Custom'
    );
    assert.equal(LONE_SURROGATE_RE.test(customName), false);
    assert.equal(customName, 'MyCustom');

    const summary = formatNormalizedWeightSummary(
      'smartphones',
      { camera: 100 },
      'en\uD800',
      { camera: 'Bad\uD800Label' }
    );
    assert.equal(LONE_SURROGATE_RE.test(summary), false);
    assert.ok(!summary.includes('Bad'));
  });

  it('preserves exact 5-star personalized weighting math and fallback semantics', () => {
    const res = computeCustomWeightedScore5(
      'smartphones',
      {
        camera: 4.8,
        battery: 4.2,
        display: null,
        performance: null,
        design: null,
        software: null,
        value: null,
      },
      { camera: 75, battery: 25 },
      { officialScore5: 4.4 }
    );
    // (4.8 * 75 + 4.2 * 25) / 100 = 4.65
    assert.equal(res.customScore5, 4.65);
    assert.equal(res.displayedCustomScore5, 4.7);
    assert.equal(res.officialScore5, 4.4);
    assert.equal(res.displayedOfficialScore5, 4.4);
    assert.equal(res.ratedCriteriaCount, 2);
    assert.deepEqual(res.effectiveSharesPercent, { camera: 75, battery: 25 });

    assert.equal(
      toLegacyVersusPersona('__proto__' as ActiveWeightMode),
      'custom'
    );
  });
});
