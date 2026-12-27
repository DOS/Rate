/**
 * DOS/Rate#5636 (Wave 168): harden split-listings snapshot paths, snapshot parsing, CLI args,
 * runSplit write/count guards, Supabase store array/limit/row-spoofing guards, and
 * seedFromCandidate JSONB/string sanitization.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildSplitSnapshot,
  createSplitSnapshotWriter,
  createSupabaseSplitStore,
  formatSplitRevert,
  MAX_POSTGREST_ROWS,
  MAX_SNAPSHOT_ENTRIES,
  parseSplitArgs,
  parseSplitSnapshot,
  planSplit,
  runSplit,
  seedFromCandidate,
  type SplitArgs,
  type SplitListing,
  type SplitMaster,
  type SplitSeed,
  type SplitSnapshot,
  type SplitStore,
} from '../jobs/split-listings.js';
import type { RateSupabaseClient } from '../types.js';

const OLD = 'apple:macbook-air-m5-13:1024gb';
const NEW24 = 'apple:macbook-air-m5-13-24gb-ram:1024gb';

function makeMaster(model_key: string, over: Partial<SplitMaster> = {}): SplitMaster {
  return {
    id: `m-${model_key}`,
    model_key,
    slug: model_key.replace(/:/g, '-'),
    status: 'published',
    item_id: `i-${model_key}`,
    category_id: 'cat-laptops',
    entity_type: 'product',
    ...over,
  };
}

function makeListing(id: string, over: Partial<SplitListing> = {}): SplitListing {
  return {
    id,
    title: `${NEW24} ${id}`,
    platform: 'shopee',
    merchant_id: 'mer-1',
    category_id: 'cat-laptops',
    price_current: 30_000_000,
    cluster_id: `m-${OLD}`,
    item_id: `i-${OLD}`,
    variant_source: 'title',
    ...over,
  };
}

function makeSeed(key: string): SplitSeed {
  return {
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
  };
}

function validSnapshot(over: Partial<SplitSnapshot> = {}): SplitSnapshot {
  return {
    version: 1,
    createdAt: '2026-12-27T09:00:00.000Z',
    moves: [
      {
        listing_id: 'l1',
        variant_source: 'title',
        from_cluster_id: `m-${OLD}`,
        from_item_id: `i-${OLD}`,
        from_key: OLD,
        to_cluster_id: `m-${NEW24}`,
        to_item_id: `i-${NEW24}`,
        to_key: NEW24,
      },
    ],
    ...over,
  };
}

function makeClient(respond: (target: string, callIndex: number) => unknown) {
  let calls = 0;
  const client = {
    from(table: string) {
      const chain: Record<string, unknown> = {};
      const passthrough = () => chain;
      for (const name of ['select', 'insert', 'update', 'eq', 'in', 'or', 'order', 'limit']) {
        chain[name] = passthrough;
      }
      chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const idx = calls++;
        return Promise.resolve()
          .then(() => respond(table, idx))
          .then(resolve, reject);
      };
      return chain;
    },
    rpc(name: string) {
      const idx = calls++;
      return Promise.resolve().then(() => respond(name, idx));
    },
  };
  return { client: client as unknown as RateSupabaseClient, getCalls: () => calls };
}

function makeStore(
  masters: SplitMaster[],
  listings: SplitListing[],
  overrides: Partial<SplitStore> = {}
): { store: SplitStore; refreshed: string[]; moveCalls: number } {
  const refreshed: string[] = [];
  let moveCalls = 0;
  const state = listings.map(l => ({ ...l }));
  const store: SplitStore = {
    async findMasterByKey(key) {
      return masters.find(m => m.model_key === key) ?? null;
    },
    async listListingsByIds(ids) {
      return state.filter(l => ids.includes(l.id)).map(l => ({ ...l }));
    },
    async listListings(masterId, limit) {
      return state.filter(l => l.cluster_id === masterId).slice(0, limit + 1);
    },
    async merchantNames(ids) {
      return new Map(ids.map(id => [id, `Shop ${id}`]));
    },
    async moveListings(ids, from, to, item) {
      moveCalls += 1;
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
    async findMasterBySlug() {
      return null;
    },
    async createMaster(row) {
      return {
        id: row.id,
        model_key: row.seed.model_key,
        slug: row.seed.slug,
        status: 'draft',
        item_id: `i-new-${row.id}`,
        category_id: row.category_id,
        entity_type: row.entity_type,
      };
    },
    ...overrides,
  };
  return {
    store,
    refreshed,
    get moveCalls() {
      return moveCalls;
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* 1. Snapshot path traversal guards in createSplitSnapshotWriter                             */
/* ------------------------------------------------------------------------------------------ */

