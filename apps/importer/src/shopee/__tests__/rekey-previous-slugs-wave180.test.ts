/**
 * DOS/Rate#5797 (Wave 180): hardening tests for `rekey-previous-slugs.ts`.
 * Covers symlink-free snapshot directory/file containment (allowing macOS /tmp -> /private/tmp),
 * 0o700 dir / 0o600 exclusive wx writes with bounded O_NOFOLLOW read-back, `readSnapshotFileBounded`
 * (--revert) with symlink/non-regular/size/lone-surrogate guards, `parseRekeySnapshot` unsafe
 * prototype key rejection on root and nested entries, programmatic `rekeyPreviousSlugs(args)`
 * validation, `createRateSupabaseClientFromEnv` 4096-char/control-char/lone-surrogate/own-prop
 * guards, fail-closed `realpathSync` `isDirectExecution`, and static hygiene guards.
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
  buildRekeySnapshot,
  buildRevertPlan,
  createFileSnapshotWriter,
  createRateSupabaseClientFromEnv,
  isDirectExecution,
  parseRekeySnapshot,
  readSnapshotFileBounded,
  rekeyPreviousSlugs,
  snapshotFileName,
  type RekeyArgs,
  type RekeyPlan,
  type RekeySnapshot,
  type RekeyStore,
} from '../jobs/rekey-previous-slugs.js';

function makeValidSnapshot(overrides: Partial<RekeySnapshot> = {}): RekeySnapshot {
  return {
    version: 1,
    issue: 'DOS/Rate#2460',
    createdAt: '2026-12-27T12:34:56.789Z',
    plannedRows: 2,
    pairs: [
      {
        oldKey: 'philips:ac0650-10:unknown',
        newKey: 'philips:ac0650:unknown',
        status: 'merge',
        masters: [
          {
            id: 'm1',
            model_key: 'philips:ac0650-10:unknown',
            slug: 'philips-ac0650-10',
            status: 'published',
            item_id: 'i1',
            rekeyed_from: null,
            rekeyed_into: null,
          },
        ],
        items: [
          {
            id: 'i1',
            item_key: 'philips:ac0650-10',
            slug: 'philips-ac0650-10',
            status: 'published',
            previous_slugs: ['philips-old'],
          },
        ],
        listings: [
          {
            id: 'l1',
            cluster_id: 'm1',
            item_id: 'i1',
          },
        ],
        alerts: [
          {
            id: 'a1',
            master_product_id: 'm1',
          },
        ],
        relations: [
          {
            id: 'r1',
            source_item_id: 'i1',
            target_item_id: 'i2',
            relation_type: 'related',
            role_label: null,
            phase_or_scope: null,
            status: 'published',
          },
        ],
        citations: [
          {
            id: 'c1',
            source_id: 'src1',
            master_product_id: 'm1',
            item_id: 'i1',
            status: 'published',
          },
        ],
        steps: [
          {
            kind: 'move_listings',
            rows: 1,
            fromMasterId: 'm1',
            toMasterId: 'm2',
            toItemId: 'i2',
          },
          {
            kind: 'archive_master',
            rows: 1,
            masterId: 'm1',
            modelKey: 'philips:ac0650-10:unknown',
            intoKey: 'philips:ac0650:unknown',
          },
        ],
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
/* 1. createFileSnapshotWriter & snapshotFileName                             */
/* -------------------------------------------------------------------------- */

