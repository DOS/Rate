/**
 * DOS/Rate#3660: split-listings --create-targets creates the draft masters a move needs (and
 * lets the trigger create their Items), in the same snapshot as the moves.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizedCandidateOf } from '../jobs/item-inventory-report.js';
import {
  buildSplitSnapshot,
  createSupabaseSplitStore,
  formatSplitPlan,
  formatSplitRevert,
  parseSplitArgs,
  parseSplitSnapshot,
  planSplit,
  runSplit,
  seedFromCandidate,
  type NewMasterRow,
  type SplitArgs,
  type SplitItem,
  type SplitListing,
  type SplitMaster,
  type SplitPlanDeps,
  type SplitSeed,
  type SplitSnapshot,
  type SplitStore,
} from '../jobs/split-listings.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { RateSupabaseClient } from '../types.js';

const OLD = 'apple:macbook-air-m5-13:1024gb';
const NEW24 = 'apple:macbook-air-m5-13-24gb-ram:1024gb';
const NEW32 = 'apple:macbook-air-m5-13-32gb-ram:1024gb';

const oldMaster: SplitMaster = {
  id: 'm-old',
  model_key: OLD,
  slug: 'apple-macbook-air-m5-13-inch-1024gb',
  status: 'published',
  item_id: 'i-old',
  category_id: 'cat-laptops',
  entity_type: 'product',
};

const seedFor = (key: string, over: Partial<SplitSeed> = {}): SplitSeed => ({
  model_key: key,
  brand: 'Apple',
  model: 'MacBook Air M5 13 24GB RAM',
  variant_name: '1TB',
  name: 'Apple MacBook Air M5 13 24GB RAM 1TB',
  slug: `slug-${key.split(':')[1]}-1tb`,
  ram_gb: 24,
  storage_gb: 1024,
  screen_size_inch: 13,
  battery_mah: null,
  has_5g: false,
  specifications: { hardware: { ram_gb: 24 } },
  key_specs: { ram: '24GB' },
  ...over,
});

function listing(id: string, over: Partial<SplitListing> = {}): SplitListing {
  return {
    id,
    title: `MacBook Air 13 M5 ${id}`,
    platform: 'shopee',
    merchant_id: 'mer-1',
    category_id: 'cat-laptops',
    price_current: 30_000_000,
    cluster_id: 'm-old',
    item_id: 'i-old',
    variant_source: 'title',
    ...over,
  };
}

interface Fake {
  store: SplitStore;
  log: string[];
  masters: SplitMaster[];
  state: Array<{ -readonly [K in keyof SplitListing]: SplitListing[K] }>;
  items: SplitItem[];
  hooks: { failCreate?: boolean; failCreateAfter?: number; wrongId?: boolean };
  created: NewMasterRow[];
}

function fake(
  listings: SplitListing[],
  masters: SplitMaster[] = [oldMaster],
  items: SplitItem[] = []
) {
  const f: Fake = {
    log: [],
    masters: [...masters],
    state: listings.map(l => ({ ...l })),
    items: [...items],
    hooks: {},
    created: [],
    store: undefined as unknown as SplitStore,
  };
  f.store = {
    async findMasterByKey(key) {
      return f.masters.find(m => m.model_key === key) ?? null;
    },
    async listListingsByIds(ids) {
      return f.state.filter(l => ids.includes(l.id)).map(l => ({ ...l }));
    },
    async listListings(id, limit) {
      return f.state.filter(l => l.cluster_id === id).slice(0, limit + 1);
    },
    async merchantNames(ids) {
      return new Map(ids.map(id => [id, `Shop ${id}`]));
    },
    async moveListings(ids, from, to, item) {
      f.log.push(`move:${ids.join('+')}:${from}->${to}:${item}`);
      let n = 0;
      for (const l of f.state) {
        if (ids.includes(l.id) && l.cluster_id === from) {
          l.cluster_id = to;
          l.item_id = item;
          n++;
        }
      }
      return n;
    },
    async refreshStats(masterId, itemId) {
      f.log.push(`refresh:${masterId}:${itemId ?? '-'}`);
    },
    async categorySlug(id) {
      f.log.push(`categorySlug:${id}`);
      return id === 'cat-laptops' ? 'laptops' : null;
    },
    async findItemByKey(key) {
      return f.items.find(i => i.item_key === key) ?? null;
    },
    async itemHasPublishedMaster(itemId) {
      return f.masters.some(m => m.item_id === itemId && m.status === 'published');
    },
    async findMasterBySlug(slug) {
      return f.masters.find(m => m.slug === slug) ?? null;
    },
    async createMaster(row) {
      f.log.push(`create:${row.seed.model_key}:${row.id}`);
      if (f.hooks.failCreate || (f.hooks.failCreateAfter ?? Infinity) <= f.created.length) {
        throw new Error('insert refused');
      }
      f.created.push(row);
      const itemKey = row.seed.model_key.split(':').slice(0, 2).join(':');
      let item = f.items.find(i => i.item_key === itemKey);
      if (!item) {
        item = {
          id: `i-new-${itemKey}`,
          item_key: itemKey,
          slug: itemKey,
          name: itemKey,
          status: 'draft',
          category_id: row.category_id,
        };
        f.items.push(item);
      }
      const m: SplitMaster = {
        id: f.hooks.wrongId ? 'someone-else' : row.id,
        model_key: row.seed.model_key,
        slug: row.seed.slug,
        status: 'draft',
        item_id: item.id,
        category_id: row.category_id,
        entity_type: row.entity_type,
      };
      f.masters.push(m);
      return m;
    },
  };
  return f;
}

/** The title decides the key and the seed: "<key> <id>" titles name that key. */
const titleKey = (title: string): string => title.split(' ')[0] ?? '';
const seedOf = (title: string): SplitSeed | null =>
  title.startsWith('apple:') ? seedFor(titleKey(title)) : null;
