import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  GUARD_SQL,
  SESSION_SQL,
  URL_PARAMS,
  categoryOf,
  checkReadOnly,
  checkRestRole,
  createCollector,
  createGetOnlyFetch,
  jwtRole,
  readTable,
  readViaPostgrest,
  formatPlan,
  loadKeyOf,
  parseCliArgs,
  parsePageSize,
  parseRowCount,
  pgEnvFromUrl,
  heldReason,
  isCodeToken,
  isWholeNameKey,
  planRekeys,
  slugOf,
  runSession,
  sanitizeText,
  splitKey,
  watchRespelling,
} from './rekey-dry-run.mjs';

test('the session is one read-only transaction of SELECTs, guard first', () => {
  // Statements end in ";" or a psql "\gset"; "\if" and "\endif" are psql lines.
  const parts = SESSION_SQL.split(
    /(?:;|\\gset)\s*\n|\n(?=\\)|(?<=\\if :guard_ok|\\endif)\n/
  )
    .map((s) => s.trim().replace(/;$/, ''))
    .filter(Boolean);
  assert.deepEqual(parts.slice(0, 1), ['BEGIN READ ONLY']);
  assert.equal(parts[parts.length - 1], 'ROLLBACK');
  assert.match(parts[1], /AS guard_ok$/, 'psql decides first');
  assert.match(
    parts[2],
    /^SELECT 'guard'/,
    'then the guard row for this script'
  );
  assert.equal(
    parts[3],
    '\\if :guard_ok',
    'the data reads only run past the guard'
  );
  assert.equal(parts[parts.length - 2], '\\endif');
  const reads = parts.slice(1, -1).filter((s) => !s.startsWith('\\'));
  assert.equal(reads.length, 5);
  for (const sql of reads) {
    assert.match(sql, /^SELECT\b/);
    assert.doesNotMatch(
      sql,
      /\b(?:INSERT\s+INTO|UPDATE\s+\w|DELETE\s+FROM|ALTER|DROP|TRUNCATE\s+\w|CREATE|GRANT|COPY)\b/i
    );
  }
  for (const guard of [parts[1], parts[2]]) {
    assert.match(
      guard,
      /has_any_column_privilege\(current_user, t, 'INSERT, UPDATE'\)/,
      'column grants count'
    );
  }
  assert.match(parts[1], /:'allow_write' = 'on'/);
  assert.match(
    parts[1],
    /current_setting\('transaction_read_only'\) = 'on'\s+AND/
  );
});

test('refuses a session that is not read-only, or a role that can write', () => {
  assert.throws(
    () => checkReadOnly({ read_only: 'off', superuser: false, writable: [] }),
    /not read-only/
  );
  assert.throws(() => checkReadOnly(null), /not read-only/);
  assert.throws(
    () =>
      checkReadOnly({
        read_only: 'on',
        superuser: false,
        writable: ['rate.products'],
      }),
    /role can write \(rate\.products\)/
  );
  assert.throws(
    () => checkReadOnly({ read_only: 'on', superuser: true, writable: [] }),
    /superuser/
  );
  assert.equal(
    checkReadOnly({ read_only: 'on', superuser: false, writable: [] }),
    'SELECT-only role'
  );
  assert.equal(
    checkReadOnly(
      { read_only: 'on', superuser: true, writable: [] },
      { allowWriteCapableRole: true }
    ),
    'role can write; transaction forced read-only'
  );
  assert.throws(
    () =>
      checkReadOnly(
        { read_only: 'off', superuser: true, writable: [] },
        { allowWriteCapableRole: true }
      ),
    /not read-only/,
    'the override never lifts the read-only transaction'
  );
});

test('the connection string becomes PG* variables and no error repeats it', () => {
  assert.deepEqual(
    pgEnvFromUrl(
      'postgresql://ro%40x:s%23cret@db.example:6543/postgres?sslmode=require'
    ),
    {
      PGHOST: 'db.example',
      PGPORT: '6543',
      PGUSER: 'ro@x',
      PGPASSWORD: 's#cret',
      PGDATABASE: 'postgres',
      PGSSLMODE: 'require',
    }
  );
  // libpq's TLS parameters are passed on, and an IPv6 host loses its brackets.
  assert.deepEqual(
    pgEnvFromUrl(
      'postgresql://ro:pw@[2001:db8::1]:5432/postgres?sslmode=verify-full&sslrootcert=system'
    ),
    {
      PGHOST: '2001:db8::1',
      PGPORT: '5432',
      PGUSER: 'ro',
      PGPASSWORD: 'pw',
      PGDATABASE: 'postgres',
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: 'system',
    }
  );
  // A parameter libpq would not read ("ssl=true") is refused, never dropped.
  assert.throws(
    () => pgEnvFromUrl('postgresql://ro:secret@db.example/postgres?ssl=true'),
    (err) =>
      /query parameter .* ssl\./.test(err.message) &&
      !err.message.includes('secret')
  );
  for (const bad of [
    'postgresql://ro:secret%zz@db.example/postgres',
    'not a url secret',
    'https://ro:secret@x/y',
  ]) {
    assert.throws(
      () => pgEnvFromUrl(bad),
      (err) => !err.message.includes('secret')
    );
  }
});

/**
 * A fake psql: answers the first statements it gets with the guard line (when
 * `lines` starts with one), the rest of `lines` once stdin ends, then exits with
 * `code` (stderr gets `stderr`). Killed, it prints nothing more.
 */
function fakeSpawn({ lines = [], code = 0, stderr = '' }) {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    const call = { cmd, args, opts, child, script: '' };
    calls.push(call);
    let done = false;
    const finish = (rest) => {
      if (done) return;
      done = true;
      child.stdout.end(rest.length > 0 ? rest.join('\n') + '\n' : '');
      child.stderr.end(stderr);
      setTimeout(() => child.emit('close', code), 10);
    };
    child.kill = () => {
      child.killed = true;
      finish([]);
    };
    let answered = false;
    child.stdin.on('data', (d) => {
      call.script += d;
      if (answered) return;
      answered = true;
      if (lines[0]?.startsWith('guard\t')) child.stdout.write(lines[0] + '\n');
      else finish(lines);
    });
    child.stdin.on('end', () => finish(lines.slice(1)));
    return child;
  };
  return { spawnFn, calls };
}

test('one psql session, read-only options, no URL on the command line', async () => {
  const { spawnFn, calls } = fakeSpawn({
    lines: [
      'guard\t{"read_only":"on","superuser":false,"writable":[]}',
      'master\t{"id":"m1","model_key":"samsung:galaxy-s25-tang-tai:unknown","status":"draft"}',
      'listing\t{"id":"p1","master_id":"m1","title":"T1"}',
      'price\t{"product_id":"p1","rows":4}',
    ],
  });
  const collector = createCollector({
    keyOf: () => 'samsung:galaxy-s25:unknown',
    onGuard: (g) => checkReadOnly(g),
  });
  await runSession(
    { PGHOST: 'db.example', PGPASSWORD: 'secret' },
    collector.line,
    spawnFn
  );
  assert.equal(calls.length, 1, 'one session');
  assert.equal(calls[0].cmd, 'psql');
  assert.ok(
    !calls[0].args.join(' ').includes('secret'),
    'no credential in the arguments'
  );
  assert.equal(
    calls[0].opts.env.PGOPTIONS,
    '-c default_transaction_read_only=on'
  );
  assert.equal(calls[0].opts.env.PGPASSWORD, 'secret');
  assert.equal(calls[0].script, `${SESSION_SQL}\n`);
  assert.deepEqual(collector.data.listings, [
    {
      id: 'p1',
      master_id: 'm1',
      key: 'samsung:galaxy-s25:unknown',
      title: 'T1',
    },
  ]);
  assert.deepEqual(collector.data.priceRows, [{ product_id: 'p1', rows: 4 }]);
});

