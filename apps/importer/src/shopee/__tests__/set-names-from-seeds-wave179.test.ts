/**
 * DOS/Rate#5784 (Wave 179): hardening tests for `set-names-from-seeds.ts`.
 * Covers symlink-free snapshot directory/file containment, exclusive 0o600 writes with 0o700 dir
 * mode and bounded O_NOFOLLOW read-back, `readSnapshotFileBounded` (--revert), prototype/lone-
 * surrogate rejection in `parseNameSnapshot`, CLI/programmatic path bounds and lone-surrogate
 * rejection, `createRateSupabaseClientFromEnv` 4096-char/surrogate guards, and `realpathSync`
 * fail-closed `isDirectExecution`.
 */
import assert from 'node:assert/strict';
import { constants as fsConstants, existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  open,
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
import { pathToFileURL } from 'node:url';
import {
  MAX_SNAPSHOT_FILE_BYTES,
  buildNameSnapshot,
  createFileSnapshotWriter,
  createRateSupabaseClientFromEnv,
  isDirectExecution,
  parseNameSnapshot,
  parseSetNamesArgs,
  readSnapshotFileBounded,
  setNamesFromSeedsWith,
  snapshotFileName,
  type NameSnapshot,
  type SetNamesArgs,
} from '../jobs/set-names-from-seeds.js';
import type { RateSupabaseClient } from '../types.js';

const W8 = 'samsung:galaxy-watch8-44mm:32gb';
const W9 = 'samsung:galaxy-watch9-40mm:32gb';
const SEED_NAMES = new Map([
  [W8, 'Samsung Galaxy Watch8 44mm'],
  [W9, 'Samsung Galaxy Watch9 40mm'],
]);

type Row = Record<string, unknown>;
interface Tables {
  master_products: Row[];
  items: Row[];
}

function freshTables(): Tables {
  return {
    master_products: [
      {
        id: 'm8',
        model_key: W8,
        name: 'Samsung Galaxy Watch8',
        status: 'published',
        item_id: 'i8',
      },
      {
        id: 'm9',
        model_key: W9,
        name: 'Samsung Galaxy Watch9',
        status: 'published',
        item_id: 'i9',
      },
    ],
    items: [
      {
        id: 'i8',
        item_key: 'samsung:galaxy-watch8-44mm',
        name: 'Samsung Galaxy Watch8',
        status: 'published',
      },
      {
        id: 'i9',
        item_key: 'samsung:galaxy-watch9-40mm',
        name: 'Samsung Galaxy Watch9',
        status: 'published',
      },
    ],
  };
}

function fakeClient(tables: Tables) {
  const writes: string[] = [];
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
          const hit = matching();
          for (const r of hit) Object.assign(r, values);
          if (hit.length > 0) {
            writes.push(`${table}:${hit.map(r => String(r.id)).join(',')}`);
          }
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null, status: 200 });
        },
        in(c: string, v: unknown[]) {
          inFilter = [c, v];
          return Promise.resolve({
            data: matching().map(r => ({ ...r })),
            error: null,
            status: 200,
          });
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
  return { client: client as unknown as RateSupabaseClient, writes };
}

