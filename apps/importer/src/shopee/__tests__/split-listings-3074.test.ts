/**
 * DOS/Rate#3074: split-listings moves listings to the master their title keys to today,
 * only to a master that exists, guarded by the old master, with a snapshot first and the
 * stats of both sides refreshed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSplitSnapshot,
  formatSplitPlan,
  formatSplitRevert,
  parseSplitArgs,
  parseSplitSnapshot,
  planSplit,
  runSplit,
  type SplitListing,
  type SplitMaster,
  type SplitStore,
} from '../jobs/split-listings.js';

const OLD = 'samsung:galaxy-watch8:32gb';
const LTE = 'samsung:galaxy-watch8-lte:32gb';
const BT = 'samsung:galaxy-watch8-bluetooth:32gb';

function master(model_key: string, over: Partial<SplitMaster> = {}): SplitMaster {
  return {
    id: `m-${model_key}`,
    model_key,
    status: 'published',
    item_id: `i-${model_key}`,
    ...over,
  };
}

function listing(id: string, title: string, over: Partial<SplitListing> = {}): SplitListing {
  return {
    id,
    title,
    platform: 'shopee',
    platform_item_id: `p-${id}`,
    cluster_id: `m-${OLD}`,
    item_id: `i-${OLD}`,
    variant_source: 'title',
    ...over,
  };
}

/** Keys by a word in the title, like the normalizer would after the #3026 change. */
const keyOf = (title: string): string =>
  /\blte\b/i.test(title) ? LTE : /bluetooth/i.test(title) ? BT : /nokey/i.test(title) ? '' : OLD;

function fakeStore(masters: SplitMaster[], listings: SplitListing[]) {
  const writes: Array<{ ids: string[]; from: string; to: string; item: string }> = [];
  const refreshed: Array<[string, string | null]> = [];
  const state = listings.map(l => ({ ...l }));
  const store: SplitStore & { raceOn?: string } = {
    async findMasterByKey(key) {
      return masters.find(m => m.model_key === key) ?? null;
    },
    async listListings(masterId) {
      return state.filter(l => l.cluster_id === masterId).map(l => ({ ...l }));
    },
    async moveListings(ids, from, to, item) {
      writes.push({ ids: [...ids], from, to, item });
      let n = 0;
      for (const l of state) {
        if (ids.includes(l.id) && l.cluster_id === from && l.variant_source !== 'manual') {
          if (store.raceOn === l.id) continue;
          l.cluster_id = to;
          l.item_id = item;
          n++;
        }
      }
      return n;
    },
    async refreshStats(masterId, itemId) {
      refreshed.push([masterId, itemId]);
    },
  };
  return { store, writes, refreshed, state };
}

const baseMasters = () => [master(OLD), master(LTE), master(BT)];
const baseListings = () => [
  listing('a', 'Galaxy Watch8 40mm'),
  listing('b', 'Galaxy Watch8 LTE 40mm'),
  listing('c', 'Galaxy Watch8 Bluetooth 44mm'),
  listing('d', 'Galaxy Watch8 LTE 44mm'),
];
const baseArgs = { from: [OLD], allowDraft: false, onlyMovable: false, apply: false } as const;

test('dry run lists id, old master and new master, and writes nothing', async () => {
  const { store, writes } = fakeStore(baseMasters(), baseListings());
  const result = await runSplit(store, keyOf, baseArgs);
  assert.equal(result.dryRun, true);
  assert.equal(result.written, 0);
  assert.equal(writes.length, 0);
  assert.deepEqual(
    result.plan.moves.map(p => [p.listing.id, p.oldMaster.model_key, p.newKey]),
    [
      ['b', OLD, LTE],
      ['c', OLD, BT],
      ['d', OLD, LTE],
    ]
  );
  assert.equal(result.plan.listings.find(p => p.listing.id === 'a')?.verdict, 'stays');
  const text = formatSplitPlan(result.plan);
  assert.match(text, /listings: 4 \(move 3, stays 1, blocked 0\)/);
  assert.match(
    text,
    /move\s+b shopee\/p-b .*from samsung:galaxy-watch8:32gb .*-> samsung:galaxy-watch8-lte:32gb/
  );
});

