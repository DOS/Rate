/**
 * DOS/Rate#3652: a model key pasted from before a re-key matches no master. The key-input jobs
 * (`--only`, `--keys`) say what it became, from `master_products.metadata.rekeyed_from`, and keep
 * their old message when no rename is found or the lookup fails.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertOnlyKnownWithRenames,
  findRenamedKeys,
  listKeysWithRenames,
  renamedNote,
} from '../renamed-keys.js';
import { repairDeadImagesWith } from '../jobs/repair-dead-images.js';
import { runCrawledPublish } from '../jobs/publish-masters.js';
import { runBackfillCustomFieldsWith } from '../jobs/backfill-custom-fields.js';
import { setNamesFromSeedsWith, type SetNamesArgs } from '../jobs/set-names-from-seeds.js';
import type { RateSupabaseClient } from '../types.js';

const OLD_KEY = 'go-healthy:vien-uong-danh-cho-tuoi-teen-nhap-khau-chinh-hang-60-vien:unknown';
const NEW_KEY = 'go-healthy:vien-uong-danh-cho-tuoi-teen-nhap-khau-new-zealand-60-vien:unknown';
const GO_NAME = 'GO Healthy Viên uống dành cho tuổi teen nhập khẩu chính hãng 60 viên';

type Row = Record<string, unknown>;

interface Lookup {
  /** Masters as the two lookups see them: `model_key` and the `rekeyed_from` of its metadata. */
  masters: Array<{ model_key: string; rekeyed_from: string | null }>;
  /** Fail the rename query (the held-key query still works). */
  failRenameQuery?: boolean;
  /** Fail every lookup query. */
  failAll?: boolean;
  /** The columns and filters the lookups used, in order. */
  seen: string[];
}

/**
 * Wraps a job's own fake client: the two queries of `findRenamedKeys` are answered from `lookup`,
 * every other query goes to the inner client untouched.
 */
function withLookup(inner: unknown, lookup: Lookup): RateSupabaseClient {
  const wrapped = {
    from(table: string) {
      const real = (inner as { from: (t: string) => Record<string, unknown> }).from(table);
      if (table !== 'master_products') return real;
      return {
        ...real,
        select(cols: string, ...rest: unknown[]) {
          const isHeld = cols === 'model_key';
          const isRename = cols.includes('rekeyed_from');
          if (!isHeld && !isRename) {
            return (real.select as (...a: unknown[]) => unknown).call(real, cols, ...rest);
          }
          return {
            in(col: string, values: string[]) {
              lookup.seen.push(`${cols} | ${col} in ${values.length}`);
              if (lookup.failAll || (isRename && lookup.failRenameQuery)) {
                return Promise.resolve({ data: null, error: { message: 'boom' } });
              }
              const data = isHeld
                ? lookup.masters.filter(m => values.includes(m.model_key))
                : lookup.masters.filter(m => m.rekeyed_from && values.includes(m.rekeyed_from));
              return Promise.resolve({
                data: data.map(m => (isHeld ? { model_key: m.model_key } : { ...m })),
                error: null,
              });
            },
          };
        },
      };
    },
  };
  return wrapped as unknown as RateSupabaseClient;
}

const lookupOf = (over: Partial<Lookup> = {}): Lookup => ({
  masters: [{ model_key: NEW_KEY, rekeyed_from: OLD_KEY }],
  seen: [],
  ...over,
});

const empty = { from: () => ({}) };

/* --------------------------------- the helper -------------------------------- */

test('findRenamedKeys: a key no master holds maps to the live key of the re-keyed master', async () => {
  const lookup = lookupOf();
  const found = await findRenamedKeys(withLookup(empty, lookup), [OLD_KEY, 'a:b:c']);
  assert.deepEqual([...found], [[OLD_KEY, [NEW_KEY]]]);
  assert.equal(renamedNote(found, OLD_KEY), ` (renamed to ${NEW_KEY})`);
  assert.equal(renamedNote(found, 'a:b:c'), '');
});