test('#5797 createFileSnapshotWriter validates dir/deps eagerly and rejects hostile snapshots before touching disk', async () => {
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
      () => createFileSnapshotWriter(badDir as unknown as string),
      /--snapshot-dir/,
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

  // Invalid Date passed to snapshotFileName / buildRekeySnapshot
  assert.throws(() => snapshotFileName(new Date('invalid')), /valid Date/);
  assert.throws(() => snapshotFileName('2026-12-27' as unknown as Date), /valid Date/);
  const emptyPlan: RekeyPlan = { pairs: [], rows: 0, blocked: [] };
  await assert.rejects(
    () => buildRekeySnapshot({} as RekeyStore, emptyPlan, new Date('invalid')),
    /valid Date/
  );

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5797-writer-'));
  try {
    const nestedDir = path.join(tmpRoot, 'uncreated-subdir');
    const writer = createFileSnapshotWriter(nestedDir);

    // Non-plain / revoked / __proto__ snapshot objects
    for (const badSnap of [
      null,
      undefined,
      [],
      Object.create(makeValidSnapshot()),
      JSON.parse('{"__proto__":{"polluted":true},"createdAt":"2026-12-27T12:00:00.000Z"}'),
      revokedProxy(),
    ]) {
      await assert.rejects(
        () => writer(badSnap as RekeySnapshot),
        /snapshot must be a plain object/
      );
    }

    for (const unsafeKey of ['constructor', 'prototype'] as const) {
      const hostile = JSON.parse(
        `{"version":1,"issue":"DOS/Rate#2460","createdAt":"2026-12-27T12:00:00.000Z","plannedRows":0,"pairs":[],"${unsafeKey}":{}}`
      ) as RekeySnapshot;
      await assert.rejects(() => writer(hostile), /unsafe property key/);
    }

    // Throwing and write-only createdAt accessors fail closed without leaking secrets
    const throwingSnap = throwingGetter(
      { version: 1, issue: 'DOS/Rate#2460', plannedRows: 0, pairs: [] } as Record<string, unknown>,
      'createdAt'
    );
    await assert.rejects(
      () => writer(throwingSnap as unknown as RekeySnapshot),
      err =>
        err instanceof Error &&
        /createdAt getter threw/.test(err.message) &&
        !err.message.includes('SECRET_')
    );

    const writeOnlySnap = writeOnlyProp(
      { version: 1, issue: 'DOS/Rate#2460', plannedRows: 0, pairs: [] } as Record<string, unknown>,
      'createdAt'
    );
    await assert.rejects(
      () => writer(writeOnlySnap as unknown as RekeySnapshot),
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

    // Unserializable snapshots rejected before mkdir
    const circular: Record<string, unknown> = { ...makeValidSnapshot() };
    circular.self = circular;
    await assert.rejects(
      () => writer(circular as unknown as RekeySnapshot),
      /could not be serialized/
    );
    await assert.rejects(
      () =>
        writer({
          ...makeValidSnapshot(),
          toJSON() {
            return undefined;
          },
        } as unknown as RekeySnapshot),
      /could not be serialized/
    );

    // Lone UTF-16 surrogates in nested snapshot fields rejected before mkdir
    for (const lone of ['\uD800', '\uDC00']) {
      const surrogateSnap = makeValidSnapshot({
        pairs: [
          {
            ...makeValidSnapshot().pairs[0]!,
            oldKey: `philips:ac0650-10:unknown${lone}`,
          },
        ],
      });
      await assert.rejects(() => writer(surrogateSnap), /lone UTF-16 surrogates/);
    }

    // Oversized snapshot (> MAX_SNAPSHOT_FILE_BYTES) rejected before mkdir
    const hugeSnap = makeValidSnapshot({
      pairs: [
        {
          ...makeValidSnapshot().pairs[0]!,
          oldKey: 'a'.repeat(MAX_SNAPSHOT_FILE_BYTES + 1024),
        },
      ],
    });
    await assert.rejects(() => writer(hugeSnap), /exceeds maximum allowed size/);

    assert.equal(existsSync(nestedDir), false, 'rejected writes must not create directory');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5797 createFileSnapshotWriter rejects symlinks, enforces containment, 0o700/0o600, wx, and bounded O_NOFOLLOW read-back', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5797-fs-'));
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

    // 5b. Valid UTF-16 surrogate pair (emoji) and escaped backslash text write cleanly
    const emojiSnap = makeValidSnapshot({
      createdAt: '2026-12-27T10:11:13.000Z',
      pairs: [
        {
          ...makeValidSnapshot().pairs[0]!,
          oldKey: 'emoji-\uD83D\uDE00-literal-\\uD800',
        },
      ],
    });
    const emojiPath = await spyingWriter(emojiSnap);
    assert.deepEqual(JSON.parse(await readFile(emojiPath, 'utf8')), emojiSnap);

    // 6. macOS /tmp -> /private/tmp root symlink is permitted
    if (process.platform === 'darwin') {
      const macTmpDir = await mkdtemp(path.join('/tmp', 'rate-5797-mactmp-'));
      try {
        const macSubDir = path.join(macTmpDir, 'snaps');
        const macWriter = createFileSnapshotWriter(macSubDir);
        const macFile = await macWriter(snap);
        assert.equal(path.dirname(macFile), path.resolve(macSubDir));
        const macReadBack = await readSnapshotFileBounded(macFile);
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
    const raceWriter = createFileSnapshotWriter(raceLeafDir, {
      mkdirFn: (async () => {
        await symlink(raceRealDir, raceParentLink);
        return undefined;
      }) as typeof mkdir,
    });
    await assert.rejects(() => raceWriter(snap), /must not traverse a symbolic link/);

    // 8. Realpath containment check rejects escaping resolved file path
    const escapeDir = path.join(tmpRoot, 'escape-check');
    let realpathCalls = 0;
    const escapeWriter = createFileSnapshotWriter(escapeDir, {
      realpathFn: (async p => {
        const real = await realpath(p);
        if (String(p).endsWith('.json')) {
          realpathCalls += 1;
          return path.join(tmpRoot, 'escaped.json');
        }
        return real;
      }) as typeof realpath,
    });
    await assert.rejects(() => escapeWriter(snap), /escapes snapshot directory/);
    assert.equal(realpathCalls, 1);

    // 9. ELOOP during readback maps to symlink error
    const eloopDir = path.join(tmpRoot, 'eloop-read');
    const eloopWriter = createFileSnapshotWriter(eloopDir, {
      openFn: (async () => {
        const err = new Error('too many levels of symbolic links') as NodeJS.ErrnoException;
        err.code = 'ELOOP';
        throw err;
      }) as typeof open,
    });
    await assert.rejects(() => eloopWriter(snap), /must not be a symbolic link/);

    // 10. Non-regular file and negative/oversized fstat during readback rejected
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

    const negStatDir = path.join(tmpRoot, 'neg-stat-readback');
    const negStatWriter = createFileSnapshotWriter(negStatDir, {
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

    // 11. Readback mismatch rejected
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
/* 2. readSnapshotFileBounded (--revert path)                                 */
/* -------------------------------------------------------------------------- */

test('#5797 readSnapshotFileBounded rejects symlinks, non-regular files, invalid/oversized sizes, and raw/JSON-escaped lone surrogates', async () => {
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
      () => readSnapshotFileBounded(badPath as unknown as string),
      /--revert/,
      `readSnapshotFileBounded should reject ${String(badPath).slice(0, 40)}`
    );
  }

  await assert.rejects(
    () => readSnapshotFileBounded('snap.json', null as never),
    /deps must be a plain object/
  );
  await assert.rejects(
    () =>
      readSnapshotFileBounded('snap.json', {
        lstatFn: 'nope' as unknown as typeof lstat,
      }),
    /deps\.lstatFn must be a function/
  );
  await assert.rejects(
    () => readSnapshotFileBounded('snap.json', throwingGetter({}, 'openFn') as never),
    err =>
      err instanceof Error &&
      /deps\.openFn could not be read/.test(err.message) &&
      !err.message.includes('SECRET_')
  );

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5797-revert-'));
  try {
    const validSnap = makeValidSnapshot();
    const validFile = path.join(tmpRoot, 'valid.json');
    await writeFile(validFile, `${JSON.stringify(validSnap, null, 2)}\n`, 'utf8');

    // Valid snapshot reads back and parses cleanly into buildRevertPlan
    const validText = await readSnapshotFileBounded(validFile);
    const parsed = parseRekeySnapshot(JSON.parse(validText));
    assert.equal(buildRevertPlan(parsed).rows, 2);

    // Symlink to valid snapshot file rejected
    const fileLink = path.join(tmpRoot, 'link.json');
    await symlink(validFile, fileLink);
    await assert.rejects(() => readSnapshotFileBounded(fileLink), /symbolic link/);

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

    // Directory (non-regular file) rejected
    await assert.rejects(() => readSnapshotFileBounded(realSub), /not a regular file/);

    // Oversized file (> MAX_SNAPSHOT_FILE_BYTES) rejected before loading into memory
    const hugeFile = path.join(tmpRoot, 'huge.json');
    await writeFile(hugeFile, '{}', 'utf8');
    await truncate(hugeFile, MAX_SNAPSHOT_FILE_BYTES + 1);
    await assert.rejects(() => readSnapshotFileBounded(hugeFile), /exceeds maximum allowed size/);

    // Negative / non-integer lstat st.size rejected
    for (const badSize of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () =>
          readSnapshotFileBounded(validFile, {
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

    // ELOOP, non-regular fstat, negative fstat size, oversized fstat size, streaming overflow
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
                return { isFile: () => true, size: -5 };
              },
              read: handle.read.bind(handle),
              close: handle.close.bind(handle),
            } as unknown as Awaited<ReturnType<typeof open>>;
          }) as typeof open,
        }),
      /invalid file size/
    );
    await assert.rejects(
      () =>
        readSnapshotFileBounded(validFile, {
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

    // Raw CESU-8 / UTF-8 lone surrogate bytes (U+D800 = ED A0 80, U+DC00 = ED B0 80) rejected
    const rawHighFile = path.join(tmpRoot, 'raw-high.json');
    await writeFile(
      rawHighFile,
      Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x7d])
    );
    await assert.rejects(() => readSnapshotFileBounded(rawHighFile), /lone UTF-16 surrogates/);

    const rawLowFile = path.join(tmpRoot, 'raw-low.json');
    await writeFile(
      rawLowFile,
      Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xed, 0xb0, 0x80, 0x22, 0x7d])
    );
    await assert.rejects(() => readSnapshotFileBounded(rawLowFile), /lone UTF-16 surrogates/);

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
        () => readSnapshotFileBounded(f),
        /lone UTF-16 surrogates/,
        `should reject JSON-escaped lone surrogate case ${idx}`
      );
    }

    // Valid JSON-escaped surrogate pair (emoji) and escaped backslash literal \\uD800 are accepted
    const validEscapesFile = path.join(tmpRoot, 'valid-escapes.json');
    const validEscapesJson =
      '{"ok":"\\uD83D\\uDE00","literal":"\\\\uD800","doubleLiteral":"\\\\\\\\uDC00"}';
    await writeFile(validEscapesFile, validEscapesJson, 'utf8');
    const readEscapes = await readSnapshotFileBounded(validEscapesFile);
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
/* 3. parseRekeySnapshot unsafe prototype key rejection                       */
/* -------------------------------------------------------------------------- */

