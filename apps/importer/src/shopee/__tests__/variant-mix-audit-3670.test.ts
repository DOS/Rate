/**
 * DOS/Rate#3670: `audit:variant-mix` finds masters whose linked listings key (today's normalizer,
 * from the title alone) to 2 or more distinct variants, reads only (the in-memory database throws
 * on a write and on an unknown column).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildVariantMixReport,
  dimensionsBetween,
  findVariantMixes,
  formatVariantMixMarkdown,
  formatVariantMixMoves,
  isStatedKey,
  splitCommandOf,
  splitCommandsOf,
  MOVES_PER_COMMAND,
  type MixKeyOf,
  type MixListing,
  type MixMaster,
} from '../variant-mix-audit.js';
import { normalizerKeyOf, parseArgs, runVariantMixAudit } from '../jobs/audit-variant-mix.js';
import { parseSplitArgs } from '../jobs/split-listings.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

const SCHEMA: Record<string, string[]> = {
  categories: ['id', 'slug'],
  master_products: ['id', 'model_key', 'name', 'status', 'category_id'],
  products: ['id', 'platform', 'title', 'cluster_id', 'variant_source'],
};

function fakeClient(tables: Record<string, Row[]>, failTable?: string): RateSupabaseClient {
  const from = (table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    const used: string[] = [];
    let range: [number, number] | null = null;
    const exec = () => {
      const known = SCHEMA[table];
      if (!known) return { data: null, error: { message: `relation ${table} does not exist` } };
      if (failTable === table) return { data: null, error: { message: 'boom' } };
      for (const c of used) {
        if (!known.includes(c)) {
          return { data: null, error: { message: `column ${table}.${c} does not exist` } };
        }
      }
      let rows = (tables[table] ?? []).filter(r => filters.every(f => f(r)));
      if (range) rows = rows.slice(range[0], range[1] + 1);
      return { data: rows, error: null };
    };
    const q: Record<string, unknown> = {
      select: (cols: string) => (used.push(...cols.split(',').map(c => c.trim())), q),
      not: (c: string, _op: string, v: unknown) => (
        used.push(c),
        filters.push(r => (r[c] ?? null) !== v),
        q
      ),
      order: (c: string) => (used.push(c), q),
      range: (a: number, b: number) => ((range = [a, b]), q),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(exec()).then(resolve, reject),
    };
    for (const banned of ['insert', 'update', 'upsert', 'delete', 'rpc']) {
      q[banned] = () => {
        throw new Error(`write call ${banned} on ${table}`);
      };
    }
    return q;
  };
  return { from } as unknown as RateSupabaseClient;
}

const master = (
  id: string,
  modelKey: string,
  category = 'laptops',
  status = 'published'
): MixMaster => ({
  id,
  modelKey,
  name: `Name of ${modelKey}`,
  status,
  categorySlug: category,
});
const listing = (id: string, masterId: string, title: string): MixListing => ({
  id,
  platform: 'tgdd',
  title,
  masterId,
});
/** A key function driven by the title itself: the title IS the key. */
const titleIsKey: MixKeyOf = title => title;

test('isStatedKey: a model and a variant that is not unknown', () => {
  assert.equal(isStatedKey('apple:macbook-air-m5-13:1024gb'), true);
  assert.equal(isStatedKey('apple:macbook-air-m5-13:unknown'), false);
  assert.equal(isStatedKey('apple:unkeyed:abc'), false);
  assert.equal(isStatedKey('apple:macbook'), false);
  assert.equal(isStatedKey(''), false);
});

test('dimensionsBetween names the dimension a pair of keys differs by', () => {
  assert.deepEqual(dimensionsBetween('apple:iphone-16:128gb', 'apple:iphone-16:256gb'), [
    'storage',
  ]);
  assert.deepEqual(
    dimensionsBetween('apple:macbook-air-m5-13:1024gb', 'apple:macbook-air-m5-13-24gb-ram:1024gb'),
    ['ram']
  );
  assert.deepEqual(
    dimensionsBetween(
      'apple:macbook-pro-m5-pro-14:1024gb',
      'apple:macbook-pro-m5-pro-14-48gb:1024gb'
    ),
    ['ram']
  );
  assert.deepEqual(
    dimensionsBetween(
      'apple:macbook-pro-m5-pro-14:1024gb',
      'apple:macbook-pro-m5-pro-14-18cpu-20gpu-48gb:1024gb'
    ),
    ['ram', 'chip']
  );
  assert.deepEqual(
    dimensionsBetween('samsung:galaxy-tab-a11:64gb', 'samsung:galaxy-tab-a11-wi-fi:64gb'),
    ['connectivity']
  );
  assert.deepEqual(
    dimensionsBetween('apple:watch-series-11-42mm:64gb', 'apple:watch-series-11-46mm:64gb'),
    ['size']
  );
  assert.deepEqual(dimensionsBetween('apple:iphone-16:128gb', 'apple:iphone-16-pro:128gb'), [
    'model',
  ]);
  assert.deepEqual(
    dimensionsBetween('samsung:galaxy-s25:128gb', 'samsung:galaxy-s25-ultra:256gb'),
    ['storage', 'model']
  );
});

