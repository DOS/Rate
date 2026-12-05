import assert from 'node:assert/strict';
import {
  OFFER_FRESHNESS_REPORT_DAYS,
  OFFER_STALE_AFTER_DAYS,
  OFFER_STALE_AFTER_DAYS_BY_PLATFORM,
  isObservationStale,
  observationAgeDays,
  offerStaleAfterDays,
  parseObservedAt,
} from '../rules/index.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-04T00:00:00Z');
const daysAgo = (n: number): string => new Date(NOW - n * DAY).toISOString();

function testPolicy(): void {
  assert.equal(OFFER_STALE_AFTER_DAYS, 14);
  assert.deepEqual(OFFER_STALE_AFTER_DAYS_BY_PLATFORM, {});
  assert.deepEqual([...OFFER_FRESHNESS_REPORT_DAYS], [3, 7, 14]);
  assert.equal(offerStaleAfterDays('tiki'), 14);
  assert.equal(offerStaleAfterDays(undefined), 14);
  assert.equal(offerStaleAfterDays(' Tiki ', { tiki: 21 }), 21);
  assert.equal(offerStaleAfterDays('tiki', { tiki: 0 }), 14);
  assert.equal(offerStaleAfterDays('tiki', { tiki: Number.NaN }), 14);

  const inheritedOverrides = Object.create({
    inherited: 99,
    constructor: 99,
    tostring: 99,
    valueof: 99,
  }) as Record<string, number>;
  for (const key of [
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'inherited',
  ]) {
    assert.equal(offerStaleAfterDays(key), OFFER_STALE_AFTER_DAYS);
    assert.equal(
      offerStaleAfterDays(key, inheritedOverrides),
      OFFER_STALE_AFTER_DAYS
    );
  }
  assert.equal(
    offerStaleAfterDays('tiki', null as unknown as Record<string, number>),
    OFFER_STALE_AFTER_DAYS
  );
  assert.equal(
    offerStaleAfterDays('0', [99] as unknown as Record<string, number>),
    OFFER_STALE_AFTER_DAYS
  );
}

function testStale(): void {
  assert.equal(isObservationStale(daysAgo(2), 'shopee', NOW), false);
  assert.equal(isObservationStale(daysAgo(14), 'shopee', NOW), false);
  assert.equal(isObservationStale(daysAgo(15), 'shopee', NOW), true);
  assert.equal(isObservationStale(daysAgo(20), 'shopee', NOW), true);
  assert.equal(
    isObservationStale(daysAgo(20), 'tiki', NOW, { tiki: 21 }),
    false
  );
  assert.equal(
    isObservationStale(daysAgo(22), 'tiki', NOW, { tiki: 21 }),
    true
  );
  const inheritedOverrides = Object.create({
    inherited: 99,
    constructor: 99,
    tostring: 99,
    valueof: 99,
  }) as Record<string, number>;
  for (const key of [
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'inherited',
  ]) {
    assert.equal(isObservationStale(daysAgo(14), key, NOW), false);
    assert.equal(isObservationStale(daysAgo(15), key, NOW), true);
    assert.equal(
      isObservationStale(daysAgo(15), key, NOW, inheritedOverrides),
      true
    );
  }
  assert.equal(
    isObservationStale(
      daysAgo(15),
      'tiki',
      NOW,
      null as unknown as Record<string, number>
    ),
    true
  );
  assert.equal(
    isObservationStale(daysAgo(15), '0', NOW, [99] as unknown as Record<
      string,
      number
    >),
    true
  );
  // An unknown age is never called stale.
  assert.equal(isObservationStale(null, 'shopee', NOW), false);
  assert.equal(isObservationStale(undefined, 'shopee', NOW), false);
  assert.equal(isObservationStale('', 'shopee', NOW), false);
  assert.equal(isObservationStale('not a date', 'shopee', NOW), false);
  assert.equal(isObservationStale(daysAgo(20), 'shopee', Number.NaN), false);
  // A timestamp in the future is not stale.
  assert.equal(isObservationStale(daysAgo(-3), 'shopee', NOW), false);
}

function testAge(): void {
  assert.equal(observationAgeDays(daysAgo(20), NOW), 20);
  assert.equal(observationAgeDays(daysAgo(0), NOW), 0);
  assert.equal(observationAgeDays(daysAgo(-3), NOW), 0);
  assert.equal(observationAgeDays(null, NOW), null);
  assert.equal(parseObservedAt(daysAgo(1)), NOW - DAY);
  assert.equal(parseObservedAt(42), null);
}

testPolicy();
testStale();
testAge();
console.warn('shared-data offer-freshness tests passed');
