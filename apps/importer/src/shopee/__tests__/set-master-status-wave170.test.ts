/**
 * DOS/Rate#5665 (Wave 170): hardening tests for `set-master-status.ts`:
 * - CAS rollback on partial `place_details` failure (throw or `placeRows !== 1`) and rollback error reporting
 * - Default-parameter crash fix when `setMasterStatusWith` receives null/non-plain/throwing `args`
 * - Snapshot path traversal, control chars, lone surrogates, symlinks, containment, `Invalid Date`,
 *   `0o600` file mode, and cleanup of corrupted snapshot files when read-back verification fails
 * - Strict own-property `args` validation (rejecting prototype-inherited `apply`, invalid flags/slugs/expect)
 *   and prototype-safe own-index appends under `Array.prototype` pollution
 * - Error sanitization & secret redaction (control chars, lone surrogates, `SUPABASE_SECRET_KEY`,
 *   Bearer/JWT tokens, `Symbol`, throwing getters)
 * - Safe `createRateSupabaseClientFromEnv`, `isDirectExecution` (symlinks/exceptions), and `loadDotenv`
 */
import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  buildStatusSnapshot,
  createFileSnapshotWriter,
  createRateSupabaseClientFromEnv,
  formatErrorMessage,
  isDirectExecution,
  loadDotenv,
  parseSetStatusArgs,
  planStatusChanges,
  redactSecrets,
  resolveDotenvPaths,
  setMasterStatusWith,
  snapshotFileName,
  type SetStatusArgs,
  type SnapshotWriter,
} from '../jobs/set-master-status.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

interface Tables {
  master_products: Row[];
  items: Row[];
  place_details: Row[];
}

interface FakeOpts {
  failUpdateOn?: string;
  failUpdateError?: string;
  beforeUpdate?: (key: string, tables: Tables, callCount: number) => void;
  overrideUpdateRows?: (key: string, callCount: number) => Row[] | undefined;
}

function syncItem(tables: Tables, itemId: unknown) {
  const siblings = tables.master_products.filter(m => m.item_id === itemId);
  const item = tables.items.find(i => i.id === itemId);
  if (!item) return;
  item.status = siblings.some(m => m.status === 'published')
    ? 'published'
    : siblings.some(m => m.status !== 'archived')
      ? 'draft'
      : 'archived';
}