test('apply moves guarded by the old master and refreshes both sides', async () => {
  const { store, writes, refreshed, state } = fakeStore(baseMasters(), baseListings());
  const snapshots: unknown[] = [];
  const result = await runSplit(
    store,
    keyOf,
    { ...baseArgs, apply: true, expect: 3 },
    {
      writeSnapshot: async snap => {
        snapshots.push(snap);
        assert.equal(writes.length, 0, 'the snapshot comes before the first write');
        return 'snap.json';
      },
    }
  );
  assert.equal(result.written, 3);
  assert.equal(result.snapshotPath, 'snap.json');
  assert.deepEqual(
    writes.map(w => [w.ids.join(','), w.from, w.to, w.item]),
    [
      ['b,d', `m-${OLD}`, `m-${LTE}`, `i-${LTE}`],
      ['c', `m-${OLD}`, `m-${BT}`, `i-${BT}`],
    ]
  );
  assert.deepEqual(
    state.map(l => [l.id, l.cluster_id]),
    [
      ['a', `m-${OLD}`],
      ['b', `m-${LTE}`],
      ['c', `m-${BT}`],
      ['d', `m-${LTE}`],
    ]
  );
  // Old master and Item, and both new masters and Items.
  assert.deepEqual(refreshed.map(([m]) => m).sort(), [`m-${OLD}`, `m-${LTE}`, `m-${BT}`].sort());
  assert.deepEqual(
    new Set(refreshed.map(([, i]) => i)),
    new Set([`i-${OLD}`, `i-${LTE}`, `i-${BT}`])
  );
  const snap = snapshots[0] as ReturnType<typeof buildSplitSnapshot>;
  assert.equal(snap.moves.length, 3);
  assert.equal(snap.moves[0]!.from_cluster_id, `m-${OLD}`);
  assert.equal(snap.moves[0]!.to_item_id, `i-${LTE}`);
});

test('a second apply plans nothing and writes nothing', async () => {
  const { store, writes } = fakeStore(baseMasters(), baseListings());
  const deps = { writeSnapshot: async () => 'snap.json' };
  await runSplit(store, keyOf, { ...baseArgs, apply: true, expect: 3 }, deps);
  const writesBefore = writes.length;
  const again = await runSplit(store, keyOf, { ...baseArgs, apply: true, expect: 0 }, deps);
  assert.equal(again.written, 0);
  assert.equal(again.snapshotPath, undefined);
  assert.equal(writes.length, writesBefore);
});