const keyOf = (title: string): string => (title.startsWith('apple:') ? titleKey(title) : '');
const ids = () => {
  let n = 0;
  return () => `new-${++n}`;
};

const moves = [
  { listingId: 'a', newKey: NEW24 },
  { listingId: 'b', newKey: NEW24 },
  { listingId: 'c', newKey: NEW32 },
];
const three = () => [
  listing('a', { title: `${NEW24} a` }),
  listing('b', { title: `${NEW24} b` }),
  listing('c', { title: `${NEW32} c` }),
];
const dry: SplitArgs = { from: OLD, moves, suggest: false, apply: false, createTargets: true };
const deps = () => ({ seedOf, newId: ids() });

test('arguments: --create-targets goes with --moves only, once', () => {
  const ok = parseSplitArgs(['--from', OLD, '--moves', `a=${NEW24}`, '--create-targets']);
  assert.equal(ok.createTargets, true);
  assert.equal(parseSplitArgs(['--from', OLD, '--moves', `a=${NEW24}`]).createTargets, undefined);
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--suggest', '--create-targets']),
    /--create-targets goes with --moves/
  );
  assert.throws(
    () => parseSplitArgs(['--revert', 's.json', '--create-targets']),
    /takes no other flag/
  );
  assert.throws(
    () =>
      parseSplitArgs([
        '--from',
        OLD,
        '--moves',
        `a=${NEW24}`,
        '--create-targets',
        '--create-targets',
      ]),
    /repeated/
  );
  const apply = parseSplitArgs([
    '--from',
    OLD,
    '--moves',
    `a=${NEW24}`,
    '--create-targets',
    '--apply',
    '--expect',
    '1',
  ]);
  assert.equal(apply.expect, 1);
});

test('without --create-targets a missing target still blocks and nothing is planned to create', async () => {
  const f = fake(three());
  const plan = await planSplit(f.store, keyOf, { ...dry, createTargets: undefined }, deps());
  assert.equal(plan.creates.length, 0);
  assert.equal(plan.blocked.length, 3);
  assert.match(plan.blocked[0]!.reason!, /no master holds the key/);
});

