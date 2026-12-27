/**
 * DOS/Rate#5771 (Wave 178): hardening tests for `clear-zero-count-stars.ts`.
 * Covers strict `validateSafePathArg` and `parseClearStarsArgs` validation, symlink-safe
 * size-bounded `createFileSnapshotWriter` (exclusive O_NOFOLLOW + 0o600 write and no-follow
 * regular-file read-back), hardened programmatic `clearZeroCountStarsWith` argument and
 * `snapshotPath` validation, and sanitized `safeErrorMessage` formatting.
 */
import assert from 'node:assert/strict';
import { constants as fsConstants, existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_SNAPSHOT_BYTES,
  buildStarSnapshot,
  clearZeroCountStarsWith,
  createFileSnapshotWriter,
  parseClearStarsArgs,
  safeErrorMessage,
  snapshotFileName,
  validateSafePathArg,
  type ClearStarsArgs,
  type SnapshotWriter,
  type StarSnapshot,
} from '../jobs/clear-zero-count-stars.js';
import type { RateSupabaseClient } from '../types.js';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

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

function makeValidSnapshot(overrides: Partial<StarSnapshot> = {}): StarSnapshot {
  return {
    job: 'clear-zero-count-stars',
    createdAt: '2026-12-27T12:34:56.789Z',
    listings: [
      {
        id: U(1),
        ratingStar: '5.00',
        ratingCount: 0,
        masterId: U(101),
        itemId: U(201),
        itemSlug: 'item-one',
      },
    ],
    masterIds: [U(101)],
    itemIds: [U(201)],
    ...overrides,
  };
}

