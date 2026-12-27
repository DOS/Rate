/**
 * DOS/Rate#5833 (Wave 183): hardening tests for `split-listings.ts`:
 * - Explicit `args.revert !== undefined` rejection in both `splitListings(args)` (before env /
 *   Supabase client creation) and `runSplit(store, keyOf, args)` (before any store or snapshot call)
 * - Rejection of contradictory programmatic flag combinations in `splitListings(args)` and `runSplit`
 * - `readRegularFileUtf8NoFollow` POSIX `O_NONBLOCK` open flag, `EISDIR` mapping,
 *   `!st.isSymbolicLink()` check, strict `bytesRead` validation, and `handle.close()` error hygiene
 * - Static hygiene guard (zero Unicode em/en-dashes)
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createSplitSnapshotWriter,
  parseSplitArgs,
  readSplitSnapshotFileBounded,
  runSplit,
  splitListings,
  type SplitArgs,
  type SplitSnapshot,
  type SplitStore,
} from '../jobs/split-listings.js';

const OLD = 'apple:macbook-air-m5-13:1024gb';
const NEW24 = 'apple:macbook-air-m5-13-24gb-ram:1024gb';
const VALID_MOVES = [{ listingId: 'l1', newKey: NEW24 }] as const;

function makeValidSnapshot(overrides: Partial<SplitSnapshot> = {}): SplitSnapshot {
  return {
    version: 1,
    createdAt: '2026-12-27T18:00:00.000Z',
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

function makePoisonStore(): { store: SplitStore; getCalls: () => number } {
  let calls = 0;
  const fail = (name: string) => () => {
    calls += 1;
    throw new Error(`store.${name} must not be called`);
  };
  const store: SplitStore = {
    findMasterByKey: fail('findMasterByKey'),
    listListingsByIds: fail('listListingsByIds'),
    listListings: fail('listListings'),
    merchantNames: fail('merchantNames'),
    moveListings: fail('moveListings'),
    refreshStats: fail('refreshStats'),
    categorySlug: fail('categorySlug'),
    findItemByKey: fail('findItemByKey'),
    itemHasPublishedMaster: fail('itemHasPublishedMaster'),
    findMasterBySlug: fail('findMasterBySlug'),
    createMaster: fail('createMaster'),
  };
  return { store, getCalls: () => calls };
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

function makeFakeHandle(opts: {
  isFile?: boolean;
  isSymbolicLink?: boolean;
  size?: number;
  chunks?: readonly Buffer[];
  readImpl?: (buf: Buffer, offset: number, length: number) => Promise<unknown>;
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
      if (opts.closeErr) throw opts.closeErr;
    },
  };
  return {
    handle: handle as unknown as Awaited<ReturnType<typeof open>>,
    isClosed: () => closed,
  };
}

/* -------------------------------------------------------------------------- */
/* 1. Explicit args.revert rejection in splitListings and runSplit            */
/* -------------------------------------------------------------------------- */

test('#5833 splitListings rejects args.revert before touching env or creating a Supabase client', async () => {
  // Exact Wave 181 P2 bug: programmatic revert combined with apply/moves/expect
  await assert.rejects(
    () =>
      splitListings({
        from: OLD,
        moves: VALID_MOVES,
        suggest: false,
        apply: true,
        expect: 1,
        revert: 'purge-backup/snap.json',
      }),
    /does not run --revert/
  );

  // Direct output of parseSplitArgs(['--revert', ...]) (from === '')
  await assert.rejects(
    () => splitListings(parseSplitArgs(['--revert', 'purge-backup/snap.json'])),
    /does not run --revert/
  );

  // Non-string / empty / falsy revert values still fail closed
  for (const badRevert of ['', null, false, 0, 123, {}]) {
    await assert.rejects(
      () =>
        splitListings({
          from: OLD,
          moves: VALID_MOVES,
          suggest: false,
          apply: false,
          revert: badRevert as unknown as string,
        }),
      /does not run --revert/,
      `splitListings should reject revert=${JSON.stringify(badRevert)}`
    );
  }

  // Throwing and write-only revert getters fail closed without leaking secrets
  await assert.rejects(
    () =>
      splitListings(
        throwingGetter(
          { from: OLD, moves: VALID_MOVES, suggest: false, apply: false },
          'revert'
        ) as unknown as SplitArgs
      ),
    err =>
      err instanceof Error &&
      /unreadable args\.revert/.test(err.message) &&
      !err.message.includes('SECRET_')
  );
  await assert.rejects(
    () =>
      splitListings(
        writeOnlyProp(
          { from: OLD, moves: VALID_MOVES, suggest: false, apply: false },
          'revert'
        ) as unknown as SplitArgs
      ),
    /unreadable args\.revert/
  );
});