test('the dry run prints every master it would create: key, slug, name, category, Item', async () => {
  const f = fake(three());
  const plan = await planSplit(f.store, keyOf, dry, deps());
  assert.equal(plan.creates.length, 2, 'two keys, three listings');
  assert.equal(plan.moves.length, 3);
  const text = formatSplitPlan(plan);
  assert.match(text, /new draft master\(s\) 2/);
  assert.match(
    text,
    new RegExp(
      `create  ${NEW24} slug slug-macbook-air-m5-13-24gb-ram-1tb name "Apple MacBook Air M5 13 24GB RAM 1TB" category laptops status draft; Item apple:macbook-air-m5-13-24gb-ram NEW \\(created with the master\\)`
    )
  );
  assert.match(
    text,
    new RegExp(`create  ${NEW32} slug .* Item apple:macbook-air-m5-13-32gb-ram NEW`)
  );
  assert.match(text, new RegExp(`move\\s+a .* -> NEW ${NEW24} \\[`));
  assert.match(text, /stats refreshed after an apply: .*apple:macbook-air-m5-13-24gb-ram \(new\)/);
  assert.equal(f.created.length, 0, 'a dry run creates nothing');
  assert.deepEqual(
    f.log.filter(l => l.startsWith('create:') || l.startsWith('move:')),
    []
  );
});

test('an existing Item is joined and shown as existing', async () => {
  const item: SplitItem = {
    id: 'i-24',
    item_key: 'apple:macbook-air-m5-13-24gb-ram',
    slug: 'apple-macbook-air-m5-13-24gb-ram',
    name: 'x',
    status: 'draft',
    category_id: 'cat-laptops',
  };
  const f = fake(three(), [oldMaster], [item]);
  const plan = await planSplit(f.store, keyOf, dry, deps());
  const c = plan.creates.find(x => x.master.model_key === NEW24)!;
  assert.equal(c.item?.id, 'i-24');
  assert.equal(c.master.item_id, 'i-24');
  assert.match(
    formatSplitPlan(plan),
    /Item apple:macbook-air-m5-13-24gb-ram existing \[apple-macbook-air-m5-13-24gb-ram, draft\]/
  );
  const snap = buildSplitSnapshot(plan);
  assert.equal(snap.created_masters!.find(m => m.model_key === NEW24)!.item_existed, true);
  assert.equal(snap.created_masters!.find(m => m.model_key === NEW32)!.item_id, null);
});

test('a key no listing title normalizes to is blocked: a mistyped key creates nothing', async () => {
  const f = fake([listing('a', { title: `${NEW24} a` })]);
  const plan = await planSplit(
    f.store,
    keyOf,
    { ...dry, moves: [{ listingId: 'a', newKey: 'apple:macbook-air-m5-13-typo:1024gb' }] },
    deps()
  );
  assert.equal(plan.creates.length, 0);
  assert.match(plan.blocked[0]!.reason!, /no listing title normalizes to .*typo.*cannot be named/);
});

test('blocked: slug held, another brand, archived Item, Item of another category, no normalizer', async () => {
  const held: SplitMaster = {
    ...oldMaster,
    id: 'm-x',
    model_key: 'apple:other:1tb',
    slug: seedFor(NEW24).slug,
  };
  const reasons = async (f: Fake, d: SplitPlanDeps = deps(), key = NEW24) =>
    (
      await planSplit(f.store, keyOf, { ...dry, moves: [{ listingId: 'a', newKey: key }] }, d)
    ).blocked.map(b => b.reason);
  const base = () => [listing('a', { title: `${NEW24} a` })];
  assert.match(
    (await reasons(fake(base(), [oldMaster, held])))[0]!,
    /the slug slug-.* is held by apple:other:1tb/
  );
  const samsung = 'samsung:galaxy-x:64gb';
  const sf = fake([listing('a', { title: `${samsung} a` })]);
  const planSamsung = await planSplit(
    sf.store,
    t => (t.startsWith('samsung:') ? samsung : ''),
    { ...dry, moves: [{ listingId: 'a', newKey: samsung }] },
    { seedOf: () => seedFor(samsung), newId: ids() }
  );
  assert.match(planSamsung.blocked[0]!.reason!, /another brand/);
  const item = (over: Partial<SplitItem>): SplitItem => ({
    id: 'i-24',
    item_key: 'apple:macbook-air-m5-13-24gb-ram',
    slug: 's',
    name: 'n',
    status: 'draft',
    category_id: 'cat-laptops',
    ...over,
  });
  assert.match(
    (await reasons(fake(base(), [oldMaster], [item({ status: 'archived' })])))[0]!,
    /Item .* is archived/
  );
  assert.match(
    (await reasons(fake(base(), [oldMaster], [item({ category_id: 'cat-x' })])))[0]!,
    /Item .* is in another category/
  );
  assert.match((await reasons(fake(base()), { newId: ids() }))[0]!, /no normalizer/);
});

