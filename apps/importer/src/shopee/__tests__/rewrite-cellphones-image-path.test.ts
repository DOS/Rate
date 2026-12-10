/**
 * DOS/Rate#3163: the guarded rewrite-cellphones-image-path job. A fake rate client serves
 * `master_products` and `products`, pages them, applies `update ... eq ... select` to its rows and
 * records every condition; a fake probe stands in for the CDN.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ImageProbe } from '../image-probe.js';
import {
  buildSnapshot,
  createFileSnapshotWriter,
  parseRewriteArgs,
  parseSnapshot,
  pgTextArrayLiteral,
  planRevert,
  planRewrite,
  rewriteCellphonesImagePathWith,
  rewriteCellphonesUrl,
  rowKey,
  type RewriteArgs,
  type RewriteSnapshot,
  type SnapshotWriter,
} from '../jobs/rewrite-cellphones-image-path.js';
import { onlyHint } from '../only-filter.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;
interface Tables {
  master_products: Row[];
  items: Row[];
  products: Row[];
}
interface FakeOpts {
  /** Pages repeat the last row of the page before, as offset paging does when a row is inserted. */
  repeatAcrossPages?: boolean;
  failUpdateOn?: string;
  beforeUpdate?: (key: string, tables: Tables) => void;
}

const CDN = 'https://cdn2.cellphones.com.vn';
const oldUrl = (f: string) => `${CDN}/media/catalog/product/${f}`;
const ogUrl = (f: string) => `${CDN}/x/media//${f}`;
const newUrl = (f: string) => `${CDN}/x/media/catalog/product/${f}`;
const sizedUrl = (f: string) => `${CDN}/200x/media/catalog/product/${f}`;

