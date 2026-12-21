/**
 * DOS/Rate#4564: tests for optional --expect-creates (split-listings) and shared deterministic
 * --plan-hash guards (strip-locale-url-prefix, clear-zero-count-stars,
 * rewrite-cellphones-image-path).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImageProbe } from '../image-probe.js';
import {
  clearStarsPlanHash,
  clearZeroCountStarsWith,
  parseClearStarsArgs,
  planClearStars,
  type SnapshotWriter as StarsSnapshotWriter,
  type StarPlan,
} from '../jobs/clear-zero-count-stars.js';
import {
  buildSnapshot as buildRewriteSnapshot,
  parseRewriteArgs,
  pgTextArrayLiteral,
  planRewrite,
  rewriteCellphonesImagePathWith,
  rewritePlanHash,
  type RewritePlan,
  type SnapshotWriter as RewriteSnapshotWriter,
} from '../jobs/rewrite-cellphones-image-path.js';
import {
  formatSplitPlan,
  parseSplitArgs,
  planSplit,
  runSplit,
  type NewMasterRow,
  type SplitArgs,
  type SplitListing,
  type SplitMaster,
  type SplitSeed,
  type SplitStore,
} from '../jobs/split-listings.js';
import {
  buildStripSnapshot,
  formatRevertPlan,
  formatStripPlan,
  parseStripArgs,
  planRevert,
  planStrip,
  runRevert,
  runStrip,
  stripPlanHash,
  stripRevertPlanHash,
  type StripPlan,
  type StripStore,
  type UrlTable,
} from '../jobs/strip-locale-url-prefix.js';
import {
  assertPlanHashMatch,
  computePlanHash,
  MAX_PLAN_HASH_LENGTH,
  MIN_PLAN_HASH_LENGTH,
  parsePlanHash,
  planHashMatches,
} from '../plan-hash.js';
import type { RateSupabaseClient } from '../types.js';

/* ------------------------------------------------------------------------------------------ */
/* Shared plan-hash helper                                                                    */
/* ------------------------------------------------------------------------------------------ */

test('plan-hash: parsePlanHash enforces 16..64 lowercase hex characters strictly', () => {
  const hex16 = '0123456789abcdef';
  const hex32 = hex16.repeat(2);
  const hex64 = hex16.repeat(4);
  assert.equal(parsePlanHash(hex16), hex16);
  assert.equal(parsePlanHash(hex32), hex32);
  assert.equal(parsePlanHash(hex64), hex64);
  assert.equal(MIN_PLAN_HASH_LENGTH, 16);
  assert.equal(MAX_PLAN_HASH_LENGTH, 64);

  for (const bad of [
    '',
    'abc',
    hex16.slice(0, 15),
    `${hex64}a`,
    hex16.toUpperCase(),
    `0x${hex16}`,
    'g'.repeat(16),
    ` ${hex16}`,
    `${hex16} `,
    `${hex16}\n`,
    null,
    undefined,
    1234567890123456,
    {},
  ]) {
    assert.throws(
      () => parsePlanHash(bad),
      /--plan-hash needs 16 to 64 lowercase hex characters/,
      `expected reject for ${String(bad)}`
    );
  }
});

test('plan-hash: computePlanHash is order-invariant and sensitive to scope, id, action, value', () => {
  const a = { id: 'table:1', action: 'update', value: { b: 2, a: 1, list: ['x', 'y'] } };
  const b = { id: 'table:2', action: 'update', value: { a: 3, b: 4, list: ['z'] } };

  const h1 = computePlanHash('job:apply', [a, b]);
  const h2 = computePlanHash('job:apply', [
    b,
    { id: 'table:1', action: 'update', value: { a: 1, list: ['x', 'y'], b: 2 } },
  ]);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(h1, h2, 'row order and object key order must not change digest');

  // Sensitivity to scope, id, action, value, and array order inside value.
  assert.notEqual(h1, computePlanHash('job:revert', [a, b]));
  assert.notEqual(h1, computePlanHash('job:apply', [{ ...a, id: 'table:9' }, b]));
  assert.notEqual(h1, computePlanHash('job:apply', [{ ...a, action: 'delete' }, b]));
  assert.notEqual(
    h1,
    computePlanHash('job:apply', [{ ...a, value: { a: 1, b: 2, list: ['y', 'x'] } }, b])
  );
  assert.notEqual(h1, computePlanHash('job:apply', [a]));

  // Delimiter collision resistance.
  assert.notEqual(
    computePlanHash('job:apply', [{ id: 'a:b', action: 'c', value: 'd' }]),
    computePlanHash('job:apply', [{ id: 'a', action: 'b:c', value: 'd' }])
  );

  // Hostile values rejected cleanly.
  assert.throws(
    () => computePlanHash('job:apply', [{ id: '1', action: 'a', value: Number.NaN }]),
    /non-finite/
  );
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.throws(
    () => computePlanHash('job:apply', [{ id: '1', action: 'a', value: circular }]),
    /circular/
  );
});

