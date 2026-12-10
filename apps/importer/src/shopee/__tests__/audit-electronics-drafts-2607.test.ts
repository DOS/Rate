/**
 * DOS/Rate#2607: the read-only audit that says which rule keeps each electronics draft
 * unpublished. The classifier is pure, so these tests use small seed fixtures.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_AUDIT_CATEGORIES,
  explainDraft,
  loadDrafts,
  parseAuditArgs,
  summarizeDraftAudit,
  type AuditSeeds,
  type DraftAuditInput,
} from '../jobs/audit-electronics-drafts.js';
import type { FlagshipDeviceSeed } from '../flagship-seed-data.js';
import {
  SOURCED_SEED_SETS,
  isSourcedSeedModelKey,
  type PublishListing,
} from '../publish-predicate.js';
import type { RateSupabaseClient } from '../types.js';

// A real, fully sourced seed with an image: it passes the publish job's own check, so the
// fixtures below differ from it by exactly the thing each test names.
const BASE = SOURCED_SEED_SETS.flat().find(
  s => s.categorySlug === 'smartphones' && s.images.length > 0 && isSourcedSeedModelKey(s.model_key)
) as FlagshipDeviceSeed;
const CATEGORY_IDS = new Map([[BASE.categorySlug, 'cat-smartphones']]);

function seed(model_key: string, over: Partial<FlagshipDeviceSeed> = {}): FlagshipDeviceSeed {
  return { ...BASE, model_key, ...over };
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
  images: BASE.images,
  slug: BASE.slug,
  category_id: 'cat-smartphones',
  thumbnail: BASE.images[0]!,
  specifications: BASE.specifications,
  listings: [listing('fptshop'), listing('hoanghamobile')],
  ...over,
});

const explain = (d: DraftAuditInput, seeds: AuditSeeds = SEEDS) =>
  explainDraft(d, seeds, CATEGORY_IDS);

test('the fixture base is a real sourced seed the publish job accepts', () => {
  assert.ok(BASE, 'a sourced smartphone seed with an image exists');
  assert.deepEqual(explain(draft('acme:alpha:128gb')).jobBlockers, []);
});

test('a sourced seed with an image and two chains has no blocker', () => {
  const row = explain(draft('acme:alpha:128gb'));
  assert.deepEqual(row.reasons, []);
  assert.equal(row.publishable, true);
  assert.equal(row.seed, 'sourced');
  assert.equal(row.chains, 2);
});

test('a draft with no usable category_id is no_category (DOS/Rate#3573)', () => {
  for (const category_id of [null, undefined, '', '   ', 7 as unknown as string]) {
    const row = explain(draft('acme:alpha:128gb', { category_id }));
    assert.ok(row.reasons.includes('no_category'), JSON.stringify(category_id));
    assert.equal(row.publishable, false);
  }
  // A seedless draft reports both, and a draft with a category does not report it.
  assert.deepEqual(explain(draft('acme:unseeded:128gb', { category_id: null })).reasons, [
    'no_seed',
    'no_category',
  ]);
  assert.ok(!explain(draft('acme:alpha:128gb')).reasons.includes('no_category'));
});

test('no seed for the key is no_seed', () => {
  const row = explain(draft('acme:unseeded:128gb'));
  assert.deepEqual(row.reasons, ['no_seed']);
  assert.equal(row.seed, 'none');
});

test('a re-keyed draft whose old key still has a seed is stale_seed_key', () => {
  const row = explain(
    draft('acme:new-key:128gb', {
      metadata: { m0_rekeyed_from: ['ACME', 'Old-Key', '128GB'].join(':') },
    })
  );
  assert.deepEqual(row.reasons, ['stale_seed_key']);
});

test('an :unknown key with seeds for the same model is unknown_variant_key', () => {
  const row = explain(draft('acme:alpha:unknown'));
  assert.deepEqual(row.reasons, ['unknown_variant_key']);
  // another model's seeds do not count
  assert.deepEqual(explain(draft('acme:zeta:unknown')).reasons, ['no_seed']);
});

test('a flagship-only seed and a seed with an unsourced group are seed_not_sourced', () => {
  assert.deepEqual(explain(draft('acme:delta:128gb')).reasons, ['seed_not_sourced']);
  assert.equal(explain(draft('acme:delta:128gb')).seed, 'flagship_only');
  assert.deepEqual(explain(draft('acme:gamma:128gb')).reasons, ['seed_not_sourced']);
});

test('a seed with no image is seed_has_no_images, and an empty draft needs its own image', () => {
  assert.deepEqual(explain(draft('acme:beta:256gb')).reasons, ['seed_has_no_images']);
  const row = explain(draft('acme:beta:256gb', { images: [] }));
  assert.deepEqual(row.reasons, ['seed_has_no_images', 'draft_has_no_images']);
  assert.deepEqual(explain(draft('acme:alpha:128gb', { images: null })).reasons, [
    'draft_has_no_images',
  ]);
});

test('listings: only none blocks; one chain, a cheap one and an out-of-stock one publish (DOS/Rate#3487)', () => {
  assert.deepEqual(explain(draft('acme:alpha:128gb', { listings: [] })).reasons, ['no_listings']);
  assert.deepEqual(
    explain(draft('acme:alpha:128gb', { listings: [listing('fptshop')] })).reasons,
    []
  );
  // a listing that is not a crawl in VND is no evidence
  assert.deepEqual(
    explain(draft('acme:alpha:128gb', { listings: [{ ...listing('fptshop'), currency: 'USD' }] }))
      .reasons,
    ['no_crawled_listing']
  );
  // two listings from one chain, a price below any floor, an out-of-stock listing: all publish
  assert.deepEqual(
    explain(
      draft('acme:alpha:128gb', { listings: [listing('fptshop'), listing('fptshop', 11_000_000)] })
    ).reasons,
    []
  );
  assert.deepEqual(
    explain(
      draft('acme:alpha:128gb', {
        listings: [listing('fptshop'), listing('hoanghamobile', 500_000)],
      })
    ).reasons,
    []
  );
  assert.deepEqual(
    explain(
      draft('acme:alpha:128gb', {
        listings: [{ ...listing('fptshop'), availability: 'out_of_stock' }],
      })
    ).reasons,
    []
  );
});

test('the price floor no longer matters: a cheap earbud and a cheap phone both publish', () => {
  const seeds: AuditSeeds = { sourced: [seed('acme:buds:unknown')], flagship: [] };
  const cheap = [listing('fptshop', 500_000), listing('hoanghamobile', 600_000)];
  const earbuds = explain(
    draft('acme:buds:unknown', { category_slug: 'earbuds', listings: cheap }),
    seeds
  );
  assert.equal(earbuds.chains, 2);
  assert.ok(!earbuds.reasons.includes('no_crawled_listing'));
  assert.equal(explain(draft('acme:buds:unknown', { listings: cheap }), seeds).chains, 2);
});

test('the verdict uses the publish job rules: slug, category, images, thumbnail, specs', () => {
  const bad = (over: Partial<DraftAuditInput>) => explain(draft('acme:alpha:128gb', over));
  for (const [label, over, message] of [
    ['slug', { slug: 'another-slug' }, /slug "another-slug" is not the seed's/],
    ['no slug', { slug: null }, /no slug/],
    ['category', { category_id: 'cat-other' }, /category "cat-other" is not/],
    ['thumbnail', { thumbnail: 'https://x/y.jpg' }, /thumbnail "https:\/\/x\/y.jpg" is not/],
    ['images', { images: [...BASE.images, 'https://x/extra.jpg'] }, /images .* are not the seed's/],
    ['specs', { specifications: { camera: 'not an object' } }, /ProductSpecificationsSchema/],
    ['empty specs', { specifications: {} }, /missing specification group/],
  ] as const) {
    const row = bad(over as Partial<DraftAuditInput>);
    assert.deepEqual(row.reasons, ['publish_job_blockers'], label);
    assert.equal(row.publishable, false, label);
    assert.ok(
      row.jobBlockers.some(b => message.test(b)),
      `${label}: ${row.jobBlockers.join(' | ')}`
    );
  }
  // a category the database does not have is the job's "no category exists"
  const noCategory = explainDraft(draft('acme:alpha:128gb'), SEEDS, new Map());
  assert.deepEqual(noCategory.reasons, ['publish_job_blockers']);
});

// A PostgREST stand-in: filters apply lazily, a response never exceeds 1000 rows, and
// `fetchByKey` pages with `gt(key, last).order(key).limit(n)`.
function fakeSupabase(tables: Record<string, Array<Record<string, unknown>>>) {
  const requests: Record<string, number> = {};
  const client = {
    from(table: string) {
      requests[table] = (requests[table] ?? 0) + 1;
      let rows = [...(tables[table] ?? [])];
      const builder = {
        select: () => builder,
        eq: (col: string, val: unknown) => ((rows = rows.filter(r => r[col] === val)), builder),
        in: (col: string, vals: unknown[]) => (
          (rows = rows.filter(r => vals.includes(r[col]))),
          builder
        ),
        gt: (col: string, val: string) => (
          (rows = rows.filter(r => String(r[col]) > val)),
          builder
        ),
        order: (col: string) => (
          rows.sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1)),
          builder
        ),
        limit: (n: number) =>
          Promise.resolve({ data: rows.slice(0, Math.min(n, 1000)), error: null }),
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, requests };
}

test('loadDrafts pages the listings past the 1000-row response cap', async () => {
  const tables = {
    categories: [
      { id: 'cat-smartphones', slug: 'smartphones' },
      { id: 'cat-tvs', slug: 'tvs' },
    ],
    master_products: [
      {
        id: 'm1',
        model_key: 'acme:alpha:128gb',
        slug: BASE.slug,
        status: 'draft',
        category_id: 'cat-smartphones',
        images: BASE.images,
        thumbnail: BASE.images[0],
        specifications: BASE.specifications,
        metadata: {},
      },
      // another status and another category are not read
      { id: 'm2', model_key: 'x:y:z', status: 'published', category_id: 'cat-smartphones' },
      { id: 'm3', model_key: 'x:y:w', status: 'draft', category_id: 'cat-tvs' },
    ],
    // 1,500 listings: the second chain only appears after the 1000-row cap
    products: Array.from({ length: 1500 }, (_, i) => ({
      id: `p${String(i).padStart(5, '0')}`,
      cluster_id: 'm1',
      platform: i < 1490 ? 'fptshop' : 'hoanghamobile',
      price_current: 10_000_000,
      currency: 'VND',
      availability: 'in_stock',
      stock: null,
      origin: 'crawl',
    })),
  };
  const { client, requests } = fakeSupabase(tables);
  const { drafts, categoryIds } = await loadDrafts(client, ['smartphones']);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.listings.length, 1500);
  assert.equal(drafts[0]!.category_slug, 'smartphones');
  assert.equal(categoryIds.get('tvs'), 'cat-tvs', 'all categories are mapped for the job check');
  assert.ok(requests.products! >= 2, 'the listings took more than one request');
  const row = explainDraft(drafts[0]!, SEEDS, categoryIds);
  assert.equal(row.chains, 2, 'the chain past the cap counts');
  assert.deepEqual(row.reasons, []);
  assert.equal(row.publishable, true);
});

test('the CLI reads with the anon key, never a secret or service key', () => {
  const source = fs.readFileSync(
    fileURLToPath(new URL('../jobs/audit-electronics-drafts.ts', import.meta.url)),
    'utf8'
  );
  assert.match(source, /SUPABASE_ANON_KEY/);
  assert.doesNotMatch(source, /SUPABASE_SECRET_KEY|SERVICE_ROLE|SUPABASE_KEY\b/);
});

test('summarize counts exact combinations and single reasons', () => {
  const rows = [
    explain(draft('acme:alpha:128gb')),
    explain(draft('acme:beta:256gb')),
    explain(draft('acme:beta:256gb', { images: [] })),
    explain(draft('acme:unseeded:128gb', { listings: [] })),
    explain(draft('acme:unseeded2:128gb', { listings: [] })),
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
