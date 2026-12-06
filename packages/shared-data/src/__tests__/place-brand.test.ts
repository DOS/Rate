import assert from 'node:assert/strict';
import {
  brandHasForeignBranchLabel,
  cleanPlaceBrand,
  foreignBranchLabelInBrand,
} from '../rules/index.js';
import { assertLinearTime } from './timing.js';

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

function testNonStrings(): void {
  assert.equal(cleanPlaceBrand(null), null);
  assert.equal(cleanPlaceBrand(undefined), null);
  assert.equal(foreignBranchLabelInBrand(null), null);
  assert.equal(brandHasForeignBranchLabel(undefined), false);
  assert.equal(brandHasForeignBranchLabel(42 as unknown as string), false);
}

function testTrailingSeparatorsParityAndAdversarialTiming(): void {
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

  assertLinearTime(
    'cleanPlaceBrand adversarial input',
    (count) => {
      const adversarialMatch =
        'Anytime Fitness' +
        ',;:|/\\-\u2013\u2014()[] \u00a0'.repeat(Math.floor(count / 14)) +
        ' Sec-7 Dwarka Delhi';
      const adversarialMiss =
        'Anytime Fitness' + ', '.repeat(Math.floor(count / 2)) + '!';
      return () => {
        assert.equal(cleanPlaceBrand(adversarialMatch), 'Anytime Fitness');
        assert.equal(cleanPlaceBrand(adversarialMiss), adversarialMiss);
      };
    },
    50_000
  );
}

testCleansTheReportedBrand();
testSectorMarkerVariants();
testRealVietnamVenuesAreNeverTouched();
testCleanBrandsAndLookalikesAreLeftAlone();
testNeverEmptiesABrand();
testNonStrings();
testTrailingSeparatorsParityAndAdversarialTiming();
console.log('place-brand tests passed');
