/**
 * DOS/Rate#3159: the guarded set-images-from-sources job and the list it applies. A fake rate client
 * serves `master_products`, applies `update ... eq ... select` to its rows and records every
 * condition; a fake probe stands in for the CDN.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ImageProbe } from '../image-probe.js';
import {
  buildImageSnapshot,
  checkSources,
  createFileSnapshotWriter,
  parseImageSnapshot,
  parseSetImagesArgs,
  planImages,
  planRevert,
  setImagesFromSourcesWith,
  validateSources,
  type ImageSnapshot,
  type SetImagesArgs,
  type SnapshotWriter,
} from '../jobs/set-images-from-sources.js';
import { MASTER_IMAGE_SOURCES, type MasterImageSource } from '../master-image-sources-3159.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;
interface FakeOpts {
  failUpdateOn?: string;
  beforeUpdate?: (id: string, rows: Row[]) => void;
}

function fakeClient(rows: Row[], opts: FakeOpts = {}) {
  const writes: string[] = [];
  const conditions: string[] = [];
  const client = {
    from(table: string) {
      assert.equal(table, 'master_products');
      const eq: Array<[string, unknown]> = [];
      let inFilter: [string, unknown[]] | null = null;
      let updateValues: Row | null = null;
      const matching = () =>
        rows
          .filter(r => eq.every(([c, v]) => r[c] === v))
          .filter(r => !inFilter || inFilter[1].includes(r[inFilter[0]]));
      const builder = {
        select(_cols: string) {
          if (updateValues === null) return builder;
          const values = updateValues;
          const id = String(eq.find(([c]) => c === 'id')?.[1] ?? '');
          conditions.push(eq.map(([c, v]) => `${c}=${String(v)}`).join(','));
          opts.beforeUpdate?.(id, rows);
          if (opts.failUpdateOn === id) {
            return Promise.resolve({ data: null, error: { message: 'boom' } });
          }
          const hit = matching();
          for (const r of hit) Object.assign(r, values);
          if (hit.length > 0) writes.push(`${id}:${JSON.stringify(values)}`);
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null });
        },
        in(c: string, v: unknown[]) {
          inFilter = [c, v];
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
        is(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
        update(values: Row) {
          updateValues = values;
          return builder;
        },
        then(resolve: (v: unknown) => void) {
          resolve({ data: matching().map(r => ({ ...r })), error: null });
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes, conditions };
}

const OLD = (n: number) => `https://cdn2.cellphones.com.vn/media/catalog/product/a/b/old${n}.png`;
const NEW = (n: number) => `https://cdn2.cellphones.com.vn/x/media/catalog/product/a/b/new${n}.png`;

const sourceOf = (n: number, over: Partial<MasterImageSource> = {}): MasterImageSource => ({
  slug: `thing-${n}`,
  modelKey: `brand:thing-${n}:unknown`,
  sourceUrl: `https://cellphones.com.vn/thing-${n}.html`,
  imageUrls: [NEW(n)],
  ...over,
});

const masterOf = (n: number, over: Row = {}): Row => ({
  id: `m${n}`,
  slug: `thing-${n}`,
  model_key: `brand:thing-${n}:unknown`,
  status: 'published',
  entity_type: 'product',
  thumbnail: OLD(n),
  images: [OLD(n)],
  ...over,
});

/** The CDN: `new` URLs work, `old` ones are 404, anything else is not an image. */
const probe: ImageProbe = async url => {
  if (url.includes('/x/media/')) return { verdict: 'ok' };
  if (url.includes('/media/catalog/')) return { verdict: 'dead', reason: 'http 404' };
  return { verdict: 'unknown', reason: 'request failed' };
};

const baseArgs = (over: Partial<SetImagesArgs> = {}): SetImagesArgs => ({
  checkSources: false,
  apply: false,
  ...over,
});