function fakeClient(tables: Tables, opts: FakeOpts = {}) {
  const writes: string[] = [];
  const conditions: string[] = [];
  const reads: string[] = [];
  const client = {
    from(table: keyof Tables) {
      const rows = tables[table];
      const eq: Array<[string, unknown]> = [];
      let inFilter: [string, unknown[]] | null = null;
      let range: [number, number] | null = null;
      let updateValues: Row | null = null;
      const matches = (r: Row, [c, v]: [string, unknown]) => {
        const cur = r[c];
        return Array.isArray(cur) ? pgTextArrayLiteral(cur as string[]) === v : cur === v;
      };
      const matching = () =>
        rows
          .filter(r => eq.every(cond => matches(r, cond)))
          .filter(r => !inFilter || inFilter[1].includes(r[inFilter[0]]));
      const builder = {
        select(cols: string) {
          if (updateValues === null) {
            reads.push(`${table}:${cols}`);
            return builder;
          }
          const values = updateValues;
          const id = String(eq.find(([c]) => c === 'id')?.[1] ?? '');
          conditions.push(`${table}:${id}:${eq.map(([c, v]) => `${c}=${String(v)}`).join(' & ')}`);
          opts.beforeUpdate?.(`${table}:${id}`, tables);
          if (opts.failUpdateOn === `${table}:${id}`) {
            return Promise.resolve({ data: null, error: { message: 'boom' } });
          }
          const hit = matching();
          for (const r of hit) Object.assign(r, values);
          if (hit.length > 0) writes.push(`${table}:${id}:${Object.keys(values).join(',')}`);
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null });
        },
        order(_c: string) {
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
        update(values: Row) {
          updateValues = values;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
        then(resolve: (v: unknown) => void) {
          const hit = matching().map(r => ({ ...r }));
          const from =
            range && opts.repeatAcrossPages && range[0] > 0 ? range[0] - 1 : (range?.[0] ?? 0);
          resolve({ data: range ? hit.slice(from, range[1] + 1) : hit, error: null });
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes, conditions, reads };
}

/** The CDN: `/x/` and `/200x/` URLs work, the two dead shapes are 404, `.../broken` is 500. */
const probe: ImageProbe = async url => {
  if (url.includes('broken')) return { verdict: 'unknown', reason: 'http 500' };
  if (url.includes('/x/media/catalog/') || url.includes('/200x/')) return { verdict: 'ok' };
  if (url.includes('cellphones.com.vn')) return { verdict: 'dead', reason: 'http 404' };
  return { verdict: 'unknown', reason: 'request failed' };
};

const baseArgs = (over: Partial<RewriteArgs> = {}): RewriteArgs => ({ apply: false, ...over });

const memoryWriter = () => {
  const snapshots: RewriteSnapshot[] = [];
  const writer: SnapshotWriter = async s => {
    snapshots.push(s);
    return '/memory/snapshot.json';
  };
  return { writer, snapshots };
};

/** Production's shapes: masters with an old thumbnail, listings with the 200x + og pair or an old one. */
const fresh = (): Tables => ({
  master_products: [
    {
      id: 'm1',
      thumbnail: oldUrl('a/b/one.png'),
      images: [oldUrl('a/b/one.png')],
      status: 'published',
    },
    {
      id: 'm2',
      thumbnail: sizedUrl('c/d/two.png'),
      images: [sizedUrl('c/d/two.png'), ogUrl('c/d/two.png')],
      status: 'archived',
    },
    { id: 'm3', thumbnail: null, images: [], status: 'published' },
    {
      id: 'm4',
      thumbnail: 'https://other.example/x.png',
      images: ['https://other.example/x.png'],
      status: 'published',
    },
  ],
  items: [
    {
      id: 'i1',
      thumbnail: oldUrl('a/b/one.png'),
      images: [oldUrl('a/b/one.png')],
    },
  ],
  products: [
    { id: 'p1', images: [oldUrl('a/b/one.png')] },
    { id: 'p2', images: [sizedUrl('c/d/two.png'), ogUrl('c/d/two.png')] },
    { id: 'p3', images: [newUrl('e/f/three.png')] },
    { id: 'p4', images: [] },
  ],
});

test('rewriteCellphonesUrl rewrites the two dead shapes and nothing else', () => {
  assert.equal(rewriteCellphonesUrl(oldUrl('g/r/group_954.png')), newUrl('g/r/group_954.png'));
  assert.equal(rewriteCellphonesUrl(ogUrl('g/r/group_954.png')), newUrl('g/r/group_954.png'));
  assert.equal(rewriteCellphonesUrl(oldUrl('m/a/file%20x.jpg')), newUrl('m/a/file%20x.jpg'));
  // Production has file paths whose second segment is an underscore (`/1/_/1_720_3.png`).
  assert.equal(rewriteCellphonesUrl(ogUrl('1/_/1_720_3.png')), newUrl('1/_/1_720_3.png'));
  for (const url of [
    newUrl('a/b.png'),
    sizedUrl('a/b.png'),
    `${CDN}/insecure/rs:fill:0:358/q:90/plain/https://cellphones.com.vn/media/catalog/product/g/r/x.png`,
    `${CDN}/media/catalog/product/`,
    `${CDN}/media/catalog/product/a/../b.png`,
    `${CDN}/media/catalog/product//a.png`,
    `${oldUrl('a/b.png')}?v=1`,
    `${oldUrl('a/b.png')}#x`,
    `http://cdn2.cellphones.com.vn/media/catalog/product/a.png`,
    `https://cellphones.com.vn/media/catalog/product/a.png`,
    `https://cdn2.cellphones.com.vn.evil.example/media/catalog/product/a.png`,
    `https://u:p@cdn2.cellphones.com.vn/media/catalog/product/a.png`,
    `https://cdn2.cellphones.com.vn:8443/media/catalog/product/a.png`,
    `https://CDN2.cellphones.com.vn/media/catalog/product/a.png`,
    `https://cdn2.cellphones%2ecom.vn/media/catalog/product/a.png`,
    `https://cdn2.cellphones.com.vn\\@evil.example/media/catalog/product/a.png`,
    `${CDN}/media/catalog/product/a b.png`,
    `${CDN}/media/catalog/product/a\u0000.png`,
    'https://other.example/media/catalog/product/a.png',
    '',
    'not a url',
  ]) {
    assert.equal(rewriteCellphonesUrl(url), null, url);
  }
  assert.equal(rewriteCellphonesUrl(`${CDN}/media/catalog/product/${'a'.repeat(600)}.png`), null);
  assert.equal(rewriteCellphonesUrl(5 as unknown as string), null);
});

test('parseRewriteArgs is strict', () => {
  assert.deepEqual(parseRewriteArgs([]), { apply: false });
  assert.deepEqual(parseRewriteArgs(['--apply', '--expect', '5', '--snapshot-dir', 'snap']), {
    apply: true,
    expect: 5,
    snapshotDir: 'snap',
  });
  assert.deepEqual(parseRewriteArgs(['--revert', 's.json']), { apply: false, revert: 's.json' });
  for (const bad of [
    ['--apply'],
    ['--expect', '1'],
    ['--apply', '--expect', 'x'],
    ['--apply', '--expect', '-1'],
    ['--apply', '--apply', '--expect', '1'],
    ['--apply', '--expect', '1', '--expect', '1'],
    ['--snapshot-dir', 'd'],
    ['--apply', '--expect', '1', '--snapshot-dir'],
    ['--apply=1'],
    ['--revert'],
    ['--revert', ' '],
    ['--revert', 'a', '--revert', 'b'],
    ['--keys', 'a'],
    ['extra'],
  ]) {
    assert.throws(() => parseRewriteArgs(bad), Error, bad.join(' '));
  }
});

test('planRewrite counts per table and rewrites only dead shapes that have a working new URL', async () => {
  const { client, reads } = fakeClient(fresh());
  const plan = await planRewrite(client, probe);
  assert.deepEqual(
    plan.changes.map(c => `${c.table}:${c.id}`),
    ['master_products:m1', 'master_products:m2', 'items:i1', 'products:p1', 'products:p2']
  );
  const m1 = plan.changes[0]!;
  assert.deepEqual(m1.thumbnail, { from: oldUrl('a/b/one.png'), to: newUrl('a/b/one.png') });
  assert.deepEqual(m1.images, { from: [oldUrl('a/b/one.png')], to: [newUrl('a/b/one.png')] });
  // The 200x + og pair: only the og shape is rewritten, the working 200x stays, and the master thumbnail is untouched.
  const m2 = plan.changes[1]!;
  assert.equal(m2.thumbnail, undefined);
  assert.deepEqual(m2.images, {
    from: [sizedUrl('c/d/two.png'), ogUrl('c/d/two.png')],
    to: [sizedUrl('c/d/two.png'), newUrl('c/d/two.png')],
  });
  assert.deepEqual(plan.counts.master_products, { scanned: 4, withDeadShape: 2, rows: 2, urls: 3 });
  assert.deepEqual(plan.counts.items, { scanned: 1, withDeadShape: 1, rows: 1, urls: 2 });
  assert.deepEqual(plan.counts.products, { scanned: 4, withDeadShape: 2, rows: 2, urls: 2 });
  assert.equal(plan.left.length, 0);
  assert.deepEqual(reads, [
    'master_products:id, images, thumbnail',
    'items:id, images, thumbnail',
    'products:id, images',
  ]);
});

test('a URL whose new form does not probe ok, or whose old form still works, is left alone with a reason', async () => {
  const tables: Tables = {
    master_products: [
      { id: 'm1', thumbnail: oldUrl('x/broken.png'), images: [oldUrl('x/broken.png')] },
      { id: 'm2', thumbnail: oldUrl('a/b/dead.png'), images: [oldUrl('a/b/dead.png')] },
    ],
    items: [],
    products: [{ id: 'p1', images: [oldUrl('a/b/dead.png'), oldUrl('x/broken.png')] }],
  };
  const { client } = fakeClient(tables);
  const bothFail: ImageProbe = async url =>
    url.includes('/x/')
      ? { verdict: 'dead', reason: 'http 404' }
      : { verdict: 'dead', reason: 'http 404' };
  const plan = await planRewrite(client, bothFail);
  assert.equal(plan.changes.length, 0);
  assert.match(plan.left[0]!.reason, /the new URL does not probe ok \(http 404\); old is http 404/);
  assert.equal(plan.counts.master_products.withDeadShape, 2);
  assert.equal(plan.counts.master_products.rows, 0);

  const oldWorks: ImageProbe = async url =>
    url.includes('/x/') ? { verdict: 'ok' } : { verdict: 'ok' };
  const kept = await planRewrite(client, oldWorks);
  assert.equal(kept.changes.length, 0);
  assert.match(kept.left[0]!.reason, /old URL still works/);

  // An unknown answer for the new URL is not enough.
  const unknownNew: ImageProbe = async url =>
    url.includes('/x/')
      ? { verdict: 'unknown', reason: 'http 503' }
      : { verdict: 'dead', reason: 'http 404' };
  const none = await planRewrite(client, unknownNew);
  assert.equal(none.changes.length, 0);
  assert.match(none.left[0]!.reason, /http 503/);
});

test('one row with a mix: working ones are rewritten, a failing one stays', async () => {
  const tables: Tables = {
    master_products: [],
    items: [],
    products: [{ id: 'p1', images: [oldUrl('a/b/one.png'), oldUrl('x/broken.png')] }],
  };
  const { client } = fakeClient(tables);
  const plan = await planRewrite(client, probe);
  assert.deepEqual(plan.changes[0]!.images, {
    from: [oldUrl('a/b/one.png'), oldUrl('x/broken.png')],
    to: [newUrl('a/b/one.png'), oldUrl('x/broken.png')],
  });
  assert.equal(plan.left.length, 1);
  assert.equal(plan.counts.products.urls, 1);
});

test('a list is deduplicated only when a rewrite happened in it', async () => {
  const tables: Tables = {
    master_products: [],
    items: [],
    products: [
      { id: 'p1', images: [oldUrl('a/b/one.png'), newUrl('a/b/one.png')] },
      { id: 'p2', images: [newUrl('e/f/three.png'), newUrl('e/f/three.png')] },
    ],
  };
  const { client } = fakeClient(tables);
  const plan = await planRewrite(client, probe);
  assert.deepEqual(
    plan.changes.map(c => c.id),
    ['p1']
  );
  assert.deepEqual(plan.changes[0]!.images!.to, [newUrl('a/b/one.png')]);
});

test('dry run writes nothing; apply writes only the changed columns with id and old values as conditions; idempotent', async () => {
  const tables = fresh();
  const { client, writes, conditions } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  const opts = { probe, writeSnapshot: writer };
  const dry = await rewriteCellphonesImagePathWith(client, baseArgs(), opts);
  assert.equal(dry.written, 0);
  assert.equal(writes.length, 0);
  assert.equal(snapshots.length, 0);

  const done = await rewriteCellphonesImagePathWith(
    client,
    baseArgs({ apply: true, expect: 5 }),
    opts
  );
  assert.equal(done.written, 5);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]!.rows.length, 5);
  assert.deepEqual(writes, [
    'master_products:m1:images,thumbnail',
    'master_products:m2:images',
    'items:i1:images,thumbnail',
    'products:p1:images',
    'products:p2:images',
  ]);
  assert.equal(
    conditions[0],
    `master_products:m1:id=m1 & images=${pgTextArrayLiteral([oldUrl('a/b/one.png')])} & thumbnail=${oldUrl('a/b/one.png')}`
  );
  assert.ok(
    !conditions[1]!.includes('thumbnail'),
    'an unchanged thumbnail is neither written nor guarded'
  );
  assert.deepEqual(tables.master_products[0], {
    id: 'm1',
    thumbnail: newUrl('a/b/one.png'),
    images: [newUrl('a/b/one.png')],
    status: 'published',
  });
  // Archived master, other hosts and rows without pictures are untouched or unaffected.
  assert.equal(tables.master_products[3]!.thumbnail, 'https://other.example/x.png');

  const again = await rewriteCellphonesImagePathWith(
    client,
    baseArgs({ apply: true, expect: 0 }),
    opts
  );
  assert.equal(again.written, 0);
  assert.equal(snapshots.length, 1);
});

test('--expect that does not match stops before any write or snapshot', async () => {
  const { client, writes } = fakeClient(fresh());
  const { writer, snapshots } = memoryWriter();
  await assert.rejects(
    rewriteCellphonesImagePathWith(client, baseArgs({ apply: true, expect: 6 }), {
      probe,
      writeSnapshot: writer,
    }),
    /--expect 6 does not match the plan \(5 row\(s\)\): nothing written/
  );
  assert.equal(writes.length, 0);
  assert.equal(snapshots.length, 0);
});

test('a snapshot that cannot be written means no write', async () => {
  const { client, writes } = fakeClient(fresh());
  await assert.rejects(
    rewriteCellphonesImagePathWith(client, baseArgs({ apply: true, expect: 5 }), {
      probe,
      writeSnapshot: async () => {
        throw new Error('disk full');
      },
    }),
    /disk full/
  );
  assert.equal(writes.length, 0);
});

test('a row edited between the read and the write stops the run and says how many were written', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, {
    beforeUpdate: (key, t) => {
      if (key === 'products:p1') t.products[0]!.images = [oldUrl('a/b/other.png')];
    },
  });
  const { writer } = memoryWriter();
  await assert.rejects(
    rewriteCellphonesImagePathWith(client, baseArgs({ apply: true, expect: 5 }), {
      probe,
      writeSnapshot: writer,
    }),
    /Updating products p1 changed 0 row\(s\), not 1: it was edited since the read \(3 written before it\)/
  );
  assert.deepEqual(tables.products[0]!.images, [oldUrl('a/b/other.png')]);
});

