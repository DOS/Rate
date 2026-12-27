/**
 * DOS/Rate#5875 (Wave 186): hardening tests for `set-free-place-photos.ts`.
 * Covers symlink-safe/bounded snapshot & report file IO (`O_NOFOLLOW | O_NONBLOCK`, `0o600`,
 * `MAX_SNAPSHOT_BYTES`), programmatic `args.revert` / malformed `args` rejection, injectable
 * `options.env` + TOCTOU-safe single-read env validation + custom-env secret redaction without
 * leaking `.cause`, `parsePlacePhotoArgs` bounds/plain-array/token guards, symlink-safe
 * `isDirectExecution`, `import.meta.url`-anchored `loadDotenv`, and `formatErrorMessage` caps.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  mkdtemp,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MAX_CLI_ARGS,
  MAX_SNAPSHOT_BYTES,
  createPlacePhotoSnapshotWriter,
  createSupabasePlacePhotoStore,
  formatErrorMessage,
  isDirectExecution,
  loadDotenv,
  parsePlacePhotoArgs,
  readPlacePhotoSnapshotFile,
  redactSecrets,
  resolveDotenvPaths,
  runPlacePhotoRevert,
  runPlacePhotos,
  setFreePlacePhotos,
  writePlacePhotoReportFile,
  type PlacePhotoArgs,
  type PlacePhotoReportRow,
  type PlacePhotoSnapshot,
  type PlacePhotoStore,
  type PlacePhotoWrite,
} from '../jobs/set-free-place-photos.js';
import type { RateSupabaseClient } from '../types.js';

function makeWrite(overrides: Partial<PlacePhotoWrite> = {}): PlacePhotoWrite {
  const photoUrl = overrides.photoUrl ?? 'https://rexhotelsaigon.com/media/facade.jpg';
  return {
    masterId: 'm1',
    itemId: 'item-m1',
    slug: 'rex-hotel',
    modelKey: 'place:rex-hotel:standard',
    name: 'Rex Hotel Saigon',
    categorySlug: 'hotels',
    photoUrl,
    source: 'official_og_image',
    imageSource: {
      kind: 'free_place_photo',
      url: photoUrl,
      via: 'official_og_image',
      picked_at: '2026-12-27T00:00:00.000Z',
    },
    previous: {
      master: {
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-26T00:00:00.000Z',
      },
      item: { images: [], thumbnail: null },
    },
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PlacePhotoSnapshot> = {}): PlacePhotoSnapshot {
  return {
    version: 1,
    createdAt: '2026-12-27T12:00:00.000Z',
    writes: [makeWrite()],
    ...overrides,
  };
}

function makeReportRow(overrides: Partial<PlacePhotoReportRow> = {}): PlacePhotoReportRow {
  return {
    slug: 'rex-hotel',
    modelKey: 'place:rex-hotel:standard',
    name: 'Rex Hotel Saigon',
    categorySlug: 'hotels',
    website: 'https://rexhotelsaigon.com',
    outcome: 'no-photo',
    rejected: [],
    ...overrides,
  };
}

function makeNoopStore(onCall?: (method: string) => void): PlacePhotoStore {
  return {
    async listPlaces() {
      onCall?.('listPlaces');
      return [];
    },
    async listItems() {
      onCall?.('listItems');
      return new Map();
    },
    async writePhoto() {
      onCall?.('writePhoto');
      return { master: 0, item: 0 };
    },
    async restorePhoto() {
      onCall?.('restorePhoto');
      return { master: 0, item: 0 };
    },
  };
}

function makeFakeSupabaseClient(onQuery?: (table: string) => unknown): RateSupabaseClient {
  const client = {
    from(table: string) {
      const chain: Record<string, unknown> = {};
      for (const name of ['select', 'eq', 'is', 'in', 'order', 'range']) {
        chain[name] = () => chain;
      }
      chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        try {
          resolve(onQuery ? onQuery(table) : { data: [], error: null, status: 200 });
        } catch (err) {
          reject?.(err);
        }
      };
      return chain;
    },
  };
  return client as unknown as RateSupabaseClient;
}

test('#5875 createPlacePhotoSnapshotWriter enforces 0o600 permissions, O_NOFOLLOW | O_NONBLOCK open flags, symlink/FIFO rejection, and size cap', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5875-snap-'));
  try {
    // 1. Valid write: 0o600 permissions and O_NOFOLLOW | O_NONBLOCK flags on write & read-back
    const snapDir = path.join(tmpRoot, 'valid-snaps');
    const seenOpens: Array<{ flags: number; mode: number | undefined }> = [];
    const writer = createPlacePhotoSnapshotWriter(snapDir, {
      openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
        seenOpens.push({ flags: typeof flags === 'number' ? flags : 0, mode });
        return open(filePath, flags, mode);
      }) as typeof open,
    });
    const snap = makeSnapshot();
    const writtenPath = await writer(snap);
    assert.equal(path.dirname(writtenPath), path.resolve(snapDir));
    assert.equal(
      seenOpens.length,
      2,
      'expected exclusive open for write + O_RDONLY open for read-back'
    );

    const expectedNoFollow = fsConstants.O_NOFOLLOW ?? 0;
    const expectedNonBlock = fsConstants.O_NONBLOCK ?? 0;
    assert.equal(
      (seenOpens[0]!.flags & (fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL)) !==
        0,
      true
    );
    assert.equal(seenOpens[0]!.flags & expectedNoFollow, expectedNoFollow);
    assert.equal(seenOpens[0]!.flags & expectedNonBlock, expectedNonBlock);
    assert.equal(seenOpens[0]!.mode, 0o600);

    assert.equal(seenOpens[1]!.flags & expectedNoFollow, expectedNoFollow);
    assert.equal(seenOpens[1]!.flags & expectedNonBlock, expectedNonBlock);

    if (process.platform !== 'win32') {
      const st = await stat(writtenPath);
      assert.equal(st.mode & 0o777, 0o600, 'snapshot file must have 0o600 permissions');
    }

    // 2. Rejects symlinked snapshot directory and symlinked parent directory
    const realTargetDir = path.join(tmpRoot, 'real-dir');
    await mkdir(realTargetDir, { recursive: true });
    const symlinkDir = path.join(tmpRoot, 'symlink-dir');
    await symlink(realTargetDir, symlinkDir);

    await assert.rejects(() => createPlacePhotoSnapshotWriter(symlinkDir)(snap), /symbolic link/i);
    await assert.rejects(
      () => createPlacePhotoSnapshotWriter(path.join(symlinkDir, 'child'))(snap),
      /symbolic link/i
    );

    // 3. Rejects pre-existing symlinked snapshot target (both dangling and pointing to a file)
    const targetDir = path.join(tmpRoot, 'target-symlink-dir');
    await mkdir(targetDir, { recursive: true });
    const snapFilename = 'set-free-place-photos-2026-12-27T12-00-00-000Z.json';
    const decoyFile = path.join(tmpRoot, 'decoy.json');
    await writeFile(decoyFile, 'decoy', 'utf8');
    await symlink(decoyFile, path.join(targetDir, snapFilename));

    await assert.rejects(() => createPlacePhotoSnapshotWriter(targetDir)(snap), /symbolic link/i);
    assert.equal(await readFile(decoyFile, 'utf8'), 'decoy', 'symlink target must stay untouched');

    // 4. Rejects pre-existing FIFO target without blocking (POSIX)
    if (process.platform !== 'win32') {
      const fifoDir = path.join(tmpRoot, 'fifo-write-dir');
      await mkdir(fifoDir, { recursive: true });
      const fifoPath = path.join(fifoDir, snapFilename);
      execFileSync('mkfifo', [fifoPath]);
      await assert.rejects(
        () => createPlacePhotoSnapshotWriter(fifoDir)(snap),
        /not a regular file/i
      );
    }

    // 5. Rejects oversized snapshot (> MAX_SNAPSHOT_BYTES) before any filesystem write
    const oversizedDir = path.join(tmpRoot, 'oversized-dir');
    const hugeName = 'x'.repeat(MAX_SNAPSHOT_BYTES + 1024);
    await assert.rejects(
      () =>
        createPlacePhotoSnapshotWriter(oversizedDir)(
          makeSnapshot({ writes: [makeWrite({ name: hugeName })] })
        ),
      /exceeds maximum allowed size/i
    );

    // 6. Rejects read-back mismatch and cleans up corrupted regular file
    const corruptDir = path.join(tmpRoot, 'corrupt-dir');
    let openCount = 0;
    const corruptWriter = createPlacePhotoSnapshotWriter(corruptDir, {
      openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
        openCount += 1;
        if (openCount === 1) {
          return open(filePath, flags, mode);
        }
        // Return a fake handle returning mismatched text on read-back
        let served = false;
        const fakeBuf = Buffer.from('{"corrupted":true}\n', 'utf8');
        return {
          async stat() {
            return { isFile: () => true, isSymbolicLink: () => false, size: fakeBuf.length };
          },
          async read(buf: Buffer, offset: number, length: number) {
            if (served) return { bytesRead: 0, buffer: buf };
            served = true;
            const n = fakeBuf.copy(buf, offset, 0, Math.min(length, fakeBuf.length));
            return { bytesRead: n, buffer: buf };
          },
          async close() {},
        } as unknown as Awaited<ReturnType<typeof open>>;
      }) as typeof open,
    });
    await assert.rejects(() => corruptWriter(snap), /does not read back as written/i);
    await assert.rejects(() => stat(path.join(corruptDir, snapFilename)), { code: 'ENOENT' });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5875 readPlacePhotoSnapshotFile rejects symlinks, symlinked parents, FIFOs/devices, and oversized files (both stat and streaming)', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5875-read-'));
  try {
    const snap = makeSnapshot();
    const snapDir = path.join(tmpRoot, 'snaps');
    const writtenPath = await createPlacePhotoSnapshotWriter(snapDir)(snap);

    // 1. Valid snapshot reads cleanly
    const loaded = await readPlacePhotoSnapshotFile(writtenPath);
    assert.equal(loaded.createdAt, snap.createdAt);
    assert.equal(loaded.writes.length, 1);
    assert.equal(loaded.writes[0]!.masterId, 'm1');

    // 2. Rejects symlinked snapshot file
    const symSnap = path.join(tmpRoot, 'sym-snap.json');
    await symlink(writtenPath, symSnap);
    await assert.rejects(() => readPlacePhotoSnapshotFile(symSnap), /symbolic link/i);

    // 3. Rejects symlinked parent directory
    const symDir = path.join(tmpRoot, 'sym-parent');
    await symlink(snapDir, symDir);
    await assert.rejects(
      () => readPlacePhotoSnapshotFile(path.join(symDir, path.basename(writtenPath))),
      /symbolic link/i
    );

    // 4. Rejects directory target
    await assert.rejects(() => readPlacePhotoSnapshotFile(snapDir), /not a regular file/i);

    // 5. Rejects real FIFO immediately without hanging (POSIX)
    if (process.platform !== 'win32') {
      const fifoPath = path.join(tmpRoot, 'snap.fifo');
      execFileSync('mkfifo', [fifoPath]);
      await assert.rejects(() => readPlacePhotoSnapshotFile(fifoPath), /not a regular file/i);
    }

    // 6. Rejects non-regular fstat (e.g. device/FIFO swap after lstat) and verifies O_NOFOLLOW | O_NONBLOCK flags
    let capturedFlags = 0;
    await assert.rejects(
      () =>
        readPlacePhotoSnapshotFile(writtenPath, {
          openFn: (async (_p: Parameters<typeof open>[0], flags?: number) => {
            capturedFlags = typeof flags === 'number' ? flags : 0;
            return {
              async stat() {
                return { isFile: () => false, isSymbolicLink: () => false, size: 10 };
              },
              async read() {
                return { bytesRead: 0, buffer: Buffer.alloc(0) };
              },
              async close() {},
            } as unknown as Awaited<ReturnType<typeof open>>;
          }) as typeof open,
        }),
      /not a regular file/i
    );
    const expectedNoFollow = fsConstants.O_NOFOLLOW ?? 0;
    const expectedNonBlock = fsConstants.O_NONBLOCK ?? 0;
    assert.equal(capturedFlags & expectedNoFollow, expectedNoFollow);
    assert.equal(capturedFlags & expectedNonBlock, expectedNonBlock);

    // 7. Rejects oversized snapshot via lstat/fstat size (> MAX_SNAPSHOT_BYTES)
    const resolvedWritten = path.resolve(writtenPath);
    await assert.rejects(
      () =>
        readPlacePhotoSnapshotFile(writtenPath, {
          lstatFn: (async (p: Parameters<typeof lstat>[0]) => {
            if (String(p) !== resolvedWritten) return lstat(p);
            return {
              isSymbolicLink: () => false,
              isFile: () => true,
              isDirectory: () => false,
              size: MAX_SNAPSHOT_BYTES + 1,
            } as unknown as Awaited<ReturnType<typeof lstat>>;
          }) as typeof lstat,
        }),
      /exceeds maximum allowed size/i
    );

    // 8. Rejects oversized snapshot via bounded chunked read even when fstat reports small size
    let closeCalled = false;
    await assert.rejects(
      () =>
        readPlacePhotoSnapshotFile(writtenPath, {
          openFn: (async () =>
            ({
              async stat() {
                return { isFile: () => true, isSymbolicLink: () => false, size: 16 };
              },
              async read(buf: Buffer, offset: number, length: number) {
                buf.fill(0x61, offset, offset + length);
                return { bytesRead: length, buffer: buf };
              },
              async close() {
                closeCalled = true;
              },
            }) as unknown as Awaited<ReturnType<typeof open>>) as typeof open,
        }),
      /exceeds maximum allowed size/i
    );
    assert.equal(closeCalled, true, 'file handle must be closed after oversized streaming read');

    // 9. Rejects JSON-escaped lone UTF-16 surrogates in snapshot file
    const lonePath = path.join(tmpRoot, 'lone-surrogate.json');
    await writeFile(
      lonePath,
      '{"version":1,"createdAt":"2026-12-27T12:00:00.000Z","writes":[],"bad":"\\uD800"}\n',
      'utf8'
    );
    await assert.rejects(() => readPlacePhotoSnapshotFile(lonePath), /lone UTF-16 surrogates/i);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5875 writePlacePhotoReportFile enforces 0o600 permissions, O_NOFOLLOW | O_NONBLOCK, symlink/FIFO/overwrite rejection, and size cap', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5875-report-'));
  try {
    const reports = [makeReportRow()];

    // 1. Valid report write with 0o600 permissions and O_NOFOLLOW | O_NONBLOCK flags
    const reportPath = path.join(tmpRoot, 'reports', 'places.json');
    let capturedFlags = 0;
    let capturedMode: number | undefined;
    const writtenPath = await writePlacePhotoReportFile(reportPath, reports, {
      openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
        capturedFlags = typeof flags === 'number' ? flags : 0;
        capturedMode = mode;
        return open(filePath, flags, mode);
      }) as typeof open,
    });
    assert.equal(writtenPath, path.resolve(reportPath));
    const expectedNoFollow = fsConstants.O_NOFOLLOW ?? 0;
    const expectedNonBlock = fsConstants.O_NONBLOCK ?? 0;
    assert.equal(capturedFlags & expectedNoFollow, expectedNoFollow);
    assert.equal(capturedFlags & expectedNonBlock, expectedNonBlock);
    assert.equal(capturedMode, 0o600);

    if (process.platform !== 'win32') {
      const st = await stat(writtenPath);
      assert.equal(st.mode & 0o777, 0o600, 'report file must have 0o600 permissions');
    }
    const parsedBack = JSON.parse(await readFile(writtenPath, 'utf8')) as PlacePhotoReportRow[];
    assert.equal(parsedBack.length, 1);
    assert.equal(parsedBack[0]!.slug, 'rex-hotel');

    // 2. Refuses overwrite of existing file (O_EXCL)
    await assert.rejects(() => writePlacePhotoReportFile(reportPath, reports), { code: 'EEXIST' });

    // 3. Rejects symlinked parent directory
    const realDir = path.join(tmpRoot, 'real-reports');
    await mkdir(realDir, { recursive: true });
    const symDir = path.join(tmpRoot, 'sym-reports');
    await symlink(realDir, symDir);
    await assert.rejects(
      () => writePlacePhotoReportFile(path.join(symDir, 'out.json'), reports),
      /symbolic link/i
    );

    // 4. Rejects symlinked target file (both live and dangling)
    const decoy = path.join(tmpRoot, 'decoy-report.json');
    await writeFile(decoy, 'do-not-overwrite', 'utf8');
    const symTarget = path.join(tmpRoot, 'live-link.json');
    await symlink(decoy, symTarget);
    await assert.rejects(() => writePlacePhotoReportFile(symTarget, reports), /symbolic link/i);
    assert.equal(await readFile(decoy, 'utf8'), 'do-not-overwrite');

    const danglingLink = path.join(tmpRoot, 'dangling-link.json');
    await symlink(path.join(tmpRoot, 'does-not-exist.json'), danglingLink);
    await assert.rejects(() => writePlacePhotoReportFile(danglingLink, reports), /symbolic link/i);

    // 5. Rejects FIFO target without blocking (POSIX)
    if (process.platform !== 'win32') {
      const fifoTarget = path.join(tmpRoot, 'report.fifo');
      execFileSync('mkfifo', [fifoTarget]);
      await assert.rejects(
        () => writePlacePhotoReportFile(fifoTarget, reports),
        /not a regular file/i
      );
    }

    // 6. Rejects oversized report (> MAX_SNAPSHOT_BYTES) and trailing-slash directory paths
    await assert.rejects(
      () =>
        writePlacePhotoReportFile(path.join(tmpRoot, 'huge.json'), [
          makeReportRow({ name: 'a'.repeat(MAX_SNAPSHOT_BYTES + 1024) }),
        ]),
      /exceeds maximum allowed size/i
    );
    await assert.rejects(
      () => writePlacePhotoReportFile(`${path.join(tmpRoot, 'trailing-dir')}/`, reports),
      /must point to a file path/i
    );

    // 7. Cleans up partial report file if handle.write fails after O_CREAT | O_EXCL
    const partialPath = path.join(tmpRoot, 'partial-report.json');
    await assert.rejects(
      () =>
        writePlacePhotoReportFile(partialPath, reports, {
          openFn: (async (fp: Parameters<typeof open>[0], flags?: number, mode?: number) => {
            const realHandle = await open(fp, flags, mode);
            return {
              stat: () => realHandle.stat(),
              async write() {
                throw new Error('simulated ENOSPC');
              },
              close: () => realHandle.close(),
            } as unknown as Awaited<ReturnType<typeof open>>;
          }) as typeof open,
        }),
      /simulated ENOSPC/
    );
    await assert.rejects(() => stat(partialPath), { code: 'ENOENT' });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5875 runPlacePhotos and setFreePlacePhotos reject args.revert and non-plain/malformed args fail-closed before store or env access', async () => {
  const storeCalls: string[] = [];
  const store = makeNoopStore(m => storeCalls.push(m));
  let clientCalls = 0;

  const baseDeps = {
    resolvePhoto: async () => ({ photo: null, rejected: [], candidates: 0 }),
  };

  class CustomArgs {
    apply = false;
  }

  const badArgsCases: ReadonlyArray<{ label: string; args: unknown; pattern: RegExp }> = [
    {
      label: 'revert path (dry run)',
      args: { apply: false, revert: '/tmp/snap.json' },
      pattern: /does not run --revert/,
    },
    {
      label: 'revert path (apply)',
      args: { apply: true, expect: 1, revert: '/tmp/snap.json' },
      pattern: /does not run --revert/,
    },
    {
      label: 'empty revert string',
      args: { apply: false, revert: '' },
      pattern: /does not run --revert/,
    },
    {
      label: 'null revert',
      args: { apply: false, revert: null },
      pattern: /does not run --revert/,
    },
    {
      label: 'throwing revert getter',
      args: Object.defineProperty({ apply: false }, 'revert', {
        enumerable: true,
        get() {
          throw new Error('BOOM');
        },
      }),
      pattern: /unreadable args\.revert/,
    },
    {
      label: 'null args',
      args: null,
      pattern: /plain args object/,
    },
    {
      label: 'array args',
      args: [],
      pattern: /plain args object/,
    },
    {
      label: 'Date args',
      args: new Date(),
      pattern: /plain args object/,
    },
    {
      label: 'class instance args',
      args: new CustomArgs(),
      pattern: /plain args object/,
    },
    {
      label: 'inherited prototype args',
      args: Object.create({ apply: false }),
      pattern: /plain args object/,
    },
    {
      label: 'own __proto__ key',
      args: JSON.parse('{"apply":false,"__proto__":{"polluted":true}}'),
      pattern: /plain args object/,
    },
    {
      label: 'non-boolean apply',
      args: { apply: 'true', expect: 1 },
      pattern: /args\.apply to be a boolean/,
    },
    {
      label: 'float expect',
      args: { apply: true, expect: 1.5 },
      pattern: /non-negative safe integer/,
    },
    {
      label: 'NaN expect',
      args: { apply: true, expect: Number.NaN },
      pattern: /non-negative safe integer/,
    },
    {
      label: 'Infinity expect',
      args: { apply: true, expect: Number.POSITIVE_INFINITY },
      pattern: /non-negative safe integer/,
    },
    {
      label: 'negative expect',
      args: { apply: true, expect: -1 },
      pattern: /non-negative safe integer/,
    },
    {
      label: 'negative zero expect',
      args: { apply: true, expect: -0 },
      pattern: /non-negative safe integer/,
    },
    {
      label: 'unsafe integer expect',
      args: { apply: true, expect: Number.MAX_SAFE_INTEGER + 1 },
      pattern: /non-negative safe integer/,
    },
    {
      label: 'expect without apply',
      args: { apply: false, expect: 1 },
      pattern: /only goes with args\.apply/,
    },
    {
      label: 'apply without expect',
      args: { apply: true },
      pattern: /apply needs expect/,
    },
    {
      label: 'bad limit (0)',
      args: { apply: false, limit: 0 },
      pattern: /positive safe integer/,
    },
    {
      label: 'sparse only array',
      args: { apply: false, only: new Array<string>(2) },
      pattern: /sparse holes/,
    },
    {
      label: 'snapshotDir without apply',
      args: { apply: false, snapshotDir: 'purge-backup' },
      pattern: /only goes with args\.apply/,
    },
    {
      label: 'reportJson with apply',
      args: { apply: true, expect: 0, reportJson: 'out.json' },
      pattern: /only goes with a dry run/,
    },
  ];

  for (const tc of badArgsCases) {
    await assert.rejects(
      () => runPlacePhotos(store, tc.args as PlacePhotoArgs, baseDeps),
      tc.pattern,
      `runPlacePhotos should reject ${tc.label}`
    );
    await assert.rejects(
      () =>
        setFreePlacePhotos(tc.args as PlacePhotoArgs, {
          env: {
            SUPABASE_URL: 'https://demo.supabase.co',
            SUPABASE_SECRET_KEY: 'custom-secret-token-123456',
          },
          createClient: async () => {
            clientCalls += 1;
            return makeFakeSupabaseClient();
          },
        }),
      tc.pattern,
      `setFreePlacePhotos should reject ${tc.label}`
    );
  }

  assert.equal(storeCalls.length, 0, 'store must never be called on rejected args');
  assert.equal(clientCalls, 0, 'createClient must never be called on rejected args');

  // runPlacePhotoRevert also rejects non-plain args, non-safe-integer expect, dry-run expect, incompatible filter flags, and malformed snapshots
  const snap = makeSnapshot();
  await assert.rejects(
    () => runPlacePhotoRevert(store, snap, null as unknown as PlacePhotoArgs),
    /plain args object/
  );
  await assert.rejects(
    () => runPlacePhotoRevert(store, snap, { apply: true, expect: 1.5 }),
    /non-negative safe integer/
  );
  await assert.rejects(
    () => runPlacePhotoRevert(store, snap, { apply: true, expect: -0 }),
    /non-negative safe integer/
  );
  await assert.rejects(
    () => runPlacePhotoRevert(store, snap, { apply: false, expect: 1 }),
    /args\.expect only goes with args\.apply/
  );
  for (const [field, val] of [
    ['category', 'hotels'],
    ['limit', 1],
    ['only', ['rex-hotel']],
    ['snapshotDir', 'purge-backup'],
    ['reportJson', 'out.json'],
  ] as const) {
    await assert.rejects(
      () =>
        runPlacePhotoRevert(store, snap, {
          apply: true,
          expect: 1,
          [field]: val,
        } as PlacePhotoArgs),
      new RegExp(`does not accept args\\.${field}`)
    );
  }
  await assert.rejects(
    () => runPlacePhotoRevert(store, null as unknown as PlacePhotoSnapshot, { apply: false }),
    /not a place-photo snapshot/
  );
  assert.equal(storeCalls.length, 0, 'store must never be called on rejected revert args/snapshot');
});

test('#5875 setFreePlacePhotos supports injectable env + createClient, TOCTOU single-read env validation, and custom-env secret redaction without raw .cause', async () => {
  // 1. TOCTOU-safe single-read env validation (each key read strictly once)
  let urlReads = 0;
  let secretReads = 0;
  const toctouEnv: Record<string, string | undefined> = {};
  Object.defineProperty(toctouEnv, 'SUPABASE_URL', {
    enumerable: true,
    configurable: true,
    get() {
      urlReads += 1;
      if (urlReads > 1) throw new Error('TOCTOU: SUPABASE_URL read twice');
      return 'https://demo.supabase.co';
    },
  });
  Object.defineProperty(toctouEnv, 'SUPABASE_SECRET_KEY', {
    enumerable: true,
    configurable: true,
    get() {
      secretReads += 1;
      if (secretReads > 1) throw new Error('TOCTOU: SUPABASE_SECRET_KEY read twice');
      return 'custom-unique-secret-value-987654';
    },
  });

  let receivedEnv: Record<string, string | undefined> | undefined;
  const okResult = await setFreePlacePhotos(
    { apply: false },
    {
      env: toctouEnv,
      createClient: async env => {
        receivedEnv = env;
        return makeFakeSupabaseClient();
      },
    }
  );
  assert.equal(okResult.dryRun, true);
  assert.equal(okResult.plan.totalPlaces, 0);
  assert.equal(urlReads, 1, 'SUPABASE_URL must be read exactly once');
  assert.equal(secretReads, 1, 'SUPABASE_SECRET_KEY must be read exactly once');
  assert.equal(receivedEnv?.SUPABASE_URL, 'https://demo.supabase.co');
  assert.equal(receivedEnv?.SUPABASE_SECRET_KEY, 'custom-unique-secret-value-987654');

  // 2. Redacts custom-env secret + built-in patterns on createClient failure AND omits raw .cause
  const customSecret = 'my-nonstandard-vault-token-424242';
  const customServiceRole = 'extra-service-role-secret-777888';
  const jwtToken = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.secretSignatureValue';
  await assert.rejects(
    () =>
      setFreePlacePhotos(
        { apply: false },
        {
          env: {
            SUPABASE_URL: 'https://demo.supabase.co',
            SUPABASE_SECRET_KEY: customSecret,
            SUPABASE_SERVICE_ROLE_KEY: customServiceRole,
          },
          createClient: async () => {
            throw new Error(
              `auth rejected key=${customSecret} alt=${customServiceRole} Bearer ${jwtToken} https://admin:dbpass@db.example.com/path?apikey=inlineSecret`
            );
          },
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.equal('cause' in err && err.cause !== undefined, false, 'must not leak raw .cause');
      assert.doesNotMatch(err.message, new RegExp(customSecret));
      assert.doesNotMatch(err.message, new RegExp(customServiceRole));
      assert.doesNotMatch(err.message, /secretSignatureValue/);
      assert.doesNotMatch(err.message, /dbpass/);
      assert.doesNotMatch(err.message, /inlineSecret/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );

  // 3. Redacts custom-env secret on store/run failure AND omits raw .cause (with single-read getter)
  let runSecretReads = 0;
  const runErrorEnv: Record<string, string | undefined> = {
    SUPABASE_URL: 'https://demo.supabase.co',
  };
  Object.defineProperty(runErrorEnv, 'SUPABASE_SECRET_KEY', {
    enumerable: true,
    configurable: true,
    get() {
      runSecretReads += 1;
      if (runSecretReads > 1) throw new Error('TOCTOU on error path');
      return 'run-phase-custom-secret-555999';
    },
  });
  await assert.rejects(
    () =>
      setFreePlacePhotos(
        { apply: false },
        {
          env: runErrorEnv,
          createClient: async () =>
            makeFakeSupabaseClient(() => ({
              data: null,
              error: { message: 'db failed with run-phase-custom-secret-555999' },
              status: 500,
            })),
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.equal('cause' in err && err.cause !== undefined, false, 'must not leak raw .cause');
      assert.doesNotMatch(err.message, /run-phase-custom-secret-555999/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );
  assert.equal(runSecretReads, 1, 'SUPABASE_SECRET_KEY must still be read only once on error');

  // 4. Rejects missing env, malformed URLs, non-plain options/env, control chars, and non-ASCII secrets
  await assert.rejects(
    () => setFreePlacePhotos({ apply: false }, { env: {} }),
    /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
  );
  await assert.rejects(
    () =>
      setFreePlacePhotos(
        { apply: false },
        {
          env: {
            SUPABASE_URL: 'https://user:pass@demo.supabase.co',
            SUPABASE_SECRET_KEY: 'custom-secret-token-123456',
          },
        }
      ),
    /embedded credentials/i
  );
  await assert.rejects(
    () =>
      setFreePlacePhotos(
        { apply: false },
        {
          env: {
            SUPABASE_URL: 'https://demo.supabase.co',
            SUPABASE_SECRET_KEY: 'bad\u0000secret',
          },
        }
      ),
    /SUPABASE_SECRET_KEY.*invalid/i
  );
  await assert.rejects(
    () =>
      setFreePlacePhotos(
        { apply: false },
        { env: new Map() as unknown as Record<string, string | undefined> }
      ),
    /Environment must be a plain object/
  );
  await assert.rejects(
    () =>
      setFreePlacePhotos({ apply: false }, 'bad' as unknown as { env?: Record<string, string> }),
    /options must be a plain object/
  );
});

test('#5875 parsePlacePhotoArgs enforces MAX_CLI_ARGS, plain-array/own-element/string guards, and control-char/lone-surrogate rejection on all tokens', () => {
  // 1. Exceeding MAX_CLI_ARGS
  const tooMany = Array.from({ length: MAX_CLI_ARGS + 1 }, () => '--apply');
  assert.throws(() => parsePlacePhotoArgs(tooMany), /allowed length bounds/);

  // 2. Non-plain arrays
  class SubArray extends Array<string> {}
  const sub = new SubArray('--apply');
  assert.throws(() => parsePlacePhotoArgs(sub), /must be an array/);
  assert.throws(() => parsePlacePhotoArgs(null as unknown as string[]), /must be an array/);
  assert.throws(
    () => parsePlacePhotoArgs({ length: 0 } as unknown as string[]),
    /must be an array/
  );

  // 3. Sparse array & non-enumerable element & write-only accessor & throwing getter
  const sparse = new Array<string>(2);
  sparse[1] = '--apply';
  assert.throws(() => parsePlacePhotoArgs(sparse), /sparse holes/);

  const nonEnum: string[] = [];
  Object.defineProperty(nonEnum, 0, { value: '--apply', enumerable: false, configurable: true });
  nonEnum.length = 1;
  assert.throws(() => parsePlacePhotoArgs(nonEnum), /non-enumerable/);

  const writeOnly: string[] = [];
  Object.defineProperty(writeOnly, 0, {
    set() {},
    enumerable: true,
    configurable: true,
  });
  assert.throws(() => parsePlacePhotoArgs(writeOnly), /write-only accessor/);

  const throwingGetter: string[] = [];
  Object.defineProperty(throwingGetter, 0, {
    get() {
      throw new Error('BOOM');
    },
    enumerable: true,
    configurable: true,
  });
  assert.throws(() => parsePlacePhotoArgs(throwingGetter), /could not be read/);

  // 4. Non-string elements
  for (const bad of [123, null, undefined, {}, Symbol('x')]) {
    assert.throws(() => parsePlacePhotoArgs([bad as unknown as string]), /must be a string/);
  }

  // 5. Control chars and raw UTF-16 lone surrogates on flag tokens and value tokens
  for (const badToken of [
    '--apply\x00',
    '--apply\n',
    '--apply\uD800',
    '--apply\uDC00',
    'flag\x1b[31m',
  ]) {
    assert.throws(() => parsePlacePhotoArgs([badToken]), /invalid characters|length bounds/);
  }
  for (const badVal of ['hotels\x00', 'hotels\n', 'hotels\uD800', 'hotels\uDC00']) {
    assert.throws(
      () => parsePlacePhotoArgs(['--category', badVal]),
      /control character or lone surrogate/
    );
  }
});

test('#5875 isDirectExecution handles symlinks, relative paths, and rejects malformed argv/metaUrl safely', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5875-entry-'));
  try {
    const scriptPath = path.join(tmpRoot, 'entry.ts');
    const otherPath = path.join(tmpRoot, 'other.ts');
    const linkPath = path.join(tmpRoot, 'entry-link.ts');
    const danglingLink = path.join(tmpRoot, 'dangling-link.ts');
    await writeFile(scriptPath, 'export {};\n', 'utf8');
    await writeFile(otherPath, 'export {};\n', 'utf8');
    await symlink(scriptPath, linkPath);
    await symlink(path.join(tmpRoot, 'missing.ts'), danglingLink);

    const metaUrl = pathToFileURL(scriptPath).href;
    const relScript = path.relative(process.cwd(), scriptPath);

    assert.equal(isDirectExecution(['node', scriptPath], metaUrl), true);
    assert.equal(isDirectExecution(['node', relScript], metaUrl), true);
    assert.equal(isDirectExecution(['node', linkPath], metaUrl), true);
    assert.equal(isDirectExecution(['node', otherPath], metaUrl), false);
    assert.equal(isDirectExecution(['node', danglingLink], metaUrl), false);
    assert.equal(isDirectExecution(['node', path.join(tmpRoot, 'missing.ts')], metaUrl), false);

    // Malformed argv & metaUrl fail closed (false, never throw)
    assert.equal(isDirectExecution(null, metaUrl), false);
    assert.equal(isDirectExecution([], metaUrl), false);
    assert.equal(isDirectExecution(['node'], metaUrl), false);
    assert.equal(isDirectExecution(['node', `${scriptPath}\x00`], metaUrl), false);
    assert.equal(isDirectExecution(['node', `${scriptPath}\uD800`], metaUrl), false);
    assert.equal(isDirectExecution(['node', 'x'.repeat(2048)], metaUrl), false);
    assert.equal(isDirectExecution(['node', scriptPath], 'https://example.com/a.ts'), false);
    assert.equal(isDirectExecution(['node', scriptPath], `${metaUrl}\uD800`), false);

    const sparseArgv = new Array<string>(2);
    assert.equal(isDirectExecution(sparseArgv, metaUrl), false);

    const throwingArgv: string[] = ['node'];
    Object.defineProperty(throwingArgv, 1, {
      enumerable: true,
      get() {
        throw new Error('BOOM');
      },
    });
    assert.equal(isDirectExecution(throwingArgv, metaUrl), false);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5875 loadDotenv anchors paths to import.meta.url, formatErrorMessage enforces 500-char UTF-16 safe cap + secret redaction, and source has zero Unicode dashes', async () => {
  // 1. import.meta.url-anchored loadDotenv
  const fakeModuleUrl = pathToFileURL(
    '/repo/apps/importer/src/shopee/jobs/set-free-place-photos.ts'
  ).href;
  const resolved = resolveDotenvPaths(fakeModuleUrl);
  assert.deepEqual(resolved, ['/repo/apps/importer/.env', '/repo/.env']);
  assert.deepEqual(resolveDotenvPaths('https://not-a-file-url'), []);

  const loadedPaths: string[] = [];
  loadDotenv(opts => {
    if (opts?.path) loadedPaths.push(opts.path);
    throw new Error('ignored dotenv error');
  }, fakeModuleUrl);
  assert.deepEqual(loadedPaths, ['/repo/apps/importer/.env', '/repo/.env']);

  // 2. formatErrorMessage redacts secrets and caps at 500 UTF-16 units without splitting surrogate pairs
  const customEnv = { SUPABASE_SECRET_KEY: 'custom-env-secret-abcdef' };
  const redacted = formatErrorMessage(
    new Error('failed with custom-env-secret-abcdef and sb_secret_testtoken123'),
    customEnv
  );
  assert.doesNotMatch(redacted, /custom-env-secret-abcdef/);
  assert.doesNotMatch(redacted, /sb_secret_testtoken123/);
  assert.match(redacted, /\[REDACTED\]/);

  // 499 ASCII chars + 2-unit emoji (\uD83D\uDE80) -> must not split surrogate pair at index 500
  const boundaryInput = `${'a'.repeat(499)}\uD83D\uDE80trailing`;
  const capped = formatErrorMessage(boundaryInput, {});
  assert.equal(capped.length, 499);
  assert.equal(capped, 'a'.repeat(499));
  assert.equal(redactSecrets('bad\uD800lone\uDC00text'), 'badlonetext');
  // Whitespace-only env value must not redact benign spaces
  assert.equal(
    formatErrorMessage('hello      world', { SUPABASE_SECRET_KEY: '      ' }),
    'hello      world'
  );

  // 3. Zero Unicode em/en-dashes and process.exitCode = 1 (not process.exit(1)) in source file
  const jobSourcePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../jobs/set-free-place-photos.ts'
  );
  const src = await readFile(jobSourcePath, 'utf8');
  assert.equal(/[\u2013\u2014]/.test(src), false, 'source must contain zero Unicode en/em-dashes');
  assert.match(src, /process\.exitCode\s*=\s*1;/);
  assert.doesNotMatch(src, /process\.exit\s*\(\s*1\s*\)/);
});

test('#5893 P1: injected options.env credential straddling the 500-char boundary is 100% redacted with zero prefix leakage', async () => {
  const secret = 'ZQX9_STRADDLE_SECRET_TOKEN_884210';
  const secretPrefix = secret.slice(0, 8); // "ZQX9_STR" - must never leak even partially

  // Helper building a fake Supabase client that serves 1 place and fails on master_products update
  // with a message placing `secret` directly across both the detail-budget and 500-char boundaries.
  const makeApplyFailingClient = (
    errorFactory: () => { data: unknown; error: unknown; status: number }
  ): RateSupabaseClient => {
    const client = {
      from(table: string) {
        let op: 'select' | 'update' = 'select';
        const chain: Record<string, unknown> = {};
        for (const name of ['select', 'eq', 'is', 'in', 'order', 'range']) {
          chain[name] = () => chain;
        }
        chain.update = () => {
          op = 'update';
          return chain;
        };
        chain.maybeSingle = async () => ({ data: null, error: null, status: 200 });
        chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
          try {
            if (table === 'categories') {
              resolve({ data: [{ id: 'cat-1', slug: 'hotels' }], error: null, status: 200 });
              return;
            }
            if (table === 'master_products' && op === 'select') {
              resolve({
                data: [
                  {
                    id: 'm1',
                    slug: 'rex-hotel',
                    model_key: 'place:rex-hotel:standard',
                    name: 'Rex Hotel Saigon',
                    category_id: 'cat-1',
                    item_id: null,
                    images: [],
                    thumbnail: null,
                    metadata: {},
                    updated_at: '2026-12-27T00:00:00.000Z',
                  },
                ],
                error: null,
                status: 200,
              });
              return;
            }
            if (table === 'place_details') {
              resolve({ data: [], error: null, status: 200 });
              return;
            }
            if (table === 'master_products' && op === 'update') {
              resolve(errorFactory());
              return;
            }
            resolve({ data: [], error: null, status: 200 });
          } catch (err) {
            reject?.(err);
          }
        };
        return chain;
      },
    };
    return client as unknown as RateSupabaseClient;
  };

  // Test multiple offsets (straddling inner detail budget ~400-440 AND straddling 500)
  // across both PostgREST object errors and raw string errors
  for (const padLen of [390, 420, 488, 495]) {
    const straddlingMsg = `${'p'.repeat(padLen)}${secret}__tail`;
    for (const errPayload of [{ message: straddlingMsg }, straddlingMsg]) {
      await assert.rejects(
        () =>
          setFreePlacePhotos(
            { apply: true, expect: 1 },
            {
              env: {
                SUPABASE_URL: 'https://demo.supabase.co',
                SUPABASE_SECRET_KEY: secret,
              },
              createClient: async () =>
                makeApplyFailingClient(() => ({
                  data: null,
                  error: errPayload,
                  status: 500,
                })),
              resolvePhoto: async () => ({
                photo: {
                  url: 'https://rexhotelsaigon.com/hero.jpg',
                  source: 'official_og_image',
                  format: 'jpeg',
                  width: 1200,
                  height: 800,
                  sameSite: true,
                },
                rejected: [],
                candidates: 1,
              }),
              writeSnapshot: async () => '/tmp/snap-straddle.json',
              announce: () => {},
            }
          ),
        err => {
          assert.ok(err instanceof Error);
          assert.equal('cause' in err && err.cause !== undefined, false);
          assert.equal(err.message.includes(secret), false, 'full secret must be redacted');
          assert.equal(
            err.message.includes(secretPrefix),
            false,
            `truncated secret prefix must never leak at padLen=${padLen}: ${err.message}`
          );
          return true;
        }
      );
    }
  }

  // Also test writeSnapshot throwing an error with secret straddling the 500-char boundary
  await assert.rejects(
    () =>
      setFreePlacePhotos(
        { apply: true, expect: 1 },
        {
          env: {
            SUPABASE_URL: 'https://demo.supabase.co',
            SUPABASE_SECRET_KEY: secret,
          },
          createClient: async () =>
            makeApplyFailingClient(() => ({ data: [{ id: 'm1' }], error: null, status: 200 })),
          resolvePhoto: async () => ({
            photo: {
              url: 'https://rexhotelsaigon.com/hero.jpg',
              source: 'official_og_image',
              format: 'jpeg',
              width: 1200,
              height: 800,
              sameSite: true,
            },
            rejected: [],
            candidates: 1,
          }),
          writeSnapshot: async () => {
            throw new Error(`${'q'.repeat(445)}${secret}__end`);
          },
          announce: () => {},
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(secretPrefix), false, 'writeSnapshot secret prefix leaked');
      return true;
    }
  );

  // Also test runPlacePhotoRevert with extraSecrets straddling the 500-char boundary
  const revertStore = makeNoopStore();
  revertStore.restorePhoto = async () => {
    throw new Error(`${'r'.repeat(415)}${secret}__end`);
  };
  await assert.rejects(
    () =>
      runPlacePhotoRevert(
        revertStore,
        makeSnapshot(),
        { apply: true, expect: 1 },
        { extraSecrets: [secret] }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(secretPrefix), false, 'revert secret prefix leaked');
      return true;
    }
  );
  // Also test control-char padding pushing secret across the 16 KiB redaction buffer boundary
  const controlPadded = `x${'\n'.repeat(16_375)}${secret}__end`;
  const redactedPadded = redactSecrets(controlPadded, [secret]);
  assert.equal(redactedPadded.includes(secretPrefix), false, 'control-padded secret leaked');
  assert.match(redactedPadded, /\[REDACTED\]/);

  // Also test direct createSupabasePlacePhotoStore redacting ambient process.env secret before 500-char slice
  const prevAmbientSecret = process.env.SUPABASE_SECRET_KEY;
  const ambientSecret = 'AMBIENT_ENV_STRADDLE_SECRET_667788';
  process.env.SUPABASE_SECRET_KEY = ambientSecret;
  try {
    const ambientStore = createSupabasePlacePhotoStore(
      makeFakeSupabaseClient(() => ({
        data: null,
        error: `${'a'.repeat(492)}${ambientSecret}__tail`,
        status: 500,
      }))
    );
    await assert.rejects(
      () => ambientStore.listPlaces(),
      err => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(ambientSecret.slice(0, 8)), false);
        return true;
      }
    );
  } finally {
    if (prevAmbientSecret === undefined) {
      delete process.env.SUPABASE_SECRET_KEY;
    } else {
      process.env.SUPABASE_SECRET_KEY = prevAmbientSecret;
    }
  }
});

test('#5893 P1: createPlacePhotoSnapshotWriter does not unlink a replacement file (different dev/ino) on read-back failure or missing identity', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5893-race-'));
  try {
    const snap = makeSnapshot();
    const snapFilename = 'set-free-place-photos-2026-12-27T12-00-00-000Z.json';

    // Helper: atomically replace `targetFile` via writeFile(tmp) + rename(tmp, target) so the
    // replacement is guaranteed a distinct inode on both macOS APFS and Linux ext4/tmpfs
    // (whereas unlink + writeFile can immediately reuse the freed inode on Linux ext4).
    const replaceWithNewInode = async (targetFile: string, content: string): Promise<void> => {
      const staging = `${targetFile}.replacement`;
      await writeFile(staging, content, 'utf8');
      await rename(staging, targetFile);
    };

    // 1. Replacement race between initial lstat and read-back open (caught by fd dev/ino check)
    const raceDir = path.join(tmpRoot, 'race-dir');
    const raceFile = path.join(raceDir, snapFilename);
    const replacementContent = '{"owner":"concurrent-process","keep":true}\n';
    let openCount = 0;
    const raceWriter = createPlacePhotoSnapshotWriter(raceDir, {
      openFn: (async (fp: Parameters<typeof open>[0], flags?: number, mode?: number) => {
        openCount += 1;
        if (openCount === 1) {
          return open(fp, flags, mode);
        }
        // Simulate another process atomically replacing our snapshot with a brand-new inode
        await replaceWithNewInode(raceFile, replacementContent);
        return open(fp, flags, mode);
      }) as typeof open,
    });
    await assert.rejects(() => raceWriter(snap), /was replaced before read-back verification/i);
    assert.equal(
      await readFile(raceFile, 'utf8'),
      replacementContent,
      'replacement file with different inode must NOT be unlinked by cleanup'
    );

    // 1b. Replacement race AFTER read-back opens/fails -> exercises cleanupRegularFileInDir lstat dev/ino guard directly
    const cleanupRaceDir = path.join(tmpRoot, 'cleanup-race-dir');
    const cleanupRaceFile = path.join(cleanupRaceDir, snapFilename);
    let cleanupRaceOpenCount = 0;
    const cleanupRaceWriter = createPlacePhotoSnapshotWriter(cleanupRaceDir, {
      openFn: (async (fp: Parameters<typeof open>[0], flags?: number, mode?: number) => {
        cleanupRaceOpenCount += 1;
        if (cleanupRaceOpenCount === 1) {
          return open(fp, flags, mode);
        }
        const realHandle = await open(fp, flags, mode);
        let served = false;
        const badBuf = Buffer.from('{"corrupted":true}\n', 'utf8');
        return {
          stat: () => realHandle.stat(),
          async read(buf: Buffer, offset: number, length: number) {
            if (served) return { bytesRead: 0, buffer: buf };
            served = true;
            // Atomically replace the path on disk mid-read so cleanup sees a different inode
            await replaceWithNewInode(cleanupRaceFile, replacementContent);
            const n = badBuf.copy(buf, offset, 0, Math.min(length, badBuf.length));
            return { bytesRead: n, buffer: buf };
          },
          close: () => realHandle.close(),
        } as unknown as Awaited<ReturnType<typeof open>>;
      }) as typeof open,
    });
    await assert.rejects(() => cleanupRaceWriter(snap), /does not read back as written/i);
    assert.equal(
      await readFile(cleanupRaceFile, 'utf8'),
      replacementContent,
      'cleanupRegularFileInDir must refuse to unlink replacement file with different inode'
    );

    // 2. Replacement race before post-write lstat (caught by dev/ino check as UnsafeFileError)
    const preLstatDir = path.join(tmpRoot, 'pre-lstat-dir');
    const preLstatFile = path.join(preLstatDir, snapFilename);
    let preLstatOpenCount = 0;
    const preLstatWriter = createPlacePhotoSnapshotWriter(preLstatDir, {
      openFn: (async (fp: Parameters<typeof open>[0], flags?: number, mode?: number) => {
        preLstatOpenCount += 1;
        const realHandle = await open(fp, flags, mode);
        if (preLstatOpenCount === 1) {
          return {
            stat: () => realHandle.stat(),
            write: (...args: Parameters<typeof realHandle.write>) => realHandle.write(...args),
            async close() {
              await realHandle.close();
              // Atomically replace file immediately after writer closes it
              await replaceWithNewInode(preLstatFile, replacementContent);
            },
          } as unknown as Awaited<ReturnType<typeof open>>;
        }
        return realHandle;
      }) as typeof open,
    });
    await assert.rejects(() => preLstatWriter(snap), /was replaced before verification/i);
    assert.equal(
      await readFile(preLstatFile, 'utf8'),
      replacementContent,
      'replacement file detected at post-write lstat must NOT be unlinked'
    );

    // 3. Missing/synthetic or precision-lost (> MAX_SAFE_INTEGER) dev/ino -> fail closed, refuse to unlink
    for (const [subName, fakeStat] of [
      ['no-id-dir', { isFile: () => true, isSymbolicLink: () => false, size: 0 }],
      [
        'unsafe-ino-dir',
        {
          isFile: () => true,
          isSymbolicLink: () => false,
          size: 0,
          dev: 1,
          ino: Number.MAX_SAFE_INTEGER + 1,
        },
      ],
      [
        'neg-bigint-dir',
        { isFile: () => true, isSymbolicLink: () => false, size: 0, dev: 1n, ino: -1n },
      ],
    ] as const) {
      const noIdDir = path.join(tmpRoot, subName);
      const noIdFile = path.join(noIdDir, snapFilename);
      let noIdOpenCount = 0;
      const noIdWriter = createPlacePhotoSnapshotWriter(noIdDir, {
        openFn: (async (fp: Parameters<typeof open>[0], flags?: number, mode?: number) => {
          noIdOpenCount += 1;
          if (noIdOpenCount === 1) {
            const realHandle = await open(fp, flags, mode);
            return {
              async stat() {
                return fakeStat;
              },
              write: (...args: Parameters<typeof realHandle.write>) => realHandle.write(...args),
              close: () => realHandle.close(),
            } as unknown as Awaited<ReturnType<typeof open>>;
          }
          let served = false;
          const mismatch = Buffer.from('{"corrupted":true}\n', 'utf8');
          return {
            async stat() {
              return { isFile: () => true, isSymbolicLink: () => false, size: mismatch.length };
            },
            async read(buf: Buffer, offset: number, length: number) {
              if (served) return { bytesRead: 0, buffer: buf };
              served = true;
              const n = mismatch.copy(buf, offset, 0, Math.min(length, mismatch.length));
              return { bytesRead: n, buffer: buf };
            },
            async close() {},
          } as unknown as Awaited<ReturnType<typeof open>>;
        }) as typeof open,
      });
      await assert.rejects(() => noIdWriter(snap), /does not read back as written/i);
      const stAfter = await stat(noIdFile);
      assert.equal(
        stAfter.isFile(),
        true,
        `${subName}: file must NOT be unlinked when created dev/ino identity could not be verified`
      );
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5893 P2: runPlacePhotos, setFreePlacePhotos, and runPlacePhotoRevert preserve recovery metadata under 500-char cap with 600-char upstream DB errors', async () => {
  const longDbError = `db timeout detail: ${'E'.repeat(600)}`;
  const snapPath = '/var/backups/place-photos/set-free-place-photos-2026-12-27T12-00-00-000Z.json';

  // 1. Apply path via setFreePlacePhotos (includes outer 500-char redactSecrets cap)
  let updateCalls = 0;
  const twoPlaceClient = {
    from(table: string) {
      let op: 'select' | 'update' = 'select';
      const chain: Record<string, unknown> = {};
      for (const name of ['select', 'eq', 'is', 'in', 'order', 'range']) {
        chain[name] = () => chain;
      }
      chain.update = () => {
        op = 'update';
        return chain;
      };
      chain.maybeSingle = async () => ({ data: null, error: null, status: 200 });
      chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        try {
          if (table === 'categories') {
            resolve({ data: [{ id: 'cat-1', slug: 'hotels' }], error: null, status: 200 });
            return;
          }
          if (table === 'master_products' && op === 'select') {
            resolve({
              data: [
                {
                  id: 'm1',
                  slug: 'hotel-one',
                  model_key: 'place:hotel-one:standard',
                  name: 'Hotel One',
                  category_id: 'cat-1',
                  item_id: null,
                  images: [],
                  thumbnail: null,
                  metadata: {},
                  updated_at: '2026-12-27T00:00:00.000Z',
                },
                {
                  id: 'm2',
                  slug: 'hotel-two',
                  model_key: 'place:hotel-two:standard',
                  name: 'Hotel Two',
                  category_id: 'cat-1',
                  item_id: null,
                  images: [],
                  thumbnail: null,
                  metadata: {},
                  updated_at: '2026-12-27T00:00:00.000Z',
                },
              ],
              error: null,
              status: 200,
            });
            return;
          }
          if (table === 'place_details') {
            resolve({ data: [], error: null, status: 200 });
            return;
          }
          if (table === 'master_products' && op === 'update') {
            updateCalls += 1;
            if (updateCalls === 1) {
              resolve({ data: [{ id: 'm1' }], error: null, status: 200 });
            } else {
              resolve({ data: null, error: { message: longDbError }, status: 500 });
            }
            return;
          }
          resolve({ data: [], error: null, status: 200 });
        } catch (err) {
          reject?.(err);
        }
      };
      return chain;
    },
  } as unknown as RateSupabaseClient;

  await assert.rejects(
    () =>
      setFreePlacePhotos(
        { apply: true, expect: 2 },
        {
          env: {
            SUPABASE_URL: 'https://demo.supabase.co',
            SUPABASE_SECRET_KEY: 'custom-secret-for-p2-test-1234',
          },
          createClient: async () => twoPlaceClient,
          resolvePhoto: async place => ({
            photo: {
              url: `https://example.com/${place.slug}.jpg`,
              source: 'official_og_image',
              format: 'jpeg',
              width: 1200,
              height: 800,
              sameSite: true,
            },
            rejected: [],
            candidates: 1,
          }),
          writeSnapshot: async () => snapPath,
          announce: () => {},
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.ok(
        err.message.length <= 500,
        `error must fit 500-char cap, got ${err.message.length}`
      );
      assert.match(err.message, /written so far: 1/);
      assert.equal(err.message.includes(snapPath), true, 'snapshot path must be preserved');
      assert.match(err.message, /write failed at hotel-two:/);
      assert.match(err.message, /db timeout detail:/);
      return true;
    }
  );

  // 2. Revert path via runPlacePhotoRevert + outer redactSecrets 500-char cap
  const w1 = makeWrite({ masterId: 'm1', slug: 'hotel-one', modelKey: 'place:hotel-one:standard' });
  const w2 = makeWrite({ masterId: 'm2', slug: 'hotel-two', modelKey: 'place:hotel-two:standard' });
  const w3 = makeWrite({
    masterId: 'm3',
    slug: 'hotel-three',
    modelKey: 'place:hotel-three:standard',
  });
  const revertStore = makeNoopStore();
  revertStore.restorePhoto = async w => {
    if (w.masterId === 'm1') return { master: 1, item: 1 };
    if (w.masterId === 'm2') return { master: 0, item: 1, itemOnlyRestore: true };
    throw new Error(longDbError);
  };
  await assert.rejects(
    () =>
      runPlacePhotoRevert(revertStore, makeSnapshot({ writes: [w1, w2, w3] }), {
        apply: true,
        expect: 3,
      }),
    err => {
      assert.ok(err instanceof Error);
      const capped = redactSecrets(err);
      assert.ok(capped.length <= 500, `revert error must fit 500-char cap, got ${capped.length}`);
      assert.match(capped, /restored so far: 1/);
      assert.match(capped, /item-only restored so far: 1/);
      assert.match(capped, /revert failed at hotel-three:/);
      assert.match(capped, /db timeout detail:/);
      return true;
    }
  );
});

test('#5897 P1: redaction shrinks long Bearer token without pulling an unredacted secret prefix across the 20 KiB or 256 KiB scan boundary', () => {
  const secret = 'ULTRA_SECRET_BOUNDARY_TOKEN_991122';
  const secretPrefix = secret.slice(0, 8);
  const env = { SUPABASE_SECRET_KEY: secret };

  // 1. Exact repro: 'Bearer ' + '1'.repeat(20_456) + ' ' + secret
  const repro20k = `Bearer ${'1'.repeat(20_456)} ${secret}`;
  const out20k = formatErrorMessage(new Error(repro20k), env);
  assert.equal(out20k.includes(secret), false, 'full secret must not appear');
  assert.equal(out20k.includes(secretPrefix), false, `secret prefix leaked: ${out20k}`);
  assert.equal(out20k, 'Bearer [REDACTED] [REDACTED]');

  // 2. Extreme > 256 KiB + 4 KiB scan-limit repro where secret sits right across the scan cap
  const repro256k = `Bearer ${'1'.repeat(266_225)} ${secret}`;
  const out256k = formatErrorMessage(new Error(repro256k), env);
  assert.equal(out256k.includes(secret), false, '256 KiB full secret must not appear');
  assert.equal(out256k.includes(secretPrefix), false, `256 KiB secret prefix leaked: ${out256k}`);
  assert.match(out256k, /\[truncated\]/);

  // 3. Extreme > 256 KiB repro where secret straddles the safeLimit cut (262,144)
  const reproSafeCut = `msg ${'a'.repeat(262_136)}${secret}${'b'.repeat(10_000)}`;
  const outSafeCut = formatErrorMessage(new Error(reproSafeCut), env);
  assert.equal(outSafeCut.includes(secretPrefix), false, 'straddling secret at 256 KiB leaked');

  // 4. Built-in URL userinfo straddling the safeLimit cut after a huge Bearer token
  const reproUrlCut = `Bearer ${'1'.repeat(262_100)} https://admin:topSecretPass@db.example.com/x${'z'.repeat(10_000)}`;
  const outUrlCut = formatErrorMessage(new Error(reproUrlCut), env);
  assert.equal(outUrlCut.includes('topSecretPass'), false, 'URL password at 256 KiB cut leaked');
  assert.equal(outUrlCut.includes('topSec'), false, 'URL password prefix at 256 KiB cut leaked');

  // 5. Quoted key/value secrets with internal whitespace straddling 256 KiB cut or unclosed at EOF
  const reproQuotedPass = `Bearer ${'1'.repeat(262_100)} password="TOP_SECRET_PASS_991122 tail"${'x'.repeat(10_000)}`;
  const outQuotedPass = formatErrorMessage(new Error(reproQuotedPass), {});
  assert.equal(outQuotedPass.includes('TOP_SECRET_PASS'), false, 'quoted password leaked');

  const reproQuotedKey = `Bearer ${'1'.repeat(262_100)} api_key='SECRET_KEY_PART1 SECRET_KEY_PART2'${'x'.repeat(10_000)}`;
  const outQuotedKey = formatErrorMessage(new Error(reproQuotedKey), {});
  assert.equal(outQuotedKey.includes('SECRET_KEY_PART1'), false, 'single-quoted api_key leaked');

  const reproQuotedAuth = `Bearer ${'1'.repeat(262_080)} authorization="Token TOP_SECRET_AUTH_991122 tail"${'x'.repeat(10_000)}`;
  const outQuotedAuth = formatErrorMessage(new Error(reproQuotedAuth), {});
  assert.equal(outQuotedAuth.includes('TOP_SECRET_AUTH'), false, 'quoted authorization leaked');

  const outUnclosedShort = formatErrorMessage(
    new Error('db error: password="TOP_SECRET_PASS_991122'),
    {}
  );
  assert.equal(outUnclosedShort.includes('TOP_SECRET_PASS'), false, 'unclosed quote secret leaked');
});

test('#5897 P1: handleMasterWriteError and runPlacePhotos preserve (item rollback failed: ...) alongside recovery counts and snapshot path within 500 chars', async () => {
  const longMasterErr = `master update failed: ${'M'.repeat(373)}`;
  const snapPath = '/tmp/place-photos/set-free-place-photos-2026-12-27T12-00-00-000Z.json';

  // 1. End-to-end via setFreePlacePhotos + createSupabasePlacePhotoStore (373-char master DB error + failed item rollback)
  let itemUpdates = 0;
  const rollbackFailingClient = {
    from(table: string) {
      let op: 'select' | 'update' = 'select';
      const chain: Record<string, unknown> = {};
      for (const name of ['select', 'eq', 'is', 'in', 'order', 'range']) {
        chain[name] = () => chain;
      }
      chain.update = () => {
        op = 'update';
        return chain;
      };
      chain.maybeSingle = async () => {
        if (table === 'items') {
          return { data: { images: [], thumbnail: null }, error: null, status: 200 };
        }
        // Post-error master re-read confirms master did NOT commit -> triggers item rollback
        return { data: { thumbnail: null, metadata: {} }, error: null, status: 200 };
      };
      chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        try {
          if (table === 'categories') {
            resolve({ data: [{ id: 'cat-1', slug: 'hotels' }], error: null, status: 200 });
            return;
          }
          if (table === 'master_products' && op === 'select') {
            resolve({
              data: [
                {
                  id: 'm1',
                  slug: 'rex-hotel',
                  model_key: 'place:rex-hotel:standard',
                  name: 'Rex Hotel Saigon',
                  category_id: 'cat-1',
                  item_id: 'item-m1',
                  images: [],
                  thumbnail: null,
                  metadata: {},
                  updated_at: '2026-12-27T00:00:00.000Z',
                },
              ],
              error: null,
              status: 200,
            });
            return;
          }
          if (table === 'place_details') {
            resolve({ data: [], error: null, status: 200 });
            return;
          }
          if (table === 'items' && op === 'select') {
            resolve({
              data: [{ id: 'item-m1', images: [], thumbnail: null }],
              error: null,
              status: 200,
            });
            return;
          }
          if (table === 'items' && op === 'update') {
            itemUpdates += 1;
            if (itemUpdates === 1) {
              resolve({ data: [{ id: 'item-m1' }], error: null, status: 200 });
            } else {
              resolve({ data: null, error: { message: 'offline' }, status: 503 });
            }
            return;
          }
          if (table === 'master_products' && op === 'update') {
            resolve({ data: null, error: { message: longMasterErr }, status: 500 });
            return;
          }
          resolve({ data: [], error: null, status: 200 });
        } catch (err) {
          reject?.(err);
        }
      };
      return chain;
    },
  } as unknown as RateSupabaseClient;

  await assert.rejects(
    () =>
      setFreePlacePhotos(
        { apply: true, expect: 1 },
        {
          env: {
            SUPABASE_URL: 'https://demo.supabase.co',
            SUPABASE_SECRET_KEY: 'rollback-test-secret-123456',
          },
          createClient: async () => rollbackFailingClient,
          resolvePhoto: async () => ({
            photo: {
              url: 'https://rexhotelsaigon.com/hero.jpg',
              source: 'official_og_image',
              format: 'jpeg',
              width: 1200,
              height: 800,
              sameSite: true,
            },
            rejected: [],
            candidates: 1,
          }),
          writeSnapshot: async () => snapPath,
          announce: () => {},
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.length <= 500, `error must fit 500 chars, got ${err.message.length}`);
      assert.match(err.message, /written so far: 0/);
      assert.equal(err.message.includes(snapPath), true, 'snapshot path must be preserved');
      assert.match(err.message, /write failed at rex-hotel:/);
      assert.match(err.message, /\(item rollback failed: offline\)/);
      return true;
    }
  );

  // 2. Defense-in-depth with custom PlacePhotoStore throwing 450-char error ending in (item rollback failed: offline)
  const customStore = makeNoopStore();
  customStore.listPlaces = async () => [
    {
      id: 'm1',
      slug: 'rex-hotel',
      model_key: 'place:rex-hotel:standard',
      name: 'Rex Hotel',
      category_id: 'cat-1',
      category_slug: 'hotels',
      item_id: 'item-m1',
      images: [],
      thumbnail: null,
      metadata: {},
      updated_at: '2026-12-27T00:00:00.000Z',
      website: null,
      province_code: 'hcm',
      address: null,
      geo_lat: null,
      geo_lng: null,
    },
  ];
  customStore.writePhoto = async () => {
    throw new Error(`write master_products: ${'X'.repeat(450)} (item rollback failed: offline)`);
  };
  await assert.rejects(
    () =>
      runPlacePhotos(
        customStore,
        { apply: true, expect: 1 },
        {
          resolvePhoto: async () => ({
            photo: {
              url: 'https://rexhotelsaigon.com/hero.jpg',
              source: 'official_og_image',
              format: 'jpeg',
              width: 1200,
              height: 800,
              sameSite: true,
            },
            rejected: [],
            candidates: 1,
          }),
          writeSnapshot: async () => snapPath,
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.length <= 500, 'custom store error must fit 500 chars');
      assert.match(err.message, /\(item rollback failed: offline\)/);
      return true;
    }
  );

  // 3. CAS-miss item rollback failure redacts storeSecrets when rollback rejects with transport error
  const casMissSecret = 'CAS_MISS_ROLLBACK_SECRET_112233';
  let casMissItemUpdates = 0;
  const casMissClient = {
    from(table: string) {
      let op: 'select' | 'update' = 'select';
      const chain: Record<string, unknown> = {};
      for (const name of ['select', 'eq', 'is', 'in', 'order', 'range']) {
        chain[name] = () => chain;
      }
      chain.update = () => {
        op = 'update';
        return chain;
      };
      chain.maybeSingle = async () => ({
        data: { images: [], thumbnail: null },
        error: null,
        status: 200,
      });
      chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        try {
          if (table === 'items' && op === 'update') {
            casMissItemUpdates += 1;
            if (casMissItemUpdates === 1) {
              resolve({ data: [{ id: 'item-m1' }], error: null, status: 200 });
            } else {
              reject?.(new Error(`rollback socket failed with ${casMissSecret}`));
            }
            return;
          }
          // Valid 0-row CAS miss on master_products
          resolve({ data: [], error: null, status: 200 });
        } catch (err) {
          reject?.(err);
        }
      };
      return chain;
    },
  } as unknown as RateSupabaseClient;

  await assert.rejects(
    () => createSupabasePlacePhotoStore(casMissClient, [casMissSecret]).writePhoto(makeWrite()),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /rollback items after master CAS miss:/);
      assert.equal(err.message.includes(casMissSecret), false, 'CAS-miss rollback secret leaked');
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );
});

test('#5897 P1: runPlacePhotos applies deps.extraSecrets to planning failures (listPlaces, listItems, resolvePhoto) including dry runs', async () => {
  const secret = 'plan-phase-dummy-cred-111111';
  const secretPrefix = secret.slice(0, 8);

  // 1. store.listPlaces throws secret (straddling 500 chars) on dry run
  const listPlacesFailStore = makeNoopStore();
  listPlacesFailStore.listPlaces = async () => {
    throw new Error(`${'L'.repeat(492)}${secret}__tail`);
  };
  await assert.rejects(
    () =>
      runPlacePhotos(
        listPlacesFailStore,
        { apply: false },
        {
          resolvePhoto: async () => ({ photo: null, rejected: [], candidates: 0 }),
          extraSecrets: [secret],
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.equal('cause' in err && err.cause !== undefined, false);
      assert.equal(err.message.includes(secret), false);
      assert.equal(err.message.includes(secretPrefix), false);
      return true;
    }
  );

  // 2. store.listItems throws secret on dry run
  const listItemsFailStore = makeNoopStore();
  listItemsFailStore.listPlaces = async () => [
    {
      id: 'm1',
      slug: 'rex-hotel',
      model_key: 'place:rex-hotel:standard',
      name: 'Rex Hotel',
      category_id: 'cat-1',
      category_slug: 'hotels',
      item_id: 'item-m1',
      images: [],
      thumbnail: null,
      metadata: {},
      updated_at: '2026-12-27T00:00:00.000Z',
      website: null,
      province_code: 'hcm',
      address: null,
      geo_lat: null,
      geo_lng: null,
    },
  ];
  listItemsFailStore.listItems = async () => {
    throw new Error(`items query failed with ${secret}`);
  };
  await assert.rejects(
    () =>
      runPlacePhotos(
        listItemsFailStore,
        { apply: false },
        {
          resolvePhoto: async () => ({ photo: null, rejected: [], candidates: 0 }),
          extraSecrets: [secret],
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(secret), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );

  // 3. resolvePhoto throws secret on dry run
  const resolveFailStore = makeNoopStore();
  resolveFailStore.listPlaces = listItemsFailStore.listPlaces;
  await assert.rejects(
    () =>
      runPlacePhotos(
        resolveFailStore,
        { apply: false },
        {
          resolvePhoto: async () => {
            throw new Error(`upstream fetch leaked ${secret}`);
          },
          extraSecrets: [secret],
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(secret), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );
});

test('#5897 P2: runPlacePhotos and setFreePlacePhotos bound very long snapshot paths to .../<basename> so errors stay <= 500 chars', async () => {
  const baseName = 'set-free-place-photos-2026-12-27T12-00-00-000Z.json';
  const hugeSnapPath = `/${'nested-backup-dir/'.repeat(40)}${baseName}`;
  assert.ok(hugeSnapPath.length > 700, 'test fixture snapshot path must exceed 700 chars');

  const store = makeNoopStore();
  store.listPlaces = async () => [
    {
      id: 'm1',
      slug: 'rex-hotel',
      model_key: 'place:rex-hotel:standard',
      name: 'Rex Hotel',
      category_id: 'cat-1',
      category_slug: 'hotels',
      item_id: null,
      images: [],
      thumbnail: null,
      metadata: {},
      updated_at: '2026-12-27T00:00:00.000Z',
      website: null,
      province_code: 'hcm',
      address: null,
      geo_lat: null,
      geo_lng: null,
    },
  ];
  store.writePhoto = async () => {
    throw new Error(`write master_products: ${'D'.repeat(400)} (item rollback failed: offline)`);
  };

  await assert.rejects(
    () =>
      runPlacePhotos(
        store,
        { apply: true, expect: 1 },
        {
          resolvePhoto: async () => ({
            photo: {
              url: 'https://rexhotelsaigon.com/hero.jpg',
              source: 'official_og_image',
              format: 'jpeg',
              width: 1200,
              height: 800,
              sameSite: true,
            },
            rejected: [],
            candidates: 1,
          }),
          writeSnapshot: async () => hugeSnapPath,
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.ok(
        err.message.length <= 500,
        `combined error must stay <= 500 chars even with 700-char snapshot path, got ${err.message.length}`
      );
      assert.match(err.message, /written so far: 0/);
      assert.equal(err.message.includes(`.../${baseName}`), true, 'snapshot basename preserved');
      assert.match(err.message, /write failed at rex-hotel:/);
      assert.match(err.message, /write master_products:/);
      assert.match(err.message, /\(item rollback failed: offline\)/);
      return true;
    }
  );
});
