import assert from 'node:assert/strict';
import {
  formatCompactRadarAccessibleLabel,
  readSafeRadarSignal,
  sanitizeRadarMinSpreadPct,
  sanitizeRadarPercentage,
} from '../../radar/RadarBadge';
import {
  sanitizeCollapsibleText,
  sanitizeOpenOnHash,
} from '../PhoneCollapsible';
import {
  formatSafeVariantPriceLabel,
  sanitizeProductVariantLinks,
  sanitizeVariantBasePath,
  sanitizeVariantLinkText,
  sanitizeVariantMinPrice,
  sanitizeVariantSlug,
} from '../ProductVariantLinks';
import {
  sanitizeItemVariantOptions,
  sanitizeItemVariantText,
} from '../item/ItemVariantPicker';

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

const throwingValueOf = {
  valueOf() {
    throw new Error('boom valueOf');
  },
  toString() {
    throw new Error('boom toString');
  },
};

// 1. RadarBadge: sanitizeRadarPercentage
{
  assert.equal(sanitizeRadarPercentage(18.45, 100), 18.45);
  assert.equal(sanitizeRadarPercentage(' 24.5 ', 100), 24.5);
  assert.equal(sanitizeRadarPercentage(150, 100), 100);
  assert.equal(sanitizeRadarPercentage(0, 100), 0);
  assert.equal(Object.is(sanitizeRadarPercentage(-0, 100), 0), true);
  assert.equal(Object.is(sanitizeRadarPercentage('-0', 100), 0), true);
  assert.equal(sanitizeRadarPercentage(-5, 100), 0);
  assert.equal(sanitizeRadarPercentage(Number.NaN, 100), 0);
  assert.equal(sanitizeRadarPercentage(Number.POSITIVE_INFINITY, 100), 0);
  assert.equal(sanitizeRadarPercentage(Number.NEGATIVE_INFINITY, 100), 0);

  // Hostile inputs never throw and return 0
  const hostile: unknown[] = [
    Symbol('pct'),
    true,
    false,
    null,
    undefined,
    {},
    [],
    throwingValueOf,
    makeRevokedProxy({ value: 50 }),
    '',
    '   ',
    '0x10',
    '0b101',
    '0o77',
    '+0x10',
    '-0b10',
    '12\u0000',
    '\u000712',
    '\uD80012',
    '12\uDC00',
    '\uD800\u0000\uDC00',
    '1'.repeat(65),
    'Infinity',
    'NaN',
  ];
  for (const input of hostile) {
    const out = sanitizeRadarPercentage(input, 100);
    assert.equal(out, 0);
    assert.equal(Object.is(out, -0), false);
  }

  // Invalid maxPct falls back to 1000
  assert.equal(sanitizeRadarPercentage(1500, Number.NaN), 1000);
  assert.equal(sanitizeRadarPercentage(1500, -10), 1000);
  assert.equal(sanitizeRadarPercentage(1500, 0), 1000);
  assert.equal(sanitizeRadarPercentage(1500, Number.POSITIVE_INFINITY), 1000);
  assert.equal(sanitizeRadarPercentage(1500, '50' as unknown as number), 1000);
}

