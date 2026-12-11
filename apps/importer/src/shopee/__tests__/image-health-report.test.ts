/**
 * DOS/Rate#3165: the read-only image-health-report job. Probes are mocked; the fake rate client only
 * offers `select`, `eq`, `order` and `range`, so a write would throw.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImageProbe } from '../image-probe.js';
import {
  buildPool,
  buildReport,
  countStatuses,
  formatStatuses,
  MAX_STATUS_KEYS,
  DEFAULT_ARGS,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_UNHEALTHY,
  evaluate,
  hostOf,
  imageHealthReportWith,
  parseHealthArgs,
  readPictureSource,
  sampleHosts,
  takeEvenly,
  type HealthArgs,
  type PictureSource,
} from '../jobs/image-health-report.js';
import type { RateSupabaseClient } from '../types.js';

const args = (over: Partial<HealthArgs> = {}): HealthArgs => ({ ...DEFAULT_ARGS, ...over });
const url = (host: string, n: number) => `https://${host}/p/${String(n).padStart(3, '0')}.jpg`;
const many = (host: string, count: number) => Array.from({ length: count }, (_, i) => url(host, i));

/** A probe that answers by host: `dead` hosts 404, `flaky` hosts 503, everything else is ok. */
function probeBy(rules: { dead?: string[]; flaky?: string[]; deadUrls?: string[] } = {}) {
  const calls: string[] = [];
  const probe: ImageProbe = async u => {
    calls.push(u);
    const host = new URL(u).hostname;
    if (rules.deadUrls?.includes(u) || rules.dead?.includes(host)) {
      return { verdict: 'dead', reason: 'http 404' };
    }
    if (rules.flaky?.includes(host)) return { verdict: 'unknown', reason: 'http 503' };
    return { verdict: 'ok', reason: 'image/jpeg' };
  };
  return { probe, calls };
}

test('hostOf takes https hosts only', () => {
  assert.equal(hostOf('https://CDN.Example.com/a.jpg'), 'cdn.example.com');
  assert.equal(hostOf('http://cdn.example.com/a.jpg'), null);
  assert.equal(hostOf('/media/a.jpg'), null);
  assert.equal(hostOf(''), null);
  assert.equal(hostOf('https://cdn.example.com/a b.jpg'), null);
  assert.equal(hostOf(`https://cdn.example.com/${'a'.repeat(2100)}`), null);
});

test('takeEvenly: all when short, first and last when sampling, deterministic', () => {
  const list = Array.from({ length: 10 }, (_, i) => i);
  assert.deepEqual(takeEvenly(list, 20), list);
  assert.deepEqual(takeEvenly(list, 1), [0]);
  assert.deepEqual(takeEvenly(list, 2), [0, 9]);
  const five = takeEvenly(list, 5);
  assert.equal(five.length, 5);
  assert.equal(five[0], 0);
  assert.equal(five.at(-1), 9);
  assert.deepEqual(takeEvenly(list, 5), five);
  assert.deepEqual(takeEvenly(list, 0), []);
  assert.deepEqual(takeEvenly(list, -1), []);
});

test('buildPool dedupes per host and counts what is not https', () => {
  const pool = buildPool([
    url('a.com', 1),
    url('a.com', 1),
    url('a.com', 2),
    url('b.com', 1),
    'http://c.com/x.jpg',
    '/relative.jpg',
  ]);
  assert.deepEqual([...pool.byHost.keys()].sort(), ['a.com', 'b.com']);
  assert.equal(pool.byHost.get('a.com')!.size, 2);
  assert.equal(pool.skipped, 2);
});

test('sampleHosts is independent of input order and capped per host', () => {
  const urls = many('a.com', 50);
  const forward = sampleHosts(buildPool(urls), 7);
  const backward = sampleHosts(buildPool([...urls].reverse()), 7);
  assert.deepEqual(forward.get('a.com'), backward.get('a.com'));
  assert.equal(forward.get('a.com')!.length, 7);
});