test('a master is reported only when 2 or more distinct stated keys each hold a listing', () => {
  const mixes = findVariantMixes(
    [
      // m1: two keys
      listing('a', 'm1', 'apple:phone:128gb'),
      listing('b', 'm1', 'apple:phone:128gb'),
      listing('c', 'm1', 'apple:phone:256gb'),
      // m2: one key only
      listing('d', 'm2', 'apple:tab:64gb'),
      listing('e', 'm2', 'apple:tab:64gb'),
      // m3: one stated key and listings that state nothing
      listing('f', 'm3', 'apple:watch:unknown'),
      listing('g', 'm3', 'apple:unkeyed:zzz'),
      listing('h', 'm3', ''),
      listing('i', 'm3', 'apple:watch:46mm'),
      // a listing of a master outside the scope is ignored
      listing('j', 'm9', 'apple:x:1gb'),
      listing('k', 'm9', 'apple:x:2gb'),
    ],
    [
      master('m1', 'apple:phone:128gb', 'smartphones'),
      master('m2', 'apple:tab:64gb', 'tablets'),
      master('m3', 'apple:watch:46mm', 'smartwatches'),
    ],
    titleIsKey
  );
  assert.deepEqual(
    mixes.map(m => m.master.id),
    ['m1']
  );
  const [m1] = mixes;
  assert.deepEqual(
    m1!.groups.map(g => [g.key, g.listings.length, g.isMasterKey]),
    [
      ['apple:phone:128gb', 2, true],
      ['apple:phone:256gb', 1, false],
    ]
  );
  assert.deepEqual(m1!.moves, [{ listingId: 'c', newKey: 'apple:phone:256gb' }]);
  assert.deepEqual(m1!.dimensions, ['storage']);
  assert.equal(m1!.ownKeyEmpty, false);
  assert.equal(m1!.listingCount, 3);
});

test('unstated listings are counted apart and never form a group or a move', () => {
  const [mix] = findVariantMixes(
    [
      listing('a', 'm1', 'apple:phone:128gb'),
      listing('b', 'm1', 'apple:phone:256gb'),
      listing('c', 'm1', 'apple:phone:unknown'),
      listing('d', 'm1', 'apple:unkeyed:x'),
      listing('e', 'm1', ''),
    ],
    [master('m1', 'apple:phone:128gb', 'smartphones')],
    titleIsKey
  );
  assert.equal(mix!.unstated, 3);
  assert.equal(mix!.listingCount, 5);
  assert.deepEqual(
    mix!.moves.map(m => m.listingId),
    ['b']
  );
});

test('a master none of whose listings key as itself says so, and every listing moves', () => {
  const [mix] = findVariantMixes(
    [listing('a', 'm1', 'samsung:tab-wi-fi:64gb'), listing('b', 'm1', 'samsung:tab-lte:64gb')],
    [master('m1', 'samsung:tab:unknown', 'tablets')],
    titleIsKey
  );
  assert.equal(mix!.ownKeyEmpty, true);
  assert.equal(mix!.moves.length, 2);
  assert.deepEqual(mix!.dimensions, ['connectivity']);
  assert.match(
    formatVariantMixMarkdown(
      buildVariantMixReport({
        generatedAt: 'now',
        mastersChecked: 1,
        listingsChecked: 2,
        mixes: [mix!],
      })
    ),
    /no listing keys as the master itself/
  );
});

test('a key function that throws leaves the listing unstated', () => {
  const keyOf: MixKeyOf = title => {
    if (title === 'boom') throw new Error('unreadable');
    return title;
  };
  const mixes = findVariantMixes(
    [listing('a', 'm1', 'boom'), listing('b', 'm1', 'apple:phone:128gb')],
    [master('m1', 'apple:phone:128gb', 'smartphones')],
    keyOf
  );
  assert.deepEqual(mixes, []);
});