function fakeClient(tables: Tables, opts: FakeOpts = {}) {
  const writes: string[] = [];
  const conditions: string[] = [];
  const updateCounts = new Map<string, number>();

  const client = {
    from(table: keyof Tables) {
      const rows = tables[table];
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
          const idCond = eq.find(([c]) => c === 'id' || c === 'master_id');
          const key = String(idCond?.[1] ?? '');
          const opKey = `${table}:${key}`;
          const count = (updateCounts.get(opKey) ?? 0) + 1;
          updateCounts.set(opKey, count);
          conditions.push(`${opKey}:${eq.map(([c, v]) => `${c}=${String(v)}`).join(',')}`);
          opts.beforeUpdate?.(opKey, tables, count);
          if (opts.failUpdateOn === opKey || opts.failUpdateOn === `${opKey}#${count}`) {
            return Promise.resolve({
              data: null,
              error: { message: opts.failUpdateError ?? 'boom' },
            });
          }
          const overridden = opts.overrideUpdateRows?.(opKey, count);
          if (overridden !== undefined) {
            return Promise.resolve({ data: overridden, error: null });
          }
          const hit = matching();
          for (const r of hit) Object.assign(r, values);
          if (table === 'master_products') {
            for (const r of hit) syncItem(tables, r.item_id);
          }
          writes.push(
            `${table}:${hit.map(r => String(r.id ?? r.master_id)).join(',')}:${JSON.stringify(values)}`
          );
          return Promise.resolve({
            data: hit.map(r => ({ id: r.id ?? r.master_id })),
            error: null,
          });
        },
        in(c: string, v: unknown[]) {
          inFilter = [c, v];
          return Promise.resolve({ data: matching().map(r => ({ ...r })), error: null });
        },
        update(values: Row) {
          updateValues = values;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, writes, conditions };
}

const fresh = (): Tables => ({
  master_products: [
    { id: 'm1', slug: 'hotel-a', status: 'published', item_id: 'i1' },
    { id: 'm2', slug: 'hotel-b', status: 'published', item_id: 'i2' },
  ],
  items: [
    { id: 'i1', status: 'published' },
    { id: 'i2', status: 'published' },
  ],
  place_details: [
    { master_id: 'm1', province_code: 'vn' },
    { master_id: 'm2', province_code: 'vn' },
    { master_id: 'm9', province_code: 'hcm' },
  ],
});

const baseArgs = (over: Partial<SetStatusArgs> = {}): SetStatusArgs => ({
  slugs: ['hotel-a'],
  status: 'draft',
  expectStatus: 'published',
  apply: false,
  ...over,
});

const memoryWriter: SnapshotWriter = async () => '/memory/snapshot.json';

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

/* -------------------------------------------------------------------------- */
/* 1. CAS rollback on partial place_details failures                           */
/* -------------------------------------------------------------------------- */

test('#5665 CAS rolls back master_products.status when place_details update throws', async () => {
  const tables = fresh();
  const { client, conditions } = fakeClient(tables, { failUpdateOn: 'place_details:m1' });

  await assert.rejects(
    () =>
      setMasterStatusWith(
        client,
        baseArgs({ slugs: ['hotel-a'], province: 'hcm', apply: true, expect: 1 }),
        memoryWriter
      ),
    /Updating province of hotel-a failed: boom \(master written, 0 written before it\); master status rolled back to published/
  );

  assert.equal(tables.master_products[0]!.status, 'published');
  assert.equal(tables.items[0]!.status, 'published');
  assert.equal(tables.place_details[0]!.province_code, 'vn');
  assert.deepEqual(conditions, [
    'master_products:m1:id=m1,status=published',
    'place_details:m1:master_id=m1,province_code=vn',
    'place_details:m1:master_id=m1,province_code=hcm',
    'master_products:m1:id=m1,status=draft',
  ]);
});

test('#5665 CAS rolls back master_products.status when place_details updates 0 rows (concurrent change)', async () => {
  const tables = fresh();
  const { client, conditions } = fakeClient(tables, {
    beforeUpdate: (key, t) => {
      if (key === 'place_details:m1') t.place_details[0]!.province_code = 'hn';
    },
  });

  await assert.rejects(
    () =>
      setMasterStatusWith(
        client,
        baseArgs({ slugs: ['hotel-a'], province: 'hcm', apply: true, expect: 1 }),
        memoryWriter
      ),
    /Province of hotel-a changed since the read \(0 row\(s\) updated, expected 1\): stopped \(master written, 0 written before it\); master status rolled back to published/
  );

  assert.equal(tables.master_products[0]!.status, 'published');
  assert.equal(tables.items[0]!.status, 'published');
  assert.equal(tables.place_details[0]!.province_code, 'hn');
  assert.deepEqual(conditions, [
    'master_products:m1:id=m1,status=published',
    'place_details:m1:master_id=m1,province_code=vn',
    'master_products:m1:id=m1,status=draft',
  ]);
});

test('#5665 CAS rolls back master_products.status when place_details updates >1 rows', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, {
    overrideUpdateRows: key =>
      key === 'place_details:m1' ? [{ master_id: 'm1' }, { master_id: 'm1' }] : undefined,
  });

  await assert.rejects(
    () =>
      setMasterStatusWith(
        client,
        baseArgs({ slugs: ['hotel-a'], province: 'hcm', apply: true, expect: 1 }),
        memoryWriter
      ),
    /Province of hotel-a changed since the read \(2 row\(s\) updated, expected 1\): stopped \(master written, 0 written before it\); master status rolled back to published/
  );
  assert.equal(tables.master_products[0]!.status, 'published');
});