// 2. RadarBadge: sanitizeRadarMinSpreadPct
{
  assert.equal(
    sanitizeRadarMinSpreadPct(Number.POSITIVE_INFINITY),
    Number.POSITIVE_INFINITY
  );
  assert.equal(sanitizeRadarMinSpreadPct(Number.NEGATIVE_INFINITY, 10), 0);
  assert.equal(sanitizeRadarMinSpreadPct(Number.NaN, 10), 10);
  assert.equal(sanitizeRadarMinSpreadPct(-5, 10), 0);
  assert.equal(Object.is(sanitizeRadarMinSpreadPct(-0, 10), 0), true);
  assert.equal(Object.is(sanitizeRadarMinSpreadPct('-0', 10), 0), true);
  assert.equal(sanitizeRadarMinSpreadPct(0, 10), 0);
  assert.equal(sanitizeRadarMinSpreadPct(15, 10), 15);
  assert.equal(sanitizeRadarMinSpreadPct('15.5', 10), 15.5);
  assert.equal(sanitizeRadarMinSpreadPct('-12', 10), 0);

  // Hostile inputs fall back safely without throwing
  const hostile: unknown[] = [
    Symbol('spread'),
    true,
    false,
    null,
    undefined,
    {},
    [],
    throwingValueOf,
    makeRevokedProxy({ value: 20 }),
    '',
    '   ',
    '0x10',
    '0b10',
    '0o10',
    'Infinity',
    '10\u0000',
    '\uD80010',
    '1'.repeat(65),
  ];
  for (const input of hostile) {
    assert.equal(sanitizeRadarMinSpreadPct(input, 12), 12);
  }

  // Invalid fallback falls back to 10; -0 fallback normalizes to +0
  assert.equal(sanitizeRadarMinSpreadPct(undefined, Number.NaN), 10);
  assert.equal(sanitizeRadarMinSpreadPct(undefined, -5), 10);
  assert.equal(
    sanitizeRadarMinSpreadPct(undefined, Number.POSITIVE_INFINITY),
    10
  );
  assert.equal(
    sanitizeRadarMinSpreadPct(undefined, '5' as unknown as number),
    10
  );
  const negZeroFallback = sanitizeRadarMinSpreadPct(undefined, -0);
  assert.equal(negZeroFallback, 0);
  assert.equal(Object.is(negZeroFallback, 0), true);
}

// 3. RadarBadge: readSafeRadarSignal
{
  const revoked = makeRevokedProxy({ verdict: 'genuine_deal', savingsPct: 20 });
  const fromRevoked = readSafeRadarSignal(revoked);
  assert.equal(fromRevoked.verdict, 'none');
  assert.equal(fromRevoked.savingsPct, 0);
  assert.equal(fromRevoked.fakeMarkupPct, 0);
  assert.equal(fromRevoked.spreadPct, 0);

  // Throwing getters on signal object
  const throwingSignal = Object.defineProperties(
    {},
    {
      verdict: {
        enumerable: true,
        get() {
          throw new Error('verdict boom');
        },
      },
      savingsPct: {
        enumerable: true,
        get() {
          throw new Error('savings boom');
        },
      },
      genuineDeal: {
        enumerable: true,
        get() {
          throw new Error('deal boom');
        },
      },
    }
  );
  const fromThrowing = readSafeRadarSignal(throwingSignal);
  assert.equal(fromThrowing.verdict, 'none');
  assert.equal(fromThrowing.savingsPct, 0);
  assert.equal(fromThrowing.genuineDeal, null);

  // Valid signal preserves fields and clamps percentages
  const valid = readSafeRadarSignal({
    verdict: 'genuine_deal',
    savingsPct: 120,
    fakeMarkupPct: 25,
    spreadPct: 40,
    genuineDeal: { verdict: 'genuine_all_time_low' },
  });
  assert.equal(valid.verdict, 'genuine_deal');
  assert.equal(valid.savingsPct, 100);
  assert.equal(valid.fakeMarkupPct, 25);
  assert.equal(valid.spreadPct, 40);
  assert.deepEqual(valid.genuineDeal, { verdict: 'genuine_all_time_low' });

  // Prototype-polluted or non-plain objects fall back
  assert.equal(readSafeRadarSignal(null).verdict, 'none');
  assert.equal(readSafeRadarSignal(['genuine_deal']).verdict, 'none');
  assert.equal(readSafeRadarSignal(Symbol('sig')).verdict, 'none');

  // 3b. RadarBadge: formatCompactRadarAccessibleLabel strips leading emojis safely
  assert.equal(
    formatCompactRadarAccessibleLabel('🔥 Đáy giá đa sàn (-12,8%)'),
    'Đáy giá đa sàn (-12,8%)'
  );
  assert.equal(
    formatCompactRadarAccessibleLabel('✅ Below median (-12.8%)'),
    'Below median (-12.8%)'
  );
  assert.equal(
    formatCompactRadarAccessibleLabel('🚨 Cảnh báo giảm giá ảo (+21,0%)'),
    'Cảnh báo giảm giá ảo (+21,0%)'
  );
  assert.equal(
    formatCompactRadarAccessibleLabel('  🔥   Cross-platform low (-15.0%)  '),
    'Cross-platform low (-15.0%)'
  );
  assert.equal(formatCompactRadarAccessibleLabel('🔥'), '🔥');
  assert.equal(formatCompactRadarAccessibleLabel('   '), '');
  assert.equal(formatCompactRadarAccessibleLabel(null), '');
  assert.equal(formatCompactRadarAccessibleLabel(undefined), '');
  assert.equal(formatCompactRadarAccessibleLabel(Symbol('lbl')), '');
}