test('a master whose thumbnail was edited since the read is not overwritten', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, {
    beforeUpdate: (key, t) => {
      if (key === 'master_products:m1')
        t.master_products[0]!.thumbnail = 'https://other.example/n.png';
    },
  });
  const { writer } = memoryWriter();
  await assert.rejects(
    rewriteCellphonesImagePathWith(client, baseArgs({ apply: true, expect: 5 }), {
      probe,
      writeSnapshot: writer,
    }),
    /Updating master_products m1 changed 0 row\(s\)/
  );
  assert.equal(tables.master_products[0]!.thumbnail, 'https://other.example/n.png');
});

test('an update error stops the run with the written count', async () => {
  const { client } = fakeClient(fresh(), { failUpdateOn: 'products:p1' });
  const { writer } = memoryWriter();
  await assert.rejects(
    rewriteCellphonesImagePathWith(client, baseArgs({ apply: true, expect: 5 }), {
      probe,
      writeSnapshot: writer,
    }),
    /Updating products p1 failed: boom \(3 written before it\)/
  );
});

test('--revert puts the old values back, only while every written column still has the new value', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  await rewriteCellphonesImagePathWith(client, baseArgs({ apply: true, expect: 5 }), {
    probe,
    writeSnapshot: writer,
  });
  const text = JSON.stringify(snapshots[0]);
  // m2 archived and edited since, p1 never written (still old), m1 reverted by hand to the old thumbnail only.
  tables.master_products[1]!.images = [sizedUrl('c/d/two.png')];
  tables.products[0]!.images = [oldUrl('a/b/one.png')];
  tables.master_products[0]!.thumbnail = oldUrl('a/b/one.png');
  const revertOpts = { writeSnapshot: writer, readSnapshotFile: async () => text };
  const dry = await rewriteCellphonesImagePathWith(
    client,
    baseArgs({ revert: 's.json' }),
    revertOpts
  );
  assert.deepEqual(
    dry.plan.changes.map(c => `${c.table}:${c.id}`),
    ['products:p2', 'items:i1']
  );
  const why = dry.plan.left.map(l => `${l.table}:${l.id}:${l.reason}`);
  assert.ok(
    why.some(w => /products:p1:images are at the old value already/.test(w)),
    why.join('|')
  );
  assert.ok(
    why.some(w => /master_products:m2:images were edited since/.test(w)),
    why.join('|')
  );
  assert.ok(
    why.some(w => /master_products:m1:images .*/.test(w) || /master_products:m1:thumbnail/.test(w))
  );
  assert.equal(dry.written, 0);

  await assert.rejects(
    rewriteCellphonesImagePathWith(
      client,
      baseArgs({ revert: 's.json', apply: true, expect: 3 }),
      revertOpts
    ),
    /does not match the plan \(2 row\(s\)\)/
  );
  const done = await rewriteCellphonesImagePathWith(
    client,
    baseArgs({ revert: 's.json', apply: true, expect: 2 }),
    revertOpts
  );
  assert.equal(done.written, 2);
  assert.deepEqual(tables.products[1]!.images, [sizedUrl('c/d/two.png'), ogUrl('c/d/two.png')]);
  assert.equal(snapshots.length, 2, 'the revert writes its own snapshot first');
  // The revert's snapshot can itself be read (a revert can be undone).
  assert.equal(parseSnapshot(JSON.stringify(snapshots[1])).length, 2);
});