test('a failing guard stops the session before data is kept; psql errors are withheld', async () => {
  const writer = fakeSpawn({
    lines: [
      'guard\t{"read_only":"on","superuser":true,"writable":[]}',
      'master\t{"id":"m1","model_key":"a:b:c","status":"draft"}',
    ],
  });
  const collector = createCollector({
    keyOf: () => null,
    onGuard: (g) => checkReadOnly(g),
  });
  await assert.rejects(
    runSession({}, collector.line, writer.spawnFn),
    /superuser/
  );
  assert.equal(collector.data.masters.length, 0);
  assert.ok(writer.calls[0].child.killed);
  // Without the override, psql itself skips the data reads for such a role.
  assert.ok(writer.calls[0].args.includes('allow_write=off'));
  assert.ok(
    writer.calls[0].script.indexOf('\\if :guard_ok') <
      writer.calls[0].script.indexOf('FROM rate.master_products')
  );
  assert.ok(writer.calls[0].script.startsWith(GUARD_SQL));
  const allowed = fakeSpawn({ lines: [] });
  await assert.rejects(
    runSession({}, () => {}, allowed.spawnFn, { allowWriteCapableRole: true }),
    /no read-only check/
  );
  assert.ok(allowed.calls[0].args.includes('allow_write=on'));
  const noGuard = createCollector({ keyOf: () => null, onGuard: () => {} });
  assert.throws(
    () => noGuard.line('master\t{"id":"m1"}'),
    /before the read-only check/
  );
  const broken = fakeSpawn({
    code: 2,
    stderr: 'invalid percent-encoded token: "secret%zz"\n',
  });
  await assert.rejects(
    runSession({}, () => {}, broken.spawnFn),
    (err) =>
      /exit 2, 1 error line\(s\) withheld/.test(err.message) &&
      !err.message.includes('secret')
  );
});

test('categories, key parts and the #1407 respelling', () => {
  assert.deepEqual(splitKey('samsung:galaxy-s25:256gb'), {
    item: 'samsung:galaxy-s25',
    variant: '256gb',
  });
  assert.equal(
    categoryOf('samsung:galaxy-s25-tang-tai:unknown'),
    'gift-word (#1441)'
  );
  assert.equal(
    categoryOf('asus:vivobook-14-kem-chuot:512gb'),
    'gift-word (#1441)'
  );
  assert.equal(
    categoryOf('apple:watch-se2-40mm:unknown'),
    'watch-spelling (#1407)'
  );
  assert.equal(categoryOf('apple:watch-series-10-46mm:64gb'), 'other');
  assert.equal(
    watchRespelling('apple:watch-se2-40mm:unknown'),
    'apple:watch-se-2-40mm:unknown'
  );
  assert.equal(
    watchRespelling('apple:watch-series10:unknown'),
    'apple:watch-series-10:unknown'
  );
  assert.equal(
    watchRespelling('apple:watch-se2022:unknown'),
    'apple:watch-se-2022:unknown'
  );
  assert.equal(watchRespelling('apple:watch-series-10-46mm:64gb'), null);
  assert.equal(watchRespelling('apple:watch-se-2-40mm:unknown'), null);
});