test('buildReport counts ok, dead and other per host and never probes more than perHost per host', async () => {
  const { probe, calls } = probeBy({ dead: ['dead.com'], flaky: ['flaky.com'] });
  const source: PictureSource = {
    urls: [...many('good.com', 40), ...many('dead.com', 40), ...many('flaky.com', 40)],
    masters: [],
  };
  const report = await buildReport(source, args({ perHost: 10 }), probe);
  assert.equal(calls.length, 30);
  assert.equal(report.probed, 30);
  const by = Object.fromEntries(report.hosts.map(h => [h.host, h]));
  assert.deepEqual(
    [
      by['good.com']!.stored,
      by['good.com']!.sampled,
      by['good.com']!.ok,
      by['good.com']!.failurePct,
    ],
    [40, 10, 10, 0]
  );
  assert.deepEqual(
    [by['dead.com']!.dead, by['dead.com']!.other, by['dead.com']!.failurePct],
    [10, 0, 100]
  );
  assert.deepEqual(
    [by['flaky.com']!.dead, by['flaky.com']!.other, by['flaky.com']!.failurePct],
    [0, 10, 100]
  );
  assert.equal(by['dead.com']!.examples.length, 3);
  assert.match(by['dead.com']!.examples[0]!, /\(http 404\)$/);
});

test('buildReport probes the same URLs on two runs', async () => {
  const source: PictureSource = { urls: many('a.com', 60), masters: [] };
  const first = probeBy();
  const second = probeBy();
  await buildReport(source, args({ perHost: 8 }), first.probe);
  await buildReport(
    { urls: [...source.urls].reverse(), masters: [] },
    args({ perHost: 8 }),
    second.probe
  );
  assert.deepEqual([...first.calls].sort(), [...second.calls].sort());
});

test('a probe that returns a bare verdict string or throws is still classified', async () => {
  const probe: ImageProbe = async u => {
    if (u.endsWith('000.jpg')) return 'ok';
    if (u.endsWith('001.jpg')) return 'dead';
    throw new Error('network down');
  };
  const report = await buildReport({ urls: many('a.com', 3), masters: [] }, args(), probe);
  const h = report.hosts[0]!;
  assert.deepEqual([h.ok, h.dead, h.other], [1, 1, 1]);
});

test('per-host concurrency is respected', async () => {
  let inFlight = 0;
  let peak = 0;
  const probe: ImageProbe = async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 2));
    inFlight -= 1;
    return { verdict: 'ok' };
  };
  await buildReport(
    { urls: many('a.com', 12), masters: [] },
    args({ perHostConcurrency: 2, hostConcurrency: 1 }),
    probe
  );
  assert.equal(peak, 2);
});

test('host concurrency is respected', async () => {
  let inFlight = 0;
  let peak = 0;
  const probe: ImageProbe = async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 2));
    inFlight -= 1;
    return { verdict: 'ok' };
  };
  const urls = ['a.com', 'b.com', 'c.com', 'd.com', 'e.com', 'f.com'].flatMap(h => many(h, 4));
  await buildReport(
    { urls, masters: [] },
    args({ perHostConcurrency: 1, hostConcurrency: 3 }),
    probe
  );
  assert.equal(peak, 3);
});

test('evaluate: exit 0 at or under the threshold, 2 above it', async () => {
  const sourceUrls = many('a.com', 20);
  const run = async (deadUrls: string[], over: Partial<HealthArgs> = {}) => {
    const { probe } = probeBy({ deadUrls });
    const a = args(over);
    return evaluate(await buildReport({ urls: sourceUrls, masters: [] }, a, probe), a);
  };
  await Promise.all([
    run([]).then(r => assert.equal(r.code, EXIT_OK)),
    // 1 of 20 is 5%: at the limit, healthy.
    run([sourceUrls[0]!]).then(r => assert.equal(r.code, EXIT_OK)),
    // 2 of 20 is 10%: above it.
    run([sourceUrls[0]!, sourceUrls[1]!]).then(r => {
      assert.equal(r.code, EXIT_UNHEALTHY);
      assert.match(r.reasons[0]!, /a\.com: 10% of 20/);
    }),
    // A looser threshold clears the same data.
    run([sourceUrls[0]!, sourceUrls[1]!], { maxFailurePct: 10 }).then(r =>
      assert.equal(r.code, EXIT_OK)
    ),
  ]);
});