test('a revert still works on a master that is no longer published', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables);
  const { writer, snapshots } = memoryWriter();
  await rewriteCellphonesImagePathWith(client, baseArgs({ apply: true, expect: 5 }), {
    probe,
    writeSnapshot: writer,
  });
  tables.master_products[0]!.status = 'archived';
  const text = JSON.stringify(snapshots[0]);
  const done = await rewriteCellphonesImagePathWith(
    client,
    baseArgs({ revert: 's.json', apply: true, expect: 5 }),
    { writeSnapshot: writer, readSnapshotFile: async () => text }
  );
  assert.equal(done.written, 5);
  assert.equal(tables.master_products[0]!.thumbnail, oldUrl('a/b/one.png'));
});

test('the snapshot parser accepts what the job writes and nothing else', async () => {
  const { client } = fakeClient(fresh());
  const plan = await planRewrite(client, probe);
  const snap = buildSnapshot(plan);
  assert.equal(parseSnapshot(JSON.stringify(snap)).length, 5);
  const mutate = (fn: (s: Record<string, unknown>) => void): string => {
    const copy = JSON.parse(JSON.stringify(snap)) as Record<string, unknown>;
    fn(copy);
    return JSON.stringify(copy);
  };
  const row = (s: Record<string, unknown>, i = 0) => (s.rows as Array<Record<string, unknown>>)[i]!;
  for (const [name, text] of [
    ['not json', '{'],
    ['empty', ''],
    ['array', '[]'],
    ['wrong job', mutate(s => (s.job = 'set-images-from-sources'))],
    ['no rows', mutate(s => (s.rows = []))],
    ['unknown table', mutate(s => (row(s).table = 'places'))],
    ['bad id', mutate(s => (row(s).id = ''))],
    [
      'changes nothing',
      mutate(s => {
        delete row(s).images;
        delete row(s).thumbnail;
      }),
    ],
    [
      'thumbnail on a listing',
      mutate(
        s => (row(s, 3).thumbnail = { from: 'https://a.example/a', to: 'https://a.example/b' })
      ),
    ],
    [
      'unchanged thumbnail',
      mutate(s => (row(s).thumbnail = { from: 'https://a.example/a', to: 'https://a.example/a' })),
    ],
    [
      'unchanged images',
      mutate(s => (row(s).images = { from: ['https://a.example/a'], to: ['https://a.example/a'] })),
    ],
    ['empty images', mutate(s => (row(s).images = { from: [], to: ['https://a.example/a'] }))],
    [
      'quote in url',
      mutate(
        s => (row(s).images = { from: ['https://a.example/"a'], to: ['https://a.example/b'] })
      ),
    ],
    ['not a list', mutate(s => (row(s).images = { from: 'x', to: ['https://a.example/b'] }))],
    ['repeated row', mutate(s => (s.rows = [row(s), row(s)]))],
    [
      'too many rows',
      mutate(s => {
        s.rows = Array.from({ length: 5001 }, (_, i) => ({ ...row(s), id: `m${i}` }));
      }),
    ],
  ] as Array<[string, string]>) {
    assert.throws(() => parseSnapshot(text), Error, name);
  }
});

