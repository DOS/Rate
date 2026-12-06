import assert from 'node:assert/strict';
import {
  REAL_ESTATE_RELATION_FILTER_TYPES,
  RELATION_FILTER_PARAM_PREFIX,
  RELATION_TYPE_CODES,
  RELATION_TYPES_CATALOG,
  getRelationTypeDefinition,
  getRelationTypeLabel,
  isRelationTypeCode,
  parseRelationFilterParamName,
  relationFilterParamName,
  type RelationTypeCode,
} from '../rules/index.js';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function testFrozenConstants(): void {
  assert.equal(RELATION_FILTER_PARAM_PREFIX, 'rel_');
  assert.equal(Object.isFrozen(RELATION_TYPE_CODES), true);
  assert.equal(Object.isFrozen(REAL_ESTATE_RELATION_FILTER_TYPES), true);
  assert.equal(Object.isFrozen(RELATION_TYPES_CATALOG), true);

  for (const code of RELATION_TYPE_CODES) {
    const def = RELATION_TYPES_CATALOG[code];
    assert.equal(Object.isFrozen(def), true);
    assert.equal(Object.isFrozen(def.forwardLabel), true);
    assert.equal(Object.isFrozen(def.reverseLabel), true);
    assert.equal(Object.isFrozen(def.allowedSourceCategories), true);
    assert.equal(Object.isFrozen(def.allowedTargetCategories), true);
  }

  assert.throws(() => {
    (RELATION_TYPE_CODES as string[]).push('evil');
  }, TypeError);
  assert.throws(() => {
    (RELATION_TYPES_CATALOG as Record<string, unknown>).developed_by = null;
  }, TypeError);
  assert.throws(() => {
    (RELATION_TYPES_CATALOG.developed_by.forwardLabel as { vi: string }).vi =
      'hacked';
  }, TypeError);
  assert.throws(() => {
    (
      RELATION_TYPES_CATALOG.developed_by.allowedSourceCategories as string[]
    ).push('hacked');
  }, TypeError);
}

function testValidBehavior(): void {
  for (const code of RELATION_TYPE_CODES) {
    assert.equal(isRelationTypeCode(code), true);
    const def = getRelationTypeDefinition(code);
    assert.equal(def, RELATION_TYPES_CATALOG[code]);
    assert.equal(
      getRelationTypeDefinition(`  ${code.toUpperCase()}\t\n`),
      RELATION_TYPES_CATALOG[code]
    );

    const param = relationFilterParamName(code);
    assert.equal(param, `rel_${code}`);
    assert.equal(parseRelationFilterParamName(param), code);

    assert.equal(
      getRelationTypeLabel(code, 'forward', 'vi'),
      def!.forwardLabel.vi
    );
    assert.equal(
      getRelationTypeLabel(code, 'forward', 'en'),
      def!.forwardLabel.en
    );
    assert.equal(
      getRelationTypeLabel(code, 'forward', 'cs'),
      def!.forwardLabel.cs
    );
    assert.equal(
      getRelationTypeLabel(code, 'reverse', 'vi'),
      def!.reverseLabel.vi
    );
    assert.equal(
      getRelationTypeLabel(code, 'reverse', 'en'),
      def!.reverseLabel.en
    );
    assert.equal(
      getRelationTypeLabel(code, 'reverse', 'cs'),
      def!.reverseLabel.cs
    );
  }

  // Locale normalization variants.
  assert.equal(
    getRelationTypeLabel('developed_by', 'forward', 'vi-VN'),
    'Chủ đầu tư'
  );
  assert.equal(
    getRelationTypeLabel('developed_by', 'forward', 'VI_vn'),
    'Chủ đầu tư'
  );
  assert.equal(
    getRelationTypeLabel('developed_by', 'forward', 'cs-CZ'),
    'Developer'
  );
  assert.equal(
    getRelationTypeLabel('managed_by', 'forward', '\uFEFFcs_CZ'),
    'Správa nemovitosti'
  );
  assert.equal(
    getRelationTypeLabel('developed_by', 'forward', 'en-US'),
    'Developer'
  );
  assert.equal(
    getRelationTypeLabel('developed_by', 'forward', 'fr-FR'),
    'Developer'
  );
  assert.equal(
    getRelationTypeLabel('developed_by', 'forward', null),
    'Chủ đầu tư'
  );
  assert.equal(
    getRelationTypeLabel('developed_by', 'forward', undefined),
    'Chủ đầu tư'
  );
  assert.equal(
    getRelationTypeLabel('developed_by', 'forward', '   '),
    'Chủ đầu tư'
  );

  // Fallback label precedence for unknown relation codes.
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'vi', {
      vi: '  Nhãn tiếng Việt  ',
      en: 'English label',
    }),
    'Nhãn tiếng Việt'
  );
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'en', {
      vi: 'Nhãn tiếng Việt',
      en: '  English label  ',
    }),
    'English label'
  );
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'cs', {
      vi: 'Nhãn tiếng Việt',
      en: 'English label',
    }),
    'English label'
  );
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'vi', {
      vi: '   ',
      en: 'English only',
    }),
    'English only'
  );
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'en', {
      vi: 'Vietnamese only',
      en: null,
    }),
    'Vietnamese only'
  );
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'en'),
    'custom_rel'
  );
  assert.equal(getRelationTypeLabel(null, 'forward', 'vi'), '');
  assert.equal(getRelationTypeLabel(undefined, 'reverse', 'en'), '');

  // Null-prototype fallback records are supported.
  const nullProtoFallback = Object.create(null) as {
    vi?: string;
    en?: string;
  };
  nullProtoFallback.vi = 'Nhãn null proto';
  nullProtoFallback.en = 'Null proto label';
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'vi', nullProtoFallback),
    'Nhãn null proto'
  );
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'en', nullProtoFallback),
    'Null proto label'
  );

  // Strict param parsing rejects casing/whitespace/missing prefix.
  assert.equal(parseRelationFilterParamName('developed_by'), null);
  assert.equal(parseRelationFilterParamName('rel_DEVELOPED_BY'), null);
  assert.equal(parseRelationFilterParamName('rel_developed_by '), null);
  assert.equal(parseRelationFilterParamName('rel_'), null);
}

