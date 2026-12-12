/**
 * DOS/Rate#3677: the Galaxy Watch8 and Watch9 runbook for Rate-Services. The 8 per-variant seeds
 * hold the photo that lets `publish-masters` seed mode accept a draft, the re-key lands the two
 * survivors on the seed slugs, and every command of the plan parses with its expected counts.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { FLAGSHIP_DEVICES_TO_SEED } from '../flagship-seed-data.js';
import { SOURCED_SEEDS_WAVE2_WATCH_OTHER } from '../flagship-seed-sourced-wave2-watch-other.js';
import { parseBackfillSpecsArgs, seedMasterSpecUpdate } from '../jobs/backfill-specs.js';
import { parsePublishMastersArgs, publishBlockers } from '../jobs/publish-masters.js';
import { parseRekeyArgs, slugStemFromKey } from '../jobs/rekey-previous-slugs.js';
import { parseSetNamesArgs } from '../jobs/set-names-from-seeds.js';
import { parseSplitArgs } from '../jobs/split-listings.js';
import { evaluateElectronicsDraftPublish } from '../publish-predicate.js';

const W8_OLD = 'samsung:galaxy-watch8:32gb';
const W9_OLD = 'samsung:galaxy-watch9:32gb';
const W8_SURVIVOR = 'samsung:galaxy-watch8-44mm:32gb';
const W9_SURVIVOR = 'samsung:galaxy-watch9-40mm:32gb';
const NEW_WITH_LISTING = [
  'samsung:galaxy-watch8-44mm-lte:32gb',
  'samsung:galaxy-watch9-44mm:32gb',
  'samsung:galaxy-watch9-40mm-lte:32gb',
  'samsung:galaxy-watch9-44mm-lte:32gb',
];
const NEW_EMPTY = ['samsung:galaxy-watch8-40mm:32gb', 'samsung:galaxy-watch8-40mm-lte:32gb'];
const ALL_KEYS = [W8_SURVIVOR, W9_SURVIVOR, ...NEW_WITH_LISTING, ...NEW_EMPTY];

const seeds = new Map(SOURCED_SEEDS_WAVE2_WATCH_OTHER.map(s => [s.model_key, s]));

test('the 8 runbook keys are the Samsung Galaxy Watch seeds, all registered to seed', () => {
  assert.equal(ALL_KEYS.length, 8);
  const registered = new Set(FLAGSHIP_DEVICES_TO_SEED.map(s => s.model_key));
  for (const key of ALL_KEYS) {
    assert.ok(seeds.has(key), `${key}: not a wave 2 watch seed`);
    assert.ok(registered.has(key), `${key}: not in FLAGSHIP_DEVICES_TO_SEED`);
  }
});

test('the re-key lands each survivor on its seed slug, so a later backfill update matches', () => {
  for (const [oldKey, newKey] of [
    [W8_OLD, W8_SURVIVOR],
    [W9_OLD, W9_SURVIVOR],
  ] as const) {
    const oldSlug = `${slugStemFromKey(oldKey)}-32gb`;
    // rekey-previous-slugs: newMasterSlug = newStem + old.slug.slice(oldStem.length)
    const newSlug = `${slugStemFromKey(newKey)}${oldSlug.slice(slugStemFromKey(oldKey).length)}`;
    assert.equal(newSlug, seeds.get(newKey)!.slug, newKey);
  }
});

test('a draft holding a seed slug, category, photo and specs passes publish-masters seed mode', () => {
  const categoryId = 'cat-watches';
  for (const key of [...NEW_WITH_LISTING, ...NEW_EMPTY]) {
    const seed = seeds.get(key)!;
    const row = {
      id: 'draft-id',
      model_key: key,
      slug: seed.slug,
      status: 'draft',
      category_id: categoryId,
      images: [...seed.images],
      thumbnail: seed.images[0],
      specifications: seedMasterSpecUpdate(null, seed).specifications as never,
    };
    assert.deepEqual(publishBlockers(row, seed, categoryId), [], key);
    assert.ok(
      publishBlockers({ ...row, images: [], thumbnail: null }, seed, categoryId).length > 0,
      `${key}: a draft with no picture must be refused`
    );
  }
});

test('the predicate publishes a split target with one crawled listing and holds an empty one', () => {
  for (const key of ALL_KEYS) {
    const input = {
      master: { model_key: key, category_id: 'cat', images: [...seeds.get(key)!.images] },
      publishedCategoryIds: ['cat'],
    };
    assert.equal(
      evaluateElectronicsDraftPublish({
        ...input,
        listings: [{ platform: 'fptshop', origin: 'crawl' }],
      }).publishable,
      true,
      key
    );
    assert.equal(
      evaluateElectronicsDraftPublish({ ...input, listings: [] }).publishable,
      false,
      `${key}: no listing is no evidence`
    );
  }
});

test('every command of the runbook parses with the counts of the plan', () => {
  const rekey = parseRekeyArgs([
    '--pairs',
    `${W8_OLD}=${W8_SURVIVOR},${W9_OLD}=${W9_SURVIVOR}`,
    '--apply',
    '--expect',
    '4',
  ]);
  assert.equal(rekey.pairs.length, 2);
  assert.equal(rekey.expect, 4);

  const backfill = parseBackfillSpecsArgs([
    '--only',
    ALL_KEYS.join(','),
    '--insert-missing',
    '--apply',
    '--expect',
    '8',
    '--expect-inserts',
    '6',
  ]);
  assert.deepEqual([...backfill.only!].sort(), [...ALL_KEYS].sort());
  assert.equal(backfill.expect, 8);
  assert.equal(backfill.expectInserts, 6);

  const w8 = parseSplitArgs([
    '--from',
    W8_SURVIVOR,
    '--allow-draft',
    '--moves',
    'af9e6461-62d7-4ee6-b963-f849f8558334=samsung:galaxy-watch8-44mm-lte:32gb',
    '--apply',
    '--expect',
    '1',
  ]);
  assert.equal(w8.moves!.length, 1);
  assert.equal(w8.allowDraft, true);
  const w9 = parseSplitArgs([
    '--from',
    W9_SURVIVOR,
    '--allow-draft',
    '--moves',
    [
      '8803d182-7b55-483a-9978-cc8c31123b62=samsung:galaxy-watch9-44mm:32gb',
      '080b1f08-a289-4de3-ae26-5795acca1c26=samsung:galaxy-watch9-44mm:32gb',
      '214b6138-e39d-45c0-ac36-d1f7d29a6ec8=samsung:galaxy-watch9-40mm-lte:32gb',
      'cc973c91-de0e-48a3-94ae-11a262d5c7ae=samsung:galaxy-watch9-44mm-lte:32gb',
    ].join(','),
    '--apply',
    '--expect',
    '4',
  ]);
  assert.equal(w9.moves!.length, 4);
  // Every move target of the two runs is one of the 4 keys the publish step names.
  const targets = new Set([...w8.moves!, ...w9.moves!].map(m => m.newKey));
  assert.deepEqual([...targets].sort(), [...NEW_WITH_LISTING].sort());

  const names = parseSetNamesArgs([
    '--keys',
    `${W8_SURVIVOR},${W9_SURVIVOR}`,
    '--apply',
    '--expect',
    '4',
  ]);
  assert.deepEqual([...names.keys], [W8_SURVIVOR, W9_SURVIVOR]);
  assert.equal(names.expect, 4);

  const publish = parsePublishMastersArgs([
    '--only',
    NEW_WITH_LISTING.join(','),
    '--apply',
    '--expect',
    '4',
  ]);
  assert.deepEqual(
    [...(publish as { only: readonly string[] }).only].sort(),
    [...NEW_WITH_LISTING].sort()
  );
  assert.equal((publish as { expect?: number }).expect, 4);
});