test('planRevert reads rows by id and reports a missing row', async () => {
  const tables = fresh();
  tables.master_products[0]!.thumbnail = newUrl('a/b/one.png');
  tables.master_products[0]!.images = [newUrl('a/b/one.png')];
  const { client } = fakeClient(tables);
  const plan = await planRevert(client, [
    {
      table: 'master_products',
      id: 'm1',
      thumbnail: { from: oldUrl('a/b/one.png'), to: newUrl('a/b/one.png') },
      images: { from: [oldUrl('a/b/one.png')], to: [newUrl('a/b/one.png')] },
    },
    {
      table: 'products',
      id: 'gone',
      images: { from: [oldUrl('z.png')], to: [newUrl('z.png')] },
    },
  ]);
  assert.equal(plan.changes.length, 1);
  assert.match(plan.left[0]!.reason, /row not found/);
});

test('pgTextArrayLiteral refuses a value an array guard cannot carry', () => {
  assert.equal(
    pgTextArrayLiteral(['https://a.example/a', 'https://a.example/b']),
    '{"https://a.example/a","https://a.example/b"}'
  );
  for (const bad of ['a"b', 'a\\b', 'a,b', 'a{b', 'a}b', 'a\u0001b']) {
    assert.throws(() => pgTextArrayLiteral([bad]), Error, bad);
  }
});