function testPrototypePollutionAndUnsafeKeys(): void {
  const unsafeKeys = [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
  ];

  for (const key of unsafeKeys) {
    assert.equal(isRelationTypeCode(key), false);
    assert.equal(getRelationTypeDefinition(key), null);
    assert.equal(relationFilterParamName(key as RelationTypeCode), '');
    assert.equal(parseRelationFilterParamName(`rel_${key}`), null);
  }

  const objProto = Object.prototype as Record<string, unknown>;
  const definePolluted = (key: string, value: unknown): void => {
    const desc = Object.create(null) as PropertyDescriptor;
    desc.value = value;
    desc.configurable = true;
    desc.writable = true;
    desc.enumerable = true;
    Object.defineProperty(objProto, key, desc);
  };

  definePolluted('vi', 'polluted_vi');
  definePolluted('en', 'polluted_en');
  definePolluted('polluted_rel', {
    code: 'polluted_rel',
    forwardLabel: { vi: 'hack', en: 'hack', cs: 'hack' },
  });
  definePolluted('0', 'polluted_index_0');

  try {
    assert.equal(isRelationTypeCode('polluted_rel'), false);
    assert.equal(getRelationTypeDefinition('polluted_rel'), null);
    assert.equal(parseRelationFilterParamName('rel_polluted_rel'), null);
    assert.equal(
      relationFilterParamName('polluted_rel' as RelationTypeCode),
      ''
    );

    // Empty fallback object must NOT inherit Object.prototype.vi / .en.
    assert.equal(
      getRelationTypeLabel('unknown_rel', 'forward', 'vi', {}),
      'unknown_rel'
    );
    assert.equal(
      getRelationTypeLabel('unknown_rel', 'forward', 'en', {}),
      'unknown_rel'
    );

    // Locale resolution must not be affected by polluted Object.prototype[0].
    assert.equal(
      getRelationTypeLabel('developed_by', 'forward', 'en-US'),
      'Developer'
    );
    assert.equal(
      getRelationTypeLabel('developed_by', 'forward', 'cs_CZ'),
      'Developer'
    );
  } finally {
    delete objProto.vi;
    delete objProto.en;
    delete objProto.polluted_rel;
    delete objProto['0'];
  }
}