test('minSample keeps a tiny host from tripping the exit code', async () => {
  const { probe } = probeBy({ dead: ['tiny.com'] });
  const source: PictureSource = {
    urls: [...many('tiny.com', 2), ...many('big.com', 10)],
    masters: [],
  };
  const a = args({ minSample: 3 });
  const report = await buildReport(source, a, probe);
  assert.equal(report.hosts.find(h => h.host === 'tiny.com')!.failurePct, 100);
  assert.equal(evaluate(report, a).code, EXIT_OK);
  assert.equal(evaluate(report, args({ minSample: 2 })).code, EXIT_UNHEALTHY);
});

test('ignoreHosts shows a host but never trips the exit code', async () => {
  const { probe } = probeBy({ dead: ['blocked.com'] });
  const source: PictureSource = { urls: many('blocked.com', 10), masters: [] };
  const a = args({ ignoreHosts: ['blocked.com'] });
  const report = await buildReport(source, a, probe);
  assert.equal(report.hosts[0]!.failurePct, 100);
  assert.equal(evaluate(report, a).code, EXIT_OK);
  assert.equal(evaluate(report, args()).code, EXIT_UNHEALTHY);
});

test('blank master share: probes pictures in order, stops at the first working one, reuses verdicts', async () => {
  const good = url('good.com', 1);
  const dead1 = url('dead.com', 1);
  const dead2 = url('dead.com', 2);
  const source: PictureSource = {
    urls: [good, dead1, dead2],
    masters: [
      { slug: 'm-ok', pictures: [dead1, good] },
      { slug: 'm-blank', pictures: [dead1, dead2] },
      { slug: 'm-none', pictures: [] },
      { slug: 'm-relative', pictures: ['/media/a.jpg'] },
    ],
  };
  const { probe, calls } = probeBy({ dead: ['dead.com'] });
  const a = args({ minSample: 99 });
  const report = await buildReport(source, a, probe);
  assert.equal(report.masters.sampled, 4);
  assert.equal(report.masters.blank, 3);
  assert.equal(report.masters.blankPct, 75);
  assert.deepEqual(report.masters.examples, ['m-blank', 'm-none', 'm-relative']);
  // Three distinct URLs, each probed once even though masters reuse them.
  assert.equal(calls.length, 3);
  const verdict = evaluate(report, a);
  assert.equal(verdict.code, EXIT_UNHEALTHY);
  assert.match(verdict.reasons[0]!, /75% of 4 checked published masters/);
});

test('blank master share at the limit is healthy, and masterSample caps the sample', async () => {
  const masters = Array.from({ length: 40 }, (_, i) => ({
    slug: `m-${String(i).padStart(2, '0')}`,
    pictures: [i < 2 ? url('dead.com', i) : url('good.com', i)],
  }));
  const { probe } = probeBy({ dead: ['dead.com'] });
  const full = await buildReport(
    { urls: [], masters },
    args({ masterSample: 40, masterPerHost: 200 }),
    probe
  );
  assert.equal(full.masters.blankPct, 5);
  assert.equal(evaluate(full, args()).code, EXIT_OK);
  const capped = await buildReport(
    { urls: [], masters },
    args({ masterSample: 10, masterPerHost: 200 }),
    probe
  );
  assert.equal(capped.masters.sampled, 10);
  const off = await buildReport(
    { urls: many('good.com', 3), masters },
    args({ masterSample: 0 }),
    probe
  );
  assert.equal(off.masters.sampled, 0);
  assert.equal(evaluate(off, args()).code, EXIT_OK);
});

