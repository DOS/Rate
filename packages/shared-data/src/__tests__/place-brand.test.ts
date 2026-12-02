import assert from 'node:assert/strict';
import {
  brandNamesForeignLocation,
  cleanPlaceBrand,
  foreignLocationInBrand,
} from '../rules/index.js';

function testCleansTheReportedBrand(): void {
  // DOS/Rate#2200: a Thu Duc gym carried another branch's name.
  assert.equal(
    cleanPlaceBrand('Anytime Fitness Sec-7 Dwarka Delhi'),
    'Anytime Fitness'
  );
  assert.equal(
    foreignLocationInBrand('Anytime Fitness Sec-7 Dwarka Delhi'),
    'Sec-7'
  );
  assert.equal(
    brandNamesForeignLocation('Anytime Fitness Sec-7 Dwarka Delhi'),
    true
  );
}

function testSectorAndCityVariants(): void {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['Anytime Fitness Sector 15 Noida', 'Anytime Fitness'],
    ['Anytime Fitness Sec 7', 'Anytime Fitness'],
    ['Cult.fit Koramangala Bangalore', 'Cult.fit Koramangala'],
    ['Gold’s Gym - Andheri Mumbai', 'Gold’s Gym - Andheri'],
    ['Anytime Fitness, New Delhi', 'Anytime Fitness'],
    ['  Anytime   Fitness   Dwarka  ', 'Anytime Fitness'],
    ['Anytime Fitness DWARKA DELHI', 'Anytime Fitness'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(cleanPlaceBrand(input), expected, input);
    assert.equal(brandNamesForeignLocation(input), true, input);
  }
}

function testLeavesCleanBrandsAlone(): void {
  const brands = [
    'Anytime Fitness',
    'California Fitness & Yoga',
    'Highlands Coffee',
    "Pizza 4P's",
    'Singapore Airlines',
    'Seoul Center',
    'Hà Nội Sec',
    'Elite Fitness',
    'Independent',
    'Khác',
    'Nha khoa Paris',
    'Sector Gym',
    'Pune',
  ];
  for (const brand of brands) {
    assert.equal(cleanPlaceBrand(brand), brand, brand);
    assert.equal(brandNamesForeignLocation(brand), false, brand);
  }
}

function testNeverEmptiesABrand(): void {
  // A brand that is a place name, or would keep under two characters, is returned as is.
  assert.equal(cleanPlaceBrand('Delhi Belly'), 'Delhi Belly');
  assert.equal(cleanPlaceBrand('A Delhi'), 'A Delhi');
  assert.equal(cleanPlaceBrand('Dwarka'), 'Dwarka');
  assert.equal(cleanPlaceBrand(''), '');
}

function testNonStrings(): void {
  assert.equal(cleanPlaceBrand(null), null);
  assert.equal(cleanPlaceBrand(undefined), null);
  assert.equal(foreignLocationInBrand(null), null);
  assert.equal(brandNamesForeignLocation(undefined), false);
  assert.equal(brandNamesForeignLocation(42 as unknown as string), false);
}

function testWordBoundaries(): void {
  // A foreign word inside a longer word is not a match.
  assert.equal(
    cleanPlaceBrand('Anytime Fitness Punedge'),
    'Anytime Fitness Punedge'
  );
  assert.equal(cleanPlaceBrand('Gym Secure 7'), 'Gym Secure 7');
  assert.equal(brandNamesForeignLocation('Gym Seca 7'), false);
}

testCleansTheReportedBrand();
testSectorAndCityVariants();
testLeavesCleanBrandsAlone();
testNeverEmptiesABrand();
testNonStrings();
testWordBoundaries();
console.log('place-brand tests passed');
