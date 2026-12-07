import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RatingCriterionKey } from '@repo/shared-data/rules';
import {
  formatStorageLabel,
  getCategoryFilterSchema,
  localizeCategoryFilterSchema,
  type CategoryFilterSchema,
} from '@/lib/category-filters';
import {
  availableCategoryUseCasePresets,
  computeCustomWeightedScore5,
  extractCategoryCriteriaScores,
  formatNormalizedWeightSummary,
  mergeUseCaseQueryIntoSearch,
  normalizeCategoryWeights,
  parseUseCaseWeightsFromParams,
  parseWeightsParam,
  resolveCategoryPreset,
  resolveLocalizedPresetName,
  sanitizeSliderWeight,
  scoredCategoryCriteriaForProducts,
  sharedCategoryCriteriaForPair,
  toLegacyCriteriaWeights,
  type ActiveWeightMode,
} from '@/lib/use-case-weights';
import {
  PERSONA_WEIGHTS,
  computeVersusResult,
  computeVersusWeightedResult,
  resolveVersusPersona,
  sanitizeVersusScore5,
  versusAvailablePersonas,
  versusCategoryCriteriaHeadToHead,
  versusCriteriaHeadToHead,
  versusCriterionScore5,
  type CriteriaWeights,
  type PersonaPresetKey,
  type ScoredVersusItem,
} from '@/lib/versus-score';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const echoT = (key: string): string => key;

