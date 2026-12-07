import assert from 'node:assert/strict';
import {
  brandHasForeignBranchLabel,
  cleanPlaceBrand,
  foreignBranchLabelInBrand,
} from '../rules/index.js';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeHostileObject(): object {
  return {
    toString() {
      throw new Error('hostile toString');
    },
    valueOf() {
      throw new Error('hostile valueOf');
    },
  };
}

function testCleansTheReportedBrand(): void {
  // DOS/Rate#2200: a Thu Duc gym carried another branch's name.
  assert.equal(
    cleanPlaceBrand('Anytime Fitness Sec-7 Dwarka Delhi'),
    'Anytime Fitness'
  );
  assert.equal(
    foreignBranchLabelInBrand('Anytime Fitness Sec-7 Dwarka Delhi'),
    'Sec-7 Dwarka Delhi'
  );
  assert.equal(
    brandHasForeignBranchLabel('Anytime Fitness Sec-7 Dwarka Delhi'),
    true
  );
}

function testSectorMarkerVariants(): void {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['Anytime Fitness Sector 15 Noida', 'Anytime Fitness'],
    ['Anytime Fitness Sec 7 Dwarka', 'Anytime Fitness'],
    ['Anytime Fitness Sec.7B Gurgaon', 'Anytime Fitness'],
    ['Anytime Fitness, Sec-62, Noida', 'Anytime Fitness'],
    ['  Anytime   Fitness   SEC-7   Dwarka  ', 'Anytime Fitness'],
    ['Gold’s Gym - Sector 18 Noida', 'Gold’s Gym'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(cleanPlaceBrand(input), expected, input);
    assert.equal(brandHasForeignBranchLabel(input), true, input);
  }
}

function testRealVietnamVenuesAreNeverTouched(): void {
  // A bare city word is no label: these are real Vietnamese venues (PO review of #2217).
  const brands = [
    'The Delhi Indian Restaurant',
    'Little Delhi Indian Restaurant',
    'Royal Delhi Restaurant',
    'Taj Mumbai',
    'Bollywood Mumbai Cafe',
    'Namaste Pune',
    'Nhà hàng Ấn Độ Delhi',
    'Delhi Belly',
    'Dwarka',
    'Pune',
    'Anytime Fitness Hà Nội',
    'Singapore Airlines',
    'Seoul Center',
  ];
  for (const brand of brands) {
    assert.equal(cleanPlaceBrand(brand), brand, brand);
    assert.equal(brandHasForeignBranchLabel(brand), false, brand);
    assert.equal(foreignBranchLabelInBrand(brand), null, brand);
  }
}

function testCleanBrandsAndLookalikesAreLeftAlone(): void {
  const brands = [
    'Anytime Fitness',
    'California Fitness & Yoga',
    'Highlands Coffee',
    "Pizza 4P's",
    'Independent',
    'Khác',
    'Sector Gym',
    'Samsung Sec 5',
    'Anytime Fitness Sec 7',
    'Gym Secure 7 Hanoi',
    'Sec 7 Gym',
    'Section 5 Cafe',
  ];
  for (const brand of brands) {
    assert.equal(cleanPlaceBrand(brand), brand, brand);
    assert.equal(brandHasForeignBranchLabel(brand), false, brand);
  }
}

function testNeverEmptiesABrand(): void {
  assert.equal(cleanPlaceBrand('A Sec-7 Dwarka'), 'A Sec-7 Dwarka');
  assert.equal(cleanPlaceBrand(''), '');
}

function testNonStringsAndHostileInputs(): void {
  for (const bad of [
    null,
    undefined,
    42,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -0,
    true,
    Symbol('brand'),
    Object.create(null),
    new Date(),
    new Map(),
    ['Anytime Fitness Sec-7 Dwarka'],
    makeHostileObject(),
    makeRevokedProxy({}),
  ]) {
    assert.equal(cleanPlaceBrand(bad as unknown as string), null);
    assert.equal(foreignBranchLabelInBrand(bad as unknown as string), null);
    assert.equal(brandHasForeignBranchLabel(bad as unknown as string), false);
  }
}

function testTrailingSeparatorsSurrogatesAndBounds(): void {
  const separatorCases: ReadonlyArray<readonly [string, string]> = [
    [
      'Anytime Fitness ,;:|/\\-\u2013\u2014()[]\u00a0\u2003\u3000 Sec-7 Dwarka',
      'Anytime Fitness',
    ],
    ['Cafe \u{1F600} - Sec-7 Dwarka', 'Cafe \u{1F600}'],
    ['A, - Sec-7 Dwarka', 'A, - Sec-7 Dwarka'],
    ['AB\u2014\u2013 Sec-7 Dwarka', 'AB'],
  ];
  for (const [input, expected] of separatorCases) {
    assert.equal(cleanPlaceBrand(input), expected, input);
  }

  // Lone UTF-16 surrogates and control chars are sanitized while valid emoji stay intact
  const cleanedSurrogate = cleanPlaceBrand(
    'Anytime\uD800\u0007 Fitness\uDC00 Sec-7 Dwarka\uD800'
  );
  assert.equal(cleanedSurrogate, 'Anytime Fitness');
  assert.equal(HAS_LONE_SURROGATE_RE.test(cleanedSurrogate), false);
  const labelSurrogate = foreignBranchLabelInBrand(
    'Anytime Fitness Sec-7 Dwarka\uDC00'
  );
  assert.equal(labelSurrogate, 'Sec-7 Dwarka');
  assert.equal(HAS_LONE_SURROGATE_RE.test(labelSurrogate ?? ''), false);

  // Overlong strings are deterministically bounded (zero wall-clock assertions)
  const overlongMiss = `Anytime Fitness ${', '.repeat(25_000)}!`;
  const boundedMiss = cleanPlaceBrand(overlongMiss);
  assert.ok(boundedMiss.length <= 512);
  assert.equal(HAS_LONE_SURROGATE_RE.test(boundedMiss), false);
  const overlongLateLabel = `${'Anytime Fitness '.repeat(60)}Sec-7 Dwarka Delhi`;
  assert.equal(brandHasForeignBranchLabel(overlongLateLabel), false);
  assert.equal(foreignBranchLabelInBrand(overlongLateLabel), null);

  // Object.prototype pollution does not affect brand cleaning
  const objProto = Object.prototype as Record<string, unknown>;
  Object.defineProperty(objProto, 'brand', {
    value: 'Anytime Fitness Sec-7 Dwarka Delhi',
    configurable: true,
    writable: true,
    enumerable: false,
  });
  try {
    assert.equal(cleanPlaceBrand('Highlands Coffee'), 'Highlands Coffee');
    assert.equal(brandHasForeignBranchLabel('Highlands Coffee'), false);
  } finally {
    delete objProto.brand;
  }
}

testCleansTheReportedBrand();
testSectorMarkerVariants();
testRealVietnamVenuesAreNeverTouched();
testCleanBrandsAndLookalikesAreLeftAlone();
testNeverEmptiesABrand();
testNonStringsAndHostileInputs();
testTrailingSeparatorsSurrogatesAndBounds();
console.log('place-brand tests passed');