test('plan-hash: planHashMatches and assertPlanHashMatch support exact, prefix, and omitted', () => {
  const actual = computePlanHash('job:apply', [{ id: '1', action: 'a', value: 'v' }]);
  assert.equal(planHashMatches(actual, actual), true);
  assert.equal(planHashMatches(actual.slice(0, 16), actual), true);
  assert.equal(planHashMatches(actual.slice(0, 24), actual), true);

  const flipped = `${actual[0] === '0' ? '1' : '0'}${actual.slice(1)}`;
  assert.equal(planHashMatches(flipped, actual), false);
  assert.equal(planHashMatches(flipped.slice(0, 16), actual), false);

  assert.doesNotThrow(() => assertPlanHashMatch(undefined, actual));
  assert.doesNotThrow(() => assertPlanHashMatch(actual, actual));
  assert.doesNotThrow(() => assertPlanHashMatch(actual.slice(0, 16), actual));
  assert.throws(
    () => assertPlanHashMatch(flipped.slice(0, 16), actual),
    /--plan-hash .* does not match the plan .*: nothing written/
  );
  assert.throws(() => assertPlanHashMatch('short', actual), /16 to 64 lowercase hex/);
});

/* ------------------------------------------------------------------------------------------ */
/* split-listings: --expect-creates                                                           */
/* ------------------------------------------------------------------------------------------ */

const OLD_KEY = 'apple:macbook-air-m5-13:1024gb';
const NEW24 = 'apple:macbook-air-m5-13-24gb-ram:1024gb';
const NEW32 = 'apple:macbook-air-m5-13-32gb-ram:1024gb';

const splitOldMaster: SplitMaster = {
  id: 'm-old',
  model_key: OLD_KEY,
  slug: 'apple-macbook-air-m5-13-inch-1024gb',
  status: 'published',
  item_id: 'i-old',
  category_id: 'cat-laptops',
  entity_type: 'product',
};

const splitSeedFor = (key: string): SplitSeed => ({
  model_key: key,
  brand: 'Apple',
  model: `MacBook ${key.split(':')[1]}`,
  variant_name: '1TB',
  name: `Apple MacBook ${key.split(':')[1]} 1TB`,
  slug: `slug-${key.split(':')[1]}-1tb`,
  ram_gb: 24,
  storage_gb: 1024,
  screen_size_inch: 13,
  battery_mah: null,
  has_5g: false,
  specifications: { hardware: { ram_gb: 24 } },
  key_specs: { ram: '24GB' },
});

function makeSplitFixture(masters: SplitMaster[] = [splitOldMaster]) {
  const listings: SplitListing[] = [
    {
      id: 'l1',
      title: `${NEW24} l1`,
      platform: 'shopee',
      merchant_id: 'mer-1',
      category_id: 'cat-laptops',
      price_current: 30_000_000,
      cluster_id: 'm-old',
      item_id: 'i-old',
      variant_source: 'title',
    },
    {
      id: 'l2',
      title: `${NEW24} l2`,
      platform: 'shopee',
      merchant_id: 'mer-1',
      category_id: 'cat-laptops',
      price_current: 31_000_000,
      cluster_id: 'm-old',
      item_id: 'i-old',
      variant_source: 'title',
    },
    {
      id: 'l3',
      title: `${NEW32} l3`,
      platform: 'shopee',
      merchant_id: 'mer-1',
      category_id: 'cat-laptops',
      price_current: 35_000_000,
      cluster_id: 'm-old',
      item_id: 'i-old',
      variant_source: 'title',
    },
  ];
  const state = listings.map(l => ({ ...l }));
  const currentMasters = [...masters];
  const created: NewMasterRow[] = [];
  const movesWritten: string[] = [];
  const refreshed: string[] = [];

  const store: SplitStore = {
    async findMasterByKey(key) {
      return currentMasters.find(m => m.model_key === key) ?? null;
    },
    async listListingsByIds(ids) {
      return state.filter(l => ids.includes(l.id)).map(l => ({ ...l }));
    },
    async listListings(id, limit) {
      return state.filter(l => l.cluster_id === id).slice(0, limit + 1);
    },
    async merchantNames(ids) {
      return new Map(ids.map(id => [id, `Shop ${id}`]));
    },
    async moveListings(ids, from, to, item) {
      movesWritten.push(`${ids.join('+')}->${to}`);
      let n = 0;
      for (const l of state) {
        if (ids.includes(l.id) && l.cluster_id === from) {
          l.cluster_id = to;
          l.item_id = item;
          n += 1;
        }
      }
      return n;
    },
    async refreshStats(masterId) {
      refreshed.push(masterId);
    },
    async categorySlug() {
      return 'laptops';
    },
    async findItemByKey() {
      return null;
    },
    async itemHasPublishedMaster() {
      return true;
    },
    async findMasterBySlug(slug) {
      return currentMasters.find(m => m.slug === slug) ?? null;
    },
    async createMaster(row) {
      created.push(row);
      const m: SplitMaster = {
        id: row.id,
        model_key: row.seed.model_key,
        slug: row.seed.slug,
        status: 'draft',
        item_id: `i-new-${row.id}`,
        category_id: row.category_id,
        entity_type: row.entity_type,
      };
      currentMasters.push(m);
      return m;
    },
  };

  let seq = 0;
  const seedOf = (title: string): SplitSeed | null => {
    const key = title.split(' ')[0] ?? '';
    return key.startsWith('apple:') ? splitSeedFor(key) : null;
  };
  const keyOf = (title: string): string => {
    const key = title.split(' ')[0] ?? '';
    return key.startsWith('apple:') ? key : '';
  };
  const moves = [
    { listingId: 'l1', newKey: NEW24 },
    { listingId: 'l2', newKey: NEW24 },
    { listingId: 'l3', newKey: NEW32 },
  ];

  return {
    store,
    created,
    movesWritten,
    refreshed,
    keyOf,
    deps: { seedOf, newId: () => `new-${++seq}` },
    moves,
  };
}