// 4. PhoneCollapsible: sanitizeOpenOnHash & sanitizeCollapsibleText
{
  assert.equal(sanitizeOpenOnHash('#specs'), '#specs');
  assert.equal(sanitizeOpenOnHash('#reviews-section'), '#reviews-section');
  assert.equal(
    sanitizeOpenOnHash('#' + 'a'.repeat(127)),
    '#' + 'a'.repeat(127)
  );

  const badHashes: unknown[] = [
    undefined,
    null,
    '',
    '#',
    'specs',
    '##'.repeat(70),
    '#specs\u0000',
    '#specs\n',
    '#specs\uD800',
    '#specs\uD800\u0000\uDC00',
    Symbol('#specs'),
    123,
    {},
    makeRevokedProxy({ hash: '#specs' }),
  ];
  for (const h of badHashes) {
    assert.equal(sanitizeOpenOnHash(h), undefined);
  }

  // Strip lone surrogates before control chars; preserve valid emoji pairs
  assert.equal(
    sanitizeCollapsibleText('Show more \uD83D\uDCF1'),
    'Show more 📱'
  );
  assert.equal(sanitizeCollapsibleText('A\uD800\u0000\uDC00B\nC'), 'ABC');
  assert.equal(sanitizeCollapsibleText(Symbol('lbl')), '');
  assert.equal(sanitizeCollapsibleText(null), '');
}

// 5. ProductVariantLinks helpers
{
  // sanitizeVariantBasePath
  assert.equal(sanitizeVariantBasePath('/smartphones'), '/smartphones');
  assert.equal(sanitizeVariantBasePath('/smartphones/'), '/smartphones');
  assert.equal(sanitizeVariantBasePath(' /en/laptops/// '), '/en/laptops');

  const badPaths: unknown[] = [
    '',
    '/',
    '//evil.com',
    '///evil.com',
    'http://evil.com',
    'javascript:alert(1)',
    '/smartphones/../admin',
    '/smartphones/..',
    '/smartphones?a=1',
    '/smartphones#hash',
    '/smartphones\\evil',
    'smartphones',
    '/' + 'a'.repeat(260),
    Symbol('/smartphones'),
    null,
    {},
  ];
  for (const p of badPaths) {
    assert.equal(sanitizeVariantBasePath(p), '');
  }

  // sanitizeVariantSlug
  assert.equal(sanitizeVariantSlug('iphone-16-256gb'), 'iphone-16-256gb');
  const badSlugs: unknown[] = [
    '',
    '   ',
    '.',
    '..',
    '../secret',
    'a..b',
    'a/b',
    'a\\b',
    'a?x=1',
    'a#top',
    'slug\u0000',
    'slug\uD800',
    'slug\uD800\u0000\uDC00',
    's'.repeat(201),
    Symbol('slug'),
    42,
  ];
  for (const s of badSlugs) {
    assert.equal(sanitizeVariantSlug(s), '');
  }

  // sanitizeVariantMinPrice & formatSafeVariantPriceLabel
  assert.equal(sanitizeVariantMinPrice(18_990_000), 18_990_000);
  assert.equal(Object.is(sanitizeVariantMinPrice(-0), 0), true);
  assert.equal(sanitizeVariantMinPrice(-100), 0);
  assert.equal(sanitizeVariantMinPrice(Number.NaN), 0);
  assert.equal(sanitizeVariantMinPrice(Number.POSITIVE_INFINITY), 0);
  assert.equal(sanitizeVariantMinPrice('1000'), 0);
  assert.equal(sanitizeVariantMinPrice(Symbol('p')), 0);

  assert.equal(
    formatSafeVariantPriceLabel((p: number) => `${p} VND`, 5000),
    '5000 VND'
  );
  assert.equal(
    formatSafeVariantPriceLabel(() => {
      throw new Error('formatter boom');
    }, 5000),
    ''
  );
  assert.equal(
    formatSafeVariantPriceLabel(
      () => '100\uD800\u0000\uDC00 \uD83D\uDE00',
      100
    ),
    '100 😀'
  );
  assert.equal(formatSafeVariantPriceLabel(null, 100), '');

  // sanitizeVariantLinkText
  assert.equal(sanitizeVariantLinkText('256GB \uD83D\uDCF1'), '256GB 📱');
  assert.equal(sanitizeVariantLinkText('X\uD800\u0000\uDC00Y\u0007'), 'XY');

  // sanitizeProductVariantLinks: revoked Proxy, sparse array, throwing getter, duplicates, 100 cap
  assert.deepEqual(sanitizeProductVariantLinks(makeRevokedProxy([])), []);
  assert.deepEqual(sanitizeProductVariantLinks(null), []);

  const sparse: unknown[] = [];
  sparse[1000] = {
    slug: 'iphone-16-128gb',
    label: '128GB\uD800\u0000\uDC00',
    minPrice: -0,
    current: false,
  };
  sparse[2000] = {
    slug: 'iphone-16-128gb',
    label: 'duplicate',
    minPrice: 999,
    current: true,
  };
  sparse[3000] = {
    slug: '../evil',
    label: 'bad',
    minPrice: 100,
    current: false,
  };
  const throwingEntry = Object.defineProperty({}, 'slug', {
    enumerable: true,
    get() {
      throw new Error('getter boom');
    },
  });
  sparse[4000] = throwingEntry;
  sparse[5000] = makeRevokedProxy({ slug: 'revoked' });

  const normalizedLinks = sanitizeProductVariantLinks(sparse);
  assert.equal(normalizedLinks.length, 1);
  const firstLink = normalizedLinks[0];
  assert.ok(firstLink);
  assert.equal(firstLink.slug, 'iphone-16-128gb');
  assert.equal(firstLink.label, '128GB');
  assert.equal(Object.is(firstLink.minPrice, 0), true);
  assert.equal(firstLink.current, false);

  // Max 100 entries bound
  const manyLinks = Array.from({ length: 150 }, (_, i) => ({
    slug: `variant-${i}`,
    label: `${i}GB`,
    minPrice: i * 1000,
    current: i === 0,
  }));
  assert.equal(sanitizeProductVariantLinks(manyLinks).length, 100);
}