test('#5833 runSplit rejects args.revert and contradictory flags before touching store or snapshot writer', async () => {
  const { store, getCalls } = makePoisonStore();
  let snapshotWrites = 0;
  const writeSnapshot = async () => {
    snapshotWrites += 1;
    return 'snap.json';
  };

  // Wave 181 P2 bug in runSplit
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        {
          from: OLD,
          moves: VALID_MOVES,
          suggest: false,
          apply: true,
          expect: 1,
          revert: 'purge-backup/snap.json',
        },
        { writeSnapshot }
      ),
    /does not run --revert/
  );

  // Direct parseSplitArgs(['--revert', ...]) output
  await assert.rejects(
    () => runSplit(store, () => '', parseSplitArgs(['--revert', 'snap.json']), { writeSnapshot }),
    /does not run --revert/
  );

  // Empty / falsy non-undefined revert values
  for (const badRevert of ['', null, false, 0]) {
    await assert.rejects(
      () =>
        runSplit(
          store,
          () => '',
          {
            from: OLD,
            moves: VALID_MOVES,
            suggest: false,
            apply: false,
            revert: badRevert as unknown as string,
          },
          { writeSnapshot }
        ),
      /does not run --revert/
    );
  }

  // Throwing / write-only revert getter and non-plain args
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        throwingGetter(
          { from: OLD, moves: VALID_MOVES, suggest: false, apply: false },
          'revert'
        ) as unknown as SplitArgs,
        { writeSnapshot }
      ),
    err =>
      err instanceof Error &&
      /unreadable args\.revert/.test(err.message) &&
      !err.message.includes('SECRET_')
  );
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        writeOnlyProp(
          { from: OLD, moves: VALID_MOVES, suggest: false, apply: false },
          'revert'
        ) as unknown as SplitArgs,
        { writeSnapshot }
      ),
    /unreadable args\.revert/
  );
  for (const badArgs of [null, undefined, [], Object.create({ from: OLD })]) {
    await assert.rejects(
      () => runSplit(store, () => '', badArgs as unknown as SplitArgs, { writeSnapshot }),
      /plain args object/
    );
  }

  // Contradictory flags, non-boolean truthy flags, unsafe keys, and stateful getter TOCTOU
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        { from: OLD, suggest: true, apply: true, expect: 1 },
        { writeSnapshot }
      ),
    /--suggest only prints a plan/
  );
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        { from: OLD, suggest: true, apply: false, expect: 1 },
        { writeSnapshot }
      ),
    /--suggest only prints a plan/
  );
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        { from: OLD, suggest: true, apply: false, expectCreates: 0 },
        { writeSnapshot }
      ),
    /--suggest only prints a plan/
  );
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        { from: OLD, suggest: false, apply: true, expect: 1 },
        { writeSnapshot }
      ),
    /requires exactly one of moves or suggest/
  );
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        { from: OLD, suggest: true, apply: false, createTargets: true },
        { writeSnapshot }
      ),
    /createTargets goes with moves/
  );
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        { from: OLD, suggest: false, apply: false, createTargets: true },
        { writeSnapshot }
      ),
    /createTargets goes with moves/
  );
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        { from: OLD, moves: VALID_MOVES, suggest: true, apply: false },
        { writeSnapshot }
      ),
    /requires exactly one of moves or suggest/
  );
  // Non-boolean truthy flags and non-array moves rejected strictly
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        {
          from: OLD,
          moves: VALID_MOVES,
          suggest: false,
          apply: true,
          expect: 1,
          createTargets: 1 as unknown as boolean,
        },
        { writeSnapshot }
      ),
    /args\.createTargets to be a boolean/
  );
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        {
          from: OLD,
          moves: {} as unknown as SplitArgs['moves'],
          suggest: false,
          apply: false,
        },
        { writeSnapshot }
      ),
    /args\.moves to be an array/
  );
  // Unsafe own prototype keys rejected
  for (const unsafeKey of ['__proto__', 'constructor', 'prototype'] as const) {
    const hostile = JSON.parse(
      `{"${unsafeKey}":{"polluted":true},"from":"${OLD}","suggest":true,"apply":false}`
    ) as SplitArgs;
    await assert.rejects(() => runSplit(store, () => '', hostile, { writeSnapshot }), /unsafe/);
  }
  // Throwing getter on args.expect fails closed without leaking secret
  await assert.rejects(
    () =>
      runSplit(
        store,
        () => '',
        throwingGetter(
          { from: OLD, moves: VALID_MOVES, suggest: false, apply: false },
          'expect'
        ) as unknown as SplitArgs,
        { writeSnapshot }
      ),
    err =>
      err instanceof Error &&
      /unreadable args properties/.test(err.message) &&
      !err.message.includes('SECRET_')
  );
  // Stateful getter TOCTOU: apply flips from false -> true on second read; single-read prevents apply
  let applyReads = 0;
  const statefulArgs = {
    from: OLD,
    moves: VALID_MOVES,
    suggest: false,
    get apply() {
      applyReads += 1;
      return applyReads > 1;
    },
  } as unknown as SplitArgs;
  const dryRes = await runSplit(
    {
      ...store,
      async findMasterByKey() {
        return {
          id: `m-${OLD}`,
          model_key: OLD,
          slug: 's',
          status: 'published',
          item_id: `i-${OLD}`,
          category_id: 'cat',
        };
      },
      async listListingsByIds() {
        return [];
      },
      async merchantNames() {
        return new Map();
      },
    },
    () => '',
    statefulArgs,
    { writeSnapshot }
  );
  assert.equal(dryRes.dryRun, true);
  assert.equal(applyReads, 1, 'args.apply must be read exactly once');

  assert.equal(getCalls(), 0, 'store must never be called on rejected args');
  assert.equal(snapshotWrites, 0, 'snapshot writer must never be called on rejected args');
});

