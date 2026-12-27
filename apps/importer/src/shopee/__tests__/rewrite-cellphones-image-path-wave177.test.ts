/**
 * DOS/Rate#5758 (Wave 177): hardening tests for `rewrite-cellphones-image-path.ts`.
 * Covers safe path validation, symlink rejection on snapshot dirs and revert files,
 * pre-write and pre-read MAX_SNAPSHOT_CHARS caps, 0o600 snapshot file mode, invalid
 * createdAt, lone-surrogate CLI args and env vars, revoked Proxy / prototype-polluted /
 * throwing-getter args and options, and round-trip apply + revert integrity in a temp dir.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ImageProbe } from '../image-probe.js';
import {
  MAX_SNAPSHOT_CHARS,
  buildSnapshot,
  createFileSnapshotWriter,
  createRateSupabaseClientFromEnv,
  parseRewriteArgs,
  parseSnapshot,
  pgTextArrayLiteral,
  rewriteCellphonesImagePathWith,
  type RewriteArgs,
  type RewriteSnapshot,
  type SnapshotWriter,
} from '../jobs/rewrite-cellphones-image-path.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;
interface Tables {
  master_products: Row[];
  items: Row[];
  products: Row[];
}

const CDN = 'https://cdn2.cellphones.com.vn';
const oldUrl = (f: string) => `${CDN}/media/catalog/product/${f}`;
const ogUrl = (f: string) => `${CDN}/x/media//${f}`;
const newUrl = (f: string) => `${CDN}/x/media/catalog/product/${f}`;

const probe: ImageProbe = async url =>
  url.includes('/x/media/catalog/') ? { verdict: 'ok' } : { verdict: 'dead', reason: 'http 404' };

function fakeClient(tables: Tables) {
  const writes: string[] = [];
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
        select(_cols: string) {
          if (updateValues === null) return builder;
          const values = updateValues;
          const id = String(eq.find(([c]) => c === 'id')?.[1] ?? '');
          const hit = matching();
          for (const r of hit) Object.assign(r, values);
          if (hit.length > 0) writes.push(`${table}:${id}`);
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null, status: 200 });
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
          resolve({
            data: range ? hit.slice(range[0], range[1] + 1) : hit,
            error: null,
            status: 200,
          });
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes };
}

const freshTables = (): Tables => ({
  master_products: [
    {
      id: 'm1',
      thumbnail: oldUrl('a/b/one.png'),
      images: [oldUrl('a/b/one.png')],
    },
  ],
  items: [
    {
      id: 'i1',
      thumbnail: ogUrl('c/d/two.png'),
      images: [ogUrl('c/d/two.png')],
    },
  ],
  products: [{ id: 'p1', images: [oldUrl('e/f/three.png')] }],
});

function makeValidSnapshot(overrides: Partial<RewriteSnapshot> = {}): RewriteSnapshot {
  return {
    job: 'rewrite-cellphones-image-path',
    createdAt: '2026-12-27T12:34:56.789Z',
    rows: [
      {
        table: 'products',
        id: 'p1',
        images: { from: [oldUrl('a/b/one.png')], to: [newUrl('a/b/one.png')] },
      },
    ],
    ...overrides,
  };
}

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function throwingGetter<T extends object>(target: T, key: string, secret = 'SECRET_GETTER'): T {
  return Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`${secret}_${key}`);
    },
  });
}

function writeOnlyProp<T extends object>(target: T, key: string): T {
  return Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    set() {
      // intentionally write-only
    },
  });
}

/* ------------------------------------------------------------------------------------------ */
/* createFileSnapshotWriter                                                                   */
/* ------------------------------------------------------------------------------------------ */