test('split-listings: parseSplitArgs validates --expect-creates strictly', () => {
  const withCreates = parseSplitArgs([
    '--from',
    OLD_KEY,
    '--moves',
    `l1=${NEW24}`,
    '--create-targets',
    '--apply',
    '--expect',
    '1',
    '--expect-creates',
    '1',
  ]);
  assert.equal(withCreates.expectCreates, 1);

  const zeroCreates = parseSplitArgs([
    '--from',
    OLD_KEY,
    '--moves',
    `l1=${NEW24}`,
    '--apply',
    '--expect',
    '1',
    '--expect-creates',
    '0',
  ]);
  assert.equal(zeroCreates.expectCreates, 0);

  // Backward-compatible when omitted.
  const omitted = parseSplitArgs([
    '--from',
    OLD_KEY,
    '--moves',
    `l1=${NEW24}`,
    '--apply',
    '--expect',
    '1',
  ]);
  assert.equal(omitted.expectCreates, undefined);

  const baseApply = ['--from', OLD_KEY, '--moves', `l1=${NEW24}`, '--apply', '--expect', '1'];
  for (const bad of [
    [...baseApply, '--expect-creates'],
    [...baseApply, '--expect-creates', 'abc'],
    [...baseApply, '--expect-creates', '-1'],
    [...baseApply, '--expect-creates', '1.5'],
    [...baseApply, '--expect-creates', ''],
    [...baseApply, '--expect-creates', ' '],
    [...baseApply, '--expect-creates', ' 1 '],
    [...baseApply, '--expect-creates', '-0'],
    [...baseApply, '--expect-creates', '9007199254740992'],
    [...baseApply, '--expect-creates=1'],
    [...baseApply, '--expect-creates', '1', '--expect-creates', '1'],
    ['--from', OLD_KEY, '--moves', `l1=${NEW24}`, '--expect-creates', '0'],
    ['--from', OLD_KEY, '--suggest', '--expect-creates', '0'],
    ['--revert', 'snap.json', '--expect-creates', '0'],
  ]) {
    assert.throws(() => parseSplitArgs(bad), bad.join(' '));
  }
});