test('parseHealthArgs: defaults, values and strict failures', () => {
  assert.deepEqual(parseHealthArgs([]), { ...DEFAULT_ARGS, ignoreHosts: [] });
  const parsed = parseHealthArgs([
    '--per-host',
    '5',
    '--max-failure-pct',
    '2.5',
    '--max-blank-master-pct',
    '10',
    '--master-sample',
    '0',
    '--master-per-host',
    '7',
    '--min-sample',
    '2',
    '--ignore-hosts',
    'A.com, b.com,a.com',
    '--per-host-concurrency',
    '1',
    '--host-concurrency',
    '2',
  ]);
  assert.deepEqual(parsed, {
    perHost: 5,
    maxFailurePct: 2.5,
    maxBlankMasterPct: 10,
    masterSample: 0,
    masterPerHost: 7,
    minSample: 2,
    ignoreHosts: ['a.com', 'b.com'],
    perHostConcurrency: 1,
    hostConcurrency: 2,
  });
  const bad: string[][] = [
    ['--nope', '1'],
    ['--per-host'],
    ['--per-host', '--min-sample'],
    ['--per-host=5'],
    ['--per-host', '5', '--per-host', '6'],
    ['--per-host', '0'],
    ['--per-host', '201'],
    ['--per-host', '1.5'],
    ['--max-failure-pct', '101'],
    ['--max-failure-pct', '-1'],
    ['--per-host-concurrency', '9'],
    ['--ignore-hosts', 'bad host'],
    ['--ignore-hosts', 'a.com,,b.com'],
    ['stray'],
  ];
  for (const argv of bad) assert.throws(() => parseHealthArgs(argv), Error, argv.join(' '));
  assert.throws(() => parseHealthArgs([1 as unknown as string]), Error);
});