test('findRenamedKeys: a key a live master still holds is never reported as renamed', async () => {
  const lookup = lookupOf({
    masters: [
      { model_key: OLD_KEY, rekeyed_from: null },
      { model_key: NEW_KEY, rekeyed_from: OLD_KEY },
    ],
  });
  const found = await findRenamedKeys(withLookup(empty, lookup), [OLD_KEY]);
  assert.equal(found.size, 0);
  // The second query is not even sent for a key that is held.
  assert.equal(lookup.seen.length, 1);
});

test('findRenamedKeys: several masters re-keyed from one key list every live key, sorted', async () => {
  const lookup = lookupOf({
    masters: [
      { model_key: 'z:two:unknown', rekeyed_from: OLD_KEY },
      { model_key: 'a:one:unknown', rekeyed_from: OLD_KEY },
    ],
  });
  const found = await findRenamedKeys(withLookup(empty, lookup), [OLD_KEY]);
  assert.deepEqual(found.get(OLD_KEY), ['a:one:unknown', 'z:two:unknown']);
});

test('findRenamedKeys is fail-soft: a failed query, a throwing client or an odd answer give no hint', async () => {
  for (const over of [{ failRenameQuery: true }, { failAll: true }]) {
    const found = await findRenamedKeys(withLookup(empty, lookupOf(over)), [OLD_KEY]);
    assert.equal(found.size, 0);
  }
  const throwing = {
    from() {
      throw new Error('no client');
    },
  } as unknown as RateSupabaseClient;
  assert.equal((await findRenamedKeys(throwing, [OLD_KEY])).size, 0);
  const odd = {
    from: () => ({ select: () => ({ in: () => Promise.resolve({ data: 'nope', error: null }) }) }),
  } as unknown as RateSupabaseClient;
  assert.equal((await findRenamedKeys(odd, [OLD_KEY])).size, 0);
});

test('findRenamedKeys asks only about keys it can put in an in(...) list, and chunks them', async () => {
  const lookup = lookupOf();
  const unsafe = ['a,b', 'a)b', 'has space', '', '"quoted"'];
  assert.equal((await findRenamedKeys(withLookup(empty, lookup), unsafe)).size, 0);
  assert.deepEqual(lookup.seen, []);

  const many = Array.from({ length: 250 }, (_, i) => `k:m${i}:unknown`);
  const chunked = lookupOf({ masters: [] });
  await findRenamedKeys(withLookup(empty, chunked), many);
  // No master holds any of them, so 3 held-key chunks and 3 rename chunks.
  assert.deepEqual(
    chunked.seen.map(s => s.replace(/^.*\| /, '')),
    [
      'model_key in 100',
      'model_key in 100',
      'model_key in 50',
      'metadata->>rekeyed_from in 100',
      'metadata->>rekeyed_from in 100',
      'metadata->>rekeyed_from in 50',
    ]
  );
});

test('findRenamedKeys ignores a row that was not asked for, or that names its own key', async () => {
  const odd = {
    from: () => ({
      select: (cols: string) => ({
        in: () =>
          Promise.resolve({
            data:
              cols === 'model_key'
                ? []
                : [
                    { model_key: 'x:other:unknown', rekeyed_from: 'not:asked:for' },
                    { model_key: OLD_KEY, rekeyed_from: OLD_KEY },
                    { model_key: null, rekeyed_from: OLD_KEY },
                  ],
            error: null,
          }),
      }),
    }),
  } as unknown as RateSupabaseClient;
  assert.equal((await findRenamedKeys(odd, [OLD_KEY])).size, 0);
});