test('the key function gets the category of the master', () => {
  const seen: string[] = [];
  findVariantMixes(
    [listing('a', 'm1', 't')],
    [master('m1', 'apple:phone:128gb', 'smartphones')],
    (_t, c) => (seen.push(c), '')
  );
  assert.deepEqual(seen, ['smartphones']);
});

test('mixes sort by listings to move, the report totals by dimension and category', () => {
  const mixes = findVariantMixes(
    [
      listing('a', 'm1', 'apple:phone:128gb'),
      listing('b', 'm1', 'apple:phone:256gb'),
      listing('c', 'm2', 'apple:lap-a:512gb'),
      listing('d', 'm2', 'apple:lap-a-24gb-ram:512gb'),
      listing('e', 'm2', 'apple:lap-a-32gb-ram:512gb'),
      listing('f', 'm2', 'apple:lap-a:512gb'),
    ],
    [master('m1', 'apple:phone:128gb', 'smartphones'), master('m2', 'apple:lap-a:512gb')],
    titleIsKey
  );
  assert.deepEqual(
    mixes.map(m => m.master.id),
    ['m2', 'm1']
  );
  const report = buildVariantMixReport({
    generatedAt: '2026-12-12T00:00:00.000Z',
    mastersChecked: 2,
    listingsChecked: 6,
    mixes,
  });
  assert.deepEqual(report.byDimension, [
    { dimension: 'ram', masters: 1, listings: 2 },
    { dimension: 'storage', masters: 1, listings: 1 },
  ]);
  assert.deepEqual(report.byCategory, [
    { category: 'laptops', masters: 1, listings: 2 },
    { category: 'smartphones', masters: 1, listings: 1 },
  ]);
});

test('the markdown and moves output carry the counts and a split command per master', () => {
  const mixes = findVariantMixes(
    [
      listing('a', 'm1', 'apple:phone:128gb'),
      listing('b', 'm1', 'apple:phone:256gb'),
      listing('c', 'm1', 'apple:phone:256gb'),
    ],
    [master('m1', 'apple:phone:128gb', 'smartphones')],
    titleIsKey
  );
  const report = buildVariantMixReport({
    generatedAt: '2026-12-12T00:00:00.000Z',
    mastersChecked: 5,
    listingsChecked: 9,
    mixes,
  });
  const md = formatVariantMixMarkdown(report);
  assert.match(md, /5 master\(s\) and 9 linked listing\(s\) checked; \*\*1\*\* master/);
  assert.match(md, /\| `apple:phone:128gb` \| published \| 3 \| 2 \| storage \|/);
  assert.match(
    md,
    /pnpm run split:listings --from apple:phone:128gb --moves b=apple:phone:256gb,c=apple:phone:256gb/
  );
  assert.equal(
    formatVariantMixMoves(report),
    'pnpm run split:listings --from apple:phone:128gb --moves b=apple:phone:256gb,c=apple:phone:256gb'
  );
  assert.equal(splitCommandOf(mixes[0]!), formatVariantMixMoves(report));
  assert.match(
    formatVariantMixMarkdown(
      buildVariantMixReport({
        generatedAt: 'now',
        mastersChecked: 3,
        listingsChecked: 4,
        mixes: [],
      })
    ),
    /\*\*0\*\* master/
  );
});

test('parseArgs: format, status and category, nothing else', () => {
  assert.deepEqual(parseArgs([]), { format: 'markdown', status: 'published', category: null });
  assert.deepEqual(parseArgs(['--format', 'json', '--status=all', '--category', 'laptops']), {
    format: 'json',
    status: 'all',
    category: 'laptops',
  });
  assert.equal(parseArgs(['--format=moves']).format, 'moves');
  assert.throws(() => parseArgs(['--format', 'csv']), /--format must be/);
  assert.throws(() => parseArgs(['--status', 'draft']), /--status must be/);
  assert.throws(() => parseArgs(['--category', 'No Good']), /--category must be/);
  assert.throws(() => parseArgs(['--apply']), /Unknown argument/);
  assert.throws(() => parseArgs(['--format', 'json', '--format', 'json']), /repeated/);
});