const memoryWriter = () => {
  const snapshots: ImageSnapshot[] = [];
  const writer: SnapshotWriter = async s => {
    snapshots.push(s);
    return '/memory/snapshot.json';
  };
  return { writer, snapshots };
};

test('parseSetImagesArgs is strict', () => {
  assert.deepEqual(parseSetImagesArgs([]), { checkSources: false, apply: false });
  assert.deepEqual(parseSetImagesArgs(['--check-sources']), { checkSources: true, apply: false });
  assert.deepEqual(parseSetImagesArgs(['--apply', '--expect', '13', '--snapshot-dir', 'snap']), {
    checkSources: false,
    apply: true,
    expect: 13,
    snapshotDir: 'snap',
  });
  assert.deepEqual(parseSetImagesArgs(['--revert', 'snap.json']), {
    checkSources: false,
    revert: 'snap.json',
    apply: false,
  });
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
    ['--keys', 'a'],
    ['--revert'],
    ['--revert', ' '],
    ['--check-sources', '--apply', '--expect', '1'],
    ['--check-sources', '--revert', 'x'],
    ['--check-sources', '--check-sources'],
    ['extra'],
  ]) {
    assert.throws(() => parseSetImagesArgs(bad), Error, bad.join(' '));
  }
});

test('the list: 13 published masters, unique slugs, working-path URLs on the allowed hosts', () => {
  const list = validateSources(MASTER_IMAGE_SOURCES);
  assert.equal(list.length, 13);
  assert.equal(new Set(list.map(s => s.slug)).size, 13);
  for (const s of list) {
    assert.ok(s.sourceUrl.startsWith('https://cellphones.com.vn/'), s.slug);
    for (const url of s.imageUrls) {
      assert.ok(url.startsWith('https://cdn2.cellphones.com.vn/x/media/catalog/product/'), url);
      assert.ok(!url.includes('/_next/image'), url);
    }
  }
  const slugs = list.map(s => s.slug);
  for (const must of [
    'dji-camera-osmo-action-4',
    'dji-camera-osmo-pocket-2',
    'dji-4k-chong-rung-osmo-pocket-4p-standard',
    'gopro-camera-hanh-trinh-hero-13-creator',
    'samsung-odyssey-g4-g40h-ls25hg400eexxv',
    'samsung-odyssey-g4-g40h-ls27hg400eexxv',
    'msi-pro-mp165-e6',
    'asus-zenscreen-mb169ck',
    'e-dra-epm16f60',
  ]) {
    assert.ok(slugs.includes(must), must);
  }
});

test('validateSources refuses hostile or malformed entries', () => {
  const good = sourceOf(1);
  assert.equal(validateSources([good]).length, 1);
  const bad: Array<[string, MasterImageSource[]]> = [
    ['empty list', []],
    ['host', [sourceOf(1, { imageUrls: ['https://evil.example/x.png'] })]],
    [
      'lookalike host',
      [sourceOf(1, { imageUrls: ['https://cdn2.cellphones.com.vn.evil.example/x.png'] })],
    ],
    ['http', [sourceOf(1, { imageUrls: ['http://cdn2.cellphones.com.vn/x/a.png'] })]],
    ['credentials', [sourceOf(1, { imageUrls: ['https://u:p@cdn2.cellphones.com.vn/x/a.png'] })]],
    ['port', [sourceOf(1, { imageUrls: ['https://cdn2.cellphones.com.vn:8443/x/a.png'] })]],
    ['whitespace', [sourceOf(1, { imageUrls: ['https://cdn2.cellphones.com.vn/x/a b.png'] })]],
    ['source host', [sourceOf(1, { sourceUrl: 'https://evil.example/p.html' })]],
    ['no urls', [sourceOf(1, { imageUrls: [] })]],
    ['repeated url', [sourceOf(1, { imageUrls: [NEW(1), NEW(1)] })]],
    ['six urls', [sourceOf(1, { imageUrls: [1, 2, 3, 4, 5, 6].map(NEW) })]],
    ['slug', [sourceOf(1, { slug: 'Bad Slug' })]],
    ['model key', [sourceOf(1, { modelKey: 'nokey' })]],
    ['repeated slug', [sourceOf(1), sourceOf(1)]],
    ['not an object', ['x' as unknown as MasterImageSource]],
  ];
  for (const [name, list] of bad) assert.throws(() => validateSources(list), Error, name);
});