test('plans renames and merges, counting what would move', () => {
  const plan = planRekeys({
    masters: [
      {
        id: 'm1',
        model_key: 'samsung:galaxy-s25-tang-tai:unknown',
        status: 'published',
      },
      {
        id: 'm1b',
        model_key: 'samsung:galaxy-s25-kem-tai:unknown',
        status: 'draft',
      },
      { id: 'm2', model_key: 'apple:watch-se2-40mm:unknown', status: 'draft' },
      {
        id: 'm3',
        model_key: 'apple:watch-se-2-40mm:unknown',
        status: 'published',
      },
      { id: 'm4', model_key: 'samsung:galaxy-a55:256gb', status: 'published' },
      { id: 'm5', model_key: 'oppo:reno-12-x:256gb', status: 'draft' },
      { id: 'm6', model_key: 'xiaomi:15t:512gb', status: 'draft' },
      {
        id: 'm7',
        model_key: 'asus:vivobook-14-tang-chuot:512gb',
        status: 'draft',
      },
    ],
    listings: [
      { id: 'p1', master_id: 'm1', key: 'samsung:galaxy-s25:unknown' },
      { id: 'p2', master_id: 'm1', key: 'samsung:galaxy-s25:unknown' },
      { id: 'p3', master_id: 'm1', key: 'samsung:galaxy-s25-tang-tai:unknown' },
      { id: 'p3b', master_id: 'm1b', key: 'samsung:galaxy-s25:unknown' },
      { id: 'p4', master_id: 'm2', key: 'apple:watch-se2-40mm:unknown' },
      { id: 'p5', master_id: 'm4', key: 'samsung:galaxy-a55:256gb' },
      // A title without its storage keeps the stored variant: no move.
      { id: 'p6', master_id: 'm4', key: 'samsung:galaxy-a55:unknown' },
      { id: 'p9', master_id: 'm4', key: null },
      { id: 'p7', master_id: 'm5', key: 'oppo:reno-12:256gb' },
      { id: 'p8', master_id: 'm5', key: 'oppo:reno-12-pro:256gb' },
      // One keyed listing of three decides, flagged as low coverage.
      { id: 'q1', master_id: 'm7', key: 'asus:vivobook-14:512gb' },
      { id: 'q2', master_id: 'm7', key: null },
      { id: 'q3', master_id: 'm7', key: null },
    ],
    priceRows: [
      { product_id: 'p1', rows: 3 },
      { product_id: 'p2', rows: '2' },
      { product_id: 'p4', rows: 5 },
    ],
  });
  const row = (c) => [c.oldKey, c.newKey, c.action, c.listings, c.priceRows];
  assert.deepEqual(plan.changes.map(row), [
    [
      'asus:vivobook-14-tang-chuot:512gb',
      'asus:vivobook-14:512gb',
      'rename in place',
      3,
      0,
    ],
    [
      'samsung:galaxy-s25-kem-tai:unknown',
      'samsung:galaxy-s25:unknown',
      'merge with m1 into one new key',
      1,
      0,
    ],
    [
      'samsung:galaxy-s25-tang-tai:unknown',
      'samsung:galaxy-s25:unknown',
      'merge with m1b into one new key',
      3,
      5,
    ],
    // The #1407 respelling is applied to the listings' keys, as the normalizer change is not shipped.
    [
      'apple:watch-se2-40mm:unknown',
      'apple:watch-se-2-40mm:unknown',
      'merge into m3',
      1,
      5,
    ],
  ]);
  assert.equal(plan.changes[0].lowCoverage, true);
  assert.equal(plan.changes[2].lowCoverage, false);
  assert.equal(plan.changes[3].source, 'normalizer + spelling rule');
  assert.deepEqual(
    plan.unclear.map((u) => u.oldKey),
    ['oppo:reno-12-x:256gb']
  );
  assert.equal(plan.unchanged, 1, 'm4');
  assert.equal(plan.noListings, 2, 'm3 and m6');
  const text = formatPlan(plan).join('\n');
  assert.match(text, /Proposed re-keys: 4 masters, 8 listings, 10 price rows/);
  assert.match(text, /Nothing was written\./);
  assert.match(text, /LOW COVERAGE/);
  assert.match(text, /## unclear/);
});

test('lists the minority listings that would leave a kept-key master (#1491 c, d)', () => {
  const plan = planRekeys({
    masters: [
      {
        id: 'i1',
        model_key: 'apple:ipad-pro-m4-11:256gb',
        status: 'published',
      },
      { id: 'i2', model_key: 'apple:ipad-pro-m4-11-5g:256gb', status: 'draft' },
      { id: 'u1', model_key: 'apple:ipad-mini-7:unknown', status: 'draft' },
      {
        id: 'b1',
        model_key: 'apple:macbook-air-m3-13:256gb',
        status: 'published',
      },
      { id: 'q1', model_key: 'samsung:galaxy-a55:256gb', status: 'published' },
      { id: 'n1', model_key: 'garmin:fenix-7', status: 'draft' },
    ],
    listings: [
      // A suffix-enabled build keys the 5G titles apart; the Wi-Fi majority stays.
      { id: 'w1', master_id: 'i1', key: 'apple:ipad-pro-m4-11:256gb' },
      { id: 'w2', master_id: 'i1', key: 'apple:ipad-pro-m4-11:256gb' },
      { id: 'w3', master_id: 'i1', key: 'apple:ipad-pro-m4-11:unknown' },
      { id: 'c1', master_id: 'i1', key: 'apple:ipad-pro-m4-11-5g:256gb' },
      // A leaving listing keeps the storage its title states.
      { id: 'c2', master_id: 'i1', key: 'apple:ipad-pro-m4-11-5g:512gb' },
      { id: 'w4', master_id: 'i1', key: null },
      // Under an "unknown" master, 128GB and 256GB 5G listings go to two keys, and
      // one with no storage takes the master's.
      { id: 'm1', master_id: 'u1', key: 'apple:ipad-mini-7:128gb' },
      { id: 'm2', master_id: 'u1', key: 'apple:ipad-mini-7:unknown' },
      { id: 'm3', master_id: 'u1', key: 'apple:ipad-mini-7:256gb' },
      { id: 'm4', master_id: 'u1', key: 'apple:ipad-mini-7-5g:128gb' },
      { id: 'm5', master_id: 'u1', key: 'apple:ipad-mini-7-5g:unknown' },
      { id: 'g1', master_id: 'b1', key: 'apple:macbook-air-m3-13:256gb' },
      { id: 'g2', master_id: 'b1', key: 'apple:macbook-air-m3-13:256gb' },
      {
        id: 'g3',
        master_id: 'b1',
        key: 'apple:macbook-air-m3-13-8gb-ram:256gb',
      },
      // A master whose listings all keep its key lists nothing.
      { id: 'a1', master_id: 'q1', key: 'samsung:galaxy-a55:256gb' },
      // A master with no variant passes on a stated storage only; "unknown" is none.
      { id: 'f1', master_id: 'n1', key: 'garmin:fenix-7:unknown' },
      { id: 'f2', master_id: 'n1', key: 'garmin:fenix-7:unknown' },
      { id: 'f3', master_id: 'n1', key: 'garmin:fenix-7-pro:unknown' },
    ],
    priceRows: [
      { product_id: 'c1', rows: 7 },
      { product_id: 'c2', rows: 2 },
      { product_id: 'g3', rows: '2' },
      { product_id: 'w1', rows: 9 },
    ],
  });
  assert.equal(plan.changes.length, 0, 'every master keeps its key');
  assert.equal(plan.noListings, 1, 'i2');
  const groups = (s) => [
    s.oldKey,
    s.keyed,
    ...s.groups.map((g) => [g.newKey, g.listings, g.priceRows, g.action]),
  ];
  assert.deepEqual(plan.splits.map(groups), [
    [
      'apple:ipad-mini-7:unknown',
      5,
      ['apple:ipad-mini-7-5g:128gb', 1, 0, 'a new master'],
      ['apple:ipad-mini-7-5g:unknown', 1, 0, 'a new master'],
    ],
    [
      'apple:ipad-pro-m4-11:256gb',
      5,
      ['apple:ipad-pro-m4-11-5g:256gb', 1, 7, 'into existing master i2'],
      ['apple:ipad-pro-m4-11-5g:512gb', 1, 2, 'a new master'],
    ],
    [
      'apple:macbook-air-m3-13:256gb',
      3,
      ['apple:macbook-air-m3-13-8gb-ram:256gb', 1, 2, 'a new master'],
    ],
    ['garmin:fenix-7', 3, ['garmin:fenix-7-pro', 1, 0, 'a new master']],
  ]);
  const text = formatPlan(plan).join('\n');
  assert.match(
    text,
    /Minority leaving a kept-key master: 4 masters, 6 listings, 11 price rows\./
  );
  assert.match(
    text,
    /## minority listings leaving a kept-key master \(4 masters, 6 listings, 11 price rows; #1491 c, d\)/
  );
  assert.match(
    text,
    /-> apple:ipad-pro-m4-11-5g:256gb: 1 listing, 7 price rows \(into existing master i2\)/
  );
  assert.match(text, /listings 6, keyed 5; master i1/);
  assert.match(text, /Proposed re-keys: 0 masters/);
});

test('a split onto a master or key that a re-key also touches is flagged', () => {
  const plan = planRekeys({
    masters: [
      { id: 'A', model_key: 'samsung:galaxy-a55:256gb', status: 'published' },
      { id: 'B', model_key: 'samsung:galaxy-a56:256gb', status: 'draft' },
      { id: 'C', model_key: 'xiaomi:15-tang-op:256gb', status: 'draft' },
      { id: 'D', model_key: 'xiaomi:15t:256gb', status: 'draft' },
    ],
    listings: [
      { id: 'a1', master_id: 'A', key: 'samsung:galaxy-a55:256gb' },
      { id: 'a2', master_id: 'A', key: 'samsung:galaxy-a55:256gb' },
      { id: 'a3', master_id: 'A', key: 'samsung:galaxy-a56:256gb' },
      // B is re-keyed, so it is no safe target for A's A56 listing.
      { id: 'b1', master_id: 'B', key: 'samsung:galaxy-a57:256gb' },
      // C moves to xiaomi:15:256gb, the key D's minority would go to as well.
      { id: 'c1', master_id: 'C', key: 'xiaomi:15:256gb' },
      { id: 'd1', master_id: 'D', key: 'xiaomi:15t:256gb' },
      { id: 'd2', master_id: 'D', key: 'xiaomi:15t:256gb' },
      { id: 'd3', master_id: 'D', key: 'xiaomi:15:256gb' },
    ],
    priceRows: [],
  });
  assert.deepEqual(
    plan.changes.map((c) => [c.oldKey, c.newKey]),
    [
      ['xiaomi:15-tang-op:256gb', 'xiaomi:15:256gb'],
      ['samsung:galaxy-a56:256gb', 'samsung:galaxy-a57:256gb'],
    ]
  );
  assert.deepEqual(
    plan.splits.map((s) => [s.oldKey, s.groups.map((g) => g.action)]),
    [
      [
        'samsung:galaxy-a55:256gb',
        ['into B (that master is re-keyed too: resolve first)'],
      ],
      ['xiaomi:15t:256gb', ['onto the key C moves to: resolve first']],
    ]
  );
  // Two splits onto the same new key share one new master.
  const shared = planRekeys({
    masters: [
      { id: 'A', model_key: 'apple:ipad-mini-7:unknown', status: 'draft' },
      { id: 'B', model_key: 'apple:ipad-mini-7:256gb', status: 'draft' },
    ],
    listings: ['A', 'B'].flatMap((m) => [
      { id: `${m}1`, master_id: m, key: 'apple:ipad-mini-7:256gb' },
      { id: `${m}2`, master_id: m, key: 'apple:ipad-mini-7:256gb' },
      { id: `${m}3`, master_id: m, key: 'apple:ipad-mini-7-5g:256gb' },
    ]),
    priceRows: [],
  });
  assert.deepEqual(
    shared.splits.map((s) => [s.masterId, s.groups.map((g) => g.action)]),
    [
      ['B', ['one new master shared with the split from A']],
      ['A', ['one new master shared with the split from B']],
    ]
  );
});

test('a watch respelling keeps what the titles say, else falls back to the stored key', () => {
  const plan = planRekeys({
    masters: [
      { id: 'w1', model_key: 'apple:watch-series10:unknown', status: 'draft' },
      {
        id: 'w2',
        model_key: 'apple:watch-series-10-46mm:64gb',
        status: 'published',
      },
      { id: 'w3', model_key: 'apple:watch-se3:unknown', status: 'draft' },
    ],
    listings: [
      // The unshipped normalizer still keys the glued spelling, with the case size.
      { id: 'r1', master_id: 'w1', key: 'apple:watch-series10-46mm:64gb' },
      { id: 'r2', master_id: 'w2', key: 'apple:watch-series-10-46mm:64gb' },
    ],
    priceRows: [],
  });
  const row = (c) => [c.oldKey, c.newKey, c.action, c.source];
  assert.deepEqual(plan.changes.map(row), [
    [
      'apple:watch-se3:unknown',
      'apple:watch-se-3:unknown',
      'rename in place',
      'spelling rule on the stored key, no title majority: check the case size by hand',
    ],
    [
      'apple:watch-series10:unknown',
      'apple:watch-series-10-46mm:unknown',
      'rename in place',
      'normalizer + spelling rule',
    ],
  ]);
  assert.equal(plan.unchanged, 1, 'w2');
});

test('a re-keyed merge target is flagged, and a tie is unclear in any row order', () => {
  const masters = [
    { id: 'a', model_key: 'samsung:galaxy-s25-tang:unknown', status: 'draft' },
    { id: 'b', model_key: 'samsung:galaxy-s25:unknown', status: 'draft' },
  ];
  const chain = planRekeys({
    masters,
    listings: [
      { id: 'l1', master_id: 'a', key: 'samsung:galaxy-s25:unknown' },
      { id: 'l2', master_id: 'b', key: 'samsung:galaxy-s26:unknown' },
    ],
    priceRows: [],
  });
  assert.match(
    chain.changes.find((c) => c.masterId === 'a').action,
    /merge into b \(that master is re-keyed too: resolve first\)/
  );
  const tie = [
    { id: 't1', master_id: 'b', key: 'samsung:galaxy-s25:unknown' },
    { id: 't2', master_id: 'b', key: 'samsung:galaxy-s25-plus:unknown' },
  ];
  for (const listings of [tie, [...tie].reverse()]) {
    const plan = planRekeys({ masters: [masters[1]], listings, priceRows: [] });
    assert.deepEqual(
      plan.unclear.map((u) => u.masterId),
      ['b']
    );
    assert.equal(plan.unchanged, 0);
  }
});

const built = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../apps/importer/dist/shopee/product-normalizer.js'
);
test(
  'the built normalizer keys a gift title like its product',
  { skip: !existsSync(built) },
  async () => {
    const keyOf = await loadKeyOf(built);
    assert.equal(
      keyOf('Samsung Galaxy S25 tặng tai nghe Galaxy Buds 3'),
      'samsung:galaxy-s25:unknown'
    );
    assert.equal(
      keyOf('Samsung 256GB'),
      null,
      'an unkeyable title votes for nothing'
    );
  }
);