test('split-listings: dry run prints expect_creates=<n> and --expect-creates guards apply', async () => {
  // Dry run prints expect_creates=2 when two new draft masters are planned.
  const f1 = makeSplitFixture();
  const plan1 = await planSplit(
    f1.store,
    f1.keyOf,
    { from: OLD_KEY, moves: f1.moves, suggest: false, createTargets: true },
    f1.deps
  );
  assert.match(formatSplitPlan(plan1), /^expect_creates=2$/m);

  // Dry run prints expect_creates=0 when all targets already exist.
  const existing24: SplitMaster = { ...splitOldMaster, id: 'm-24', model_key: NEW24, slug: 's24' };
  const existing32: SplitMaster = { ...splitOldMaster, id: 'm-32', model_key: NEW32, slug: 's32' };
  const f0 = makeSplitFixture([splitOldMaster, existing24, existing32]);
  const plan0 = await planSplit(
    f0.store,
    f0.keyOf,
    { from: OLD_KEY, moves: f0.moves, suggest: false, createTargets: true },
    f0.deps
  );
  assert.match(formatSplitPlan(plan0), /^expect_creates=0$/m);

  // Mismatch (e.g. target disappeared before apply): aborts before snapshot or any write.
  const fMismatch = makeSplitFixture([splitOldMaster, existing24]);
  let snapCount = 0;
  await assert.rejects(
    runSplit(
      fMismatch.store,
      fMismatch.keyOf,
      {
        from: OLD_KEY,
        moves: fMismatch.moves,
        suggest: false,
        createTargets: true,
        apply: true,
        expect: 3,
        expectCreates: 0,
      },
      {
        ...fMismatch.deps,
        writeSnapshot: async () => {
          snapCount += 1;
          return 'snap.json';
        },
      }
    ),
    /--expect-creates 0 does not match the plan \(1 create\(s\)\): nothing written/
  );
  assert.equal(snapCount, 0);
  assert.equal(fMismatch.created.length, 0);
  assert.equal(fMismatch.movesWritten.length, 0);
  assert.equal(fMismatch.refreshed.length, 0);

  // Malformed programmatic expectCreates fails closed before any write.
  for (const bad of [-1, 1.5, Number.NaN, -0, '1' as unknown as number]) {
    await assert.rejects(
      runSplit(
        fMismatch.store,
        fMismatch.keyOf,
        {
          from: OLD_KEY,
          moves: fMismatch.moves,
          suggest: false,
          createTargets: true,
          apply: true,
          expect: 3,
          expectCreates: bad,
        } as SplitArgs,
        {
          ...fMismatch.deps,
          writeSnapshot: async () => {
            snapCount += 1;
            return 'snap.json';
          },
        }
      ),
      /--expect-creates needs a whole number/
    );
  }
  assert.equal(snapCount, 0);
  assert.equal(fMismatch.created.length, 0);
  assert.equal(fMismatch.movesWritten.length, 0);

  // Exact match proceeds cleanly.
  const okResult = await runSplit(
    fMismatch.store,
    fMismatch.keyOf,
    {
      from: OLD_KEY,
      moves: fMismatch.moves,
      suggest: false,
      createTargets: true,
      apply: true,
      expect: 3,
      expectCreates: 1,
    },
    {
      ...fMismatch.deps,
      writeSnapshot: async () => {
        snapCount += 1;
        return 'snap.json';
      },
    }
  );
  assert.equal(snapCount, 1);
  assert.equal(okResult.written, 3);
  assert.equal(okResult.createdMasters?.length, 1);
  assert.equal(fMismatch.created.length, 1);

  // Omitted --expect-creates remains 100% backward-compatible.
  const fCompat = makeSplitFixture();
  const compatResult = await runSplit(
    fCompat.store,
    fCompat.keyOf,
    {
      from: OLD_KEY,
      moves: fCompat.moves,
      suggest: false,
      createTargets: true,
      apply: true,
      expect: 3,
    },
    {
      ...fCompat.deps,
      writeSnapshot: async () => 'snap.json',
    }
  );
  assert.equal(compatResult.written, 3);
  assert.equal(compatResult.createdMasters?.length, 2);
});

/* ------------------------------------------------------------------------------------------ */
/* strip-locale-url-prefix: --plan-hash                                                       */
/* ------------------------------------------------------------------------------------------ */

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ownUrl = (p: string) => `https://rate.vn${p}`;

function makeStripStore(rows: Record<UrlTable, Array<{ id: string; url: string }>>) {
  const tables: Record<UrlTable, Array<{ id: string; url: string }>> = {
    expert_citations: rows.expert_citations.map(r => ({ ...r })),
    item_relations: rows.item_relations.map(r => ({ ...r })),
  };
  const updates: string[] = [];
  const store: StripStore = {
    async listCandidateRows(target) {
      return tables[target.table]
        .filter(r => /rate\.vn/i.test(r.url))
        .map(r => ({ table: target.table, id: r.id, url: r.url }));
    },
    async findIdByUrl(target, url) {
      return tables[target.table].find(r => r.url === url)?.id ?? null;
    },
    async readUrl(target, id) {
      return tables[target.table].find(r => r.id === id)?.url ?? null;
    },
    async updateUrl(target, id, oldUrl, newUrl) {
      const row = tables[target.table].find(r => r.id === id);
      if (!row || row.url !== oldUrl) return false;
      row.url = newUrl;
      updates.push(`${target.table}:${id}`);
      return true;
    },
  };
  return { store, tables, updates };
}

test('strip-locale-url-prefix: parseStripArgs validates --plan-hash strictly', () => {
  const h = '0123456789abcdef';
  assert.deepEqual(parseStripArgs(['--apply', '--expect', '2', '--plan-hash', h]), {
    apply: true,
    expect: 2,
    planHash: h,
  });
  assert.deepEqual(
    parseStripArgs(['--revert', 's.json', '--apply', '--expect', '2', '--plan-hash', h]),
    {
      apply: true,
      expect: 2,
      planHash: h,
      revert: 's.json',
    }
  );
  assert.equal(parseStripArgs(['--apply', '--expect', '2']).planHash, undefined);

  for (const bad of [
    ['--plan-hash', h],
    ['--apply', '--expect', '2', '--plan-hash'],
    ['--apply', '--expect', '2', '--plan-hash', 'short'],
    ['--apply', '--expect', '2', '--plan-hash', h.toUpperCase()],
    ['--apply', '--expect', '2', '--plan-hash', 'z'.repeat(16)],
    ['--apply', '--expect', '2', `--plan-hash=${h}`],
    ['--apply', '--expect', '2', '--plan-hash', h, '--plan-hash', h],
  ]) {
    assert.throws(() => parseStripArgs(bad), bad.join(' '));
  }
});