test('runVariantMixAudit reads masters and linked listings only, and filters by status and category', async () => {
  const tables: Record<string, Row[]> = {
    categories: [
      { id: 'c-lap', slug: 'laptops' },
      { id: 'c-ph', slug: 'smartphones' },
    ],
    master_products: [
      {
        id: 'm1',
        model_key: 'apple:phone:128gb',
        name: 'P',
        status: 'published',
        category_id: 'c-ph',
      },
      {
        id: 'm2',
        model_key: 'apple:lap:512gb',
        name: 'L',
        status: 'published',
        category_id: 'c-lap',
      },
      { id: 'm3', model_key: 'apple:lap2:512gb', name: 'D', status: 'draft', category_id: 'c-lap' },
    ],
    products: [
      { id: 'a', platform: 'tgdd', title: 'apple:phone:128gb', cluster_id: 'm1' },
      { id: 'b', platform: 'tgdd', title: 'apple:phone:256gb', cluster_id: 'm1' },
      { id: 'c', platform: 'tgdd', title: 'apple:lap:512gb', cluster_id: 'm2' },
      { id: 'd', platform: 'tgdd', title: 'apple:lap-24gb-ram:512gb', cluster_id: 'm2' },
      { id: 'e', platform: 'tgdd', title: 'apple:lap2:512gb', cluster_id: 'm3' },
      { id: 'f', platform: 'tgdd', title: 'apple:lap2-24gb-ram:512gb', cluster_id: 'm3' },
      { id: 'g', platform: 'tgdd', title: 'unlinked', cluster_id: null },
    ],
  };
  const at = new Date('2026-12-12T00:00:00.000Z');
  const published = await runVariantMixAudit(
    fakeClient(tables),
    { status: 'published', category: null },
    at,
    titleIsKey
  );
  assert.deepEqual(
    published.mixes.map(m => m.master.id),
    ['m2', 'm1']
  );
  assert.equal(published.mastersChecked, 2);
  assert.equal(published.listingsChecked, 4);
  const all = await runVariantMixAudit(
    fakeClient(tables),
    { status: 'all', category: 'laptops' },
    at,
    titleIsKey
  );
  assert.deepEqual(
    all.mixes.map(m => m.master.id),
    ['m2', 'm3']
  );
  assert.equal(all.generatedAt, at.toISOString());
  await assert.rejects(
    runVariantMixAudit(fakeClient(tables, 'products'), undefined, at, titleIsKey),
    /Failed to read listings: boom/
  );
});

test('with the real normalizer: the 4 of 7 MacBook case, a 13 inch Air 1TB master holding 16GB, 24GB and 32GB titles', () => {
  const keyOf = normalizerKeyOf();
  const mixes = findVariantMixes(
    [
      listing(
        'l1',
        'm1',
        'MacBook Air M5 13 inch 2026 10CPU 10GPU 16GB 1TB | Chính hãng Apple Việt Nam'
      ),
      listing('l2', 'm1', 'MacBook Air M5 13 inch 16GB/1TB (35W) Chính Hãng'),
      listing('l3', 'm1', 'MacBook Air 13 inch M5 24GB/1TB 35W'),
      listing('l4', 'm1', 'MacBook Air 13 M5 10CPU/10GPU/32GB/1TB/70W'),
      listing('l5', 'm1', 'MacBook Air 13 inch M5 24GB/1TB 35W'),
    ],
    [master('m1', 'apple:macbook-air-m5-13:1024gb')],
    keyOf
  );
  assert.equal(mixes.length, 1);
  const mix = mixes[0]!;
  assert.deepEqual(
    mix.groups.map(g => [g.key, g.listings.length]),
    [
      ['apple:macbook-air-m5-13:1024gb', 2],
      ['apple:macbook-air-m5-13-24gb-ram:1024gb', 2],
      ['apple:macbook-air-m5-13-32gb-ram:1024gb', 1],
    ]
  );
  assert.deepEqual(mix.dimensions, ['ram']);
  assert.deepEqual(
    mix.moves.map(m => m.listingId),
    ['l3', 'l5', 'l4']
  );
});

test('with the real normalizer: a master whose titles all agree is not reported', () => {
  const mixes = findVariantMixes(
    [
      listing('l1', 'm1', 'MacBook Air M5 13 inch 16GB/512GB'),
      listing('l2', 'm1', 'Macbook Air M5 13 inch 10CPU 8GPU 16GB 512GB (Sạc 30W) - Chính hãng'),
    ],
    [master('m1', 'apple:macbook-air-m5-13:512gb')],
    normalizerKeyOf()
  );
  assert.deepEqual(mixes, []);
});