function testHostileInputsAndRevokedProxies(): void {
  const { proxy: revokedProxy, revoke } = Proxy.revocable(
    { vi: 'ok', en: 'ok' },
    {}
  );
  revoke();

  const throwingToString = {
    toString(): string {
      throw new Error('toString should not be invoked');
    },
    valueOf(): string {
      throw new Error('valueOf should not be invoked');
    },
    [Symbol.toPrimitive](): string {
      throw new Error('toPrimitive should not be invoked');
    },
  };

  const nullProtoObj = Object.create(null) as Record<string, unknown>;
  const boxedString = new String('developed_by');

  const hostileValues: unknown[] = [
    revokedProxy,
    throwingToString,
    nullProtoObj,
    boxedString,
    Symbol('rel'),
    123n,
    NaN,
    Infinity,
    -Infinity,
    -0,
    0,
    42,
    true,
    false,
    null,
    undefined,
    ['developed_by'],
    new Date(),
    /developed_by/,
    new Map(),
    new Set(['developed_by']),
  ];

  for (const hostile of hostileValues) {
    assert.equal(isRelationTypeCode(hostile), false);
    assert.equal(
      getRelationTypeDefinition(hostile as string | null | undefined),
      null
    );
    assert.equal(relationFilterParamName(hostile as RelationTypeCode), '');
    assert.equal(parseRelationFilterParamName(hostile as string), null);
    assert.equal(
      getRelationTypeLabel(
        hostile as string | null | undefined,
        hostile as 'forward' | 'reverse',
        hostile as string | null | undefined,
        hostile as { vi?: string; en?: string }
      ),
      ''
    );
  }

  // Known code with hostile direction/locale/fallback never throws.
  assert.equal(
    getRelationTypeLabel(
      'developed_by',
      revokedProxy as unknown as 'forward',
      revokedProxy as unknown as string,
      revokedProxy as unknown as { vi?: string }
    ),
    'Dự án đã phát triển'
  );

  // Fallback with throwing getter on `vi` still falls back cleanly to `en`.
  const partialThrowFallback: Record<string, unknown> = {
    en: 'Safe English',
  };
  Object.defineProperty(partialThrowFallback, 'vi', {
    enumerable: true,
    get() {
      throw new Error('getter exploded');
    },
  });
  assert.equal(
    getRelationTypeLabel(
      'custom_rel',
      'forward',
      'vi',
      partialThrowFallback as { vi?: string; en?: string }
    ),
    'Safe English'
  );

  // Fallback with throwing getters on both `vi` and `en` falls back to safe code.
  const allThrowFallback: Record<string, unknown> = {};
  Object.defineProperty(allThrowFallback, 'vi', {
    enumerable: true,
    get() {
      throw new Error('vi exploded');
    },
  });
  Object.defineProperty(allThrowFallback, 'en', {
    enumerable: true,
    get() {
      throw new Error('en exploded');
    },
  });
  assert.equal(
    getRelationTypeLabel(
      'custom_rel',
      'forward',
      'vi',
      allThrowFallback as { vi?: string; en?: string }
    ),
    'custom_rel'
  );

  // Non-plain fallback objects (arrays, class instances) are ignored.
  const arrayWithProps = ['x'] as unknown as { vi?: string; en?: string };
  arrayWithProps.vi = 'Array vi';
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'vi', arrayWithProps),
    'custom_rel'
  );

  class CustomFallback {
    vi = 'Class vi';
    en = 'Class en';
  }
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'vi', new CustomFallback()),
    'custom_rel'
  );
}

function testLoneSurrogatesControlCharsAndBounds(): void {
  // Lone surrogates in code lookup are rejected.
  assert.equal(getRelationTypeDefinition('developed_by\uD800'), null);
  assert.equal(getRelationTypeDefinition('\uDC00built_by'), null);
  assert.equal(isRelationTypeCode('developed_by\uD800'), false);
  assert.equal(parseRelationFilterParamName('rel_developed_by\uD800'), null);

  // Control and zero-width chars in code lookup are stripped cleanly.
  assert.equal(
    getRelationTypeDefinition('\u200B\uFEFFdeveloped_by\u0000'),
    RELATION_TYPES_CATALOG.developed_by
  );

  // Lone surrogates and control/bidi chars are stripped from fallback and unknown code outputs.
  const cleanedFallback = getRelationTypeLabel('custom_rel', 'forward', 'vi', {
    vi: 'Nhãn\uD800\u0000\u202E mới\uDC00',
  });
  assert.equal(cleanedFallback, 'Nhãn mới');
  assert.equal(HAS_LONE_SURROGATE_RE.test(cleanedFallback), false);

  // Lone-surrogate-only / control-only fallback is treated as empty.
  assert.equal(
    getRelationTypeLabel('custom_rel', 'forward', 'vi', {
      vi: ' \uDC00\uD800\u0000\u200B ',
      en: 'Fallback EN',
    }),
    'Fallback EN'
  );

  const cleanedCode = getRelationTypeLabel(
    'custom\uD800_rel\uDC00\u0000',
    'forward',
    'en'
  );
  assert.equal(cleanedCode, 'custom_rel');
  assert.equal(HAS_LONE_SURROGATE_RE.test(cleanedCode), false);

  // Valid surrogate pairs (emoji) are preserved and clipping does not split pairs.
  const longEmoji = '🏢'.repeat(200);
  const clipped = getRelationTypeLabel('custom_rel', 'forward', 'vi', {
    vi: longEmoji,
  });
  assert.equal(HAS_LONE_SURROGATE_RE.test(clipped), false);
  assert.equal(clipped.length <= 256, true);
  assert.equal(clipped.length > 0, true);

  // Overly long code / param inputs are rejected quickly.
  const hugePadding = ' '.repeat(10_000);
  assert.equal(getRelationTypeDefinition(`${hugePadding}developed_by`), null);
  assert.equal(
    parseRelationFilterParamName(`rel_developed_by${hugePadding}`),
    null
  );
  assert.equal(
    getRelationTypeLabel('developed_by', 'forward', `cs-${'x'.repeat(10_000)}`),
    'Developer'
  );
}

testFrozenConstants();
testValidBehavior();
testPrototypePollutionAndUnsafeKeys();
testHostileInputsAndRevokedProxies();
testLoneSurrogatesControlCharsAndBounds();

console.log('relation-types tests passed.');
