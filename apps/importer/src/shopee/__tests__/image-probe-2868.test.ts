/**
 * DOS/Rate#2868: published masters whose every picture is a 404. The probe tells a dead URL from a
 * throttled one, a master keeps its working pictures, takes the next working listing picture when its
 * own are gone, and the repair job writes only the masters it can fix.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyProbeTarget,
  isPublicAddress,
  planMasterImages,
  probeImageUrl,
  selectWorkingImages,
  type ImageProbe,
} from '../image-probe.js';
import { parseDeadImageArgs, repairDeadImagesWith } from '../jobs/repair-dead-images.js';
import type { RateSupabaseClient } from '../types.js';

const res = (status: number, type = 'image/png') =>
  new Response(null, { status, headers: { 'content-type': type } });

const probeFrom =
  (dead: readonly string[]): ImageProbe =>
  async url =>
    dead.includes(url) ? 'dead' : 'ok';

test('probeImageUrl: only a definite answer is dead', async () => {
  const verdict = (r: Response | Error) =>
    probeImageUrl('https://cdn.example/a.png', {
      lookup: async () => ['93.184.216.34'],
      fetchImpl: (async () => {
        if (r instanceof Error) throw r;
        return r;
      }) as typeof fetch,
    });
  assert.equal(await verdict(res(200)), 'ok');
  assert.equal(await verdict(res(206)), 'ok');
  assert.equal(await verdict(res(404)), 'dead');
  assert.equal(await verdict(res(410)), 'dead');
  assert.equal(
    await verdict(res(200, 'text/html; charset=utf-8')),
    'dead',
    'an error page is not a picture'
  );
  assert.equal(await verdict(res(403)), 'unknown', 'hotlink protection is not a dead file');
  assert.equal(await verdict(res(429)), 'unknown');
  assert.equal(await verdict(res(503)), 'unknown');
  assert.equal(await verdict(new Error('ECONNRESET')), 'unknown');
});

test('selectWorkingImages keeps order, drops dead, keeps unknown, deduplicates', async () => {
  const probe: ImageProbe = async u => (u === 'b' ? 'dead' : u === 'c' ? 'unknown' : 'ok');
  assert.deepEqual(await selectWorkingImages(['a', 'b', 'c', 'a', 'd'], probe), {
    images: ['a', 'c', 'd'],
    dead: ['b'],
  });
});

test('a master whose first image is a 404 takes the next working listing image', async () => {
  const plan = await planMasterImages(
    {
      images: ['https://c.example/dead-1.png', 'https://c.example/dead-2.png'],
      thumbnail: 'https://c.example/dead-1.png',
    },
    [
      ['https://c.example/dead-1.png'],
      ['https://m.example/live-a.png', 'https://m.example/live-b.png'],
    ],
    probeFrom(['https://c.example/dead-1.png', 'https://c.example/dead-2.png'])
  );
  assert.equal(plan.action, 'replace');
  assert.equal(plan.fromListing, true);
  assert.equal(plan.thumbnail, 'https://m.example/live-a.png');
  assert.deepEqual(plan.images, ['https://m.example/live-a.png', 'https://m.example/live-b.png']);
  assert.deepEqual(plan.dead, ['https://c.example/dead-1.png', 'https://c.example/dead-2.png']);
});

test('a master with one dead picture keeps its working ones and a new thumbnail', async () => {
  const plan = await planMasterImages(
    {
      images: ['https://c.example/dead.png', 'https://c.example/live.png'],
      thumbnail: 'https://c.example/dead.png',
    },
    [],
    probeFrom(['https://c.example/dead.png'])
  );
  assert.deepEqual(plan, {
    action: 'replace',
    images: ['https://c.example/live.png'],
    thumbnail: 'https://c.example/live.png',
    dead: ['https://c.example/dead.png'],
    fromListing: false,
  });
});

test('a master with working pictures is kept, and one with none anywhere is listed', async () => {
  const keep = await planMasterImages(
    { images: ['https://c.example/a.png'], thumbnail: 'https://c.example/a.png' },
    [],
    probeFrom([])
  );
  assert.equal(keep.action, 'keep');
  const none = await planMasterImages(
    { images: ['https://c.example/dead.png'], thumbnail: 'https://c.example/dead.png' },
    [['https://c.example/dead.png']],
    probeFrom(['https://c.example/dead.png'])
  );
  assert.equal(none.action, 'none');
  assert.equal(none.thumbnail, null);
});

type Row = Record<string, unknown>;

function fakeClient(masters: Row[], listings: Row[]) {
  const updates: Array<{ id: unknown; values: Row }> = [];
  const client = {
    from(table: string) {
      const eq: Array<[string, unknown]> = [];
      let values: Row | undefined;
      const builder = {
        select: () => builder,
        update(v: Row) {
          values = v;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          if (values) {
            const id = eq.find(([k]) => k === 'id')?.[1];
            if (eq.length === 2) {
              updates.push({ id, values });
              return Promise.resolve({ error: null });
            }
          }
          return builder;
        },
        order: () => builder,
        range(from: number, to: number) {
          const source = table === 'master_products' ? masters : listings;
          const rows = source.filter(r => eq.every(([c, v]) => r[c] === v)).slice(from, to + 1);
          return Promise.resolve({ data: rows, error: null });
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, updates };
}

const DEAD = ['https://c.example/dead.png'];

test('repair job: dry run plans, apply writes only the fixable masters and checks --expect', async () => {
  const masters: Row[] = [
    {
      id: 'm1',
      slug: 'fixable',
      status: 'published',
      entity_type: 'product',
      images: DEAD,
      thumbnail: DEAD[0],
    },
    {
      id: 'm2',
      slug: 'fine',
      status: 'published',
      entity_type: 'product',
      images: ['https://c.example/ok.png'],
      thumbnail: 'https://c.example/ok.png',
    },
    {
      id: 'm3',
      slug: 'hopeless',
      status: 'published',
      entity_type: 'product',
      images: DEAD,
      thumbnail: DEAD[0],
    },
    {
      id: 'm4',
      slug: 'draft',
      status: 'draft',
      entity_type: 'product',
      images: DEAD,
      thumbnail: DEAD[0],
    },
  ];
  const listings: Row[] = [
    { cluster_id: 'm1', images: ['https://m.example/live.png'] },
    { cluster_id: 'm3', images: DEAD },
  ];
  const dry = fakeClient(masters, listings);
  const plan = await repairDeadImagesWith(dry.client, { apply: false }, probeFrom(DEAD));
  assert.equal(plan.scanned, 3);
  assert.deepEqual(
    plan.replace.map(r => r.slug),
    ['fixable']
  );
  assert.deepEqual(
    plan.none.map(r => r.slug),
    ['hopeless']
  );
  assert.equal(dry.updates.length, 0, 'a dry run writes nothing');

  const wrong = fakeClient(masters, listings);
  await assert.rejects(
    repairDeadImagesWith(wrong.client, { apply: true, expect: 2 }, probeFrom(DEAD)),
    /does not match the plan/
  );
  assert.equal(wrong.updates.length, 0);

  const applied = fakeClient(masters, listings);
  const done = await repairDeadImagesWith(
    applied.client,
    { apply: true, expect: 1 },
    probeFrom(DEAD)
  );
  assert.equal(done.written, 1);
  assert.deepEqual(applied.updates, [
    {
      id: 'm1',
      values: { images: ['https://m.example/live.png'], thumbnail: 'https://m.example/live.png' },
    },
  ]);
});

test('repair job arguments', () => {
  assert.deepEqual(parseDeadImageArgs([]), { apply: false });
  assert.deepEqual(parseDeadImageArgs(['--apply', '--expect', '22']), { apply: true, expect: 22 });
  assert.throws(() => parseDeadImageArgs(['--apply']), /--apply needs --expect/);
  assert.throws(() => parseDeadImageArgs(['--expect=3']), /Unknown argument/);
  assert.throws(() => parseDeadImageArgs(['--expect', 'x']), /whole number/);
});

const publicLookup = async () => ['93.184.216.34'];

test('probeImageUrl sets redirect error and never follows a redirect', async () => {
  let seen: RequestInit | undefined;
  const verdict = await probeImageUrl('https://cdn.example/a.png', {
    lookup: publicLookup,
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      seen = init;
      return res(200);
    }) as typeof fetch,
  });
  assert.equal(verdict, 'ok');
  assert.equal(seen?.redirect, 'error');
  const redirected = await probeImageUrl('https://cdn.example/a.png', {
    lookup: publicLookup,
    fetchImpl: (async () => {
      throw new TypeError('fetch failed: unexpected redirect');
    }) as typeof fetch,
  });
  assert.equal(redirected, 'unknown', 'a redirect is not proof the file is gone');
});

test('isPublicAddress rejects private, loopback, link-local and metadata addresses', () => {
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fe80::1',
    'fd00:ec2::254',
    'fc00::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '64:ff9b::a00:1',
    '2002:c0a8:101::1',
    '2001:db8::1',
    'not-an-ip',
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of [
    '93.184.216.34',
    '8.8.8.8',
    '172.32.0.1',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
  ]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test('probeImageUrl refuses non-http schemes, credentials and internal hosts without fetching', async () => {
  let fetched = 0;
  const fetchImpl = (async () => {
    fetched += 1;
    return res(200);
  }) as typeof fetch;
  const probe = (url: string, addresses: string[] = ['93.184.216.34']) =>
    probeImageUrl(url, { fetchImpl, lookup: async () => addresses });

  assert.equal(await probe('file:///etc/passwd'), 'dead');
  assert.equal(await probe('ftp://cdn.example/a.png'), 'dead');
  assert.equal(await probe('https://user:pw@cdn.example/a.png'), 'dead');
  assert.equal(await probe('http://169.254.169.254/latest/meta-data/'), 'dead');
  assert.equal(await probe('http://127.0.0.1:8080/a.png'), 'dead');
  assert.equal(await probe('http://[::1]/a.png'), 'dead');
  assert.equal(await probe('http://[fd00:ec2::254]/a.png'), 'dead');
  assert.equal(await probe('https://internal.example/a.png', ['10.0.0.5']), 'dead');
  assert.equal(
    await probe('https://mixed.example/a.png', ['93.184.216.34', '192.168.0.9']),
    'dead',
    'one private address is enough to refuse the host'
  );
  assert.equal(fetched, 0, 'no request left the process');
  assert.equal(await probe('https://cdn.example/a.png'), 'ok');
  assert.equal(fetched, 1);
});

test('a DNS failure is unknown, not dead', async () => {
  assert.equal(
    await classifyProbeTarget('https://cdn.example/a.png', async () => {
      throw new Error('ENOTFOUND');
    }),
    'unresolved'
  );
  assert.equal(
    await probeImageUrl('https://cdn.example/a.png', {
      lookup: async () => {
        throw new Error('EAI_AGAIN');
      },
      fetchImpl: (async () => res(200)) as typeof fetch,
    }),
    'unknown'
  );
});