test('#5665 reports rollback skip cleanly when master changed concurrently before CAS rollback', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, {
    failUpdateOn: 'place_details:m1',
    beforeUpdate: (key, t, count) => {
      if (key === 'master_products:m1' && count === 2) {
        t.master_products[0]!.status = 'archived';
      }
    },
  });

  await assert.rejects(
    () =>
      setMasterStatusWith(
        client,
        baseArgs({ slugs: ['hotel-a'], province: 'hcm', apply: true, expect: 1 }),
        memoryWriter
      ),
    /Updating province of hotel-a failed: boom \(master written, 0 written before it\); master status rollback skipped \(0 row\(s\) updated, expected 1\)/
  );
  assert.equal(tables.master_products[0]!.status, 'archived');
});

test('#5665 reports and redacts rollback error without masking original place_details failure', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, {
    failUpdateOn: 'place_details:m1',
    overrideUpdateRows: (key, count) => {
      if (key === 'master_products:m1' && count === 2) {
        throw new Error('rollback denied Bearer super-secret-jwt-token-123');
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      setMasterStatusWith(
        client,
        baseArgs({ slugs: ['hotel-a'], province: 'hcm', apply: true, expect: 1 }),
        memoryWriter
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(
        err.message,
        /Updating province of hotel-a failed: boom \(master written, 0 written before it\); master status rollback failed: rollback denied Bearer \[REDACTED\]/
      );
      assert.ok(!err.message.includes('super-secret-jwt-token-123'));
      return true;
    }
  );
});

test('#5665 multi-row run keeps earlier completed row and rolls back only failing row', async () => {
  const tables = fresh();
  const { client } = fakeClient(tables, { failUpdateOn: 'place_details:m2' });

  await assert.rejects(
    () =>
      setMasterStatusWith(
        client,
        baseArgs({ slugs: ['hotel-a', 'hotel-b'], province: 'hcm', apply: true, expect: 2 }),
        memoryWriter
      ),
    /Updating province of hotel-b failed: boom \(master written, 1 written before it\); master status rolled back to published/
  );

  assert.equal(tables.master_products[0]!.status, 'draft');
  assert.equal(tables.place_details[0]!.province_code, 'hcm');
  assert.equal(tables.master_products[1]!.status, 'published');
  assert.equal(tables.place_details[1]!.province_code, 'vn');
});

/* -------------------------------------------------------------------------- */
/* 2. Default-parameter crash fix                                              */
/* -------------------------------------------------------------------------- */

test('#5665 setMasterStatusWith handles null/undefined/non-object/throwing args without default-param crash', async () => {
  const { client } = fakeClient(fresh());

  for (const badArgs of [null, undefined, 'bad', 42, [], new Date(0), revokedProxy()]) {
    await assert.rejects(
      () => setMasterStatusWith(client, badArgs as unknown as SetStatusArgs),
      err => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /setMasterStatusWith requires a plain args object/);
        assert.ok(!(err instanceof TypeError));
        return true;
      }
    );
  }

  const throwingSnapshotDir = Object.defineProperty(
    { ...baseArgs({ apply: true, expect: 1 }) },
    'snapshotDir',
    {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('SECRET_SNAPSHOT_DIR_GETTER');
      },
    }
  );
  await assert.rejects(
    () => setMasterStatusWith(client, throwingSnapshotDir as unknown as SetStatusArgs),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /args\.snapshotDir could not be read/);
      assert.ok(!err.message.includes('SECRET_SNAPSHOT_DIR_GETTER'));
      return true;
    }
  );

  await assert.rejects(
    () => setMasterStatusWith(client, baseArgs(), null as unknown as SnapshotWriter),
    /setMasterStatusWith requires a snapshot writer/
  );
});