test('--expect that differs from the plan writes nothing', async () => {
  const { store, writes } = fakeStore(baseMasters(), baseListings());
  await assert.rejects(
    runSplit(
      store,
      keyOf,
      { ...baseArgs, apply: true, expect: 2 },
      { writeSnapshot: async () => 'x' }
    ),
    /--expect 2 does not match the plan \(3 move/
  );
  assert.equal(writes.length, 0);
});

test('a snapshot that cannot be written stops before any write', async () => {
  const { store, writes } = fakeStore(baseMasters(), baseListings());
  await assert.rejects(
    runSplit(
      store,
      keyOf,
      { ...baseArgs, apply: true, expect: 3 },
      {
        writeSnapshot: async () => {
          throw new Error('disk full');
        },
      }
    ),
    /snapshot could not be written, nothing changed: disk full/
  );
  assert.equal(writes.length, 0);
  await assert.rejects(
    runSplit(store, keyOf, { ...baseArgs, apply: true, expect: 3 }),
    /needs a snapshot writer/
  );
});

test('a listing with no master for its key is blocked and never creates one', async () => {
  const { store, writes } = fakeStore([master(OLD), master(BT)], baseListings());
  const plan = await planSplit(store, keyOf, baseArgs);
  assert.deepEqual(
    plan.blocked.map(p => [p.listing.id, p.reason]),
    [
      ['b', `no master holds the key ${LTE}`],
      ['d', `no master holds the key ${LTE}`],
    ]
  );
  await assert.rejects(
    runSplit(
      store,
      keyOf,
      { ...baseArgs, apply: true, expect: 1 },
      { writeSnapshot: async () => 'x' }
    ),
    /2 listing\(s\) blocked, nothing written/
  );
  assert.equal(writes.length, 0);
  // --only-movable moves the one that can go.
  const result = await runSplit(
    store,
    keyOf,
    { ...baseArgs, apply: true, expect: 1, onlyMovable: true },
    { writeSnapshot: async () => 'x' }
  );
  assert.equal(result.written, 1);
});

test('a draft target needs --allow-draft; an archived one never takes a listing', async () => {
  const draft = [master(OLD), master(LTE, { status: 'draft' }), master(BT, { status: 'archived' })];
  const { store } = fakeStore(draft, baseListings());
  const closed = await planSplit(store, keyOf, baseArgs);
  assert.match(closed.blocked.find(p => p.listing.id === 'b')!.reason!, /is draft, not published/);
  assert.match(closed.blocked.find(p => p.listing.id === 'c')!.reason!, /is archived/);
  const open = await planSplit(store, keyOf, { ...baseArgs, allowDraft: true });
  assert.deepEqual(
    open.moves.map(p => p.listing.id),
    ['b', 'd']
  );
  assert.match(open.blocked.find(p => p.listing.id === 'c')!.reason!, /is archived/);
});

test('a target without an Item blocks', async () => {
  const { store } = fakeStore(
    [master(OLD), master(LTE, { item_id: null }), master(BT)],
    baseListings()
  );
  const plan = await planSplit(store, keyOf, baseArgs);
  assert.match(plan.blocked.find(p => p.listing.id === 'b')!.reason!, /has no Item/);
});

test('a manual listing and a title with no key never move', async () => {
  const listings = [
    listing('m1', 'Galaxy Watch8 LTE', { variant_source: 'manual' }),
    listing('k1', 'nokey title'),
    listing('e1', ''),
    listing('ok', 'Galaxy Watch8 LTE'),
  ];
  const { store } = fakeStore(baseMasters(), listings);
  const plan = await planSplit(store, keyOf, baseArgs);
  assert.deepEqual(
    plan.moves.map(p => p.listing.id),
    ['ok']
  );
  assert.deepEqual(
    plan.blocked.map(p => [p.listing.id, p.reason]),
    [
      ['m1', 'variant_source is manual: never moved'],
      ['k1', 'the title gives no usable key'],
      ['e1', 'the title gives no usable key'],
    ]
  );
  const throwing = await planSplit(
    store,
    () => {
      throw new Error('boom');
    },
    baseArgs
  );
  assert.equal(throwing.blocked.length, 4);
});

test('a listing that moved since the plan is left alone and the run stops', async () => {
  const { store, state, refreshed } = fakeStore(baseMasters(), baseListings());
  store.raceOn = 'd';
  await assert.rejects(
    runSplit(
      store,
      keyOf,
      { ...baseArgs, apply: true, expect: 3 },
      { writeSnapshot: async () => 'snap.json' }
    ),
    /moved 1 of 2 listing\(s\): the rows changed after the plan; re-run to re-plan \(snapshot snap.json\)/
  );
  assert.equal(state.find(l => l.id === 'd')!.cluster_id, `m-${OLD}`);
  assert.ok(refreshed.length > 0, 'what did move is still refreshed');
});

test('--listing narrows the plan and rejects an id that is not on the old masters', async () => {
  const { store } = fakeStore(baseMasters(), baseListings());
  const plan = await planSplit(store, keyOf, { ...baseArgs, listings: ['c'] });
  assert.deepEqual(
    plan.listings.map(p => p.listing.id),
    ['c']
  );
  await assert.rejects(
    planSplit(store, keyOf, { ...baseArgs, listings: ['zzz'] }),
    /listing zzz is not on any of the --from masters/
  );
  await assert.rejects(
    planSplit(store, keyOf, { ...baseArgs, from: ['a:b:c'] }),
    /no master holds the old key/
  );
});

test('arguments: dry run by default, apply needs expect, revert stands alone', () => {
  assert.deepEqual(parseSplitArgs(['--from', OLD]), {
    from: [OLD],
    allowDraft: false,
    onlyMovable: false,
    apply: false,
  });
  assert.throws(() => parseSplitArgs([]), /--from .* is required/);
  assert.throws(() => parseSplitArgs(['--from', OLD, '--apply']), /--apply needs --expect/);
  assert.throws(() => parseSplitArgs(['--from', OLD, '--expect', '2x', '--apply']), /whole number/);
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--snapshot-dir', 'd']),
    /only goes with --apply/
  );
  assert.throws(() => parseSplitArgs(['--from', OLD, '--only-movable']), /only goes with --apply/);
  assert.throws(() => parseSplitArgs(['--from', 'Bad Key']), /malformed key/);
  assert.throws(() => parseSplitArgs(['--from', OLD, '--from', OLD]), /repeated/);
  assert.throws(() => parseSplitArgs(['--from', `${OLD},${OLD}`]), /repeats a value/);
  assert.throws(() => parseSplitArgs(['--from', OLD, '--listing', 'a b']), /malformed id/);
  assert.throws(() => parseSplitArgs(['--bogus']), /unknown or malformed/);
  assert.throws(() => parseSplitArgs(['--revert', 's.json', '--apply']), /on its own/);
  assert.equal(parseSplitArgs(['--revert', 's.json']).revert, 's.json');
  const full = parseSplitArgs([
    '--from',
    OLD,
    '--listing',
    'a,b',
    '--allow-draft',
    '--apply',
    '--expect',
    '2',
    '--only-movable',
    '--snapshot-dir',
    'snaps',
  ]);
  assert.deepEqual(full.listings, ['a', 'b']);
  assert.equal(full.expect, 2);
  assert.equal(full.snapshotDir, 'snaps');
});

test('the snapshot round-trips and prints a reverse plan', async () => {
  const { store } = fakeStore(baseMasters(), baseListings());
  const plan = await planSplit(store, keyOf, baseArgs);
  const snap = buildSplitSnapshot(plan, new Date('2026-12-07T00:00:00Z'));
  const back = parseSplitSnapshot(JSON.parse(JSON.stringify(snap)));
  assert.deepEqual(back, snap);
  const text = formatSplitRevert(back);
  assert.match(text, /3 listing\(s\) would go back \(nothing written\)/);
  assert.match(text, /b: samsung:galaxy-watch8-lte:32gb .* -> samsung:galaxy-watch8:32gb/);
  assert.throws(() => parseSplitSnapshot({ version: 2 }), /version is not 1/);
  assert.throws(() => parseSplitSnapshot(null), /not an object/);
  assert.throws(
    () => parseSplitSnapshot({ version: 1, createdAt: 'x', moves: [{}] }),
    /listing_id/
  );
});

console.log('split-listings-3074.test.ts passed');