/* -------------------------------------------------------------------------- */
/* 2. Contradictory programmatic flag combinations in splitListings           */
/* -------------------------------------------------------------------------- */

test('#5833 splitListings rejects contradictory programmatic flag combinations before touching env', async () => {
  const cases: ReadonlyArray<readonly [string, SplitArgs, RegExp]> = [
    [
      'suggest + apply',
      { from: OLD, suggest: true, apply: true, expect: 1 },
      /--suggest only prints a plan/,
    ],
    [
      'suggest + apply without expect',
      { from: OLD, suggest: true, apply: true },
      /--suggest only prints a plan/,
    ],
    ['suggest + expect', { from: OLD, suggest: true, apply: false, expect: 1 }, /--suggest/],
    [
      'suggest + expectCreates',
      { from: OLD, suggest: true, apply: false, expectCreates: 0 },
      /--suggest/,
    ],
    [
      'suggest + snapshotDir',
      { from: OLD, suggest: true, apply: false, snapshotDir: 'purge-backup' },
      /--suggest/,
    ],
    [
      'createTargets + suggest',
      { from: OLD, suggest: true, apply: false, createTargets: true },
      /createTargets goes with args\.moves/,
    ],
    [
      'createTargets without moves',
      { from: OLD, suggest: false, apply: false, createTargets: true },
      /createTargets goes with args\.moves/,
    ],
    [
      'both moves and suggest',
      { from: OLD, moves: VALID_MOVES, suggest: true, apply: false },
      /exactly one of args\.moves or args\.suggest/,
    ],
    [
      'neither moves nor suggest',
      { from: OLD, suggest: false, apply: false },
      /exactly one of args\.moves or args\.suggest/,
    ],
    [
      'empty moves array',
      { from: OLD, moves: [], suggest: false, apply: false },
      /needs at least one move/,
    ],
    [
      'apply without expect',
      { from: OLD, moves: VALID_MOVES, suggest: false, apply: true },
      /apply needs expect/,
    ],
    [
      'expect without apply',
      { from: OLD, moves: VALID_MOVES, suggest: false, apply: false, expect: 1 },
      /args\.expect only goes with args\.apply/,
    ],
    [
      'expectCreates without apply',
      { from: OLD, moves: VALID_MOVES, suggest: false, apply: false, expectCreates: 0 },
      /args\.expectCreates only goes with args\.apply/,
    ],
    [
      'snapshotDir without apply',
      {
        from: OLD,
        moves: VALID_MOVES,
        suggest: false,
        apply: false,
        snapshotDir: 'purge-backup',
      },
      /args\.snapshotDir only goes with args\.apply/,
    ],
  ];

  for (const [label, args, pattern] of cases) {
    await assert.rejects(
      () => splitListings(args),
      pattern,
      `splitListings should reject ${label}`
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 3. readRegularFileUtf8NoFollow O_NONBLOCK, EISDIR, isSymbolicLink, bytesRead */
/* -------------------------------------------------------------------------- */

test('#5833 readRegularFileUtf8NoFollow passes O_NONBLOCK, maps EISDIR, checks isSymbolicLink, validates bytesRead, and handles close errors', async () => {
  const expectedFlags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5833-nonblock-'));

  try {
    const snap = makeValidSnapshot();
    const validFile = path.join(tmpRoot, 'valid.json');
    const validJson = `${JSON.stringify(snap, null, 2)}\n`;
    await writeFile(validFile, validJson, 'utf8');

    // 1. readSplitSnapshotFileBounded passes O_RDONLY | O_NOFOLLOW | O_NONBLOCK
    const readOpenFlags: number[] = [];
    const readBack = await readSplitSnapshotFileBounded(validFile, {
      openFn: (async (filePath, flags, mode) => {
        readOpenFlags.push(typeof flags === 'number' ? flags : -1);
        return open(filePath, flags, mode);
      }) as typeof open,
    });
    assert.equal(readBack, validJson);
    assert.deepEqual(readOpenFlags, [expectedFlags]);

    // 2. createSplitSnapshotWriter read-back also passes O_RDONLY | O_NOFOLLOW | O_NONBLOCK
    const writerDir = path.join(tmpRoot, 'writer-snaps');
    const writerOpenFlags: number[] = [];
    const writer = createSplitSnapshotWriter(writerDir, {
      openFn: (async (filePath, flags, mode) => {
        writerOpenFlags.push(typeof flags === 'number' ? flags : -1);
        return open(filePath, flags, mode);
      }) as typeof open,
    });
    await writer(snap);
    assert.deepEqual(writerOpenFlags, [expectedFlags]);

    // 3. EISDIR from openFn maps to "is not a regular file" on both read and write paths
    const eisdirOpen = (async () => {
      const err = new Error('illegal operation on a directory') as NodeJS.ErrnoException;
      err.code = 'EISDIR';
      throw err;
    }) as typeof open;

    await assert.rejects(
      () => readSplitSnapshotFileBounded(validFile, { openFn: eisdirOpen }),
      /snapshot file is not a regular file/
    );
    await assert.rejects(
      () =>
        createSplitSnapshotWriter(path.join(tmpRoot, 'eisdir-writer'), { openFn: eisdirOpen })(
          snap
        ),
      /snapshot is not a regular file/
    );

    // 4. fstat reporting isSymbolicLink() === true is rejected even if isFile() === true, and closes handle
    const symlinkHandle = makeFakeHandle({ isFile: true, isSymbolicLink: true, size: 10 });
    await assert.rejects(
      () =>
        readSplitSnapshotFileBounded(validFile, {
          openFn: (async () => symlinkHandle.handle) as typeof open,
        }),
      /must not be a symbolic link/
    );
    assert.equal(symlinkHandle.isClosed(), true, 'handle must close after symlink rejection');

    // 5. Invalid bytesRead values fail closed and always close handle
    const badReadResults: ReadonlyArray<readonly [string, (length: number) => unknown]> = [
      ['negative bytesRead', () => ({ bytesRead: -1 })],
      ['-0 bytesRead', () => ({ bytesRead: -0 })],
      ['fractional bytesRead', () => ({ bytesRead: 1.5 })],
      ['NaN bytesRead', () => ({ bytesRead: Number.NaN })],
      ['Infinity bytesRead', () => ({ bytesRead: Number.POSITIVE_INFINITY })],
      ['bytesRead > toRead', length => ({ bytesRead: length + 1 })],
      ['string bytesRead', () => ({ bytesRead: '5' })],
      ['undefined bytesRead', () => ({ bytesRead: undefined })],
      ['null readResult', () => null],
      ['throwing bytesRead getter', () => throwingGetter({}, 'bytesRead')],
    ];

    for (const [label, makeResult] of badReadResults) {
      const fh = makeFakeHandle({
        isFile: true,
        isSymbolicLink: false,
        size: 10,
        readImpl: async (_buf, _offset, length) => makeResult(length),
      });
      await assert.rejects(
        () =>
          readSplitSnapshotFileBounded(validFile, {
            openFn: (async () => fh.handle) as typeof open,
          }),
        err =>
          err instanceof Error &&
          /invalid byte count/.test(err.message) &&
          !err.message.includes('SECRET_'),
        `bad bytesRead case: ${label}`
      );
      assert.equal(fh.isClosed(), true, `handle must close on bad bytesRead (${label})`);
    }

    // 6. Multi-chunk read succeeds cleanly and closes handle
    const part1 = Buffer.from(validJson.slice(0, 20), 'utf8');
    const part2 = Buffer.from(validJson.slice(20), 'utf8');
    const multiChunk = makeFakeHandle({
      isFile: true,
      isSymbolicLink: false,
      size: part1.length + part2.length,
      chunks: [part1, part2],
    });
    const decoded = await readSplitSnapshotFileBounded(validFile, {
      openFn: (async () => multiChunk.handle) as typeof open,
    });
    assert.equal(decoded, validJson);
    assert.equal(multiChunk.isClosed(), true);

    // 7. handle.close() error does NOT mask an inner error, and propagates on happy path
    const maskedErrHandle = makeFakeHandle({
      isFile: false,
      isSymbolicLink: false,
      size: 10,
      closeErr: new Error('CLOSE_SHOULD_NOT_MASK'),
    });
    await assert.rejects(
      () =>
        readSplitSnapshotFileBounded(validFile, {
          openFn: (async () => maskedErrHandle.handle) as typeof open,
        }),
      /is not a regular file/
    );
    assert.equal(maskedErrHandle.isClosed(), true);

    const happyCloseErrHandle = makeFakeHandle({
      isFile: true,
      isSymbolicLink: false,
      size: Buffer.byteLength(validJson, 'utf8'),
      chunks: [Buffer.from(validJson, 'utf8')],
      closeErr: new Error('CLOSE_BOOM'),
    });
    await assert.rejects(
      () =>
        readSplitSnapshotFileBounded(validFile, {
          openFn: (async () => happyCloseErrHandle.handle) as typeof open,
        }),
      /CLOSE_BOOM/
    );
    assert.equal(happyCloseErrHandle.isClosed(), true);

    // 8. Real POSIX FIFO TOCTOU test: open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK) returns immediately without hanging and rejects as non-regular file
    if (process.platform !== 'win32') {
      const fifoPath = path.join(tmpRoot, 'pipe.json');
      execFileSync('mkfifo', [fifoPath]);
      await assert.rejects(
        () =>
          readSplitSnapshotFileBounded(fifoPath, {
            lstatFn: (async p => {
              if (String(p) === path.resolve(fifoPath)) {
                return {
                  isSymbolicLink: () => false,
                  isFile: () => true,
                  isDirectory: () => false,
                  size: 16,
                } as unknown as Awaited<ReturnType<typeof lstat>>;
              }
              return lstat(p);
            }) as typeof lstat,
          }),
        /is not a regular file/
      );
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 4. Static hygiene guard                                                    */
/* -------------------------------------------------------------------------- */

test('#5833 static hygiene: zero em/en-dashes and O_NONBLOCK/EISDIR guards present', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const jobPath = path.resolve(here, '../jobs/split-listings.ts');
  const testPath = fileURLToPath(import.meta.url);
  const [jobSrc, testSrc] = await Promise.all([
    readFile(jobPath, 'utf8'),
    readFile(testPath, 'utf8'),
  ]);

  assert.equal(/[\u2013\u2014]/.test(jobSrc), false, 'job file must contain no em/en-dashes');
  assert.equal(/[\u2013\u2014]/.test(testSrc), false, 'test file must contain no em/en-dashes');
  assert.match(jobSrc, /O_NONBLOCK/);
  assert.match(jobSrc, /EISDIR/);
});
