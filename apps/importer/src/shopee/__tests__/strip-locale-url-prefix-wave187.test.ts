/**
 * DOS/Rate#5888 (Wave 187): hardening tests for `strip-locale-url-prefix.ts`.
 * Covers `O_NOFOLLOW | O_NONBLOCK` snapshot read and `0o600` exclusive snapshot write
 * (plus FIFO/symlink/ELOOP rejection, short write loop, cleanup, and backward-compatible
 * `StripSnapshotWriterDeps`), `runStrip` and `stripLocaleUrlPrefix` rejecting `args.revert`,
 * injectable `env` + TOCTOU single-read + custom-`env` secret redaction (`SUPABASE_SECRET_KEY`,
 * `SUPABASE_KEY`, `SUPABASE_URL`, Bearer/JWT, embedded URL credentials), symlink-safe
 * `isDirectExecution` + hostile path bounds, throwing `loadDotenv` resilience, `process.exitCode = 1`,
 * and zero Unicode dashes.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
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
  MAX_SNAPSHOT_FILE_BYTES,
  createStripSnapshotWriter,
  createSupabaseStripStore,
  formatErrorMessage,
  isDirectExecution,
  loadDotenv,
  loadStripSnapshotFile,
  redactSecretPatterns,
  resolveDotenvPaths,
  revertLocaleUrlPrefix,
  runRevert,
  runStrip,
  stripLocaleUrlPrefix,
  URL_TARGETS,
  type StripArgs,
  type StripSnapshot,
  type StripStore,
} from '../jobs/strip-locale-url-prefix.js';
import type { RateSupabaseClient } from '../types.js';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const own = (p: string) => `https://rate.vn${p}`;

function makeSnapshot(overrides: Partial<StripSnapshot> = {}): StripSnapshot {
  return {
    kind: 'strip-locale-url-prefix',
    createdAt: '2026-12-27T14:00:00.000Z',
    rows: [
      {
        table: 'item_relations',
        column: 'source_url',
        id: ID(1),
        old_url: own('/vi/chains/starbucks'),
        new_url: own('/chains/starbucks'),
      },
    ],
    ...overrides,
  };
}

function makeNoopStore(onCall?: (method: string) => void): StripStore {
  return {
    async listCandidateRows() {
      onCall?.('listCandidateRows');
      return [];
    },
    async findIdByUrl() {
      onCall?.('findIdByUrl');
      return null;
    },
    async readUrl() {
      onCall?.('readUrl');
      return null;
    },
    async updateUrl() {
      onCall?.('updateUrl');
      return false;
    },
  };
}

function makeFakeSupabaseClient(onQuery?: (table: string) => unknown): RateSupabaseClient {
  const client = {
    from(table: string) {
      const chain: Record<string, unknown> = {};
      for (const name of ['select', 'update', 'eq', 'ilike', 'gt', 'order', 'limit']) {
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

/* ------------------------------------------------------------------------------------------ */
/* File IO: O_NOFOLLOW | O_NONBLOCK read & 0o600 exclusive snapshot write                     */
/* ------------------------------------------------------------------------------------------ */