/* -------------------------------------------------------------------------- */
/* 3. Snapshot filename, path traversal, symlinks, 0o600, corrupted cleanup    */
/* -------------------------------------------------------------------------- */

test('#5665 snapshotFileName and buildStatusSnapshot reject Invalid Date and non-Date values', () => {
  for (const badDate of [
    new Date(Number.NaN),
    new Date('not-a-date'),
    '2026-12-06T00:00:00.000Z',
    null,
    123,
  ]) {
    assert.throws(
      () => snapshotFileName(badDate as unknown as Date),
      /Snapshot timestamp must be a valid Date/
    );
    assert.throws(
      () => buildStatusSnapshot({ rows: [], skipped: [] }, baseArgs(), badDate as unknown as Date),
      /Snapshot timestamp must be a valid Date/
    );
  }
});

test('#5665 createFileSnapshotWriter rejects traversal, control chars, lone surrogates, and bad timestamps', async () => {
  for (const badDir of [
    '',
    '   ',
    '..',
    '../escape',
    'a/../b',
    'sub\\..\\escape',
    'snap\x00dir',
    'snap\ndir',
    'snap\uD800dir',
    'a'.repeat(1025),
    123 as unknown as string,
  ]) {
    assert.throws(() => createFileSnapshotWriter(badDir));
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w170-badts-'));
  try {
    const writer = createFileSnapshotWriter(dir);
    for (const badSnap of [
      null,
      { createdAt: 'not-a-date' },
      { createdAt: '../escape' },
      { createdAt: '' },
      { createdAt: '2026-12-06T00:00:00.000Z\x00' },
      { createdAt: '2026-12-06T00:00:00.000Z\uD800' },
    ]) {
      await assert.rejects(() => writer(badSnap as unknown as Parameters<SnapshotWriter>[0]));
    }
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('#5665 createFileSnapshotWriter rejects symlink directories and writes mode 0o600', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w170-sym-'));
  try {
    const realTarget = path.join(root, 'real');
    const linkDir = path.join(root, 'link-dir');
    const blocker = path.join(root, 'blocker');
    await fsWriteFile(blocker, 'file', 'utf8');
    await symlink(realTarget, linkDir);

    const snap = buildStatusSnapshot(
      { rows: [], skipped: [] },
      baseArgs(),
      new Date('2026-12-27T10:00:00.000Z')
    );

    await assert.rejects(
      () => createFileSnapshotWriter(linkDir)(snap),
      /must not traverse a symbolic link/
    );
    await assert.rejects(
      () => createFileSnapshotWriter(path.join(linkDir, 'nested'))(snap),
      /must not traverse a symbolic link/
    );
    await assert.rejects(
      () => createFileSnapshotWriter(path.join(blocker, 'nested'))(snap),
      /is not a directory/
    );

    const goodDir = path.join(root, 'snaps');
    const file = await createFileSnapshotWriter(goodDir)(snap);
    const st = await stat(file);
    assert.equal(st.mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), JSON.parse(JSON.stringify(snap)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('#5665 createFileSnapshotWriter cleans up corrupted snapshot file if read-back verification fails', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w170-corrupt-'));
  try {
    const snap = buildStatusSnapshot(
      { rows: [], skipped: [] },
      baseArgs(),
      new Date('2026-12-27T10:05:00.000Z')
    );

    let unlinkedPath: string | null = null;
    const mismatchWriter = createFileSnapshotWriter(dir, {
      readFileFn: (async () => '{"corrupted":true}\n') as unknown as typeof readFile,
      unlinkFn: (async target => {
        unlinkedPath = String(target);
        await rm(target, { force: true });
      }) as typeof import('node:fs/promises').unlink,
    });

    await assert.rejects(() => mismatchWriter(snap), /does not read back as written/);
    assert.ok(unlinkedPath !== null, 'expected corrupted snapshot to be unlinked');
    assert.deepEqual(await readdir(dir), []);

    // A readFile error after write also unlinks the newly written file.
    const readErrorWriter = createFileSnapshotWriter(dir, {
      readFileFn: (async () => {
        throw new Error('EIO read failure');
      }) as unknown as typeof readFile,
    });
    await assert.rejects(() => readErrorWriter(snap), /EIO read failure/);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 4. Own-property args validation & prototype-safe array appends              */
/* -------------------------------------------------------------------------- */

test('#5665 rejects prototype-inherited args.apply and invalid programmatic args', async () => {
  const { client } = fakeClient(fresh());

  const proto = Object.prototype as Record<string, unknown>;
  const hadApply = Object.hasOwn(proto, 'apply');
  const prevApplyDesc = Object.getOwnPropertyDescriptor(proto, 'apply');
  try {
    Object.defineProperty(proto, 'apply', {
      value: true,
      configurable: true,
      writable: true,
    });
    const missingOwnApply = {
      slugs: ['hotel-a'],
      status: 'draft',
      expectStatus: 'published',
      expect: 1,
    } as unknown as SetStatusArgs;

    await assert.rejects(
      () => setMasterStatusWith(client, missingOwnApply, memoryWriter),
      /requires args\.apply/
    );
    await assert.rejects(() => planStatusChanges(client, missingOwnApply), /requires args\.apply/);
  } finally {
    if (hadApply && prevApplyDesc) {
      Object.defineProperty(proto, 'apply', prevApplyDesc);
    } else {
      delete proto.apply;
    }
  }

  const sparseSlugs = new Array<string>(1);
  const badArgCases: ReadonlyArray<{ label: string; args: unknown; pattern: RegExp }> = [
    {
      label: 'inherited prototype object',
      args: Object.create(baseArgs()),
      pattern: /requires a plain args object/,
    },
    {
      label: 'empty slugs',
      args: baseArgs({ slugs: [] }),
      pattern: /takes 1 to 100 slugs/,
    },
    {
      label: 'sparse slugs',
      args: baseArgs({ slugs: sparseSlugs }),
      pattern: /sparse holes/,
    },
    {
      label: 'duplicate slugs',
      args: baseArgs({ slugs: ['hotel-a', 'hotel-a'] }),
      pattern: /repeated slug/,
    },
    {
      label: 'invalid slug',
      args: baseArgs({ slugs: ['BAD SLUG'] }),
      pattern: /invalid slug/,
    },
    {
      label: 'invalid target status',
      args: { ...baseArgs(), status: 'published' },
      pattern: /args\.status must be one of draft, archived/,
    },
    {
      label: 'expectStatus equals status',
      args: baseArgs({ status: 'draft', expectStatus: 'draft' }),
      pattern: /nothing to change/,
    },
    {
      label: 'placeholder province vn',
      args: baseArgs({ province: 'vn' }),
      pattern: /unresolved placeholder/,
    },
    {
      label: 'invalid province code',
      args: baseArgs({ province: 'HCM!' }),
      pattern: /not a valid province code/,
    },
    {
      label: 'negative expect',
      args: baseArgs({ apply: true, expect: -1 }),
      pattern: /non-negative safe integer/,
    },
    {
      label: 'negative zero expect',
      args: baseArgs({ apply: true, expect: -0 }),
      pattern: /non-negative safe integer/,
    },
    {
      label: 'apply true without expect',
      args: baseArgs({ apply: true }),
      pattern: /requires args\.expect/,
    },
    {
      label: 'snapshotDir without apply',
      args: baseArgs({ apply: false, snapshotDir: 'snap' }),
      pattern: /args\.snapshotDir only goes with args\.apply/,
    },
    {
      label: 'traversal snapshotDir with apply',
      args: baseArgs({ apply: true, expect: 1, snapshotDir: '../evil' }),
      pattern: /path traversal/,
    },
  ];

  for (const tc of badArgCases) {
    await assert.rejects(
      () => setMasterStatusWith(client, tc.args as SetStatusArgs, memoryWriter),
      tc.pattern,
      tc.label
    );
  }
});

test('#5665 parseSetStatusArgs and planStatusChanges use prototype-safe array appends under Array.prototype pollution', async () => {
  const originalPush = Array.prototype.push;
  const origZeroDesc = Object.getOwnPropertyDescriptor(Array.prototype, '0');

  // 1. Synchronous parseSetStatusArgs & buildStatusSnapshot tolerate unconditional throwing push & [0] setter.
  let parsed: SetStatusArgs | undefined;
  let syncSnap: ReturnType<typeof buildStatusSnapshot> | undefined;
  try {
    Object.defineProperty(Array.prototype, 'push', {
      configurable: true,
      writable: true,
      value() {
        throw new Error('Array.prototype.push must not be called');
      },
    });
    Object.defineProperty(Array.prototype, '0', {
      configurable: true,
      set() {
        throw new Error('Array.prototype[0] setter must not be triggered');
      },
      get() {
        return undefined;
      },
    });

    parsed = parseSetStatusArgs([
      '--slugs',
      'hotel-a,hotel-b',
      '--status',
      'draft',
      '--apply',
      '--expect',
      '2',
      '--snapshot-dir',
      'snap',
    ]);
    syncSnap = buildStatusSnapshot(
      { rows: [], skipped: [] },
      parsed,
      new Date('2026-12-27T10:00:00.000Z')
    );
  } finally {
    Object.defineProperty(Array.prototype, 'push', {
      configurable: true,
      writable: true,
      value: originalPush,
    });
    if (origZeroDesc) {
      Object.defineProperty(Array.prototype, '0', origZeroDesc);
    } else {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
    }
  }
  assert.deepEqual(parsed?.slugs, ['hotel-a', 'hotel-b']);
  assert.equal(syncSnap?.rows.length, 0);

  // 2. Async planStatusChanges & setMasterStatusWith never invoke Array.prototype.push or [0] setter
  //    from set-master-status.ts (allowing Node's own test runner internals to keep functioning).
  const tables = fresh();
  const { client } = fakeClient(tables);
  const violations: string[] = [];
  let plan: Awaited<ReturnType<typeof planStatusChanges>> | undefined;
  let res: Awaited<ReturnType<typeof setMasterStatusWith>> | undefined;
  try {
    Object.defineProperty(Array.prototype, 'push', {
      configurable: true,
      writable: true,
      value(this: unknown[], ...items: unknown[]) {
        const callerFrame = (new Error().stack ?? '').split('\n')[2] ?? '';
        if (callerFrame.includes('jobs/set-master-status.ts')) {
          originalPush.call(violations, `push:${callerFrame.trim()}`);
        }
        return originalPush.apply(this, items);
      },
    });
    Object.defineProperty(Array.prototype, '0', {
      configurable: true,
      set(this: unknown[], value: unknown) {
        const callerFrame = (new Error().stack ?? '').split('\n')[2] ?? '';
        if (callerFrame.includes('jobs/set-master-status.ts')) {
          originalPush.call(violations, `set0:${callerFrame.trim()}`);
        }
        Object.defineProperty(this, '0', {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      },
      get() {
        return undefined;
      },
    });

    plan = await planStatusChanges(client, parsed!);
    res = await setMasterStatusWith(client, parsed!, memoryWriter);
  } finally {
    Object.defineProperty(Array.prototype, 'push', {
      configurable: true,
      writable: true,
      value: originalPush,
    });
    if (origZeroDesc) {
      Object.defineProperty(Array.prototype, '0', origZeroDesc);
    } else {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
    }
  }

  assert.deepEqual(violations, []);
  assert.equal(plan?.rows.length, 2);
  assert.equal(plan?.skipped.length, 0);
  assert.equal(res?.written, 2);
});

test('#5665 parseSetStatusArgs rejects lone surrogates, path traversal snapshotDir, and write-only argv slots', () => {
  assert.throws(
    () => parseSetStatusArgs(['--slugs', 'hotel-a\uD800', '--status', 'draft']),
    /invalid characters/
  );
  assert.throws(
    () =>
      parseSetStatusArgs([
        '--slugs',
        'hotel-a',
        '--status',
        'draft',
        '--apply',
        '--expect',
        '1',
        '--snapshot-dir',
        '../escape',
      ]),
    /path traversal/
  );
  const writeOnlyArgv: string[] = [];
  Object.defineProperty(writeOnlyArgv, '0', {
    enumerable: true,
    configurable: true,
    set() {
      // write-only
    },
  });
  assert.throws(() => parseSetStatusArgs(writeOnlyArgv), /could not be read/);
});

/* -------------------------------------------------------------------------- */
/* 5. Error sanitization & secret redaction                                    */
/* -------------------------------------------------------------------------- */

test('#5665 formatErrorMessage and redactSecrets sanitize control chars, lone surrogates, secrets, Symbols, and throwing getters', () => {
  const secretKey = ['sb_secret', 'fixture', 'aaaaaaaaaaaa'].join('_');
  const bearer = ['eyJhbGciOiJIUzI1NiJ9', 'aaaaaaaaaaaa', 'bbbbbbbbbbbb'].join('.');
  const raw = new Error(
    `auth failed\r\n\x00\uD800 using ${secretKey} Bearer ${bearer} https://admin:topsecret@db.example.com/rest`
  );

  const cleaned = formatErrorMessage(raw, { SUPABASE_SECRET_KEY: secretKey });
  assert.ok(!cleaned.includes(secretKey));
  assert.ok(!cleaned.includes(bearer));
  assert.ok(!cleaned.includes('topsecret'));
  assert.ok(!/\p{Cc}/u.test(cleaned));
  assert.ok(!cleaned.includes('\uD800'));
  assert.match(cleaned, /\[REDACTED\]/);

  // Symbol error does not throw TypeError from String(symbol) or template interpolation.
  assert.equal(redactSecrets(Symbol('boom-sym')), 'Symbol(boom-sym)');

  // Throwing message getter on Error and plain object does not crash or leak getter error.
  const throwingErr = new Error('ignored');
  Object.defineProperty(throwingErr, 'message', {
    configurable: true,
    get() {
      throw new Error('SECRET_GETTER_LEAK');
    },
  });
  assert.equal(formatErrorMessage(throwingErr), 'unknown error');

  const throwingToString = {
    toString() {
      throw new Error('SECRET_TOSTRING_LEAK');
    },
  };
  assert.equal(formatErrorMessage(throwingToString), 'unknown error');
  assert.equal(formatErrorMessage(Object.create(null)), 'unknown error');
});

/* -------------------------------------------------------------------------- */
/* 6. createRateSupabaseClientFromEnv, isDirectExecution, and loadDotenv       */
/* -------------------------------------------------------------------------- */

test('#5665 createRateSupabaseClientFromEnv validates env, control chars, lone surrogates, and redacts errors', async () => {
  const validUrl = 'https://project.supabase.co';
  const validKey = ['sb_secret', 'fixture', 'cccccccccccc'].join('_');

  for (const badEnv of [null, [], revokedProxy()]) {
    await assert.rejects(
      () => createRateSupabaseClientFromEnv(badEnv as unknown as Record<string, string>),
      /CLI env must be a plain object/
    );
  }

  // Control chars and lone surrogates on rawUrl and key are rejected.
  const badPairs: ReadonlyArray<Record<string, string | undefined>> = [
    { SUPABASE_URL: `${validUrl}\n`, SUPABASE_SECRET_KEY: validKey },
    { SUPABASE_URL: `${validUrl}\uD800`, SUPABASE_SECRET_KEY: validKey },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: `${validKey}\x00` },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: `${validKey}\uDC00` },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: 'has space key' },
    { SUPABASE_URL: 'http://remote.example.com', SUPABASE_SECRET_KEY: validKey },
    { SUPABASE_URL: 'http://169.254.169.254', SUPABASE_SECRET_KEY: validKey },
    { SUPABASE_URL: '', SUPABASE_SECRET_KEY: '' },
  ];
  for (const env of badPairs) {
    await assert.rejects(() => createRateSupabaseClientFromEnv(env));
  }

  // Throwing env getter fails closed without leaking getter text.
  const throwingEnv = Object.defineProperty({}, 'SUPABASE_SECRET_KEY', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('SECRET_ENV_GETTER');
    },
  });
  await assert.rejects(
    () => createRateSupabaseClientFromEnv(throwingEnv as Record<string, string>),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Environment variable "SUPABASE_SECRET_KEY" could not be read/);
      assert.ok(!err.message.includes('SECRET_ENV_GETTER'));
      return true;
    }
  );

  // Redacts secret key if createClient throws.
  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(
        { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: validKey },
        {
          createClientFn: (() => {
            throw new Error(`bad key ${validKey}`);
          }) as unknown as typeof import('@supabase/supabase-js').createClient,
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /\[REDACTED\]/);
      assert.ok(!err.message.includes(validKey));
      return true;
    }
  );

  // Valid env + clientFactory scopes to rate schema.
  let scopedSchema = '';
  const fakeScoped = { from: () => ({}) };
  const client = await createRateSupabaseClientFromEnv(
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: validKey },
    {
      createClientFn: ((url: string, key: string) => {
        assert.equal(url, validUrl);
        assert.equal(key, validKey);
        return {
          schema(name: string) {
            scopedSchema = name;
            return fakeScoped;
          },
        };
      }) as unknown as typeof import('@supabase/supabase-js').createClient,
    }
  );
  assert.equal(scopedSchema, 'rate');
  assert.equal(client as unknown, fakeScoped);
});

test('#5665 isDirectExecution handles resolved paths, symlinks, and malformed argv safely', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w170-entry-'));
  try {
    const scriptPath = path.join(dir, 'entry.ts');
    const linkPath = path.join(dir, 'entry-link.ts');
    await fsWriteFile(scriptPath, '// entry\n', 'utf8');
    await symlink(scriptPath, linkPath);
    const moduleUrl = pathToFileURL(scriptPath).href;

    assert.equal(isDirectExecution(['node', scriptPath], moduleUrl), true);
    assert.equal(isDirectExecution(['node', linkPath], moduleUrl), true);
    assert.equal(isDirectExecution(['node', path.join(dir, 'other.ts')], moduleUrl), false);
    assert.equal(isDirectExecution(null, moduleUrl), false);
    assert.equal(isDirectExecution(['node'], moduleUrl), false);
    assert.equal(isDirectExecution(['node', 'bad\x00path'], moduleUrl), false);
    assert.equal(isDirectExecution(['node', 'bad\uD800path'], moduleUrl), false);
    assert.equal(isDirectExecution(['node', scriptPath], 'https://example.com/a.ts'), false);

    const throwingArgv = ['node'];
    Object.defineProperty(throwingArgv, '1', {
      configurable: true,
      get() {
        throw new Error('SECRET_ARGV_GETTER');
      },
    });
    assert.equal(isDirectExecution(throwingArgv, moduleUrl), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('#5665 loadDotenv swallows dotenv.config failures and still invokes fallback path', () => {
  const seen: Array<{ path?: string; quiet?: boolean } | undefined> = [];
  loadDotenv(opts => {
    seen.push(opts);
    throw new Error('dotenv failed');
  });
  assert.deepEqual(
    seen,
    resolveDotenvPaths().map(envPath => ({ path: envPath, quiet: true }))
  );
  assert.doesNotThrow(() => loadDotenv(null as unknown as typeof import('dotenv').config));
});
