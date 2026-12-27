/**
 * DOS/Rate#5823 (Wave 182): hardening tests for `set-master-status.ts`:
 * - Bounded `O_RDONLY | O_NOFOLLOW` snapshot verification (`openFn` injectable in `FileSnapshotWriterDeps`),
 *   `handle.stat().isFile()`, bounded size (`MAX_SNAPSHOT_FILE_BYTES`), chunked reads, fatal UTF-8 decoding,
 *   and guaranteed `handle.close()`
 * - Pre-write `MAX_SNAPSHOT_FILE_BYTES` enforcement on serialized snapshot payload before disk writes
 * - Strict `createdAt` validation (`MAX_SNAPSHOT_CREATED_AT_LENGTH = 128`, ISO timestamp pattern,
 *   rejection of path separators/`..`, and `Number.isFinite(Date.parse(...))`)
 * - Guarded cleanup `unlinkFn` on verification failure (never unlinks symlinks, non-regular files,
 *   or paths whose parent directory changed)
 * - `snapshotPlainRow` rejection of own `'__proto__'`, `'constructor'`, and `'prototype'` keys
 */
import assert from 'node:assert/strict';
import { constants as fsConstants } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_SNAPSHOT_FILE_BYTES,
  buildStatusSnapshot,
  createFileSnapshotWriter,
  planStatusChanges,
  setMasterStatusWith,
  type SetStatusArgs,
  type SnapshotWriter,
  type StatusSnapshot,
} from '../jobs/set-master-status.js';
import type { RateSupabaseClient } from '../types.js';

const baseArgs = (over: Partial<SetStatusArgs> = {}): SetStatusArgs => ({
  slugs: ['hotel-a'],
  status: 'draft',
  expectStatus: 'published',
  apply: false,
  ...over,
});

function makeSnapshot(createdAt = '2026-12-27T12:00:00.000Z'): StatusSnapshot {
  return {
    ...buildStatusSnapshot(
      { rows: [], skipped: [] },
      baseArgs(),
      new Date('2026-12-27T12:00:00.000Z')
    ),
    createdAt,
  };
}

function makeFakeHandle(opts: {
  isFile?: boolean;
  isSymbolicLink?: boolean;
  size?: number;
  chunks?: readonly Buffer[];
  readImpl?: (buf: Buffer, offset: number, length: number) => Promise<{ bytesRead: number }>;
  onClose?: () => void;
  closeErr?: Error;
}) {
  let chunkIndex = 0;
  let closed = false;
  const handle = {
    async stat() {
      return {
        isFile: () => opts.isFile ?? true,
        isSymbolicLink: () => opts.isSymbolicLink ?? false,
        size: opts.size ?? (opts.chunks ? opts.chunks.reduce((n, b) => n + b.length, 0) : 0),
      };
    },
    async read(buf: Buffer, offset: number, length: number) {
      if (opts.readImpl) {
        return await opts.readImpl(buf, offset, length);
      }
      const list = opts.chunks ?? [];
      if (chunkIndex >= list.length) {
        return { bytesRead: 0, buffer: buf };
      }
      const src = list[chunkIndex]!;
      chunkIndex += 1;
      const n = Math.min(length, src.length);
      src.copy(buf, offset, 0, n);
      return { bytesRead: n, buffer: buf };
    },
    async close() {
      closed = true;
      opts.onClose?.();
      if (opts.closeErr) throw opts.closeErr;
    },
  };
  return {
    handle: handle as unknown as Awaited<ReturnType<typeof open>>,
    isClosed: () => closed,
  };
}

function makeClientWithResponder(respond: (table: string, kind: 'select' | 'update') => unknown) {
  const client = {
    from(table: string) {
      let isUpdate = false;
      const builder = {
        select() {
          if (isUpdate) {
            return Promise.resolve(respond(table, 'update'));
          }
          return builder;
        },
        in() {
          return Promise.resolve(respond(table, 'select'));
        },
        update() {
          isUpdate = true;
          return builder;
        },
        eq() {
          return builder;
        },
      };
      return builder;
    },
  };
  return client as unknown as RateSupabaseClient;
}

/* -------------------------------------------------------------------------- */
/* 1. O_RDONLY | O_NOFOLLOW bounded verification via openFn                    */
/* -------------------------------------------------------------------------- */