const jwt = (role) =>
  `h.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.s`;

test('the PostgREST fetch refuses anything but a plain GET or HEAD', async () => {
  const seen = [];
  const getFetch = createGetOnlyFetch(async (url, init) => {
    seen.push(init.method);
    return new Response('[]');
  });
  const base = 'https://db.example/rest/v1/products';
  await getFetch(base);
  await getFetch(base, { method: 'head' });
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    assert.throws(() => getFetch(base, { method }), /only reads/);
  }
  assert.throws(() => getFetch(base, { body: '{}' }), /body/);
  assert.throws(
    () => getFetch(base, { headers: { Prefer: 'return=minimal' } }),
    /Prefer/
  );
  assert.throws(
    () =>
      getFetch('https://db.example/rest/v1/rpc/refresh_master_market_stats'),
    /RPC/
  );
  assert.throws(
    () => getFetch('http://db.example/rest/v1/products'),
    /non-https/
  );
  assert.deepEqual(seen, ['GET', 'HEAD']);
});

test('the PostgREST mode accepts only a rate_worker token', () => {
  assert.equal(jwtRole(jwt('rate_worker')), 'rate_worker');
  assert.equal(jwtRole('not-a-jwt'), null);
  assert.match(checkRestRole('rate_worker'), /GET requests only/);
  assert.throws(() => checkRestRole('service_role'), /service_role/);
  assert.throws(() => checkRestRole('anon'), /not rate_worker/);
  assert.throws(() => checkRestRole('authenticated'), /not rate_worker/);
  assert.throws(() => checkRestRole(null), /missing/);
});