test('strip-locale-url-prefix: plan_hash determinism, dry-run output, match, mismatch, and revert', async () => {
  const rowsA = {
    expert_citations: [{ id: UUID(1), url: ownUrl('/vi/phones/a') }],
    item_relations: [
      { id: UUID(11), url: ownUrl('/vi/chains/starbucks') },
      { id: UUID(12), url: ownUrl('/en/chains/highlands') },
    ],
  };
  const rowsAReversed = {
    expert_citations: [{ id: UUID(1), url: ownUrl('/vi/phones/a') }],
    item_relations: [...rowsA.item_relations].reverse(),
  };

  const planA = await planStrip(makeStripStore(rowsA).store);
  const planAReversed = await planStrip(makeStripStore(rowsAReversed).store);
  const hashA = stripPlanHash(planA);
  assert.match(hashA, /^[0-9a-f]{64}$/);
  assert.equal(hashA, stripPlanHash(planAReversed), 'input row order must not affect plan_hash');
  assert.match(formatStripPlan(planA), new RegExp(`^plan_hash=${hashA}$`, 'm'));

  // Same row count (3), different row set -> different plan_hash.
  const rowsDrifted = {
    expert_citations: [{ id: UUID(1), url: ownUrl('/vi/phones/a') }],
    item_relations: [
      { id: UUID(11), url: ownUrl('/vi/chains/starbucks') },
      { id: UUID(99), url: ownUrl('/en/chains/highlands') },
    ],
  };
  const drifted = makeStripStore(rowsDrifted);
  let snapshots = 0;
  await assert.rejects(
    runStrip(
      drifted.store,
      { apply: true, expect: 3, planHash: hashA.slice(0, 16) },
      {
        writeSnapshot: async () => {
          snapshots += 1;
          return 'snap.json';
        },
      }
    ),
    /--plan-hash .* does not match the plan .*: nothing written/
  );
  assert.equal(snapshots, 0);
  assert.equal(drifted.updates.length, 0);

  // Malformed programmatic planHash fails closed before any write.
  await assert.rejects(
    runStrip(
      drifted.store,
      { apply: true, expect: 3, planHash: 'not-hex' },
      { writeSnapshot: async () => 'snap.json' }
    ),
    /16 to 64 lowercase hex/
  );
  assert.equal(drifted.updates.length, 0);

  // Prefix match proceeds cleanly and writes.
  const live = makeStripStore(rowsA);
  const res = await runStrip(
    live.store,
    { apply: true, expect: 3, planHash: hashA.slice(0, 16) },
    {
      writeSnapshot: async () => {
        snapshots += 1;
        return 'snap.json';
      },
    }
  );
  assert.equal(res.written, 3);
  assert.equal(snapshots, 1);

  // Revert also prints plan_hash and enforces --plan-hash.
  const snap = buildStripSnapshot(planA);
  const revertPlan = await planRevert(live.store, snap);
  const revertHash = stripRevertPlanHash(revertPlan);
  assert.notEqual(revertHash, hashA);
  assert.match(formatRevertPlan(revertPlan), new RegExp(`^plan_hash=${revertHash}$`, 'm'));

  await assert.rejects(
    runRevert(live.store, snap, { apply: true, expect: 3, planHash: hashA }),
    /--plan-hash .* does not match the plan .*: nothing written/
  );
  assert.equal(live.updates.length, 3, 'failed revert wrote nothing');

  const reverted = await runRevert(live.store, snap, {
    apply: true,
    expect: 3,
    planHash: revertHash.slice(0, 20),
  });
  assert.equal(reverted.written, 3);

  // Omitted --plan-hash remains backward-compatible.
  const compat = makeStripStore(rowsA);
  const compatRes = await runStrip(
    compat.store,
    { apply: true, expect: 3 },
    { writeSnapshot: async () => 'snap.json' }
  );
  assert.equal(compatRes.written, 3);

  // Direct mutation of a plan's newUrl changes stripPlanHash.
  const tampered: StripPlan = {
    ...planA,
    changes: planA.changes.map((r, i) => (i === 0 ? { ...r, newUrl: ownUrl('/phones/other') } : r)),
  };
  assert.notEqual(stripPlanHash(tampered), hashA);
});

/* ------------------------------------------------------------------------------------------ */
/* clear-zero-count-stars: --plan-hash                                                        */
/* ------------------------------------------------------------------------------------------ */