test('#5823 createFileSnapshotWriter verifies via O_RDONLY | O_NOFOLLOW openFn in bounded chunks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w182-open-'));
  try {
    const snap = makeSnapshot('2026-12-27T12:01:00.000Z');
    const expectedText = `${JSON.stringify(snap, null, 2)}\n`;
    const rawBytes = Buffer.from(expectedText, 'utf8');
    // Split into small chunks to exercise multi-iteration bounded chunk reads.
    const smallChunks: Buffer[] = [];
    for (let i = 0; i < rawBytes.length; i += 17) {
      smallChunks.push(rawBytes.subarray(i, Math.min(i + 17, rawBytes.length)));
    }

    let capturedFlags: number | undefined;
    const fake = makeFakeHandle({ chunks: smallChunks, size: rawBytes.length });
    const writer = createFileSnapshotWriter(dir, {
      openFn: (async (_p, flags) => {
        capturedFlags = flags as number;
        return fake.handle;
      }) as typeof open,
    });

    const file = await writer(snap);
    const expectedFlags =
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    assert.equal(capturedFlags, expectedFlags);
    if (process.platform !== 'win32' && typeof fsConstants.O_NONBLOCK === 'number') {
      assert.ok(fsConstants.O_NONBLOCK !== 0);
      assert.equal((capturedFlags! & fsConstants.O_NONBLOCK) !== 0, true);
    }
    assert.equal(fake.isClosed(), true);
    assert.equal(await readFile(file, 'utf8'), expectedText);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('#5823 rejects symlink replaced between write and verify via real O_NOFOLLOW without unlinking symlink', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w182-toctou-'));
  try {
    const decoy = path.join(dir, 'decoy.json');
    await writeFile(decoy, '{"decoy":true}\n', 'utf8');

    const snap = makeSnapshot('2026-12-27T12:02:00.000Z');
    let unlinkCalled = false;

    const writer = createFileSnapshotWriter(dir, {
      writeFileFn: (async (target, data, options) => {
        // Write initially, then simulate an attacker swapping the written path for a symlink.
        const targetPath = String(target);
        await writeFile(targetPath, data, options);
        await unlink(targetPath);
        await symlink(decoy, targetPath);
      }) as typeof writeFile,
      unlinkFn: (async target => {
        unlinkCalled = true;
        await unlink(target);
      }) as typeof unlink,
    });

    await assert.rejects(() => writer(snap), /must not be a symbolic link/);
    assert.equal(unlinkCalled, false, 'cleanup must not unlink a symlink');
    assert.equal(await readFile(decoy, 'utf8'), '{"decoy":true}\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('#5823 rejects non-regular file, EISDIR, and symlink stat from openFn without unlinking', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w182-nonreg-'));
  try {
    // Subcase A: handle.stat().isFile() === false (e.g., FIFO/directory/device)
    {
      const snap = makeSnapshot('2026-12-27T12:03:01.000Z');
      let unlinkCalled = false;
      const fake = makeFakeHandle({ isFile: false, size: 10 });
      const writer = createFileSnapshotWriter(dir, {
        openFn: (async () => fake.handle) as typeof open,
        unlinkFn: (async () => {
          unlinkCalled = true;
        }) as typeof unlink,
      });
      await assert.rejects(() => writer(snap), /is not a regular file/);
      assert.equal(fake.isClosed(), true);
      assert.equal(unlinkCalled, false);
    }

    // Subcase B: openFn throws EISDIR
    {
      const snap = makeSnapshot('2026-12-27T12:03:02.000Z');
      let unlinkCalled = false;
      const writer = createFileSnapshotWriter(dir, {
        openFn: (async () => {
          const err = new Error('illegal operation on a directory') as NodeJS.ErrnoException;
          err.code = 'EISDIR';
          throw err;
        }) as typeof open,
        unlinkFn: (async () => {
          unlinkCalled = true;
        }) as typeof unlink,
      });
      await assert.rejects(() => writer(snap), /is not a regular file/);
      assert.equal(unlinkCalled, false);
    }

    // Subcase C: handle.stat().isSymbolicLink() === true
    {
      const snap = makeSnapshot('2026-12-27T12:03:03.000Z');
      let unlinkCalled = false;
      const fake = makeFakeHandle({ isFile: false, isSymbolicLink: true, size: 10 });
      const writer = createFileSnapshotWriter(dir, {
        openFn: (async () => fake.handle) as typeof open,
        unlinkFn: (async () => {
          unlinkCalled = true;
        }) as typeof unlink,
      });
      await assert.rejects(() => writer(snap), /must not be a symbolic link/);
      assert.equal(fake.isClosed(), true);
      assert.equal(unlinkCalled, false);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('#5823 bounded verification rejects oversized stat, streaming growth past cap, invalid sizes, and invalid UTF-8', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w182-bounds-'));
  try {
    // Subcase A: handle.stat().size > MAX_SNAPSHOT_FILE_BYTES
    {
      const snap = makeSnapshot('2026-12-27T12:04:01.000Z');
      const fake = makeFakeHandle({ size: MAX_SNAPSHOT_FILE_BYTES + 1 });
      const writer = createFileSnapshotWriter(dir, {
        openFn: (async () => fake.handle) as typeof open,
      });
      await assert.rejects(() => writer(snap), /exceeds maximum allowed size/);
      assert.equal(fake.isClosed(), true);
    }

    // Subcase B: invalid stat sizes (negative, -0, NaN)
    for (const [idx, badSize] of ([-1, -0, Number.NaN] as const).entries()) {
      const snap = makeSnapshot(`2026-12-27T12:04:1${idx}.000Z`);
      const fake = makeFakeHandle({ size: badSize });
      const writer = createFileSnapshotWriter(dir, {
        openFn: (async () => fake.handle) as typeof open,
      });
      await assert.rejects(() => writer(snap), /has invalid file size/);
      assert.equal(fake.isClosed(), true);
    }

    // Subcase C: streaming file grows beyond MAX_SNAPSHOT_FILE_BYTES despite small stat().size
    {
      const snap = makeSnapshot('2026-12-27T12:04:20.000Z');
      let readCalls = 0;
      const fake = makeFakeHandle({
        size: 100,
        readImpl: async (buf, offset, length) => {
          readCalls += 1;
          buf.fill(0x61, offset, offset + length);
          return { bytesRead: length };
        },
      });
      const writer = createFileSnapshotWriter(dir, {
        openFn: (async () => fake.handle) as typeof open,
      });
      await assert.rejects(() => writer(snap), /exceeds maximum allowed size/);
      assert.equal(fake.isClosed(), true);
      // 16 MiB / 64 KiB = 256 chunks, plus 1 byte overflow read -> 257 reads max.
      assert.ok(readCalls <= 258, `expected bounded read iterations, got ${readCalls}`);
    }

    // Subcase D: invalid UTF-8 bytes fail fatally and clean up the corrupted regular file
    {
      const snap = makeSnapshot('2026-12-27T12:04:30.000Z');
      let unlinked = false;
      const fake = makeFakeHandle({
        chunks: [Buffer.from([0xff, 0xfe, 0x80])],
        size: 3,
      });
      const writer = createFileSnapshotWriter(dir, {
        openFn: (async () => fake.handle) as typeof open,
        unlinkFn: (async target => {
          unlinked = true;
          await unlink(target);
        }) as typeof unlink,
      });
      await assert.rejects(() => writer(snap), /invalid UTF-8/);
      assert.equal(fake.isClosed(), true);
      assert.equal(unlinked, true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 2. Pre-write MAX_SNAPSHOT_FILE_BYTES payload cap & unsafe keys              */
/* -------------------------------------------------------------------------- */

test('#5823 rejects serialized snapshot exceeding MAX_SNAPSHOT_FILE_BYTES before mkdir/writeFile', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w182-oversize-'));
  try {
    let mkdirCalled = false;
    let writeCalled = false;
    const hugeSnap = {
      ...makeSnapshot('2026-12-27T12:05:00.000Z'),
      // Exceeds 16 MiB once serialized.
      rows: [
        {
          slug: 'a'.repeat(MAX_SNAPSHOT_FILE_BYTES + 128),
          masterId: 'm1',
          itemId: 'i1',
          masterStatus: 'published',
          itemStatus: 'published',
          provinceCode: null,
          restore: { masterStatus: 'published', provinceCode: null },
        },
      ],
    } as unknown as StatusSnapshot;

    const writer = createFileSnapshotWriter(dir, {
      mkdirFn: (async (...args) => {
        mkdirCalled = true;
        return await mkdir(...args);
      }) as typeof mkdir,
      writeFileFn: (async (...args) => {
        writeCalled = true;
        return await writeFile(...args);
      }) as typeof writeFile,
    });

    await assert.rejects(() => writer(hugeSnap), /exceeds maximum allowed size/);
    assert.equal(mkdirCalled, false, 'must not create directories for oversized snapshot');
    assert.equal(writeCalled, false, 'must not write oversized snapshot to disk');
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('#5823 createFileSnapshotWriter rejects unsafe own keys on deps and snapshot', async () => {
  for (const key of ['constructor', 'prototype'] as const) {
    const badDeps: Record<string, unknown> = {};
    Object.defineProperty(badDeps, key, { value: {}, enumerable: true, configurable: true });
    assert.throws(
      () => createFileSnapshotWriter('purge-backup', badDeps as never),
      /unsafe property key/
    );
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w182-unsafekey-'));
  try {
    const writer = createFileSnapshotWriter(dir);
    for (const key of ['constructor', 'prototype'] as const) {
      const badSnap = { ...makeSnapshot() } as Record<string, unknown>;
      Object.defineProperty(badSnap, key, { value: {}, enumerable: true, configurable: true });
      await assert.rejects(
        () => writer(badSnap as unknown as StatusSnapshot),
        /unsafe property key/
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 3. Strict createdAt validation                                              */
/* -------------------------------------------------------------------------- */

test('#5823 tightens createdAt validation before filename generation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w182-ts-'));
  try {
    const writer = createFileSnapshotWriter(dir);

    const badCreatedAts: ReadonlyArray<{ label: string; value: unknown }> = [
      { label: 'overlong >128 chars', value: `2026-12-27T12:00:00.${'0'.repeat(120)}Z` },
      { label: 'loose prose date', value: 'December 27, 2026' },
      { label: 'date without time', value: '2026-12-27' },
      { label: 'year only', value: '2026' },
      { label: 'leading/trailing spaces', value: ' 2026-12-27T12:00:00.000Z ' },
      { label: 'forward slash', value: '2026-12-27T12:00:00Z/evil' },
      { label: 'backslash', value: '2026-12-27T12:00:00Z\\evil' },
      { label: 'dot-dot traversal', value: '..2026-12-27T12:00:00Z' },
      { label: 'RTL format char', value: '2026-12-27T12:00:00.000Z\u202e' },
      { label: 'control char', value: '2026-12-27T12:00:00.000Z\n' },
      { label: 'lone surrogate', value: '2026-12-27T12:00:00.000Z\uD800' },
      { label: 'unparseable ISO month/day', value: '2026-13-45T99:99:99.000Z' },
      { label: 'missing timezone', value: '2026-12-27T12:00:00.000' },
      { label: 'number value', value: 1700000000000 },
    ];

    for (const tc of badCreatedAts) {
      const snap = { ...makeSnapshot(), createdAt: tc.value };
      await assert.rejects(
        () => writer(snap as unknown as StatusSnapshot),
        /Snapshot createdAt/,
        tc.label
      );
    }

    // Valid ISO timestamps with Z and with numeric timezone offset succeed.
    const f1 = await writer(makeSnapshot('2026-12-27T12:06:01Z'));
    assert.match(path.basename(f1), /^set-master-status-2026-12-27T12-06-01-000Z\.json$/);
    const f2 = await writer(makeSnapshot('2026-12-27T19:06:02.123456+07:00'));
    assert.match(path.basename(f2), /^set-master-status-2026-12-27T12-06-02-123Z\.json$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 4. Guarded cleanup unlinkFn on verification failure                         */
/* -------------------------------------------------------------------------- */

test('#5823 cleanup skips unlinkFn if file becomes a symlink or directory before cleanup', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w182-cleanup-'));
  try {
    // Subcase A: content mismatch happens, and before cleanup the path is replaced by a symlink.
    {
      const decoy = path.join(dir, 'decoy-cleanup.json');
      await writeFile(decoy, '{"keep":true}\n', 'utf8');
      const snap = makeSnapshot('2026-12-27T12:07:01.000Z');
      let unlinkCalled = false;
      const fake = makeFakeHandle({ chunks: [Buffer.from('{"wrong":true}\n')], size: 15 });

      const writer = createFileSnapshotWriter(dir, {
        openFn: (async target => {
          // Swap the written file to a symlink during verification before mismatch triggers cleanup.
          await unlink(target);
          await symlink(decoy, target);
          return fake.handle;
        }) as typeof open,
        unlinkFn: (async target => {
          unlinkCalled = true;
          await unlink(target);
        }) as typeof unlink,
      });

      await assert.rejects(() => writer(snap), /does not read back as written/);
      assert.equal(unlinkCalled, false, 'cleanup must not unlink a path swapped to a symlink');
      assert.equal(await readFile(decoy, 'utf8'), '{"keep":true}\n');
    }

    // Subcase B: content mismatch happens on a still-regular file -> unlinkFn IS called.
    {
      const snap = makeSnapshot('2026-12-27T12:07:02.000Z');
      let unlinkedTarget: string | null = null;
      const fake = makeFakeHandle({ chunks: [Buffer.from('{"wrong":true}\n')], size: 15 });

      const writer = createFileSnapshotWriter(dir, {
        openFn: (async () => fake.handle) as typeof open,
        unlinkFn: (async target => {
          unlinkedTarget = String(target);
          await unlink(target);
        }) as typeof unlink,
      });

      await assert.rejects(() => writer(snap), /does not read back as written/);
      assert.ok(unlinkedTarget !== null, 'expected regular corrupted file to be unlinked');
    }

    // Subcase C: parent realpath diverges before cleanup -> unlinkFn is NOT called.
    {
      const snap = makeSnapshot('2026-12-27T12:07:03.000Z');
      let unlinkCalled = false;
      let opened = false;
      const fake = makeFakeHandle({ chunks: [Buffer.from('{"wrong":true}\n')], size: 15 });

      const writer = createFileSnapshotWriter(dir, {
        openFn: (async () => {
          opened = true;
          return fake.handle;
        }) as typeof open,
        realpathFn: (async target => {
          if (opened) {
            return path.join(dir, 'swapped-parent');
          }
          return await realpath(target);
        }) as typeof realpath,
        unlinkFn: (async () => {
          unlinkCalled = true;
        }) as typeof unlink,
      });

      await assert.rejects(() => writer(snap), /does not read back as written/);
      assert.equal(unlinkCalled, false, 'cleanup must not unlink when parent realpath changed');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 5. snapshotPlainRow rejects own __proto__, constructor, and prototype keys  */
/* -------------------------------------------------------------------------- */

test('#5823 snapshotPlainRow rejects own __proto__, constructor, and prototype keys in PostgREST rows', async () => {
  const buildBadRows = (): ReadonlyArray<{ label: string; row: Record<string, unknown> }> => {
    const base = { id: 'm1', slug: 'hotel-a', status: 'published', item_id: 'i1' };
    const ownProto = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    Object.assign(ownProto, base);

    const ownCtorEnum = { ...base, constructor: { prototype: { polluted: true } } };

    const ownCtorNonEnum = { ...base };
    Object.defineProperty(ownCtorNonEnum, 'constructor', {
      value: { polluted: true },
      enumerable: false,
      configurable: true,
    });

    const ownPrototype = { ...base, prototype: { polluted: true } };

    const nullProtoCtor = Object.assign(Object.create(null) as Record<string, unknown>, base);
    Object.defineProperty(nullProtoCtor, 'constructor', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const nullProtoPrototype = Object.assign(Object.create(null) as Record<string, unknown>, base);
    nullProtoPrototype.prototype = { polluted: true };

    return [
      { label: 'own __proto__', row: ownProto },
      { label: 'enumerable own constructor', row: ownCtorEnum },
      { label: 'non-enumerable own constructor', row: ownCtorNonEnum },
      { label: 'own prototype', row: ownPrototype },
      { label: 'null-proto own constructor', row: nullProtoCtor },
      { label: 'null-proto own prototype', row: nullProtoPrototype },
    ];
  };

  for (const tc of buildBadRows()) {
    // Read path (`readChunked`)
    const readClient = makeClientWithResponder(() => ({
      data: [tc.row],
      error: null,
      status: 200,
    }));
    await assert.rejects(
      () => planStatusChanges(readClient, baseArgs()),
      /Failed to read master_products: PostgREST returned (?:a malformed|an unreadable) row at index 0/,
      `read path: ${tc.label}`
    );

    // Update path (`updateRows`)
    const updateClient = makeClientWithResponder((table, kind) => {
      if (kind === 'update') {
        return { data: [tc.row], error: null, status: 200 };
      }
      if (table === 'master_products') {
        return {
          data: [{ id: 'm1', slug: 'hotel-a', status: 'published', item_id: 'i1' }],
          error: null,
          status: 200,
        };
      }
      if (table === 'items') {
        return { data: [{ id: 'i1', status: 'published' }], error: null, status: 200 };
      }
      return { data: [], error: null, status: 200 };
    });
    const memoryWriter: SnapshotWriter = async () => '/memory/snapshot.json';
    await assert.rejects(
      () => setMasterStatusWith(updateClient, baseArgs({ apply: true, expect: 1 }), memoryWriter),
      /Updating master hotel-a failed: PostgREST returned (?:a malformed|an unreadable) row at index 0/,
      `update path: ${tc.label}`
    );
  }
});