test('listKeysWithRenames and assertOnlyKnownWithRenames keep the old text for plain unknown keys', async () => {
  const db = withLookup(empty, lookupOf());
  assert.equal(
    await listKeysWithRenames(db, [OLD_KEY, 'z:nope']),
    `${OLD_KEY} (renamed to ${NEW_KEY}), z:nope`
  );
  await assertOnlyKnownWithRenames(db, ['a'], ['a', 'b'], 'master');
  await assert.rejects(
    assertOnlyKnownWithRenames(db, ['a', 'z:nope'], ['a'], 'published product master'),
    (err: Error) => err.message === '--only names no published product master: z:nope'
  );
  await assert.rejects(
    assertOnlyKnownWithRenames(db, [OLD_KEY], ['a'], 'master'),
    (err: Error) => err.message === `--only names no master: ${OLD_KEY} (renamed to ${NEW_KEY})`
  );
});

/* ------------------------------ set-names-from-seeds ----------------------------- */

interface Tables {
  master_products: Row[];
  items: Row[];
}

function namesFakeClient(tables: Tables) {
  return {
    from(table: keyof Tables) {
      const rows = tables[table];
      let inFilter: [string, unknown[]] | null = null;
      const builder = {
        select: (_cols: string) => builder,
        in(c: string, v: unknown[]) {
          inFilter = [c, v];
          return Promise.resolve({
            data: rows.filter(r => !inFilter || inFilter[1].includes(r[inFilter[0]])),
            error: null,
          });
        },
      };
      return builder;
    },
  };
}

/** The GO Healthy master after its re-key: the live key is NEW_KEY, the name still has the claim. */
const afterRekey = (): Tables => ({
  master_products: [
    {
      id: 'mg',
      model_key: NEW_KEY,
      name: GO_NAME,
      status: 'published',
      item_id: 'ig',
      entity_type: 'product',
    },
  ],
  items: [
    {
      id: 'ig',
      item_key: NEW_KEY.slice(0, NEW_KEY.lastIndexOf(':')),
      name: GO_NAME,
      status: 'published',
    },
  ],
});

const namesArgs = (over: Partial<SetNamesArgs> = {}): SetNamesArgs => ({
  keys: [OLD_KEY],
  apply: false,
  cleanNames: true,
  ...over,
});

test('--clean-names with a key from before the re-key says it was renamed, and plans nothing', async () => {
  const lookup = lookupOf();
  const client = withLookup(namesFakeClient(afterRekey()), lookup);
  const { plan } = await setNamesFromSeedsWith(client, namesArgs());
  assert.equal(plan.writes.length, 0);
  assert.equal(plan.skipped.length, 1);
  assert.equal(
    plan.skipped[0]!.reason,
    `no master with this model key: it was renamed to ${NEW_KEY}; use that key`
  );
  assert.deepEqual(plan.skipped[0]!.renamedTo, [NEW_KEY]);
});

test('--clean-names with the live key plans the cleaned name and needs no rename lookup', async () => {
  const lookup = lookupOf();
  const client = withLookup(namesFakeClient(afterRekey()), lookup);
  const { plan } = await setNamesFromSeedsWith(client, namesArgs({ keys: [NEW_KEY] }));
  assert.deepEqual(
    plan.writes.map(w => `${w.table}:${w.to}`).sort(),
    [
      'items:GO Healthy Viên uống dành cho tuổi teen nhập khẩu 60 viên',
      'master_products:GO Healthy Viên uống dành cho tuổi teen nhập khẩu 60 viên',
    ].sort()
  );
  assert.equal(plan.skipped.length, 0);
  assert.deepEqual(lookup.seen, []);
});

test('--clean-names keeps the generic skip when no master was re-keyed from the key, or the lookup fails', async () => {
  for (const over of [{ masters: [] }, { failAll: true }, { failRenameQuery: true }]) {
    const client = withLookup(namesFakeClient(afterRekey()), lookupOf(over));
    const { plan } = await setNamesFromSeedsWith(client, namesArgs());
    assert.equal(plan.skipped.length, 1);
    assert.match(plan.skipped[0]!.reason, /^not a place or product master, or no usable/);
    assert.equal(plan.skipped[0]!.renamedTo, undefined);
  }
});