function makeStarsClient(products: Array<Record<string, unknown>>) {
  const rows = products.map(r => ({ ...r }));
  const writes: string[] = [];
  const rpcs: string[] = [];
  const client = {
    rpc(name: string, params: Record<string, string>) {
      rpcs.push(`${name}(${Object.values(params).join(',')})`);
      return Promise.resolve({ data: null, error: null });
    },
    from(table: 'products' | 'items') {
      const source = table === 'products' ? rows : [];
      const eq: Array<[string, unknown]> = [];
      const gt: Array<[string, number]> = [];
      let updateValues: Record<string, unknown> | null = null;
      let limit = Infinity;
      const matching = () =>
        source
          .filter(r => eq.every(([c, v]) => String(r[c]) === String(v)))
          .filter(r => gt.every(([c, v]) => Number(r[c]) > v));
      const builder = {
        select() {
          if (updateValues === null) return builder;
          const hit = matching();
          for (const r of hit) Object.assign(r, updateValues);
          writes.push(`${table}:${hit.map(r => String(r.id)).join(',')}`);
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null });
        },
        in() {
          return builder;
        },
        update(values: Record<string, unknown>) {
          updateValues = values;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
        gt(c: string, v: number) {
          gt.push([c, v]);
          return builder;
        },
        order() {
          return builder;
        },
        limit(n: number) {
          limit = n;
          return builder;
        },
        then(onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void) {
          return Promise.resolve({
            data: matching()
              .slice(0, limit)
              .map(r => ({ ...r })),
            error: null,
          }).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes, rpcs };
}

test('clear-zero-count-stars: parseClearStarsArgs validates --plan-hash strictly', () => {
  const h = 'fedcba9876543210';
  assert.deepEqual(parseClearStarsArgs(['--apply', '--expect', '2', '--plan-hash', h]), {
    apply: true,
    expect: 2,
    planHash: h,
  });
  assert.equal(parseClearStarsArgs(['--apply', '--expect', '2']).planHash, undefined);

  for (const bad of [
    ['--plan-hash', h],
    ['--apply', '--expect', '2', '--plan-hash'],
    ['--apply', '--expect', '2', '--plan-hash', 'abc'],
    ['--apply', '--expect', '2', '--plan-hash', h.toUpperCase()],
    ['--apply', '--expect', '2', `--plan-hash=${h}`],
    ['--apply', '--expect', '2', '--plan-hash', h, '--plan-hash', h],
  ]) {
    assert.throws(() => parseClearStarsArgs(bad), bad.join(' '));
  }
});

test('clear-zero-count-stars: plan_hash determinism, dry-run log, match, mismatch, and omitted', async () => {
  const products = [
    {
      id: UUID(1),
      origin: 'crawl',
      rating_star: '5.00',
      rating_count: 0,
      cluster_id: UUID(101),
      item_id: UUID(201),
    },
    {
      id: UUID(2),
      origin: 'crawl',
      rating_star: '4.50',
      rating_count: 0,
      cluster_id: UUID(102),
      item_id: UUID(202),
    },
  ];
  const plan = await planClearStars(makeStarsClient(products).client);
  const hash = clearStarsPlanHash(plan);
  assert.match(hash, /^[0-9a-f]{64}$/);

  // Row ordering invariance.
  const reversedPlan: StarPlan = { ...plan, listings: [...plan.listings].reverse() };
  assert.equal(clearStarsPlanHash(reversedPlan), hash);

  // Sensitivity to star value or target id.
  assert.notEqual(
    clearStarsPlanHash({
      ...plan,
      listings: plan.listings.map((l, i) => (i === 0 ? { ...l, star: '3.00' } : l)),
    }),
    hash
  );
  assert.notEqual(
    clearStarsPlanHash({
      ...plan,
      listings: plan.listings.map((l, i) => (i === 0 ? { ...l, id: UUID(99) } : l)),
    }),
    hash
  );

  // Dry run logs plan_hash=<digest>.
  const logged: string[] = [];
  const origLog = console.log;
  console.log = (...items: unknown[]) => {
    logged.push(items.map(String).join(' '));
  };
  try {
    await clearZeroCountStarsWith(makeStarsClient(products).client, { apply: false }, async () => {
      throw new Error('dry run must not write snapshot');
    });
  } finally {
    console.log = origLog;
  }
  assert.ok(
    logged.some(line => line.includes(`plan_hash=${hash}`)),
    'dry run must emit plan_hash=<digest>'
  );

  // Mismatch (same count = 2, different listing id) aborts before snapshot, update, or RPC.
  const driftedProducts = [products[0]!, { ...products[1]!, id: UUID(99) }];
  const drifted = makeStarsClient(driftedProducts);
  let snapshots = 0;
  const writer: StarsSnapshotWriter = async () => {
    snapshots += 1;
    return 'snap.json';
  };
  await assert.rejects(
    clearZeroCountStarsWith(
      drifted.client,
      { apply: true, expect: 2, planHash: hash.slice(0, 16) },
      writer
    ),
    /--plan-hash .* does not match the plan .*: nothing written/
  );
  assert.equal(snapshots, 0);
  assert.equal(drifted.writes.length, 0);
  assert.equal(drifted.rpcs.length, 0);

  // Malformed programmatic planHash fails closed before any write.
  await assert.rejects(
    clearZeroCountStarsWith(drifted.client, { apply: true, expect: 2, planHash: 'BAD' }, writer),
    /16 to 64 lowercase hex/
  );
  assert.equal(snapshots, 0);
  assert.equal(drifted.writes.length, 0);

  // Exact/prefix match succeeds.
  const live = makeStarsClient(products);
  const ok = await clearZeroCountStarsWith(
    live.client,
    { apply: true, expect: 2, planHash: hash.slice(0, 16) },
    writer
  );
  assert.equal(ok.written, 2);
  assert.equal(snapshots, 1);

  // Omitted --plan-hash remains backward-compatible.
  const compat = makeStarsClient(products);
  const compatOk = await clearZeroCountStarsWith(compat.client, { apply: true, expect: 2 }, writer);
  assert.equal(compatOk.written, 2);
});

/* ------------------------------------------------------------------------------------------ */
/* rewrite-cellphones-image-path: --plan-hash                                                 */
/* ------------------------------------------------------------------------------------------ */

const CDN = 'https://cdn2.cellphones.com.vn';
const deadImg = (f: string) => `${CDN}/media/catalog/product/${f}`;
const liveImg = (f: string) => `${CDN}/x/media/catalog/product/${f}`;

const rewriteProbe: ImageProbe = async url =>
  url.includes('/x/media/catalog/') ? { verdict: 'ok' } : { verdict: 'dead', reason: 'http 404' };

function makeRewriteClient(tables: {
  master_products: Array<Record<string, unknown>>;
  items: Array<Record<string, unknown>>;
  products: Array<Record<string, unknown>>;
}) {
  const copy = {
    master_products: tables.master_products.map(r => ({ ...r })),
    items: tables.items.map(r => ({ ...r })),
    products: tables.products.map(r => ({ ...r })),
  };
  const writes: string[] = [];
  const client = {
    from(table: 'master_products' | 'items' | 'products') {
      const rows = copy[table];
      const eq: Array<[string, unknown]> = [];
      let inFilter: [string, unknown[]] | null = null;
      let range: [number, number] | null = null;
      let updateValues: Record<string, unknown> | null = null;
      const matches = (r: Record<string, unknown>, [c, v]: [string, unknown]) => {
        const cur = r[c];
        return Array.isArray(cur) ? pgTextArrayLiteral(cur as string[]) === v : cur === v;
      };
      const matching = () =>
        rows
          .filter(r => eq.every(cond => matches(r, cond)))
          .filter(r => !inFilter || inFilter[1].includes(r[inFilter[0]]));
      const builder = {
        select() {
          if (updateValues === null) return builder;
          const hit = matching();
          for (const r of hit) Object.assign(r, updateValues);
          if (hit.length > 0) writes.push(`${table}:${String(hit[0]!.id)}`);
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null });
        },
        order() {
          return builder;
        },
        range(from: number, to: number) {
          range = [from, to];
          return builder;
        },
        in(c: string, v: unknown[]) {
          inFilter = [c, v];
          return builder;
        },
        update(values: Record<string, unknown>) {
          updateValues = values;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
        then(resolve: (v: unknown) => void) {
          const hit = matching().map(r => ({ ...r }));
          resolve({ data: range ? hit.slice(range[0], range[1] + 1) : hit, error: null });
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes, copy };
}

test('rewrite-cellphones-image-path: parseRewriteArgs validates --plan-hash strictly', () => {
  const h = 'abcdef0123456789';
  assert.deepEqual(parseRewriteArgs(['--apply', '--expect', '2', '--plan-hash', h]), {
    apply: true,
    expect: 2,
    planHash: h,
  });
  assert.deepEqual(
    parseRewriteArgs(['--revert', 's.json', '--apply', '--expect', '2', '--plan-hash', h]),
    {
      revert: 's.json',
      apply: true,
      expect: 2,
      planHash: h,
    }
  );
  assert.equal(parseRewriteArgs(['--apply', '--expect', '2']).planHash, undefined);

  for (const bad of [
    ['--plan-hash', h],
    ['--apply', '--expect', '2', '--plan-hash'],
    ['--apply', '--expect', '2', '--plan-hash', '1234'],
    ['--apply', '--expect', '2', '--plan-hash', h.toUpperCase()],
    ['--apply', '--expect', '2', `--plan-hash=${h}`],
    ['--apply', '--expect', '2', '--plan-hash', h, '--plan-hash', h],
  ]) {
    assert.throws(() => parseRewriteArgs(bad), bad.join(' '));
  }
});

test('rewrite-cellphones-image-path: plan_hash determinism, dry-run log, match, mismatch, revert, and omitted', async () => {
  const seed = () => ({
    master_products: [
      { id: 'm1', thumbnail: deadImg('a/one.png'), images: [deadImg('a/one.png')] },
    ],
    items: [],
    products: [{ id: 'p1', images: [deadImg('b/two.png')] }],
  });

  const plan = await planRewrite(makeRewriteClient(seed()).client, rewriteProbe);
  const hash = rewritePlanHash(plan, 'apply');
  assert.match(hash, /^[0-9a-f]{64}$/);

  // Row ordering invariance.
  const reversed: RewritePlan = { ...plan, changes: [...plan.changes].reverse() };
  assert.equal(rewritePlanHash(reversed, 'apply'), hash);

  // Mode separation and value sensitivity.
  assert.notEqual(rewritePlanHash(plan, 'revert'), hash);
  assert.notEqual(
    rewritePlanHash(
      {
        ...plan,
        changes: plan.changes.map((c, i) =>
          i === 0
            ? { ...c, thumbnail: { from: deadImg('a/one.png'), to: liveImg('a/other.png') } }
            : c
        ),
      },
      'apply'
    ),
    hash
  );

  // Dry run emits plan_hash=<digest>.
  const logged: string[] = [];
  const origLog = console.log;
  console.log = (...items: unknown[]) => {
    logged.push(items.map(String).join(' '));
  };
  try {
    await rewriteCellphonesImagePathWith(
      makeRewriteClient(seed()).client,
      { apply: false },
      { probe: rewriteProbe }
    );
  } finally {
    console.log = origLog;
  }
  assert.ok(
    logged.some(line => line.includes(`plan_hash=${hash}`)),
    'dry run must emit plan_hash=<digest>'
  );

  // Mismatch (same count = 2, swapped product id) aborts before snapshot or any write.
  const driftedTables = seed();
  driftedTables.products[0]!.id = 'p99';
  const drifted = makeRewriteClient(driftedTables);
  let snapshots = 0;
  const writer: RewriteSnapshotWriter = async () => {
    snapshots += 1;
    return 'snap.json';
  };
  await assert.rejects(
    rewriteCellphonesImagePathWith(
      drifted.client,
      { apply: true, expect: 2, planHash: hash.slice(0, 16) },
      { probe: rewriteProbe, writeSnapshot: writer }
    ),
    /--plan-hash .* does not match the plan .*: nothing written/
  );
  assert.equal(snapshots, 0);
  assert.equal(drifted.writes.length, 0);

  // Malformed programmatic planHash fails closed before any write.
  await assert.rejects(
    rewriteCellphonesImagePathWith(
      drifted.client,
      { apply: true, expect: 2, planHash: 'invalid!' },
      { probe: rewriteProbe, writeSnapshot: writer }
    ),
    /16 to 64 lowercase hex/
  );
  assert.equal(snapshots, 0);
  assert.equal(drifted.writes.length, 0);

  // Prefix match proceeds cleanly.
  const live = makeRewriteClient(seed());
  const ok = await rewriteCellphonesImagePathWith(
    live.client,
    { apply: true, expect: 2, planHash: hash.slice(0, 16) },
    { probe: rewriteProbe, writeSnapshot: writer }
  );
  assert.equal(ok.written, 2);
  assert.equal(snapshots, 1);

  // Revert enforces --plan-hash as well.
  const snapJson = JSON.stringify(buildRewriteSnapshot(ok.plan));
  const revertDry = await rewriteCellphonesImagePathWith(
    live.client,
    { apply: false, revert: 'snap.json' },
    { readSnapshotFile: async () => snapJson }
  );
  const revertHash = rewritePlanHash(revertDry.plan, 'revert');
  assert.notEqual(revertHash, hash);

  await assert.rejects(
    rewriteCellphonesImagePathWith(
      live.client,
      { apply: true, revert: 'snap.json', expect: 2, planHash: hash },
      { readSnapshotFile: async () => snapJson, writeSnapshot: writer }
    ),
    /--plan-hash .* does not match the plan .*: nothing written/
  );
  assert.equal(live.writes.length, 2, 'failed revert wrote nothing');

  const reverted = await rewriteCellphonesImagePathWith(
    live.client,
    { apply: true, revert: 'snap.json', expect: 2, planHash: revertHash.slice(0, 16) },
    { readSnapshotFile: async () => snapJson, writeSnapshot: writer }
  );
  assert.equal(reverted.written, 2);

  // Omitted --plan-hash remains backward-compatible.
  const compat = makeRewriteClient(seed());
  const compatOk = await rewriteCellphonesImagePathWith(
    compat.client,
    { apply: true, expect: 2 },
    { probe: rewriteProbe, writeSnapshot: writer }
  );
  assert.equal(compatOk.written, 2);
});