function defineNullDesc(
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

function makeVersusItem(
  overrides: Partial<ScoredVersusItem> = {}
): ScoredVersusItem {
  return {
    slug: 'phone-a',
    name: 'Phone A',
    brand: 'BrandA',
    model: 'A1',
    categorySlug: 'smartphones',
    categoryPath: '/smartphones',
    productHref: '/smartphones/phone-a',
    thumbnail: '',
    userScore5: 4.5,
    expertScore10: 8.6,
    combinedScore5: 4.4,
    activeScore5: 4.5,
    activeScore10: 9.0,
    authenticReviewCount: 50,
    filteredNoiseReviewCount: 2,
    minPrice: 15_000_000,
    maxPrice: 17_000_000,
    merchantCount: 4,
    criteria: {
      screen: 4.5,
      performance: 4.6,
      camera: 4.2,
      battery: 4.4,
      value: 4.3,
    },
    rankCriteria: {
      screen: 4.5,
      performance: 4.6,
      camera: 4.2,
      battery: 4.4,
      value: 4.3,
    },
    categoryCriteria: {
      display: 4.5,
      performance: 4.6,
      camera: 4.2,
      battery: 4.4,
      value: 4.3,
    },
    rankCategoryCriteria: {
      display: 4.5,
      performance: 4.6,
      camera: 4.2,
      battery: 4.4,
      value: 4.3,
    },
    product: {} as ScoredVersusItem['product'],
    ...overrides,
  };
}

describe('filters, weights, and versus combined hardening guards (DOS/Rate#3266)', () => {
  it('keeps all three modules free of node:* imports, dashes, unbounded spreads, and ten-scale displays', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const tenScaleRe = new RegExp('\\/' + '10\\b');
    for (const rel of [
      '../category-filters.ts',
      '../use-case-weights.ts',
      '../versus-score.ts',
    ]) {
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
        tenScaleRe,
        `${rel} must not contain ten-scale rating displays`
      );
      assert.doesNotMatch(
        src,
        /Math\.(?:min|max)\s*\(\s*\.\.\./,
        `${rel} must not use unbounded Math.min/max spreads`
      );
      assert.doesNotMatch(
        src,
        /\.push\s*\(\s*\.\.\./,
        `${rel} must not use unbounded .push spreads`
      );
    }
  });

  it('catches revoked Proxies, throwing getters, and unsafe prototype keys across all three modules', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    // category-filters
    const revLocalized = localizeCategoryFilterSchema(
      revObj.proxy as unknown as CategoryFilterSchema,
      echoT
    );
    assert.equal(revLocalized.categorySlug, 'smartphones');
    assert.equal(
      getCategoryFilterSchema('laptops', revArr.proxy as unknown as string[])
        .categorySlug,
      'laptops'
    );

    const unsafePreset: Record<string, unknown> = {
      id: 'p1',
      minVnd: 1_000_000,
      maxVnd: 5_000_000,
    };
    defineNullDesc(unsafePreset, '__proto__', {
      enumerable: true,
      configurable: true,
      value: { polluted: true },
    });
    defineNullDesc(unsafePreset, 'constructor', {
      enumerable: true,
      configurable: true,
      value: 'bad',
    });
    defineNullDesc(unsafePreset, 'toString', {
      enumerable: true,
      configurable: true,
      value: 'bad',
    });
    defineNullDesc(unsafePreset, 'valueOf', {
      enumerable: true,
      configurable: true,
      value: 'bad',
    });
    defineNullDesc(unsafePreset, 'boom', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('preset getter boom');
      },
    });

    const locUnsafe = localizeCategoryFilterSchema(
      {
        ...getCategoryFilterSchema('smartphones'),
        pricePresets: [unsafePreset],
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.equal(locUnsafe.pricePresets.length, 1);
    assert.equal(Object.hasOwn(locUnsafe.pricePresets[0]!, '__proto__'), false);
    assert.equal(
      Object.hasOwn(locUnsafe.pricePresets[0]!, 'constructor'),
      false
    );
    assert.equal(Object.hasOwn(locUnsafe.pricePresets[0]!, 'toString'), false);
    assert.equal(Object.hasOwn(locUnsafe.pricePresets[0]!, 'valueOf'), false);

    // use-case-weights
    assert.equal(
      normalizeCategoryWeights(
        'smartphones',
        revObj.proxy,
        revArr.proxy as unknown as readonly RatingCriterionKey[]
      ).wasAllZeroReset,
      true
    );
    assert.equal(
      parseUseCaseWeightsFromParams('smartphones', revObj.proxy as never).mode,
      'default'
    );
    assert.deepEqual(
      scoredCategoryCriteriaForProducts('smartphones', revArr.proxy as never),
      []
    );
    assert.equal(
      computeCustomWeightedScore5(
        'smartphones',
        revObj.proxy as never,
        revObj.proxy,
        revObj.proxy as never
      ).customScore5,
      null
    );

    // versus-score
    const revVersus = computeVersusResult(
      revObj.proxy as unknown as ScoredVersusItem,
      revObj.proxy as unknown as ScoredVersusItem,
      '__proto__' as unknown as PersonaPresetKey,
      revObj.proxy as unknown as CriteriaWeights
    );
    assert.equal(revVersus.appliedPersona, 'default');
    assert.equal(revVersus.overall.finalA, 0);
    assert.equal(revVersus.overall.finalB, 0);
    const revPersona = resolveVersusPersona(
      revObj.proxy as unknown as ScoredVersusItem,
      revObj.proxy as unknown as ScoredVersusItem,
      '__proto__' as unknown as PersonaPresetKey,
      revObj.proxy as unknown as CriteriaWeights
    );
    assert.equal(revPersona.persona, 'default');
    assert.deepEqual(revPersona.weights, PERSONA_WEIGHTS.default);
    assert.deepEqual(
      versusAvailablePersonas(revArr.proxy as unknown as string[]),
      []
    );
  });

  it('never probes holes on [1e7] sparse arrays across all three modules (deterministic Proxy watch)', () => {
    const watch = createHoleWatch();

    // 1. category-filters sparse arrays
    const sparseBrands = new Array<string>(10_000_000);
    sparseBrands[8_888_888] = 'Framework';
    const sparseRam = new Array<number>(10_000_000);
    sparseRam[6_000_000] = 32;
    const sparseStorage = new Array<number>(10_000_000);
    sparseStorage[7_000_000] = 1024;
    const schema = getCategoryFilterSchema(
      'laptops',
      watch.track(sparseBrands)
    );
    assert.equal(schema.defaultBrands.includes('Framework'), true);

    const loc = localizeCategoryFilterSchema(
      {
        ...schema,
        ramOptionsGb: watch.track(sparseRam),
        storageOptionsGb: watch.track(sparseStorage),
      },
      echoT
    );
    assert.deepEqual(loc.ramOptionsGb, [32]);
    assert.deepEqual(loc.storageOptionsGb, [1024]);

    // 2. use-case-weights sparse arrays
    const sparseCriteria = new Array<RatingCriterionKey>(10_000_000);
    sparseCriteria[9_500_000] = 'camera';
    const trackedCriteria = watch.track(sparseCriteria);

    const offered = availableCategoryUseCasePresets(
      'smartphones',
      trackedCriteria
    );
    assert.ok(offered.some((p) => p.id === 'camera'));

    const norm = normalizeCategoryWeights(
      'smartphones',
      { camera: 60, battery: 40 },
      trackedCriteria
    );
    assert.equal(norm.normalizedPercent.camera, 100);

    const sparseProducts = new Array<{ product?: Record<string, unknown> }>(
      10_000_000
    );
    sparseProducts[4_000_000] = {
      product: {
        criteria_scores: {
          battery: { score: 4.6, writers: 10 },
        },
      },
    };
    const scored = scoredCategoryCriteriaForProducts(
      'smartphones',
      watch.track(sparseProducts) as never
    );
    assert.deepEqual(scored, ['battery']);

    const sparseParamArr = new Array<string>(10_000_000);
    sparseParamArr[9_000_000] = 'gaming';
    const parsedFromSparse = parseUseCaseWeightsFromParams('smartphones', {
      preset: watch.track(sparseParamArr),
    });
    assert.equal(parsedFromSparse.mode, 'default');

    // 3. versus-score sparse array
    const sparseShared = new Array<string>(10_000_000);
    sparseShared[9_999_999] = 'battery';
    const personas = versusAvailablePersonas(watch.track(sparseShared));
    assert.deepEqual(personas, ['default', 'endurance']);

    assert.ok(watch.indexReads > 0, 'tracked sparse arrays must be read');
    watch.assertNoHoleScan();
  });

  it('rejects negative, inverted, and overflow numeric ranges, weights, scores, and prices', () => {
    // 1. category-filters numeric range & preset bounds
    const laptopsBase = getCategoryFilterSchema('laptops');
    const loc = localizeCategoryFilterSchema(
      {
        ...laptopsBase,
        ramOptionsGb: [
          -16,
          -0,
          8,
          2_000_000,
          Number.NaN,
          Number.POSITIVE_INFINITY,
        ],
        storageOptionsGb: [-256, 256, 1e12, Number.NEGATIVE_INFINITY],
        priceRangeMillion: {
          min: -10,
          max: 5,
          step: -2,
        },
        pricePresets: [
          {
            id: 'inverted',
            label: 'Inverted',
            minVnd: 20_000_000,
            maxVnd: 10_000_000,
          },
          {
            id: 'negative-and-overflow',
            label: 'Bad',
            minVnd: -500_000,
            maxVnd: 1e20,
          },
        ],
      } as unknown as CategoryFilterSchema,
      echoT
    );

    assert.deepEqual(loc.ramOptionsGb, [0, 8]);
    assert.equal(Object.is(loc.ramOptionsGb[0], -0), false);
    assert.deepEqual(loc.storageOptionsGb, [256]);
    assert.equal(loc.priceRangeMillion.min, laptopsBase.priceRangeMillion.min);
    assert.equal(loc.priceRangeMillion.max, 5);
    assert.equal(
      loc.priceRangeMillion.step,
      laptopsBase.priceRangeMillion.step
    );

    // Inverted range min > max clamps max to min
    const locInvertedRange = localizeCategoryFilterSchema(
      {
        ...laptopsBase,
        priceRangeMillion: { min: 40, max: 10, step: 0 },
      } as unknown as CategoryFilterSchema,
      echoT
    );
    assert.equal(locInvertedRange.priceRangeMillion.min, 40);
    assert.equal(locInvertedRange.priceRangeMillion.max, 40);
    assert.equal(
      locInvertedRange.priceRangeMillion.step,
      laptopsBase.priceRangeMillion.step
    );

    assert.equal(loc.pricePresets[0]!.minVnd, 20_000_000);
    assert.equal(loc.pricePresets[0]!.maxVnd, 20_000_000);
    assert.equal(Object.hasOwn(loc.pricePresets[1]!, 'minVnd'), false);
    assert.equal(Object.hasOwn(loc.pricePresets[1]!, 'maxVnd'), false);

    // 2. use-case-weights numeric safety
    assert.equal(Object.is(sanitizeSliderWeight(-0, -0), 0), true);
    assert.equal(sanitizeSliderWeight('1'.repeat(100), 15), 15);
    assert.equal(parseWeightsParam('smartphones', 'camera:-5'), null);
    assert.equal(parseWeightsParam('smartphones', 'camera:101'), null);

    const clampedSummary = formatNormalizedWeightSummary(
      'smartphones',
      { camera: 1e300, battery: -50, value: Number.NaN },
      'en'
    );
    assert.ok(clampedSummary.includes('100%'));
    assert.ok(!clampedSummary.includes('e+'));

    const legacy = toLegacyCriteriaWeights('smartphones', {
      camera: 1e300,
      battery: -5,
    });
    assert.equal(
      legacy.screen +
        legacy.performance +
        legacy.camera +
        legacy.battery +
        legacy.value,
      100
    );

    // 3. versus-score overflow rankCriteria & negative/overflow minPrice
    const itemA = makeVersusItem({
      slug: 'a',
      userScore5: 4.5,
      minPrice: -100,
      rankCriteria: {
        screen: 4.5,
        performance: 1e300,
        camera: 1e300,
        battery: -5,
        value: Number.NaN,
      },
    });
    const itemB = makeVersusItem({
      slug: 'b',
      userScore5: 4.5,
      minPrice: 1e300,
      rankCriteria: {
        screen: 4.2,
        performance: 4.0,
        camera: 4.0,
        battery: 4.0,
        value: 4.0,
      },
    });
    const vsRes = computeVersusResult(
      itemA,
      itemB,
      'photography',
      PERSONA_WEIGHTS.photography
    );
    assert.ok(vsRes.persona);
    assert.equal(Number.isFinite(vsRes.persona.finalA), true);
    assert.equal(vsRes.persona.finalA <= 5, true);
    assert.equal(Number.isFinite(vsRes.persona.finalB), true);
    assert.equal(vsRes.persona.finalB <= 5, true);
    assert.equal(Object.is(sanitizeVersusScore5(-0), 0), true);
    assert.equal(versusCriterionScore5(Number.POSITIVE_INFINITY), null);
  });

  it('enforces surrogate-pair-safe truncation, lone-surrogate healing, and bounded lengths', () => {
    const emoji = '\uD83D\uDCF1'; // 2 UTF-16 code units

    // 1. category-filters: emoji at boundary 128 must not split into lone high surrogate
    const boundaryBrand = `${'A'.repeat(127)}${emoji}`;
    const hugeBrands = Array.from({ length: 400 }, (_, i) => `Brand${i}`);
    hugeBrands[0] = boundaryBrand;
    const schema = getCategoryFilterSchema('smartphones', hugeBrands);
    assert.ok(schema.defaultBrands.length <= 120);
    for (const b of schema.defaultBrands) {
      assert.equal(LONE_SURROGATE_RE.test(b), false);
      assert.ok(b.length <= 128);
    }

    const hugeSlug = 'smartphones'.repeat(30);
    assert.equal(getCategoryFilterSchema(hugeSlug).categorySlug, 'smartphones');
    assert.equal(
      formatStorageLabel('9'.repeat(100) as unknown as number),
      '0GB'
    );

    const localized = localizeCategoryFilterSchema(
      {
        ...schema,
        defaultBrands: [boundaryBrand],
        pricePresets: [
          {
            id: `${'p'.repeat(127)}${emoji}\u0007`,
            label: 'x',
            minVnd: 0,
            maxVnd: 5_000_000,
          },
        ],
      },
      () => `${'T'.repeat(4095)}${emoji}`
    );
    assert.equal(LONE_SURROGATE_RE.test(localized.defaultBrands[0]!), false);
    assert.equal(localized.defaultBrands[0]!.length, 127);
    assert.equal(LONE_SURROGATE_RE.test(localized.categoryTitle), false);
    assert.equal(localized.categoryTitle.length, 4095);
    assert.equal(LONE_SURROGATE_RE.test(localized.pricePresets[0]!.id), false);
    assert.ok(localized.pricePresets[0]!.id.length <= 128);

    // 2. use-case-weights: surrogate-pair-safe customLabel & search truncation
    const boundaryCustomLabel = `${'L'.repeat(127)}${emoji}`;
    const resolvedLabel = resolveLocalizedPresetName(
      'smartphones',
      'custom',
      'en',
      undefined,
      boundaryCustomLabel
    );
    assert.equal(LONE_SURROGATE_RE.test(resolvedLabel), false);
    assert.equal(resolvedLabel.length, 127);

    const hugeSearch = `?q=${'x'.repeat(8188)}${emoji}`;
    const mergedSearch = mergeUseCaseQueryIntoSearch(
      hugeSearch,
      'smartphones',
      'gaming' as ActiveWeightMode,
      { performance: 100 }
    );
    assert.equal(LONE_SURROGATE_RE.test(mergedSearch), false);
    assert.ok(mergedSearch.includes('preset=gaming'));

    assert.equal(
      resolveCategoryPreset('smartphones', `gaming\uD800`).id,
      'default'
    );
    assert.equal(
      extractCategoryCriteriaScores({ slug: 'x'.repeat(500) }, 'smartphones')
        .camera,
      null
    );
    assert.deepEqual(
      sharedCategoryCriteriaForPair(
        'smartphones',
        { camera: 4.5 },
        { camera: 4.2 }
      ),
      ['camera']
    );

    // 3. versus-score: surrogate-pair-safe slug truncation & bounded shared scan
    const hugeShared = Array.from({ length: 2_000 }, () => 'noise');
    hugeShared[1_500] = 'camera';
    const boundedPersonas = versusAvailablePersonas(hugeShared);
    assert.deepEqual(boundedPersonas, ['default']);
    assert.equal(boundedPersonas.includes('photography'), false);

    const boundarySlugA = `${'a'.repeat(255)}${emoji}`;
    const boundarySlugB = `${'b'.repeat(255)}${emoji}`;
    const vsBoundary = computeVersusWeightedResult(
      makeVersusItem({ slug: boundarySlugA, userScore5: 4.5, minPrice: 0 }),
      makeVersusItem({ slug: boundarySlugB, userScore5: 4.5, minPrice: 0 }),
      PERSONA_WEIGHTS.default,
      'default'
    );
    assert.equal(vsBoundary.winnerSide, 'A');

    const h2h = versusCriteriaHeadToHead(
      {
        categorySlug: '__proto__' as ScoredVersusItem['categorySlug'],
        criteria: {} as ScoredVersusItem['criteria'],
      },
      { criteria: {} as ScoredVersusItem['criteria'] }
    );
    assert.ok(h2h.length > 0);

    const catH2h = versusCategoryCriteriaHeadToHead(
      {
        categorySlug: 'smartphones\uD800' as ScoredVersusItem['categorySlug'],
        criteria: {} as ScoredVersusItem['criteria'],
        categoryCriteria: {},
      },
      { criteria: {} as ScoredVersusItem['criteria'], categoryCriteria: {} }
    );
    assert.ok(catH2h.length > 0);
  });

  it('resists Object.prototype descriptor pollution (get/set/value/writable) across all three modules', () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const pollutedKeys = ['get', 'set', 'value', 'writable', 'enumerable'];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const k of pollutedKeys) {
      saved.set(k, Object.getOwnPropertyDescriptor(objProto, k));
    }

    try {
      defineNullDesc(objProto, 'get', {
        configurable: true,
        value() {
          throw new Error('Object.prototype.get invoked');
        },
      });
      defineNullDesc(objProto, 'set', {
        configurable: true,
        value() {
          throw new Error('Object.prototype.set invoked');
        },
      });
      defineNullDesc(objProto, 'value', {
        configurable: true,
        value: 'polluted',
      });
      defineNullDesc(objProto, 'writable', {
        configurable: true,
        value: false,
      });
      defineNullDesc(objProto, 'enumerable', {
        configurable: true,
        value: false,
      });

      const schema = getCategoryFilterSchema('smartphones', ['Nothing']);
      const localized = localizeCategoryFilterSchema(schema, echoT);
      assert.equal(localized.defaultBrands.includes('Nothing'), true);

      const norm = normalizeCategoryWeights('smartphones', {
        camera: 70,
        battery: 30,
      });
      assert.equal(norm.normalizedPercent.camera, 70);
      assert.equal(norm.normalizedPercent.battery, 30);

      const vs = computeVersusResult(
        makeVersusItem({ slug: 'a', userScore5: 4.8 }),
        makeVersusItem({ slug: 'b', userScore5: 4.2 }),
        'photography',
        PERSONA_WEIGHTS.photography
      );
      assert.equal(vs.overall.winnerSide, 'A');
      assert.equal(vs.appliedPersona, 'photography');
    } finally {
      for (const k of pollutedKeys) {
        const prev = saved.get(k);
        if (prev) {
          Object.defineProperty(objProto, k, prev);
        } else {
          Reflect.deleteProperty(objProto, k);
        }
      }
    }
  });
});
