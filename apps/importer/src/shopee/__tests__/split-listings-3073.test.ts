/**
 * DOS/Rate#3073: split-listings moves named listings to other existing masters by key, guarded
 * by the old master, with a snapshot first and the stats of every master and Item refreshed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSplitSnapshot,
  createSupabaseSplitStore,
  formatSplitPlan,
  formatSplitRevert,
  formatSuggestedMoves,
  parseSplitArgs,
  parseSplitSnapshot,
  planSplit,
  runSplit,
  type SplitArgs,
  type SplitListing,
  type SplitMaster,
  type SplitStore,
} from '../jobs/split-listings.js';
import type { RateSupabaseClient } from '../types.js';

const OLD = 'samsung:galaxy-watch8:32gb';
const BT40 = 'samsung:galaxy-watch8-bluetooth-40mm:32gb';
const BT44 = 'samsung:galaxy-watch8-bluetooth-44mm:32gb';
const LTE40 = 'samsung:galaxy-watch8-lte-40mm:32gb';
const LTE44 = 'samsung:galaxy-watch8-lte-44mm:32gb';

function master(model_key: string, over: Partial<SplitMaster> = {}): SplitMaster {
  return {
    id: `m-${model_key}`,
    model_key,
    slug: model_key.replace(/:/g, '-'),
    status: 'published',
    item_id: `i-${model_key}`,
    category_id: 'cat-watch',
    ...over,
  };
}

function listing(id: string, over: Partial<SplitListing> = {}): SplitListing {
  return {
    id,
    title: `Galaxy Watch8 ${id}`,
    platform: 'shopee',
    merchant_id: 'mer-1',
    category_id: 'cat-watch',
    price_current: 5_490_000,
    cluster_id: `m-${OLD}`,
    item_id: `i-${OLD}`,
    variant_source: 'title',
    ...over,
  };
}

function fakeStore(masters: SplitMaster[], listings: SplitListing[]) {
  const writes: Array<{ ids: string[]; from: string; to: string; item: string }> = [];
  const refreshed: string[] = [];
  const state = listings.map(l => ({ ...l }));
  const hooks: { raceOn?: string; failMoveTo?: string; failRefresh?: string } = {};
  const store: SplitStore = {
    async findMasterByKey(key) {
      return masters.find(m => m.model_key === key) ?? null;
    },
    async listListingsByIds(ids) {
      return state.filter(l => ids.includes(l.id)).map(l => ({ ...l }));
    },
    async listListings(masterId, limit) {
      return state
        .filter(l => l.cluster_id === masterId)
        .slice(0, limit + 1)
        .map(l => ({ ...l }));
    },
    async merchantNames(ids) {
      return new Map(ids.map(id => [id, `Shop ${id}`]));
    },
    async moveListings(ids, from, to, item) {
      if (hooks.failMoveTo === to) throw new Error('network down');
      writes.push({ ids: [...ids], from, to, item });
      let n = 0;
      for (const l of state) {
        if (ids.includes(l.id) && l.cluster_id === from && l.variant_source !== 'manual') {
          if (hooks.raceOn === l.id) continue;
          l.cluster_id = to;
          l.item_id = item;
          n++;
        }
      }
      return n;
    },
    async refreshStats(masterId) {
      if (hooks.failRefresh === masterId) throw new Error('rpc down');
      refreshed.push(masterId);
    },
    // --create-targets has its own tests (split-listings-create-targets-3660.test.ts).
    async categorySlug() {
      return null;
    },
    async findItemByKey() {
      return null;
    },
    async itemHasPublishedMaster() {
      return true;
    },
    async findMasterBySlug() {
      return null;
    },
    async createMaster() {
      throw new Error('this store creates no master');
    },
  };
  return { store, writes, refreshed, state, hooks };
}

const allMasters = () => [master(OLD), master(BT40), master(BT44), master(LTE40), master(LTE44)];
const fixtureListings = () => [
  listing('l1'),
  listing('l2'),
  listing('l3'),
  listing('l4'),
  listing('l5'),
];
const moves = [
  { listingId: 'l1', newKey: BT40 },
  { listingId: 'l2', newKey: BT44 },
  { listingId: 'l3', newKey: LTE40 },
  { listingId: 'l4', newKey: LTE44 },
  { listingId: 'l5', newKey: LTE44 },
];
const noKey = () => '';
const dry: SplitArgs = { from: OLD, moves, suggest: false, apply: false };
const apply = (expect: number, over: Partial<SplitArgs> = {}): SplitArgs => ({
  ...dry,
  apply: true,
  expect,
  ...over,
});
const snapshotOk = { writeSnapshot: async () => 'snap.json' };

test('the #3026 fixture: five listings into four masters, one dry run, one apply', async () => {
  const { store, writes, refreshed, state } = fakeStore(allMasters(), fixtureListings());
  const plan = await planSplit(store, noKey, dry);
  assert.equal(plan.moves.length, 5);
  const text = formatSplitPlan(plan);
  assert.match(
    text,
    /from samsung:galaxy-watch8:32gb \[samsung-galaxy-watch8-32gb, published\]: 5 listing\(s\) \(move 5, skipped 0, blocked 0\)/
  );
  assert.match(
    text,
    /move\s+l1 Shop mer-1 5490000 VND title "Galaxy Watch8 l1" -> samsung:galaxy-watch8-bluetooth-40mm:32gb \[.*, published\]/
  );
  assert.match(
    text,
    /stats refreshed after an apply: masters samsung:galaxy-watch8:32gb, .*Items i-/
  );
  const result = await runSplit(store, noKey, apply(5), snapshotOk);
  assert.equal(result.written, 5);
  assert.deepEqual(
    writes.map(w => [w.ids.join(','), w.from, w.to, w.item]),
    [
      ['l1', `m-${OLD}`, `m-${BT40}`, `i-${BT40}`],
      ['l2', `m-${OLD}`, `m-${BT44}`, `i-${BT44}`],
      ['l3', `m-${OLD}`, `m-${LTE40}`, `i-${LTE40}`],
      ['l4,l5', `m-${OLD}`, `m-${LTE44}`, `i-${LTE44}`],
    ]
  );
  assert.deepEqual(
    state.map(l => [l.id, l.cluster_id]),
    [
      ['l1', `m-${BT40}`],
      ['l2', `m-${BT44}`],
      ['l3', `m-${LTE40}`],
      ['l4', `m-${LTE44}`],
      ['l5', `m-${LTE44}`],
    ]
  );
  assert.deepEqual(
    [...refreshed].sort(),
    [OLD, BT40, BT44, LTE40, LTE44].map(k => `m-${k}`).sort()
  );
});

test('dry run writes nothing and apply is not reachable without expect', async () => {
  const { store, writes, refreshed } = fakeStore(allMasters(), fixtureListings());
  const result = await runSplit(store, noKey, dry);
  assert.equal(result.dryRun, true);
  assert.equal(writes.length + refreshed.length, 0);
  await assert.rejects(
    runSplit(store, noKey, { ...dry, apply: true }, snapshotOk),
    /apply needs expect/
  );
});

test('--expect that differs from the plan, or a blocked listing, writes nothing', async () => {
  const { store, writes, refreshed } = fakeStore(allMasters(), fixtureListings());
  await assert.rejects(
    runSplit(store, noKey, apply(4), snapshotOk),
    /--expect 4 does not match the plan \(5 move/
  );
  const bad = { ...dry, moves: [...moves, { listingId: 'zz', newKey: BT40 }] };
  await assert.rejects(
    runSplit(store, noKey, { ...bad, apply: true, expect: 5 }, snapshotOk),
    /1 listing\(s\) blocked, nothing written: zz \(the listing does not exist\)/
  );
  assert.equal(writes.length + refreshed.length, 0);
});

test('the plan is announced and the snapshot is written before the first write', async () => {
  const { store, writes } = fakeStore(allMasters(), fixtureListings());
  const order: string[] = [];
  const snaps: ReturnType<typeof buildSplitSnapshot>[] = [];
  await runSplit(store, noKey, apply(5), {
    announce: line => order.push(line.startsWith('from ') ? 'plan' : line),
    writeSnapshot: async snap => {
      snaps.push(snap);
      assert.equal(writes.length, 0);
      return 'snap.json';
    },
  });
  assert.deepEqual(order, ['plan', 'snapshot: snap.json']);
  assert.equal(snaps[0]!.moves.length, 5);
  assert.deepEqual(snaps[0]!.moves[0], {
    listing_id: 'l1',
    variant_source: 'title',
    from_cluster_id: `m-${OLD}`,
    from_item_id: `i-${OLD}`,
    from_key: OLD,
    to_cluster_id: `m-${BT40}`,
    to_item_id: `i-${BT40}`,
    to_key: BT40,
  });
});

test('a snapshot that cannot be written, or no writer, stops before any write', async () => {
  const { store, writes } = fakeStore(allMasters(), fixtureListings());
  await assert.rejects(
    runSplit(store, noKey, apply(5), {
      writeSnapshot: async () => {
        throw new Error('disk full');
      },
    }),
    /snapshot could not be written, nothing changed: disk full/
  );
  await assert.rejects(runSplit(store, noKey, apply(5)), /needs a snapshot writer/);
  assert.equal(writes.length, 0);
});

test('skip and block reasons: gone, elsewhere, already there, no master, archived, category, unknown, manual', async () => {
  const masters = [
    master(OLD),
    master(BT40),
    master(BT44, { status: 'archived' }),
    master(LTE40, { category_id: 'cat-watch' }),
    master('samsung:galaxy-watch8:unknown'),
    master('samsung:other:32gb'),
  ];
  const listings = [
    listing('here', { cluster_id: `m-${BT40}`, item_id: `i-${BT40}` }),
    listing('elsewhere', { cluster_id: 'm-other' }),
    listing('arch'),
    listing('cat', { category_id: 'cat-phone' }),
    listing('unk'),
    listing('nomaster'),
    listing('man', { variant_source: 'manual' }),
    listing('ok'),
  ];
  const { store } = fakeStore(masters, listings);
  const plan = await planSplit(store, noKey, {
    from: OLD,
    suggest: false,
    moves: [
      { listingId: 'here', newKey: BT40 },
      { listingId: 'elsewhere', newKey: BT40 },
      { listingId: 'gone', newKey: BT40 },
      { listingId: 'arch', newKey: BT44 },
      { listingId: 'cat', newKey: LTE40 },
      { listingId: 'unk', newKey: 'samsung:galaxy-watch8:unknown' },
      { listingId: 'nomaster', newKey: LTE44 },
      { listingId: 'man', newKey: BT40 },
      { listingId: 'ok', newKey: BT40 },
    ],
  });
  const by = new Map(plan.listings.map(p => [p.listingId, `${p.verdict}: ${p.reason ?? ''}`]));
  assert.equal(by.get('here'), 'skipped: already on the target');
  assert.match(by.get('elsewhere')!, /^blocked: not on the --from master \(it is on m-other\)/);
  assert.equal(by.get('gone'), 'blocked: the listing does not exist');
  assert.match(by.get('arch')!, /is archived/);
  assert.match(by.get('cat')!, /is in another category/);
  assert.equal(by.get('unk'), 'move: ', 'a size-less :unknown master is a valid target');
  assert.match(by.get('nomaster')!, /no master holds the key/);
  assert.equal(by.get('man'), 'blocked: variant_source is manual: never moved');
  assert.equal(by.get('ok'), 'move: ');
  assert.equal(plan.blocked.length, 6);
});

test('a second apply plans nothing and writes nothing, but refreshes the masters', async () => {
  const { store, writes, refreshed } = fakeStore(allMasters(), fixtureListings());
  await runSplit(store, noKey, apply(5), snapshotOk);
  const writesBefore = writes.length;
  refreshed.length = 0;
  const again = await runSplit(store, noKey, apply(0), snapshotOk);
  assert.equal(again.written, 0);
  assert.equal(again.snapshotPath, undefined);
  assert.equal(writes.length, writesBefore);
  assert.equal(again.plan.skipped.length, 5);
  assert.ok(refreshed.includes(`m-${LTE44}`), 'a re-run repairs the stats of an earlier run');
});

test('a listing that moved since the plan stops the run and is not overwritten', async () => {
  const { store, hooks, state, refreshed } = fakeStore(allMasters(), fixtureListings());
  hooks.raceOn = 'l5';
  await assert.rejects(
    runSplit(store, noKey, apply(5), snapshotOk),
    /moved 1 of 2 listing\(s\): the rows changed after the plan; re-run to re-plan \(moved so far: 4; snapshot snap.json\)/
  );
  assert.equal(state.find(l => l.id === 'l5')!.cluster_id, `m-${OLD}`);
  assert.ok(refreshed.length > 0, 'what did move is refreshed');
});

test('a write that fails midway: the rest is not written, everything touched is refreshed, reported', async () => {
  const { store, hooks, writes, refreshed, state } = fakeStore(allMasters(), fixtureListings());
  hooks.failMoveTo = `m-${BT44}`;
  await assert.rejects(
    runSplit(store, noKey, apply(5), snapshotOk),
    /network down \(moved so far: 1; snapshot snap.json\)/
  );
  assert.equal(writes.length, 1, 'the groups after the failure are not tried');
  assert.equal(state.find(l => l.id === 'l1')!.cluster_id, `m-${BT40}`);
  assert.ok(refreshed.includes(`m-${BT40}`) && refreshed.includes(`m-${OLD}`));
});

test('a refresh that fails does not stop the others and fails the run at the end', async () => {
  const { store, hooks, refreshed } = fakeStore(allMasters(), fixtureListings());
  hooks.failRefresh = `m-${BT44}`;
  await assert.rejects(
    runSplit(store, noKey, apply(5), snapshotOk),
    new RegExp(`stats refresh failed for ${BT44}: rpc down`)
  );
  assert.equal(refreshed.length, 4, 'the other four masters were still refreshed');
});

test('--suggest derives the moves from the normalizer and writes nothing', async () => {
  const keyOf = (title: string) =>
    title.endsWith('l1') ? BT40 : title.endsWith('l2') ? LTE44 : '';
  const { store, writes } = fakeStore(allMasters(), fixtureListings());
  const result = await runSplit(store, keyOf, { from: OLD, suggest: true, apply: false });
  assert.equal(formatSuggestedMoves(result.plan), `l1=${BT40},l2=${LTE44}`);
  assert.equal(result.plan.blocked.length, 3);
  assert.equal(writes.length, 0);
  const many = fakeStore(
    allMasters(),
    Array.from({ length: 501 }, (_, i) => listing(`x${i}`))
  );
  await assert.rejects(
    planSplit(many.store, noKey, { from: OLD, suggest: true }),
    /more than 500 listings/
  );
});

test('a draft target needs --allow-draft; a size-less :unknown master is a valid target', async () => {
  const draft = master(BT44, { status: 'draft' });
  const formula = master('nestle-nan:sua-optipro-so-4-800g:unknown');
  const { store } = fakeStore([master(OLD), draft, formula], fixtureListings());
  const mv = [
    { listingId: 'l1', newKey: BT44 },
    { listingId: 'l2', newKey: formula.model_key },
  ];
  const closed = await planSplit(store, noKey, { ...dry, moves: mv });
  assert.match(
    closed.blocked[0]!.reason!,
    /is draft, not published \(--allow-draft takes a draft one\)/
  );
  assert.equal(closed.moves.length, 1, 'the :unknown master takes a listing');
  const open = await planSplit(store, noKey, { ...dry, moves: mv, allowDraft: true });
  assert.equal(open.moves.length, 2);
});

test('an unkeyed placeholder master is never a target, and a title is printed without control characters', async () => {
  const placeholder = 'samsung:unkeyed:32gb';
  const { store } = fakeStore(
    [...allMasters(), master(placeholder)],
    [listing('u1', { title: 'Watch\u001b[2J\u0007 x' }), listing('u2')]
  );
  const plan = await planSplit(store, noKey, {
    ...dry,
    moves: [
      { listingId: 'u1', newKey: BT40 },
      { listingId: 'u2', newKey: placeholder },
    ],
  });
  assert.match(plan.blocked[0]!.reason!, /unkeyed placeholder/);
  const text = formatSplitPlan(plan);
  assert.equal(/\p{Cc}/u.test(text.split('\n').join('')), false);
});

test('an unknown old master fails the plan', async () => {
  const { store } = fakeStore(allMasters(), fixtureListings());
  await assert.rejects(
    planSplit(store, noKey, { ...dry, from: 'a:b:c' }),
    /no master holds the old key/
  );
});

test('arguments are strict', () => {
  assert.deepEqual(parseSplitArgs(['--from', OLD, '--moves', `l1=${BT40}`]), {
    from: OLD,
    moves: [{ listingId: 'l1', newKey: BT40 }],
    suggest: false,
    apply: false,
  });
  assert.equal(parseSplitArgs(['--from', OLD, '--suggest']).suggest, true);
  assert.equal(
    parseSplitArgs(['--from', OLD, '--moves', `a=${BT40}`, '--allow-draft']).allowDraft,
    true
  );
  assert.throws(() => parseSplitArgs([]), /--from .* is required/);
  assert.throws(() => parseSplitArgs(['--from', OLD]), /exactly one of --moves/);
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--suggest', '--moves', `a=${BT40}`]),
    /exactly one/
  );
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--suggest', '--apply']),
    /only prints a plan/
  );
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--moves', `a=${BT40}`, '--apply']),
    /--apply needs --expect/
  );
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--moves', `a=${BT40}`, '--expect', '1']),
    /--expect only goes with --apply/
  );
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--moves', `a=${BT40}`, '--apply', '--expect', '1x']),
    /whole number/
  );
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--moves', `a=${BT40}`, '--snapshot-dir', 'd']),
    /only goes with --apply/
  );
  assert.throws(() => parseSplitArgs([`--from=${OLD}`]), /unknown or malformed/);
  assert.throws(() => parseSplitArgs(['--from', OLD, '--from', OLD, '--suggest']), /repeated/);
  assert.throws(() => parseSplitArgs(['--from', OLD, '--suggest', '--suggest']), /repeated/);
  assert.throws(() => parseSplitArgs(['--from', 'Bad Key', '--suggest']), /malformed key/);
  assert.throws(() => parseSplitArgs(['--from', OLD, '--moves', `a=Bad Key`]), /malformed key/);
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--moves', 'a b=x:y:z']),
    /malformed listing id/
  );
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--moves', `a=${BT40},a=${BT44}`]),
    /names listing a twice/
  );
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--moves', 'justanid']),
    /look like <listing id>=<model key>/
  );
  assert.throws(() => parseSplitArgs(['--from', OLD, '--moves', ',']), /at least one/);
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--moves', `a\u0000=${BT40}`]),
    /control character/
  );
  const many = Array.from({ length: 501 }, (_, i) => `id${i}=${BT40}`).join(',');
  assert.throws(() => parseSplitArgs(['--from', OLD, '--moves', many]), /at most 500 per run/);
  assert.throws(() => parseSplitArgs(['--bogus']), /unknown or malformed/);
  assert.throws(() => parseSplitArgs(['--revert', 's.json', '--apply']), /on its own/);
  assert.equal(parseSplitArgs(['--revert', 's.json']).revert, 's.json');
  const full = parseSplitArgs([
    '--from',
    OLD,
    '--moves',
    `a=${BT40}`,
    '--apply',
    '--expect',
    '1',
    '--snapshot-dir',
    'snaps',
  ]);
  assert.equal(full.expect, 1);
  assert.equal(full.snapshotDir, 'snaps');
});

test('the snapshot round-trips and prints a reverse plan', async () => {
  const { store } = fakeStore(allMasters(), fixtureListings());
  const plan = await planSplit(store, noKey, dry);
  const snap = buildSplitSnapshot(plan, new Date('2026-12-07T00:00:00Z'));
  assert.deepEqual(parseSplitSnapshot(JSON.parse(JSON.stringify(snap))), snap);
  const text = formatSplitRevert(snap);
  assert.match(text, /5 listing\(s\) would go back \(nothing written\)/);
  assert.match(
    text,
    /l1: samsung:galaxy-watch8-bluetooth-40mm:32gb .* -> samsung:galaxy-watch8:32gb .*variant_source title/
  );
  assert.throws(() => parseSplitSnapshot({ version: 2 }), /version is not 1/);
  assert.throws(() => parseSplitSnapshot(null), /not an object/);
  assert.throws(
    () => parseSplitSnapshot({ version: 1, createdAt: 'x', moves: [{}] }),
    /listing_id/
  );
});

/** A client that records the chain of every query and answers from a script. */
function recordingClient(
  answer: (call: string[]) => { data?: unknown; error?: { message: string } }
) {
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
      for (const name of ['select', 'update', 'eq', 'in', 'or', 'order', 'limit'])
        chain[name] = step(name);
      chain.then = (resolve: (v: unknown) => unknown) => {
        calls.push(call);
        return resolve({ data: null, error: null, ...answer(call) });
      };
      return chain;
    },
    async rpc(name: string, args: unknown) {
      calls.push([`rpc:${name}:${JSON.stringify(args)}`]);
      return { error: null };
    },
  };
  return { client: client as unknown as RateSupabaseClient, calls };
}

