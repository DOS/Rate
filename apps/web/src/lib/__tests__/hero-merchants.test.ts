import assert from 'node:assert/strict';
import {
  MAX_HERO_MERCHANTS,
  toHeroMerchantSuggestions,
  type HeroMerchantSuggestion,
} from '../hero-merchants';

type HeroMerchantInputArg = Parameters<typeof toHeroMerchantSuggestions>[0];

function main() {
  console.warn('Testing hero-merchants guards (DOS/Rate#2771)');

  // 1. Non-array inputs return [] cleanly
  {
    for (const badList of [null, undefined, {}, 'merchants', 42]) {
      assert.deepEqual(
        toHeroMerchantSuggestions(badList as unknown as HeroMerchantInputArg),
        []
      );
    }
  }

  // 2. Non-record and array-shaped entries (including expando arrays) are ignored,
  // and MAX_HERO_MERCHANTS cap is preserved after filtering invalid entries
  {
    const expandoArray = Object.assign([], {
      id: 'm1',
      name: 'Expando Shop',
      platform: 'shopee',
      platform_shop_id: 'shop-expando',
      is_official: true,
      trust_score: 95,
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
    });

    const filtered = toHeroMerchantSuggestions([
      null,
      undefined,
      'invalid',
      123,
      true,
      [],
      expandoArray,
      {
        id: 'm-valid',
        name: 'Valid Shop',
        platform: 'lazada',
        platform_shop_id: 'shop-valid',
        is_official: true,
        trust_score: 88,
        dosafe_risk_score: 7,
        dosafe_risk_known: true,
      },
    ] as unknown as HeroMerchantInputArg);

    assert.deepEqual(filtered, [
      {
        id: 'm-valid',
        name: 'Valid Shop',
        platform: 'lazada',
        platform_shop_id: 'shop-valid',
        is_official: true,
        trust_score: 88,
        dosafe_risk_score: 7,
      },
    ]);

    const overflowing = [
      expandoArray,
      ...Array.from({ length: MAX_HERO_MERCHANTS + 10 }, (_, idx) => ({
        id: `m-${idx + 1}`,
        name: `Shop ${idx + 1}`,
        platform: 'shopee',
        platform_shop_id: `shop-${idx + 1}`,
        is_official: false,
        trust_score: 80,
        dosafe_risk_score: 10,
      })),
    ] as unknown as HeroMerchantInputArg;

    const capped: HeroMerchantSuggestion[] =
      toHeroMerchantSuggestions(overflowing);
    assert.equal(capped.length, MAX_HERO_MERCHANTS);
    assert.equal(capped[0]?.id, 'm-1');
    assert.equal(capped[MAX_HERO_MERCHANTS - 1]?.id, `m-${MAX_HERO_MERCHANTS}`);
  }

  // 3. Prototype-inherited fields are ignored cleanly, and mixed own + inherited
  // fields never leak or shadow own properties
  {
    const protoOnly = Object.create({
      id: 'proto-id',
      name: 'Proto Shop',
      platform: 'shopee',
      platform_shop_id: 'shop-1',
      is_official: true,
      trust_score: 95,
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
    });

    assert.deepEqual(
      toHeroMerchantSuggestions([protoOnly] as unknown as HeroMerchantInputArg),
      [
        {
          id: '',
          name: '',
          platform: '',
          platform_shop_id: '',
          is_official: false,
          trust_score: null,
          dosafe_risk_score: null,
        },
      ]
    );

    // Own dosafe_risk_score: 12 with inherited dosafe_risk_known: false is NOT suppressed
    const ownScoreInheritedFlag = Object.assign(
      Object.create({
        dosafe_risk_known: false,
        is_official: true,
        platform: 'shopee',
      }),
      {
        id: 'm-own-score',
        name: 'Own Score Shop',
        platform_shop_id: 'shop-own',
        dosafe_risk_score: 12,
      }
    );

    assert.deepEqual(
      toHeroMerchantSuggestions([
        ownScoreInheritedFlag,
      ] as unknown as HeroMerchantInputArg),
      [
        {
          id: 'm-own-score',
          name: 'Own Score Shop',
          platform: '',
          platform_shop_id: 'shop-own',
          is_official: false,
          trust_score: null,
          dosafe_risk_score: 12,
        },
      ]
    );

    // Inherited dosafe_risk_score: 5 with own dosafe_risk_known: true stays null
    const inheritedScoreOwnFlag = Object.assign(
      Object.create({
        dosafe_risk_score: 5,
        trust_score: 91,
      }),
      {
        id: 'm-inherited-score',
        name: 'Inherited Score Shop',
        platform: 'tiki',
        platform_shop_id: 'shop-tiki',
        is_official: false,
        dosafe_risk_known: true,
      }
    );

    assert.deepEqual(
      toHeroMerchantSuggestions([
        inheritedScoreOwnFlag,
      ] as unknown as HeroMerchantInputArg),
      [
        {
          id: 'm-inherited-score',
          name: 'Inherited Score Shop',
          platform: 'tiki',
          platform_shop_id: 'shop-tiki',
          is_official: false,
          trust_score: null,
          dosafe_risk_score: null,
        },
      ]
    );
  }

  // 4. Valid Object.create(null) merchant objects normalize accurately
  {
    const nullProtoZeroScores = Object.assign(Object.create(null), {
      id: 'm-null-proto-zero',
      name: '  Null Proto Zero Shop  ',
      platform: 'shopee',
      platform_shop_id: 'shop-zero',
      is_official: true,
      trust_score: 0,
      dosafe_risk_score: 0,
      dosafe_risk_known: true,
    });

    const nullProtoSuppressed = Object.assign(Object.create(null), {
      id: 'm-null-proto-unknown',
      name: 'Null Proto Unknown Risk',
      platform: 'lazada',
      platform_shop_id: 'shop-unknown',
      is_official: 0,
      trust_score: null,
      dosafe_risk_score: 24,
      dosafe_risk_known: false,
    });

    const nullProtoBooleanParity = Object.assign(Object.create(null), {
      id: 'm-null-proto-truthy',
      name: 'Null Proto Truthy Official',
      platform: 'tiki',
      platform_shop_id: 'shop-truthy',
      is_official: 'yes',
      trust_score: 150,
      dosafe_risk_score: -5,
    });

    const res = toHeroMerchantSuggestions([
      nullProtoZeroScores,
      nullProtoSuppressed,
      nullProtoBooleanParity,
    ] as unknown as HeroMerchantInputArg);

    assert.deepEqual(res, [
      {
        id: 'm-null-proto-zero',
        name: 'Null Proto Zero Shop',
        platform: 'shopee',
        platform_shop_id: 'shop-zero',
        is_official: true,
        trust_score: 0,
        dosafe_risk_score: 0,
      },
      {
        id: 'm-null-proto-unknown',
        name: 'Null Proto Unknown Risk',
        platform: 'lazada',
        platform_shop_id: 'shop-unknown',
        is_official: false,
        trust_score: null,
        dosafe_risk_score: null,
      },
      {
        id: 'm-null-proto-truthy',
        name: 'Null Proto Truthy Official',
        platform: 'tiki',
        platform_shop_id: 'shop-truthy',
        is_official: true,
        trust_score: 100,
        dosafe_risk_score: 0,
      },
    ]);
  }

  console.warn('All hero-merchants guard tests passed');
}

main();