test('#5758 createFileSnapshotWriter rejects unsafe dirs, invalid createdAt, symlinks, and oversized payloads', async () => {
  for (const badDir of [
    '',
    '   ',
    '..',
    '../evil',
    '/tmp/../evil',
    'a/../b',
    'a\\..\\b',
    'dir\x00x',
    'dir\nx',
    'dir\rx',
    'dir\u0085x',
    'dir\uD800x',
    'dir\uDC00x',
    'd'.repeat(1025),
    null,
    123,
    {},
  ]) {
    assert.throws(
      () => createFileSnapshotWriter(badDir as unknown as string),
      /snapshotDir/,
      `writer constructor should reject ${String(badDir).slice(0, 40)}`
    );
  }

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5758-writer-'));
  try {
    const nestedDir = path.join(tmpRoot, 'uncreated-subdir');
    const writer = createFileSnapshotWriter(nestedDir);

    // Non-plain snapshot objects
    for (const badSnap of [
      null,
      undefined,
      [],
      Object.create(makeValidSnapshot()),
      JSON.parse('{"__proto__":{"polluted":true},"createdAt":"2026-12-27T12:00:00.000Z"}'),
      revokedProxy(),
    ]) {
      await assert.rejects(
        () => writer(badSnap as RewriteSnapshot),
        /snapshot must be a plain object/
      );
    }

    // Throwing and write-only createdAt accessors must fail closed without leaking secrets
    const throwingSnap = throwingGetter(
      { job: 'rewrite-cellphones-image-path', rows: [] } as Record<string, unknown>,
      'createdAt'
    );
    await assert.rejects(
      () => writer(throwingSnap as unknown as RewriteSnapshot),
      err =>
        err instanceof Error &&
        /createdAt getter threw/.test(err.message) &&
        !err.message.includes('SECRET_')
    );

    const writeOnlySnap = writeOnlyProp(
      { job: 'rewrite-cellphones-image-path', rows: [] } as Record<string, unknown>,
      'createdAt'
    );
    await assert.rejects(
      () => writer(writeOnlySnap as unknown as RewriteSnapshot),
      /createdAt getter threw/
    );

    // Invalid createdAt values rejected before mkdir
    for (const badCreatedAt of [
      '',
      '   ',
      '../escape',
      '2026-12-27/evil',
      '2026-12-27\\evil',
      '2026..27',
      '2026-12-27T12:00:00.000Z\x00',
      '2026-12-27T12:00:00.000Z\n',
      '2026-12-27T12:00:00.000Z\uD800',
      'yesterday',
      '2026-12-27 12:00:00',
      '2026-99-99T00:00:00.000Z',
      `2026-12-27T12:00:00.${'0'.repeat(120)}Z`,
    ]) {
      await assert.rejects(
        () => writer(makeValidSnapshot({ createdAt: badCreatedAt })),
        /createdAt/,
        `writer should reject createdAt=${JSON.stringify(badCreatedAt).slice(0, 40)}`
      );
    }

    // toJSON returning undefined is rejected before mkdir
    await assert.rejects(
      () =>
        writer({
          ...makeValidSnapshot(),
          toJSON() {
            return undefined;
          },
        } as unknown as RewriteSnapshot),
      /could not be serialized/
    );

    assert.equal(existsSync(nestedDir), false, 'rejected writes must not create directory');

    // Symlinked snapshot directory is rejected without writing to target
    const realTargetDir = path.join(tmpRoot, 'real-target');
    const symlinkDir = path.join(tmpRoot, 'symlink-dir');
    await mkdir(realTargetDir);
    await symlink(realTargetDir, symlinkDir);
    await assert.rejects(
      () => createFileSnapshotWriter(symlinkDir)(makeValidSnapshot()),
      /symbolic link/
    );
    assert.deepEqual(await readdir(realTargetDir), []);

    // Nested directory inside symlinked ancestor is rejected before mkdir
    const nestedUnderSymlink = path.join(symlinkDir, 'nested', 'sub');
    await assert.rejects(
      () => createFileSnapshotWriter(nestedUnderSymlink)(makeValidSnapshot()),
      /symbolic link/
    );
    assert.deepEqual(await readdir(realTargetDir), []);

    // Regular file as ancestor is rejected
    const blockerFile = path.join(tmpRoot, 'not-a-dir');
    await writeFile(blockerFile, 'x', 'utf8');
    await assert.rejects(
      () => createFileSnapshotWriter(path.join(blockerFile, 'sub'))(makeValidSnapshot()),
      /not a directory/
    );

    // Pre-write MAX_SNAPSHOT_CHARS cap rejects before mkdir/writeFile
    const oversizedDir = path.join(tmpRoot, 'oversized-dir');
    const padUrl = oldUrl(`a/${'x'.repeat(400)}.png`);
    const padNew = newUrl(`a/${'x'.repeat(400)}.png`);
    const oversizedRows = Array.from({ length: 8_500 }, (_, i) => ({
      table: 'products' as const,
      id: `p${i}`,
      images: { from: [padUrl], to: [padNew] },
    }));
    await assert.rejects(
      () => createFileSnapshotWriter(oversizedDir)(makeValidSnapshot({ rows: oversizedRows })),
      /exceeds maximum allowed size/
    );
    assert.equal(existsSync(oversizedDir), false, 'oversized snapshot must not create directory');

    // Valid snapshot writes with 0o600 permissions, verifies read-back, and rejects duplicate with EEXIST
    const validSnap = makeValidSnapshot();
    const writtenPath = await writer(validSnap);
    assert.equal(path.dirname(writtenPath), path.resolve(nestedDir));
    if (process.platform !== 'win32') {
      const st = await stat(writtenPath);
      assert.equal(st.mode & 0o777, 0o600);
    }
    await assert.rejects(() => writer(validSnap), /EEXIST/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------------------------ */
/* Default readSnapshotFile (--revert) hardening                                              */
/* ------------------------------------------------------------------------------------------ */

test('#5758 default readSnapshotFile rejects symlinks, non-regular files, oversized files, and unsafe paths', async () => {
  const { client } = fakeClient(freshTables());

  for (const badPath of [
    '',
    '   ',
    '..',
    '../snap.json',
    'a/../b.json',
    'snap\x00.json',
    'snap\n.json',
    'snap\uD800.json',
    'a'.repeat(1025),
  ]) {
    await assert.rejects(
      () => rewriteCellphonesImagePathWith(client, { apply: false, revert: badPath }),
      /args\.revert/
    );
  }

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5758-revert-'));
  try {
    const validSnap = makeValidSnapshot();
    const validFile = path.join(tmpRoot, 'valid.json');
    await writeFile(validFile, `${JSON.stringify(validSnap, null, 2)}\n`, 'utf8');

    // Symlink to valid snapshot file is rejected
    const fileLink = path.join(tmpRoot, 'link.json');
    await symlink(validFile, fileLink);
    await assert.rejects(
      () => rewriteCellphonesImagePathWith(client, { apply: false, revert: fileLink }),
      /symbolic link/
    );

    // Dangling symlink is rejected as a symbolic link
    const danglingLink = path.join(tmpRoot, 'dangling.json');
    await symlink(path.join(tmpRoot, 'missing.json'), danglingLink);
    await assert.rejects(
      () => rewriteCellphonesImagePathWith(client, { apply: false, revert: danglingLink }),
      /symbolic link/
    );

    // Valid file inside symlinked parent directory is rejected
    const realSub = path.join(tmpRoot, 'real-sub');
    await mkdir(realSub);
    await writeFile(path.join(realSub, 'snap.json'), JSON.stringify(validSnap), 'utf8');
    const dirLink = path.join(tmpRoot, 'dir-link');
    await symlink(realSub, dirLink);
    await assert.rejects(
      () =>
        rewriteCellphonesImagePathWith(client, {
          apply: false,
          revert: path.join(dirLink, 'snap.json'),
        }),
      /symbolic link/
    );

    // Directory (non-regular file) is rejected
    await assert.rejects(
      () => rewriteCellphonesImagePathWith(client, { apply: false, revert: realSub }),
      /not a regular file/
    );

    // Oversized file (> MAX_SNAPSHOT_CHARS) is rejected BEFORE full-file read
    const hugeFile = path.join(tmpRoot, 'huge.json');
    await writeFile(hugeFile, '{}', 'utf8');
    await truncate(hugeFile, MAX_SNAPSHOT_CHARS + 1);
    await assert.rejects(
      () => rewriteCellphonesImagePathWith(client, { apply: false, revert: hugeFile }),
      /exceeds maximum allowed size/
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------------------------ */
/* parseRewriteArgs hardening                                                                 */
/* ------------------------------------------------------------------------------------------ */

test('#5758 parseRewriteArgs rejects revoked proxies, sparse arrays, lone surrogates, and unsafe paths', () => {
  // Non-array and revoked proxy argv
  for (const badArgv of [null, undefined, '--apply', 42, {}, revokedProxy()]) {
    assert.throws(
      () => parseRewriteArgs(badArgv as unknown as readonly string[]),
      /CLI arguments must be an array/
    );
  }

  // Sparse argv, throwing length, throwing index, throwing descriptor trap
  const sparse = new Array<string>(2);
  sparse[1] = '--apply';
  assert.throws(() => parseRewriteArgs(sparse), /sparse holes/);

  const throwingLen = new Proxy([] as string[], {
    get(_target, prop) {
      if (prop === 'length') throw new Error('SECRET_LEN');
      return undefined;
    },
  });
  assert.throws(
    () => parseRewriteArgs(throwingLen),
    err =>
      err instanceof Error &&
      /length could not be read/.test(err.message) &&
      !err.message.includes('SECRET_')
  );

  const throwingElem = ['--apply'];
  throwingGetter(throwingElem, '0');
  assert.throws(
    () => parseRewriteArgs(throwingElem),
    err =>
      err instanceof Error &&
      /CLI argument could not be read/.test(err.message) &&
      !err.message.includes('SECRET_')
  );

  const throwingDesc = new Proxy(['--apply'], {
    getOwnPropertyDescriptor(_target, prop) {
      if (prop === '0') throw new Error('SECRET_DESC');
      return Reflect.getOwnPropertyDescriptor(_target, prop);
    },
  });
  assert.throws(
    () => parseRewriteArgs(throwingDesc),
    err =>
      err instanceof Error &&
      /CLI argument could not be read/.test(err.message) &&
      !err.message.includes('SECRET_')
  );

  // Lone surrogates rejected on every flag/value
  for (const bad of [
    ['--apply\uD800'],
    ['--apply', '--expect', '1\uD800'],
    ['--apply', '--expect', '1\uDC00'],
    ['--apply', '--expect', '1', '--plan-hash', 'abcdef0123456789\uD800'],
    ['--apply', '--expect', '1', '--snapshot-dir', 'snap\uD800dir'],
    ['--apply', '--expect', '1', '--snapshot-dir', 'snap\uDC00dir'],
    ['--revert', 'snap\uD800.json'],
    ['--revert', 'snap\uDC00.json'],
    ['--only', 'products:p1\uD800'],
  ]) {
    assert.throws(() => parseRewriteArgs(bad), /invalid characters/, JSON.stringify(bad));
  }

  // Unsafe paths rejected for --snapshot-dir and --revert
  for (const badPath of ['..', '../evil', 'a/../b', 'a\\..\\b', 'a'.repeat(1025)]) {
    assert.throws(
      () => parseRewriteArgs(['--apply', '--expect', '1', '--snapshot-dir', badPath]),
      /--snapshot-dir/
    );
    assert.throws(() => parseRewriteArgs(['--revert', badPath]), /--revert/);
  }

  // Valid surrogate pair (emoji) in path is accepted
  assert.deepEqual(parseRewriteArgs(['--revert', 'backup/\uD83D\uDE00.json']), {
    apply: false,
    revert: 'backup/\uD83D\uDE00.json',
  });
});

/* ------------------------------------------------------------------------------------------ */
/* rewriteCellphonesImagePathWith: args/options hardening & prototype pollution immunity      */
/* ------------------------------------------------------------------------------------------ */

test('#5758 rewriteCellphonesImagePathWith rejects non-plain/revoked/throwing args and options and ignores prototype pollution', async () => {
  const { client } = fakeClient(freshTables());
  const memWriter: SnapshotWriter = async () => '/memory/snap.json';

  // Non-plain / revoked / own __proto__ args
  for (const badArgs of [
    null,
    undefined,
    [],
    Object.create({ apply: false }),
    JSON.parse('{"__proto__":{"polluted":true},"apply":false}'),
    revokedProxy(),
  ]) {
    await assert.rejects(
      () => rewriteCellphonesImagePathWith(client, badArgs as unknown as RewriteArgs, { probe }),
      /requires a plain args object/
    );
  }

  // Non-plain / revoked / own __proto__ options
  for (const badOptions of [
    null,
    [],
    Object.create({ probe }),
    JSON.parse('{"__proto__":{"polluted":true}}'),
    revokedProxy(),
  ]) {
    await assert.rejects(
      () =>
        rewriteCellphonesImagePathWith(
          client,
          { apply: false },
          badOptions as unknown as { probe?: ImageProbe }
        ),
      /requires a plain options object/
    );
  }

  // Throwing getters and write-only accessors on args must fail closed without leaking secrets
  for (const key of ['apply', 'expect', 'planHash', 'revert', 'snapshotDir', 'only'] as const) {
    const base: Record<string, unknown> = { apply: false };
    throwingGetter(base, key);
    await assert.rejects(
      () => rewriteCellphonesImagePathWith(client, base as unknown as RewriteArgs, { probe }),
      err => err instanceof Error && !err.message.includes('SECRET_'),
      `throwing args.${key}`
    );

    const wo: Record<string, unknown> = { apply: false };
    writeOnlyProp(wo, key);
    await assert.rejects(
      () => rewriteCellphonesImagePathWith(client, wo as unknown as RewriteArgs, { probe }),
      Error,
      `write-only args.${key}`
    );
  }

  // Throwing getters, write-only accessors, and non-functions on options must fail closed
  for (const key of ['probe', 'writeSnapshot', 'readSnapshotFile'] as const) {
    const throwingOpts: Record<string, unknown> = {};
    throwingGetter(throwingOpts, key);
    await assert.rejects(
      () =>
        rewriteCellphonesImagePathWith(
          client,
          { apply: false },
          throwingOpts as { probe?: ImageProbe }
        ),
      err =>
        err instanceof Error &&
        new RegExp(`options\\.${key} could not be read`).test(err.message) &&
        !err.message.includes('SECRET_'),
      `throwing options.${key}`
    );

    const writeOnlyOpts: Record<string, unknown> = {};
    writeOnlyProp(writeOnlyOpts, key);
    await assert.rejects(
      () =>
        rewriteCellphonesImagePathWith(
          client,
          { apply: false },
          writeOnlyOpts as { probe?: ImageProbe }
        ),
      new RegExp(`options\\.${key} could not be read`),
      `write-only options.${key}`
    );

    await assert.rejects(
      () =>
        rewriteCellphonesImagePathWith(client, { apply: false }, {
          [key]: 'not-a-function',
        } as unknown as { probe?: ImageProbe }),
      new RegExp(`options\\.${key} must be a function`),
      `non-function options.${key}`
    );
  }

  // Invalid args.expect values (even on dry run)
  for (const badExpect of [-1, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null]) {
    await assert.rejects(
      () =>
        rewriteCellphonesImagePathWith(
          client,
          { apply: false, expect: badExpect as unknown as number },
          { probe }
        ),
      /args\.expect must be a non-negative safe integer/
    );
  }

  // Invalid args.only values
  const sparseOnly = new Array<string>(2);
  sparseOnly[1] = 'products:p1';
  for (const badOnly of ['products:p1', [], sparseOnly, ['products:p1\uD800'], revokedProxy()]) {
    await assert.rejects(
      () =>
        rewriteCellphonesImagePathWith(
          client,
          { apply: false, only: badOnly as unknown as string[] },
          { probe }
        ),
      /--only needs a comma-separated list/
    );
  }

  // Prototype-polluted Object.prototype keys must be safely ignored
  const proto = Object.prototype as Record<string, unknown>;
  const pollutedKeys = [
    'probe',
    'revert',
    'snapshotDir',
    'writeSnapshot',
    'readSnapshotFile',
    'only',
    'expect',
    'planHash',
    'apply',
  ];
  let pollutedProbeCalled = false;
  let pollutedWriterCalled = false;
  let pollutedReaderCalled = false;
  try {
    proto.probe = async () => {
      pollutedProbeCalled = true;
      return { verdict: 'ok' };
    };
    proto.writeSnapshot = async () => {
      pollutedWriterCalled = true;
      return '/evil/snap.json';
    };
    proto.readSnapshotFile = async () => {
      pollutedReaderCalled = true;
      return '{}';
    };
    proto.revert = '/etc/passwd';
    proto.snapshotDir = '../evil';
    proto.only = ['products:nonexistent'];
    proto.expect = 999;
    proto.planHash = '0000000000000000';
    proto.apply = true;

    // Missing own apply must NOT inherit Object.prototype.apply
    await assert.rejects(
      () => rewriteCellphonesImagePathWith(client, {} as unknown as RewriteArgs, { probe }),
      /requires args\.apply/
    );

    // Dry run with own probe ignores polluted revert/snapshotDir/only/expect/planHash/writeSnapshot/readSnapshotFile
    const res = await rewriteCellphonesImagePathWith(
      client,
      { apply: false },
      { probe, writeSnapshot: memWriter }
    );
    assert.equal(res.written, 0);
    assert.equal(res.plan.changes.length, 3);
    assert.equal(pollutedProbeCalled, false);
    assert.equal(pollutedWriterCalled, false);
    assert.equal(pollutedReaderCalled, false);
  } finally {
    for (const k of pollutedKeys) {
      delete proto[k];
    }
  }
});

/* ------------------------------------------------------------------------------------------ */
/* createRateSupabaseClientFromEnv                                                            */
/* ------------------------------------------------------------------------------------------ */

test('#5758 createRateSupabaseClientFromEnv rejects lone surrogates, control chars, throwing getters, and prototype pollution', async () => {
  const validUrl = 'https://example.supabase.co';
  const validKey = 'sb_secret_test_key_value';

  for (const badEnv of [
    null,
    'not-an-env',
    123,
    [],
    { SUPABASE_URL: `${validUrl}\uD800`, SUPABASE_SECRET_KEY: validKey },
    { SUPABASE_URL: `${validUrl}\uDC00`, SUPABASE_SECRET_KEY: validKey },
    { SUPABASE_URL: `${validUrl}\x00`, SUPABASE_SECRET_KEY: validKey },
    { SUPABASE_URL: `${validUrl}\n`, SUPABASE_SECRET_KEY: validKey },
    { NEXT_PUBLIC_SUPABASE_URL: `${validUrl}\uD800`, SUPABASE_SECRET_KEY: validKey },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: `${validKey}\uD800` },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: `${validKey}\uDC00` },
    { SUPABASE_URL: validUrl, SUPABASE_KEY: `${validKey}\uD800` },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: `${validKey}\x00` },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: `${validKey}\n` },
  ]) {
    await assert.rejects(
      () =>
        createRateSupabaseClientFromEnv(badEnv as unknown as Record<string, string | undefined>),
      /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
    );
  }

  // Revoked Proxy, throwing getter, and write-only accessor fail closed without leaking secrets
  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(
        revokedProxy() as unknown as Record<string, string | undefined>
      ),
    /could not be read/
  );
  const throwingEnv = throwingGetter({ SUPABASE_SECRET_KEY: validKey }, 'SUPABASE_URL');
  await assert.rejects(
    () => createRateSupabaseClientFromEnv(throwingEnv as Record<string, string | undefined>),
    err =>
      err instanceof Error &&
      /SUPABASE_URL could not be read/.test(err.message) &&
      !err.message.includes('SECRET_')
  );
  const writeOnlyEnv = writeOnlyProp({ SUPABASE_SECRET_KEY: validKey }, 'SUPABASE_URL');
  await assert.rejects(
    () => createRateSupabaseClientFromEnv(writeOnlyEnv as Record<string, string | undefined>),
    /SUPABASE_URL could not be read/
  );

  // Prototype-polluted env values are ignored
  const proto = Object.prototype as Record<string, unknown>;
  try {
    proto.SUPABASE_URL = validUrl;
    proto.SUPABASE_SECRET_KEY = validKey;
    await assert.rejects(
      () => createRateSupabaseClientFromEnv({}),
      /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
    );
  } finally {
    delete proto.SUPABASE_URL;
    delete proto.SUPABASE_SECRET_KEY;
  }
});

/* ------------------------------------------------------------------------------------------ */
/* Round-trip apply + revert integrity in a real temp dir                                     */
/* ------------------------------------------------------------------------------------------ */

test('#5758 round-trip apply and revert using real hardened snapshot writer and reader in a temp dir', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5758-roundtrip-'));
  try {
    const snapDir = path.join(tmpRoot, 'snapshots');
    const revertSnapDir = path.join(tmpRoot, 'revert-snapshots');
    const tables = freshTables();
    const original = structuredClone(tables);
    const { client } = fakeClient(tables);

    // 1. Apply using default hardened createFileSnapshotWriter
    const applied = await rewriteCellphonesImagePathWith(
      client,
      { apply: true, expect: 3, snapshotDir: snapDir },
      { probe }
    );
    assert.equal(applied.written, 3);
    assert.ok(applied.snapshotPath !== null);
    assert.equal(path.dirname(applied.snapshotPath), path.resolve(snapDir));
    if (process.platform !== 'win32') {
      const st = await stat(applied.snapshotPath);
      assert.equal(st.mode & 0o777, 0o600);
    }
    assert.equal(tables.master_products[0]!.thumbnail, newUrl('a/b/one.png'));
    assert.equal(tables.items[0]!.thumbnail, newUrl('c/d/two.png'));
    assert.deepEqual(tables.products[0]!.images, [newUrl('e/f/three.png')]);

    // 2. Revert dry-run using default hardened readSnapshotFile
    const revertDry = await rewriteCellphonesImagePathWith(client, {
      apply: false,
      revert: applied.snapshotPath,
    });
    assert.equal(revertDry.written, 0);
    assert.equal(revertDry.plan.changes.length, 3);

    // 3. Revert apply using default hardened reader AND default hardened writer
    const reverted = await rewriteCellphonesImagePathWith(client, {
      apply: true,
      expect: 3,
      revert: applied.snapshotPath,
      snapshotDir: revertSnapDir,
    });
    assert.equal(reverted.written, 3);
    assert.ok(reverted.snapshotPath !== null);
    assert.equal(path.dirname(reverted.snapshotPath), path.resolve(revertSnapDir));
    assert.deepEqual(tables, original);

    // 4. Both on-disk snapshots parse cleanly via parseSnapshot
    const snapFiles = await readdir(snapDir);
    const revertSnapFiles = await readdir(revertSnapDir);
    assert.equal(snapFiles.length, 1);
    assert.equal(revertSnapFiles.length, 1);
    assert.equal(parseSnapshot(await readFile(applied.snapshotPath, 'utf8')).length, 3);
    assert.equal(parseSnapshot(await readFile(reverted.snapshotPath, 'utf8')).length, 3);
    assert.equal(parseSnapshot(JSON.stringify(buildSnapshot(applied.plan))).length, 3);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