test('#5888 createStripSnapshotWriter uses O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_NONBLOCK 0o600, full write loop, FIFO/symlink/ELOOP guards, and backward-compatible writeFileFn', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5888-writer-'));
  try {
    const snap = makeSnapshot();
    const snapFilename = 'strip-locale-url-prefix-2026-12-27T14-00-00-000Z.json';
    const expectedNoFollow = fsConstants.O_NOFOLLOW ?? 0;
    const expectedNonBlock = fsConstants.O_NONBLOCK ?? 0;

    // 1. Default writer: open flags, 0o600 mode, actual file permissions, and O_RDONLY read-back
    const snapDir = path.join(tmpRoot, 'valid-snaps');
    const seenOpens: Array<{ flags: number; mode: number | undefined }> = [];
    const writer = createStripSnapshotWriter(snapDir, {
      openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
        seenOpens.push({ flags: typeof flags === 'number' ? flags : 0, mode });
        return open(filePath, flags, mode);
      }) as typeof open,
    });
    const writtenPath = await writer(snap);
    assert.equal(path.dirname(writtenPath), path.resolve(snapDir));
    assert.equal(seenOpens.length, 2);

    const writeOpenFlags = seenOpens[0]!.flags;
    assert.equal(
      writeOpenFlags & (fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL),
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
    );
    assert.equal(writeOpenFlags & expectedNoFollow, expectedNoFollow);
    assert.equal(writeOpenFlags & expectedNonBlock, expectedNonBlock);
    assert.equal(seenOpens[0]!.mode, 0o600);

    const readOpenFlags = seenOpens[1]!.flags;
    assert.equal(readOpenFlags & expectedNoFollow, expectedNoFollow);
    assert.equal(readOpenFlags & expectedNonBlock, expectedNonBlock);

    if (process.platform !== 'win32') {
      const st = await stat(writtenPath);
      assert.equal(st.mode & 0o777, 0o600, 'snapshot file must have 0o600 permissions');
    }

    // 2. Short write loop: handle.write writing small chunks completes the full payload
    const chunkDir = path.join(tmpRoot, 'chunk-snaps');
    let writeCalls = 0;
    const chunkWriter = createStripSnapshotWriter(chunkDir, {
      openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
        const realHandle = await open(filePath, flags, mode);
        if (typeof flags === 'number' && (flags & fsConstants.O_WRONLY) !== 0) {
          return {
            stat: () => realHandle.stat(),
            async write(buf: Buffer, offset: number, length: number, pos: number | null) {
              writeCalls += 1;
              const sliceLen = Math.min(length, 19);
              return realHandle.write(buf, offset, sliceLen, pos);
            },
            close: () => realHandle.close(),
          } as unknown as Awaited<ReturnType<typeof open>>;
        }
        return realHandle;
      }) as typeof open,
    });
    const chunkPath = await chunkWriter(snap);
    assert.ok(writeCalls > 1, 'short write loop must call handle.write multiple times');
    assert.deepEqual(await loadStripSnapshotFile(chunkPath), snap);

    // 3. ELOOP from openFn fails closed as symbolic link error
    const eloopDir = path.join(tmpRoot, 'eloop-snaps');
    const eloopWriter = createStripSnapshotWriter(eloopDir, {
      openFn: (async () => {
        const err = new Error('ELOOP') as NodeJS.ErrnoException;
        err.code = 'ELOOP';
        throw err;
      }) as typeof open,
    });
    await assert.rejects(() => eloopWriter(snap), /must not be a symbolic link/);

    // 4. Non-regular handle.stat() fails closed and closes handle in finally
    const nonRegDir = path.join(tmpRoot, 'nonreg-snaps');
    let nonRegClosed = false;
    const nonRegWriter = createStripSnapshotWriter(nonRegDir, {
      openFn: (async () =>
        ({
          async stat() {
            return { isFile: () => false, isSymbolicLink: () => false, size: 0 };
          },
          async write() {
            throw new Error('must not write to non-regular handle');
          },
          async close() {
            nonRegClosed = true;
          },
        }) as unknown as Awaited<ReturnType<typeof open>>) as typeof open,
    });
    await assert.rejects(() => nonRegWriter(snap), /is not a regular file/);
    assert.equal(nonRegClosed, true, 'handle must be closed in finally');

    // 5. Rejects pre-existing symlink target without modifying decoy
    const symTargetDir = path.join(tmpRoot, 'sym-target-dir');
    await mkdir(symTargetDir, { recursive: true });
    const decoy = path.join(tmpRoot, 'decoy.json');
    await writeFile(decoy, 'decoy-data', 'utf8');
    await symlink(decoy, path.join(symTargetDir, snapFilename));
    await assert.rejects(() => createStripSnapshotWriter(symTargetDir)(snap), /symbolic link/);
    assert.equal(await readFile(decoy, 'utf8'), 'decoy-data');

    // 6. Rejects pre-existing FIFO target without hanging (POSIX)
    if (process.platform !== 'win32') {
      const fifoDir = path.join(tmpRoot, 'fifo-write-dir');
      await mkdir(fifoDir, { recursive: true });
      execFileSync('mkfifo', [path.join(fifoDir, snapFilename)]);
      await assert.rejects(() => createStripSnapshotWriter(fifoDir)(snap), /is not a regular file/);
    }

    // 7. Cleans up partial file on handle.write failure and on read-back mismatch
    const partialDir = path.join(tmpRoot, 'partial-dir');
    let partialClosed = false;
    await assert.rejects(
      () =>
        createStripSnapshotWriter(partialDir, {
          openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
            const realHandle = await open(filePath, flags, mode);
            return {
              stat: () => realHandle.stat(),
              async write() {
                throw new Error('simulated ENOSPC');
              },
              async close() {
                partialClosed = true;
                await realHandle.close();
              },
            } as unknown as Awaited<ReturnType<typeof open>>;
          }) as typeof open,
        })(snap),
      /simulated ENOSPC/
    );
    assert.equal(partialClosed, true);
    await assert.rejects(() => stat(path.join(partialDir, snapFilename)), { code: 'ENOENT' });

    const mismatchDir = path.join(tmpRoot, 'mismatch-dir');
    let openCall = 0;
    await assert.rejects(
      () =>
        createStripSnapshotWriter(mismatchDir, {
          openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
            openCall += 1;
            if (openCall === 1) return open(filePath, flags, mode);
            let served = false;
            const bad = Buffer.from('{"corrupt":true}\n', 'utf8');
            return {
              async stat() {
                return { isFile: () => true, isSymbolicLink: () => false, size: bad.length };
              },
              async read(buf: Buffer, offset: number, length: number) {
                if (served) return { bytesRead: 0, buffer: buf };
                served = true;
                return { bytesRead: bad.copy(buf, offset, 0, Math.min(length, bad.length)) };
              },
              async close() {},
            } as unknown as Awaited<ReturnType<typeof open>>;
          }) as typeof open,
        })(snap),
      /does not read back as written/
    );
    await assert.rejects(() => stat(path.join(mismatchDir, snapFilename)), { code: 'ENOENT' });

    // 8. Pre-existing regular snapshot file fails with EEXIST and is neither overwritten nor unlinked
    const existingDir = path.join(tmpRoot, 'existing-snap-dir');
    await mkdir(existingDir, { recursive: true });
    const existingFile = path.join(existingDir, snapFilename);
    await writeFile(existingFile, 'preserve-me', 'utf8');
    let unlinkCalledOnEexist = false;
    await assert.rejects(
      () =>
        createStripSnapshotWriter(existingDir, {
          unlinkFn: (async () => {
            unlinkCalledOnEexist = true;
          }) as unknown as typeof import('node:fs/promises').unlink,
        })(snap),
      { code: 'EEXIST' }
    );
    assert.equal(unlinkCalledOnEexist, false, 'EEXIST must never unlink existing snapshot');
    assert.equal(await readFile(existingFile, 'utf8'), 'preserve-me');

    // 9. Rejects invalid bytesWritten (0, negative, or > remaining) and cleans up partial file
    for (const badBytes of [0, -1, 999_999]) {
      const badWriteDir = path.join(tmpRoot, `bad-bytes-${badBytes}`);
      await assert.rejects(
        () =>
          createStripSnapshotWriter(badWriteDir, {
            openFn: (async (
              filePath: Parameters<typeof open>[0],
              flags?: number,
              mode?: number
            ) => {
              const realHandle = await open(filePath, flags, mode);
              return {
                stat: () => realHandle.stat(),
                async write() {
                  return { bytesWritten: badBytes, buffer: Buffer.alloc(0) };
                },
                close: () => realHandle.close(),
              } as unknown as Awaited<ReturnType<typeof open>>;
            }) as typeof open,
          })(snap),
        /write returned invalid byte count/
      );
      await assert.rejects(() => stat(path.join(badWriteDir, snapFilename)), { code: 'ENOENT' });
    }

    // 10. Backward compatibility: custom writeFileFn + readFileFn still works
    const customDir = path.join(tmpRoot, 'custom-writefile-dir');
    let capturedText = '';
    const customWriter = createStripSnapshotWriter(customDir, {
      writeFileFn: (async (_p: unknown, data: unknown) => {
        capturedText = String(data);
      }) as unknown as typeof writeFile,
      lstatFn: (async (targetPath: Parameters<typeof lstat>[0]) => {
        if (String(targetPath).endsWith('.json')) {
          if (!capturedText) {
            const err = new Error('ENOENT') as NodeJS.ErrnoException;
            err.code = 'ENOENT';
            throw err;
          }
          return {
            isSymbolicLink: () => false,
            isFile: () => true,
            isDirectory: () => false,
          } as Awaited<ReturnType<typeof lstat>>;
        }
        return lstat(targetPath);
      }) as typeof lstat,
      readFileFn: (async () => capturedText) as unknown as typeof readFile,
    });
    const customWritten = await customWriter(snap);
    assert.equal(path.basename(customWritten), snapFilename);
    assert.ok(capturedText.includes('"strip-locale-url-prefix"'));
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5888 loadStripSnapshotFile enforces O_RDONLY|O_NOFOLLOW|O_NONBLOCK, rejects FIFOs/ELOOP/fstat swaps/streaming cap/lone surrogates', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5888-reader-'));
  try {
    const snap = makeSnapshot();
    const snapDir = path.join(tmpRoot, 'snaps');
    const writtenPath = await createStripSnapshotWriter(snapDir)(snap);
    const expectedNoFollow = fsConstants.O_NOFOLLOW ?? 0;
    const expectedNonBlock = fsConstants.O_NONBLOCK ?? 0;

    // 1. Real POSIX FIFO fails fast without blocking
    if (process.platform !== 'win32') {
      const fifoPath = path.join(tmpRoot, 'snap.fifo');
      execFileSync('mkfifo', [fifoPath]);
      await assert.rejects(() => loadStripSnapshotFile(fifoPath), /not a regular file/);
    }

    // 2. Verifies O_NOFOLLOW | O_NONBLOCK flags and rejects fstat non-regular swap (e.g. FIFO swapped after lstat)
    let capturedFlags = 0;
    let closeCalled = false;
    await assert.rejects(
      () =>
        loadStripSnapshotFile(writtenPath, {
          openFn: (async (_p: Parameters<typeof open>[0], flags?: number) => {
            capturedFlags = typeof flags === 'number' ? flags : 0;
            return {
              async stat() {
                return { isFile: () => false, isSymbolicLink: () => false, size: 10 };
              },
              async read() {
                return { bytesRead: 0, buffer: Buffer.alloc(0) };
              },
              async close() {
                closeCalled = true;
              },
            } as unknown as Awaited<ReturnType<typeof open>>;
          }) as typeof open,
        }),
      /not a regular file/
    );
    assert.equal(capturedFlags & expectedNoFollow, expectedNoFollow);
    assert.equal(capturedFlags & expectedNonBlock, expectedNonBlock);
    assert.equal(closeCalled, true);

    // 3. ELOOP from openFn fails closed as symbolic link
    await assert.rejects(
      () =>
        loadStripSnapshotFile(writtenPath, {
          openFn: (async () => {
            const err = new Error('ELOOP') as NodeJS.ErrnoException;
            err.code = 'ELOOP';
            throw err;
          }) as typeof open,
        }),
      /must not be a symbolic link/
    );

    // 4. Streaming size cap rejects growing file even when fstat reports small size
    let streamClosed = false;
    await assert.rejects(
      () =>
        loadStripSnapshotFile(writtenPath, {
          openFn: (async () =>
            ({
              async stat() {
                return { isFile: () => true, isSymbolicLink: () => false, size: 32 };
              },
              async read(buf: Buffer, offset: number, length: number) {
                buf.fill(0x20, offset, offset + length);
                return { bytesRead: length, buffer: buf };
              },
              async close() {
                streamClosed = true;
              },
            }) as unknown as Awaited<ReturnType<typeof open>>) as typeof open,
        }),
      new RegExp(`exceeds maximum allowed size.*${MAX_SNAPSHOT_FILE_BYTES}`)
    );
    assert.equal(streamClosed, true);

    // 5. Rejects JSON-escaped lone UTF-16 surrogates
    const lonePath = path.join(tmpRoot, 'lone.json');
    await writeFile(
      lonePath,
      '{"kind":"strip-locale-url-prefix","createdAt":"2026-12-27T14:00:00.000Z","rows":[],"x":"\\uD800"}\n',
      'utf8'
    );
    await assert.rejects(() => loadStripSnapshotFile(lonePath), /lone UTF-16 surrogates/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------------------------ */
/* Forward entrypoints reject args.revert                                                     */
/* ------------------------------------------------------------------------------------------ */

test('#5888 runStrip and stripLocaleUrlPrefix reject args.revert before any DB, env, or file write', async () => {
  const storeCalls: string[] = [];
  const store = makeNoopStore(m => storeCalls.push(m));
  let snapshotCalls = 0;
  let clientCalls = 0;
  let envReads = 0;

  const trapEnv: Record<string, string | undefined> = {};
  Object.defineProperty(trapEnv, 'SUPABASE_URL', {
    enumerable: true,
    get() {
      envReads += 1;
      return 'https://demo.supabase.co';
    },
  });

  const revertCases: ReadonlyArray<{ label: string; args: unknown; pattern: RegExp }> = [
    {
      label: 'revert dry run',
      args: { apply: false, revert: 'purge-backup/snap.json' },
      pattern: /does not run --revert.*runRevert/,
    },
    {
      label: 'revert apply',
      args: { apply: true, expect: 1, revert: 'purge-backup/snap.json' },
      pattern: /does not run --revert.*runRevert/,
    },
    {
      label: 'empty revert string',
      args: { apply: false, revert: '' },
      pattern: /does not run --revert.*runRevert/,
    },
    {
      label: 'null revert',
      args: { apply: false, revert: null },
      pattern: /does not run --revert.*runRevert/,
    },
    {
      label: 'throwing revert getter',
      args: Object.defineProperty({ apply: false }, 'revert', {
        enumerable: true,
        get() {
          throw new Error('SECRET_REVERT_GETTER');
        },
      }),
      pattern: /args\.revert could not be read/,
    },
    {
      label: 'own constructor key',
      args: JSON.parse('{"apply":false,"constructor":{"bad":1}}'),
      pattern: /unsafe property key/,
    },
    {
      label: 'dry run with expect',
      args: { apply: false, expect: 1 },
      pattern: /args\.expect only goes with args\.apply/,
    },
    {
      label: 'dry run with planHash',
      args: { apply: false, planHash: '0123456789abcdef' },
      pattern: /args\.planHash only goes with args\.apply/,
    },
    {
      label: 'dry run with snapshotDir',
      args: { apply: false, snapshotDir: 'purge-backup' },
      pattern: /args\.snapshotDir only goes with args\.apply/,
    },
  ];

  for (const tc of revertCases) {
    await assert.rejects(
      () =>
        runStrip(store, tc.args as StripArgs, {
          writeSnapshot: async () => {
            snapshotCalls += 1;
            return 'snap.json';
          },
        }),
      err =>
        err instanceof Error &&
        tc.pattern.test(err.message) &&
        !err.message.includes('SECRET_REVERT_GETTER'),
      `runStrip should reject ${tc.label}`
    );
    await assert.rejects(
      () =>
        stripLocaleUrlPrefix(tc.args as StripArgs, trapEnv, {
          createClientFn: async () => {
            clientCalls += 1;
            return makeFakeSupabaseClient();
          },
          writeSnapshot: async () => {
            snapshotCalls += 1;
            return 'snap.json';
          },
        }),
      err =>
        err instanceof Error &&
        tc.pattern.test(err.message) &&
        !err.message.includes('SECRET_REVERT_GETTER'),
      `stripLocaleUrlPrefix should reject ${tc.label}`
    );
  }

  assert.equal(storeCalls.length, 0);
  assert.equal(snapshotCalls, 0);
  assert.equal(clientCalls, 0);
  assert.equal(envReads, 0);

  // runRevert rejects incompatible forward-only flags (only, snapshotDir)
  const snap = makeSnapshot();
  await assert.rejects(
    () => runRevert(store, snap, { apply: false, only: [`item_relations:${ID(1)}`] }),
    /args\.only cannot be used with revert/
  );
  await assert.rejects(
    () => runRevert(store, snap, { apply: true, expect: 1, snapshotDir: 'purge-backup' }),
    /args\.snapshotDir cannot be used with revert/
  );
  assert.equal(storeCalls.length, 0);
});

/* ------------------------------------------------------------------------------------------ */
/* Injectable env & custom-env secret redaction                                               */
/* ------------------------------------------------------------------------------------------ */

test('#5888 stripLocaleUrlPrefix forwards injectable env, enforces single-read TOCTOU safety, and redacts custom-env secrets without .cause', async () => {
  // 1. Real createRateSupabaseClientFromEnv path with injectable empty env & embedded-cred URL
  await assert.rejects(
    () => stripLocaleUrlPrefix({ apply: false }, {}),
    /Missing SUPABASE_URL or SUPABASE_SECRET_KEY/
  );
  await assert.rejects(
    () =>
      stripLocaleUrlPrefix(
        { apply: false },
        {
          SUPABASE_URL: 'https://admin:topsecret@demo.supabase.co',
          SUPABASE_SECRET_KEY: 'custom-secret-token-123456',
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /embedded credentials/i);
      assert.doesNotMatch(err.message, /topsecret/);
      assert.doesNotMatch(err.message, /custom-secret-token-123456/);
      return true;
    }
  );

  // 2. TOCTOU single-read env validation + forwarding
  let urlReads = 0;
  let secretReads = 0;
  const toctouEnv: Record<string, string | undefined> = {};
  Object.defineProperty(toctouEnv, 'SUPABASE_URL', {
    enumerable: true,
    configurable: true,
    get() {
      urlReads += 1;
      if (urlReads > 1) throw new Error('TOCTOU: SUPABASE_URL read twice');
      return 'https://my-private-proj.supabase.co';
    },
  });
  Object.defineProperty(toctouEnv, 'SUPABASE_SECRET_KEY', {
    enumerable: true,
    configurable: true,
    get() {
      secretReads += 1;
      if (secretReads > 1) throw new Error('TOCTOU: SUPABASE_SECRET_KEY read twice');
      return 'single-read-secret-987654';
    },
  });

  let forwardedEnv: Record<string, string | undefined> | undefined;
  const okRes = await stripLocaleUrlPrefix({ apply: false }, toctouEnv, {
    createClientFn: async env => {
      forwardedEnv = env;
      return makeFakeSupabaseClient();
    },
  });
  assert.equal(okRes.dryRun, true);
  assert.equal(okRes.plan.rows.length, 0);
  assert.equal(urlReads, 1);
  assert.equal(secretReads, 1);
  assert.equal(forwardedEnv?.SUPABASE_URL, 'https://my-private-proj.supabase.co');
  assert.equal(forwardedEnv?.SUPABASE_SECRET_KEY, 'single-read-secret-987654');

  // 3. Custom-env secret redaction on createClientFn error (SUPABASE_SECRET_KEY, SUPABASE_KEY, SUPABASE_URL, Bearer/JWT, URL creds, no .cause)
  const customSecret = 'vault-secret-token-424242';
  const customLegacyKey = 'legacy-supabase-key-333111';
  const customUrl = 'https://secret-tenant.supabase.co';
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjMifQ', 'signatureLeakValue'].join('.');
  await assert.rejects(
    () =>
      stripLocaleUrlPrefix(
        { apply: false },
        {
          SUPABASE_URL: customUrl,
          SUPABASE_SECRET_KEY: customSecret,
          SUPABASE_KEY: customLegacyKey,
        },
        {
          createClientFn: async () => {
            throw new Error(
              `connect ${customUrl}/rest/v1 failed with ${customSecret} and ${customLegacyKey} Bearer ${jwt} https://dbuser:dbpass@pg.internal/db`
            );
          },
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.equal('cause' in err && err.cause !== undefined, false, 'must not leak raw .cause');
      assert.doesNotMatch(err.message, /vault-secret-token-424242/);
      assert.doesNotMatch(err.message, /legacy-supabase-key-333111/);
      assert.doesNotMatch(err.message, /secret-tenant\.supabase\.co/);
      assert.doesNotMatch(err.message, /signatureLeakValue/);
      assert.doesNotMatch(err.message, /dbpass/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );

  // 4. Custom-env secret redaction on runStrip PostgREST error (including >500 char straddle, no .cause)
  const paddedPrefix = 'x'.repeat(488);
  await assert.rejects(
    () =>
      stripLocaleUrlPrefix(
        { apply: false },
        {
          SUPABASE_URL: customUrl,
          SUPABASE_SECRET_KEY: customSecret,
        },
        {
          createClientFn: async () =>
            makeFakeSupabaseClient(() => ({
              data: null,
              error: {
                message: `${paddedPrefix}${customSecret} upstream ${customUrl}`,
              },
              status: 500,
            })),
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.equal('cause' in err && err.cause !== undefined, false);
      assert.doesNotMatch(err.message, /vault-secret/);
      assert.doesNotMatch(err.message, /secret-tenant\.supabase\.co/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );

  // 4b. Mid-apply summary error > 500 chars preserves trailing recovery metadata (changed so far + snapshot)
  const manyIds = Array.from({ length: 12 }, (_, i) => ID(i + 1));
  await assert.rejects(
    () =>
      stripLocaleUrlPrefix(
        { apply: true, expect: 12 },
        {
          SUPABASE_URL: customUrl,
          SUPABASE_SECRET_KEY: customSecret,
        },
        {
          createClientFn: async () => {
            const client = {
              from(table: string) {
                let isUpdate = false;
                const chain: Record<string, unknown> = {};
                for (const name of ['select', 'eq', 'ilike', 'gt', 'order', 'limit']) {
                  chain[name] = () => chain;
                }
                chain.update = () => {
                  isUpdate = true;
                  return chain;
                };
                chain.then = (resolve: (v: unknown) => unknown) => {
                  if (isUpdate) {
                    resolve({ data: [], error: null, status: 200 });
                    return;
                  }
                  resolve({
                    data:
                      table === 'item_relations'
                        ? manyIds.map((id, idx) => ({ id, source_url: own(`/vi/r${idx}`) }))
                        : [],
                    error: null,
                    status: 200,
                  });
                };
                return chain;
              },
            };
            return client as unknown as RateSupabaseClient;
          },
          writeSnapshot: async () => 'purge-backup/recover-me.json',
          announce: () => {},
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /12 row\(s\) changed after the plan and were skipped/);
      assert.match(
        err.message,
        /\(changed so far: 0; snapshot purge-backup\/recover-me\.json; re-run to re-plan\)$/
      );
      return true;
    }
  );

  // 5. Rejects non-plain env, non-string env values, throwing env getters, and non-plain deps
  for (const badEnv of [
    null,
    [],
    new Map(),
    JSON.parse('{"__proto__":{"polluted":true}}'),
    JSON.parse('{"constructor":{"bad":1}}'),
  ]) {
    await assert.rejects(
      () => stripLocaleUrlPrefix({ apply: false }, badEnv as Record<string, string | undefined>),
      /env must be a plain object/
    );
  }
  await assert.rejects(
    () =>
      stripLocaleUrlPrefix({ apply: false }, {
        SUPABASE_URL: 123,
      } as unknown as Record<string, string | undefined>),
    /environment variable "SUPABASE_URL" must be a string/
  );
  const throwingEnv: Record<string, string | undefined> = {};
  Object.defineProperty(throwingEnv, 'SUPABASE_SECRET_KEY', {
    enumerable: true,
    get() {
      throw new Error('SECRET_ENV_BOOM');
    },
  });
  await assert.rejects(
    () => stripLocaleUrlPrefix({ apply: false }, throwingEnv),
    err =>
      err instanceof Error &&
      /environment variable "SUPABASE_SECRET_KEY" could not be read/.test(err.message) &&
      !err.message.includes('SECRET_ENV_BOOM')
  );
  await assert.rejects(
    () => stripLocaleUrlPrefix({ apply: false }, {}, null as unknown as Record<string, never>),
    /deps must be a plain object/
  );
});

test('#5888 redactSecretPatterns, formatErrorMessage, and safeErrorMessage in runStrip redact credentials and cap length safely', async () => {
  const customEnv = {
    SUPABASE_SECRET_KEY: 'my-secret-key-999888',
    SUPABASE_KEY: 'my-legacy-key-777666',
    SUPABASE_URL: 'https://private-db.supabase.co/',
  };
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJyb2xlIjoic2VydmljZV9yb2xlIn0', 'superSecretSig'].join(
    '.'
  );
  const raw =
    `Error contacting https://private-db.supabase.co/rest/v1 ` +
    `with my-secret-key-999888 and my-legacy-key-777666, ` +
    `Bearer ${jwt}, sb_secret_abcd1234, ` +
    `https://alice:hunter2@db.example.com/path?apikey=inlineKey123`;

  const formatted = formatErrorMessage(new Error(raw), customEnv);
  assert.doesNotMatch(formatted, /my-secret-key-999888/);
  assert.doesNotMatch(formatted, /my-legacy-key-777666/);
  assert.doesNotMatch(formatted, /private-db\.supabase\.co/);
  assert.doesNotMatch(formatted, /superSecretSig/);
  assert.doesNotMatch(formatted, /sb_secret_abcd1234/);
  assert.doesNotMatch(formatted, /hunter2/);
  assert.doesNotMatch(formatted, /inlineKey123/);
  assert.match(formatted, /\[REDACTED\]/);

  // Direct redactSecretPatterns check (including JSON-quoted header/key patterns & mixed-case URL hostname)
  assert.equal(
    redactSecretPatterns('Authorization: Bearer secretTok123 https://u:p@host/x'),
    'Authorization: [REDACTED] https://[REDACTED]:[REDACTED]@host/x'
  );
  const jsonRedacted = redactSecretPatterns(
    '{"apikey":"raw-json-key","password":"raw-json-pass","authorization":"Token raw-json-auth"}'
  );
  assert.doesNotMatch(jsonRedacted, /raw-json-key|raw-json-pass|raw-json-auth/);
  const mixedCaseUrlRedacted = formatErrorMessage(
    new Error(
      'getaddrinfo ENOTFOUND secret-tenant.supabase.co via https://secret-tenant.supabase.co/rest'
    ),
    { SUPABASE_URL: 'HTTPS://Secret-Tenant.Supabase.Co/' }
  );
  assert.doesNotMatch(mixedCaseUrlRedacted, /secret-tenant\.supabase\.co/i);
  assert.match(mixedCaseUrlRedacted, /\[REDACTED\]/);

  // Handles throwing Error.message getter, write-only getter, Symbol, and plain object
  const throwingErr = new Error('ignored');
  Object.defineProperty(throwingErr, 'message', {
    get() {
      throw new Error('SECRET_MSG_GETTER');
    },
  });
  assert.equal(formatErrorMessage(throwingErr, customEnv), 'unknown error');
  assert.equal(formatErrorMessage(Symbol('sym-err'), customEnv), 'Symbol(sym-err)');
  assert.equal(
    formatErrorMessage({ message: 'leaked my-secret-key-999888' }, customEnv),
    'leaked [REDACTED]'
  );

  // 500-code-unit UTF-16 safe cap does not split surrogate pairs, strips lone surrogates
  const boundary = `${'a'.repeat(499)}\uD83D\uDE80tail`;
  assert.equal(formatErrorMessage(boundary, {}), 'a'.repeat(499));
  assert.equal(formatErrorMessage('bad\uD800lone\uDC00text', {}), 'badlonetext');

  // Whitespace-only env value must not redact benign spaces
  assert.equal(
    formatErrorMessage('hello      world', { SUPABASE_SECRET_KEY: '      ' }),
    'hello      world'
  );

  // safeErrorMessage inside runStrip redacts Bearer/JWT/URL creds thrown by updateUrl or writeSnapshot
  const store: StripStore = {
    async listCandidateRows(target) {
      return target.table === 'item_relations'
        ? [{ table: 'item_relations', id: ID(1), url: own('/vi/a') }]
        : [];
    },
    async findIdByUrl() {
      return null;
    },
    async readUrl() {
      return null;
    },
    async updateUrl() {
      throw new Error(`Bearer ${jwt} https://u:secretpass@db.example.com`);
    },
  };
  await assert.rejects(
    () => runStrip(store, { apply: true, expect: 1 }, { writeSnapshot: async () => 'snap.json' }),
    err => {
      assert.ok(err instanceof Error);
      assert.doesNotMatch(err.message, /superSecretSig/);
      assert.doesNotMatch(err.message, /secretpass/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );
});

/* ------------------------------------------------------------------------------------------ */
/* Symlink-safe isDirectExecution & throwing loadDotenv resilience                            */
/* ------------------------------------------------------------------------------------------ */

test('#5888 isDirectExecution resolves symlinks and relative paths for both argv1 and argv array, and fails closed on hostile inputs', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5888-entry-'));
  try {
    const scriptPath = path.join(tmpRoot, 'entry.ts');
    const otherPath = path.join(tmpRoot, 'other.ts');
    const linkPath = path.join(tmpRoot, 'entry-link.ts');
    const danglingLink = path.join(tmpRoot, 'dangling-link.ts');
    await writeFile(scriptPath, 'export {};\n', 'utf8');
    await writeFile(otherPath, 'export {};\n', 'utf8');
    await symlink(scriptPath, linkPath);
    await symlink(path.join(tmpRoot, 'missing.ts'), danglingLink);

    const moduleUrl = pathToFileURL(scriptPath).href;
    const relScript = path.relative(process.cwd(), scriptPath);

    // String argv1 form
    assert.equal(isDirectExecution(scriptPath, moduleUrl), true);
    assert.equal(isDirectExecution(relScript, moduleUrl), true);
    assert.equal(isDirectExecution(linkPath, moduleUrl), true);
    assert.equal(isDirectExecution(otherPath, moduleUrl), false);
    assert.equal(isDirectExecution(danglingLink, moduleUrl), false);
    assert.equal(isDirectExecution(path.join(tmpRoot, 'missing.ts'), moduleUrl), false);

    // Array argv form
    assert.equal(isDirectExecution(['node', scriptPath], moduleUrl), true);
    assert.equal(isDirectExecution(['node', relScript], moduleUrl), true);
    assert.equal(isDirectExecution(['node', linkPath], moduleUrl), true);
    assert.equal(isDirectExecution(['node', otherPath], moduleUrl), false);

    // Hostile bounds, control chars, lone surrogates, non-file URLs, sparse/throwing argv
    class SubArray extends Array<string> {}
    const sub = new SubArray('node', scriptPath);
    const sparse = new Array<string>(2);
    const throwingArgv: string[] = ['node'];
    Object.defineProperty(throwingArgv, 1, {
      enumerable: true,
      get() {
        throw new Error('BOOM');
      },
    });
    const writeOnlyArgv: string[] = ['node'];
    Object.defineProperty(writeOnlyArgv, 1, {
      enumerable: true,
      set() {},
    });

    for (const [argvInput, urlInput] of [
      [null, moduleUrl],
      [undefined, moduleUrl],
      ['', moduleUrl],
      [[], moduleUrl],
      [['node'], moduleUrl],
      [sub, moduleUrl],
      [sparse, moduleUrl],
      [throwingArgv, moduleUrl],
      [writeOnlyArgv, moduleUrl],
      [`${scriptPath}\x00`, moduleUrl],
      [`${scriptPath}\n`, moduleUrl],
      [`${scriptPath}\uD800`, moduleUrl],
      [`${scriptPath}\uDC00`, moduleUrl],
      ['x'.repeat(2048), moduleUrl],
      [['node', `${scriptPath}\x00`], moduleUrl],
      [['node', `${scriptPath}\uD800`], moduleUrl],
      [scriptPath, 'https://example.com/entry.ts'],
      [scriptPath, 'file://' + 'a'.repeat(5000)],
      [scriptPath, `${moduleUrl}\x00`],
      [scriptPath, `${moduleUrl}\uD800`],
      [scriptPath, null],
    ] as const) {
      assert.equal(isDirectExecution(argvInput, urlInput), false);
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5888 loadDotenv is anchored to import.meta.url, resilient to throwing configFn, and source uses process.exitCode = 1 with zero Unicode dashes', async () => {
  const fakeModuleUrl = pathToFileURL(
    '/repo/apps/importer/src/shopee/jobs/strip-locale-url-prefix.ts'
  ).href;
  assert.deepEqual(resolveDotenvPaths(fakeModuleUrl), ['/repo/apps/importer/.env', '/repo/.env']);
  assert.deepEqual(resolveDotenvPaths('https://example.com/x.ts'), []);
  assert.deepEqual(resolveDotenvPaths(`${fakeModuleUrl}\uD800`), []);

  const attempted: string[] = [];
  assert.doesNotThrow(() =>
    loadDotenv(opts => {
      if (opts?.path) attempted.push(opts.path);
      throw new Error('dotenv read failed');
    }, fakeModuleUrl)
  );
  assert.deepEqual(attempted, ['/repo/apps/importer/.env', '/repo/.env']);

  // Non-function configFn safely no-ops
  assert.doesNotThrow(() => loadDotenv(null as unknown as () => unknown, fakeModuleUrl));

  // Static source guards: zero Unicode en/em-dashes and process.exitCode = 1 (not process.exit(1))
  const jobSourcePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../jobs/strip-locale-url-prefix.ts'
  );
  const src = await readFile(jobSourcePath, 'utf8');
  assert.equal(/[\u2013\u2014]/.test(src), false, 'source must contain zero Unicode en/em-dashes');
  assert.match(src, /process\.exitCode\s*=\s*1;/);
  assert.doesNotMatch(src, /process\.exit\s*\(\s*1\s*\)/);
});

/* ------------------------------------------------------------------------------------------ */
/* DOS/Rate#5912: pre-promote P1/P2 fixes                                                     */
/* ------------------------------------------------------------------------------------------ */

test('#5912 revertLocaleUrlPrefix and createSupabaseStripStore redact opaque credentials straddling char 500 before truncation', async () => {
  const opaqueSecret = 'opaque-revert-token-9876543210';
  const opaqueUrl = 'https://revert-secret-tenant.supabase.co';
  const snap = makeSnapshot();

  let urlReads = 0;
  let secretReads = 0;
  const toctouEnv: Record<string, string | undefined> = {};
  Object.defineProperty(toctouEnv, 'SUPABASE_URL', {
    enumerable: true,
    configurable: true,
    get() {
      urlReads += 1;
      if (urlReads > 1) throw new Error('TOCTOU: SUPABASE_URL read twice on revert');
      return opaqueUrl;
    },
  });
  Object.defineProperty(toctouEnv, 'SUPABASE_SECRET_KEY', {
    enumerable: true,
    configurable: true,
    get() {
      secretReads += 1;
      if (secretReads > 1) throw new Error('TOCTOU: SUPABASE_SECRET_KEY read twice on revert');
      return opaqueSecret;
    },
  });

  // 1. Straddling 500-char opaque credential on --revert PostgREST readUrl error
  const paddedPrefix = 'e'.repeat(492);
  await assert.rejects(
    () =>
      revertLocaleUrlPrefix({ apply: false, revert: 'purge-backup/snap.json' }, toctouEnv, {
        loadSnapshotFn: async () => snap,
        createClientFn: async () =>
          makeFakeSupabaseClient(() => ({
            data: null,
            error: {
              message: `${paddedPrefix}${opaqueSecret} host=${opaqueUrl}`,
            },
            status: 500,
          })),
      }),
    err => {
      assert.ok(err instanceof Error);
      assert.equal('cause' in err && err.cause !== undefined, false);
      assert.doesNotMatch(err.message, /opaque-revert/);
      assert.doesNotMatch(err.message, /revert-secret-tenant/);
      return true;
    }
  );
  assert.equal(urlReads, 1);
  assert.equal(secretReads, 1);

  // 2. Straddling 500-char opaque credential on --revert updateUrl apply failure
  await assert.rejects(
    () =>
      revertLocaleUrlPrefix(
        { apply: true, expect: 1, revert: 'purge-backup/snap.json' },
        { SUPABASE_URL: opaqueUrl, SUPABASE_SECRET_KEY: opaqueSecret },
        {
          loadSnapshotFn: async () => snap,
          announce: () => {},
          createClientFn: async () => {
            const client = {
              from() {
                let isUpdate = false;
                const chain: Record<string, unknown> = {};
                for (const name of ['select', 'eq', 'ilike', 'gt', 'order', 'limit']) {
                  chain[name] = () => chain;
                }
                chain.update = () => {
                  isUpdate = true;
                  return chain;
                };
                chain.then = (resolve: (v: unknown) => unknown) => {
                  if (isUpdate) {
                    resolve({
                      data: null,
                      error: { message: `${'w'.repeat(490)}${opaqueSecret}` },
                      status: 500,
                    });
                    return;
                  }
                  resolve({
                    data: [{ source_url: own('/chains/starbucks') }],
                    error: null,
                    status: 200,
                  });
                };
                return chain;
              },
            };
            return client as unknown as RateSupabaseClient;
          },
        }
      ),
    err => {
      assert.ok(err instanceof Error);
      assert.doesNotMatch(err.message, /opaque-revert/);
      assert.match(err.message, /restored so far: 0/);
      return true;
    }
  );

  // 3. Direct createSupabaseStripStore (without extraSecrets) still redacts process.env secret before 500-char truncation
  const prevSecret = process.env.SUPABASE_SECRET_KEY;
  process.env.SUPABASE_SECRET_KEY = opaqueSecret;
  try {
    const store = createSupabaseStripStore(
      makeFakeSupabaseClient(() => ({
        data: null,
        error: { message: `${'p'.repeat(492)}${opaqueSecret}` },
        status: 500,
      }))
    );
    await assert.rejects(
      () => store.readUrl(URL_TARGETS[1], ID(1)),
      err => {
        assert.ok(err instanceof Error);
        assert.doesNotMatch(err.message, /opaque-revert/);
        return true;
      }
    );
  } finally {
    if (prevSecret === undefined) {
      delete process.env.SUPABASE_SECRET_KEY;
    } else {
      process.env.SUPABASE_SECRET_KEY = prevSecret;
    }
  }
});

test('#5912 cleanupRegularFileInDir checks (dev, ino) and never unlinks an atomically renamed replacement file or unverifiable identity', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5912-devino-'));
  try {
    const snap = makeSnapshot();
    const snapFilename = 'strip-locale-url-prefix-2026-12-27T14-00-00-000Z.json';

    // 1. Atomic rename replacement during write failure must NOT be deleted by cleanup
    const swapWriteDir = path.join(tmpRoot, 'swap-write-dir');
    const replacementSrc = path.join(tmpRoot, 'replacement-write.json');
    await writeFile(replacementSrc, 'do-not-delete-write-replacement', 'utf8');
    let unlinkCalledOnSwap = false;
    await assert.rejects(
      () =>
        createStripSnapshotWriter(swapWriteDir, {
          openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
            const realHandle = await open(filePath, flags, mode);
            return {
              stat: () => realHandle.stat(),
              async write() {
                // Another process atomically replaces the snapshot path with a different inode
                await rename(replacementSrc, String(filePath));
                throw new Error('simulated mid-write failure after swap');
              },
              close: () => realHandle.close(),
            } as unknown as Awaited<ReturnType<typeof open>>;
          }) as typeof open,
          unlinkFn: (async () => {
            unlinkCalledOnSwap = true;
          }) as unknown as typeof import('node:fs/promises').unlink,
        })(snap),
      /simulated mid-write failure after swap/
    );
    assert.equal(unlinkCalledOnSwap, false, 'cleanup must NOT unlink replaced (dev, ino) file');
    assert.equal(
      await readFile(path.join(swapWriteDir, snapFilename), 'utf8'),
      'do-not-delete-write-replacement'
    );

    // 2. Atomic rename replacement right before verification fails closed and preserves replacement
    const swapVerifyDir = path.join(tmpRoot, 'swap-verify-dir');
    const verifyReplacement = path.join(tmpRoot, 'replacement-verify.json');
    await writeFile(verifyReplacement, 'do-not-delete-verify-replacement', 'utf8');
    let openStep = 0;
    await assert.rejects(
      () =>
        createStripSnapshotWriter(swapVerifyDir, {
          openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
            openStep += 1;
            const realHandle = await open(filePath, flags, mode);
            if (openStep === 1) {
              return {
                stat: () => realHandle.stat(),
                write: (...args: Parameters<typeof realHandle.write>) => realHandle.write(...args),
                async close() {
                  await realHandle.close();
                  // Another process replaces the file after write completes, before verification
                  await rename(verifyReplacement, String(filePath));
                },
              } as unknown as Awaited<ReturnType<typeof open>>;
            }
            return realHandle;
          }) as typeof open,
        })(snap),
      /was replaced before verification/
    );
    assert.equal(
      await readFile(path.join(swapVerifyDir, snapFilename), 'utf8'),
      'do-not-delete-verify-replacement'
    );

    // 2b. Atomic rename replacement AFTER lstatFn and BEFORE read-back openFn exercises readRegularFileUtf8NoFollow identity guard
    const swapReadbackDir = path.join(tmpRoot, 'swap-readback-dir');
    const readbackReplacement = path.join(tmpRoot, 'replacement-readback.json');
    await writeFile(readbackReplacement, 'do-not-delete-readback-replacement', 'utf8');
    let readbackOpenStep = 0;
    await assert.rejects(
      () =>
        createStripSnapshotWriter(swapReadbackDir, {
          openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
            readbackOpenStep += 1;
            if (readbackOpenStep === 2) {
              // Swap right after lstatFn passed, immediately before read-back open
              await rename(readbackReplacement, String(filePath));
            }
            return open(filePath, flags, mode);
          }) as typeof open,
        })(snap),
      /was replaced before read-back verification/
    );
    assert.equal(
      await readFile(path.join(swapReadbackDir, snapFilename), 'utf8'),
      'do-not-delete-readback-replacement'
    );

    // 3. Unverifiable (dev, ino) from handle.stat() refuses to unlink
    const noIdDir = path.join(tmpRoot, 'noid-dir');
    let unlinkCalledWithoutId = false;
    await assert.rejects(
      () =>
        createStripSnapshotWriter(noIdDir, {
          openFn: (async (filePath: Parameters<typeof open>[0], flags?: number, mode?: number) => {
            const realHandle = await open(filePath, flags, mode);
            return {
              async stat() {
                return { isFile: () => true, isSymbolicLink: () => false, size: 0 };
              },
              async write() {
                throw new Error('simulated failure with missing dev/ino');
              },
              close: () => realHandle.close(),
            } as unknown as Awaited<ReturnType<typeof open>>;
          }) as typeof open,
          unlinkFn: (async () => {
            unlinkCalledWithoutId = true;
          }) as unknown as typeof import('node:fs/promises').unlink,
        })(snap),
      /simulated failure with missing dev\/ino/
    );
    assert.equal(unlinkCalledWithoutId, false, 'cleanup must skip unlink when dev/ino missing');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('#5912 600-char DB error preserves changed so far, restored so far, and bounded snapshot path through formatErrorMessage within 500 chars', async () => {
  const longDbErr = `DB_ERROR_${'q'.repeat(600)}`;
  const deepSnapshotPath = `/very/deep/nested/${'segment/'.repeat(20)}strip-locale-url-prefix-2026-12-27T14-00-00-000Z.json`;

  // 1. runStrip partial-apply failure with 600-char DB error + deep snapshot path
  let stripUpdateCalls = 0;
  const stripStore: StripStore = {
    async listCandidateRows(target) {
      return target.table === 'item_relations'
        ? [
            { table: 'item_relations', id: ID(1), url: own('/vi/a') },
            { table: 'item_relations', id: ID(2), url: own('/vi/b') },
          ]
        : [];
    },
    async findIdByUrl() {
      return null;
    },
    async readUrl() {
      return null;
    },
    async updateUrl() {
      stripUpdateCalls += 1;
      if (stripUpdateCalls === 1) return true;
      throw new Error(longDbErr);
    },
  };

  let stripErr: unknown;
  try {
    await runStrip(
      stripStore,
      { apply: true, expect: 2 },
      { writeSnapshot: async () => deepSnapshotPath }
    );
  } catch (err) {
    stripErr = err;
  }
  assert.ok(stripErr instanceof Error);
  const stripCliFormatted = formatErrorMessage(stripErr, {});
  assert.ok(
    stripCliFormatted.length <= 500,
    `expected <= 500 chars, got ${stripCliFormatted.length}`
  );
  assert.match(stripCliFormatted, /changed so far: 1/);
  assert.match(
    stripCliFormatted,
    /snapshot \.\.\.\/strip-locale-url-prefix-2026-12-27T14-00-00-000Z\.json/
  );
  assert.match(stripCliFormatted, /re-run to re-plan/);

  // 2. runRevert partial failure with 600-char DB error
  const revertSnap = makeSnapshot({
    rows: [
      {
        table: 'item_relations',
        column: 'source_url',
        id: ID(1),
        old_url: own('/vi/a'),
        new_url: own('/a'),
      },
      {
        table: 'item_relations',
        column: 'source_url',
        id: ID(2),
        old_url: own('/vi/b'),
        new_url: own('/b'),
      },
    ],
  });
  let revertUpdateCalls = 0;
  const revertStore: StripStore = {
    async listCandidateRows() {
      return [];
    },
    async findIdByUrl() {
      return null;
    },
    async readUrl(_t, id) {
      return id === ID(1) ? own('/a') : own('/b');
    },
    async updateUrl() {
      revertUpdateCalls += 1;
      if (revertUpdateCalls === 1) return true;
      throw new Error(longDbErr);
    },
  };

  let revertErr: unknown;
  try {
    await runRevert(revertStore, revertSnap, { apply: true, expect: 2 });
  } catch (err) {
    revertErr = err;
  }
  assert.ok(revertErr instanceof Error);
  const revertCliFormatted = formatErrorMessage(revertErr, {});
  assert.ok(
    revertCliFormatted.length <= 500,
    `expected <= 500 chars, got ${revertCliFormatted.length}`
  );
  assert.match(revertCliFormatted, /restored so far: 1/);
  assert.match(revertCliFormatted, /re-run to re-plan/);
});

test('#5912 redactSecretPatterns handles leading newlines, 20KiB Bearer tokens, 16KiB boundary, >256KiB unsafe tail drop, and linear-time URL userinfo scanning', () => {
  const secret = 'ultra-opaque-secret-value-5912';

  // 1. Leading control chars (16,360 newlines) before secret never push secret past scan cap
  const leadingNewlines = `${'\n'.repeat(16_360)}${secret}`;
  assert.equal(redactSecretPatterns(leadingNewlines, [secret]), '[REDACTED]');
  assert.equal(
    formatErrorMessage(new Error(leadingNewlines), { SUPABASE_SECRET_KEY: secret }),
    '[REDACTED]'
  );

  // 2. 20KiB Bearer token followed by opaque secret redacts both cleanly
  const hugeBearer = `Bearer ${'1'.repeat(20_456)} ${secret}`;
  assert.equal(redactSecretPatterns(hugeBearer, [secret]), 'Bearer [REDACTED] [REDACTED]');

  // 3. Secret straddling 16,384-char output cap never leaks prefix
  const straddle16k = `${'a'.repeat(16_380)} ${secret}`;
  const redacted16k = redactSecretPatterns(straddle16k, [secret]);
  assert.doesNotMatch(redacted16k, /ultra-opaque/);

  // 4. Extreme >256KiB input drops unsafe tail and never leaks secret prefix
  const extremeInput = `${'w '.repeat(135_000)}${secret}`;
  const redactedExtreme = redactSecretPatterns(extremeInput, [secret]);
  assert.doesNotMatch(redactedExtreme, /ultra-opaque/);
  assert.match(redactedExtreme, /\[truncated\]$/);

  // 5. Linear-time URL userinfo scanner handles large alphanumeric prefix, '@' and RFC 3986
  // sub-delims (, ; ( )) inside password, punctuation-prefixed schemes, and adjacent pathless URLs
  const largePrefixUrl = `${'a'.repeat(12_000)} https://user:p@ssword@db.example.com/path`;
  const redactedLargePrefix = redactSecretPatterns(largePrefixUrl);
  assert.doesNotMatch(redactedLargePrefix, /p@ssword/);
  assert.match(redactedLargePrefix, /https:\/\/\[REDACTED\]:\[REDACTED\]@db\.example\.com\/path/);
  assert.doesNotMatch(
    redactSecretPatterns(`${'a'.repeat(100_000)} https://user:p@ssword@db.example.com/path`),
    /p@ssword/
  );
  assert.equal(
    redactSecretPatterns('https://user:p@ssword@db.example.com/path'),
    'https://[REDACTED]:[REDACTED]@db.example.com/path'
  );
  assert.equal(
    redactSecretPatterns("https://user:p,a;s(s)'q@db.example.com/path"),
    'https://[REDACTED]:[REDACTED]@db.example.com/path'
  );
  assert.equal(
    redactSecretPatterns("'https://a.com','https://user:secret'pass@b.com/path'"),
    "'https://a.com','https://[REDACTED]:[REDACTED]@b.com/path'"
  );
  // Partially redacted URL userinfo (when an env candidate matches username or password substring)
  assert.equal(
    redactSecretPatterns('https://known-user:private-password@db.example.com/path', ['known-user']),
    'https://[REDACTED]:[REDACTED]@db.example.com/path'
  );
  assert.equal(
    redactSecretPatterns('https://user:known-part-rest@db.example.com/path', ['known-part']),
    'https://[REDACTED]:[REDACTED]@db.example.com/path'
  );
  assert.equal(
    redactSecretPatterns('https://known-user:private-password@[::1]:5432/db', ['known-user']),
    'https://[REDACTED]:[REDACTED]@[::1]:5432/db'
  );
  // Long >500-char credential with punctuation whose '@' falls past formatErrorMessage's 500-char cap
  const longPunctCredUrl = `https://user:secret,part;(${'x'.repeat(520)})@db.example.com/path`;
  const formattedLongPunct = formatErrorMessage(new Error(longPunctCredUrl), {});
  assert.doesNotMatch(formattedLongPunct, /secret,part/);
  assert.match(formattedLongPunct, /https:\/\/\[REDACTED\]:\[REDACTED\]@db\.example\.com\/path/);
  for (const edgeCase of [
    '...https://user:secretpass@db.example.com/path',
    '--https://user:secretpass@db.example.com/path',
    '+https://user:secretpass@db.example.com/path',
    '1.https://user:secretpass@db.example.com/path',
    `${'1'.repeat(40)}https://user:secretpass@db.example.com/path`,
    'url=https://a.com&next=https://user:secretpass@b.com',
    'https://a.com,https://user:secretpass@b.com',
    '<https://a.com><https://user:secretpass@db.example.com/path>',
    '[https://a.com][https://user:secretpass@db.example.com/path]',
    'https://a.com(https://user:secretpass@b.com)',
    'https://u1:secretpass@a.com&next=https://u2:secretpass@b.com',
  ]) {
    const out = redactSecretPatterns(edgeCase);
    assert.doesNotMatch(out, /secretpass/, `must redact ${edgeCase}`);
    assert.match(out, /\[REDACTED\]:\[REDACTED\]@/, `must redact userinfo in ${edgeCase}`);
  }
});