test('checkSources probes every URL of the list and reports the verdicts', async () => {
  const seen: string[] = [];
  const counting: ImageProbe = async url => {
    seen.push(url);
    return url.endsWith('-4.jpg') ? { verdict: 'dead', reason: 'http 404' } : { verdict: 'ok' };
  };
  const checks = await checkSources(MASTER_IMAGE_SOURCES, counting);
  assert.equal(checks.length, 14);
  assert.deepEqual(
    seen,
    MASTER_IMAGE_SOURCES.flatMap(s => [...s.imageUrls])
  );
  assert.equal(checks.filter(c => c.verdict !== 'ok').length, 1);
  assert.equal(checks.find(c => c.verdict === 'dead')?.reason, 'http 404');
});

test('planImages: a master whose pictures are all dead gets the working source pictures', async () => {
  const { client } = fakeClient([masterOf(1)]);
  const plan = await planImages(client, [sourceOf(1)], probe);
  assert.equal(plan.skipped.length, 0);
  assert.equal(plan.writes.length, 1);
  assert.deepEqual(plan.writes[0]!.to, { images: [NEW(1)], thumbnail: NEW(1) });
  assert.deepEqual(plan.writes[0]!.from, { images: [OLD(1)], thumbnail: OLD(1) });
});

test('planImages: a non-working source URL is not written; the others are, in order', async () => {
  const { client } = fakeClient([masterOf(1)]);
  const mixed = sourceOf(1, { imageUrls: [OLD(9), NEW(1), NEW(2)] });
  const plan = await planImages(client, [mixed], probe);
  assert.deepEqual(plan.writes[0]!.to, { images: [NEW(1), NEW(2)], thumbnail: NEW(1) });
  const allDead = await planImages(client, [sourceOf(1, { imageUrls: [OLD(9)] })], probe);
  assert.equal(allDead.writes.length, 0);
  assert.match(allDead.skipped[0]!.reason, /no working source image: .*http 404/);
  // An answer that is not 'ok' (unknown) is not enough for a new picture.
  const unknown: ImageProbe = async () => ({ verdict: 'unknown', reason: 'http 503' });
  const none = await planImages(client, [sourceOf(1)], async u =>
    u.includes('/x/media/') ? unknown(u) : probe(u)
  );
  assert.equal(none.writes.length, 0);
});

test('planImages skips: working picture, unknown picture, other model key, no master, duplicates, archived', async () => {
  const rows: Row[] = [
    masterOf(1, { thumbnail: NEW(1), images: [NEW(1)] }),
    masterOf(2, { thumbnail: 'https://elsewhere.example/p.png', images: [] }),
    masterOf(3, { model_key: 'brand:other:unknown' }),
    masterOf(5),
    masterOf(5, { id: 'm5b' }),
    masterOf(6, { status: 'archived' }),
    masterOf(7, { entity_type: 'place' }),
  ];
  const { client } = fakeClient(rows);
  const plan = await planImages(
    client,
    [1, 2, 3, 4, 5, 6, 7].map(n => sourceOf(n)),
    probe
  );
  const why = new Map(plan.skipped.map(s => [s.slug, s.reason]));
  assert.equal(plan.writes.length, 0);
  assert.match(why.get('thing-1')!, /already has a picture that is not dead/);
  assert.match(why.get('thing-2')!, /already has a picture that is not dead/);
  assert.match(why.get('thing-3')!, /model key is "brand:other:unknown"/);
  assert.match(why.get('thing-4')!, /no published product master/);
  assert.match(why.get('thing-5')!, /2 masters share this slug/);
  assert.match(why.get('thing-6')!, /no published product master/);
  assert.match(why.get('thing-7')!, /no published product master/);
});