function makeCountingClient(products: Array<Record<string, unknown>> = []) {
  const reads: string[] = [];
  const writes: string[] = [];
  const rpcs: string[] = [];
  const rows = products.map(r => ({ ...r }));
  const client = {
    rpc(name: string, params: Record<string, string>) {
      rpcs.push(`${name}(${Object.values(params).join(',')})`);
      return Promise.resolve({ data: null, error: null, status: 204 });
    },
    from(table: 'products' | 'items') {
      const source = table === 'products' ? rows : [{ id: U(201), slug: 'item-one' }];
      const eq: Array<[string, unknown]> = [];
      const gt: Array<[string, number]> = [];
      let updateValues: Record<string, unknown> | null = null;
      let limit = Infinity;
      const matching = () =>
        source
          .filter(r => eq.every(([c, v]) => String(r[c]) === String(v)))
          .filter(r => gt.every(([c, v]) => Number(r[c]) > v));
      const builder = {
        select() {
          if (updateValues === null) return builder;
          const hit = matching();
          for (const r of hit) Object.assign(r, updateValues);
          writes.push(`${table}:${hit.map(r => String(r.id)).join(',')}`);
          return Promise.resolve({
            data: hit.map(r => ({ id: r.id })),
            error: null,
            status: 200,
          });
        },
        in() {
          return builder;
        },
        update(values: Record<string, unknown>) {
          updateValues = values;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
        gt(c: string, v: number) {
          gt.push([c, v]);
          return builder;
        },
        order() {
          return builder;
        },
        limit(n: number) {
          limit = n;
          return builder;
        },
        then(onFulfilled: (v: unknown) => void, onRejected: (e: unknown) => void) {
          reads.push(table);
          return Promise.resolve({
            data: matching()
              .slice(0, limit)
              .map(r => ({ ...r })),
            error: null,
            status: 200,
          }).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as RateSupabaseClient, reads, writes, rpcs };
}

function defaultProductRow(): Record<string, unknown> {
  return {
    id: U(1),
    origin: 'crawl',
    rating_star: '5.00',
    rating_count: 0,
    cluster_id: U(101),
    item_id: U(201),
  };
}

function assertThrowsNoSecret(fn: () => unknown, pattern: RegExp, label: string): void {
  assert.throws(
    fn,
    err => {
      assert.ok(err instanceof Error, `${label}: expected Error`);
      assert.match(err.message, pattern, `${label}: unexpected message "${err.message}"`);
      assert.ok(!err.message.includes('SECRET_'), `${label}: leaked secret message`);
      return true;
    },
    label
  );
}

/* -------------------------------------------------------------------------- */
/* 1. validateSafePathArg & parseClearStarsArgs                                */
/* -------------------------------------------------------------------------- */

test('#5771 validateSafePathArg and parseClearStarsArgs reject unsafe paths and lone surrogates', () => {
  // Blank CLI --snapshot-dir preserves exact "--snapshot-dir is empty" message
  assert.throws(
    () => parseClearStarsArgs(['--apply', '--expect', '1', '--snapshot-dir', '']),
    /--snapshot-dir is empty/
  );
  assert.throws(
    () => parseClearStarsArgs(['--apply', '--expect', '1', '--snapshot-dir', '   ']),
    /--snapshot-dir is empty/
  );
  assert.throws(() => validateSafePathArg('', '--snapshot-dir'), /--snapshot-dir is empty/);
  assert.throws(() => validateSafePathArg('   ', '--snapshot-dir'), /--snapshot-dir is empty/);

  const badPaths: unknown[] = [
    null,
    undefined,
    42,
    {},
    'a'.repeat(1025),
    '..',
    '../evil',
    '/tmp/../evil',
    'a/../b',
    'a/b/..',
    'a\\..\\b',
    'snap\x00dir',
    'snap\ndir',
    'snap\rdir',
    'snap\tdir',
    'snap\u0085dir',
    'snap\uD800dir',
    'snap\uDC00dir',
  ];

  for (const bad of badPaths) {
    assert.throws(
      () => validateSafePathArg(bad, '--snapshot-dir'),
      /--snapshot-dir/,
      `validateSafePathArg should reject ${String(bad).slice(0, 40)}`
    );
    if (typeof bad === 'string') {
      assert.throws(
        () => parseClearStarsArgs(['--apply', '--expect', '1', '--snapshot-dir', bad]),
        Error,
        `parseClearStarsArgs should reject --snapshot-dir ${JSON.stringify(bad).slice(0, 40)}`
      );
    }
  }

  // Max boundary (1024 chars), valid surrogate pair (emoji), and benign double-dot inside segment
  assert.equal(validateSafePathArg('a'.repeat(1024), '--snapshot-dir').length, 1024);
  assert.equal(validateSafePathArg('backup/\uD83D\uDE00', '--snapshot-dir'), 'backup/\uD83D\uDE00');
  assert.equal(validateSafePathArg('backup/v1..2', '--snapshot-dir'), 'backup/v1..2');

  // Lone UTF-16 surrogates rejected across all CLI args in parseClearStarsArgs
  const loneSurrogateArgvs: ReadonlyArray<readonly string[]> = [
    ['--apply\uD800'],
    ['--apply\uDC00'],
    ['--expect', '1\uD800'],
    ['--expect', '1\uDC00'],
    ['--apply', '--expect', '1', '--plan-hash', '0123456789abcdef\uD800'],
    ['--apply', '--expect', '1', '--plan-hash', '0123456789abcdef\uDC00'],
    ['--apply', '--expect', '1', '--snapshot-dir', 'snap\uD800'],
    ['--apply', '--expect', '1', '--snapshot-dir', 'snap\uDC00'],
  ];
  for (const argv of loneSurrogateArgvs) {
    assert.throws(
      () => parseClearStarsArgs(argv),
      /invalid characters or exceeds length bounds/,
      `argv with lone surrogate must fail: ${JSON.stringify(argv)}`
    );
  }

  // Adversarial argv containers: sparse holes, throwing getters, throwing ownDesc proxy
  const sparseArgv = new Array<string>(2);
  sparseArgv[1] = '--apply';
  assert.throws(() => parseClearStarsArgs(sparseArgv), /sparse holes/);

  const throwingElementArgv = ['--apply'];
  throwingGetter(throwingElementArgv, '0');
  assertThrowsNoSecret(
    () => parseClearStarsArgs(throwingElementArgv),
    /CLI argument could not be read/,
    'throwing argv[0]'
  );

  const throwingDescArgv = new Proxy(['--apply'], {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '0') throw new TypeError('SECRET_DESC_TRAP');
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  assertThrowsNoSecret(
    () => parseClearStarsArgs(throwingDescArgv),
    /CLI argument could not be read/,
    'throwing ownDesc argv'
  );

  const negZeroLenArgv = new Proxy([] as string[], {
    get(target, prop, receiver) {
      if (prop === 'length') return -0;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => parseClearStarsArgs(negZeroLenArgv), /exceed allowed length bounds/);
});

/* -------------------------------------------------------------------------- */
/* 2. createFileSnapshotWriter                                                 */
/* -------------------------------------------------------------------------- */

test('#5771 createFileSnapshotWriter validates dir/deps eagerly and rejects malformed snapshots before touching disk', async () => {
  for (const badDir of [
    null,
    42,
    '',
    '   ',
    '..',
    '../evil',
    '/tmp/../evil',
    'dir\x00x',
    'dir\nx',
    'dir\uD800x',
    'd'.repeat(1025),
  ]) {
    assert.throws(
      () => createFileSnapshotWriter(badDir as unknown as string),
      /snapshotDir/,
      `constructor should reject ${String(badDir).slice(0, 40)}`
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
  assertThrowsNoSecret(
    () => createFileSnapshotWriter('purge-backup', throwingGetter({}, 'lstatFn') as never),
    /deps\.lstatFn could not be read/,
    'throwing deps getter'
  );

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5771-writer-'));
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
        () => writer(badSnap as StarSnapshot),
        /snapshot must be a plain object/
      );
    }

    // Throwing createdAt getter must not leak secrets
    const throwingSnap = throwingGetter(
      { job: 'clear-zero-count-stars', listings: [], masterIds: [], itemIds: [] } as Record<
        string,
        unknown
      >,
      'createdAt'
    );
    await assert.rejects(
      () => writer(throwingSnap as unknown as StarSnapshot),
      err =>
        err instanceof Error &&
        /createdAt getter threw/.test(err.message) &&
        !err.message.includes('SECRET_')
    );

    // Crafted createdAt values rejected before mkdir/write
    const badCreatedAtValues = [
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
    ];
    for (const badCreatedAt of badCreatedAtValues) {
      await assert.rejects(
        () => writer(makeValidSnapshot({ createdAt: badCreatedAt })),
        /createdAt/,
        `writer should reject createdAt=${JSON.stringify(badCreatedAt).slice(0, 40)}`
      );
    }

    // Circular snapshot rejected before mkdir/write
    const circular: Record<string, unknown> = {
      ...makeValidSnapshot(),
    };
    circular.self = circular;
    await assert.rejects(
      () => writer(circular as unknown as StarSnapshot),
      /snapshot could not be serialized/
    );

    assert.equal(existsSync(nestedDir), false, 'rejected snapshots must not create directory');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5771 createFileSnapshotWriter enforces MAX_SNAPSHOT_BYTES before writing to disk', async () => {
  assert.equal(MAX_SNAPSHOT_BYTES, 16 * 1024 * 1024);
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5771-size-'));
  try {
    const oversizedDir = path.join(tmpRoot, 'oversized-subdir');
    const writer = createFileSnapshotWriter(oversizedDir);
    const hugeSlug = 'x'.repeat(100_000);
    const listings = Array.from({ length: 180 }, (_, i) => ({
      id: U(i + 1),
      ratingStar: '5.00',
      ratingCount: 0 as const,
      masterId: U(101),
      itemId: U(201),
      itemSlug: hugeSlug,
    }));
    await assert.rejects(
      () => writer(makeValidSnapshot({ listings })),
      /exceeds maximum allowed size/
    );
    assert.equal(existsSync(oversizedDir), false, 'oversized snapshot must not create directory');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5771 createFileSnapshotWriter rejects symlinks, writes exclusive O_NOFOLLOW 0o600, and verifies regular-file readback', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5771-fs-'));
  try {
    // 1. Symlinked snapshot directory rejected before writing
    const realTargetDir = path.join(tmpRoot, 'real-target');
    const symlinkDir = path.join(tmpRoot, 'symlink-dir');
    await mkdir(realTargetDir);
    await symlink(realTargetDir, symlinkDir);
    await assert.rejects(
      () => createFileSnapshotWriter(symlinkDir)(makeValidSnapshot()),
      /symbolic link/
    );

    // 2. Nested path under a symlinked ancestor rejected before mkdir
    const nestedUnderSymlink = path.join(symlinkDir, 'child-dir');
    await assert.rejects(
      () => createFileSnapshotWriter(nestedUnderSymlink)(makeValidSnapshot()),
      /symbolic link/
    );
    assert.equal(existsSync(path.join(realTargetDir, 'child-dir')), false);

    // 3. Regular file in ancestor path rejected
    const blockerFile = path.join(tmpRoot, 'not-a-dir');
    await writeFile(blockerFile, 'x', 'utf8');
    await assert.rejects(
      () => createFileSnapshotWriter(path.join(blockerFile, 'sub'))(makeValidSnapshot()),
      /is not a directory/
    );

    // 4. Pre-existing symlink at target snapshot filename rejected
    const snap = makeValidSnapshot({ createdAt: '2026-12-27T10:11:12.345Z' });
    const targetDir = path.join(tmpRoot, 'target-symlink-file');
    await mkdir(targetDir);
    const snapPath = path.join(targetDir, snapshotFileName(new Date(snap.createdAt)));
    await symlink(path.join(tmpRoot, 'does-not-exist.json'), snapPath);
    await assert.rejects(() => createFileSnapshotWriter(targetDir)(snap), /symbolic link/);

    // 5. Real write uses O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW with 0o600 and O_RDONLY | O_NOFOLLOW readback
    const validDir = path.join(tmpRoot, 'valid-snaps');
    const openCalls: Array<{ flags: number; mode: number | undefined }> = [];
    const spyingWriter = createFileSnapshotWriter(validDir, {
      openFn: (async (filePath, flags, mode) => {
        openCalls.push({
          flags: typeof flags === 'number' ? flags : -1,
          mode: typeof mode === 'number' ? mode : undefined,
        });
        return open(filePath, flags, mode);
      }) as typeof open,
    });
    const writtenPath = await spyingWriter(snap);
    assert.equal(path.dirname(writtenPath), path.resolve(validDir));
    assert.equal(openCalls.length, 2);
    const expectedWriteFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0);
    const expectedReadFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    assert.equal(openCalls[0]!.flags, expectedWriteFlags);
    assert.equal(openCalls[0]!.mode, 0o600);
    assert.equal(openCalls[1]!.flags, expectedReadFlags);

    if (process.platform !== 'win32') {
      const fileStat = await stat(writtenPath);
      assert.equal(fileStat.mode & 0o777, 0o600);
    }
    assert.deepEqual(JSON.parse(await readFile(writtenPath, 'utf8')), snap);

    // Duplicate write refuses overwrite with EEXIST
    await assert.rejects(() => spyingWriter(snap), /EEXIST/);

    // 6. ELOOP during write open or readback open maps to symlink error
    const eloopWriteDir = path.join(tmpRoot, 'eloop-write');
    const eloopWriteWriter = createFileSnapshotWriter(eloopWriteDir, {
      openFn: (async () => {
        const err = new Error('too many levels of symbolic links') as NodeJS.ErrnoException;
        err.code = 'ELOOP';
        throw err;
      }) as typeof open,
    });
    await assert.rejects(() => eloopWriteWriter(snap), /must not be a symbolic link/);

    const eloopReadDir = path.join(tmpRoot, 'eloop-read');
    let eloopReadCall = 0;
    const eloopReadWriter = createFileSnapshotWriter(eloopReadDir, {
      openFn: (async (filePath, flags, mode) => {
        eloopReadCall += 1;
        if (eloopReadCall === 2) {
          const err = new Error('too many levels of symbolic links') as NodeJS.ErrnoException;
          err.code = 'ELOOP';
          throw err;
        }
        return open(filePath, flags, mode);
      }) as typeof open,
    });
    await assert.rejects(() => eloopReadWriter(snap), /must not be a symbolic link/);

    // 6b. Intermediate ancestor swapped to a symlink during mkdir is caught on post-mkdir walk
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

    // 7. Non-regular file from fstat().isFile() during readback is rejected
    const nonRegDir = path.join(tmpRoot, 'non-regular-readback');
    let nonRegCall = 0;
    const nonRegWriter = createFileSnapshotWriter(nonRegDir, {
      openFn: (async (filePath, flags, mode) => {
        nonRegCall += 1;
        const handle = await open(filePath, flags, mode);
        if (nonRegCall === 2) {
          return {
            async stat() {
              return { isFile: () => false, size: 10 };
            },
            read: handle.read.bind(handle),
            close: handle.close.bind(handle),
          } as unknown as Awaited<ReturnType<typeof open>>;
        }
        return handle;
      }) as typeof open,
    });
    await assert.rejects(() => nonRegWriter(snap), /is not a regular file/);

    // 8. Oversized file detected during bounded readback is rejected
    const hugeReadbackDir = path.join(tmpRoot, 'huge-readback');
    let hugeCall = 0;
    const hugeReadbackWriter = createFileSnapshotWriter(hugeReadbackDir, {
      openFn: (async (filePath, flags, mode) => {
        hugeCall += 1;
        const handle = await open(filePath, flags, mode);
        if (hugeCall === 2) {
          return {
            async stat() {
              return { isFile: () => true, size: MAX_SNAPSHOT_BYTES + 1 };
            },
            read: handle.read.bind(handle),
            close: handle.close.bind(handle),
          } as unknown as Awaited<ReturnType<typeof open>>;
        }
        return handle;
      }) as typeof open,
    });
    await assert.rejects(() => hugeReadbackWriter(snap), /exceeds maximum allowed size/);

    // 8b. Streaming read exceeding MAX_SNAPSHOT_BYTES despite small fstat().size is rejected
    const streamHugeDir = path.join(tmpRoot, 'stream-huge-readback');
    let streamHugeCall = 0;
    const streamHugeWriter = createFileSnapshotWriter(streamHugeDir, {
      openFn: (async (filePath, flags, mode) => {
        streamHugeCall += 1;
        const handle = await open(filePath, flags, mode);
        if (streamHugeCall === 2) {
          return {
            async stat() {
              return { isFile: () => true, size: 100 };
            },
            async read(buf: Buffer, _offset: number, length: number) {
              return { bytesRead: length, buffer: buf };
            },
            close: handle.close.bind(handle),
          } as unknown as Awaited<ReturnType<typeof open>>;
        }
        return handle;
      }) as typeof open,
    });
    await assert.rejects(() => streamHugeWriter(snap), /exceeds maximum allowed size/);

    // 9. Mismatched readback content is rejected
    const mismatchDir = path.join(tmpRoot, 'mismatch-readback');
    let mismatchCall = 0;
    const mismatchWriter = createFileSnapshotWriter(mismatchDir, {
      openFn: (async (filePath, flags, mode) => {
        mismatchCall += 1;
        const handle = await open(filePath, flags, mode);
        if (mismatchCall === 2) {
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
        }
        return handle;
      }) as typeof open,
    });
    await assert.rejects(() => mismatchWriter(snap), /does not read back as written/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 3. clearZeroCountStarsWith programmatic validation                          */
/* -------------------------------------------------------------------------- */

test('#5771 clearZeroCountStarsWith rejects null/non-plain args without raw TypeError and validates all programmatic fields', async () => {
  const { client, reads, writes, rpcs } = makeCountingClient([defaultProductRow()]);

  // Null args without writer must throw structured validation error (not TypeError on args.snapshotDir)
  await assert.rejects(
    () => clearZeroCountStarsWith(client, null as never),
    err =>
      err instanceof Error &&
      !(err instanceof TypeError) &&
      /clearZeroCountStarsWith requires a plain args object/.test(err.message)
  );

  // Other non-plain args
  for (const badArgs of [
    undefined,
    [],
    'apply',
    42,
    Object.create({ apply: false }),
    JSON.parse('{"__proto__":{"polluted":true},"apply":false}'),
    revokedProxy(),
  ]) {
    await assert.rejects(
      () => clearZeroCountStarsWith(client, badArgs as unknown as ClearStarsArgs),
      /requires a plain args object/
    );
  }

  // Missing or non-boolean apply
  for (const badApply of [undefined, 'true', 1, null, {}]) {
    await assert.rejects(
      () => clearZeroCountStarsWith(client, { apply: badApply } as unknown as ClearStarsArgs),
      /requires args\.apply/
    );
  }

  // Throwing getters and write-only accessors on args fields must not leak secrets
  for (const key of ['apply', 'expect', 'planHash', 'snapshotDir'] as const) {
    const base: Record<string, unknown> = { apply: true, expect: 1 };
    const bad = throwingGetter(base, key);
    await assert.rejects(
      () => clearZeroCountStarsWith(client, bad as unknown as ClearStarsArgs),
      err =>
        err instanceof Error &&
        new RegExp(`args\\.${key} could not be read`).test(err.message) &&
        !err.message.includes('SECRET_')
    );

    const writeOnly: Record<string, unknown> = { apply: true, expect: 1 };
    Object.defineProperty(writeOnly, key, {
      enumerable: true,
      configurable: true,
      set(_v: unknown) {
        // intentionally write-only
      },
    });
    await assert.rejects(
      () => clearZeroCountStarsWith(client, writeOnly as unknown as ClearStarsArgs),
      new RegExp(`args\\.${key} could not be read`)
    );
  }

  // Invalid expect (non-integer, negative, -0, non-safe-integer, non-number) even when apply: false
  for (const badExpect of [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
    Number.MAX_SAFE_INTEGER + 1,
    '1',
    null,
    true,
  ]) {
    await assert.rejects(
      () =>
        clearZeroCountStarsWith(client, {
          apply: false,
          expect: badExpect as unknown as number,
        }),
      /args\.expect must be a non-negative safe integer/
    );
  }

  // apply: true without expect
  await assert.rejects(
    () => clearZeroCountStarsWith(client, { apply: true }),
    /--apply needs --expect/
  );

  // planHash when apply: false
  await assert.rejects(
    () =>
      clearZeroCountStarsWith(client, {
        apply: false,
        planHash: '0123456789abcdef',
      }),
    /--plan-hash only goes with --apply/
  );

  // snapshotDir when apply: false
  await assert.rejects(
    () =>
      clearZeroCountStarsWith(client, {
        apply: false,
        snapshotDir: 'purge-backup',
      }),
    /--snapshot-dir only goes with --apply/
  );

  // Invalid snapshotDir when apply: true
  for (const badDir of ['', '   ', '../evil', 'snap\x00', 'snap\uD800', 'a'.repeat(1025), 123]) {
    await assert.rejects(
      () =>
        clearZeroCountStarsWith(client, {
          apply: true,
          expect: 1,
          snapshotDir: badDir as unknown as string,
        }),
      /args\.snapshotDir/
    );
  }

  // Non-function writeSnapshot when provided
  for (const badWriter of [null, 'fn', 123, {}]) {
    await assert.rejects(
      () =>
        clearZeroCountStarsWith(client, { apply: false }, badWriter as unknown as SnapshotWriter),
      /requires a snapshot writer/
    );
  }

  // None of the validation failures above should touch Supabase
  assert.equal(reads.length, 0);
  assert.equal(writes.length, 0);
  assert.equal(rpcs.length, 0);
});

test('#5771 clearZeroCountStarsWith ignores polluted Object.prototype properties', async () => {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = ['apply', 'expect', 'planHash', 'snapshotDir'];
  const { client, reads } = makeCountingClient([defaultProductRow()]);
  try {
    proto.apply = true;
    proto.expect = 1;
    proto.planHash = '0123456789abcdef';
    proto.snapshotDir = 'purge-backup';

    // Empty object must not inherit apply
    await assert.rejects(
      () => clearZeroCountStarsWith(client, {} as unknown as ClearStarsArgs),
      /requires args\.apply/
    );
    // { apply: true } must not inherit expect
    await assert.rejects(
      () => clearZeroCountStarsWith(client, { apply: true }),
      /--apply needs --expect/
    );
    // { apply: false } must not inherit planHash or snapshotDir and succeeds as dry-run
    const dry = await clearZeroCountStarsWith(client, { apply: false });
    assert.equal(dry.written, 0);
    assert.equal(dry.snapshotPath, null);
    assert.ok(reads.length > 0);
  } finally {
    for (const k of keys) {
      delete proto[k];
    }
  }
});

test('#5771 clearZeroCountStarsWith rejects invalid snapshotPath before any DB write and supports default file writer', async () => {
  for (const badPath of [
    null,
    undefined,
    '',
    '   ',
    123,
    {},
    'snap\n.json',
    'snap\x00.json',
    'snap\uD800.json',
    'x'.repeat(4097),
  ]) {
    const { client, writes, rpcs } = makeCountingClient([defaultProductRow()]);
    await assert.rejects(
      () =>
        clearZeroCountStarsWith(client, { apply: true, expect: 1 }, async () => {
          return badPath as unknown as string;
        }),
      /invalid snapshotPath/,
      `should reject snapshotPath=${String(badPath)}`
    );
    assert.deepEqual(writes, []);
    assert.deepEqual(rpcs, []);
  }

  // Default writer (writeSnapshot omitted) uses validated args.snapshotDir
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5771-default-writer-'));
  try {
    const snapDir = path.join(tmpRoot, 'snaps');
    const { client, writes, rpcs } = makeCountingClient([defaultProductRow()]);
    const res = await clearZeroCountStarsWith(client, {
      apply: true,
      expect: 1,
      snapshotDir: snapDir,
    });
    assert.equal(res.written, 1);
    assert.equal(res.refreshed, 2);
    assert.ok(res.snapshotPath !== null);
    assert.equal(path.dirname(res.snapshotPath), path.resolve(snapDir));
    if (process.platform !== 'win32') {
      const st = await stat(res.snapshotPath);
      assert.equal(st.mode & 0o777, 0o600);
    }
    assert.equal(writes.length, 1);
    assert.equal(rpcs.length, 2);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 4. buildStarSnapshot, snapshotFileName, safeErrorMessage                    */
/* -------------------------------------------------------------------------- */

test('#5771 buildStarSnapshot, snapshotFileName, and safeErrorMessage handle invalid inputs safely', () => {
  const emptyPlan = { listings: [], skipped: [], masterIds: [], itemIds: [] };
  assert.throws(() => buildStarSnapshot(emptyPlan, new Date('invalid')), /valid Date/);
  assert.throws(() => snapshotFileName(new Date('invalid')), /valid Date/);
  assert.throws(() => snapshotFileName(null as unknown as Date), /valid Date/);

  assert.equal(safeErrorMessage(new Error('plain failure')), 'plain failure');
  assert.equal(safeErrorMessage(new Error('line1\r\nline2\x00\uD800')), 'line1 line2 \uFFFD');
  assert.equal(safeErrorMessage(new Error('\n\t\r')), 'unknown error');
  assert.equal(safeErrorMessage(Object.create(null)), 'unknown error');
  assert.equal(safeErrorMessage(revokedProxy()), 'unknown error');

  const throwingErr = new Error('ignored');
  Object.defineProperty(throwingErr, 'message', {
    get() {
      throw new Error('SECRET_MESSAGE_GETTER');
    },
  });
  assert.equal(safeErrorMessage(throwingErr), 'unknown error');
  assert.ok(safeErrorMessage('a'.repeat(5000)).length <= 2000);
});
