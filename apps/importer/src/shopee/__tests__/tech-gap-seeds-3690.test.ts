/**
 * DOS/Rate#3690: the 19 published tech masters that missed a required key spec (#3675).
 * Six already have a sourced seed that states it: the pinned `backfill-specs --only` plan fills
 * them. That apply is wider than the missing keys: the seed's own values replace stored ones on
 * the keys it states, and five of the six seeds (three Honor, two Apple watch) also carry
 * `retract_spec_fields` that remove unsourced stored paths; Rate-Services reads the dry-run diff. The other 13 are exempt in the rule because the maker's page does not give one value
 * (several RAM sizes for one storage variant) or no value at all (Huawei watch chips); this test
 * keeps the exemption honest: a seed that later states the value removes the need for it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { missingRequiredKeySpecs } from '@repo/shared-data/rules';
import { FLAGSHIP_DEVICES_TO_SEED } from '../flagship-seed-data.js';

/** The pinned plan for Rate-Services: `backfill-specs --only <keys> --expect 6`. */
const PINNED_ONLY = [
  'honor:400:256gb',
  'honor:400:512gb',
  'honor:magic-v5:512gb',
  'xiaomi:redmi-note-15:128gb',
  'apple:watch-se-3-40mm-cellular:unknown',
  'apple:watch-series-10-46mm-cellular-titanium:64gb',
] as const;

/** The key each pinned master was missing on Production (2026-12-12). */
const PINNED_MISSING: Record<(typeof PINNED_ONLY)[number], readonly string[]> = {
  'honor:400:256gb': ['battery', 'chip'],
  'honor:400:512gb': ['battery', 'chip'],
  'honor:magic-v5:512gb': ['battery', 'chip'],
  'xiaomi:redmi-note-15:128gb': ['battery', 'chip'],
  'apple:watch-se-3-40mm-cellular:unknown': ['battery', 'chip', 'screen'],
  'apple:watch-series-10-46mm-cellular-titanium:64gb': ['battery'],
};

/**
 * What Production already stores that a seed does not state: only the Redmi Note 15 seed leaves
 * RAM out, so its stored crawler RAM stays. The three Honor seeds state their own RAM, which
 * wins over a stored value in `mergeKeySpecs` (a seed value replaces a stored one on the keys it
 * states; only an empty seed value never replaces).
 */
const STORED_ON_PROD: Record<string, Record<string, string>> = {
  'xiaomi:redmi-note-15:128gb': { ram: 'stored' },
};

const EXEMPT_RAM = [
  'honor:600:256gb',
  'honor:x9d:256gb',
  'oppo:a7-pro:256gb',
  'samsung:galaxy-a27:128gb',
  'samsung:galaxy-a37:128gb',
  'xiaomi:redmi-note-17-pro:256gb',
  'xiaomi:redmi-note-17-pro-max:256gb',
] as const;

const HUAWEI_WATCHES = [
  'huawei:watch-5:standard',
  'huawei:watch-6:standard',
  'huawei:watch-6-pro:standard',
  'huawei:watch-fit-5:standard',
  'huawei:watch-fit-5-pro:standard',
  'huawei:watch-gt-7:standard',
  'huawei:watch-gt-7-pro:standard',
] as const;

const seed = (modelKey: string) => {
  const found = FLAGSHIP_DEVICES_TO_SEED.filter(s => s.model_key === modelKey);
  assert.equal(found.length, 1, `${modelKey}: exactly one seed`);
  return found[0]!;
};

const categorySlug = (modelKey: string) =>
  modelKey.startsWith('apple:watch') || modelKey.startsWith('huawei:watch')
    ? 'smartwatches'
    : 'smartphones';

describe('the pinned plan', () => {
  it('names six masters whose seed states every key they miss', () => {
    assert.equal(new Set(PINNED_ONLY).size, 6);
    for (const key of PINNED_ONLY) {
      const s = seed(key);
      for (const missing of PINNED_MISSING[key]) {
        const value = (s.key_specs as Record<string, unknown>)[missing];
        assert.ok(
          typeof value === 'string' && value.trim() !== '',
          `${key}: the seed states ${missing}`
        );
      }
    }
  });

  it('leaves no required key missing once the seeds are applied', () => {
    for (const key of PINNED_ONLY) {
      const s = seed(key);
      assert.deepEqual(
        missingRequiredKeySpecs({
          categorySlug: categorySlug(key),
          brand: s.brand,
          modelKey: key,
          keySpecs: { ...STORED_ON_PROD[key], ...s.key_specs },
        }),
        [],
        key
      );
    }
  });
});

describe('the exemptions', () => {
  it('a phone exempt for RAM has a seed that states no single RAM', () => {
    for (const key of EXEMPT_RAM) {
      const s = seed(key);
      assert.equal(s.ram_gb, null, `${key}: ram_gb stays null`);
      assert.equal((s.key_specs as Record<string, unknown>).ram, undefined, key);
      assert.deepEqual(
        missingRequiredKeySpecs({
          categorySlug: 'smartphones',
          brand: s.brand,
          modelKey: key,
          keySpecs: s.key_specs,
        }),
        [],
        `${key}: nothing else is missing`
      );
    }
  });

  it('a Huawei watch seed states no chip, and nothing else is missing', () => {
    for (const key of HUAWEI_WATCHES) {
      const s = seed(key);
      assert.equal((s.key_specs as Record<string, unknown>).chip, undefined, key);
      assert.deepEqual(
        missingRequiredKeySpecs({
          categorySlug: 'smartwatches',
          brand: s.brand,
          modelKey: key,
          keySpecs: s.key_specs,
        }),
        [],
        key
      );
    }
  });
});