test('reads through PostgREST page by page, with GET only, into the plan input', async () => {
  const tables = {
    master_products: [
      {
        id: 'm1',
        model_key: 'apple:ipad-pro-m4-11:256gb',
        status: 'published',
      },
    ],
    products: [
      { id: 'p1', cluster_id: 'm1', title: 'Wi-Fi 1' },
      { id: 'p2', cluster_id: 'm1', title: 'Wi-Fi 2' },
      { id: 'p3', cluster_id: 'm1', title: '5G 1' },
    ],
    price_history: [
      { id: 'h1', product_id: 'p3' },
      { id: 'h2', product_id: 'p3' },
      { id: 'h3', product_id: 'p1' },
    ],
  };
  const requests = [];
  // A fake PostgREST: keyset pages by id, capped at one row per page below the
  // requested limit for products, like a server max-rows setting.
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    requests.push({
      method: init.method,
      path: u.pathname,
      headers: init.headers,
      redirect: init.redirect,
      order: u.searchParams.get('order'),
    });
    const table = u.pathname.split('/').pop();
    const after = u.searchParams.get('id')?.replace(/^gt\./, '');
    const cap = table === 'products' ? 1 : Infinity;
    const limit = Math.min(Number(u.searchParams.get('limit')), cap);
    const left = tables[table].filter(
      (r) => after === undefined || r.id > after
    );
    return new Response(JSON.stringify(left.slice(0, limit)));
  };
  const { role, data } = await readViaPostgrest(
    {
      url: 'https://db.example',
      anonKey: 'anon-key-value',
      accessToken: jwt('rate_worker'),
    },
    (title) =>
      title.startsWith('5G')
        ? 'apple:ipad-pro-m4-11-5g:256gb'
        : 'apple:ipad-pro-m4-11:256gb',
    { fetchImpl, pageSize: 2 }
  );
  assert.equal(role, 'PostgREST as rate_worker, GET requests only');
  // Every request is a GET on the rate schema, with no Prefer header and no RPC.
  assert.ok(requests.every((r) => r.method === 'GET'));
  assert.ok(requests.every((r) => r.headers.get('accept-profile') === 'rate'));
  assert.ok(requests.every((r) => !r.headers.has('prefer')));
  assert.ok(requests.every((r) => !r.path.includes('/rpc/')));
  // Redirects are refused, and pages go by id.
  assert.ok(requests.every((r) => r.redirect === 'error'));
  assert.ok(requests.every((r) => r.order === 'id.asc'));
  // Pages run until an empty one, so the server's one-row cap on products still
  // reads all three: masters 2 requests, products 4, price history 3.
  assert.equal(requests.length, 9);
  assert.deepEqual(
    data.listings.map((l) => l.key),
    [
      'apple:ipad-pro-m4-11:256gb',
      'apple:ipad-pro-m4-11:256gb',
      'apple:ipad-pro-m4-11-5g:256gb',
    ]
  );
  assert.deepEqual(data.priceRows, [
    { product_id: 'p3', rows: 2 },
    { product_id: 'p1', rows: 1 },
  ]);
  const plan = planRekeys(data);
  assert.equal(
    plan.splits[0].groups[0].newKey,
    'apple:ipad-pro-m4-11-5g:256gb'
  );
  assert.equal(plan.splits[0].groups[0].priceRows, 2);
});

test('a refused or failed PostgREST read sends nothing and echoes no secret', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response('{"message":"JWT anon-key-value"}', { status: 401 });
  };
  const rest = { url: 'https://db.example', anonKey: 'anon-key-value' };
  await assert.rejects(
    readViaPostgrest(
      { ...rest, accessToken: jwt('service_role') },
      () => null,
      {
        fetchImpl,
      }
    ),
    /service_role/
  );
  assert.equal(calls, 0, 'a refused token sends no request');
  await assert.rejects(
    readViaPostgrest({ ...rest, accessToken: jwt('rate_worker') }, () => null, {
      fetchImpl,
    }),
    (err) =>
      /HTTP 401/.test(err.message) &&
      !err.message.includes('anon-key-value') &&
      !err.message.includes('db.example')
  );
});

test('a PostgREST transport or JSON error is replaced by a fixed message', async () => {
  const rest = {
    url: 'https://db.example',
    anonKey: 'anon-key-value',
    accessToken: jwt('rate_worker'),
  };
  await assert.rejects(
    readViaPostgrest(rest, () => null, {
      fetchImpl: async (url) => {
        throw new TypeError('fetch failed for ' + url + ' secret-token');
      },
    }),
    (err) =>
      /rate.master_products could not be sent/.test(err.message) &&
      !err.message.includes('db.example') &&
      !err.message.includes('secret-token')
  );
  await assert.rejects(
    readViaPostgrest(rest, () => null, {
      fetchImpl: async () => new Response('not json, quoting anon-key-value'),
    }),
    (err) =>
      /returned no JSON/.test(err.message) &&
      !err.message.includes('anon-key-value')
  );
});

test('only the wrapper refusals pass through, whatever the host is called', async () => {
  await assert.rejects(
    readViaPostgrest(
      {
        url: 'https://non-https.db.example',
        anonKey: 'k',
        accessToken: jwt('rate_worker'),
      },
      () => null,
      {
        fetchImpl: async (url) => {
          throw new TypeError('fetch failed for ' + url + ' secret-token');
        },
      }
    ),
    (err) =>
      /could not be sent/.test(err.message) &&
      !err.message.includes('non-https') &&
      !err.message.includes('secret-token')
  );
});

test('parseRowCount and parsePageSize reject -0, negatives, NaN, Infinity, overflow, and control chars', () => {
  assert.equal(parseRowCount(0), 0);
  assert.equal(parseRowCount(42), 42);
  assert.equal(parseRowCount('12'), 12);
  assert.equal(parseRowCount('0'), 0);
  for (const bad of [
    -0,
    -1,
    NaN,
    Infinity,
    -Infinity,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    '-0',
    '-5',
    '01',
    '1e3',
    '99999999999999999999',
    '5\u0000',
    '5\uD800',
    null,
    undefined,
    {},
    [],
  ]) {
    assert.equal(parseRowCount(bad), 0);
  }

  assert.equal(parsePageSize(1), 1);
  assert.equal(parsePageSize(1000), 1000);
  for (const bad of [
    0,
    -0,
    -1,
    NaN,
    Infinity,
    -Infinity,
    1.5,
    100_001,
    Number.MAX_SAFE_INTEGER + 1,
    '100',
    null,
  ]) {
    assert.throws(() => parsePageSize(bad), RangeError);
  }
});

test('parseCliArgs validates flags and rejects unknown args, control chars, and lone surrogates', () => {
  const parsed = parseCliArgs(
    ['--json', '--via-postgrest', '--normalizer', '/tmp/norm.js'],
    '/default/norm.js'
  );
  assert.equal(parsed.json, true);
  assert.equal(parsed['via-postgrest'], true);
  assert.equal(parsed['allow-write-capable-role'], false);
  assert.equal(parsed.normalizer, '/tmp/norm.js');

  assert.throws(() => parseCliArgs(null, '/default/norm.js'), TypeError);
  const sparse = [];
  sparse[1] = '--json';
  assert.throws(() => parseCliArgs(sparse, '/default/norm.js'), TypeError);
  assert.throws(
    () => parseCliArgs(['--unknown'], '/default/norm.js'),
    /Unknown option/i
  );
  assert.throws(
    () => parseCliArgs(['positional'], '/default/norm.js'),
    /Unexpected argument/i
  );
  assert.throws(
    () => parseCliArgs(['--normalizer', '   '], '/default/norm.js'),
    /--normalizer/
  );
  assert.throws(
    () => parseCliArgs(['--normalizer', '/tmp/a\u0000b'], '/default/norm.js'),
    /control characters or lone surrogates/
  );
  assert.throws(
    () => parseCliArgs(['--normalizer', '/tmp/a\uD800b'], '/default/norm.js'),
    /control characters or lone surrogates/
  );
});