test('the file snapshot writer writes, reads back, and never overwrites', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rewrite-3163-'));
  try {
    const writer = createFileSnapshotWriter(dir);
    const snap = buildSnapshot({ changes: [] }, new Date('2026-12-06T10:00:00.000Z'));
    const file = await writer(snap);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).job, 'rewrite-cellphones-image-path');
    assert.equal((await readdir(dir)).length, 1);
    await assert.rejects(writer(snap), /EEXIST/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a row whose list holds a URL the guard or the snapshot cannot carry is left alone, and the rest still apply', async () => {
  const odd = (extra: string): Row => ({ id: 'odd', images: [oldUrl('a/b/one.png'), extra] });
  for (const extra of [
    'https://other.example/a,b.jpg',
    'https://other.example/a b.jpg',
    `https://other.example/${'x'.repeat(520)}.jpg`,
    'https://other.example/a"b.jpg',
  ]) {
    const tables: Tables = {
      master_products: [],
      items: [],
      products: [odd(extra), { id: 'p1', images: [oldUrl('a/b/two.png')] }],
    };
    const { client } = fakeClient(tables);
    const { writer, snapshots } = memoryWriter();
    const plan = await planRewrite(client, probe);
    assert.deepEqual(
      plan.changes.map(c => c.id),
      ['p1'],
      extra.slice(0, 40)
    );
    assert.match(plan.left.find(l => l.id === 'odd')!.reason, /cannot carry/);
    // The planned rows are exactly the ones apply can write and revert can read.
    const done = await rewriteCellphonesImagePathWith(
      client,
      baseArgs({ apply: true, expect: 1 }),
      {
        probe,
        writeSnapshot: writer,
      }
    );
    assert.equal(done.written, 1);
    assert.equal(parseSnapshot(JSON.stringify(snapshots[0])).length, 1);
    assert.deepEqual(tables.products[0]!.images, odd(extra).images);
  }
});

