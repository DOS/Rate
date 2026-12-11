/**
 * DOS/Rate#2511: the re-key job's counts selected `id` on rate.place_details, which has no `id`
 * column (master_id is its key). PostgREST answered a HEAD 400 with an empty body and the dry
 * run died with "count place_details: ". The fake client below knows each table's columns and
 * rejects a select, filter or order on a column that is not there, as PostgREST does.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSupabaseRekeyStore,
  describeDbError,
  type RekeyStore,
} from '../jobs/rekey-previous-slugs.js';
import type { RateSupabaseClient } from '../types.js';

/** Columns per table as the migrations define them (only those the job touches). */
const SCHEMA: Record<string, readonly string[]> = {
  master_products: ['id', 'model_key', 'slug', 'status', 'item_id', 'metadata', 'updated_at'],
  items: ['id', 'item_key', 'slug', 'status', 'metadata', 'updated_at', 'category_id'],
  products: ['id', 'cluster_id', 'item_id', 'variant_source', 'updated_at'],
  price_alerts: ['id', 'master_product_id', 'client_fingerprint', 'updated_at'],
  place_details: ['master_id', 'place_key', 'branch_group_key'],
  product_points: ['id', 'master_id', 'kind', 'label'],
  review_points: ['id', 'review_id', 'cluster_id', 'kind', 'body'],
  reviews: ['id', 'item_id', 'product_id'],
  expert_citations: ['id', 'master_product_id', 'item_id', 'source_id', 'status', 'updated_at'],
  item_relations: [
    'id',
    'source_item_id',
    'target_item_id',
    'relation_type',
    'role_label',
    'phase_or_scope',
    'status',
    'updated_at',
  ],
};

interface Rejection {
  table: string;
  column: string;
  via: string;
}

function fakeSupabase(rejections: Rejection[]): RateSupabaseClient {
  const from = (table: string) => {
    const columns = SCHEMA[table];
    let head = false;
    let bad: string | null = null;
    const check = (names: string[], via: string) => {
      for (const raw of names) {
        const name = raw.trim();
        if (!name) continue;
        // `*` is a select list only: as a filter or order column PostgREST answers 400.
        if (name === '*' && via === 'select') continue;
        if (!columns || !columns.includes(name)) {
          rejections.push({ table, column: name, via });
          bad ??= name;
        }
      }
    };
    const builder: Record<string, unknown> = {};
    const chain =
      (via: string, pick: (args: unknown[]) => string[]) =>
      (...args: unknown[]) => {
        check(pick(args), via);
        return builder;
      };
    builder.select = (cols: string, opts?: { head?: boolean }) => {
      head = Boolean(opts?.head);
      check(String(cols).split(','), 'select');
      return builder;
    };
    for (const op of ['eq', 'neq', 'is', 'in', 'contains', 'order']) {
      builder[op] = chain(op, args => [String(args[0])]);
    }
    builder.or = chain('or', args =>
      String(args[0])
        .split(',')
        .map(part => part.split('.')[0]!)
    );
    for (const op of ['range', 'limit']) builder[op] = () => builder;
    // An update's payload names columns too.
    builder.update = (payload: Record<string, unknown>) => {
      check(Object.keys(payload), 'update');
      return builder;
    };
    // A read finds one row (so patchRow goes on to update it); a count has no body.
    const row = Object.fromEntries(
      (columns ?? []).map(column => [
        column,
        column === 'updated_at' || column === 'metadata' ? null : 'x',
      ])
    );
    builder.then = (resolve: (value: unknown) => unknown) =>
      resolve(
        bad
          ? // A HEAD request has no body, so the 400 carries an empty message.
            {
              data: null,
              count: null,
              error: {
                message: head ? '' : `column ${table}.${bad} does not exist`,
                code: head ? '' : '42703',
              },
              status: 400,
            }
          : { data: head ? null : [row], count: 0, error: null }
      );
    return builder;
  };
  return { from, rpc: async () => ({ data: null, error: null }) } as unknown as RateSupabaseClient;
}

async function everyRead(store: RekeyStore): Promise<void> {
  await store.findMasterByKey('a:b:c');
  await store.findMasterBySlug('a-b');
  await store.findItemById('i1');
  await store.findItemByKey('a:b');
  await store.findItemBySlug('a-b');
  await store.findItemsWithPreviousSlug('a-b');
  await store.countListings('m1');
  await store.countManualListings('m1');
  await store.countItemListings('i1');
  await store.countAlerts('m1');
  await store.countAlertCollisions('m1', 'm2');
  await store.countMastersOfItem('i1', 'm1');
  await store.countReferences('m1', 'i1');
  await store.countReferences('m1', null);
  await store.listListings('m1');
  await store.listAlerts('m1');
  // DOS/Rate#3460: the relation reads and writes name real item_relations columns too.
  await store.findItemCategory('i1');
  await store.listItemRelations('i1');
  assert.equal(await store.moveItemRelations('x', 'i2', ['r1']), 1);
  assert.equal(await store.archiveItemRelations('i1', ['r1']), 1);
  // DOS/Rate#3649: the citation read and move name real expert_citations columns too.
  await store.listExpertCitations('m1', 'i1');
  await store.listExpertCitations('m1', null);
  assert.equal(await store.moveExpertCitations('m1', 'm2', 'i2', ['c1']), 1);
  // patchRow reads the row by id, then updates it guarded by its key and updated_at.
  assert.equal(
    await store.updateItem('i1', { slug: 's', metadataMerge: { previous_slugs: ['a'] } }, 'a:b', {
      previousSlugs: [],
    }),
    1
  );
  assert.equal(
    await store.updateMaster(
      'm1',
      { status: 'archived', metadataMerge: { rekeyed_into: 'k' } },
      'a:b:c'
    ),
    1
  );
  assert.equal(await store.moveListings('m1', 'm2', 'i2'), 1);
  assert.equal(await store.moveAlerts('m1', 'm2'), 1);
  await store.refreshStats('m1', 'i1');
}