test('a master that already holds the key is used, not created', async () => {
  const existing: SplitMaster = {
    ...oldMaster,
    id: 'm-24',
    model_key: NEW24,
    slug: 's24',
    item_id: 'i-24',
  };
  const f = fake(three(), [oldMaster, existing]);
  const plan = await planSplit(f.store, keyOf, dry, deps());
  assert.deepEqual(
    plan.creates.map(c => c.master.model_key),
    [NEW32]
  );
  assert.equal(plan.moves.find(m => m.listingId === 'a')!.newMaster!.id, 'm-24');
});

test('apply: snapshot first, masters created, listings moved to them, stats refreshed, expect counts listings', async () => {
  const f = fake(three());
  const order: string[] = [];
  let snap: SplitSnapshot | undefined;
  const result = await runSplit(
    f.store,
    keyOf,
    { ...dry, apply: true, expect: 3 },
    {
      ...deps(),
      writeSnapshot: async s => {
        snap = s;
        order.push('snapshot');
        return 'snap.json';
      },
    }
  );
  assert.equal(result.written, 3);
  assert.equal(result.createdMasters!.length, 2);
  // The snapshot names the planned masters before any write.
  assert.equal(snap!.created_masters!.length, 2);
  assert.deepEqual(
    snap!.created_masters!.map(c => c.id),
    f.created.map(c => c.id),
    'the planned ids are the created ids'
  );
  assert.deepEqual(
    snap!.moves.map(m => m.to_item_id),
    [null, null, null]
  );
  assert.deepEqual(
    snap!.moves.map(m => m.to_cluster_id),
    ['new-1', 'new-1', 'new-2']
  );
  const writes = f.log.filter(l => /^(create|move):/.test(l));
  assert.deepEqual(writes, [
    `create:${NEW24}:new-1`,
    `create:${NEW32}:new-2`,
    `move:a+b:m-old->new-1:i-new-apple:macbook-air-m5-13-24gb-ram`,
    `move:c:m-old->new-2:i-new-apple:macbook-air-m5-13-32gb-ram`,
  ]);
  assert.ok(f.log.indexOf(`create:${NEW24}:new-1`) < f.log.findIndex(l => l.startsWith('move:')));
  const refreshed = f.log.filter(l => l.startsWith('refresh:'));
  assert.ok(refreshed.includes('refresh:new-1:i-new-apple:macbook-air-m5-13-24gb-ram'));
  assert.ok(refreshed.includes('refresh:new-2:i-new-apple:macbook-air-m5-13-32gb-ram'));
  assert.ok(refreshed.includes('refresh:m-old:i-old'));
  // Created as drafts, from the seed, in the source category and entity type.
  assert.equal(f.created[0]!.category_id, 'cat-laptops');
  assert.equal(f.created[0]!.category_slug, 'laptops');
  assert.equal(f.created[0]!.entity_type, 'product');
  assert.equal(f.masters.find(m => m.id === 'new-1')!.status, 'draft');
  // The listings really sit on the new masters now.
  assert.deepEqual(
    f.state.map(l => l.cluster_id),
    ['new-1', 'new-1', 'new-2']
  );
  assert.deepEqual(order, ['snapshot']);
});

test('--expect must equal the listings moved, not the masters created; a mismatch writes nothing', async () => {
  const f = fake(three());
  await assert.rejects(
    runSplit(
      f.store,
      keyOf,
      { ...dry, apply: true, expect: 2 },
      { ...deps(), writeSnapshot: async () => 's' }
    ),
    /--expect 2 does not match the plan \(3 move\(s\)\): nothing written/
  );
  assert.equal(f.created.length, 0);
  assert.equal(f.log.filter(l => /^(create|move):/.test(l)).length, 0);
});

test('a blocked listing stops the apply before any master is created', async () => {
  const f = fake([...three(), listing('d', { title: 'no key here' })]);
  await assert.rejects(
    runSplit(
      f.store,
      keyOf,
      {
        ...dry,
        moves: [...moves, { listingId: 'd', newKey: 'apple:nothing:64gb' }],
        apply: true,
        expect: 3,
      },
      { ...deps(), writeSnapshot: async () => 's' }
    ),
    /1 listing\(s\) blocked, nothing written/
  );
  assert.equal(f.created.length, 0);
});