test('a listing pinned by hand (variant_source manual) is left out of the groups and the moves', () => {
  const [mix] = findVariantMixes(
    [
      listing('a', 'm1', 'apple:phone:128gb'),
      listing('b', 'm1', 'apple:phone:256gb'),
      { ...listing('c', 'm1', 'apple:phone:512gb'), variantSource: 'manual' },
      { ...listing('d', 'm1', 'apple:phone:256gb'), variantSource: 'title' },
    ],
    [master('m1', 'apple:phone:128gb', 'smartphones')],
    titleIsKey
  );
  assert.equal(mix!.pinned, 1);
  assert.deepEqual(
    mix!.moves.map(m => m.listingId),
    ['b', 'd']
  );
  // Two listings, one of them pinned: one stated key left, so no mix at all.
  assert.deepEqual(
    findVariantMixes(
      [
        listing('a', 'm2', 'apple:phone:128gb'),
        { ...listing('b', 'm2', 'apple:phone:256gb'), variantSource: 'manual' },
      ],
      [master('m2', 'apple:phone:128gb', 'smartphones')],
      titleIsKey
    ),
    []
  );
  assert.match(
    formatVariantMixMarkdown(
      buildVariantMixReport({
        generatedAt: 'now',
        mastersChecked: 1,
        listingsChecked: 4,
        mixes: [mix!],
      })
    ),
    /1 listing\(s\) pinned by hand/
  );
});

test('the printed split command is accepted by split-listings, in runs of at most 500 moves', () => {
  const listings = Array.from({ length: 1203 }, (_, i) =>
    listing(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, 'm1', 'apple:phone:256gb')
  );
  const [mix] = findVariantMixes(
    [...listings, listing('own', 'm1', 'apple:phone:128gb')],
    [master('m1', 'apple:phone:128gb', 'smartphones')],
    titleIsKey
  );
  const commands = splitCommandsOf(mix!);
  assert.equal(MOVES_PER_COMMAND, 500);
  assert.equal(commands.length, 3);
  assert.equal(splitCommandOf(mix!), commands[0]);
  let moved = 0;
  for (const command of commands) {
    assert.ok(command.startsWith('pnpm run split:listings '), command.slice(0, 30));
    const args = parseSplitArgs(command.replace('pnpm run split:listings ', '').split(' '));
    assert.equal(args.from, 'apple:phone:128gb');
    assert.equal(args.apply, false);
    assert.ok(args.moves!.length <= 500);
    moved += args.moves!.length;
  }
  assert.equal(moved, 1203);
});

test('ties sort the master own key first, then by key; mixes by moves, category, then key', () => {
  const [mix] = findVariantMixes(
    [
      listing('a', 'm1', 'apple:phone:256gb'),
      listing('b', 'm1', 'apple:phone:128gb'),
      listing('c', 'm1', 'apple:phone:512gb'),
    ],
    [master('m1', 'apple:phone:128gb', 'smartphones')],
    titleIsKey
  );
  assert.deepEqual(
    mix!.groups.map(g => g.key),
    ['apple:phone:128gb', 'apple:phone:256gb', 'apple:phone:512gb']
  );
  const mixes = findVariantMixes(
    [
      listing('a', 'm1', 'x:b:1gb'),
      listing('b', 'm1', 'x:b:2gb'),
      listing('c', 'm2', 'x:a:1gb'),
      listing('d', 'm2', 'x:a:2gb'),
      listing('e', 'm3', 'x:c:1gb'),
      listing('f', 'm3', 'x:c:2gb'),
    ],
    [
      master('m1', 'x:b:1gb', 'tablets'),
      master('m2', 'x:a:1gb', 'tablets'),
      master('m3', 'x:c:1gb', 'smartphones'),
    ],
    titleIsKey
  );
  assert.deepEqual(
    mixes.map(m => m.master.modelKey),
    ['x:c:1gb', 'x:a:1gb', 'x:b:1gb']
  );
});

test('three groups union their dimensions; an unknown --category fails loudly', async () => {
  const [mix] = findVariantMixes(
    [
      listing('a', 'm1', 'apple:watch-46mm:64gb'),
      listing('b', 'm1', 'apple:watch-42mm:64gb'),
      listing('c', 'm1', 'apple:watch-46mm-lte:64gb'),
    ],
    [master('m1', 'apple:watch-46mm:64gb', 'smartwatches')],
    titleIsKey
  );
  assert.deepEqual(mix!.dimensions, ['connectivity', 'size']);
  await assert.rejects(
    runVariantMixAudit(
      fakeClient({
        categories: [{ id: 'c1', slug: 'laptops' }],
        master_products: [],
        products: [],
      }),
      { status: 'published', category: 'laptop' },
      new Date(),
      titleIsKey
    ),
    /no such category/
  );
});