test('a dead shape the rule cannot rewrite is reported, not skipped silently', async () => {
  const weird = `${CDN}/media/catalog/product/a/b/file+(1).png`;
  const tables: Tables = {
    master_products: [{ id: 'm1', thumbnail: weird, images: [weird] }],
    items: [],
    products: [{ id: 'p1', images: [`${CDN}/x/media//a/b/%C3%A9.png`, oldUrl('a/b/one.png')] }],
  };
  const { client } = fakeClient(tables);
  const plan = await planRewrite(client, probe);
  assert.equal(plan.counts.master_products.withDeadShape, 1);
  assert.equal(plan.counts.master_products.rows, 0);
  assert.deepEqual(
    plan.changes.map(c => c.id),
    ['p1']
  );
  assert.ok(
    plan.left.some(l => l.id === 'm1' && /not in the set the rule rewrites/.test(l.reason))
  );
  assert.ok(
    plan.left.some(l => l.id === 'p1' && /not in the set the rule rewrites/.test(l.reason))
  );
});

test('a trailing ? or # is not a rewritable URL', () => {
  assert.equal(rewriteCellphonesUrl(`${oldUrl('a/b.png')}?`), null);
  assert.equal(rewriteCellphonesUrl(`${oldUrl('a/b.png')}#`), null);
});

test('a row whose images column is not a plain list is left alone with its thumbnail', async () => {
  const tables: Tables = {
    master_products: [
      { id: 'm1', thumbnail: oldUrl('a/b/one.png'), images: [oldUrl('a/b/one.png'), 5] },
      { id: 'm2', thumbnail: oldUrl('a/b/two.png'), images: null },
    ],
    items: [],
    products: [],
  };
  const { client } = fakeClient(tables);
  const plan = await planRewrite(client, probe);
  assert.deepEqual(
    plan.changes.map(c => c.id),
    ['m2']
  );
  assert.deepEqual(plan.changes[0]!.thumbnail, {
    from: oldUrl('a/b/two.png'),
    to: newUrl('a/b/two.png'),
  });
  assert.equal(plan.changes[0]!.images, undefined);
  assert.match(plan.left.find(l => l.id === 'm1')!.reason, /not a plain list/);
});