test('a failed insert moves no listing and refreshes only what exists', async () => {
  const f = fake(three());
  f.hooks.failCreate = true;
  await assert.rejects(
    runSplit(
      f.store,
      keyOf,
      { ...dry, apply: true, expect: 3 },
      { ...deps(), writeSnapshot: async () => 'snap.json' }
    ),
    /create master apple:macbook-air-m5-13-24gb-ram:1024gb: insert refused \(created so far: none; no listing moved\).*snapshot snap.json/s
  );
  assert.equal(f.log.filter(l => l.startsWith('move:')).length, 0);
  assert.deepEqual(
    f.log.filter(l => l.startsWith('refresh:')),
    ['refresh:m-old:i-old']
  );
  assert.deepEqual(
    f.state.map(l => l.cluster_id),
    ['m-old', 'm-old', 'm-old']
  );
});

test('a created master that comes back as another row stops the run before the moves', async () => {
  const f = fake(three());
  f.hooks.wrongId = true;
  await assert.rejects(
    runSplit(
      f.store,
      keyOf,
      { ...dry, apply: true, expect: 3 },
      { ...deps(), writeSnapshot: async () => 's' }
    ),
    /came back as/
  );
  assert.equal(f.log.filter(l => l.startsWith('move:')).length, 0);
});

test('a re-run after an apply creates nothing and skips the moved listings', async () => {
  const f = fake(three());
  await runSplit(
    f.store,
    keyOf,
    { ...dry, apply: true, expect: 3 },
    { ...deps(), writeSnapshot: async () => 's' }
  );
  const again = await planSplit(f.store, keyOf, dry, deps());
  assert.equal(again.creates.length, 0);
  assert.equal(again.moves.length, 0);
  assert.equal(again.skipped.length, 3);
  const rerun = await runSplit(f.store, keyOf, { ...dry, apply: true, expect: 0 }, deps());
  assert.equal(rerun.written, 0);
  assert.equal(f.created.length, 2, 'still only the two created by the first apply');
});

test('the apply never touches an existing master or Item: only inserts, moves and stats', async () => {
  const f = fake(three());
  await runSplit(
    f.store,
    keyOf,
    { ...dry, apply: true, expect: 3 },
    { ...deps(), writeSnapshot: async () => 's' }
  );
  const kinds = new Set(f.log.map(l => l.split(':')[0]));
  assert.deepEqual([...kinds].sort(), ['categorySlug', 'create', 'move', 'refresh']);
  assert.deepEqual(
    f.masters.filter(m => m.id === 'm-old'),
    [oldMaster],
    'the source master is as it was'
  );
});