test('pgEnvFromUrl rejects prototype keys, bad port/timeout, and control chars without leaking secrets', () => {
  assert.equal(Object.getPrototypeOf(URL_PARAMS), null);
  assert.equal(Object.isFrozen(URL_PARAMS), true);

  for (const bad of [
    null,
    123,
    '',
    'postgresql://ro:secret@db.example/postgres\u0000',
    'postgresql://ro:secret@db.example/postgres\uD800',
    'postgresql://ro:secret%00@db.example/postgres',
    'postgresql://ro:secret%0a@db.example/postgres',
    'postgresql://ro:secret@db.example:0/postgres',
    'postgresql://ro:secret@db.example/postgres?port=0',
    'postgresql://ro:secret@db.example/postgres?port=-1',
    'postgresql://ro:secret@db.example/postgres?port=65536',
    'postgresql://ro:secret@db.example/postgres?port=05432',
    'postgresql://ro:secret@db.example/postgres?connect_timeout=-1',
    'postgresql://ro:secret@db.example/postgres?connect_timeout=NaN',
    'postgresql://ro:secret@db.example/postgres?__proto__=x',
    'postgresql://ro:secret@db.example/postgres?constructor=x',
    'postgresql://ro:secret@db.example/postgres?toString=x',
  ]) {
    assert.throws(
      () => pgEnvFromUrl(bad),
      (err) => !err.message.includes('secret')
    );
  }
  assert.equal(
    pgEnvFromUrl(
      'postgresql://ro:pw@db.example/postgres?connect_timeout=10&port=6543'
    ).PGCONNECT_TIMEOUT,
    '10'
  );
});

test('checkReadOnly fails closed on malformed guards, throwing getters, and non-boolean override', () => {
  assert.throws(
    () =>
      checkReadOnly({
        read_only: 'on',
        superuser: 'false',
        writable: [],
      }),
    /superuser is not a boolean/
  );
  assert.throws(
    () =>
      checkReadOnly({
        read_only: 'on',
        superuser: false,
        writable: 'rate.products',
      }),
    /writable is not an array/
  );
  assert.throws(
    () =>
      checkReadOnly(
        { read_only: 'on', superuser: true, writable: [] },
        { allowWriteCapableRole: 'true' }
      ),
    /superuser/,
    'truthy non-boolean override must not bypass guard'
  );
  const hostile = {
    get read_only() {
      throw new Error('boom');
    },
  };
  assert.throws(() => checkReadOnly(hostile), /not read-only/);
  assert.throws(
    () =>
      checkReadOnly({
        read_only: 'on',
        superuser: false,
        writable: ['rate.\u001b[31mproducts\uD800'],
      }),
    (err) =>
      err.message.includes('rate.[31mproducts') &&
      !err.message.includes('\u001b') &&
      !err.message.includes('\uD800')
  );
});

test('planRekeys and formatPlan handle hostile rows, prototype keys, and control chars safely', () => {
  assert.deepEqual(planRekeys(null), {
    changes: [],
    unclear: [],
    splits: [],
    held: [],
    unchanged: 0,
    noListings: 0,
    notProducts: 0,
  });

  const hostileRow = {
    get id() {
      throw new Error('hostile');
    },
  };
  const sparseMasters = [
    { id: 'm1', model_key: 'oppo:reno-12-x:256gb', status: 'draft\u001b[31m' },
    null,
    hostileRow,
  ];
  sparseMasters[5] = { id: '', model_key: 'bad:key', status: 'draft' };

  const plan = planRekeys({
    masters: sparseMasters,
    listings: [
      { id: 'p1', master_id: 'm1', key: '__proto__:a:256gb' },
      { id: 'p2', master_id: 'm1', key: 'constructor:b:256gb' },
      null,
      hostileRow,
    ],
    priceRows: [
      { product_id: 'p1', rows: -5 },
      { product_id: 'p2', rows: Infinity },
      { product_id: 'p2', rows: '99999999999999999999' },
      hostileRow,
    ],
  });
  assert.equal(plan.unclear.length, 1);
  assert.equal(Object.getPrototypeOf(plan.unclear[0].votes), null);
  assert.equal(plan.unclear[0].votes['__proto__:a'], 1);
  assert.equal(plan.unclear[0].votes['constructor:b'], 1);
  assert.equal({}.polluted, undefined);

  const lines = formatPlan(plan);
  assert.ok(lines.every((l) => !/[\u0000-\u001F\u007F-\u009F]/.test(l)));
  assert.equal(sanitizeText('ok\u0007\uD800text'), 'oktext');
  assert.deepEqual(splitKey(Symbol('x')), { item: ':', variant: '' });
  assert.equal(categoryOf(null), 'other');
  assert.equal(watchRespelling(123), null);
});

test('createCollector and runSession guard against malformed JSON, prototype keys, and hostile subprocesses', async () => {
  const collector = createCollector({
    keyOf: () => 'samsung:galaxy-s25:unknown',
    onGuard: (g) => checkReadOnly(g),
  });
  collector.line(
    'guard\t{"read_only":"on","superuser":false,"writable":[],"__proto__":{"polluted":true}}\r'
  );
  assert.equal({}.polluted, undefined);
  assert.throws(
    () => collector.line('master\t{not-json-secret}'),
    (err) =>
      /malformed master row/.test(err.message) &&
      !err.message.includes('secret')
  );
  assert.throws(
    () => collector.line('master\t[1,2,3]'),
    /non-object master row/
  );
  collector.line('price\t{"product_id":"p1","rows":-99}');
  assert.deepEqual(collector.data.priceRows, [{ product_id: 'p1', rows: 0 }]);

  await assert.rejects(
    runSession(
      { PGHOST: 'db\u0000bad' },
      () => {},
      () => {}
    ),
    /invalid environment variable/
  );
  await assert.rejects(
    runSession(
      {},
      () => {},
      () => {
        throw new Error('spawn\u001b[31m failed');
      }
    ),
    (err) =>
      err.message.includes('psql could not start: spawn[31m failed') &&
      !err.message.includes('\u001b')
  );
  await assert.rejects(
    runSession(
      {},
      () => {},
      () => null
    ),
    /invalid child process/
  );
});

test('PostgREST guards reject encoded RPC paths, URL credentials, bad pageSize, and unsafe JWTs', async () => {
  const getFetch = createGetOnlyFetch(async () => new Response('[]'));
  assert.throws(
    () => getFetch('https://user:pass@db.example/rest/v1/products'),
    /credentials/
  );
  assert.throws(
    () => getFetch('https://db.example/rest/v1/%72pc/my_fn'),
    /RPC/
  );
  assert.throws(() => getFetch('https://db.example/rest/v1/rpc'), /RPC/);
  assert.throws(
    () => getFetch('https://db.example/rest/v1/products\u0000'),
    /invalid URL/
  );
  assert.throws(
    () => getFetch('https://db.example/rest/v1/products', { method: 'GET\n' }),
    /invalid method/
  );

  assert.equal(jwtRole(null), null);
  assert.equal(jwtRole('a.b'), null);
  assert.equal(jwtRole(`${jwt('rate_worker')}\u0000`), null);
  assert.throws(
    () => checkRestRole('bad\u001b[31mrole\uD800'),
    (err) =>
      err.message.includes('bad[31mrole') &&
      !err.message.includes('\u001b') &&
      !err.message.includes('\uD800')
  );

  const rest = {
    url: 'https://db.example',
    anonKey: 'anon-key',
    accessToken: jwt('rate_worker'),
  };
  await assert.rejects(
    readTable(getFetch, rest, '../rpc/evil', { select: 'id' }, 10),
    /valid table identifier/
  );
  await assert.rejects(
    readViaPostgrest(rest, () => null, {
      fetchImpl: async () => new Response('[]'),
      pageSize: -0,
    }),
    RangeError
  );
  await assert.rejects(
    readViaPostgrest(rest, () => null, {
      fetchImpl: async () => new Response('[]'),
      pageSize: Infinity,
    }),
    RangeError
  );
});

