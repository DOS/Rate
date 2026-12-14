import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LEADERBOARD_URL_PRICE_SEGMENTS,
  mergeLeaderboardFiltersIntoSearch,
  parseLeaderboardBrandParam,
  parseLeaderboardFilterParams,
  parseLeaderboardSegmentParam,
  resolveLeaderboardBrandFromSlug,
  resolveLeaderboardFiltersForCategorySwitch,
  serializeLeaderboardBrandParam,
  serializeLeaderboardSegmentParam,
  toLeaderboardBrandSlug,
} from '../leaderboard-url-state';

const testDir = dirname(fileURLToPath(import.meta.url));
const urlStateSrc = readFileSync(
  join(testDir, '..', 'leaderboard-url-state.ts'),
  'utf8'
);
const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

async function main() {
  console.warn(
    'Running leaderboard URL state persistence test suite (DOS/Rate#3817)...'
  );

  // 1. Source hygiene: zero em-dashes or en-dashes
  for (const [label, src] of [
    ['leaderboard-url-state.ts', urlStateSrc],
    ['leaderboard-url-state.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  assert.deepEqual(LEADERBOARD_URL_PRICE_SEGMENTS, [
    'all',
    'budget',
    'mid',
    'flagship',
  ]);

  // 2. Segment parsing: canonical URL tokens, internal aliases, case/whitespace, hostile inputs
  assert.equal(parseLeaderboardSegmentParam('budget'), 'under15m');
  assert.equal(parseLeaderboardSegmentParam('  MID  '), '15to25m');
  assert.equal(parseLeaderboardSegmentParam('Flagship'), 'over25m');
  assert.equal(parseLeaderboardSegmentParam('all'), 'all');
  assert.equal(parseLeaderboardSegmentParam('under15m'), 'under15m');
  assert.equal(parseLeaderboardSegmentParam('15to25m'), '15to25m');
  assert.equal(parseLeaderboardSegmentParam('over25m'), 'over25m');

  const highSurrogate = String.fromCharCode(0xd800);
  const lowSurrogate = String.fromCharCode(0xdc00);
  for (const hostile of [
    null,
    undefined,
    '',
    '   ',
    42,
    {},
    ['budget'],
    'unknown',
    '__proto__',
    'constructor',
    'prototype',
    'budget\u0000',
    `budget${highSurrogate}`,
    `${lowSurrogate}mid`,
    '<script>alert(1)</script>',
    'a'.repeat(200),
  ]) {
    assert.equal(
      parseLeaderboardSegmentParam(hostile),
      'all',
      `parseLeaderboardSegmentParam must reject hostile input ${String(hostile)}`
    );
  }

  // 3. Segment serialization: omits default 'all' and suppresses non-retail categories
  assert.equal(serializeLeaderboardSegmentParam('under15m'), 'budget');
  assert.equal(serializeLeaderboardSegmentParam('15to25m'), 'mid');
  assert.equal(serializeLeaderboardSegmentParam('over25m'), 'flagship');
  assert.equal(serializeLeaderboardSegmentParam('budget'), 'budget');
  assert.equal(serializeLeaderboardSegmentParam('all'), null);
  assert.equal(serializeLeaderboardSegmentParam('invalid'), null);
  assert.equal(
    serializeLeaderboardSegmentParam('under15m', { isNonRetail: true }),
    null
  );
  assert.equal(
    serializeLeaderboardSegmentParam('over25m', { isNonRetail: false }),
    'flagship'
  );

  // 4. Brand slugification & strict URL parsing
  assert.equal(toLeaderboardBrandSlug('Samsung'), 'samsung');
  assert.equal(toLeaderboardBrandSlug('Apple'), 'apple');
  assert.equal(toLeaderboardBrandSlug('TP-Link'), 'tp-link');
  assert.equal(toLeaderboardBrandSlug('Bang & Olufsen'), 'bang-olufsen');
  assert.equal(toLeaderboardBrandSlug('A.O. Smith'), 'a-o-smith');
  assert.equal(toLeaderboardBrandSlug('Điện Máy Xanh'), 'dien-may-xanh');
  assert.equal(toLeaderboardBrandSlug('all'), null);
  assert.equal(toLeaderboardBrandSlug('ALL'), null);
  assert.equal(toLeaderboardBrandSlug(''), null);
  assert.equal(toLeaderboardBrandSlug('   '), null);
  assert.equal(toLeaderboardBrandSlug('__proto__'), null);
  assert.equal(toLeaderboardBrandSlug('constructor'), null);
  assert.equal(toLeaderboardBrandSlug('prototype'), null);
  assert.equal(toLeaderboardBrandSlug('Brand\u0000Name'), null);
  assert.equal(toLeaderboardBrandSlug(`Brand${highSurrogate}`), null);
  assert.equal(toLeaderboardBrandSlug('x'.repeat(200)), null);

  assert.equal(parseLeaderboardBrandParam('samsung'), 'samsung');
  assert.equal(parseLeaderboardBrandParam('  Apple  '), 'apple');
  assert.equal(parseLeaderboardBrandParam('tp-link'), 'tp-link');
  assert.equal(parseLeaderboardBrandParam('3m'), '3m');
  assert.equal(serializeLeaderboardBrandParam('Samsung'), 'samsung');
  assert.equal(serializeLeaderboardBrandParam('all'), null);

  for (const hostileBrand of [
    null,
    undefined,
    '',
    '   ',
    'all',
    'ALL',
    '__proto__',
    'constructor',
    'prototype',
    '<script>alert(1)</script>',
    '../../etc/passwd',
    'samsung;drop',
    'samsung--galaxy',
    '-samsung',
    'samsung-',
    'samsung galaxy',
    'samsung\u0000',
    `samsung${highSurrogate}`,
    'a'.repeat(65),
    'a'.repeat(300),
    { toString: () => 'samsung' },
  ]) {
    assert.equal(
      parseLeaderboardBrandParam(hostileBrand),
      null,
      `parseLeaderboardBrandParam must reject hostile/malformed input ${String(hostileBrand)}`
    );
  }

  // 5. Resolving URL brand slugs against category availableBrands (incl. sparse/throwing traps)
  const smartphoneBrands = [
    'Apple',
    'Bang & Olufsen',
    'OPPO',
    'Samsung',
    'TP-Link',
    'Xiaomi',
  ];
  assert.equal(
    resolveLeaderboardBrandFromSlug('samsung', smartphoneBrands),
    'Samsung'
  );
  assert.equal(
    resolveLeaderboardBrandFromSlug('APPLE', smartphoneBrands),
    'Apple'
  );
  assert.equal(
    resolveLeaderboardBrandFromSlug('bang-olufsen', smartphoneBrands),
    'Bang & Olufsen'
  );
  assert.equal(
    resolveLeaderboardBrandFromSlug('tp-link', smartphoneBrands),
    'TP-Link'
  );
  assert.equal(
    resolveLeaderboardBrandFromSlug('nonexistent', smartphoneBrands),
    'all'
  );
  assert.equal(resolveLeaderboardBrandFromSlug('all', smartphoneBrands), 'all');
  assert.equal(
    resolveLeaderboardBrandFromSlug('<script>', smartphoneBrands),
    'all'
  );
  assert.equal(
    resolveLeaderboardBrandFromSlug(
      'samsung',
      null as unknown as readonly string[]
    ),
    'all'
  );

  // Sparse array with a throwing getter must not crash brand resolution
  const hostileBrandArray: string[] = [];
  Object.defineProperty(hostileBrandArray, '0', {
    get() {
      throw new Error('trap');
    },
    enumerable: true,
    configurable: true,
  });
  hostileBrandArray[2] = 'Samsung';
  assert.equal(
    resolveLeaderboardBrandFromSlug('samsung', hostileBrandArray),
    'Samsung'
  );

  // 6. Combined parseLeaderboardFilterParams (URLSearchParams, plain object, non-retail, throwing proxy)
  const sp = new URLSearchParams(
    'cat=smartphones&segment=budget&brand=samsung&criterion=user'
  );
  assert.deepEqual(
    parseLeaderboardFilterParams(sp, { availableBrands: smartphoneBrands }),
    {
      segment: 'under15m',
      brandSlug: 'samsung',
      brand: 'Samsung',
    }
  );
  assert.deepEqual(
    parseLeaderboardFilterParams(sp, {
      isNonRetail: true,
      availableBrands: smartphoneBrands,
    }),
    {
      segment: 'all',
      brandSlug: 'samsung',
      brand: 'Samsung',
    }
  );
  assert.deepEqual(
    parseLeaderboardFilterParams(
      { segment: 'flagship', brand: 'nokia' },
      { availableBrands: smartphoneBrands }
    ),
    {
      segment: 'over25m',
      brandSlug: 'nokia',
      brand: 'all',
    }
  );
  const throwingSearchParams = {
    get() {
      throw new Error('boom');
    },
  };
  assert.deepEqual(parseLeaderboardFilterParams(throwingSearchParams), {
    segment: 'all',
    brandSlug: null,
    brand: 'all',
  });

  // 7. Round-trip URL serialization preserving ?cat=, ?criterion=, ?preset=, ?persona=, ?weights=
  const fullMerged = mergeLeaderboardFiltersIntoSearch(
    '?cat=smartphones&criterion=user&preset=gaming&weights=camera:40,battery:60',
    { segment: 'under15m', brand: 'Samsung' }
  );
  assert.equal(
    fullMerged,
    '?cat=smartphones&criterion=user&preset=gaming&weights=camera%3A40%2Cbattery%3A60&segment=budget&brand=samsung'
  );
  const parsedBack = parseLeaderboardFilterParams(
    new URLSearchParams(fullMerged),
    { availableBrands: smartphoneBrands }
  );
  assert.deepEqual(parsedBack, {
    segment: 'under15m',
    brandSlug: 'samsung',
    brand: 'Samsung',
  });

  // Persona query preservation alongside segment + brand
  const withPersona = mergeLeaderboardFiltersIntoSearch(
    '?cat=smartphones&criterion=combined&persona=gaming',
    { segment: '15to25m', brand: 'TP-Link' }
  );
  assert.equal(
    withPersona,
    '?cat=smartphones&criterion=combined&persona=gaming&segment=mid&brand=tp-link'
  );

  // Clearing back to default 'all' removes both segment and brand cleanly
  const cleared = mergeLeaderboardFiltersIntoSearch(fullMerged, {
    segment: 'all',
    brand: 'all',
  });
  assert.equal(
    cleared,
    '?cat=smartphones&criterion=user&preset=gaming&weights=camera%3A40%2Cbattery%3A60'
  );

  // Non-retail category strips segment even if a segment was passed
  const nonRetailUrl = mergeLeaderboardFiltersIntoSearch(
    '?cat=banks&criterion=combined&segment=flagship&brand=apple',
    { segment: 'over25m', brand: 'all', isNonRetail: true }
  );
  assert.equal(nonRetailUrl, '?cat=banks&criterion=combined');

  // 8. Category switch filter resolution
  // Switching to a different category without known brands resets brand, preserves retail segment
  assert.deepEqual(
    resolveLeaderboardFiltersForCategorySwitch(
      { segment: 'under15m', brand: 'Samsung' },
      { isNonRetail: false, isSameCategory: false, nextCategoryBrands: null }
    ),
    { segment: 'under15m', brand: 'all' }
  );

  // Switching to a non-retail category resets both segment and incompatible brand
  assert.deepEqual(
    resolveLeaderboardFiltersForCategorySwitch(
      { segment: 'over25m', brand: 'Samsung' },
      {
        isNonRetail: true,
        isSameCategory: false,
        nextCategoryBrands: ['Vietcombank', 'Techcombank'],
      }
    ),
    { segment: 'all', brand: 'all' }
  );

  // Switching to a loaded category that DOES contain the brand keeps compatible brand
  assert.deepEqual(
    resolveLeaderboardFiltersForCategorySwitch(
      { segment: '15to25m', brand: 'Apple' },
      {
        isNonRetail: false,
        isSameCategory: false,
        nextCategoryBrands: ['Apple', 'ASUS', 'Dell'],
      }
    ),
    { segment: '15to25m', brand: 'Apple' }
  );

  // Switching to a loaded category that lacks the brand resets cleanly to 'all'
  assert.deepEqual(
    resolveLeaderboardFiltersForCategorySwitch(
      { segment: '15to25m', brand: 'OPPO' },
      {
        isNonRetail: false,
        isSameCategory: false,
        nextCategoryBrands: ['Apple', 'ASUS', 'Dell'],
      }
    ),
    { segment: '15to25m', brand: 'all' }
  );

  // Staying on the same category preserves both segment and brand
  assert.deepEqual(
    resolveLeaderboardFiltersForCategorySwitch(
      { segment: 'over25m', brand: 'Samsung' },
      {
        isNonRetail: false,
        isSameCategory: true,
        nextCategoryBrands: smartphoneBrands,
      }
    ),
    { segment: 'over25m', brand: 'Samsung' }
  );

  // Hostile oversized non-string array must stay strictly bounded by MAX_BRANDS_SCAN
  const paddedNullBrands = new Array(6_000).fill(null) as unknown as string[];
  paddedNullBrands[5_500] = 'Samsung';
  assert.equal(
    resolveLeaderboardBrandFromSlug('samsung', paddedNullBrands),
    'all',
    'resolveLeaderboardBrandFromSlug must stop scanning after MAX_BRANDS_SCAN slots'
  );

  // Defensive null/undefined options must not throw
  assert.equal(
    mergeLeaderboardFiltersIntoSearch(
      '?cat=smartphones&segment=budget&brand=apple',
      null as unknown as { segment?: string }
    ),
    '?cat=smartphones'
  );
  assert.deepEqual(
    resolveLeaderboardFiltersForCategorySwitch(
      null as unknown as { segment: 'all'; brand: string },
      null as unknown as { isNonRetail?: boolean }
    ),
    { segment: 'all', brand: 'all' }
  );

  console.warn('  ✅ leaderboard URL state persistence test suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