test('#5797 parseRekeySnapshot rejects unsafe own prototype keys on root and all nested entries while preserving legacy errors', () => {
  const baseJson = JSON.stringify(makeValidSnapshot());
  assert.doesNotThrow(() => parseRekeySnapshot(JSON.parse(baseJson)));

  // Legacy error messages preserved
  assert.throws(() => parseRekeySnapshot(null), /not a re-key snapshot/);
  assert.throws(() => parseRekeySnapshot({ version: 2 }), /not a re-key snapshot/);

  for (const key of ['__proto__', 'constructor', 'prototype'] as const) {
    // Root
    const rootBad = JSON.parse(baseJson) as Record<string, unknown>;
    Object.defineProperty(rootBad, key, { value: { polluted: true }, enumerable: true });
    assert.throws(
      () => parseRekeySnapshot(rootBad),
      /re-key snapshot contains an unsafe property key/,
      `root ${key}`
    );

    // Pair
    const pairBad = JSON.parse(baseJson) as { pairs: Record<string, unknown>[] };
    Object.defineProperty(pairBad.pairs[0]!, key, { value: {}, enumerable: true });
    assert.throws(
      () => parseRekeySnapshot(pairBad),
      /pairs\[0\] contains an unsafe property key/,
      `pair ${key}`
    );

    // Masters, items, listings, alerts, relations, citations
    for (const collection of [
      'masters',
      'items',
      'listings',
      'alerts',
      'relations',
      'citations',
    ] as const) {
      const nestedBad = JSON.parse(baseJson) as {
        pairs: Record<string, Record<string, unknown>[]>[];
      };
      Object.defineProperty(nestedBad.pairs[0]![collection]![0]!, key, {
        value: {},
        enumerable: true,
      });
      assert.throws(
        () => parseRekeySnapshot(nestedBad),
        new RegExp(`pairs\\[0\\]\\.${collection}\\[0\\] contains an unsafe property key`),
        `${collection} ${key}`
      );
    }

    // Steps
    const stepBad = JSON.parse(baseJson) as {
      pairs: Array<{ steps: Record<string, unknown>[] }>;
    };
    Object.defineProperty(stepBad.pairs[0]!.steps[0]!, key, { value: {}, enumerable: true });
    assert.throws(
      () => parseRekeySnapshot(stepBad),
      /pairs\[0\]\.steps\[0\] contains an unsafe property key/,
      `step ${key}`
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 4. Programmatic rekeyPreviousSlugs(args) validation                        */
/* -------------------------------------------------------------------------- */

test('#5797 rekeyPreviousSlugs validates args as a safe plain record and validates snapshotDir before touching env', async () => {
  const validPair = [{ oldKey: 'philips:ac0650-10:unknown', newKey: 'philips:ac0650:unknown' }];

  for (const badArgs of [
    null,
    undefined,
    [],
    'not-an-object',
    Object.create({ pairs: validPair, apply: false }),
    JSON.parse('{"__proto__":{"polluted":true},"pairs":[],"apply":false}'),
    revokedProxy(),
  ]) {
    await assert.rejects(
      () => rekeyPreviousSlugs(badArgs as unknown as RekeyArgs),
      /plain args object/
    );
  }

  for (const unsafeKey of ['constructor', 'prototype'] as const) {
    const hostileArgs: Record<string, unknown> = { pairs: validPair, apply: false };
    Object.defineProperty(hostileArgs, unsafeKey, { value: {}, enumerable: true });
    await assert.rejects(
      () => rekeyPreviousSlugs(hostileArgs as unknown as RekeyArgs),
      /unsafe property key/
    );
  }

  // Bad apply / expect / placeDuplicates / citationRepoints / getters
  await assert.rejects(
    () => rekeyPreviousSlugs({ pairs: validPair, apply: 'yes' as unknown as boolean }),
    /requires args\.apply/
  );
  await assert.rejects(
    () =>
      rekeyPreviousSlugs({
        pairs: validPair,
        apply: false,
        placeDuplicates: 'yes' as unknown as boolean,
      }),
    /args\.placeDuplicates to be a boolean/
  );
  await assert.rejects(
    () => rekeyPreviousSlugs({ pairs: validPair, apply: false, expect: -1 }),
    /non-negative safe integer/
  );
  await assert.rejects(
    () => rekeyPreviousSlugs({ pairs: validPair, apply: false, expect: -0 }),
    /non-negative safe integer/
  );
  await assert.rejects(
    () =>
      rekeyPreviousSlugs({
        pairs: [],
        apply: false,
        citationRepoints: 'bad' as unknown as RekeyArgs['citationRepoints'],
      }),
    /args\.citationRepoints to be an array/
  );
  await assert.rejects(
    () =>
      rekeyPreviousSlugs(
        throwingGetter({ pairs: validPair, apply: false }, 'snapshotDir') as unknown as RekeyArgs
      ),
    err =>
      err instanceof Error &&
      /unreadable args\.snapshotDir/.test(err.message) &&
      !err.message.includes('SECRET_')
  );
  await assert.rejects(
    () =>
      rekeyPreviousSlugs(
        writeOnlyProp({ pairs: validPair, apply: false }, 'snapshotDir') as unknown as RekeyArgs
      ),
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
      () => rekeyPreviousSlugs({ pairs: validPair, apply: false, snapshotDir: badDir }),
      /--snapshot-dir/,
      `rekeyPreviousSlugs should reject snapshotDir=${String(badDir).slice(0, 40)}`
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 5. createRateSupabaseClientFromEnv hardening                               */
/* -------------------------------------------------------------------------- */

test('#5797 createRateSupabaseClientFromEnv enforces own-property reads, 4096-char cap, and control-char/lone-surrogate rejection', async () => {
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
/* 6. isDirectExecution & static hygiene guards                               */
/* -------------------------------------------------------------------------- */

test('#5797 isDirectExecution uses realpathSync and fails closed on invalid or nonexistent paths', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5797-entry-'));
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

test('#5797 static hygiene: zero Unicode em/en-dashes and CLI --revert uses readSnapshotFileBounded', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const jobPath = path.resolve(here, '../jobs/rekey-previous-slugs.ts');
  const testPath = fileURLToPath(import.meta.url);
  const [jobSrc, testSrc] = await Promise.all([
    readFile(jobPath, 'utf8'),
    readFile(testPath, 'utf8'),
  ]);

  assert.equal(/[\u2013\u2014]/.test(jobSrc), false, 'job file must contain no em/en-dashes');
  assert.equal(/[\u2013\u2014]/.test(testSrc), false, 'test file must contain no em/en-dashes');
  assert.match(jobSrc, /readSnapshotFileBounded\(args\.revert\)/);
  assert.doesNotMatch(jobSrc, /readFile\(args\.revert/);
});