// DOS/Rate#3607: the 31-row sample of the #3519 review, 0 of 31 right.
const ENGINE_NEW = {
  // service masters: re-keyed by the product normalizer, provider brand lost
  'vietinbank:vnd-savings:8-thang': 'khac:vietinbank-vnd-savings:8-thang',
  'viettel:internet-fiber:12-thang': 'khac:viettel-internet-fiber:12-thang',
};

test('a service master is skipped, not re-keyed by the product normalizer', () => {
  const masters = Object.keys(ENGINE_NEW).map((model_key, i) => ({
    id: `s${i}`,
    model_key,
    status: 'published',
    entity_type: 'service',
  }));
  const listings = masters.map((m) => ({
    id: `l-${m.id}`,
    master_id: m.id,
    key: ENGINE_NEW[m.model_key],
    title: 'VietinBank Tiết kiệm VND 8 tháng',
  }));
  const plan = planRekeys({ masters, listings, priceRows: [] });
  assert.deepEqual(plan.changes, []);
  assert.equal(plan.notProducts, 2);
  assert.match(formatPlan(plan)[0], /non-products skipped 2/);
});

// [old key, key the audit proposed, listing titles]: every one is held back.
const HELD_SAMPLE = [
  [
    // DOS/Rate#3656: the new key only cuts the whole-name key short.
    'locknlock:may-tam-nuoc-khong-day-cordless-oral-irrigator:unknown',
    'locknlock:may-tam-nuoc-khong:unknown',
    ['Máy Tăm Nước Không Dây LocknLock Cordless Oral Irrigator'],
    'truncated',
  ],
  [
    'fitobimbi:siro-an-ngon-appetito-ho-tro-tang-cuong-tieu-hoa:unknown',
    'khac:siro-an-ngon-appetito:unknown',
    [
      '[MUA 1 TẶNG DẦU GỘI] Siro Ăn Ngon APPETITO FITOBIMBI Hỗ Trợ Tăng Cường Tiêu Hoá',
    ],
    'brand-loss',
  ],
  [
    'go-healthy:vien-uong-danh-cho-tuoi-teen-nhap-khau-chinh-hang-60-vien:unknown',
    'khac:vien-uong-danh-cho-tuoi-teen-nhap-khau-chinh-hang-60-vien:unknown',
    ['Viên uống dành cho tuổi teen GO MULTI TEEN EVERYDAY (60 viên)'],
    'brand-loss',
  ],
  [
    'costar:vien-uong-omega-3-ho-tro-giam-mo-mau-tot-365-vien:unknown',
    'khac:vien-uong-costar-omega-3-ho-tro-giam-mo-mau-365-vien:unknown',
    ['Viên uống Costar Omega 3 hỗ trợ giảm mỡ máu (Hộp 365 viên)'],
    'brand-loss',
  ],
  [
    'ostrovit:vien-uong-adek-bo-sung-vitamin-a-d3-e-k2-200-vien:unknown',
    'khac:vien-uong-ostrovit-adek-bo-sung-vitamin-a-d3-e-200-vien:unknown',
    ['Viên Uống OstroVit ADEK Bổ Sung Vitamin A D3 E K2 MK7 Hộp 200 Viên'],
    'brand-loss',
  ],
  [
    'acnes:sua-rua-mat-ngan-ngua-mun-dang-gel-gentle-wash-100g:unknown',
    'khac:sua-rua-mat-ngan-ngua-mun-dang-gel-acnes-gentle-100g:unknown',
    ['Sữa rửa mặt ngăn ngừa mụn dạng gel Acnes Gentle Wash 100g'],
    'brand-loss',
  ],
  [
    'rejoice:dau-goi-chai-630ml-hoa-hong-jeju:unknown',
    'khac:dau-goi-rejoice-chai:unknown',
    ['Dầu Gội REJOICE chai 630ml Hoa Hồng Jeju'],
    'brand-loss',
  ],
  [
    'acnes:giay-tham-dau-kiem-soat-nhon-ngua-mun-oil-remover:unknown',
    'khac:giay-tham-dau-kiem:unknown',
    ['Giấy thấm dầu kiểm soát nhờn, ngừa mụn Acnes Oil Remover Paper 100 tờ'],
    'brand-loss',
  ],
  [
    'colosbaby:sua-lactoferrin-2-plus-800g:unknown',
    'khac:sua-colosbaby-lactoferrin-2-plus:unknown',
    ['Sữa ColosBaby Lactoferrin 2+ (cho bé trên 2 tuổi) 800g'],
    'brand-loss',
  ],
  // another brand read from a word of the title ("Google" TV OS)
  [
    'coocaa:55v75:unknown',
    'google:ti-vi-qd-miniled-4k:unknown',
    ['Google Ti vi QD-MiniLED 4K Coocaa 55 Inch 55V75'],
    'brand-loss',
  ],
  // descriptor and BTU words in place of the model code
  [
    'coex:ca-09in35:unknown',
    'coex:1-chieu-inverter-9000btu1hp:unknown',
    ['Điều hòa Coex 1 chiều inverter 9000BTU CA-09IN35'],
    'model-code',
  ],
  [
    'panasonic:cs-pu9ckh-8d:unknown',
    'panasonic:1-chieu-inverter-9040btu:unknown',
    ['Điều hòa Panasonic 1 chiều Inverter 9040BTU CS-PU9CKH-8D'],
    'model-code',
  ],
  [
    'sharp:dw-d20a-w:unknown',
    'sharp:may-hut-am-sharp:unknown',
    ['Máy hút ẩm Sharp DW-D20A-W'],
    'model-code',
  ],
  [
    'lg:fx1410n5g:unknown',
    'lg:ai-dd-inverter-10:unknown',
    ['Máy giặt LG AI DD Inverter 10 kg FX1410N5G'],
    'model-code',
  ],
  // descriptor words put before the model code
  [
    'toshiba:tw-t21bu140uwv:unknown',
    'toshiba:inverter-13-kg-tw-t21bu140uwvmg:unknown',
    ['Toshiba Inverter 13 Kg TW-T21BU140UWV(MG)'],
    'model-code',
  ],
  [
    'nagakawa:nis-c09r2t62:unknown',
    'nagakawa:inverter-1-hp-nis-c09r2t62:unknown',
    ['Nagakawa Inverter 1 HP NIS-C09R2T62'],
    'model-code',
  ],
  [
    'toshiba:gr-rf606wi-pmv60-ag:unknown',
    'toshiba:inverter-471-lit-gr-rf606wi-pmv60-ag:unknown',
    ['Toshiba Inverter 471 lít GR-RF606WI-PMV(60)-AG'],
    'model-code',
  ],
];