test('the Supabase store chunks ids and repeats the old-master and manual guards on every write', async () => {
  const ids = Array.from({ length: 230 }, (_, i) => `id${i}`);
  const { client, calls } = recordingClient(call => {
    const inArg = call.find(c => c.startsWith('in:'))!;
    const part = JSON.parse(`[${inArg.slice(inArg.indexOf(',') + 1)}]`)[0] as string[];
    return { data: part.map(id => ({ id, cluster_id: 'new' })) };
  });
  const store = createSupabaseSplitStore(client);
  const changed = await store.moveListings(ids, 'old', 'new', 'item-new');
  assert.equal(changed, 230);
  assert.equal(calls.length, 3, '100 + 100 + 30 ids');
  for (const call of calls) {
    assert.equal(call[0], 'from:products');
    assert.ok(call.includes('eq:"cluster_id","old"'), 'every write repeats the old master');
    assert.ok(call.includes('or:"variant_source.is.null,variant_source.neq.manual"'));
    assert.ok(
      call.some(
        c =>
          c.startsWith('update:') &&
          c.includes('"cluster_id":"new"') &&
          c.includes('"item_id":"item-new"')
      )
    );
    assert.ok(call.includes('select:"id, cluster_id"'));
  }
  // A row a trigger sent elsewhere (cluster_id not the target) is not counted as moved.
  const rewritten = createSupabaseSplitStore(
    recordingClient(() => ({
      data: [
        { id: 'a', cluster_id: null },
        { id: 'b', cluster_id: 'new' },
      ],
    })).client
  );
  assert.equal(await rewritten.moveListings(['a', 'b'], 'old', 'new', 'item-new'), 1);
  const base = calls.length;
  await store.refreshStats('m', 'i');
  await store.refreshStats('m2', null);
  assert.deepEqual(
    calls.slice(base).map(c => c[0]),
    [
      'rpc:refresh_master_market_stats:{"p_master_id":"m"}',
      'rpc:refresh_item_stats:{"p_item_id":"i"}',
      'rpc:refresh_master_market_stats:{"p_master_id":"m2"}',
    ]
  );
  // A short chunk stops the group and reports what moved so far.
  let n = 0;
  const shortStore = createSupabaseSplitStore(
    recordingClient(() => ({ data: n++ === 0 ? [{ id: 'a', cluster_id: 'new' }] : [] })).client
  );
  assert.equal(await shortStore.moveListings(['a', ...ids.slice(0, 120)], 'old', 'new', 'i'), 1);
  assert.equal(n, 1, 'the second chunk is not written');
  const failing = createSupabaseSplitStore(
    recordingClient(() => ({ error: { message: 'boom' } })).client
  );
  await assert.rejects(failing.moveListings(['a'], 'o', 'n', 'i'), /move listings: .*boom/);
  await assert.rejects(failing.listListingsByIds(['a']), /read products: .*boom/);
});

console.log('split-listings-3073.test.ts passed');