test('--clean-names does not call a key that is not a place or product master "renamed" while a live master holds it', async () => {
  const tables = afterRekey();
  tables.master_products[0]!.entity_type = 'organization';
  const lookup = lookupOf({
    masters: [{ model_key: NEW_KEY, rekeyed_from: null }],
  });
  const { plan } = await setNamesFromSeedsWith(
    withLookup(namesFakeClient(tables), lookup),
    namesArgs({ keys: [NEW_KEY] })
  );
  assert.match(plan.skipped[0]!.reason, /^not a place or product master/);
  assert.equal(plan.skipped[0]!.renamedTo, undefined);
});

test('a strict (--only) set-names run names the renamed key in its error', async () => {
  const client = withLookup(namesFakeClient(afterRekey()), lookupOf());
  await assert.rejects(
    setNamesFromSeedsWith(client, namesArgs({ strictKeys: true })),
    (err: Error) =>
      err.message === `--only names no seed master: ${OLD_KEY} (renamed to ${NEW_KEY})`
  );
  // A key nobody renamed keeps the old text.
  await assert.rejects(
    setNamesFromSeedsWith(
      withLookup(namesFakeClient(afterRekey()), lookupOf({ masters: [] })),
      namesArgs({ strictKeys: true })
    ),
    (err: Error) => err.message === `--only names no seed master: ${OLD_KEY}`
  );
});

/* ------------------------- the other key-input jobs ------------------------- */

test('repair-dead-images --only: the error says the key was renamed', async () => {
  const masters: Row[] = [
    { id: 'm1', slug: 's1', model_key: 'a:one', images: [], thumbnail: null },
  ];
  const inner = {
    from() {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: () => builder,
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: masters, error: null }).then(resolve),
      };
      return builder;
    },
  };
  const client = withLookup(inner, lookupOf());
  await assert.rejects(
    repairDeadImagesWith(
      client,
      { apply: false, only: ['a:one', OLD_KEY, 'z:nope'] },
      async () => 'ok'
    ),
    (err: Error) =>
      err.message ===
      `--only names no published product master: ${OLD_KEY} (renamed to ${NEW_KEY}), z:nope`
  );
});

test('backfill-custom-fields --only: the error says the key was renamed', async () => {
  const inner = {
    from() {
      const builder: Record<string, unknown> = {
        select: () => builder,
        in: () => Promise.resolve({ data: [], error: null }),
      };
      return builder;
    },
  };
  await assert.rejects(
    runBackfillCustomFieldsWith(withLookup(inner, lookupOf()), { apply: false, only: [OLD_KEY] }),
    (err: Error) =>
      err.message ===
      `--only names no published master in these categories: ${OLD_KEY} (renamed to ${NEW_KEY})`
  );
});

test('publish-masters --crawled --only: a dry run blocks the renamed key with its live key, an apply names it', async () => {
  const CATEGORY = { id: 'cat-tv', slug: 'tvs' };
  const inner = {
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        gt: () => builder,
        order: () => builder,
        limit: () => builder,
        range: () => builder,
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: table === 'categories' ? [CATEGORY] : [], error: null }).then(
            resolve
          ),
      };
      return builder;
    },
  };
  const client = withLookup(inner, lookupOf());
  const dry = await runCrawledPublish(client, { categories: ['tvs'], only: [OLD_KEY, 'z:nope:x'] });
  const byKey = Object.fromEntries(dry.blocked.map(b => [b.model_key, b.reasons.join('; ')]));
  assert.equal(byKey[OLD_KEY], `no master row (renamed to ${NEW_KEY})`);
  assert.equal(byKey['z:nope:x'], 'no master row');
  await assert.rejects(
    runCrawledPublish(client, {
      categories: ['tvs'],
      only: [OLD_KEY, 'z:nope:x'],
      apply: true,
      expect: 0,
    }),
    (err: Error) =>
      err.message ===
      `--only names no master: ${OLD_KEY} (renamed to ${NEW_KEY}), z:nope:x: nothing written`
  );
});