function makeValidSnapshot(overrides: Partial<NameSnapshot> = {}): NameSnapshot {
  return {
    job: 'set-names-from-seeds',
    createdAt: '2026-12-27T12:34:56.789Z',
    rows: [
      {
        table: 'items',
        id: 'i8',
        key: W8,
        from: 'Samsung Galaxy Watch8',
        to: 'Samsung Galaxy Watch8 44mm',
        restore: { name: 'Samsung Galaxy Watch8' },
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

/* -------------------------------------------------------------------------- */
/* 1. createFileSnapshotWriter                                                */
/* -------------------------------------------------------------------------- */

test('#5784 createFileSnapshotWriter validates dir/deps eagerly and rejects hostile snapshots before touching disk', async () => {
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

  assert.throws(
    () => createFileSnapshotWriter('purge-backup', null as never),
    /deps must be a plain object/
  );
  assert.throws(
    () =>
      createFileSnapshotWriter('purge-backup', {
        openFn: 'nope' as unknown as typeof open,
      }),
    /deps\.openFn must be a function/
  );
  assert.throws(
    () => createFileSnapshotWriter('purge-backup', throwingGetter({}, 'lstatFn') as never),
    err =>
      err instanceof Error &&
      /deps\.lstatFn could not be read/.test(err.message) &&
      !err.message.includes('SECRET_')
  );

  // Invalid Date passed to buildNameSnapshot / snapshotFileName
  assert.throws(
    () => buildNameSnapshot({ writes: [], skipped: [], notes: [] }, new Date('invalid')),
    /valid Date/
  );
  assert.throws(() => snapshotFileName(new Date('invalid')), /valid Date/);

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5784-writer-'));
  try {
    const nestedDir = path.join(tmpRoot, 'uncreated-subdir');
    const writer = createFileSnapshotWriter(nestedDir);

    // Non-plain / revoked / prototype-key snapshot objects
    for (const badSnap of [
      null,
      undefined,
      [],
      Object.create(makeValidSnapshot()),
      JSON.parse('{"__proto__":{"polluted":true},"createdAt":"2026-12-27T12:00:00.000Z"}'),
      revokedProxy(),
    ]) {
      await assert.rejects(
        () => writer(badSnap as NameSnapshot),
        /snapshot must be a plain object/
      );
    }

    for (const unsafeKey of ['constructor', 'prototype'] as const) {
      const hostile = JSON.parse(
        `{"job":"set-names-from-seeds","createdAt":"2026-12-27T12:00:00.000Z","rows":[],"${unsafeKey}":{}}`
      ) as NameSnapshot;
      await assert.rejects(() => writer(hostile), /unsafe property key/);
    }

    // Throwing and write-only createdAt accessors fail closed without leaking secrets
    const throwingSnap = throwingGetter(
      { job: 'set-names-from-seeds', rows: [] } as Record<string, unknown>,
      'createdAt'
    );
    await assert.rejects(
      () => writer(throwingSnap as unknown as NameSnapshot),
      err =>
        err instanceof Error &&
        /createdAt getter threw/.test(err.message) &&
        !err.message.includes('SECRET_')
    );

    const writeOnlySnap = writeOnlyProp(
      { job: 'set-names-from-seeds', rows: [] } as Record<string, unknown>,
      'createdAt'
    );
    await assert.rejects(
      () => writer(writeOnlySnap as unknown as NameSnapshot),
      /createdAt getter threw/
    );

    // Invalid createdAt values (including filename injection attempts) rejected before mkdir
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

    // Unserializable snapshots rejected before mkdir
    const circular: Record<string, unknown> = { ...makeValidSnapshot() };
    circular.self = circular;
    await assert.rejects(
      () => writer(circular as unknown as NameSnapshot),
      /could not be serialized/
    );
    await assert.rejects(
      () =>
        writer({
          ...makeValidSnapshot(),
          toJSON() {
            return undefined;
          },
        } as unknown as NameSnapshot),
      /could not be serialized/
    );

    // Oversized snapshot (> MAX_SNAPSHOT_FILE_BYTES) rejected before mkdir
    const hugeRow = {
      table: 'items' as const,
      id: 'i8',
      key: W8,
      from: 'a'.repeat(5_000),
      to: 'b'.repeat(5_000),
      restore: { name: 'a'.repeat(5_000) },
    };
    const hugeRows = Array.from({ length: 80 }, (_, idx) => ({ ...hugeRow, id: `i${idx}` }));
    await assert.rejects(
      () => writer(makeValidSnapshot({ rows: hugeRows })),
      /exceeds maximum allowed size/
    );

    assert.equal(existsSync(nestedDir), false, 'rejected writes must not create directory');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5784 createFileSnapshotWriter rejects symlinks, enforces 0o700/0o600 and exclusive wx, and verifies bounded O_NOFOLLOW readback', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5784-fs-'));
  try {
    // 1. Symlinked snapshot dir rejected without writing to target
    const realTargetDir = path.join(tmpRoot, 'real-target');
    const symlinkDir = path.join(tmpRoot, 'symlink-dir');
    await mkdir(realTargetDir);
    await symlink(realTargetDir, symlinkDir);
    await assert.rejects(
      () => createFileSnapshotWriter(symlinkDir)(makeValidSnapshot()),
      /symbolic link/
    );
    assert.deepEqual(await readdir(realTargetDir), []);

    // 2. Nested dir under symlinked ancestor rejected before mkdir
    const nestedUnderSymlink = path.join(symlinkDir, 'nested', 'sub');
    await assert.rejects(
      () => createFileSnapshotWriter(nestedUnderSymlink)(makeValidSnapshot()),
      /symbolic link/
    );
    assert.deepEqual(await readdir(realTargetDir), []);

    // 3. Regular file in ancestor path rejected
    const blockerFile = path.join(tmpRoot, 'not-a-dir');
    await writeFile(blockerFile, 'x', 'utf8');
    await assert.rejects(
      () => createFileSnapshotWriter(path.join(blockerFile, 'sub'))(makeValidSnapshot()),
      /not a directory/
    );

    // 4. Pre-existing symlink at target snapshot filename rejected
    const snap = makeValidSnapshot({ createdAt: '2026-12-27T10:11:12.345Z' });
    const targetDir = path.join(tmpRoot, 'target-symlink-file');
    await mkdir(targetDir);
    const snapFilePath = path.join(targetDir, snapshotFileName(new Date(snap.createdAt)));
    await symlink(path.join(tmpRoot, 'does-not-exist.json'), snapFilePath);
    await assert.rejects(() => createFileSnapshotWriter(targetDir)(snap), /symbolic link/);

    // 5. Real write uses 0o700 dir, 0o600 file, O_RDONLY | O_NOFOLLOW readback, and rejects EEXIST
    const validDir = path.join(tmpRoot, 'valid-snaps');
    const openCalls: Array<{ flags: number }> = [];
    const spyingWriter = createFileSnapshotWriter(validDir, {
      openFn: (async (filePath, flags, mode) => {
        openCalls.push({ flags: typeof flags === 'number' ? flags : -1 });
        return open(filePath, flags, mode);
      }) as typeof open,
    });
    const writtenPath = await spyingWriter(snap);
    assert.equal(path.dirname(writtenPath), path.resolve(validDir));
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0]!.flags, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    if (process.platform !== 'win32') {
      const dirSt = await stat(validDir);
      assert.equal(dirSt.mode & 0o777, 0o700);
      const fileSt = await stat(writtenPath);
      assert.equal(fileSt.mode & 0o777, 0o600);
    }
    assert.deepEqual(JSON.parse(await readFile(writtenPath, 'utf8')), snap);
    await assert.rejects(() => spyingWriter(snap), /EEXIST/);

    // 6. Post-mkdir symlink race caught on second ancestor walk
    const raceRealDir = path.join(tmpRoot, 'race-real');
    await mkdir(path.join(raceRealDir, 'leaf'), { recursive: true });
    const raceParentLink = path.join(tmpRoot, 'race-parent');
    const raceLeafDir = path.join(raceParentLink, 'leaf');
    const raceWriter = createFileSnapshotWriter(raceLeafDir, {
      mkdirFn: (async () => {
        await symlink(raceRealDir, raceParentLink);
        return undefined;
      }) as typeof mkdir,
    });
    await assert.rejects(() => raceWriter(snap), /must not traverse a symbolic link/);

    // 7. ELOOP during readback maps to symlink error
    const eloopDir = path.join(tmpRoot, 'eloop-read');
    const eloopWriter = createFileSnapshotWriter(eloopDir, {
      openFn: (async () => {
        const err = new Error('too many levels of symbolic links') as NodeJS.ErrnoException;
        err.code = 'ELOOP';
        throw err;
      }) as typeof open,
    });
    await assert.rejects(() => eloopWriter(snap), /must not be a symbolic link/);

    // 8. Non-regular file from fstat during readback rejected
    const nonRegDir = path.join(tmpRoot, 'non-reg-readback');
    const nonRegWriter = createFileSnapshotWriter(nonRegDir, {
      openFn: (async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        return {
          async stat() {
            return { isFile: () => false, size: 10 };
          },
          read: handle.read.bind(handle),
          close: handle.close.bind(handle),
        } as unknown as Awaited<ReturnType<typeof open>>;
      }) as typeof open,
    });
    await assert.rejects(() => nonRegWriter(snap), /is not a regular file/);

    // 9. Oversized readback detected via fstat and via streaming read
    const hugeStatDir = path.join(tmpRoot, 'huge-stat-readback');
    const hugeStatWriter = createFileSnapshotWriter(hugeStatDir, {
      openFn: (async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        return {
          async stat() {
            return { isFile: () => true, size: MAX_SNAPSHOT_FILE_BYTES + 1 };
          },
          read: handle.read.bind(handle),
          close: handle.close.bind(handle),
        } as unknown as Awaited<ReturnType<typeof open>>;
      }) as typeof open,
    });
    await assert.rejects(() => hugeStatWriter(snap), /exceeds maximum allowed size/);

    const streamHugeDir = path.join(tmpRoot, 'stream-huge-readback');
    const streamHugeWriter = createFileSnapshotWriter(streamHugeDir, {
      openFn: (async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        return {
          async stat() {
            return { isFile: () => true, size: 100 };
          },
          async read(buf: Buffer, _offset: number, length: number) {
            return { bytesRead: length, buffer: buf };
          },
          close: handle.close.bind(handle),
        } as unknown as Awaited<ReturnType<typeof open>>;
      }) as typeof open,
    });
    await assert.rejects(() => streamHugeWriter(snap), /exceeds maximum allowed size/);

    // 10. Readback mismatch rejected
    const mismatchDir = path.join(tmpRoot, 'mismatch-readback');
    const mismatchWriter = createFileSnapshotWriter(mismatchDir, {
      openFn: (async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        let sent = false;
        return {
          async stat() {
            return { isFile: () => true, size: 4 };
          },
          async read(buf: Buffer, offset: number) {
            if (sent) return { bytesRead: 0, buffer: buf };
            sent = true;
            const written = buf.write('nope', offset, 'utf8');
            return { bytesRead: written, buffer: buf };
          },
          close: handle.close.bind(handle),
        } as unknown as Awaited<ReturnType<typeof open>>;
      }) as typeof open,
    });
    await assert.rejects(() => mismatchWriter(snap), /does not read back as written/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 2. readSnapshotFileBounded & default --revert hardening                    */
/* -------------------------------------------------------------------------- */

test('#5784 readSnapshotFileBounded and default --revert reject symlinks, non-regular files, oversized files, and unsafe paths', async () => {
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
    'snap\uDC00.json',
    'a'.repeat(1025),
  ]) {
    await assert.rejects(() => readSnapshotFileBounded(badPath), /--revert/);
    await assert.rejects(
      () => setNamesFromSeedsWith(client, { keys: [], apply: false, revert: badPath }),
      /requires args\.revert to be a non-empty string/
    );
  }

  await assert.rejects(
    () => readSnapshotFileBounded('snap.json', null as never),
    /deps must be a plain object/
  );

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5784-revert-'));
  try {
    const validSnap = makeValidSnapshot();
    const validFile = path.join(tmpRoot, 'valid.json');
    await writeFile(validFile, `${JSON.stringify(validSnap, null, 2)}\n`, 'utf8');

    // Symlink to valid snapshot file rejected
    const fileLink = path.join(tmpRoot, 'link.json');
    await symlink(validFile, fileLink);
    await assert.rejects(() => readSnapshotFileBounded(fileLink), /symbolic link/);
    await assert.rejects(
      () => setNamesFromSeedsWith(client, { keys: [], apply: false, revert: fileLink }),
      /Cannot read the snapshot .*symbolic link/
    );

    // Dangling symlink rejected as symbolic link
    const danglingLink = path.join(tmpRoot, 'dangling.json');
    await symlink(path.join(tmpRoot, 'missing.json'), danglingLink);
    await assert.rejects(() => readSnapshotFileBounded(danglingLink), /symbolic link/);

    // Valid file inside symlinked parent dir rejected
    const realSub = path.join(tmpRoot, 'real-sub');
    await mkdir(realSub);
    await writeFile(path.join(realSub, 'snap.json'), JSON.stringify(validSnap), 'utf8');
    const dirLink = path.join(tmpRoot, 'dir-link');
    await symlink(realSub, dirLink);
    await assert.rejects(
      () => readSnapshotFileBounded(path.join(dirLink, 'snap.json')),
      /symbolic link/
    );
    await assert.rejects(
      () =>
        setNamesFromSeedsWith(client, {
          keys: [],
          apply: false,
          revert: path.join(dirLink, 'snap.json'),
        }),
      /Cannot read the snapshot .*symbolic link/
    );

    // Directory (non-regular file) rejected
    await assert.rejects(() => readSnapshotFileBounded(realSub), /not a regular file/);

    // Oversized file (> MAX_SNAPSHOT_FILE_BYTES) rejected before loading into memory
    const hugeFile = path.join(tmpRoot, 'huge.json');
    await writeFile(hugeFile, '{}', 'utf8');
    await truncate(hugeFile, MAX_SNAPSHOT_FILE_BYTES + 1);
    await assert.rejects(() => readSnapshotFileBounded(hugeFile), /exceeds maximum allowed size/);
    await assert.rejects(
      () => setNamesFromSeedsWith(client, { keys: [], apply: false, revert: hugeFile }),
      /Cannot read the snapshot .*exceeds maximum allowed size/
    );

    // ELOOP / fstat non-regular / streaming overflow via deps
    await assert.rejects(
      () =>
        readSnapshotFileBounded(validFile, {
          openFn: (async () => {
            const err = new Error('ELOOP') as NodeJS.ErrnoException;
            err.code = 'ELOOP';
            throw err;
          }) as typeof open,
        }),
      /must not be a symbolic link/
    );
    await assert.rejects(
      () =>
        readSnapshotFileBounded(validFile, {
          openFn: (async (filePath, flags, mode) => {
            const handle = await open(filePath, flags, mode);
            return {
              async stat() {
                return { isFile: () => false, size: 10 };
              },
              read: handle.read.bind(handle),
              close: handle.close.bind(handle),
            } as unknown as Awaited<ReturnType<typeof open>>;
          }) as typeof open,
        }),
      /is not a regular file/
    );
    await assert.rejects(
      () =>
        readSnapshotFileBounded(validFile, {
          openFn: (async (filePath, flags, mode) => {
            const handle = await open(filePath, flags, mode);
            return {
              async stat() {
                return { isFile: () => true, size: 10 };
              },
              async read(buf: Buffer, _offset: number, length: number) {
                return { bytesRead: length, buffer: buf };
              },
              close: handle.close.bind(handle),
            } as unknown as Awaited<ReturnType<typeof open>>;
          }) as typeof open,
        }),
      /exceeds maximum allowed size/
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5784 round-trip apply and revert using default hardened writer and bounded reader in a real temp dir', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5784-roundtrip-'));
  try {
    const snapDir = path.join(tmpRoot, 'snapshots');
    const revertSnapDir = path.join(tmpRoot, 'revert-snapshots');
    const tables = freshTables();
    const original = structuredClone(tables);
    const { client } = fakeClient(tables);

    // 1. Apply with default createFileSnapshotWriter
    const applied = await setNamesFromSeedsWith(
      client,
      { keys: [W8, W9], apply: true, expect: 4, snapshotDir: snapDir },
      undefined,
      SEED_NAMES
    );
    assert.equal(applied.written, 4);
    assert.ok(applied.snapshotPath !== null);
    assert.equal(path.dirname(applied.snapshotPath), path.resolve(snapDir));
    if (process.platform !== 'win32') {
      const st = await stat(applied.snapshotPath);
      assert.equal(st.mode & 0o777, 0o600);
    }
    assert.equal(tables.master_products[0]!.name, 'Samsung Galaxy Watch8 44mm');
    assert.equal(tables.items[1]!.name, 'Samsung Galaxy Watch9 40mm');

    // 2. Revert dry-run with default readSnapshotFileBounded
    const revertDry = await setNamesFromSeedsWith(
      client,
      { keys: [], apply: false, revert: applied.snapshotPath },
      undefined,
      SEED_NAMES
    );
    assert.equal(revertDry.written, 0);
    assert.equal(revertDry.plan.writes.length, 4);

    // 3. Revert apply with default writer and reader
    const reverted = await setNamesFromSeedsWith(
      client,
      {
        keys: [],
        apply: true,
        expect: 4,
        revert: applied.snapshotPath,
        snapshotDir: revertSnapDir,
      },
      undefined,
      SEED_NAMES
    );
    assert.equal(reverted.written, 4);
    assert.ok(reverted.snapshotPath !== null);
    assert.deepEqual(tables, original);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 3. parseNameSnapshot hardening                                             */
/* -------------------------------------------------------------------------- */

test('#5784 parseNameSnapshot rejects unsafe prototype keys and lone UTF-16 surrogates on root, row, and restore', () => {
  const baseRowJson = `{"table":"items","id":"i8","key":"${W8}","from":"A","to":"B","restore":{"name":"A"}}`;

  // Unsafe own prototype keys on root, row, and restore
  for (const key of ['__proto__', 'constructor', 'prototype'] as const) {
    const rootHostile = `{"job":"set-names-from-seeds","createdAt":"2026-12-27T00:00:00.000Z","${key}":{},"rows":[${baseRowJson}]}`;
    assert.throws(() => parseNameSnapshot(rootHostile), /unsafe property key/, `root ${key}`);

    const rowHostile = `{"job":"set-names-from-seeds","createdAt":"2026-12-27T00:00:00.000Z","rows":[{"table":"items","id":"i8","key":"${W8}","from":"A","to":"B","${key}":{},"restore":{"name":"A"}}]}`;
    assert.throws(() => parseNameSnapshot(rowHostile), /unsafe property key/, `row ${key}`);

    const restoreHostile = `{"job":"set-names-from-seeds","createdAt":"2026-12-27T00:00:00.000Z","rows":[{"table":"items","id":"i8","key":"${W8}","from":"A","to":"B","restore":{"name":"A","${key}":{}}}]}`;
    assert.throws(() => parseNameSnapshot(restoreHostile), /unsafe property key/, `restore ${key}`);
  }

  // Raw lone UTF-16 surrogates in text
  for (const lone of ['\uD800', '\uDC00']) {
    const rawHostile = `{"job":"set-names-from-seeds","createdAt":"now${lone}","rows":[${baseRowJson}]}`;
    assert.throws(() => parseNameSnapshot(rawHostile), /lone UTF-16 surrogates/);
  }

  // JSON-escaped lone UTF-16 surrogates (\uD800 / \uDC00) in root, row, and restore
  for (const escaped of ['\\uD800', '\\uDC00']) {
    const rootEscaped = `{"job":"set-names-from-seeds","createdAt":"now${escaped}","rows":[${baseRowJson}]}`;
    assert.throws(() => parseNameSnapshot(rootEscaped), /lone UTF-16 surrogates/);

    const rowFromEscaped = `{"job":"set-names-from-seeds","createdAt":"now","rows":[{"table":"items","id":"i8","key":"${W8}","from":"A${escaped}","to":"B","restore":{"name":"A${escaped}"}}]}`;
    assert.throws(() => parseNameSnapshot(rowFromEscaped), /lone UTF-16 surrogates/);

    const rowToEscaped = `{"job":"set-names-from-seeds","createdAt":"now","rows":[{"table":"items","id":"i8","key":"${W8}","from":"A","to":"B${escaped}","restore":{"name":"A"}}]}`;
    assert.throws(() => parseNameSnapshot(rowToEscaped), /lone UTF-16 surrogates/);

    const restoreExtraEscaped = `{"job":"set-names-from-seeds","createdAt":"now","rows":[{"table":"items","id":"i8","key":"${W8}","from":"A","to":"B","restore":{"name":"A","note":"x${escaped}"}}]}`;
    assert.throws(() => parseNameSnapshot(restoreExtraEscaped), /lone UTF-16 surrogates/);
  }

  // Valid UTF-16 surrogate pair (emoji) in names is accepted
  const emojiSnap = JSON.stringify({
    job: 'set-names-from-seeds',
    createdAt: '2026-12-27T00:00:00.000Z',
    rows: [
      {
        table: 'items',
        id: 'i8',
        key: W8,
        from: 'Watch \uD83D\uDE00',
        to: 'Watch Pro \uD83D\uDE00',
        restore: { name: 'Watch \uD83D\uDE00' },
      },
    ],
  });
  assert.equal(parseNameSnapshot(emojiSnap)[0]!.to, 'Watch Pro \uD83D\uDE00');

  // UTF-8 byte-size cap (multi-byte chars exceeding MAX_SNAPSHOT_FILE_BYTES even if char length <= MAX_SNAPSHOT_FILE_BYTES)
  const multibyteOver = 'é'.repeat(Math.floor(MAX_SNAPSHOT_FILE_BYTES / 2) + 10);
  assert.ok(multibyteOver.length <= MAX_SNAPSHOT_FILE_BYTES);
  assert.ok(Buffer.byteLength(multibyteOver, 'utf8') > MAX_SNAPSHOT_FILE_BYTES);
  assert.throws(() => parseNameSnapshot(multibyteOver), /empty or too large/);
});

/* -------------------------------------------------------------------------- */
/* 4. parseSetNamesArgs & setNamesFromSeedsWith hardening                     */
/* -------------------------------------------------------------------------- */

test('#5784 parseSetNamesArgs rejects lone surrogates, oversized paths, traversal, and adversarial argv', () => {
  // Revoked proxy, sparse hole, -0 length, throwing getter, write-only accessor
  assert.throws(
    () => parseSetNamesArgs(revokedProxy() as unknown as readonly string[]),
    /CLI arguments must be an array/
  );
  const sparse = new Array<string>(2);
  sparse[1] = '--keys';
  assert.throws(() => parseSetNamesArgs(sparse), /sparse holes/);

  const negZeroLen = new Proxy([] as string[], {
    get(target, prop, receiver) {
      if (prop === 'length') return -0;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => parseSetNamesArgs(negZeroLen), /exceed allowed length bounds/);

  const throwingElem = ['--keys', W8];
  throwingGetter(throwingElem, '0');
  assert.throws(
    () => parseSetNamesArgs(throwingElem),
    err =>
      err instanceof Error &&
      /CLI argument could not be read/.test(err.message) &&
      !err.message.includes('SECRET_')
  );

  const writeOnlyElem = ['--keys', W8];
  writeOnlyProp(writeOnlyElem, '0');
  assert.throws(() => parseSetNamesArgs(writeOnlyElem), /CLI argument could not be read/);

  // Lone surrogates rejected in flags and values
  for (const bad of [
    ['--keys\uD800', W8],
    ['--keys', `${W8}\uD800`],
    ['--keys', `${W8}\uDC00`],
    ['--only', `${W8}\uD800`],
    ['--keys', W8, '--apply', '--expect', '1\uD800'],
    ['--keys', W8, '--apply', '--expect', '1', '--snapshot-dir', 'snap\uD800dir'],
    ['--keys', W8, '--apply', '--expect', '1', '--snapshot-dir', 'snap\uDC00dir'],
    ['--revert', 'snap\uD800.json'],
    ['--revert', 'snap\uDC00.json'],
  ]) {
    assert.throws(() => parseSetNamesArgs(bad), /invalid characters/, JSON.stringify(bad));
  }

  // Path length cap (> 1024) and traversal segments rejected for --snapshot-dir and --revert
  for (const badPath of ['..', '../evil', 'a/../b', 'a\\..\\b', 'a'.repeat(1025)]) {
    assert.throws(
      () =>
        parseSetNamesArgs(['--keys', W8, '--apply', '--expect', '1', '--snapshot-dir', badPath]),
      /--snapshot-dir/
    );
    assert.throws(() => parseSetNamesArgs(['--revert', badPath]), /--revert/);
  }

  // Exact 1024-char path and valid emoji surrogate pair are accepted
  const maxDir = 'd'.repeat(1024);
  assert.equal(
    parseSetNamesArgs(['--keys', W8, '--apply', '--expect', '1', '--snapshot-dir', maxDir])
      .snapshotDir,
    maxDir
  );
  assert.equal(
    parseSetNamesArgs(['--revert', 'backup/\uD83D\uDE00.json']).revert,
    'backup/\uD83D\uDE00.json'
  );
});

test('#5784 setNamesFromSeedsWith rejects lone surrogates and oversized/traversal paths programmatically', async () => {
  const { client } = fakeClient(freshTables());

  for (const badDir of ['d'.repeat(1025), 'snap\uD800', 'snap\uDC00', '..', '../evil', 'a/../b']) {
    await assert.rejects(
      () =>
        setNamesFromSeedsWith(
          client,
          { keys: [W8], apply: false, snapshotDir: badDir },
          undefined,
          SEED_NAMES
        ),
      /requires args\.snapshotDir to be a non-empty string/
    );
  }

  for (const badRevert of [
    'r'.repeat(1025),
    'snap\uD800.json',
    'snap\uDC00.json',
    '..',
    '../evil',
  ]) {
    await assert.rejects(
      () =>
        setNamesFromSeedsWith(
          client,
          { keys: [], apply: false, revert: badRevert },
          undefined,
          SEED_NAMES
        ),
      /requires args\.revert to be a non-empty string/
    );
  }

  await assert.rejects(
    () =>
      setNamesFromSeedsWith(
        client,
        { keys: [`${W8}\uD800`], apply: false } as SetNamesArgs,
        undefined,
        SEED_NAMES
      ),
    /args\.keys must contain valid strings/
  );
});

/* -------------------------------------------------------------------------- */
/* 5. createRateSupabaseClientFromEnv hardening                               */
/* -------------------------------------------------------------------------- */

test('#5784 createRateSupabaseClientFromEnv enforces 4096-char cap, lone-surrogate/control checks, and prototype safety', async () => {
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
    { SUPABASE_URL: `https://${'a'.repeat(4090)}.co`, SUPABASE_SECRET_KEY: validKey },
    { NEXT_PUBLIC_SUPABASE_URL: `${validUrl}\uD800`, SUPABASE_SECRET_KEY: validKey },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: `${validKey}\uD800` },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: `${validKey}\uDC00` },
    { SUPABASE_URL: validUrl, SUPABASE_KEY: `${validKey}\uD800` },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: `${validKey}\x00` },
    { SUPABASE_URL: validUrl, SUPABASE_SECRET_KEY: 'k'.repeat(4097) },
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

/* -------------------------------------------------------------------------- */
/* 6. isDirectExecution realpathSync fail-closed comparison                   */
/* -------------------------------------------------------------------------- */

test('#5784 isDirectExecution uses realpathSync and fails closed on invalid or nonexistent paths', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5784-entry-'));
  try {
    const scriptA = path.join(tmpRoot, 'script-a.ts');
    const scriptB = path.join(tmpRoot, 'script-b.ts');
    const linkToA = path.join(tmpRoot, 'link-a.ts');
    await writeFile(scriptA, '// a\n', 'utf8');
    await writeFile(scriptB, '// b\n', 'utf8');
    await symlink(scriptA, linkToA);

    const urlA = pathToFileURL(scriptA).href;
    assert.equal(isDirectExecution(['node', scriptA], urlA), true);
    assert.equal(isDirectExecution(['node', linkToA], urlA), true);
    assert.equal(isDirectExecution(['node', scriptB], urlA), false);

    // Nonexistent path fails closed even if strings match
    const ghost = path.join(tmpRoot, 'does-not-exist.ts');
    assert.equal(isDirectExecution(['node', ghost], pathToFileURL(ghost).href), false);

    // Malformed argv and moduleUrl fail closed
    assert.equal(isDirectExecution(null, urlA), false);
    assert.equal(isDirectExecution([], urlA), false);
    assert.equal(isDirectExecution(revokedProxy(), urlA), false);
    assert.equal(isDirectExecution(throwingGetter(['node', scriptA], '1'), urlA), false);
    assert.equal(isDirectExecution(writeOnlyProp(['node', scriptA], '1'), urlA), false);
    assert.equal(isDirectExecution(['node', `${scriptA}\uD800`], urlA), false);
    assert.equal(isDirectExecution(['node', `${scriptA}\x00`], urlA), false);
    assert.equal(isDirectExecution(['node', 'a'.repeat(1025)], urlA), false);
    assert.equal(isDirectExecution(['node', scriptA], 'https://example.com/script.ts'), false);
    assert.equal(isDirectExecution(['node', scriptA], `${urlA}\uD800`), false);
    assert.equal(isDirectExecution(['node', scriptA], `${urlA}\x00`), false);
    assert.equal(isDirectExecution(['node', scriptA], `file:///${'a'.repeat(4100)}`), false);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