test('createSplitSnapshotWriter writes valid snapshot inside dir and refuses traversal/hostile inputs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'split-listings-w168-'));
  try {
    const snapDir = path.join(root, 'snaps');
    const writer = createSplitSnapshotWriter(snapDir);
    const snap = validSnapshot();
    const writtenPath = await writer(snap);
    assert.equal(path.dirname(writtenPath), path.resolve(snapDir));
    assert.equal(path.basename(writtenPath), 'split-listings-2026-12-27T09-00-00-000Z.json');
    const raw = await readFile(writtenPath, 'utf8');
    assert.deepEqual(parseSplitSnapshot(JSON.parse(raw)), snap);

    // Never overwrites an existing snapshot file.
    await assert.rejects(() => writer(snap), /EEXIST/);

    // Invalid dirs rejected eagerly.
    const badDirs: readonly unknown[] = [
      '',
      '   ',
      '..',
      '../outside',
      '..\\outside',
      `${snapDir}/../escape`,
      `${snapDir}\\..\\escape`,
      `${snapDir}\u0000evil`,
      `${snapDir}\nnewline`,
      `${snapDir}\ud800`,
      `${snapDir}\udc00`,
      'a'.repeat(1025),
      null,
      123,
    ];
    for (const badDir of badDirs) {
      assert.throws(
        () => createSplitSnapshotWriter(badDir as string),
        /--snapshot-dir/,
        `expected dir reject: ${JSON.stringify(badDir)}`
      );
    }

    // Hostile snapshot.createdAt rejected before writing any file.
    const badTimestamps: readonly unknown[] = [
      '',
      '   ',
      ' 2026-12-27T09:00:00.000Z ',
      '../escape',
      '..\\escape',
      '../../etc/passwd',
      'sub/nested',
      'sub\\nested',
      '..',
      '2026..01',
      '2026-12-27\u0000',
      '2026-12-27\n',
      '2026-12-27\u202e',
      '2026-12-27\ud800',
      '2026-12-27\udc00',
      'x'.repeat(129),
      null,
      42,
    ];
    for (const badTs of badTimestamps) {
      await assert.rejects(
        () => writer({ ...snap, createdAt: badTs as string }),
        /invalid createdAt/,
        `expected createdAt reject: ${JSON.stringify(badTs)}`
      );
    }

    // Hostile non-plain snapshot or throwing createdAt getter rejected.
    await assert.rejects(() => writer(null as unknown as SplitSnapshot), /plain object/);
    await assert.rejects(() => writer(new Date() as unknown as SplitSnapshot), /plain object/);
    const throwingSnap = Object.defineProperty({ ...snap }, 'createdAt', {
      enumerable: true,
      get() {
        throw new Error('SECRET_CREATED_AT');
      },
    });
    await assert.rejects(() => writer(throwingSnap as SplitSnapshot), /unreadable/);

    // Only the one legitimate snapshot exists in snapDir, and nothing escaped into root.
    assert.deepEqual(await readdir(root), ['snaps']);
    assert.deepEqual(await readdir(snapDir), ['split-listings-2026-12-27T09-00-00-000Z.json']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 2. parseSplitSnapshot and formatSplitRevert hardening                                      */
/* ------------------------------------------------------------------------------------------ */

test('parseSplitSnapshot enforces plain records, own properties, dense bounded arrays, and safe strings', () => {
  const base = validSnapshot();
  assert.deepEqual(parseSplitSnapshot(base), base);

  // Null-prototype records are accepted as plain records.
  const nullProtoMove = Object.assign(
    Object.create(null) as Record<string, unknown>,
    base.moves[0]
  );
  const nullProtoSnap = Object.assign(Object.create(null) as Record<string, unknown>, {
    version: 1,
    createdAt: base.createdAt,
    moves: [nullProtoMove],
  });
  assert.deepEqual(parseSplitSnapshot(nullProtoSnap), base);

  // Non-plain records rejected at root, move, and created_masters levels.
  class FakeObj {
    version = 1;
    createdAt = base.createdAt;
    moves = base.moves;
  }
  const inheritedRoot = Object.create(base);
  const inheritedMove = Object.create(base.moves[0]!);
  for (const bad of [
    new Date(),
    new Map(),
    new FakeObj(),
    inheritedRoot,
    { ...base, moves: [inheritedMove] },
    { ...base, moves: [new Date()] },
    { ...base, created_masters: [new Map()] },
  ]) {
    assert.throws(() => parseSplitSnapshot(bad), /not a split snapshot/);
  }

  // Prototype-pollution keys (__proto__, constructor, prototype) rejected via JSON.parse too.
  const protoRoot = JSON.parse(
    `{"__proto__":{"polluted":true},"version":1,"createdAt":"2026-12-27T09:00:00Z","moves":[]}`
  );
  assert.throws(() => parseSplitSnapshot(protoRoot), /unsafe prototype key/);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  const protoMove = JSON.parse(
    `{"__proto__":{"polluted":true},"listing_id":"l1","variant_source":null,"from_cluster_id":"a","from_item_id":null,"from_key":"a:b:c","to_cluster_id":"b","to_item_id":null,"to_key":"a:b:d"}`
  );
  assert.throws(() => parseSplitSnapshot({ ...base, moves: [protoMove] }), /unsafe prototype key/);

  const ctorCreated = JSON.parse(
    `{"constructor":{"polluted":true},"id":"c1","model_key":"a:b:c","slug":"s","name":"N","item_key":"a:b","item_id":null,"item_existed":false}`
  );
  assert.throws(
    () => parseSplitSnapshot({ ...base, created_masters: [ctorCreated] }),
    /unsafe prototype key/
  );

  // Sparse arrays rejected on both moves and created_masters.
  const sparseMoves = new Array<unknown>(2);
  sparseMoves[1] = base.moves[0];
  assert.throws(() => parseSplitSnapshot({ ...base, moves: sparseMoves }), /sparse hole/);

  const sparseCreated = new Array<unknown>(1);
  assert.throws(
    () => parseSplitSnapshot({ ...base, created_masters: sparseCreated }),
    /sparse hole/
  );

  // Max array length enforced before looping (Proxy claiming huge length fails immediately).
  const hugeMoves = new Proxy([] as unknown[], {
    get(_target, prop) {
      if (prop === 'length') return MAX_SNAPSHOT_ENTRIES + 1;
      return undefined;
    },
  });
  assert.throws(() => parseSplitSnapshot({ ...base, moves: hugeMoves }), /exceeds maximum length/);
  assert.throws(
    () => parseSplitSnapshot({ ...base, created_masters: hugeMoves }),
    /exceeds maximum length/
  );

  // Throwing getters rejected cleanly without leaking secrets.
  const throwingMove = Object.defineProperty({ ...base.moves[0] }, 'listing_id', {
    enumerable: true,
    get() {
      throw new Error('SECRET_MOVE_GETTER');
    },
  });
  assert.throws(
    () => parseSplitSnapshot({ ...base, moves: [throwingMove] }),
    err =>
      err instanceof Error &&
      /not a split snapshot/.test(err.message) &&
      !err.message.includes('SECRET_')
  );

  // Empty, whitespace, control-char, format-char, lone-surrogate, and traversal strings rejected.
  for (const badCreatedAt of [
    '',
    '   ',
    ' 2026-12-27T00:00:00Z ',
    '2026\u0000',
    '2026\n',
    '2026\u202e',
    '2026\ud800',
    '2026\udc00',
    '../escape',
    'a/b',
    'a\\b',
  ]) {
    assert.throws(() => parseSplitSnapshot({ ...base, createdAt: badCreatedAt }), /createdAt/);
  }
  for (const badField of [
    '',
    '   ',
    'l1\u0000',
    'l1\u001b[31m',
    'l1\u202e',
    'l1\ud800',
    'l1\udc00',
  ]) {
    assert.throws(
      () => parseSplitSnapshot({ ...base, moves: [{ ...base.moves[0]!, listing_id: badField }] }),
      /listing_id/
    );
  }

  // formatSplitRevert neutralizes control/format/surrogate characters even on direct calls.
  const rendered = formatSplitRevert({
    version: 1,
    createdAt: '2026\u001b[2J\ud800',
    moves: [
      {
        ...base.moves[0]!,
        listing_id: 'l1\u202e\udc00',
      },
    ],
  });
  assert.equal(/[\p{Cc}\p{Cf}]/u.test(rendered.split('\n').join('')), false);
  assert.equal(/[\ud800-\udfff]/.test(rendered), false);
});

/* ------------------------------------------------------------------------------------------ */
/* 3. parseSplitArgs and parseMoves hardening                                                 */
/* ------------------------------------------------------------------------------------------ */

test('parseSplitArgs hardens --revert exclusion, argv shape, lone surrogates, paths, and whole numbers', () => {
  // --revert rejects --allow-draft and every other flag.
  for (const badRevert of [
    ['--revert', 's.json', '--allow-draft'],
    ['--revert', 's.json', '--create-targets'],
    ['--revert', 's.json', '--apply'],
    ['--revert', 's.json', '--suggest'],
    ['--revert', 's.json', '--from', OLD],
    ['--revert', 's.json', '--snapshot-dir', 'snaps'],
  ]) {
    assert.throws(() => parseSplitArgs(badRevert), /takes no other flag/, badRevert.join(' '));
  }

  // Path traversal rejected in --revert and --snapshot-dir.
  for (const badPath of ['..', '../escape.json', '..\\escape.json', 'a/../b.json', '   ', '']) {
    assert.throws(() => parseSplitArgs(['--revert', badPath]), /--revert/);
    assert.throws(
      () =>
        parseSplitArgs([
          '--from',
          OLD,
          '--moves',
          `l1=${NEW24}`,
          '--apply',
          '--expect',
          '1',
          '--snapshot-dir',
          badPath,
        ]),
      /--snapshot-dir/
    );
  }

  // Non-array, sparse, non-string, and oversized argv rejected.
  assert.throws(() => parseSplitArgs(null as unknown as string[]), /argv must be an array/);
  assert.throws(() => parseSplitArgs('not-array' as unknown as string[]), /argv must be an array/);
  assert.throws(
    () => parseSplitArgs({ length: 1, 0: '--suggest' } as unknown as string[]),
    /argv must be an array/
  );
  const sparseArgv = new Array<string>(2);
  sparseArgv[0] = '--suggest';
  assert.throws(() => parseSplitArgs(sparseArgv), /missing or unreadable element/);
  assert.throws(() => parseSplitArgs(['--from', 123 as unknown as string]), /must be a string/);
  const hugeArgv = new Proxy([] as string[], {
    get(_target, prop) {
      if (prop === 'length') return 10_000;
      return undefined;
    },
  });
  assert.throws(() => parseSplitArgs(hugeArgv), /exceeds limit/);

  // Lone UTF-16 surrogates rejected in all CLI values.
  for (const badVal of [`${OLD}\ud800`, `${OLD}\udc00`]) {
    assert.throws(() => parseSplitArgs(['--from', badVal, '--suggest']), /lone surrogate/);
  }
  assert.throws(
    () => parseSplitArgs(['--from', OLD, '--moves', `l1=${NEW24}\ud800`]),
    /lone surrogate/
  );
  assert.throws(() => parseSplitArgs(['--revert', 'snap\ud800.json']), /lone surrogate/);

  // --expect and --expect-creates parse whole numbers identically (rejecting padded/signed/unsafe).
  const baseApply = ['--from', OLD, '--moves', `l1=${NEW24}`, '--apply'];
  for (const badNum of ['', ' ', ' 1 ', '1 ', ' 1', '-0', '-1', '1.5', '9007199254740992', '1e2']) {
    assert.throws(
      () => parseSplitArgs([...baseApply, '--expect', badNum]),
      /--expect needs a whole number/,
      `--expect ${JSON.stringify(badNum)}`
    );
    assert.throws(
      () => parseSplitArgs([...baseApply, '--expect', '1', '--expect-creates', badNum]),
      /--expect-creates needs a whole number/,
      `--expect-creates ${JSON.stringify(badNum)}`
    );
  }
  const parsed = parseSplitArgs([...baseApply, '--expect', '0', '--expect-creates', '0']);
  assert.equal(parsed.expect, 0);
  assert.equal(parsed.expectCreates, 0);
});

/* ------------------------------------------------------------------------------------------ */
/* 4. runSplit guards (args.expect, createMaster record, moveListings count, target.item_id)  */
/* ------------------------------------------------------------------------------------------ */

test('runSplit rejects malformed programmatic args.expect (including -0) before planning or writing', async () => {
  const { store } = makeStore([makeMaster(OLD), makeMaster(NEW24)], [makeListing('l1')]);
  const baseArgs: SplitArgs = {
    from: OLD,
    moves: [{ listingId: 'l1', newKey: NEW24 }],
    suggest: false,
    apply: true,
    expect: 1,
  };
  let snaps = 0;
  for (const bad of [-0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', 1n]) {
    await assert.rejects(
      runSplit(
        store,
        () => '',
        { ...baseArgs, expect: bad as unknown as number },
        {
          writeSnapshot: async () => {
            snaps += 1;
            return 'snap.json';
          },
        }
      ),
      /--expect needs a whole number/
    );
  }
  // Also rejected on dry run.
  await assert.rejects(
    runSplit(store, () => '', { ...baseArgs, apply: false, expect: -0 }),
    /--expect needs a whole number, got -0/
  );
  assert.equal(snaps, 0);
});

test('runSplit rejects malformed createMaster return values before moving any listing', async () => {
  const baseArgs: SplitArgs = {
    from: OLD,
    moves: [{ listingId: 'l1', newKey: NEW24 }],
    suggest: false,
    createTargets: true,
    apply: true,
    expect: 1,
  };
  const validRow: SplitMaster = {
    id: 'new-1',
    model_key: NEW24,
    slug: 's',
    status: 'draft',
    item_id: 'i-new-1',
    category_id: 'cat-laptops',
    entity_type: 'product',
  };
  const badRows: readonly unknown[] = [
    null,
    undefined,
    new Date(),
    Object.create(validRow),
    { ...validRow, item_id: '' },
    { ...validRow, item_id: '   ' },
    { ...validRow, item_id: 123 },
    { ...validRow, item_id: 'i-new\u0000' },
    { ...validRow, item_id: 'i-new\ud800' },
    Object.defineProperty({ ...validRow }, 'item_id', {
      enumerable: true,
      get() {
        throw new Error('SECRET_ITEM_GETTER');
      },
    }),
  ];

  for (const badRow of badRows) {
    const fixture = makeStore([makeMaster(OLD)], [makeListing('l1')], {
      createMaster: async () => badRow as SplitMaster,
    });
    await assert.rejects(
      runSplit(fixture.store, () => '', baseArgs, {
        seedOf: () => makeSeed(NEW24),
        newId: () => 'new-1',
        writeSnapshot: async () => 'snap.json',
      }),
      /came back as/
    );
    assert.equal(fixture.moveCalls, 0);
  }
});

test('runSplit rejects invalid moveListings counts and empty target.item_id', async () => {
  const baseArgs: SplitArgs = {
    from: OLD,
    moves: [{ listingId: 'l1', newKey: NEW24 }],
    suggest: false,
    apply: true,
    expect: 1,
  };

  // Invalid return values from store.moveListings (including > group.length and -0).
  for (const badCount of [-0, -1, 1.5, 2, 999, Number.NaN, Number.POSITIVE_INFINITY, '1', null]) {
    const fixture = makeStore([makeMaster(OLD), makeMaster(NEW24)], [makeListing('l1')], {
      moveListings: async () => badCount as unknown as number,
    });
    await assert.rejects(
      runSplit(fixture.store, () => '', baseArgs, { writeSnapshot: async () => 'snap.json' }),
      /invalid moved count/
    );
    assert.ok(fixture.refreshed.includes(`m-${OLD}`), 'touched masters are still refreshed');
  }

  // Whitespace-only target.item_id is blocked in planSplit and rejected in runSplit.
  const wsTarget = makeMaster(NEW24, { item_id: '   ' });
  const wsStore = makeStore([makeMaster(OLD), wsTarget], [makeListing('l1')]);
  const plan = await planSplit(wsStore.store, () => '', baseArgs);
  assert.equal(plan.blocked.length, 1);
  assert.match(plan.blocked[0]!.reason!, /has no Item/);

  // Control-char / lone-surrogate target.item_id rejected before moveListings call.
  for (const badItemId of ['i-bad\u0000', 'i-bad\ud800']) {
    const badTarget = makeMaster(NEW24, { item_id: badItemId });
    const fixture = makeStore([makeMaster(OLD), badTarget], [makeListing('l1')]);
    await assert.rejects(
      runSplit(fixture.store, () => '', baseArgs, { writeSnapshot: async () => 'snap.json' }),
      /no valid target item_id/
    );
    assert.equal(fixture.moveCalls, 0);
  }
});

/* ------------------------------------------------------------------------------------------ */
/* 5. createSupabaseSplitStore array bounds, listListings limit, and moveListings row guards  */
/* ------------------------------------------------------------------------------------------ */

test('createSupabaseSplitStore bounds PostgREST array length and validates listListings limit', async () => {
  // Hostile array claiming huge length fails immediately without scanning.
  const hugeArray = new Proxy([] as unknown[], {
    get(_target, prop) {
      if (prop === 'length') return MAX_POSTGREST_ROWS + 1;
      throw new Error('must not index into oversized array');
    },
  });
  const { client: hugeClient } = makeClient(() => ({ data: hugeArray, error: null, status: 200 }));
  await assert.rejects(
    () => createSupabaseSplitStore(hugeClient).listListings('m-1', 10),
    /exceeds limit/
  );

  // -0 array length rejected.
  const negZeroArray = new Proxy([] as unknown[], {
    get(_target, prop) {
      if (prop === 'length') return -0;
      return undefined;
    },
  });
  const { client: nzClient } = makeClient(() => ({ data: negZeroArray, error: null, status: 200 }));
  await assert.rejects(
    () => createSupabaseSplitStore(nzClient).findMasterByKey(OLD),
    /unreadable array data/
  );

  // Invalid limit rejected before touching Supabase client.
  const { client: unusedClient, getCalls } = makeClient(() => ({
    data: [],
    error: null,
    status: 200,
  }));
  const store = createSupabaseSplitStore(unusedClient);
  for (const badLimit of [
    0,
    -0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    MAX_POSTGREST_ROWS,
    Number.MAX_SAFE_INTEGER,
    '10',
    null,
  ]) {
    await assert.rejects(
      () => store.listListings('m-1', badLimit as unknown as number),
      /invalid limit/
    );
  }
  assert.equal(getCalls(), 0, 'invalid limits must fail before querying Supabase');
});

test('createSupabaseSplitStore.moveListings rejects duplicate, unrelated, and malformed row ids', async () => {
  // Duplicate id spoofing: 2 rows for id 'a' when ['a', 'b'] were requested -> only counts 1.
  const dupStore = createSupabaseSplitStore(
    makeClient(() => ({
      data: [
        { id: 'a', cluster_id: 'm-new' },
        { id: 'a', cluster_id: 'm-new' },
      ],
      error: null,
      status: 200,
    })).client
  );
  assert.equal(await dupStore.moveListings(['a', 'b'], 'm-old', 'm-new', 'i-new'), 1);

  // Unrelated row id spoofing -> counts 0.
  const unrelatedStore = createSupabaseSplitStore(
    makeClient(() => ({
      data: [{ id: 'unrelated-row', cluster_id: 'm-new' }],
      error: null,
      status: 200,
    })).client
  );
  assert.equal(await unrelatedStore.moveListings(['a'], 'm-old', 'm-new', 'i-new'), 0);

  // Missing, empty, or non-string ids -> counts 0.
  const malformedIdStore = createSupabaseSplitStore(
    makeClient(() => ({
      data: [
        { cluster_id: 'm-new' },
        { id: '', cluster_id: 'm-new' },
        { id: 123, cluster_id: 'm-new' },
        { id: null, cluster_id: 'm-new' },
      ],
      error: null,
      status: 200,
    })).client
  );
  assert.equal(await malformedIdStore.moveListings(['a'], 'm-old', 'm-new', 'i-new'), 0);

  // Mix of valid, duplicate, unrelated, and wrong-cluster rows -> counts only unique valid ones.
  const mixedStore = createSupabaseSplitStore(
    makeClient(() => ({
      data: [
        { id: 'a', cluster_id: 'm-new' },
        { id: 'a', cluster_id: 'm-new' },
        { id: 'b', cluster_id: 'm-other' },
        { id: 'spoof', cluster_id: 'm-new' },
        { id: 'c', cluster_id: 'm-new' },
      ],
      error: null,
      status: 200,
    })).client
  );
  assert.equal(await mixedStore.moveListings(['a', 'b', 'c'], 'm-old', 'm-new', 'i-new'), 2);

  // Cross-chunk duplicate input id is never double-counted.
  const ids = ['dup', ...Array.from({ length: 99 }, (_, i) => `x${i}`), 'dup'];
  const crossChunk = createSupabaseSplitStore(
    makeClient((_table, idx) => ({
      data:
        idx === 0
          ? ids.slice(0, 100).map(id => ({ id, cluster_id: 'm-new' }))
          : [{ id: 'dup', cluster_id: 'm-new' }],
      error: null,
      status: 200,
    })).client
  );
  assert.equal(await crossChunk.moveListings(ids, 'm-old', 'm-new', 'i-new'), 100);
});

/* ------------------------------------------------------------------------------------------ */
/* 6. seedFromCandidate plain-object, prototype-pollution, and string sanitization guards     */
/* ------------------------------------------------------------------------------------------ */

test('seedFromCandidate rejects non-plain candidates and strips prototype-pollution keys deeply', () => {
  const validBase = {
    model_key: NEW24,
    brand: 'Apple',
    model: 'MacBook Air M5',
    variant_name: '1TB',
    name: 'Apple MacBook Air M5 1TB',
    slug: 'apple-macbook-air-m5-1tb',
    ram_gb: 24,
    storage_gb: 1024,
  };

  // Non-plain candidate objects rejected.
  class CustomCandidate {
    model_key = NEW24;
    brand = 'Apple';
    model = 'MacBook Air M5';
    name = 'Apple MacBook Air M5';
    slug = 'apple-macbook-air-m5';
  }
  const dateCandidate = Object.assign(new Date(), validBase);
  const inheritedCandidate = Object.create(validBase);
  const throwingCandidate = Object.defineProperty({ ...validBase }, 'name', {
    enumerable: true,
    get() {
      throw new Error('SECRET_CANDIDATE_GETTER');
    },
  });
  for (const bad of [
    null,
    undefined,
    [],
    new Map(),
    new CustomCandidate(),
    dateCandidate,
    inheritedCandidate,
    throwingCandidate,
  ]) {
    assert.equal(seedFromCandidate(bad), null);
  }

  // Null-prototype candidate is accepted.
  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, validBase);
  assert.equal(seedFromCandidate(nullProto)?.model_key, NEW24);

  // Prototype-pollution keys stripped at top-level and nested levels of specifications/key_specs.
  const hostileSpecs = JSON.parse(
    `{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"hardware":{"__proto__":{"deep":true},"constructor":"x","prototype":"y","ram_gb":24,"note":"ok\\u0000\\ud800"},"nonFinite":null}`
  ) as Record<string, unknown>;
  hostileSpecs.badNum = Number.NaN;
  hostileSpecs.badObj = new Date();
  const circular: Record<string, unknown> = { k: 'v' };
  circular.self = circular;
  hostileSpecs.loop = circular;

  const hostileKeySpecs = JSON.parse(
    `{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","ram":"24GB","tags":["ok\\u0007",12]}`
  );

  const seed = seedFromCandidate({
    ...validBase,
    specifications: hostileSpecs,
    key_specs: hostileKeySpecs,
  });
  assert.ok(seed);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(({} as Record<string, unknown>).deep, undefined);
  assert.equal(Object.hasOwn(seed.specifications, '__proto__'), false);
  assert.equal(Object.hasOwn(seed.specifications, 'constructor'), false);
  assert.equal(Object.hasOwn(seed.specifications, 'prototype'), false);
  assert.equal(Object.hasOwn(seed.key_specs, '__proto__'), false);
  assert.equal(Object.hasOwn(seed.key_specs, 'constructor'), false);
  assert.equal(Object.hasOwn(seed.key_specs, 'prototype'), false);
  const hw = seed.specifications.hardware as Record<string, unknown>;
  assert.equal(Object.hasOwn(hw, '__proto__'), false);
  assert.equal(Object.hasOwn(hw, 'constructor'), false);
  assert.equal(Object.hasOwn(hw, 'prototype'), false);
  assert.equal(hw.ram_gb, 24);
  assert.equal(hw.note, 'ok ');
  assert.equal('badNum' in seed.specifications, false);
  assert.equal('badObj' in seed.specifications, false);
  assert.deepEqual(seed.key_specs, { ram: '24GB', tags: ['ok ', 12] });

  // Non-plain specifications/key_specs fall back to {}.
  const nonPlainSpecs = seedFromCandidate({
    ...validBase,
    specifications: Object.assign(new Date(), { hacked: true }),
    key_specs: new Map([['ram', '24GB']]),
  });
  assert.ok(nonPlainSpecs);
  assert.deepEqual(nonPlainSpecs.specifications, {});
  assert.deepEqual(nonPlainSpecs.key_specs, {});

  // str() sanitizes control chars, format chars (e.g. ZWJ), and lone surrogates while keeping valid Unicode/emoji.
  const sanitized = seedFromCandidate({
    ...validBase,
    brand: 'Apple\u0000\u0007',
    model: 'MacBook\ud800 Air \ud83d\udcf1',
    name: '  Apple\nMacBook\udc00 Chính Hãng Buds 4\u200d  ',
    variant_name: '\u0000\ud800\u200d',
  });
  assert.ok(sanitized);
  assert.equal(sanitized.brand, 'Apple');
  assert.equal(sanitized.model, 'MacBook Air \ud83d\udcf1');
  assert.equal(sanitized.name, 'Apple MacBook Chính Hãng Buds 4');
  assert.equal(sanitized.variant_name, null);

  // Sanitized seed name round-trips cleanly through created_masters snapshot parsing.
  const roundTripSnap = parseSplitSnapshot({
    version: 1,
    createdAt: '2026-12-27T09:15:00.000Z',
    moves: [],
    created_masters: [
      {
        id: 'new-1',
        model_key: sanitized.model_key,
        slug: sanitized.slug,
        name: sanitized.name,
        item_key: 'apple:macbook-air-m5-13-24gb-ram',
        item_id: null,
        item_existed: false,
      },
    ],
  });
  assert.equal(roundTripSnap.created_masters?.[0]?.name, 'Apple MacBook Chính Hãng Buds 4');

  // Required fields that consist only of control chars / lone surrogates return null.
  assert.equal(seedFromCandidate({ ...validBase, name: '\u0000\n\udc00\ud800' }), null);
  assert.equal(seedFromCandidate({ ...validBase, name: '\ud800' }), null);
});

test('buildSplitSnapshot produces a valid snapshot accepted by parseSplitSnapshot', async () => {
  const fixture = makeStore([makeMaster(OLD), makeMaster(NEW24)], [makeListing('l1')]);
  const plan = await planSplit(fixture.store, () => '', {
    from: OLD,
    moves: [{ listingId: 'l1', newKey: NEW24 }],
    suggest: false,
  });
  const snap = buildSplitSnapshot(plan, new Date('2026-12-27T09:15:00.000Z'));
  assert.deepEqual(parseSplitSnapshot(JSON.parse(JSON.stringify(snap))), snap);
});

console.log('split-listings-wave168.test.ts passed');