test('planImages: a master with no thumbnail and no images is written; one live image among dead ones is kept', async () => {
  const rows: Row[] = [
    masterOf(1, { thumbnail: null, images: [] }),
    masterOf(2, { thumbnail: OLD(2), images: [OLD(2), NEW(2)] }),
  ];
  const { client } = fakeClient(rows);
  const plan = await planImages(client, [sourceOf(1), sourceOf(2)], probe);
  assert.deepEqual(
    plan.writes.map(w => w.slug),
    ['thing-1']
  );
  assert.match(plan.skipped[0]!.reason, /already has a picture/);
});

test('the bundled list against 13 masters with dead pictures plans 13 writes', async () => {
  const rows = MASTER_IMAGE_SOURCES.map((s, i) => ({
    id: `m${i}`,
    slug: s.slug,
    model_key: s.modelKey,
    status: 'published',
    entity_type: 'product',
    thumbnail: 'https://cdn2.cellphones.com.vn/media/catalog/product/x/y/z.png',
    images: ['https://cdn2.cellphones.com.vn/media/catalog/product/x/y/z.png'],
  }));
  const { client } = fakeClient(rows);
  const plan = await planImages(client, MASTER_IMAGE_SOURCES, probe);
  assert.equal(plan.skipped.length, 0);
  assert.equal(plan.writes.length, 13);
  for (const w of plan.writes) assert.ok(w.to.thumbnail!.includes('/x/media/catalog/product/'));
});

test('dry run writes nothing; apply writes images and thumbnail only, with the old thumbnail as a condition', async () => {
  const rows = [masterOf(1), masterOf(2)];
  const { client, writes, conditions } = fakeClient(rows);
  const { writer, snapshots } = memoryWriter();
  const opts = { probe, sources: [sourceOf(1), sourceOf(2)], writeSnapshot: writer };
  const dry = await setImagesFromSourcesWith(client, baseArgs(), opts);
  assert.equal(dry.written, 0);
  assert.equal(writes.length, 0);
  assert.equal(snapshots.length, 0);

  const applied = await setImagesFromSourcesWith(
    client,
    baseArgs({ apply: true, expect: 2 }),
    opts
  );
  assert.equal(applied.written, 2);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]!.rows.length, 2);
  assert.deepEqual(conditions, [
    `id=m1,status=published,thumbnail=${OLD(1)}`,
    `id=m2,status=published,thumbnail=${OLD(2)}`,
  ]);
  assert.deepEqual(rows[0], { ...masterOf(1), thumbnail: NEW(1), images: [NEW(1)] });
  for (const w of writes)
    assert.deepEqual(Object.keys(JSON.parse(w.split(/:(.+)/)[1]!)), ['images', 'thumbnail']);

  // Idempotent: every master has a working picture now.
  const again = await setImagesFromSourcesWith(client, baseArgs({ apply: true, expect: 0 }), opts);
  assert.equal(again.written, 0);
  assert.equal(again.plan.skipped.length, 2);
});

