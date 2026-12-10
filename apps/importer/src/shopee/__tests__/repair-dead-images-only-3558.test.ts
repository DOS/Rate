/**
 * DOS/Rate#3558: repair-dead-images takes `--only <model_key,...>` so an apply plans exactly the
 * masters the approved dry run named.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImageProbe } from '../image-probe.js';
import {
  parseDeadImageArgs,
  planDeadImageRepairs,
  repairDeadImagesWith,
} from '../jobs/repair-dead-images.js';
import type { RateSupabaseClient } from '../types.js';

const DEAD = 'https://dead.example/x.png';
const LIVE = 'https://live.example/y.png';
const probe: ImageProbe = async url => (url === DEAD ? 'dead' : 'ok');

type Row = Record<string, unknown>;

/** A master with only a dead picture and a listing that has a live one. */
const master = (n: number, key: string): Row => ({
  id: `m${n}`,
  slug: `slug-${n}`,
  model_key: key,
  images: [DEAD],
  thumbnail: DEAD,
});

function fakeClient(masters: Row[]) {
  const updates: string[] = [];
  const client = {
    from(table: string) {
      let isUpdate = false;
      let id = '';
      const builder: Record<string, unknown> = {
        select: () => builder,
        update: () => {
          isUpdate = true;
          return builder;
        },
        eq: (col: string, val: unknown) => {
          if (col === 'id') id = String(val);
          return builder;
        },
        order: () => builder,
        range: () => builder,
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
          if (isUpdate) {
            updates.push(`${table}:${id}`);
            return Promise.resolve({ data: [{ id }], error: null }).then(resolve, reject);
          }
          const data = table === 'master_products' ? masters : [{ images: [LIVE] }];
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, updates };
}

const masters = () => [master(1, 'a:one'), master(2, 'b:two'), master(3, 'c:three')];

test('#3558 parseDeadImageArgs reads --only and refuses a blank or repeated one', () => {
  assert.deepEqual(parseDeadImageArgs(['--only', 'a:one, b:two,a:one']), {
    apply: false,
    only: ['a:one', 'b:two'],
  });
  for (const bad of [
    ['--only'],
    ['--only', 'a,,b'],
    ['--only', 'a b'],
    ['--only', 'a', '--only', 'b'],
  ]) {
    assert.throws(() => parseDeadImageArgs(bad), Error, bad.join(' '));
  }
  assert.throws(() => parseDeadImageArgs(['--only', 'a,,b']), /comma-separated list of model_keys/);
});

test('#3558 --only restricts the plan to the named masters', async () => {
  const { client } = fakeClient(masters());
  const all = await planDeadImageRepairs(client, probe);
  assert.deepEqual(
    all.replace.map(r => r.modelKey),
    ['a:one', 'b:two', 'c:three']
  );
  const pinned = await planDeadImageRepairs(client, probe, ['b:two']);
  assert.equal(pinned.scanned, 1);
  assert.deepEqual(
    pinned.replace.map(r => r.modelKey),
    ['b:two']
  );
});

test('#3558 --only: an apply with the pinned list writes only those masters', async () => {
  const { client, updates } = fakeClient(masters());
  const result = await repairDeadImagesWith(
    client,
    { apply: true, expect: 2, only: ['a:one', 'c:three'] },
    probe
  );
  assert.equal(result.written, 2);
  assert.deepEqual(updates, ['master_products:m1', 'master_products:m3']);
});

test('#3558 --only: an unknown key is reported and nothing is written', async () => {
  const { client, updates } = fakeClient(masters());
  await assert.rejects(
    repairDeadImagesWith(client, { apply: true, expect: 1, only: ['a:one', 'z:nope'] }, probe),
    /--only names no published product master: z:nope/
  );
  assert.deepEqual(updates, []);
});
