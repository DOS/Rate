/**
 * DOS/Rate#2868: published masters whose every picture is a 404. The probe tells a dead URL from a
 * throttled one, a master keeps its working pictures, takes the next working listing picture when its
 * own are gone, and the repair job writes only the masters it can fix.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import {
  classifyProbeTarget,
  createPinnedLookup,
  failureReason,
  isPublicAddress,
  planMasterImages,
  probeImageUrl,
  probeImageUrlDetailed,
  selectWorkingImages,
  type ImageProbe,
} from '../image-probe.js';
import {
  DEFAULT_IMAGE_PROBE,
  parseDeadImageArgs,
  repairDeadImagesWith,
} from '../jobs/repair-dead-images.js';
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
    deadDetails: [{ url: 'b', reason: 'dead' }],
    unprobed: 0,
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
    deadDetails: [{ url: 'https://c.example/dead.png', reason: 'dead' }],
    kept: 1,
    unprobed: 0,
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

test('the probe connects to the checked address even if DNS answers 127.0.0.1 the second time', async () => {
  let lookups = 0;
  const lookup = async () => (++lookups === 1 ? ['93.184.216.34'] : ['127.0.0.1']);
  let seenOptions: http.RequestOptions | undefined;
  let seenUrl = '';
  const requestImpl = ((url: URL, options: http.RequestOptions, cb: (res: unknown) => void) => {
    seenUrl = String(url);
    seenOptions = options;
    const req = new EventEmitter() as EventEmitter & { end: () => void };
    req.end = () => cb({ statusCode: 200, headers: { 'content-type': 'image/png' }, destroy() {} });
    return req;
  }) as unknown as typeof http.request;

  assert.equal(await probeImageUrl('http://cdn.example/a.png', { lookup, requestImpl }), 'ok');
  assert.equal(lookups, 1, 'the host is resolved once');
  assert.equal(seenUrl, 'http://cdn.example/a.png', 'host name kept for Host and SNI');

  const pinned = seenOptions!.lookup as unknown as (
    host: string,
    opts: { all?: boolean },
    cb: (err: unknown, address: unknown, family?: number) => void
  ) => void;
  const answers: unknown[] = [];
  pinned('cdn.example', {}, (_e, address, family) => answers.push([address, family]));
  pinned('cdn.example', { all: true }, (_e, address) => answers.push(address));
  assert.deepEqual(answers, [['93.184.216.34', 4], [{ address: '93.184.216.34', family: 4 }]]);
  assert.equal(lookups, 1, 'the pinned lookup never asks the resolver again');
});

test('createPinnedLookup answers only with the validated addresses', () => {
  const lookup = createPinnedLookup(['2606:4700::1111', '93.184.216.34']);
  let all: unknown;
  lookup('anything.example', { all: true }, (_e, address) => {
    all = address;
  });
  assert.deepEqual(all, [
    { address: '2606:4700::1111', family: 6 },
    { address: '93.184.216.34', family: 4 },
  ]);
});

test('a pinned 3xx is returned as unknown, never followed', async () => {
  const requestImpl = ((_u: URL, _o: http.RequestOptions, cb: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: () => void };
    req.end = () =>
      cb({ statusCode: 302, headers: { location: 'http://127.0.0.1/x' }, destroy() {} });
    return req;
  }) as unknown as typeof http.request;
  assert.equal(
    await probeImageUrl('http://cdn.example/a.png', { lookup: publicLookup, requestImpl }),
    'unknown'
  );
});

const urls = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `https://c.example/p${i}.png`);

test('#3061: a 30-image master with one dead URL keeps the other 29, none dropped unprobed', async () => {
  const all = urls(30);
  const dead = all[3]!;
  const plan = await planMasterImages({ images: all, thumbnail: all[0]! }, [], probeFrom([dead]));
  assert.equal(plan.action, 'replace');
  assert.equal(plan.images.length, 29);
  assert.deepEqual(
    plan.images,
    all.filter(u => u !== dead)
  );
  assert.deepEqual(plan.dead, [dead]);
  assert.equal(plan.kept, 29);
});

test('#3061: URLs beyond the probe cap are kept unprobed, only proven-dead ones go', async () => {
  const all = urls(120);
  const probed: string[] = [];
  const probe: ImageProbe = async u => {
    probed.push(u);
    return u === all[5] ? 'dead' : 'ok';
  };
  const result = await selectWorkingImages(all, probe);
  assert.equal(probed.length, 100, 'the CDN is asked about at most 100 URLs');
  assert.equal(result.unprobed, 20);
  assert.equal(result.images.length, 119);
  assert.ok(result.images.includes(all[119]!), 'a URL that was never probed stays');
  assert.deepEqual(result.dead, [all[5]]);
});

test('#3061: a master that stores more than 50 pictures keeps all but the proven-dead one', async () => {
  const all = urls(60);
  const plan = await planMasterImages({ images: all, thumbnail: null }, [], probeFrom([all[10]!]));
  assert.equal(plan.action, 'replace');
  assert.equal(plan.images.length, 59, 'its own gallery is never cut');
  assert.equal(plan.kept, 59);
  // Pictures taken from other listings are capped at 50.
  const fallback = await planMasterImages(
    { images: [all[0]!], thumbnail: null },
    [all],
    probeFrom([all[0]!])
  );
  assert.equal(fallback.fromListing, true);
  assert.equal(fallback.images.length, 50);
});

test('#3061: a 2xx with a generic binary type is unknown (kept), HTML and text stay dead', async () => {
  const verdict = async (type: string | null) => {
    const headers = type === null ? undefined : { 'content-type': type };
    return probeImageUrlDetailed('https://cdn.example/a.jpg', {
      lookup: async () => ['93.184.216.34'],
      fetchImpl: (async () => new Response(null, { status: 200, headers })) as typeof fetch,
    });
  };
  assert.equal((await verdict('application/octet-stream')).verdict, 'unknown');
  assert.equal((await verdict('binary/octet-stream')).verdict, 'unknown');
  assert.equal((await verdict('application/x-octet-stream')).verdict, 'unknown');
  assert.equal((await verdict('application/force-download')).verdict, 'unknown');
  assert.equal(
    (await verdict(null)).verdict,
    'unknown',
    'a missing type is not proof of a dead file'
  );
  assert.equal((await verdict('Binary/Octet-Stream; charset=binary')).verdict, 'unknown');
  assert.equal((await verdict('image/webp')).verdict, 'ok');
  assert.equal((await verdict('text/html; charset=utf-8')).verdict, 'dead');
  assert.equal((await verdict('text/plain')).verdict, 'dead');
  assert.equal((await verdict('application/json')).verdict, 'dead');
  assert.match((await verdict('text/html')).reason ?? '', /content-type text\/html/);
  // probeImageUrl keeps answering with the bare verdict.
  assert.equal(
    await probeImageUrl('https://cdn.example/a.jpg', {
      lookup: async () => ['93.184.216.34'],
      fetchImpl: (async () =>
        new Response(null, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        })) as typeof fetch,
    }),
    'unknown'
  );
});

test('#3061: the repair job keeps 29 of 30 on apply and the dry run prints each dead URL with its reason', async () => {
  const all = urls(30);
  const dead = all[7]!;
  const masters: Row[] = [
    {
      id: 'm30',
      slug: 'thirty',
      status: 'published',
      entity_type: 'product',
      images: all,
      thumbnail: all[0],
    },
  ];
  const probe: ImageProbe = async u =>
    u === dead ? { verdict: 'dead', reason: 'http 404' } : { verdict: 'ok' };
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: unknown) => {
    lines.push(String(line));
  };
  let plan;
  try {
    plan = await repairDeadImagesWith(fakeClient(masters, []).client, { apply: false }, probe);
  } finally {
    console.log = original;
  }
  assert.equal(plan.replace.length, 1);
  assert.equal(plan.replace[0]!.plan.images.length, 29);
  const deadLine = lines.find(l => l.includes('"event":"images.dead"'));
  assert.ok(deadLine, 'the dry run logs the dead URL');
  const entry = JSON.parse(deadLine) as { message: string };
  assert.match(entry.message, /thirty: dead https:\/\/c\.example\/p7\.png \(http 404\)/);
  const replaceLine = lines.find(l => l.includes('"event":"images.replace"'));
  assert.match(JSON.parse(replaceLine!).message, /1 dead, 29 kept/);

  const applied = fakeClient(masters, []);
  const done = await repairDeadImagesWith(applied.client, { apply: true, expect: 1 }, probe);
  assert.equal(done.written, 1);
  assert.deepEqual(
    (applied.updates[0]!.values.images as string[]).length,
    29,
    'the 29 working pictures are written back'
  );
  assert.ok(!(applied.updates[0]!.values.images as string[]).includes(dead));
});

test('#3061: the job without an injected probe reports the CDN reason in the dry run', async () => {
  // The job's default probe is probeImageUrlDetailed: with a fetch that answers 404 and an HTML page,
  // the reasons reach the plan. (probeImageUrlDetailed is what the default calls.)
  const answers: Record<string, Response> = {
    'https://cdn.example/gone.png': new Response(null, { status: 404 }),
    'https://cdn.example/page.png': new Response(null, {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }),
  };
  const detail = async (url: string) =>
    probeImageUrlDetailed(url, {
      lookup: async () => ['93.184.216.34'],
      fetchImpl: (async () => answers[url]!) as typeof fetch,
    });
  assert.deepEqual(await detail('https://cdn.example/gone.png'), {
    verdict: 'dead',
    reason: 'http 404',
  });
  assert.deepEqual(await detail('https://cdn.example/page.png'), {
    verdict: 'dead',
    reason: 'http 200 content-type text/html',
  });
  const result = await selectWorkingImages(
    ['https://cdn.example/gone.png', 'https://cdn.example/page.png'],
    detail
  );
  assert.deepEqual(result.deadDetails, [
    { url: 'https://cdn.example/gone.png', reason: 'http 404' },
    { url: 'https://cdn.example/page.png', reason: 'http 200 content-type text/html' },
  ]);
});

test('#3061: the CLI default probe answers with a reason (no network: a blocked address)', async () => {
  // 127.0.0.1 is refused before any request, so this reaches no host.
  assert.deepEqual(await DEFAULT_IMAGE_PROBE('http://127.0.0.1/a.png'), {
    verdict: 'dead',
    reason: 'blocked address or scheme',
  });
});

test('a probe names a timeout and the code of any other fetch failure (DOS/Rate#3599)', async () => {
  const publicLookup = async () => ['93.184.216.34'];
  const failWith = (error: unknown) =>
    probeImageUrlDetailed('https://cdn.example.com/a.jpg', {
      lookup: publicLookup,
      fetchImpl: (async () => {
        throw error;
      }) as typeof fetch,
    });
  const timeout = await failWith(new DOMException('The operation timed out.', 'TimeoutError'));
  assert.deepEqual(timeout, { verdict: 'unknown', reason: 'timeout' });
  const aborted = await failWith(new DOMException('aborted', 'AbortError'));
  assert.deepEqual(aborted, { verdict: 'unknown', reason: 'timeout' });
  const refused = await failWith(
    Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), { code: 'ECONNREFUSED' })
  );
  assert.deepEqual(refused, { verdict: 'unknown', reason: 'request failed (ECONNREFUSED)' });
  const fromCause = await failWith(
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } })
  );
  assert.equal(fromCause.reason, 'request failed (CERT_HAS_EXPIRED)');
  const causedTimeout = await failWith(
    Object.assign(new TypeError('fetch failed'), { cause: { name: 'TimeoutError' } })
  );
  assert.equal(causedTimeout.reason, 'timeout');
});

test('failureReason never echoes a URL, a message or a hostile value', () => {
  assert.equal(
    failureReason(new Error('GET https://secret.example/a.jpg?token=1 failed')),
    'request failed'
  );
  assert.equal(
    failureReason(Object.assign(new Error('x'), { code: 'https://evil/x' })),
    'request failed'
  );
  assert.equal(
    failureReason(Object.assign(new Error('x'), { code: 'A'.repeat(100) })),
    'request failed'
  );
  assert.equal(failureReason(Object.assign(new Error('x'), { code: 42 })), 'request failed');
  assert.equal(failureReason(null), 'request failed');
  assert.equal(failureReason('boom'), 'request failed');
  assert.equal(failureReason(undefined), 'request failed');
  const throwing = {
    get name(): string {
      throw new Error('getter');
    },
    get code(): string {
      throw new Error('getter');
    },
    get cause(): unknown {
      throw new Error('getter');
    },
  };
  assert.equal(failureReason(throwing), 'request failed');
});
