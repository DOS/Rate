/**
 * DOS/Rate#2530: the Item roll-up repair job. A fake rate client serves `items` and
 * `master_products` pages and records `refresh_item_stats` calls.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findStaleItemRollups,
  parseItemRollupArgs,
  repairItemRollupsWith,
} from '../jobs/refresh-item-rollups.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

function fakeClient(items: Row[], variants: Row[], failFor?: string) {
  const rpcCalls: string[] = [];
  const client = {
    from(table: string) {
      const eq: Array<[string, unknown]> = [];
      let gtMin = false;
      let notNullItem = false;
      let range: [number, number] = [0, 999];
      const builder = {
        select: () => builder,
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
        gt() {
          gtMin = true;
          return builder;
        },
        not() {
          notNullItem = true;
          return builder;
        },
        order: () => builder,
        range(from: number, to: number) {
          range = [from, to];
          const source = table === 'items' ? items : variants;
          const rows = source
            .filter(r => eq.every(([c, v]) => r[c] === v))
            .filter(r => !gtMin || Number(r.min_price) > 0)
            .filter(r => !notNullItem || r.item_id != null)
            .slice(range[0], range[1] + 1);
          return Promise.resolve({ data: rows, error: null });
        },
      };
      return builder;
    },
    rpc(fn: string, args: { p_item_id: string }) {
      assert.equal(fn, 'refresh_item_stats');
      rpcCalls.push(args.p_item_id);
      return Promise.resolve({
        error: args.p_item_id === failFor ? { message: 'boom' } : null,
      });
    },
  };
  return { client: client as unknown as RateSupabaseClient, rpcCalls };
}

const item = (id: string, min: number, max: number, n: number, status = 'published'): Row => ({
  id,
  slug: `slug-${id}`,
  status,
  min_price: min,
  max_price: max,
  price_variant_count: n,
});
const variant = (
  id: string,
  itemId: string | null,
  min: number,
  max: number,
  status = 'published'
): Row => ({ id, item_id: itemId, min_price: min, max_price: max, status });

const items = [
  item('ok', 100, 300, 2),
  item('zero', 0, 0, 0),
  item('nopriced', 0, 0, 0),
  item('draft-item', 0, 0, 0, 'draft'),
  item('wrongmax', 100, 100, 1),
];
const variants = [
  variant('v1', 'ok', 100, 200),
  variant('v2', 'ok', 150, 300),
  variant('v3', 'zero', 500, 700),
  variant('v4', 'nopriced', 0, 0),
  variant('v5', 'draft-item', 900, 900, 'draft'),
  variant('v6', 'wrongmax', 100, 250),
  variant('v7', null, 10, 10),
];

test('parseItemRollupArgs is strict', () => {
  assert.deepEqual(parseItemRollupArgs([]), { apply: false });
  assert.deepEqual(parseItemRollupArgs(['--expect', '3']), { apply: false, expect: 3 });
  assert.deepEqual(parseItemRollupArgs(['--apply', '--expect', '0']), { apply: true, expect: 0 });
  assert.throws(() => parseItemRollupArgs(['--apply']), /--apply needs --expect/);
  assert.throws(() => parseItemRollupArgs(['--expect=1']), /Unknown argument/);
  assert.throws(() => parseItemRollupArgs(['--expect', '1x']), /whole number/);
  assert.throws(() => parseItemRollupArgs(['--expect']), /needs a value/);
  assert.throws(() => parseItemRollupArgs(['--expect', '1', '--expect', '2']), /repeated/);
  assert.throws(() => parseItemRollupArgs(['--apply', '--apply', '--expect', '1']), /repeated/);
});

test('findStaleItemRollups flags only published Items whose roll-up differs from their published variants', async () => {
  const { client } = fakeClient(items, variants);
  const { scanned, stale } = await findStaleItemRollups(client);
  assert.equal(scanned, 4);
  assert.deepEqual(stale.map(s => s.id).sort(), ['wrongmax', 'zero']);
  assert.deepEqual(stale.find(s => s.id === 'zero')!.expected, { min: 500, max: 700, variants: 1 });
  assert.deepEqual(stale.find(s => s.id === 'wrongmax')!.expected, {
    min: 100,
    max: 250,
    variants: 1,
  });
});

test('a dry run reports the count and writes nothing', async () => {
  const { client, rpcCalls } = fakeClient(items, variants);
  const r = await repairItemRollupsWith(client, { apply: false });
  assert.equal(r.stale.length, 2);
  assert.equal(r.refreshed, 0);
  assert.deepEqual(rpcCalls, []);
});

test('--expect that does not match stops before any write', async () => {
  const { client, rpcCalls } = fakeClient(items, variants);
  await assert.rejects(
    repairItemRollupsWith(client, { apply: true, expect: 3 }),
    /does not match the plan \(2 stale/
  );
  assert.deepEqual(rpcCalls, []);
});

test('--apply refreshes exactly the stale Items', async () => {
  const { client, rpcCalls } = fakeClient(items, variants);
  const r = await repairItemRollupsWith(client, { apply: true, expect: 2 });
  assert.equal(r.refreshed, 2);
  assert.deepEqual([...rpcCalls].sort(), ['wrongmax', 'zero']);
});

test('a failing refresh stops the run and says how many were done', async () => {
  const { client } = fakeClient(items, variants, 'wrongmax');
  await assert.rejects(
    repairItemRollupsWith(client, { apply: true, expect: 2 }),
    /refresh_item_stats failed for slug-wrongmax: boom \(1 refreshed before it\)/
  );
});

test('a clean database has nothing to repair', async () => {
  const { client } = fakeClient(
    [item('ok', 100, 300, 2)],
    [variant('v1', 'ok', 100, 300), variant('v2', 'ok', 150, 200)]
  );
  const r = await repairItemRollupsWith(client, { apply: true, expect: 0 });
  assert.deepEqual(r, { scanned: 1, stale: [], refreshed: 0 });
});
