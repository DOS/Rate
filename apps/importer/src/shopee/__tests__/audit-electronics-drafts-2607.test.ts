/**
 * DOS/Rate#2607: the read-only audit that says which rule keeps each electronics draft
 * unpublished. The classifier is pure, so these tests use small seed fixtures.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_AUDIT_CATEGORIES,
  explainDraft,
  parseAuditArgs,
  summarizeDraftAudit,
  type AuditSeeds,
  type DraftAuditInput,
} from '../jobs/audit-electronics-drafts.js';
import type { FlagshipDeviceSeed } from '../flagship-seed-data.js';
import type { PublishListing } from '../publish-predicate.js';

function seed(model_key: string, over: Partial<FlagshipDeviceSeed> = {}): FlagshipDeviceSeed {
  return {
    model_key,
    images: ['https://cdn.example.com/a.jpg'],
    specifications: { display: { size_inch: 6.1 } },
    sources: { display: 'https://maker.example.com/specs' },
    ...over,
  } as unknown as FlagshipDeviceSeed;
}

const SEEDS: AuditSeeds = {
  sourced: [
    seed('acme:alpha:128gb'),
    seed('acme:beta:256gb', { images: [] }),
    seed('acme:gamma:128gb', { sources: {} }),
  ],
  flagship: [seed('acme:delta:128gb', { sources: {} }), seed('acme:old-key:128gb')],
};

const listing = (platform: string, price = 10_000_000): PublishListing => ({
  platform,
  price_current: price,
  currency: 'VND',
  availability: 'in_stock',
  stock: null,
  origin: null,
});

const draft = (model_key: string, over: Partial<DraftAuditInput> = {}): DraftAuditInput => ({
  model_key,
  category_slug: 'smartphones',
  images: ['https://cdn.example.com/a.jpg'],
  listings: [listing('fptshop'), listing('hoanghamobile')],
  ...over,
});

test('a sourced seed with an image and two chains has no blocker', () => {
  const row = explainDraft(draft('acme:alpha:128gb'), SEEDS);
  assert.deepEqual(row.reasons, []);
  assert.equal(row.publishable, true);
  assert.equal(row.seed, 'sourced');
  assert.equal(row.chains, 2);
});

test('no seed for the key is no_seed', () => {
  const row = explainDraft(draft('acme:unseeded:128gb'), SEEDS);
  assert.deepEqual(row.reasons, ['no_seed']);
  assert.equal(row.seed, 'none');
});

test('a re-keyed draft whose old key still has a seed is stale_seed_key', () => {
  const row = explainDraft(
    draft('acme:new-key:128gb', { metadata: { m0_rekeyed_from: 'ACME:Old-Key:128GB' } }),
    SEEDS
  );
  assert.deepEqual(row.reasons, ['stale_seed_key']);
});

test('an :unknown key with seeds for the same model is unknown_variant_key', () => {
  const row = explainDraft(draft('acme:alpha:unknown'), SEEDS);
  assert.deepEqual(row.reasons, ['unknown_variant_key']);
  // another model's seeds do not count
  assert.deepEqual(explainDraft(draft('acme:zeta:unknown'), SEEDS).reasons, ['no_seed']);
});

test('a flagship-only seed and a seed with an unsourced group are seed_not_sourced', () => {
  assert.deepEqual(explainDraft(draft('acme:delta:128gb'), SEEDS).reasons, ['seed_not_sourced']);
  assert.equal(explainDraft(draft('acme:delta:128gb'), SEEDS).seed, 'flagship_only');
  assert.deepEqual(explainDraft(draft('acme:gamma:128gb'), SEEDS).reasons, ['seed_not_sourced']);
});

test('a seed with no image is seed_has_no_images, and an empty draft needs its own image', () => {
  assert.deepEqual(explainDraft(draft('acme:beta:256gb'), SEEDS).reasons, ['seed_has_no_images']);
  const row = explainDraft(draft('acme:beta:256gb', { images: [] }), SEEDS);
  assert.deepEqual(row.reasons, ['seed_has_no_images', 'draft_has_no_images']);
  assert.deepEqual(explainDraft(draft('acme:alpha:128gb', { images: null }), SEEDS).reasons, [
    'draft_has_no_images',
  ]);
});

test('listings: none, one chain, a cheap one and an out-of-stock one', () => {
  assert.deepEqual(explainDraft(draft('acme:alpha:128gb', { listings: [] }), SEEDS).reasons, [
    'no_listings',
  ]);
  assert.deepEqual(
    explainDraft(draft('acme:alpha:128gb', { listings: [listing('fptshop')] }), SEEDS).reasons,
    ['insufficient_chains']
  );
  // two listings from one chain are one chain
  assert.deepEqual(
    explainDraft(
      draft('acme:alpha:128gb', { listings: [listing('fptshop'), listing('fptshop', 11_000_000)] }),
      SEEDS
    ).reasons,
    ['insufficient_chains']
  );
  // below the 1,200,000 VND device floor
  assert.deepEqual(
    explainDraft(
      draft('acme:alpha:128gb', {
        listings: [listing('fptshop'), listing('hoanghamobile', 500_000)],
      }),
      SEEDS
    ).reasons,
    ['insufficient_chains']
  );
  assert.deepEqual(
    explainDraft(
      draft('acme:alpha:128gb', {
        listings: [
          listing('fptshop'),
          { ...listing('hoanghamobile'), availability: 'out_of_stock' },
        ],
      }),
      SEEDS
    ).reasons,
    ['insufficient_chains']
  );
});

test('the earbud floor is lower than the device floor', () => {
  const seeds: AuditSeeds = { sourced: [seed('acme:buds:unknown')], flagship: [] };
  const row = explainDraft(
    draft('acme:buds:unknown', {
      category_slug: 'earbuds',
      listings: [listing('fptshop', 500_000), listing('hoanghamobile', 600_000)],
    }),
    seeds
  );
  assert.deepEqual(row.reasons, []);
});

test('summarize counts exact combinations and single reasons', () => {
  const rows = [
    explainDraft(draft('acme:alpha:128gb'), SEEDS),
    explainDraft(draft('acme:beta:256gb'), SEEDS),
    explainDraft(draft('acme:beta:256gb', { images: [] }), SEEDS),
    explainDraft(draft('acme:unseeded:128gb', { listings: [] }), SEEDS),
    explainDraft(draft('acme:unseeded2:128gb', { listings: [] }), SEEDS),
  ];
  const summary = summarizeDraftAudit(rows);
  assert.equal(summary.drafts, 5);
  assert.equal(summary.publishable, 1);
  assert.deepEqual(summary.byReasons[0], { reasons: 'no_seed+no_listings', count: 2 });
  assert.equal(summary.byReason.seed_has_no_images, 2);
  assert.equal(summary.byReason.draft_has_no_images, 1);
  assert.ok(summary.byReasons.some(r => r.reasons === 'publishable' && r.count === 1));
});

test('parseAuditArgs: default categories, a list, and bad input', () => {
  assert.deepEqual(parseAuditArgs([]).categories, DEFAULT_AUDIT_CATEGORIES);
  assert.deepEqual(parseAuditArgs(['--category', 'laptops, tablets']).categories, [
    'laptops',
    'tablets',
  ]);
  assert.throws(() => parseAuditArgs(['--category']), /needs a value/);
  assert.throws(() => parseAuditArgs(['--category', '--x']), /needs a value/);
  assert.throws(() => parseAuditArgs(['--apply']), /Unknown argument/);
  assert.throws(() => parseAuditArgs(['--category', 'a', '--category', 'b']), /repeated/);
});