test('--expect that does not match stops before any write', async () => {
  const { client, writes } = fakeClient([masterOf(1)]);
  const { writer, snapshots } = memoryWriter();
  await assert.rejects(
    setImagesFromSourcesWith(client, baseArgs({ apply: true, expect: 12 }), {
      probe,
      sources: [sourceOf(1)],
      writeSnapshot: writer,
    }),
    /--expect 12 does not match the plan \(1 master/
  );
  assert.equal(writes.length, 0);
  assert.equal(snapshots.length, 0);
});

test('a master with no thumbnail is matched with `is null`', async () => {
  const rows = [masterOf(1, { thumbnail: null, images: [] })];
  const { client, conditions } = fakeClient(rows);
  const { writer } = memoryWriter();
  const r = await setImagesFromSourcesWith(client, baseArgs({ apply: true, expect: 1 }), {
    probe,
    sources: [sourceOf(1)],
    writeSnapshot: writer,
  });
  assert.equal(r.written, 1);
  assert.deepEqual(conditions, ['id=m1,status=published,thumbnail=null']);
  assert.equal(rows[0]!.thumbnail, NEW(1));
});

test('a snapshot that cannot be written means no write', async () => {
  const { client, writes } = fakeClient([masterOf(1)]);
  await assert.rejects(
    setImagesFromSourcesWith(client, baseArgs({ apply: true, expect: 1 }), {
      probe,
      sources: [sourceOf(1)],
      writeSnapshot: async () => {
        throw new Error('disk full');
      },
    }),
    /disk full/
  );
  assert.equal(writes.length, 0);
});

test('a master edited between the read and the write stops the run and says how many were written', async () => {
  const rows = [masterOf(1), masterOf(2)];
  const { client } = fakeClient(rows, {
    beforeUpdate: (id, all) => {
      if (id === 'm2') all.find(r => r.id === 'm2')!.thumbnail = 'https://elsewhere.example/n.png';
    },
  });
  const { writer } = memoryWriter();
  await assert.rejects(
    setImagesFromSourcesWith(client, baseArgs({ apply: true, expect: 2 }), {
      probe,
      sources: [sourceOf(1), sourceOf(2)],
      writeSnapshot: writer,
    }),
    /Updating thing-2 changed 0 row\(s\), not 1: it was edited since the read \(1 written before it\)/
  );
  assert.equal(rows[0]!.thumbnail, NEW(1));
});

test('an update error stops the run with the written count', async () => {
  const rows = [masterOf(1), masterOf(2)];
  const { client } = fakeClient(rows, { failUpdateOn: 'm2' });
  const { writer } = memoryWriter();
  await assert.rejects(
    setImagesFromSourcesWith(client, baseArgs({ apply: true, expect: 2 }), {
      probe,
      sources: [sourceOf(1), sourceOf(2)],
      writeSnapshot: writer,
    }),
    /Updating thing-2 failed: boom \(1 written before it\)/
  );
});

test('--revert puts the old pictures back, only while the new thumbnail is still there', async () => {
  const rows = [masterOf(1), masterOf(2), masterOf(3)];
  const { client } = fakeClient(rows);
  const { writer, snapshots } = memoryWriter();
  const opts = { probe, sources: [1, 2, 3].map(n => sourceOf(n)), writeSnapshot: writer };
  await setImagesFromSourcesWith(client, baseArgs({ apply: true, expect: 3 }), opts);
  const text = JSON.stringify(snapshots[0]);
  // m2 edited since, m3 already at the old thumbnail (never written).
  rows[1]!.thumbnail = 'https://elsewhere.example/edited.png';
  rows[2]!.thumbnail = OLD(3);
  const revertOpts = { writeSnapshot: writer, readSnapshotFile: async () => text };
  const dry = await setImagesFromSourcesWith(client, baseArgs({ revert: 'snap.json' }), revertOpts);
  assert.equal(dry.plan.writes.length, 1);
  assert.deepEqual(dry.plan.skipped.map(s => s.slug).sort(), ['thing-2', 'thing-3']);
  assert.match(dry.plan.skipped.find(s => s.slug === 'thing-2')!.reason, /left alone/);
  assert.match(dry.plan.skipped.find(s => s.slug === 'thing-3')!.reason, /already at the old/);
  assert.equal(rows[0]!.thumbnail, NEW(1));

  await assert.rejects(
    setImagesFromSourcesWith(
      client,
      baseArgs({ revert: 'snap.json', apply: true, expect: 2 }),
      revertOpts
    ),
    /does not match the plan \(1 master/
  );
  const done = await setImagesFromSourcesWith(
    client,
    baseArgs({ revert: 'snap.json', apply: true, expect: 1 }),
    revertOpts
  );
  assert.equal(done.written, 1);
  assert.deepEqual(rows[0], masterOf(1));
  assert.equal(snapshots.length, 2, 'the revert writes its own snapshot first');
});

test('the snapshot parser accepts what the job writes and nothing else', () => {
  const plan = {
    writes: [
      {
        id: 'm1',
        slug: 'thing-1',
        from: { images: [OLD(1)], thumbnail: OLD(1) },
        to: { images: [NEW(1)], thumbnail: NEW(1) },
        sourceUrl: 'https://cellphones.com.vn/thing-1.html',
      },
    ],
    skipped: [],
  };
  const snap = buildImageSnapshot(plan);
  assert.equal(parseImageSnapshot(JSON.stringify(snap)).length, 1);
  const mutate = (fn: (s: Record<string, unknown>) => void): string => {
    const copy = JSON.parse(JSON.stringify(snap)) as Record<string, unknown>;
    fn(copy);
    return JSON.stringify(copy);
  };
  const row = (s: Record<string, unknown>) => (s.rows as Array<Record<string, unknown>>)[0]!;
  for (const [name, text] of [
    ['not json', '{'],
    ['empty', ''],
    ['array', '[]'],
    ['wrong job', mutate(s => (s.job = 'set-names-from-seeds'))],
    ['no rows', mutate(s => (s.rows = []))],
    [
      'restore differs',
      mutate(s => ((row(s).restore as Record<string, unknown>).thumbnail = NEW(9))),
    ],
    ['no new picture', mutate(s => (row(s).to = { images: [], thumbnail: null }))],
    ['bad id', mutate(s => (row(s).id = ''))],
    ['bad slug', mutate(s => (row(s).slug = 'A B'))],
    ['bad thumbnail', mutate(s => ((row(s).from as Record<string, unknown>).thumbnail = 5))],
    ['sparse', mutate(s => (row(s).from = { images: [1], thumbnail: null }))],
    ['repeated id', mutate(s => (s.rows = [row(s), row(s)]))],
    [
      'too many rows',
      mutate(s => {
        s.rows = Array.from({ length: 101 }, (_, i) => ({ ...row(s), id: `m${i}` }));
      }),
    ],
  ] as Array<[string, string]>) {
    assert.throws(() => parseImageSnapshot(text), Error, name);
  }
});

test('planRevert reads rows by id, whatever their status', async () => {
  const rows = [masterOf(1, { thumbnail: NEW(1), status: 'archived' })];
  const { client } = fakeClient(rows);
  const plan = await planRevert(client, [
    {
      id: 'm1',
      slug: 'thing-1',
      from: { images: [OLD(1)], thumbnail: OLD(1) },
      to: { images: [NEW(1)], thumbnail: NEW(1) },
      sourceUrl: 'https://cellphones.com.vn/thing-1.html',
    },
    {
      id: 'gone',
      slug: 'thing-2',
      from: { images: [], thumbnail: null },
      to: { images: [NEW(2)], thumbnail: NEW(2) },
      sourceUrl: 'https://cellphones.com.vn/thing-2.html',
    },
  ]);
  assert.equal(plan.writes.length, 1);
  assert.match(plan.skipped[0]!.reason, /not found/);
});

test('the file snapshot writer writes, reads back, and never overwrites', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'images-3159-'));
  try {
    const writer = createFileSnapshotWriter(dir);
    const snap = buildImageSnapshot(
      { writes: [], skipped: [] },
      new Date('2026-12-06T10:00:00.000Z')
    );
    const file = await writer(snap);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).job, 'set-images-from-sources');
    assert.equal((await readdir(dir)).length, 1);
    await assert.rejects(writer(snap), /EEXIST/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