type Row = Record<string, unknown>;
function fakeClient(tables: Record<'master_products' | 'items' | 'products', Row[]>) {
  const reads: string[] = [];
  const client = {
    from(table: keyof typeof tables) {
      const rows = tables[table];
      const eq: Array<[string, unknown]> = [];
      let range: [number, number] | null = null;
      const builder = {
        select(cols: string) {
          reads.push(`${table}:${cols}`);
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          reads.push(`${table}:eq:${c}=${String(v)}`);
          return builder;
        },
        order() {
          return builder;
        },
        range(from: number, to: number) {
          range = [from, to];
          return builder;
        },
        then(resolve: (v: unknown) => void) {
          const hit = rows.filter(r => eq.every(([c, v]) => r[c] === v));
          resolve({ data: range ? hit.slice(range[0], range[1] + 1) : hit, error: null });
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, reads };
}

test('readPictureSource collects thumbnails and images of the three tables, selects only', async () => {
  const { client, reads } = fakeClient({
    master_products: [
      {
        id: 'm1',
        slug: 'phone-a',
        status: 'published',
        entity_type: 'product',
        thumbnail: url('a.com', 1),
        images: [url('a.com', 2)],
      },
      {
        id: 'm2',
        slug: 'draft',
        status: 'draft',
        entity_type: 'product',
        images: [url('x.com', 1)],
      },
      {
        id: 'm3',
        slug: 'brand',
        status: 'published',
        entity_type: 'brand',
        images: [url('x.com', 2)],
      },
    ],
    items: [{ id: 'i1', thumbnail: url('b.com', 1), images: [url('b.com', 2), 5, null] }],
    products: [{ id: 'p1', images: [url('c.com', 1)] }, { id: 'p2', images: null }, { id: 'p1' }],
  });
  const source = await readPictureSource(client);
  assert.deepEqual([...source.urls].sort(), [
    url('a.com', 1),
    url('a.com', 2),
    url('b.com', 1),
    url('b.com', 2),
    url('c.com', 1),
  ]);
  assert.deepEqual(source.masters, [
    { slug: 'phone-a', pictures: [url('a.com', 1), url('a.com', 2)] },
  ]);
  assert.ok(reads.includes('master_products:eq:status=published'));
  assert.ok(reads.includes('master_products:eq:entity_type=product'));
});

test('readPictureSource pages through more than one page of rows', async () => {
  const rows = Array.from({ length: 1201 }, (_, i) => ({ id: `p${i}`, images: [url('a.com', i)] }));
  const { client } = fakeClient({ master_products: [], items: [], products: rows });
  const source = await readPictureSource(client);
  assert.equal(source.urls.length, 1201);
});

test('readPictureSource fails loudly on a database error', async () => {
  const client = {
    from() {
      const builder = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: () => builder,
        then: (resolve: (v: unknown) => void) =>
          resolve({ data: null, error: { message: 'permission denied' } }),
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;
  await assert.rejects(
    readPictureSource(client),
    /Failed to read master_products: permission denied/
  );
});

test('imageHealthReportWith returns the code and the reasons end to end', async () => {
  const tables = {
    master_products: [
      {
        id: 'm1',
        slug: 'phone-a',
        status: 'published',
        entity_type: 'product',
        images: [url('dead.com', 1)],
      },
    ],
    items: [],
    products: [{ id: 'p1', images: many('dead.com', 5) }],
  };
  const { client } = fakeClient(tables);
  const dead = probeBy({ dead: ['dead.com'] });
  const sick = await imageHealthReportWith(client, args(), dead.probe);
  assert.equal(sick.code, EXIT_UNHEALTHY);
  assert.equal(sick.reasons.length, 2);
  assert.equal(sick.report.masters.blank, 1);

  const healthy = await imageHealthReportWith(client, args(), probeBy().probe);
  assert.equal(healthy.code, EXIT_OK);
  assert.deepEqual(healthy.reasons, []);
});

test('the master check never sends a host more than perHost + masterPerHost requests', async () => {
  // 100 masters, every picture on one host: 600 distinct URLs.
  const masters = Array.from({ length: 100 }, (_, m) => ({
    slug: `m-${String(m).padStart(3, '0')}`,
    pictures: Array.from({ length: 6 }, (_, i) => url('cdn.com', m * 10 + i)),
  }));
  const { probe, calls } = probeBy();
  const a = args({ perHost: 5, masterPerHost: 7, masterSample: 100 });
  const report = await buildReport({ urls: masters.flatMap(m => m.pictures), masters }, a, probe);
  assert.equal(calls.length, 12);
  assert.equal(report.probed, 12);
  // Masters whose pictures were never probed are unknown, not blank.
  assert.equal(report.masters.blank, 0);
  assert.ok(report.masters.unknown > 0);
  assert.equal(report.masters.checked + report.masters.unknown, 100);
});

test('master-phase requests also respect the per-host concurrency', async () => {
  let inFlight = 0;
  let peak = 0;
  const probe: ImageProbe = async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 2));
    inFlight -= 1;
    return { verdict: 'ok' };
  };
  const masters = Array.from({ length: 20 }, (_, m) => ({
    slug: `m-${m}`,
    pictures: [url('cdn.com', m)],
  }));
  await buildReport(
    { urls: [], masters },
    args({ perHostConcurrency: 2, hostConcurrency: 8, masterPerHost: 50 }),
    probe
  );
  assert.equal(peak, 2);
});

test('a URL shared by concurrent masters is probed once', async () => {
  const shared = url('cdn.com', 1);
  const masters = Array.from({ length: 8 }, (_, m) => ({ slug: `m-${m}`, pictures: [shared] }));
  const { probe, calls } = probeBy();
  const report = await buildReport({ urls: [], masters }, args({ hostConcurrency: 8 }), probe);
  assert.equal(calls.length, 1);
  assert.equal(report.probed, 1);
});

test('masters on unknown or ignored hosts are unknown, not blank', async () => {
  const masters = [
    { slug: 'm-flaky', pictures: [url('flaky.com', 1)] },
    { slug: 'm-blocked', pictures: [url('blocked.com', 1)] },
    { slug: 'm-dead', pictures: [url('dead.com', 1)] },
    { slug: 'm-good', pictures: [url('good.com', 1)] },
  ];
  const { probe } = probeBy({ flaky: ['flaky.com'], dead: ['blocked.com', 'dead.com'] });
  const a = args({ ignoreHosts: ['blocked.com'], minSample: 99 });
  const report = await buildReport({ urls: [], masters }, a, probe);
  assert.deepEqual(
    [report.masters.sampled, report.masters.checked, report.masters.blank, report.masters.unknown],
    [4, 2, 1, 2]
  );
  assert.deepEqual(report.masters.examples, ['m-dead']);
  assert.equal(report.masters.blankPct, 50);
});

test('a run that read nothing is an error, not healthy', async () => {
  const { probe } = probeBy();
  const empty = await buildReport({ urls: [], masters: [] }, args(), probe);
  const verdict = evaluate(empty, args());
  assert.equal(verdict.code, EXIT_ERROR);
  assert.match(verdict.reasons[0]!, /nothing was checked/);
  const { client } = fakeClient({ master_products: [], items: [], products: [] });
  assert.equal((await imageHealthReportWith(client, args(), probe)).code, EXIT_ERROR);
});

test('buildReport counts each failing reason per host in statuses (DOS/Rate#3599)', async () => {
  const probe: ImageProbe = async u => {
    const n = Number(u.match(/(\d+)\.jpg$/)![1]);
    const host = new URL(u).hostname;
    if (host === 'geo.com') return { verdict: 'unknown', reason: 'http 403' };
    if (host === 'mixed.com') {
      if (n < 3) return { verdict: 'unknown', reason: 'http 403' };
      if (n < 5) return { verdict: 'unknown', reason: 'timeout' };
      if (n < 6) return { verdict: 'dead', reason: 'http 404' };
      return { verdict: 'ok' };
    }
    return { verdict: 'ok' };
  };
  const source: PictureSource = {
    urls: [...many('geo.com', 6), ...many('mixed.com', 8), ...many('fine.com', 4)],
    masters: [],
  };
  const report = await buildReport(source, args(), probe);
  const by = Object.fromEntries(report.hosts.map(h => [h.host, h]));
  assert.deepEqual(by['geo.com']!.statuses, { 'http 403': 6 });
  assert.deepEqual(by['mixed.com']!.statuses, { 'http 403': 3, timeout: 2, 'http 404': 1 });
  assert.deepEqual(by['fine.com']!.statuses, {});
  // Every failing probe is counted, so the map adds up to dead + other.
  for (const h of report.hosts) {
    assert.equal(
      Object.values(h.statuses).reduce((a, b) => a + b, 0),
      h.dead + h.other
    );
  }
  // The summary JSON carries the map.
  const json = JSON.parse(JSON.stringify(report)) as { hosts: Array<{ statuses: object }> };
  assert.ok(json.hosts.every(h => typeof h.statuses === 'object'));
});

test('the host alert keeps its exact shape: Rate Services anchors on the end of the line', async () => {
  const probe: ImageProbe = async () => ({ verdict: 'unknown', reason: 'http 403' });
  const report = await buildReport({ urls: many('geo.com', 5), masters: [] }, args(), probe);
  const { reasons } = evaluate(report, args());
  assert.match(
    reasons[0]!,
    /^geo\.com: 100% of 5 sampled URLs fail \(0 dead, 5 other\), limit \d+%$/
  );
});

test('countStatuses orders by count, bounds keys and key length, and treats a hostile key as data', () => {
  assert.deepEqual(countStatuses([]), {});
  assert.equal(formatStatuses({}), '');
  assert.equal(
    formatStatuses(countStatuses(['timeout', 'http 403', 'http 403'])),
    ' http 403 x2, timeout x1'
  );
  const many = Array.from({ length: MAX_STATUS_KEYS + 5 }, (_, i) => `http 200 content-type t${i}`);
  const counted = countStatuses(many);
  assert.equal(Object.keys(counted).length, MAX_STATUS_KEYS + 1);
  assert.equal(counted['more'], 5);
  // A reason literally named "more" adds to the overflow count and is not overwritten.
  const literal = countStatuses([
    ...Array.from({ length: MAX_STATUS_KEYS }, (_, i) => `r${i}`),
    'overflow-a',
    'overflow-b',
    'more',
  ]);
  assert.equal(literal['more'], 4);
  assert.equal(
    Object.values(literal).reduce((a, b) => a + b, 0),
    MAX_STATUS_KEYS + 3
  );
  const long = countStatuses(['x'.repeat(5000)]);
  assert.ok(Object.keys(long)[0]!.length <= 80);
  const hostile = countStatuses(['__proto__', 'constructor']);
  assert.equal(Object.getPrototypeOf(hostile), Object.prototype);
  assert.deepEqual(Object.keys(hostile).sort(), ['__proto__', 'constructor']);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
});