test('the snapshot round-trips with created_masters and the revert text names what to delete', async () => {
  const f = fake(
    three(),
    [oldMaster],
    [
      {
        id: 'i-24',
        item_key: 'apple:macbook-air-m5-13-24gb-ram',
        slug: 's',
        name: 'n',
        status: 'draft',
        category_id: 'cat-laptops',
      },
    ]
  );
  const plan = await planSplit(f.store, keyOf, dry, deps());
  const snap = buildSplitSnapshot(plan, new Date('2026-12-12T01:00:00Z'));
  const back = parseSplitSnapshot(JSON.parse(JSON.stringify(snap)));
  assert.deepEqual(back, snap);
  const text = formatSplitRevert(back);
  assert.match(
    text,
    /a: apple:macbook-air-m5-13-24gb-ram:1024gb \(new-1\) -> apple:macbook-air-m5-13:1024gb \(m-old/
  );
  assert.match(
    text,
    /created by this run: draft master apple:macbook-air-m5-13-24gb-ram:1024gb \(new-1, slug .*\): .*delete it only if it holds no listing; its Item .* existed before: keep it/
  );
  assert.match(
    text,
    /draft master apple:macbook-air-m5-13-32gb-ram:1024gb .* was created with it: delete the Item only if no other master uses it/
  );
  // A snapshot of a run with no creates stays as before: no created_masters key.
  const plain = fake(three(), [
    oldMaster,
    { ...oldMaster, id: 'm-24', model_key: NEW24, slug: 'q', item_id: 'i-q' },
    { ...oldMaster, id: 'm-32', model_key: NEW32, slug: 'r', item_id: 'i-r' },
  ]);
  const plainSnap = buildSplitSnapshot(await planSplit(plain.store, keyOf, dry, deps()));
  assert.equal('created_masters' in plainSnap, false);
  assert.throws(
    () => parseSplitSnapshot({ ...snap, created_masters: [{ id: 'x' }] }),
    /not a split snapshot/
  );
});

test('seedFromCandidate reads the normalizer candidate, and the real normalizer names a laptop master', () => {
  assert.equal(seedFromCandidate(null), null);
  assert.equal(
    seedFromCandidate({
      model_key: 'a:b:c',
      name: 'N',
      slug: 's',
      brand: 'A',
      model: 'M',
      keyable: false,
    }),
    null
  );
  const normalizer = new ProductNormalizer();
  const seed = seedFromCandidate(
    normalizedCandidateOf(normalizer, 'MacBook Air 13 inch M5 24GB/1TB 35W', 'laptops')
  );
  assert.ok(seed);
  assert.equal(seed.model_key, NEW24);
  assert.equal(seed.slug, 'apple-macbook-air-m5-13-24gb-ram-1tb');
  assert.equal(seed.name, 'Apple MacBook Air M5 13 24GB RAM 1TB');
  assert.equal(seed.ram_gb, 24);
  assert.equal(seed.storage_gb, 1024);
  const wifi = seedFromCandidate(
    normalizedCandidateOf(normalizer, 'Samsung Galaxy Tab A11 Wifi 4GB 64GB', 'tablets')
  );
  assert.equal(wifi?.model_key, 'samsung:galaxy-tab-a11-wi-fi:64gb');
});

test('the Supabase store inserts a draft master with the planned id and reads the Item back', async () => {
  const calls: string[][] = [];
  const client = {
    from(table: string) {
      const call = [`from:${table}`];
      const chain: Record<string, unknown> = {};
      const step =
        (name: string) =>
        (...args: unknown[]) => {
          call.push(`${name}:${args.map(a => JSON.stringify(a)).join(',')}`);
          return chain;
        };
      for (const name of ['select', 'insert', 'eq', 'limit']) chain[name] = step(name);
      chain.then = (resolve: (v: unknown) => unknown) => {
        calls.push(call);
        const data =
          table === 'master_products' && call.some(c => c.startsWith('insert:'))
            ? [
                {
                  id: 'new-1',
                  model_key: NEW24,
                  slug: 's',
                  status: 'draft',
                  item_id: 'i-new',
                  category_id: 'c',
                  entity_type: 'product',
                },
              ]
            : table === 'categories'
              ? [{ slug: 'laptops' }]
              : table === 'items'
                ? [
                    {
                      id: 'i-1',
                      item_key: 'k',
                      slug: 's',
                      name: 'n',
                      status: 'draft',
                      category_id: 'c',
                    },
                  ]
                : [];
        return resolve({ data, error: null });
      };
      return chain;
    },
  };
  const store = createSupabaseSplitStore(client as unknown as RateSupabaseClient);
  const row = await store.createMaster({
    id: 'new-1',
    category_id: 'c',
    category_slug: 'laptops',
    entity_type: 'product',
    seed: seedFor(NEW24),
  });
  assert.equal(row.item_id, 'i-new');
  const insert = calls.find(c => c.some(x => x.startsWith('insert:')))!;
  assert.ok(
    insert.includes('select:"id, model_key, slug, status, item_id, category_id, entity_type"')
  );
  const payload = JSON.parse(
    insert.find(x => x.startsWith('insert:'))!.slice('insert:'.length)
  ) as Record<string, unknown>;
  assert.equal(payload.id, 'new-1');
  assert.equal(payload.status, 'draft');
  assert.equal(payload.model_key, NEW24);
  assert.equal(payload.description, '');
  assert.deepEqual(payload.images, []);
  assert.equal(await store.categorySlug('c'), 'laptops');
  assert.equal((await store.findItemByKey('k'))?.id, 'i-1');
  assert.equal(await store.findMasterBySlug('nope'), null);
});

test('a master is created only when a listing really moves to it', async () => {
  const f = fake([
    listing('a', { title: `${NEW24} a`, variant_source: 'manual' }),
    listing('c', { title: `${NEW32} c` }),
  ]);
  const plan = await planSplit(
    f.store,
    keyOf,
    {
      ...dry,
      moves: [
        { listingId: 'a', newKey: NEW24 },
        { listingId: 'c', newKey: NEW32 },
      ],
    },
    deps()
  );
  assert.deepEqual(
    plan.creates.map(c => c.master.model_key),
    [NEW32],
    'the manual listing is blocked, so its master is not created'
  );
  assert.match(plan.blocked[0]!.reason!, /manual/);
});

test('a created master the trigger gave no Item stops the run before the moves', async () => {
  const f = fake(three());
  const create = f.store.createMaster.bind(f.store);
  f.store.createMaster = async row => ({ ...(await create(row)), item_id: null });
  await assert.rejects(
    runSplit(
      f.store,
      keyOf,
      { ...dry, apply: true, expect: 3 },
      { ...deps(), writeSnapshot: async () => 's' }
    ),
    /item none/
  );
  assert.equal(f.log.filter(l => l.startsWith('move:')).length, 0);
});

test('the Item guard: no category, another entity type, published without a published master', async () => {
  const item = (over: Partial<SplitItem>): SplitItem => ({
    id: 'i-24',
    item_key: 'apple:macbook-air-m5-13-24gb-ram',
    slug: 's',
    name: 'n',
    status: 'draft',
    category_id: 'cat-laptops',
    entity_type: 'product',
    ...over,
  });
  const reason = async (over: Partial<SplitItem>) => {
    const f = fake([listing('a', { title: `${NEW24} a` })], [oldMaster], [item(over)]);
    const plan = await planSplit(
      f.store,
      keyOf,
      { ...dry, moves: [{ listingId: 'a', newKey: NEW24 }] },
      deps()
    );
    return plan.blocked[0]?.reason ?? 'planned';
  };
  assert.match(await reason({ category_id: null }), /has no category/);
  assert.match(await reason({ entity_type: 'service' }), /another entity type/);
  assert.match(
    await reason({ status: 'published' }),
    /published without a published master: joining it would draft it/
  );
  assert.equal(await reason({}), 'planned');
  // A published Item that has a published master is joined.
  const f = fake(
    [listing('a', { title: `${NEW24} a` })],
    [
      oldMaster,
      { ...oldMaster, id: 'm-pub', model_key: 'apple:x:1tb', slug: 'x', item_id: 'i-24' },
    ],
    [item({ status: 'published' })]
  );
  const plan = await planSplit(
    f.store,
    keyOf,
    { ...dry, moves: [{ listingId: 'a', newKey: NEW24 }] },
    deps()
  );
  assert.equal(plan.creates.length, 1);
});

test('two planned masters with one slug block the second before anything is written', async () => {
  const f = fake(three());
  const clash = (t: string): SplitSeed | null => {
    const key = titleKey(t);
    return key.startsWith('apple:') ? seedFor(key, { slug: 'same-slug' }) : null;
  };
  const plan = await planSplit(f.store, keyOf, dry, { seedOf: clash, newId: ids() });
  assert.equal(plan.creates.length, 1);
  assert.ok(plan.blocked.some(b => /also planned for/.test(b.reason!)));
});

test('masters created before a later insert fails stay listed; a re-run needs --allow-draft', async () => {
  const f = fake(three());
  f.hooks.failCreateAfter = 1;
  await assert.rejects(
    runSplit(
      f.store,
      keyOf,
      { ...dry, apply: true, expect: 3 },
      { ...deps(), writeSnapshot: async () => 'snap.json' }
    ),
    /create master apple:macbook-air-m5-13-32gb-ram:1024gb: insert refused \(created so far: apple:macbook-air-m5-13-24gb-ram:1024gb; no listing moved\)/
  );
  assert.equal(f.log.filter(l => l.startsWith('move:')).length, 0);
  assert.ok(
    f.log.some(l => l.startsWith('refresh:new-1:')),
    'the created master is refreshed'
  );
  // Recovery: the first draft now exists, so it needs --allow-draft; the second is created.
  f.hooks.failCreateAfter = undefined;
  const blocked = await planSplit(f.store, keyOf, dry, deps());
  assert.match(
    blocked.blocked[0]!.reason!,
    /is draft, not published \(--allow-draft takes a draft one\)/
  );
  const again = await runSplit(
    f.store,
    keyOf,
    { ...dry, allowDraft: true, apply: true, expect: 3 },
    { ...deps(), writeSnapshot: async () => 'snap2.json' }
  );
  assert.equal(again.written, 3);
  assert.equal(again.createdMasters!.length, 1);
});

console.log('split-listings-create-targets-3660.test.ts passed');