test('the sampled proposals that lose a brand or bury a model code are held back', () => {
  for (const [oldKey, newKey, titles, reason] of HELD_SAMPLE) {
    assert.equal(heldReason(oldKey, newKey, titles), reason, oldKey);
  }
  const masters = HELD_SAMPLE.map(([model_key], i) => ({
    id: `m${i}`,
    model_key,
    status: 'published',
    entity_type: 'product',
  }));
  const listings = HELD_SAMPLE.map(([, key, titles], i) => ({
    id: `l${i}`,
    master_id: `m${i}`,
    key,
    title: titles[0],
  }));
  const plan = planRekeys({ masters, listings, priceRows: [] });
  assert.deepEqual(plan.changes, []);
  assert.equal(plan.held.length, HELD_SAMPLE.length);
  assert.ok(
    formatPlan(plan).some((l) => /^acnes:giay-tham.*\[brand-loss/.test(l))
  );
});

test('a proposal that keeps the brand and the code, or fixes a code, still goes through', () => {
  // the code is kept and a gift word is dropped
  assert.equal(
    heldReason(
      'asus:vivobook-14-tang-chuot:512gb',
      'asus:vivobook-14:512gb',
      []
    ),
    null
  );
  // the model changes to another code: not a lost code
  assert.equal(
    heldReason('samsung:galaxy-a56:256gb', 'samsung:galaxy-a57:256gb', []),
    null
  );
  // a watch respelling is not a lost code
  assert.equal(
    heldReason('apple:watch-se3:unknown', 'apple:watch-se-3:unknown', []),
    null
  );
  // an unknown brand becomes a real one
  assert.equal(
    heldReason('khac:iphone-15:128gb', 'apple:iphone-15:128gb', ['iPhone 15']),
    null
  );
  // the stored brand is named by no title: the swap is not held here
  assert.equal(
    heldReason('samsung:tv-55:unknown', 'sony:tv-55:unknown', ['Sony TV 55']),
    null
  );
});

test('a brand swap is held when the titles name the stored brand', () => {
  assert.equal(
    heldReason('coocaa:55v75:unknown', 'google:ti-vi:unknown', [
      'Google Ti vi Coocaa 55V75',
    ]),
    'brand-loss'
  );
});

test('slugOf and isWholeNameKey', () => {
  assert.equal(
    slugOf('Sữa rửa mặt Đẹp, Acnes 100g'),
    'sua-rua-mat-dep-acnes-100g'
  );
  assert.equal(
    isWholeNameKey(
      'costar:vien-uong-omega-3-ho-tro-giam-mo-mau-tot-365-vien:unknown'
    ),
    true
  );
  assert.equal(isWholeNameKey('toshiba:tw-t21bu140uwv:unknown'), false);
});

test('a proposal that corrects a brand the normalizer misread is not held', () => {
  assert.equal(
    heldReason('google:ti-vi-qd-miniled-4k:unknown', 'coocaa:55v75:unknown', [
      'Google Ti vi Coocaa 55V75',
    ]),
    null
  );
  assert.equal(
    heldReason('hp:1-0-inverter-kfr-26gw:unknown', 'xiaomi:kfr-26gw:unknown', [
      'Máy lạnh Mijia 1.0 HP KFR-26GW',
    ]),
    null
  );
});

test('a whole-name key is flagged on a proposed rename too (Costar)', () => {
  const plan = planRekeys({
    masters: [
      {
        id: 'c1',
        model_key:
          'costar:vien-uong-omega-3-ho-tro-giam-mo-mau-tot-365-vien:unknown',
        status: 'published',
        entity_type: 'product',
      },
    ],
    listings: [
      {
        id: 'l1',
        master_id: 'c1',
        key: 'costar:omega-3-365-vien:unknown',
        title: 'Viên uống Costar Omega 3 (Hộp 365 viên)',
      },
    ],
    priceRows: [],
  });
  assert.equal(plan.changes.length, 1);
  assert.equal(plan.changes[0].wholeName, true);
  assert.ok(formatPlan(plan).some((l) => /whole-name key/.test(l)));
});

test('a code that starts with digits and ends in a unit letter is still a code (55v75, 43v6b)', () => {
  for (const code of ['55v75', '43v6b', 't21bu140uwv']) {
    assert.equal(isCodeToken(code), true, code);
  }
  for (const size of [
    '9000btu1hp',
    '13kg',
    '46mm',
    '5w',
    '220v',
    '2l',
    '100ml',
    '5000mah',
  ]) {
    assert.equal(isCodeToken(size), false, size);
  }
  assert.equal(
    heldReason('coocaa:55v75:unknown', 'coocaa:tivi-55-inch:unknown', [
      'Tivi Coocaa 55 inch 55V75',
    ]),
    'model-code'
  );
  assert.equal(
    heldReason('coocaa:43v6b:unknown', 'coocaa:tivi-43-inch:unknown', [
      'Tivi Coocaa 43 inch 43V6B',
    ]),
    'model-code'
  );
});

test('a truncating proposal is held only for a whole-name stored key (DOS/Rate#3656)', () => {
  const whole =
    'locknlock:may-tam-nuoc-khong-day-cordless-oral-irrigator:unknown';
  assert.equal(
    heldReason(whole, 'locknlock:may-tam-nuoc-khong:unknown', []),
    'truncated'
  );
  // the same words with a model code after them are not a cut
  assert.equal(
    heldReason(
      whole,
      'locknlock:may-tam-nuoc-khong-day-cordless-oral-irrigator-enr156:unknown',
      []
    ),
    null
  );
  // a shorter key that is not the first words of the stored one is not this rule's case
  assert.equal(
    heldReason(whole, 'locknlock:may-tam-nuoc-irrigator:unknown', []),
    null
  );
  // a stored key of fewer than six words is no whole-name key
  assert.equal(
    heldReason(
      'daikin:1-chieu-inverter-15hp:unknown',
      'daikin:1-chieu-inverter:unknown',
      []
    ),
    null
  );
  // an unchanged key is not a truncation
  assert.equal(heldReason(whole, whole, []), null);
});

test('the truncated hold needs the same brand, a non-empty key and six words (DOS/Rate#3656)', () => {
  // a brand fix whose model is the first words of a whole-name key is still proposed
  assert.equal(
    heldReason(
      'khac:iphone-15-pro-max-chinh-hang-vn-a:unknown',
      'apple:iphone-15-pro-max:unknown',
      []
    ),
    null
  );
  assert.equal(
    heldReason(
      'apple:iphone-air-sieu-mong-nhe-chinh-hang:unknown',
      'samsung:iphone-air:unknown',
      []
    ),
    null
  );
  const whole =
    'locknlock:may-tam-nuoc-khong-day-cordless-oral-irrigator:unknown';
  assert.equal(heldReason(whole, 'locknlock::unknown', []), null);
  // five words is no whole-name key, six is
  assert.equal(
    heldReason(
      'a:one-two-three-four-five:unknown',
      'a:one-two-three:unknown',
      []
    ),
    null
  );
  assert.equal(
    heldReason(
      'a:one-two-three-four-five-six:unknown',
      'a:one-two-three:unknown',
      []
    ),
    'truncated'
  );
});

test('the printed plan marks a truncated hold', () => {
  const plan = planRekeys({
    masters: [
      {
        id: 'm1',
        model_key:
          'locknlock:may-tam-nuoc-khong-day-cordless-oral-irrigator:unknown',
        status: 'published',
        entity_type: 'product',
      },
    ],
    listings: [
      {
        id: 'l1',
        master_id: 'm1',
        key: 'locknlock:may-tam-nuoc-khong:unknown',
        title: 'Máy Tăm Nước Không Dây LocknLock Cordless Oral Irrigator',
      },
    ],
    priceRows: [],
  });
  assert.deepEqual(plan.changes, []);
  assert.ok(formatPlan(plan).some((l) => /^locknlock:.*\[truncated/.test(l)));
});