test('every read and count of the job selects and filters columns that exist', async () => {
  const rejections: Rejection[] = [];
  await everyRead(createSupabaseRekeyStore(fakeSupabase(rejections)));
  assert.deepEqual(rejections, []);
});

test('the fake rejects `*` as a filter column but allows it in a select list', async () => {
  const rejections: Rejection[] = [];
  const query = fakeSupabase(rejections).from('items') as unknown as {
    select: (c: string) => { eq: (c: string, v: string) => unknown };
  };
  query.select('*').eq('*', 'x');
  assert.deepEqual(rejections, [{ table: 'items', column: '*', via: 'eq' }]);
});

test('the fake rejects a column a table lacks (select id on place_details, as before the fix)', async () => {
  const rejections: Rejection[] = [];
  const client = fakeSupabase(rejections);
  const result = (await client
    .from('place_details')
    .select('id', { count: 'exact', head: true })
    .eq('master_id', 'm1')) as { error: { message: string } };
  assert.equal(result.error.message, '');
  assert.deepEqual(rejections, [{ table: 'place_details', column: 'id', via: 'select' }]);
});

test('an API error with an empty message still says what failed', async () => {
  const failing = {
    from: () => {
      const builder: Record<string, unknown> = {};
      for (const op of ['select', 'eq', 'or', 'is']) builder[op] = () => builder;
      builder.then = (resolve: (value: unknown) => unknown) =>
        resolve({ data: null, count: null, error: { message: '', code: '' }, status: 400 });
      return builder;
    },
  } as unknown as RateSupabaseClient;
  const store = createSupabaseRekeyStore(failing);
  // The Supabase client puts `status` beside `error`: an empty message still names the 400.
  await assert.rejects(store.countReferences('m1', null), /count place_details: HTTP 400/);
  assert.equal(describeDbError({ message: '', status: 400 }), 'HTTP 400');
  assert.equal(
    describeDbError({ message: 'boom', code: '42703', details: 'd', hint: 'h' }),
    'boom; code 42703; details: d; hint: h'
  );
  assert.equal(describeDbError({}), 'no error detail returned by the API');
});

test('#3649 moveExpertCitations updates only citations still on the old master', async () => {
  const calls: Array<[string, ...unknown[]]> = [];
  const builder: Record<string, unknown> = {};
  for (const op of ['update', 'in', 'eq', 'select']) {
    builder[op] = (...args: unknown[]) => {
      calls.push([op, ...args]);
      return builder;
    };
  }
  builder.then = (resolve: (value: unknown) => unknown) =>
    resolve({ data: [{ id: 'c1' }], error: null });
  const client = {
    from: (table: string) => {
      calls.push(['from', table]);
      return builder;
    },
  } as unknown as RateSupabaseClient;
  const changed = await createSupabaseRekeyStore(client).moveExpertCitations(
    'm-old',
    'm-new',
    'i-new',
    ['c1']
  );
  assert.equal(changed, 1);
  assert.deepEqual(calls, [
    ['from', 'expert_citations'],
    ['update', { master_product_id: 'm-new', item_id: 'i-new' }],
    ['in', 'id', ['c1']],
    // The guard a concurrent writer's move relies on: a citation no longer on the old master is skipped.
    ['eq', 'master_product_id', 'm-old'],
    ['select', 'id'],
  ]);
});

test('#3649 a failing citation batch says how many earlier batches already moved', async () => {
  let batch = 0;
  const builder: Record<string, unknown> = {};
  for (const op of ['update', 'in', 'eq', 'select']) builder[op] = () => builder;
  builder.then = (resolve: (value: unknown) => unknown) => {
    batch += 1;
    resolve(
      batch === 1
        ? { data: Array.from({ length: 100 }, (_, i) => ({ id: `c${i}` })), error: null }
        : { data: null, error: { message: 'boom', code: '23505' } }
    );
  };
  const client = { from: () => builder } as unknown as RateSupabaseClient;
  const ids = Array.from({ length: 150 }, (_, i) => `c${i}`);
  await assert.rejects(
    createSupabaseRekeyStore(client).moveExpertCitations('m-old', 'm-new', 'i-new', ids),
    /boom; code 23505 \(100 citation\(s\) in earlier batches were already moved/
  );
});
