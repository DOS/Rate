/**
 * DOS/Rate#5810 (Wave 181): hardening tests for `split-listings.ts`.
 * Covers symlink-free snapshot directory/file containment (allowing macOS /tmp -> /private/tmp),
 * 0o700 dir / 0o600 exclusive wx writes with bounded O_NOFOLLOW read-back,
 * `readSplitSnapshotFileBounded` (--revert) with symlink/non-regular/size/lone-surrogate guards,
 * programmatic `splitListings(args)` pre-env validation, fail-closed `realpathSync`
 * `isDirectExecution`, and static hygiene guards.
 */
import assert from 'node:assert/strict';
import { constants as fsConstants, existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MAX_SNAPSHOT_FILE_BYTES,
  buildSplitSnapshot,
  createSplitSnapshotWriter,
  formatSplitRevert,
  isDirectExecution,
  parseSplitSnapshot,
  readSplitSnapshotFileBounded,
  splitListings,
  type SplitArgs,
  type SplitMaster,
  type SplitPlan,
  type SplitSnapshot,
} from '../jobs/split-listings.js';

const OLD = 'apple:macbook-air-m5-13:1024gb';
const NEW24 = 'apple:macbook-air-m5-13-24gb-ram:1024gb';

function makeValidSnapshot(overrides: Partial<SplitSnapshot> = {}): SplitSnapshot {
  return {
    version: 1,
    createdAt: '2026-12-27T12:34:56.789Z',
    moves: [
      {
        listing_id: 'l1',
        variant_source: 'title',
        from_cluster_id: `m-${OLD}`,
        from_item_id: `i-${OLD}`,
        from_key: OLD,
        to_cluster_id: `m-${NEW24}`,
        to_item_id: `i-${NEW24}`,
        to_key: NEW24,
      },
    ],
    ...overrides,
  };
}