test('rows are read across pages and a row repeated by offset paging is planned once', async () => {
  const many: Row[] = Array.from({ length: 501 }, (_, i) => ({
    id: `p${String(i).padStart(4, '0')}`,
    images: i % 100 === 0 ? [oldUrl(`a/b/f${i}.png`)] : [newUrl(`a/b/f${i}.png`)],
  }));
  const tables: Tables = { master_products: [], items: [], products: many };
  const { client } = fakeClient(tables, { repeatAcrossPages: true });
  const plan = await planRewrite(client, probe);
  assert.equal(plan.counts.products.scanned, 501);
  assert.deepEqual(
    plan.changes.map(c => c.id),
    ['p0000', 'p0100', 'p0200', 'p0300', 'p0400', 'p0500']
  );
});

test('Items are rewritten like masters, thumbnail and images', async () => {
  const tables: Tables = {
    master_products: [],
    items: [{ id: 'i1', thumbnail: ogUrl('a/b/one.png'), images: [ogUrl('a/b/one.png')] }],
    products: [],
  };
  const { client, conditions } = fakeClient(tables);
  const { writer } = memoryWriter();
  const done = await rewriteCellphonesImagePathWith(client, baseArgs({ apply: true, expect: 1 }), {
    probe,
    writeSnapshot: writer,
  });
  assert.equal(done.written, 1);
  assert.match(conditions[0]!, /^items:i1:id=i1 & images=.* & thumbnail=/);
  assert.deepEqual(tables.items[0], {
    id: 'i1',
    thumbnail: newUrl('a/b/one.png'),
    images: [newUrl('a/b/one.png')],
  });
});

test('#3558 --only pins the plan to the rows the dry run printed', async () => {
  const { client } = fakeClient(fresh());
  const only = ['master_products:m1', 'items:i1'];
  const plan = await planRewrite(client, probe, only);
  assert.deepEqual(
    plan.changes.map(c => `${c.table}:${c.id}`),
    only
  );
  // The rows outside the set are not scanned, so a row that qualified since the dry run is not in it.
  assert.deepEqual(plan.counts.master_products.scanned, 1);
  assert.deepEqual(plan.counts.products.scanned, 0);
});

test('#3558 --only: an apply with the pinned list writes exactly those rows', async () => {
  const tables = fresh();
  const { client, writes } = fakeClient(tables);
  const { writer } = memoryWriter();
  const only = ['master_products:m1', 'items:i1'];
  const dry = await rewriteCellphonesImagePathWith(client, baseArgs({ only }), { probe });
  assert.equal(dry.plan.changes.length, 2);
  const done = await rewriteCellphonesImagePathWith(
    client,
    baseArgs({ apply: true, expect: 2, only }),
    { probe, writeSnapshot: writer }
  );
  assert.equal(done.written, 2);
  assert.equal(writes.length, 2);
  // The other rows with a dead shape stay as they were.
  assert.deepEqual(tables.products[0]!.images, [oldUrl('a/b/one.png')]);
});

test('#3558 --only: an unknown key is reported and nothing is planned', async () => {
  const { client } = fakeClient(fresh());
  await assert.rejects(
    rewriteCellphonesImagePathWith(
      client,
      baseArgs({ only: ['master_products:m1', 'items:nope'] }),
      {
        probe,
      }
    ),
    /--only names no row in master_products, items or products: items:nope/
  );
});

test('#3558 parseRewriteArgs reads --only and refuses a blank entry or --revert', () => {
  assert.deepEqual(parseRewriteArgs(['--only', 'master_products:m1, items:i1,items:i1']), {
    apply: false,
    only: ['master_products:m1', 'items:i1'],
  });
  for (const bad of [
    ['--only'],
    ['--only', ''],
    ['--only', 'a,,b'],
    ['--only', 'a b'],
    ['--only', 'a', '--only', 'b'],
    ['--only', 'a', '--revert', 's.json'],
  ]) {
    assert.throws(() => parseRewriteArgs(bad), Error, bad.join(' '));
  }
  assert.throws(() => parseRewriteArgs(['--only', 'a,,b']), /comma-separated list of row keys/);
});

test('#3558 the pin line of a dry run parses back to the same plan', async () => {
  const { client } = fakeClient(fresh());
  const dry = await planRewrite(client, probe);
  const line = onlyHint(dry.changes.map(c => rowKey(c.table, c.id)))!;
  const args = parseRewriteArgs([...line.split(' ')]);
  const pinned = await planRewrite(client, probe, args.only);
  assert.deepEqual(
    pinned.changes.map(c => `${c.table}:${c.id}`),
    dry.changes.map(c => `${c.table}:${c.id}`)
  );
});