// 6. ItemVariantPicker helpers
{
  assert.equal(sanitizeItemVariantText('128GB \uD83D\uDCF1'), '128GB 📱');
  assert.equal(sanitizeItemVariantText('A\uD800\u0000\uDC00B\r\n'), 'AB');
  assert.equal(sanitizeItemVariantText(Symbol('opt')), '');

  assert.deepEqual(sanitizeItemVariantOptions(makeRevokedProxy([])), []);
  assert.deepEqual(sanitizeItemVariantOptions('not-array'), []);

  const sparseOpts: unknown[] = [];
  sparseOpts[500] = {
    key: ' 128gb ',
    label: '128GB\uD800\u0000\uDC00',
    priceLabel: '18M \uD83D\uDE00\u0000',
  };
  sparseOpts[600] = {
    key: '128gb',
    label: 'duplicate',
    priceLabel: '99M',
  };
  sparseOpts[700] = {
    key: '   ',
    label: 'empty key',
    priceLabel: '0',
  };
  sparseOpts[800] = Object.defineProperty({}, 'key', {
    enumerable: true,
    get() {
      throw new Error('key getter boom');
    },
  });
  sparseOpts[900] = makeRevokedProxy({ key: 'revoked' });

  const normalizedOpts = sanitizeItemVariantOptions(sparseOpts);
  assert.deepEqual(normalizedOpts, [
    { key: '128gb', label: '128GB', priceLabel: '18M 😀' },
  ]);

  // Max 100 entries bound
  const manyOpts = Array.from({ length: 150 }, (_, i) => ({
    key: `k-${i}`,
    label: `Size ${i}`,
    priceLabel: `${i} VND`,
  }));
  assert.equal(sanitizeItemVariantOptions(manyOpts).length, 100);
}

console.log('✅ radar-and-product-utility-guards passed');