function makeEmptyPlan(): SplitPlan {
  const from: SplitMaster = {
    id: `m-${OLD}`,
    model_key: OLD,
    slug: 'apple-macbook-air-m5-13-1024gb',
    status: 'published',
    item_id: `i-${OLD}`,
    category_id: 'cat-laptops',
    entity_type: 'product',
  };
  return {
    from,
    creates: [],
    listings: [],
    moves: [],
    skipped: [],
    blocked: [],
    refresh: new Map([[from.id, from]]),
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
/* 1. createSplitSnapshotWriter eager validation & hostile snapshots          */
/* -------------------------------------------------------------------------- */

test('#5810 createSplitSnapshotWriter validates dir/deps eagerly and rejects hostile snapshots before touching disk', async () => {
  assert.equal(MAX_SNAPSHOT_FILE_BYTES, 16 * 1024 * 1024);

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
      () => createSplitSnapshotWriter(badDir as unknown as string),
      /--snapshot-dir/,
      `writer constructor should reject ${String(badDir).slice(0, 40)}`
    );
  }

  for (const badDeps of [
    null,
    [],
    'nope',
    Object.create({ openFn: open }),
    JSON.parse('{"__proto__":{"polluted":true}}'),
    revokedProxy(),
  ]) {
    assert.throws(
      () => createSplitSnapshotWriter('purge-backup', badDeps as never),
      /deps must be a plain object/
    );
  }

  for (const unsafeKey of ['constructor', 'prototype'] as const) {
    const hostileDeps: Record<string, unknown> = {};
    Object.defineProperty(hostileDeps, unsafeKey, { value: {}, enumerable: true });
    assert.throws(
      () => createSplitSnapshotWriter('purge-backup', hostileDeps as never),
      /deps contains an unsafe property key/
    );
  }

  assert.throws(
    () =>
      createSplitSnapshotWriter('purge-backup', {
        openFn: 'nope' as unknown as typeof open,
      }),
    /deps\.openFn must be a function/
  );
  assert.throws(
    () => createSplitSnapshotWriter('purge-backup', throwingGetter({}, 'lstatFn') as never),
    err =>
      err instanceof Error &&
      /deps\.lstatFn could not be read/.test(err.message) &&
      !err.message.includes('SECRET_')
  );
  assert.throws(
    () => createSplitSnapshotWriter('purge-backup', writeOnlyProp({}, 'mkdirFn') as never),
    /deps\.mkdirFn could not be read/
  );

  // Invalid Date passed to buildSplitSnapshot
  assert.throws(() => buildSplitSnapshot(makeEmptyPlan(), new Date('invalid')), /valid Date/);
  assert.throws(
    () => buildSplitSnapshot(makeEmptyPlan(), '2026-12-27' as unknown as Date),
    /valid Date/
  );

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5810-writer-'));
  try {
    const nestedDir = path.join(tmpRoot, 'uncreated-subdir');
    const writer = createSplitSnapshotWriter(nestedDir);

    // Non-plain / revoked snapshot objects
    for (const badSnap of [
      null,
      undefined,
      [],
      new Date(),
      Object.create(makeValidSnapshot()),
      revokedProxy(),
    ]) {
      await assert.rejects(
        () => writer(badSnap as SplitSnapshot),
        /snapshot must be a plain object/
      );
    }

    // Unsafe own prototype keys (__proto__, constructor, prototype) on snapshot
    for (const unsafeKey of ['__proto__', 'constructor', 'prototype'] as const) {
      const hostile = JSON.parse(
        `{"${unsafeKey}":{"polluted":true},"version":1,"createdAt":"2026-12-27T12:00:00.000Z","moves":[]}`
      ) as SplitSnapshot;
      await assert.rejects(() => writer(hostile), /unsafe property key/);
    }

    // Throwing and write-only createdAt accessors fail closed without leaking secrets
    const throwingSnap = throwingGetter(
      { version: 1, moves: [] } as Record<string, unknown>,
      'createdAt'
    );
    await assert.rejects(
      () => writer(throwingSnap as unknown as SplitSnapshot),
      err =>
        err instanceof Error &&
        /createdAt is unreadable/.test(err.message) &&
        !err.message.includes('SECRET_')
    );

    const writeOnlySnap = writeOnlyProp(
      { version: 1, moves: [] } as Record<string, unknown>,
      'createdAt'
    );
    await assert.rejects(
      () => writer(writeOnlySnap as unknown as SplitSnapshot),
      /createdAt is unreadable/
    );

    // Unserializable snapshots rejected before mkdir
    const circular: Record<string, unknown> = { ...makeValidSnapshot() };
    circular.self = circular;
    await assert.rejects(
      () => writer(circular as unknown as SplitSnapshot),
      /could not be serialized/
    );
    await assert.rejects(
      () =>
        writer({
          ...makeValidSnapshot(),
          toJSON() {
            return undefined;
          },
        } as unknown as SplitSnapshot),
      /could not be serialized/
    );

    // Lone UTF-16 surrogates in nested snapshot fields rejected before mkdir
    for (const lone of ['\uD800', '\uDC00']) {
      const surrogateSnap = makeValidSnapshot({
        moves: [
          {
            ...makeValidSnapshot().moves[0]!,
            listing_id: `l1${lone}`,
          },
        ],
      });
      await assert.rejects(() => writer(surrogateSnap), /lone UTF-16 surrogates/);
    }

    // Oversized snapshot (> MAX_SNAPSHOT_FILE_BYTES) rejected before mkdir
    const hugeSnap = makeValidSnapshot({
      moves: [
        {
          ...makeValidSnapshot().moves[0]!,
          listing_id: 'a'.repeat(MAX_SNAPSHOT_FILE_BYTES + 1024),
        },
      ],
    });
    await assert.rejects(() => writer(hugeSnap), /exceeds maximum allowed size/);

    assert.equal(existsSync(nestedDir), false, 'rejected writes must not create directory');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 2. createSplitSnapshotWriter symlink, perms, containment & read-back       */
/* -------------------------------------------------------------------------- */

test('#5810 createSplitSnapshotWriter rejects symlinks, enforces containment, 0o700/0o600, wx, and bounded O_NOFOLLOW read-back', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5810-fs-'));
  try {
    // 1. Symlinked snapshot dir rejected without writing to target
    const realTargetDir = path.join(tmpRoot, 'real-target');
    const symlinkDir = path.join(tmpRoot, 'symlink-dir');
    await mkdir(realTargetDir);
    await symlink(realTargetDir, symlinkDir);
    await assert.rejects(
      () => createSplitSnapshotWriter(symlinkDir)(makeValidSnapshot()),
      /symbolic link/
    );
    assert.deepEqual(await readdir(realTargetDir), []);

    // 2. Nested dir under symlinked ancestor rejected before mkdir
    const nestedUnderSymlink = path.join(symlinkDir, 'nested', 'sub');
    await assert.rejects(
      () => createSplitSnapshotWriter(nestedUnderSymlink)(makeValidSnapshot()),
      /symbolic link/
    );
    assert.deepEqual(await readdir(realTargetDir), []);

    // 3. Regular file in ancestor path rejected
    const blockerFile = path.join(tmpRoot, 'not-a-dir');
    await writeFile(blockerFile, 'x', 'utf8');
    await assert.rejects(
      () => createSplitSnapshotWriter(path.join(blockerFile, 'sub'))(makeValidSnapshot()),
      /not a directory/
    );

    // 4. Pre-existing symlink at target snapshot filename rejected
    const snap = makeValidSnapshot({ createdAt: '2026-12-27T10:11:12.345Z' });
    const targetDir = path.join(tmpRoot, 'target-symlink-file');
    await mkdir(targetDir);
    const snapFileName = 'split-listings-2026-12-27T10-11-12-345Z.json';
    const snapFilePath = path.join(targetDir, snapFileName);
    await symlink(path.join(tmpRoot, 'does-not-exist.json'), snapFilePath);
    await assert.rejects(() => createSplitSnapshotWriter(targetDir)(snap), /symbolic link/);

    // 5. Real write uses 0o700 dir, 0o600 file, O_RDONLY | O_NOFOLLOW read-back, and rejects EEXIST
    const validDir = path.join(tmpRoot, 'valid-snaps');
    const openCalls: Array<{ flags: number }> = [];
    const spyingWriter = createSplitSnapshotWriter(validDir, {
      openFn: (async (filePath, flags, mode) => {
        openCalls.push({ flags: typeof flags === 'number' ? flags : -1 });
        return open(filePath, flags, mode);
      }) as typeof open,
    });
    const writtenPath = await spyingWriter(snap);
    assert.equal(path.dirname(writtenPath), path.resolve(validDir));
    assert.equal(path.basename(writtenPath), snapFileName);
    assert.equal(openCalls.length, 1);
    assert.equal(
      openCalls[0]!.flags,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
    );
    if (process.platform !== 'win32') {
      const dirSt = await stat(validDir);
      assert.equal(dirSt.mode & 0o777, 0o700);
      const fileSt = await stat(writtenPath);
      assert.equal(fileSt.mode & 0o777, 0o600);
    }
    assert.deepEqual(JSON.parse(await readFile(writtenPath, 'utf8')), snap);
    await assert.rejects(() => spyingWriter(snap), /EEXIST/);

    // 5b. Valid UTF-16 surrogate pair (emoji) and escaped backslash text write cleanly
    const emojiSnap = makeValidSnapshot({
      createdAt: '2026-12-27T10:11:13.000Z',
      moves: [
        {
          ...makeValidSnapshot().moves[0]!,
          listing_id: 'emoji-\uD83D\uDE00-literal-\\uD800',
        },
      ],
    });
    const emojiPath = await spyingWriter(emojiSnap);
    assert.deepEqual(JSON.parse(await readFile(emojiPath, 'utf8')), emojiSnap);

    // 6. macOS /tmp -> /private/tmp root symlink is permitted
    if (process.platform === 'darwin') {
      const macTmpDir = await mkdtemp(path.join('/tmp', 'rate-5810-mactmp-'));
      try {
        const macSubDir = path.join(macTmpDir, 'snaps');
        const macWriter = createSplitSnapshotWriter(macSubDir);
        const macFile = await macWriter(snap);
        assert.equal(path.dirname(macFile), path.resolve(macSubDir));
        const macReadBack = await readSplitSnapshotFileBounded(macFile);
        assert.deepEqual(JSON.parse(macReadBack), snap);
      } finally {
        await rm(macTmpDir, { recursive: true, force: true });
      }
    }

    // 7. Post-mkdir symlink race caught on second ancestor walk
    const raceRealDir = path.join(tmpRoot, 'race-real');
    await mkdir(path.join(raceRealDir, 'leaf'), { recursive: true });
    const raceParentLink = path.join(tmpRoot, 'race-parent');
    const raceLeafDir = path.join(raceParentLink, 'leaf');
    const raceWriter = createSplitSnapshotWriter(raceLeafDir, {
      mkdirFn: (async () => {
        await symlink(raceRealDir, raceParentLink);
        return undefined;
      }) as typeof mkdir,
    });
    await assert.rejects(() => raceWriter(snap), /must not traverse a symbolic link/);

    // 8. Realpath containment check rejects escaping resolved file path
    const escapeDir = path.join(tmpRoot, 'escape-check');
    let realpathCalls = 0;
    const escapeWriter = createSplitSnapshotWriter(escapeDir, {
      realpathFn: (async p => {
        const real = await realpath(p);
        if (String(p).endsWith('.json')) {
          realpathCalls += 1;
          return path.join(tmpRoot, 'escaped.json');
        }
        return real;
      }) as typeof realpath,
    });
    await assert.rejects(() => escapeWriter(snap), /escapes the snapshot directory/);
    assert.equal(realpathCalls, 1);

    // 9. Post-write lstat detects non-regular file or symlink
    const postWriteNonRegDir = path.join(tmpRoot, 'post-write-non-reg');
    let seenJsonLstat = 0;
    const postWriteNonRegWriter = createSplitSnapshotWriter(postWriteNonRegDir, {
      lstatFn: (async p => {
        if (String(p).endsWith('.json')) {
          seenJsonLstat += 1;
          if (seenJsonLstat === 2) {
            return {
              isSymbolicLink: () => false,
              isFile: () => false,
              isDirectory: () => false,
              size: 10,
            } as unknown as Awaited<ReturnType<typeof lstat>>;
          }
        }
        return lstat(p);
      }) as typeof lstat,
    });
    await assert.rejects(() => postWriteNonRegWriter(snap), /is not a regular file/);

    // 10. ELOOP during read-back maps to symlink error
    const eloopDir = path.join(tmpRoot, 'eloop-read');
    const eloopWriter = createSplitSnapshotWriter(eloopDir, {
      openFn: (async () => {
        const err = new Error('too many levels of symbolic links') as NodeJS.ErrnoException;
        err.code = 'ELOOP';
        throw err;
      }) as typeof open,
    });
    await assert.rejects(() => eloopWriter(snap), /must not be a symbolic link/);

    // 11. Non-regular file and negative/oversized fstat during read-back rejected
    const nonRegDir = path.join(tmpRoot, 'non-reg-readback');
    const nonRegWriter = createSplitSnapshotWriter(nonRegDir, {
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

    const negStatDir = path.join(tmpRoot, 'neg-stat-readback');
    const negStatWriter = createSplitSnapshotWriter(negStatDir, {
      openFn: (async (filePath, flags, mode) => {
        const handle = await open(filePath, flags, mode);
        return {
          async stat() {
            return { isFile: () => true, size: -1 };
          },
          read: handle.read.bind(handle),
          close: handle.close.bind(handle),
        } as unknown as Awaited<ReturnType<typeof open>>;
      }) as typeof open,
    });
    await assert.rejects(() => negStatWriter(snap), /invalid file size/);

    const hugeStatDir = path.join(tmpRoot, 'huge-stat-readback');
    const hugeStatWriter = createSplitSnapshotWriter(hugeStatDir, {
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
    const streamHugeWriter = createSplitSnapshotWriter(streamHugeDir, {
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

    // 12. Read-back mismatch rejected
    const mismatchDir = path.join(tmpRoot, 'mismatch-readback');
    const mismatchWriter = createSplitSnapshotWriter(mismatchDir, {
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
/* 3. readSplitSnapshotFileBounded (--revert path)                            */
/* -------------------------------------------------------------------------- */

test('#5810 readSplitSnapshotFileBounded rejects symlinks, non-regular files, invalid/oversized sizes, and raw/JSON-escaped lone surrogates', async () => {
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
    null,
    123,
  ]) {
    await assert.rejects(
      () => readSplitSnapshotFileBounded(badPath as unknown as string),
      /--revert/,
      `readSplitSnapshotFileBounded should reject ${String(badPath).slice(0, 40)}`
    );
  }

  for (const badDeps of [
    null,
    [],
    'nope',
    Object.create({ openFn: open }),
    JSON.parse('{"__proto__":{"polluted":true}}'),
    revokedProxy(),
  ]) {
    await assert.rejects(
      () => readSplitSnapshotFileBounded('snap.json', badDeps as never),
      /deps must be a plain object/
    );
  }

  for (const unsafeKey of ['constructor', 'prototype'] as const) {
    const hostileDeps: Record<string, unknown> = {};
    Object.defineProperty(hostileDeps, unsafeKey, { value: {}, enumerable: true });
    await assert.rejects(
      () => readSplitSnapshotFileBounded('snap.json', hostileDeps as never),
      /deps contains an unsafe property key/
    );
  }

  await assert.rejects(
    () =>
      readSplitSnapshotFileBounded('snap.json', {
        lstatFn: 'nope' as unknown as typeof lstat,
      }),
    /deps\.lstatFn must be a function/
  );
  await assert.rejects(
    () => readSplitSnapshotFileBounded('snap.json', throwingGetter({}, 'openFn') as never),
    err =>
      err instanceof Error &&
      /deps\.openFn could not be read/.test(err.message) &&
      !err.message.includes('SECRET_')
  );
  await assert.rejects(
    () => readSplitSnapshotFileBounded('snap.json', writeOnlyProp({}, 'realpathFn') as never),
    /deps\.realpathFn could not be read/
  );

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5810-revert-'));
  try {
    const validSnap = makeValidSnapshot();
    const validFile = path.join(tmpRoot, 'valid.json');
    await writeFile(validFile, `${JSON.stringify(validSnap, null, 2)}\n`, 'utf8');

    // Valid snapshot reads back and parses cleanly into formatSplitRevert
    const validText = await readSplitSnapshotFileBounded(validFile);
    const parsed = parseSplitSnapshot(JSON.parse(validText));
    assert.match(formatSplitRevert(parsed), /1 listing\(s\) would go back/);

    // Symlink to valid snapshot file rejected
    const fileLink = path.join(tmpRoot, 'link.json');
    await symlink(validFile, fileLink);
    await assert.rejects(() => readSplitSnapshotFileBounded(fileLink), /symbolic link/);

    // Dangling symlink rejected as symbolic link
    const danglingLink = path.join(tmpRoot, 'dangling.json');
    await symlink(path.join(tmpRoot, 'missing.json'), danglingLink);
    await assert.rejects(() => readSplitSnapshotFileBounded(danglingLink), /symbolic link/);

    // Valid file inside symlinked parent dir rejected
    const realSub = path.join(tmpRoot, 'real-sub');
    await mkdir(realSub);
    await writeFile(path.join(realSub, 'snap.json'), JSON.stringify(validSnap), 'utf8');
    const dirLink = path.join(tmpRoot, 'dir-link');
    await symlink(realSub, dirLink);
    await assert.rejects(
      () => readSplitSnapshotFileBounded(path.join(dirLink, 'snap.json')),
      /symbolic link/
    );

    // Directory (non-regular file) rejected
    await assert.rejects(() => readSplitSnapshotFileBounded(realSub), /not a regular file/);

    // Oversized file (> MAX_SNAPSHOT_FILE_BYTES) rejected before loading into memory
    const hugeFile = path.join(tmpRoot, 'huge.json');
    await writeFile(hugeFile, '{}', 'utf8');
    await truncate(hugeFile, MAX_SNAPSHOT_FILE_BYTES + 1);
    await assert.rejects(
      () => readSplitSnapshotFileBounded(hugeFile),
      /exceeds maximum allowed size/
    );

    // Negative / -0 / non-integer lstat st.size rejected
    for (const badSize of [-1, -0, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () =>
          readSplitSnapshotFileBounded(validFile, {
            lstatFn: (async p => {
              const st = await lstat(p);
              if (String(p) === path.resolve(validFile)) {
                return {
                  isSymbolicLink: () => false,
                  isFile: () => true,
                  isDirectory: () => false,
                  size: badSize,
                } as unknown as Awaited<ReturnType<typeof lstat>>;
              }
              return st;
            }) as typeof lstat,
          }),
        /invalid file size/
      );
    }

    // ELOOP, non-regular fstat, negative/-0/oversized fstat size, streaming overflow
    await assert.rejects(
      () =>
        readSplitSnapshotFileBounded(validFile, {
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
        readSplitSnapshotFileBounded(validFile, {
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
    for (const badFstatSize of [-5, -0]) {
      await assert.rejects(
        () =>
          readSplitSnapshotFileBounded(validFile, {
            openFn: (async (filePath, flags, mode) => {
              const handle = await open(filePath, flags, mode);
              return {
                async stat() {
                  return { isFile: () => true, size: badFstatSize };
                },
                read: handle.read.bind(handle),
                close: handle.close.bind(handle),
              } as unknown as Awaited<ReturnType<typeof open>>;
            }) as typeof open,
          }),
        /invalid file size/
      );
    }
    await assert.rejects(
      () =>
        readSplitSnapshotFileBounded(validFile, {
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
        }),
      /exceeds maximum allowed size/
    );
    await assert.rejects(
      () =>
        readSplitSnapshotFileBounded(validFile, {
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

    // Raw CESU-8 / UTF-8 lone surrogate bytes (U+D800 = ED A0 80, U+DC00 = ED B0 80) rejected
    const rawHighFile = path.join(tmpRoot, 'raw-high.json');
    await writeFile(
      rawHighFile,
      Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x7d])
    );
    await assert.rejects(() => readSplitSnapshotFileBounded(rawHighFile), /lone UTF-16 surrogates/);

    const rawLowFile = path.join(tmpRoot, 'raw-low.json');
    await writeFile(
      rawLowFile,
      Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xed, 0xb0, 0x80, 0x22, 0x7d])
    );
    await assert.rejects(() => readSplitSnapshotFileBounded(rawLowFile), /lone UTF-16 surrogates/);

    // JSON-escaped lone UTF-16 surrogates rejected before JSON.parse
    for (const [idx, badJson] of [
      '{"createdAt":"2026-12-27T00:00:00Z","x":"\\uD800"}',
      '{"createdAt":"2026-12-27T00:00:00Z","x":"\\udc00"}',
      '{"createdAt":"2026-12-27T00:00:00Z","x":"\\\\\\uD800"}',
      '{"createdAt":"2026-12-27T00:00:00Z","x":"\\uD83D\\uD83D\\uDE00"}',
      '{"createdAt":"2026-12-27T00:00:00Z","x":"\\uDE00\\uD83D"}',
      '{"createdAt":"2026-12-27T00:00:00Z","x":"\\uD800\\u0041"}',
    ].entries()) {
      const f = path.join(tmpRoot, `escaped-lone-${idx}.json`);
      await writeFile(f, badJson, 'utf8');
      await assert.rejects(
        () => readSplitSnapshotFileBounded(f),
        /lone UTF-16 surrogates/,
        `should reject JSON-escaped lone surrogate case ${idx}`
      );
    }

    // Valid JSON-escaped surrogate pair (emoji) and escaped backslash literal \\uD800 are accepted
    const validEscapesFile = path.join(tmpRoot, 'valid-escapes.json');
    const validEscapesJson =
      '{"ok":"\\uD83D\\uDE00","literal":"\\\\uD800","doubleLiteral":"\\\\\\\\uDC00"}';
    await writeFile(validEscapesFile, validEscapesJson, 'utf8');
    const readEscapes = await readSplitSnapshotFileBounded(validEscapesFile);
    assert.deepEqual(JSON.parse(readEscapes), {
      ok: '\uD83D\uDE00',
      literal: '\\uD800',
      doubleLiteral: '\\\\uDC00',
    });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 4. Programmatic splitListings(args) pre-env validation                     */
/* -------------------------------------------------------------------------- */

test('#5810 splitListings validates args as a safe plain record and validates snapshotDir before touching env', async () => {
  const validMoves = [{ listingId: 'l1', newKey: NEW24 }];
  const baseArgs: SplitArgs = {
    from: OLD,
    moves: validMoves,
    suggest: false,
    apply: false,
  };

  for (const badArgs of [
    null,
    undefined,
    [],
    'not-an-object',
    Object.create(baseArgs),
    revokedProxy(),
  ]) {
    await assert.rejects(() => splitListings(badArgs as unknown as SplitArgs), /plain args object/);
  }

  for (const unsafeKey of ['__proto__', 'constructor', 'prototype'] as const) {
    const hostileArgs = JSON.parse(
      `{"${unsafeKey}":{"polluted":true},"from":"${OLD}","suggest":true,"apply":false}`
    ) as SplitArgs;
    await assert.rejects(() => splitListings(hostileArgs), /unsafe property key/);
  }

  // Invalid scalar fields and getters rejected before env lookup
  await assert.rejects(
    () => splitListings({ ...baseArgs, from: 'Bad Key' }),
    /valid args\.from model_key/
  );
  await assert.rejects(
    () => splitListings({ ...baseArgs, suggest: 'no' as unknown as boolean }),
    /args\.suggest to be a boolean/
  );
  await assert.rejects(
    () => splitListings({ ...baseArgs, apply: 'yes' as unknown as boolean }),
    /args\.apply to be a boolean/
  );
  await assert.rejects(
    () => splitListings({ ...baseArgs, allowDraft: 'yes' as unknown as boolean }),
    /args\.allowDraft to be a boolean/
  );
  await assert.rejects(
    () => splitListings({ ...baseArgs, createTargets: 'yes' as unknown as boolean }),
    /args\.createTargets to be a boolean/
  );
  for (const badExpect of [-1, -0, 1.5, Number.NaN, '1' as unknown as number]) {
    await assert.rejects(
      () => splitListings({ ...baseArgs, expect: badExpect }),
      /args\.expect to be a non-negative safe integer/
    );
    await assert.rejects(
      () => splitListings({ ...baseArgs, expectCreates: badExpect }),
      /args\.expectCreates to be a non-negative safe integer/
    );
  }

  // Invalid moves entries rejected before env lookup
  await assert.rejects(
    () => splitListings({ ...baseArgs, moves: 'bad' as unknown as SplitArgs['moves'] }),
    /args\.moves to be an array/
  );
  const sparseMoves = new Array<unknown>(1);
  await assert.rejects(
    () => splitListings({ ...baseArgs, moves: sparseMoves as unknown as SplitArgs['moves'] }),
    /missing or unreadable entry/
  );
  await assert.rejects(
    () =>
      splitListings({
        ...baseArgs,
        moves: [{ listingId: 'bad id', newKey: NEW24 }],
      }),
    /malformed listingId/
  );
  await assert.rejects(
    () =>
      splitListings({
        ...baseArgs,
        moves: [{ listingId: 'l1', newKey: 'Bad Key' }],
      }),
    /malformed newKey/
  );
  await assert.rejects(
    () =>
      splitListings({
        ...baseArgs,
        moves: [
          { listingId: 'l1', newKey: NEW24 },
          { listingId: 'l1', newKey: NEW24 },
        ],
      }),
    /names listing l1 twice/
  );

  // Throwing and write-only getters fail closed without leaking secrets
  await assert.rejects(
    () => splitListings(throwingGetter({ ...baseArgs }, 'snapshotDir') as unknown as SplitArgs),
    err =>
      err instanceof Error &&
      /unreadable args\.snapshotDir/.test(err.message) &&
      !err.message.includes('SECRET_')
  );
  await assert.rejects(
    () => splitListings(writeOnlyProp({ ...baseArgs }, 'snapshotDir') as unknown as SplitArgs),
    /unreadable args\.snapshotDir/
  );

  // Bad snapshotDir values rejected before Supabase env lookup
  for (const badDir of [
    '',
    '   ',
    '..',
    '../evil',
    'a/../b',
    'snap\x00dir',
    'snap\uD800dir',
    'snap\uDC00dir',
    'd'.repeat(1025),
    123 as unknown as string,
  ]) {
    await assert.rejects(
      () => splitListings({ ...baseArgs, snapshotDir: badDir }),
      /--snapshot-dir/,
      `splitListings should reject snapshotDir=${String(badDir).slice(0, 40)}`
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 5. isDirectExecution & static hygiene guards                               */
/* -------------------------------------------------------------------------- */

test('#5810 isDirectExecution uses realpathSync and fails closed on invalid or nonexistent paths', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5810-entry-'));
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

test('#5810 static hygiene: zero Unicode em/en-dashes and CLI --revert uses readSplitSnapshotFileBounded', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const jobPath = path.resolve(here, '../jobs/split-listings.ts');
  const testPath = fileURLToPath(import.meta.url);
  const [jobSrc, testSrc] = await Promise.all([
    readFile(jobPath, 'utf8'),
    readFile(testPath, 'utf8'),
  ]);

  assert.equal(/[\u2013\u2014]/.test(jobSrc), false, 'job file must contain no em/en-dashes');
  assert.equal(/[\u2013\u2014]/.test(testSrc), false, 'test file must contain no em/en-dashes');
  assert.match(jobSrc, /readSplitSnapshotFileBounded\(args\.revert\)/);
  assert.doesNotMatch(jobSrc, /readFile\(args\.revert/);
});
