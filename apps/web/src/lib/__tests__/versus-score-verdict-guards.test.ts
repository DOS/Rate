import assert from 'node:assert/strict';
import { createHoleWatch } from './sparse-guard';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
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
  versusCriterionWinner,
  type CriteriaWeights,
  type PersonaPresetKey,
  type ScoredVersusItem,
} from '@/lib/versus-score';
import {
  isVersusScoreTie,
  versusPersonaLeadCopy,
  versusVerdictCopy,
  versusVerdictFor,
  type VersusVerdictInput,
} from '@/lib/versus-verdict';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeItem(overrides: Partial<ScoredVersusItem> = {}): ScoredVersusItem {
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

class FakeVersusObject {
  slug = 'class-slug';
  name = 'Class Phone';
  categorySlug = 'smartphones';
  userScore5 = 5;
  combinedScore5 = 5;
  expertScore10 = 9.8;
  minPrice = 1_000_000;
  screen = 5;
  performance = 5;
  camera = 5;
  battery = 5;
  value = 5;
  display = 5;
  tie = false;
  score = 4.9;
  finalA = 4.9;
  finalB = 4.1;
  winnerName = 'Class Winner';
  weightsLabel = 'Class Weights';
  custom = 'Class Custom';
  photography = 'Class Photo';
}

describe('versus-score and versus-verdict prototype and input guards (DOS/Rate#3051)', () => {
  it('stays client-safe with zero node:* imports in both modules', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const scoreSrc = readFileSync(
      path.resolve(dir, '../versus-score.ts'),
      'utf8'
    );
    const verdictSrc = readFileSync(
      path.resolve(dir, '../versus-verdict.ts'),
      'utf8'
    );
    assert.doesNotMatch(scoreSrc, /['"]node:/);
    assert.doesNotMatch(verdictSrc, /['"]node:/);
  });

  it('rejects non-plain records (Date, Map, Set, RegExp, class instances, revoked Proxies)', () => {
    const revObj = Proxy.revocable({}, {});
    revObj.revoke();
    const revArr = Proxy.revocable([], {});
    revArr.revoke();

    const dateObj = Object.assign(new Date(), {
      slug: 'date-slug',
      name: 'Date Phone',
      userScore5: 5,
      combinedScore5: 5,
      screen: 5,
      camera: 5,
      tie: false,
      score: 4.8,
      winnerName: 'Date Winner',
      custom: 'Date Custom',
      photography: 'Date Photo',
    });
    const mapObj = Object.assign(new Map(), {
      userScore5: 5,
      screen: 5,
      camera: 5,
      custom: 'Map Custom',
    });
    const setObj = Object.assign(new Set(), {
      userScore5: 5,
      screen: 5,
      camera: 5,
      custom: 'Set Custom',
    });
    const regexObj = Object.assign(/abc/, {
      userScore5: 5,
      screen: 5,
      custom: 'Regex Custom',
    });
    const classObj = new FakeVersusObject();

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
      const h2h = versusCriteriaHeadToHead(
        bad as unknown as ScoredVersusItem,
        bad as unknown as ScoredVersusItem
      );
      assert.ok(h2h.length > 0);
      assert.ok(
        h2h.every(
          (r) => r.aVal === null && r.bVal === null && r.winner === null
        )
      );

      const catH2h = versusCategoryCriteriaHeadToHead(
        bad as unknown as ScoredVersusItem,
        bad as unknown as ScoredVersusItem
      );
      assert.ok(catH2h.length > 0);
      assert.ok(
        catH2h.every(
          (r) => r.aVal === null && r.bVal === null && r.winner === null
        )
      );

      const resolved = resolveVersusPersona(
        bad as unknown as ScoredVersusItem,
        bad as unknown as ScoredVersusItem,
        'photography',
        bad as unknown as CriteriaWeights
      );
      assert.equal(resolved.persona, 'default');
      assert.deepEqual(resolved.weights, PERSONA_WEIGHTS.default);

      const weighted = computeVersusWeightedResult(
        bad as unknown as ScoredVersusItem,
        bad as unknown as ScoredVersusItem,
        bad as unknown as CriteriaWeights,
        'photography'
      );
      assert.equal(weighted.finalA, 0);
      assert.equal(weighted.finalB, 0);
      assert.equal(weighted.tie, true);
      assert.equal(weighted.delta, '0.0');

      const full = computeVersusResult(
        bad as unknown as ScoredVersusItem,
        bad as unknown as ScoredVersusItem,
        'gaming',
        bad as unknown as CriteriaWeights
      );
      assert.equal(full.appliedPersona, 'default');
      assert.equal(full.persona, null);
      assert.equal(full.overall.tie, true);

      const copy = versusVerdictCopy(
        bad as unknown as VersusVerdictInput,
        'en'
      );
      assert.equal(copy.key, 'versusAutoVerdictNoScore');
      assert.equal(copy.weightsLabel, null);

      const vFor = versusVerdictFor(
        bad as unknown as Parameters<typeof versusVerdictFor>[0],
        'phone-a',
        'photography',
        bad as unknown as Parameters<typeof versusVerdictFor>[3],
        'en'
      );
      assert.equal(vFor.key, 'versusAutoVerdictNoScore');
      assert.equal(vFor.weightsLabel, null);

      const lead = versusPersonaLeadCopy(
        bad as unknown as Parameters<typeof versusPersonaLeadCopy>[0],
        'phone-a',
        'photography',
        bad as unknown as Parameters<typeof versusPersonaLeadCopy>[3],
        'en'
      );
      assert.equal(lead, null);
    }

    assert.deepEqual(
      versusAvailablePersonas(revArr.proxy as unknown as string[]),
      []
    );
    assert.deepEqual(
      versusAvailablePersonas(dateObj as unknown as string[]),
      []
    );
    assert.deepEqual(
      versusAvailablePersonas(setObj as unknown as string[]),
      []
    );
  });

  it('survives throwing getters across items, criteria, weights, results, winners, and labels', () => {
    const makeThrowing = (keys: string[]) => {
      const obj: Record<string, unknown> = {};
      for (const k of keys) {
        Object.defineProperty(obj, k, {
          enumerable: true,
          get() {
            throw new Error(`boom:${k}`);
          },
        });
      }
      return obj;
    };

    const throwingItem = makeThrowing([
      'slug',
      'name',
      'categorySlug',
      'userScore5',
      'combinedScore5',
      'expertScore10',
      'minPrice',
      'criteria',
      'rankCriteria',
      'categoryCriteria',
    ]);
    const throwingWeights = makeThrowing([
      'screen',
      'performance',
      'camera',
      'battery',
      'value',
    ]);
    const throwingResult = makeThrowing(['tie', 'finalA', 'finalB', 'winner']);
    const throwingLabels = makeThrowing(['photography', 'custom']);

    const res = computeVersusResult(
      throwingItem as unknown as ScoredVersusItem,
      makeItem(),
      'photography',
      throwingWeights as unknown as CriteriaWeights
    );
    assert.equal(res.overall.finalA, 0);
    assert.equal(res.overall.finalB, 4.5);
    assert.equal(res.overall.winnerSide, 'B');
    assert.equal(res.appliedPersona, 'default');

    const h2h = versusCriteriaHeadToHead(
      {
        categorySlug: 'smartphones',
        criteria: throwingWeights as unknown as ScoredVersusItem['criteria'],
      },
      makeItem()
    );
    assert.ok(h2h.every((r) => r.aVal === null));

    const vCopy = versusVerdictCopy(
      makeThrowing([
        'tie',
        'score',
        'winnerName',
        'winnerExpertScore10',
        'weightsLabel',
      ]) as unknown as VersusVerdictInput,
      'en'
    );
    assert.equal(vCopy.key, 'versusAutoVerdict');
    assert.equal(vCopy.values.winner, '');

    const vFor = versusVerdictFor(
      throwingResult as unknown as Parameters<typeof versusVerdictFor>[0],
      'phone-a',
      'photography',
      throwingLabels as unknown as Parameters<typeof versusVerdictFor>[3],
      'en'
    );
    assert.equal(vFor.key, 'versusAutoVerdict');
    assert.equal(vFor.weightsLabel, null);

    const lead = versusPersonaLeadCopy(
      throwingResult as unknown as Parameters<typeof versusPersonaLeadCopy>[0],
      'phone-a',
      'photography',
      throwingLabels as unknown as Parameters<typeof versusPersonaLeadCopy>[3],
      'en'
    );
    assert.equal(lead, null);

    const throwingSlotArr: string[] = ['camera'];
    Object.defineProperty(throwingSlotArr, 1, {
      enumerable: true,
      get() {
        throw new Error('boom:slot-1');
      },
    });
    assert.deepEqual(versusAvailablePersonas(throwingSlotArr), [
      'default',
      'photography',
    ]);
  });

  it('ignores prototype pollution, unsafe keys, Object.prototype.get/set, and Array.prototype setters', () => {
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<string, unknown>;

    const prevDescriptors: Array<
      [object, PropertyKey, PropertyDescriptor | undefined]
    > = [
      [objProto, 'camera', Object.getOwnPropertyDescriptor(objProto, 'camera')],
      [
        objProto,
        'photography',
        Object.getOwnPropertyDescriptor(objProto, 'photography'),
      ],
      [objProto, 'get', Object.getOwnPropertyDescriptor(objProto, 'get')],
      [objProto, 'set', Object.getOwnPropertyDescriptor(objProto, 'set')],
      [arrProto, '0', Object.getOwnPropertyDescriptor(arrProto, '0')],
    ];

    try {
      Object.defineProperty(arrProto, '0', {
        configurable: true,
        get() {
          return 'camera';
        },
        set() {
          throw new Error('Array.prototype[0] setter trap');
        },
      });
      Object.defineProperty(objProto, 'camera', {
        value: 5,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(objProto, 'photography', {
        value: 'Polluted Photo Label',
        writable: true,
        configurable: true,
      });
      const getDesc = Object.create(null) as PropertyDescriptor;
      getDesc.value = () => {
        throw new Error('Object.prototype.get trap');
      };
      getDesc.writable = true;
      getDesc.configurable = true;
      Object.defineProperty(objProto, 'get', getDesc);

      const setDesc = Object.create(null) as PropertyDescriptor;
      setDesc.value = () => {
        throw new Error('Object.prototype.set trap');
      };
      setDesc.writable = true;
      setDesc.configurable = true;
      Object.defineProperty(objProto, 'set', setDesc);

      // Sparse array with no own elements must ignore Array.prototype[0] = 'camera'
      const emptySparse = new Array<string>(3);
      assert.deepEqual(versusAvailablePersonas(emptySparse), []);

      // Valid own elements still build output arrays without triggering Array.prototype[0] setter
      assert.deepEqual(versusAvailablePersonas(['camera']), [
        'default',
        'photography',
      ]);

      // Own-only criteria reads ignore Object.prototype.camera = 5
      const h2h = versusCriteriaHeadToHead(
        {
          categorySlug: 'smartphones',
          criteria: {} as ScoredVersusItem['criteria'],
        },
        {
          criteria: {} as ScoredVersusItem['criteria'],
        }
      );
      const camRow = h2h.find((r) => r.key === 'camera');
      assert.equal(camRow?.aVal, null);
      assert.equal(camRow?.bVal, null);

      // Unsafe persona keys (__proto__, constructor, prototype, toString) never leak Object.prototype
      const labels = { custom: 'Custom Weights' };
      const itemA = makeItem({ slug: 'a', name: 'A' });
      const itemB = makeItem({ slug: 'b', name: 'B', userScore5: 4.1 });
      const weighted = computeVersusWeightedResult(
        itemA,
        itemB,
        PERSONA_WEIGHTS.default,
        'default'
      );
      for (const badPersona of [
        '__proto__',
        'constructor',
        'prototype',
        'toString',
        'photography',
      ]) {
        const verdict = versusVerdictFor(
          weighted,
          'a',
          badPersona,
          labels,
          'en'
        );
        assert.equal(verdict.weightsLabel, 'Custom Weights');

        const lead = versusPersonaLeadCopy(
          weighted,
          'a',
          badPersona,
          labels,
          'en'
        );
        assert.equal(lead?.values.weights, 'Custom Weights');
      }

      // Invalid persona with non-default weights must fall back to PERSONA_WEIGHTS.default
      const customWeights: CriteriaWeights = {
        screen: 5,
        performance: 10,
        camera: 70,
        battery: 10,
        value: 5,
      };
      for (const invalidPersona of ['__proto__', 'unknown', 'toString']) {
        const resolved = resolveVersusPersona(
          itemA,
          itemB,
          invalidPersona as unknown as PersonaPresetKey,
          customWeights
        );
        assert.equal(resolved.persona, 'default');
        assert.deepEqual(resolved.weights, PERSONA_WEIGHTS.default);
      }

      // Own null or non-string labels[persona] must fall back to labels.custom
      const labelsWithBadOwn = {
        photography: null as unknown as string,
        gaming: 123 as unknown as string,
        custom: 'Custom Weights',
      };
      assert.equal(
        versusVerdictFor(weighted, 'a', 'photography', labelsWithBadOwn, 'en')
          .weightsLabel,
        'Custom Weights'
      );
      assert.equal(
        versusVerdictFor(weighted, 'a', 'gaming', labelsWithBadOwn, 'en')
          .weightsLabel,
        'Custom Weights'
      );
      assert.equal(
        versusPersonaLeadCopy(
          weighted,
          'a',
          'photography',
          labelsWithBadOwn,
          'en'
        )?.values.weights,
        'Custom Weights'
      );
    } finally {
      for (const [target, key, desc] of prevDescriptors) {
        if (desc) {
          Object.defineProperty(target, key, desc);
        } else {
          delete (target as Record<PropertyKey, unknown>)[key];
        }
      }
    }
  });

  it('handles sparse huge arrays in versusAvailablePersonas without scanning holes', () => {
    const hugeSparse = new Array<string>(10_000_000);
    hugeSparse[9_999_999] = 'battery';
    // Counts index reads, not milliseconds (DOS/Rate#3111).
    const watch = createHoleWatch();
    const presets = versusAvailablePersonas(watch.track(hugeSparse));
    assert.deepEqual(presets, ['default', 'endurance']);
    assert.ok(watch.indexReads > 0, 'the tracked array was never read');
    watch.assertNoHoleScan();
  });

  it('guards non-finite numbers, -0, Symbols, booleans, and throwing valueOf objects', () => {
    const throwingValueOf = {
      valueOf() {
        throw new Error('boom:valueOf');
      },
      toString() {
        throw new Error('boom:toString');
      },
    };

    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -0,
      0,
      -3.5,
      Symbol('s'),
      true,
      false,
      10n,
      '0x4',
      '   ',
      throwingValueOf,
      {},
      [4.5],
    ]) {
      assert.equal(Object.is(sanitizeVersusScore5(bad), 0), true);
      assert.equal(versusCriterionScore5(bad), null);
    }

    assert.equal(sanitizeVersusScore5('4.25'), 4.25);
    assert.equal(sanitizeVersusScore5(7.5), 5);
    assert.equal(versusCriterionWinner(4.5, Number.NaN), null);
    assert.equal(isVersusScoreTie(Number.NaN, 4.5), false);
    assert.equal(
      isVersusScoreTie(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY),
      false
    );
    assert.equal(isVersusScoreTie(-0, 0), true);

    // Infinity userScore5 falls back cleanly to combinedScore5
    const a = makeItem({
      slug: 'a',
      userScore5: Number.POSITIVE_INFINITY,
      combinedScore5: 4.3,
    });
    const b = makeItem({
      slug: 'b',
      userScore5: -0,
      combinedScore5: 4.1,
    });
    const res = computeVersusWeightedResult(
      a,
      b,
      {
        screen: Number.NaN,
        performance: Number.POSITIVE_INFINITY,
        camera: -10,
        battery: -0,
        value: 25,
      },
      'default'
    );
    assert.equal(res.finalA, 4.3);
    assert.equal(res.finalB, 4.1);
    assert.equal(res.sourceA, 'expert_criteria');
    assert.equal(res.sourceB, 'expert_criteria');
    assert.equal(res.winnerSide, 'A');
  });

  it('strips lone UTF-16 surrogates cleanly and avoids stateful regex bugs across repeated calls', () => {
    const highLone = '\uD83D';
    const lowLone = '\uDE00';
    const validEmoji = '\uD83D\uDE00';

    // Repeated calls must behave identically (no /g lastIndex drift)
    for (let i = 0; i < 4; i += 1) {
      assert.equal(sanitizeVersusScore5(`4.5${highLone}`), 0);
      assert.deepEqual(
        versusAvailablePersonas([`camera${highLone}`, 'battery']),
        ['default', 'endurance']
      );
    }

    const copy = versusVerdictCopy(
      {
        tie: false,
        score: 4.6,
        winnerName: `Phone ${highLone}Pro${lowLone} ${validEmoji}`,
        winnerExpertScore10: 8.8,
        weightsLabel: `Photo${highLone} Mode`,
      },
      `en${highLone}`
    );
    assert.equal(copy.key, 'versusAutoVerdict');
    assert.equal(LONE_SURROGATE_RE.test(copy.values.winner), false);
    assert.equal(copy.values.winner, `Phone Pro ${validEmoji}`);
    assert.equal(copy.weightsLabel, 'Photo Mode');
    // Invalid locale with lone surrogate falls back to default 'vi'
    assert.ok(copy.values.expertSuffix.includes('Chuyên gia'));
  });

  it('preserves exact 5-star versus scoring, winner/tie logic, and persona leads for valid inputs', () => {
    const a = makeItem({
      slug: 'alpha',
      name: 'Alpha',
      userScore5: 4.8,
      combinedScore5: 4.8,
      rankCriteria: {
        screen: 4.5,
        performance: 4.5,
        camera: 3.0,
        battery: 4.5,
        value: 4.5,
      },
    });
    const b = makeItem({
      slug: 'beta',
      name: 'Beta',
      userScore5: 4.5,
      combinedScore5: 4.5,
      rankCriteria: {
        screen: 4.0,
        performance: 4.0,
        camera: 5.0,
        battery: 4.0,
        value: 4.0,
      },
    });

    const result = computeVersusResult(
      a,
      b,
      'photography' as PersonaPresetKey,
      PERSONA_WEIGHTS.photography
    );
    assert.equal(result.overall.winnerSide, 'A');
    assert.equal(result.overall.tie, false);
    assert.equal(result.overall.delta, '0.3');
    assert.equal(result.appliedPersona, 'photography');
    assert.ok(result.persona);
    assert.equal(result.persona.winnerSide, 'B');
    assert.equal(result.persona.basis, 'rating_and_criteria');

    const verdict = versusVerdictFor(
      result.overall,
      a.slug,
      'default',
      { photography: 'Photography', custom: 'Custom' },
      'en'
    );
    assert.equal(verdict.key, 'versusAutoVerdict');
    assert.equal(verdict.values.winner, 'Alpha');
    assert.equal(verdict.values.score, '★ 4.8');
    assert.equal(verdict.weightsLabel, null);

    const lead = versusPersonaLeadCopy(
      result.persona,
      a.slug,
      'photography',
      { photography: 'Photography', custom: 'Custom' },
      'en'
    );
    assert.equal(lead?.key, 'versusPersonaLead');
    assert.equal(lead?.values.winner, 'Beta');
    assert.equal(lead?.values.weights, 'Photography');
  });
});
