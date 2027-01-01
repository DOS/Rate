/**
 * DOS/Rate#5921 (Wave 189): hardening regression suite for `set-master-status.ts`:
 * - Linear-time O(n) URL userinfo scanner (`redactUrlUserinfo`) preserving RFC 3986
 *   sub-delim punctuation (`, ; ( ) '`) and skipping `[REDACTED]` markers without
 *   premature authority breaks
 * - Pre-truncation 256 KiB scan window (`MAX_REDACT_SCAN_LENGTH`), KMP/merged-span
 *   overlapping secret redaction, escaped-quote regexes, and expanded `collectEnvSecrets`
 * - `(dev, ino)` + `nlink <= 1` verified snapshot cleanup unlink (using atomic `rename`
 *   to avoid ext4 inode reuse) and redaction of `cleanupErr` / `verifyErr`
 * - Single-read frozen null-prototype env snapshot (`snapshotStatusEnv`) shared across
 *   `createRateSupabaseClientFromEnv` and fatal `.catch()`, module-relative
 *   `resolveDotenvPaths` / `loadDotenv`, `process.exitCode = 1`, and zero Unicode dashes
 */
import assert from 'node:assert/strict';
import { constants as fsConstants } from 'node:fs';
import {
  link,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildStatusSnapshot,
  createFileSnapshotWriter,
  createRateSupabaseClientFromEnv,
  formatErrorMessage,
  loadDotenv,
  redactSecretPatterns,
  redactSecrets,
  resolveDotenvPaths,
  setMasterStatusWith,
  snapshotStatusEnv,
  type SetStatusArgs,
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

function makeSnapshot(createdAt = '2026-12-27T18:00:00.000Z'): StatusSnapshot {
  return {
    ...buildStatusSnapshot(
      { rows: [], skipped: [] },
      baseArgs(),
      new Date('2026-12-27T18:00:00.000Z')
    ),
    createdAt,
  };
}

/* -------------------------------------------------------------------------- */
/* 1. Linear-time URL userinfo redaction, RFC 3986 punctuation, [REDACTED]    */
/* -------------------------------------------------------------------------- */

// CI-safe upper bound on synthetic 150k-char / 256 KiB ReDoS inputs: still orders of
// magnitude tighter than quadratic/exponential backtracking while avoiding flaky failures
// under shared runner contention (DOS/Rate#7129).
const LINEAR_TIME_CI_MAX_MS = 1500;

test(`#5921 URL-userinfo redaction is strictly linear (< ${LINEAR_TIME_CI_MAX_MS} ms), preserves RFC 3986 punctuation, and skips [REDACTED] markers`, () => {
  // 1. Primary ReDoS regression: 150,000 'a' chars with no '://'
  const t0 = performance.now();
  const outLong = formatErrorMessage(new Error('a'.repeat(150_000)), {});
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < LINEAR_TIME_CI_MAX_MS,
    `formatErrorMessage(150k 'a') took ${elapsedMs.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
  );
  assert.equal(outLong.length, 500);
  assert.equal(outLong, 'a'.repeat(500));

  // 2. Adversarial inputs with many '://' separators and long scheme-like runs
  const adversarialInputs = [
    'a://'.repeat(35_000),
    `a${'1'.repeat(150_000)}://user:pass@host/path`,
    `${'1'.repeat(150_000)}://user:pass@host/path`,
    `${'1'.repeat(100)}://`.repeat(1500),
    `https://${'[REDACTED]'.repeat(15_000)}`,
  ];
  for (const payload of adversarialInputs) {
    const start = performance.now();
    formatErrorMessage(new Error(payload), {});
    const dt = performance.now() - start;
    assert.ok(
      dt < LINEAR_TIME_CI_MAX_MS,
      `adversarial URL payload took ${dt.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
    );
  }

  // 3. RFC 3986 userinfo sub-delim punctuation (, ; ( ) ')
  assert.equal(
    redactSecrets("https://u,1;2(3)'4:p,a;s(s)'@db.example.com:5432/app"),
    'https://[REDACTED]:[REDACTED]@db.example.com:5432/app'
  );
  assert.equal(
    redactSecrets("postgres://tok,1;2(3)'@db.example.com/app"),
    'postgres://[REDACTED]@db.example.com/app'
  );

  // 4. Skipping [REDACTED] markers without premature authority breaks
  assert.equal(
    redactSecrets('https://[REDACTED]:topSecret@db.example.com/app'),
    'https://[REDACTED]:[REDACTED]@db.example.com/app'
  );
  assert.equal(
    redactSecrets('https://admin:[REDACTED]@db.example.com/app'),
    'https://[REDACTED]:[REDACTED]@db.example.com/app'
  );
  assert.equal(
    redactSecrets('https://[REDACTED]:[REDACTED]@db.example.com/app'),
    'https://[REDACTED]:[REDACTED]@db.example.com/app'
  );
  assert.equal(
    redactSecrets('https://[REDACTED]@db.example.com/app'),
    'https://[REDACTED]@db.example.com/app'
  );
  assert.equal(
    redactSecrets('https://[REDACTED]user:secretPass@db.example.com/app'),
    'https://[REDACTED]:[REDACTED]@db.example.com/app'
  );
  // Pre-redacted env secret inside URL userinfo does not leak adjacent password
  assert.equal(
    redactSecrets('https://knownUser99:otherSecret88@db.example.com/app', ['knownUser99']),
    'https://[REDACTED]:[REDACTED]@db.example.com/app'
  );

  // 5. True authority terminators (control/whitespace, /, ?, #, ", `, <, >, \)
  assert.equal(
    redactSecrets('https://db.example.com/users/alice@example.com'),
    'https://db.example.com/users/alice@example.com'
  );
  assert.equal(
    redactSecrets('https://db.example.com?email=alice@example.com'),
    'https://db.example.com?email=alice@example.com'
  );
  assert.equal(
    redactSecrets('https://db.example.com#section@example.com'),
    'https://db.example.com#section@example.com'
  );
  assert.equal(
    redactSecrets('"https://db.example.com" alice@example.com'),
    '"https://db.example.com" alice@example.com'
  );
  assert.equal(
    redactSecrets('`https://db.example.com` alice@example.com'),
    '`https://db.example.com` alice@example.com'
  );
  assert.equal(
    redactSecrets('<https://db.example.com> alice@example.com'),
    '<https://db.example.com> alice@example.com'
  );
  assert.equal(
    redactSecrets('https://db.example.com\\alice@example.com'),
    'https://db.example.com\\alice@example.com'
  );
  assert.equal(
    redactSecrets('https://db.example.com mail alice@example.com'),
    'https://db.example.com mail alice@example.com'
  );

  // 6. Schemes, nested '://', multiple '@' in userinfo, empty user/pass edges
  assert.equal(
    redactSecrets('postgres+async-1.0://tokenOnly@db.example.com:5432/app'),
    'postgres+async-1.0://[REDACTED]@db.example.com:5432/app'
  );
  assert.equal(
    redactSecrets('HTTPS://:passOnly@db.example.com/app'),
    'HTTPS://[REDACTED]@db.example.com/app'
  );
  assert.equal(
    redactSecrets('https://userOnly:@db.example.com/app'),
    'https://[REDACTED]@db.example.com/app'
  );
  assert.equal(redactSecrets('https://@db.example.com/app'), 'https://@db.example.com/app');
  assert.equal(
    redactSecrets('123://user:pass@db.example.com/app'),
    '123://user:pass@db.example.com/app'
  );
  assert.equal(redactSecrets('://user:pass@db.example.com/app'), '://user:pass@db.example.com/app');
  assert.equal(
    redactSecrets('foo://a.b.c://u:p@host/p'),
    'foo://a.b.c://[REDACTED]:[REDACTED]@host/p'
  );
  assert.equal(redactSecrets('https://u:p@extra@host/p'), 'https://[REDACTED]:[REDACTED]@host/p');
  assert.equal(
    redactSecrets('https://u1:p1@h1 and postgres://tok@h2/db'),
    'https://[REDACTED]:[REDACTED]@h1 and postgres://[REDACTED]@h2/db'
  );
});

/* -------------------------------------------------------------------------- */
/* 2. Pre-truncation scan window, KMP overlapping secrets, escaped quotes     */
/* -------------------------------------------------------------------------- */

test('#5921 overlapping secrets union in one pass, post-16KiB secrets are redacted before truncation, and 256KiB boundary leaks zero fragments', () => {
  // 1. Overlapping secret pairs in both orders
  assert.equal(redactSecrets('abcdefghIJ', ['abcdefgh', 'cdefghIJ']), '[REDACTED]');
  assert.equal(redactSecrets('abcdefghIJ', ['cdefghIJ', 'abcdefgh']), '[REDACTED]');

  // 2. Three-way chained overlap and nested secret
  assert.equal(
    redactSecrets('prefix aaaaaa11bbbb2222 suffix', ['aaaaaa11', 'aa11bbbb', 'bbbb2222', '11bbbb']),
    'prefix [REDACTED] suffix'
  );

  // 3. Self-overlapping single secret leaves zero unredacted tail
  assert.equal(redactSecrets('xxababababxx', ['ababab']), 'xx[REDACTED]xx');

  // 4. Non-overlapping adjacent secrets stay redacted
  assert.equal(redactSecrets('secretAAsecretBB', ['secretAA', 'secretBB']), '[REDACTED][REDACTED]');

  // 5. 16 periodic 4 KiB candidate secrets against 256 KiB input stay linear (#5927)
  const haystack = 'a'.repeat(256 * 1024);
  const periodicCandidates = Array.from({ length: 16 }, (_, idx) => 'a'.repeat(4096 - idx));
  const t0 = performance.now();
  const repeatOut = redactSecrets(haystack, periodicCandidates);
  const elapsed = performance.now() - t0;
  assert.ok(
    elapsed < LINEAR_TIME_CI_MAX_MS,
    `expected KMP candidate scan < ${LINEAR_TIME_CI_MAX_MS} ms on 16x4KiB periodic candidates over 256 KiB, took ${elapsed.toFixed(2)} ms`
  );
  assert.equal(repeatOut, '[REDACTED]');

  // 6. Post-16 KiB secret after a huge Bearer header is redacted before truncation
  const lateSecret = 'LATE_POST_16K_SECRET_778899';
  const post16kPayload = `Bearer ${'x'.repeat(20_000)} tail=${lateSecret} done`;
  const post16kOut = redactSecrets(post16kPayload, [lateSecret]);
  assert.equal(post16kOut, 'Bearer [REDACTED] tail=[REDACTED] done');

  // 7. Leading whitespace/control chars > 16 KiB do not hide a secret beyond 16 KiB
  const paddedPayload = `${'\n\t '.repeat(6000)}err ${lateSecret}`;
  assert.equal(redactSecrets(paddedPayload, [lateSecret]), 'err [REDACTED]');

  // 8. Secret straddling the 16 KiB boundary in redactSecretPatterns is fully redacted
  const straddle16k = `${'a'.repeat(16_380)}${lateSecret}`;
  const straddle16kOut = redactSecretPatterns(straddle16k, [lateSecret]);
  assert.equal(straddle16kOut.includes('LATE_POST'), false);
  assert.equal(straddle16kOut.length <= 16_384, true);

  // 9. Overlapping secrets straddling the 256 KiB safeLimit cut boundary leak zero fragments
  const overlapA = 'OVERLAP_SEC_AAA111';
  const overlapB = 'SEC_AAA111_BBB222';
  const mergedText = 'OVERLAP_SEC_AAA111_BBB222';
  const env = {
    SUPABASE_SECRET_KEY: overlapA,
    SUPABASE_SERVICE_ROLE_KEY: overlapB,
  };
  const straddlingPayload = `msg ${'x'.repeat(262_136)}${mergedText}${'y'.repeat(10_000)}`;
  const straddlingOut = formatErrorMessage(new Error(straddlingPayload), env);
  assert.equal(straddlingOut.includes('OVERLAP'), false, 'leading fragment leaked');
  assert.equal(straddlingOut.includes('BBB222'), false, 'trailing fragment leaked');
  assert.match(straddlingOut, /\[truncated\]/);

  // 10. Overlapping secrets before safeLimit in a >256 KiB payload preserve safe prefix
  const beforeCutPayload = `ok ${mergedText} zzz ${'z'.repeat(270_000)}`;
  const beforeCutOut = formatErrorMessage(new Error(beforeCutPayload), env);
  assert.equal(beforeCutOut.startsWith('ok [REDACTED] zzz'), true, `got: ${beforeCutOut}`);
  assert.equal(beforeCutOut.includes('OVERLAP'), false);
  assert.equal(beforeCutOut.includes('BBB222'), false);
  assert.match(beforeCutOut, /\[truncated\]/);
});

test('#5921 escaped-quote secret redaction handles escaped quotes, trailing backslashes, and runs in linear time', () => {
  assert.equal(redactSecrets('err password="foo\\"bar" ok'), 'err password=[REDACTED] ok');
  assert.equal(redactSecrets("err password='foo\\'bar' ok"), 'err password=[REDACTED] ok');
  assert.equal(redactSecrets('err api_key="part1\\"part2" ok'), 'err api_key=[REDACTED] ok');
  assert.equal(
    redactSecrets('{"api_key":"json\\"secret","ok":true}'),
    '{"api_key":[REDACTED],"ok":true}'
  );
  assert.equal(
    redactSecrets('err authorization="Bearer tok\\"tail" ok'),
    'err authorization=[REDACTED] ok'
  );
  assert.equal(
    redactSecrets("err authorization='Basic tok\\'tail' ok"),
    'err authorization=[REDACTED] ok'
  );
  assert.equal(
    redactSecrets('err authorization: Bearer "tok\\"tail" ok'),
    'err authorization: [REDACTED] ok'
  );
  assert.equal(
    redactSecrets('authorization="Bearer foo password=\\"secret_tail\\" end" ok'),
    'authorization=[REDACTED] ok'
  );
  assert.equal(
    redactSecrets('password="foo authorization=\\"secret_tail\\" end" ok'),
    'password=[REDACTED] ok'
  );
  assert.equal(redactSecrets('password="foo\\\\" visible=ok'), 'password=[REDACTED] visible=ok');
  assert.equal(redactSecrets("api_key='foo\\\\' visible=ok"), 'api_key=[REDACTED] visible=ok');
  assert.equal(redactSecrets('db password="unclosed secret'), 'db password=[REDACTED]');
  assert.equal(redactSecrets('db password="unclosed secret\\'), 'db password=[REDACTED]');
  assert.equal(redactSecrets("db authorization='unclosed secret\\"), 'db authorization=[REDACTED]');
  assert.equal(redactSecrets('db Bearer "unclosed secret\\'), 'db Bearer [REDACTED]');
  assert.equal(redactSecrets("db Basic 'unclosed secret\\"), 'db Basic [REDACTED]');
  assert.equal(redactSecrets('err Bearer "tok\\"tail" ok'), 'err Bearer [REDACTED] ok');
  assert.equal(redactSecrets('err api_key=Basic fakeToken123 ok'), 'err api_key=[REDACTED] ok');
  assert.equal(redactSecrets('err api_key=Bearer fakeToken123 ok'), 'err api_key=[REDACTED] ok');
  assert.equal(
    redactSecrets('err authorization=Bearer fakeToken123 ok'),
    'err authorization=[REDACTED] ok'
  );
  assert.equal(
    redactSecrets('err authorization=Basic fakeToken123 ok'),
    'err authorization=[REDACTED] ok'
  );
  // Symmetric cross-embedded Bearer/Basic containing key=value must not split or leak tail
  assert.equal(
    redactSecrets('err Bearer "foo password=\\"secret_tail\\" end" ok'),
    'err Bearer [REDACTED] ok'
  );
  assert.equal(
    redactSecrets("err Basic 'foo api_key=\\'secret_tail\\' end' ok"),
    'err Basic [REDACTED] ok'
  );
  assert.equal(
    redactSecrets('err Bearer "foo authorization=\\"secret_tail\\" end" ok'),
    'err Bearer [REDACTED] ok'
  );
  // Triple-backslash, trailing double/triple backslashes, and JSON-escaped quoted secrets
  assert.equal(redactSecrets('{"password":"secret\\\\\\nvalue"}'), '{"password":[REDACTED]}');
  assert.equal(redactSecrets('{"password":"top_secret_123\\\\'), '{"password":[REDACTED]');
  assert.equal(redactSecrets('{"password":"top_secret_123\\\\\\'), '{"password":[REDACTED]');
  assert.equal(
    redactSecrets('{\\"password\\":\\"secret\\\\\\\\\\\\nvalue\\"}'),
    '{\\"password\\":[REDACTED]}'
  );
  assert.equal(
    redactSecrets('{\\"password\\":\\"top_secret_123\\\\\\\\'),
    '{\\"password\\":[REDACTED]'
  );
  assert.equal(
    redactSecrets('{\\"password\\":\\"foo\\\\\\"bar\\"}'),
    '{\\"password\\":[REDACTED]}'
  );
  assert.equal(redactSecrets('{\\"password\\":\\"foo\\\\\\\\\\"}'), '{\\"password\\":[REDACTED]}');
  assert.equal(
    redactSecrets('msg="{\\"password\\":\\"secret_val\\\\"}", ok=1'),
    'msg="{\\"password\\":[REDACTED]"}", ok=1'
  );
  assert.equal(redactSecrets('err Bearer \\"tok\\\\\\"tail\\" ok'), 'err Bearer [REDACTED] ok');

  const quotedPayloads = [
    `password="${'a'.repeat(150_000)}`,
    `password="${'\\a'.repeat(75_000)}`,
    `authorization='Bearer ${'\\"'.repeat(75_000)}`,
    `{\\"password\\":\\"${'\\\\a'.repeat(50_000)}`,
  ];
  for (const payload of quotedPayloads) {
    const start = performance.now();
    const out = formatErrorMessage(new Error(payload), {});
    const dt = performance.now() - start;
    assert.ok(
      dt < LINEAR_TIME_CI_MAX_MS,
      `quoted payload took ${dt.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
    );
    assert.equal(out.includes('aaaaaa'), false);
  }
});

test('#5921 collectEnvSecrets redacts SUPABASE_URL, NEXT_PUBLIC_SUPABASE_URL, publishable/anon keys, and service keys', () => {
  const env = {
    SUPABASE_URL: 'https://primary-proj.supabase.co/',
    NEXT_PUBLIC_SUPABASE_URL: 'https://public-proj.supabase.co///',
    SUPABASE_PUBLISHABLE_KEY: 'custom-publishable-key-111111',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'custom-anon-key-222222',
    SUPABASE_SECRET_KEY: 'custom-secret-key-333333',
    SUPABASE_KEY: 'custom-legacy-key-444444',
    SUPABASE_SERVICE_ROLE_KEY: 'custom-service-role-555555',
  };
  const raw =
    'err https://primary-proj.supabase.co/rest https://public-proj.supabase.co/auth ' +
    'custom-publishable-key-111111 custom-anon-key-222222 custom-secret-key-333333 ' +
    'custom-legacy-key-444444 custom-service-role-555555';
  const cleaned = formatErrorMessage(new Error(raw), env);
  assert.equal(cleaned.includes('primary-proj.supabase.co'), false);
  assert.equal(cleaned.includes('public-proj.supabase.co'), false);
  assert.equal(cleaned.includes('custom-publishable-key-111111'), false);
  assert.equal(cleaned.includes('custom-anon-key-222222'), false);
  assert.equal(cleaned.includes('custom-secret-key-333333'), false);
  assert.equal(cleaned.includes('custom-legacy-key-444444'), false);
  assert.equal(cleaned.includes('custom-service-role-555555'), false);
  assert.match(cleaned, /\[REDACTED\]/);
});

/* -------------------------------------------------------------------------- */
/* 3. (dev, ino) + nlink <= 1 verified snapshot cleanup & error redaction     */
/* -------------------------------------------------------------------------- */

test('#5921 createFileSnapshotWriter uses exclusive O_NOFOLLOW|O_NONBLOCK write and refuses cleanup unlink on (dev, ino) mismatch via atomic rename', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w189-ino-'));
  try {
    // Subcase A: exclusive write flags, 0o600 mode, and short write loop
    {
      const snap = makeSnapshot('2026-12-27T18:01:00.000Z');
      let writeFlags = 0;
      let writeMode: number | undefined;
      let writeCalls = 0;
      const writer = createFileSnapshotWriter(dir, {
        writeOpenFn: (async (
          filePath: Parameters<typeof open>[0],
          flags?: number,
          mode?: number
        ) => {
          writeFlags = typeof flags === 'number' ? flags : 0;
          writeMode = mode;
          const realHandle = await open(filePath, flags, mode);
          return {
            stat: () => realHandle.stat(),
            async write(buf: Buffer, offset: number, length: number, pos: number | null) {
              writeCalls += 1;
              return realHandle.write(buf, offset, Math.min(length, 23), pos);
            },
            close: () => realHandle.close(),
          } as unknown as Awaited<ReturnType<typeof open>>;
        }) as typeof open,
      });

      const writtenPath = await writer(snap);
      const expectedNoFollow = fsConstants.O_NOFOLLOW ?? 0;
      const expectedNonBlock = fsConstants.O_NONBLOCK ?? 0;
      assert.equal(
        writeFlags & (fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL),
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
      );
      assert.equal(writeFlags & expectedNoFollow, expectedNoFollow);
      assert.equal(writeFlags & expectedNonBlock, expectedNonBlock);
      assert.equal(writeMode, 0o600);
      assert.ok(writeCalls > 1, 'short write loop should perform multiple writes');
      if (process.platform !== 'win32') {
        const st = await stat(writtenPath);
        assert.equal(st.mode & 0o777, 0o600);
      }
    }

    // Subcase B: atomic rename swaps snapshot path to a different inode BEFORE cleanup ->
    // cleanup refuses to unlink the replacement file (using atomic rename avoids ext4 inode reuse)
    {
      const snap = makeSnapshot('2026-12-27T18:02:00.000Z');
      const victimPath = path.join(dir, 'victim-replacement.json');
      await writeFile(victimPath, '{"victim":true}\n', 'utf8');
      const victimBefore = await stat(victimPath);

      let unlinkCalled = false;
      const writer = createFileSnapshotWriter(dir, {
        openFn: (async target => {
          const targetPath = String(target);
          const origStat = await stat(targetPath);
          assert.notEqual(origStat.ino, victimBefore.ino, 'victim must hold distinct inode');
          // Atomically replace target with victim so the path now points to victimBefore.ino
          await rename(victimPath, targetPath);
          // Return fake mismatched content so verification fails via non-UnsafeSnapshotFileError
          // and exercises cleanupSnapshotFile's (dev, ino) verification guard.
          let served = false;
          const bad = Buffer.from('{"corrupted":true}\n', 'utf8');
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
        unlinkFn: (async target => {
          unlinkCalled = true;
          await unlink(target);
        }) as typeof unlink,
      });

      await assert.rejects(() => writer(snap), /does not read back as written/);
      assert.equal(unlinkCalled, false, 'cleanup must not unlink file with mismatched (dev, ino)');
      const snapFile = path.join(dir, 'set-master-status-2026-12-27T18-02-00-000Z.json');
      assert.equal(await readFile(snapFile, 'utf8'), '{"victim":true}\n');
      assert.equal((await stat(snapFile)).ino, victimBefore.ino);
    }

    // Subcase C: atomic rename swaps snapshot path before real O_NOFOLLOW read-back ->
    // readRegularFileUtf8NoFollow detects (dev, ino) mismatch directly on handle.stat()
    {
      const snap = makeSnapshot('2026-12-27T18:03:00.000Z');
      const victimPath = path.join(dir, 'victim-readback.json');
      await writeFile(victimPath, '{"victimReadback":true}\n', 'utf8');
      const victimBefore = await stat(victimPath);

      let unlinkCalled = false;
      const writer = createFileSnapshotWriter(dir, {
        openFn: (async (target, flags) => {
          const targetPath = String(target);
          await rename(victimPath, targetPath);
          return open(targetPath, flags);
        }) as typeof open,
        unlinkFn: (async target => {
          unlinkCalled = true;
          await unlink(target);
        }) as typeof unlink,
      });

      await assert.rejects(() => writer(snap), /was replaced before read-back verification/);
      assert.equal(unlinkCalled, false, 'cleanup must not unlink replaced file');
      const snapFile = path.join(dir, 'set-master-status-2026-12-27T18-03-00-000Z.json');
      assert.equal(await readFile(snapFile, 'utf8'), '{"victimReadback":true}\n');
      assert.equal((await stat(snapFile)).ino, victimBefore.ino);
    }

    // Subcase D: hardlink (nlink > 1) prevents cleanup unlink
    if (process.platform !== 'win32') {
      const snap = makeSnapshot('2026-12-27T18:04:00.000Z');
      const hardlinkAlias = path.join(dir, 'hardlink-alias.json');
      let unlinkCalled = false;
      const writer = createFileSnapshotWriter(dir, {
        openFn: (async target => {
          const targetPath = String(target);
          await link(targetPath, hardlinkAlias);
          let served = false;
          const bad = Buffer.from('{"corrupted":true}\n', 'utf8');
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
        unlinkFn: (async target => {
          unlinkCalled = true;
          await unlink(target);
        }) as typeof unlink,
      });

      await assert.rejects(() => writer(snap), /does not read back as written/);
      assert.equal(unlinkCalled, false, 'cleanup must skip unlink when nlink > 1');
      const snapFile = path.join(dir, 'set-master-status-2026-12-27T18-04-00-000Z.json');
      assert.equal((await stat(snapFile)).nlink, 2);
      assert.equal((await stat(hardlinkAlias)).nlink, 2);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('#5921 createFileSnapshotWriter redacts secrets in verifyErr and cleanupErr', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'set-master-status-w189-redact-'));
  const prevSecret = process.env.SUPABASE_SECRET_KEY;
  const secret = 'SNAPSHOT_ERR_ENV_SECRET_667788';
  process.env.SUPABASE_SECRET_KEY = secret;
  const warnLines: string[] = [];
  const origWarn = console.warn;
  console.warn = (msg: unknown) => {
    if (typeof msg === 'string') warnLines.push(msg);
  };

  try {
    const snap = makeSnapshot('2026-12-27T18:05:00.000Z');
    const writer = createFileSnapshotWriter(dir, {
      openFn: (async () => {
        throw new Error(
          `verify boom with ${secret} Bearer rawVerifyBearer999 https://admin:verifyPass@db.example.com/x`
        );
      }) as typeof open,
      unlinkFn: (async () => {
        throw new Error(
          `unlink boom with ${secret} Bearer rawCleanupBearer999 https://admin:cleanupPass@db.example.com/x`
        );
      }) as typeof unlink,
    });

    await assert.rejects(
      () => writer(snap),
      err => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(secret), false, 'verifyErr leaked env secret');
        assert.equal(err.message.includes('rawVerifyBearer999'), false, 'verifyErr leaked bearer');
        assert.equal(err.message.includes('verifyPass'), false, 'verifyErr leaked URL password');
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      }
    );

    const cleanupLog = warnLines.find(line => line.includes('status.snapshot_cleanup'));
    assert.ok(cleanupLog !== undefined, 'expected cleanup warning log');
    assert.equal(cleanupLog.includes(secret), false, 'cleanupErr leaked env secret');
    assert.equal(cleanupLog.includes('rawCleanupBearer999'), false, 'cleanupErr leaked bearer');
    assert.equal(cleanupLog.includes('cleanupPass'), false, 'cleanupErr leaked URL password');
    assert.match(cleanupLog, /\[REDACTED\]/);
  } finally {
    console.warn = origWarn;
    if (prevSecret === undefined) {
      delete process.env.SUPABASE_SECRET_KEY;
    } else {
      process.env.SUPABASE_SECRET_KEY = prevSecret;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* 4. Frozen null-prototype env snapshot, resolveDotenvPaths, exitCode = 1    */
/* -------------------------------------------------------------------------- */

test('#5921 snapshotStatusEnv and createRateSupabaseClientFromEnv read env strictly once into a frozen null-prototype snapshot', async () => {
  const reads: Record<string, number> = {};
  const singleReadEnv: Record<string, string | undefined> = {};
  const values: Record<string, string> = {
    SUPABASE_URL: 'https://single-read.supabase.co/',
    NEXT_PUBLIC_SUPABASE_URL: 'https://public-single-read.supabase.co',
    SUPABASE_SECRET_KEY: 'single-read-secret-key-999111',
    SUPABASE_KEY: 'single-read-legacy-key-999222',
    SUPABASE_SERVICE_ROLE_KEY: 'single-read-service-role-999333',
    SUPABASE_PUBLISHABLE_KEY: 'single-read-publishable-999444',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'single-read-anon-999555',
  };
  for (const [k, v] of Object.entries(values)) {
    reads[k] = 0;
    Object.defineProperty(singleReadEnv, k, {
      enumerable: true,
      configurable: true,
      get() {
        reads[k] = (reads[k] ?? 0) + 1;
        if (reads[k]! > 1) {
          throw new Error(`TOCTOU: ${k} read more than once`);
        }
        return v;
      },
    });
  }

  const snap = snapshotStatusEnv(singleReadEnv);
  assert.equal(Object.getPrototypeOf(snap), null, 'env snapshot must have null prototype');
  assert.equal(Object.isFrozen(snap), true, 'env snapshot must be frozen');
  for (const [k, v] of Object.entries(values)) {
    assert.equal(reads[k], 1, `${k} must be read strictly once`);
    assert.equal(snap[k], v);
  }

  // Passing the frozen null-prototype snapshot to createRateSupabaseClientFromEnv succeeds
  // and redacts all snapshot secrets on client error without re-reading the original env.
  await assert.rejects(
    () =>
      createRateSupabaseClientFromEnv(snap as Record<string, string | undefined>, {
        createClientFn: (() => {
          throw new Error(
            'init failed https://single-read.supabase.co ' +
              'single-read-publishable-999444 single-read-anon-999555 single-read-service-role-999333'
          );
        }) as unknown as typeof import('@supabase/supabase-js').createClient,
      }),
    err => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes('single-read.supabase.co'), false);
      assert.equal(err.message.includes('single-read-publishable-999444'), false);
      assert.equal(err.message.includes('single-read-anon-999555'), false);
      assert.equal(err.message.includes('single-read-service-role-999333'), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );
  for (const k of Object.keys(values)) {
    assert.equal(reads[k], 1, `${k} must not be re-read`);
  }

  // Direct single-read env passed straight to createRateSupabaseClientFromEnv also reads once
  let directUrlReads = 0;
  let directKeyReads = 0;
  const directEnv: Record<string, string | undefined> = {};
  Object.defineProperty(directEnv, 'SUPABASE_URL', {
    enumerable: true,
    configurable: true,
    get() {
      directUrlReads += 1;
      if (directUrlReads > 1) throw new Error('TOCTOU url');
      return 'https://direct-once.supabase.co';
    },
  });
  Object.defineProperty(directEnv, 'SUPABASE_SECRET_KEY', {
    enumerable: true,
    configurable: true,
    get() {
      directKeyReads += 1;
      if (directKeyReads > 1) throw new Error('TOCTOU key');
      return 'direct-once-secret-key-444555';
    },
  });
  const fakeScoped = { from: () => ({}) };
  const client = await createRateSupabaseClientFromEnv(directEnv, {
    createClientFn: (() => ({
      schema: () => fakeScoped,
    })) as unknown as typeof import('@supabase/supabase-js').createClient,
  });
  assert.equal(client as unknown, fakeScoped);
  assert.equal(directUrlReads, 1);
  assert.equal(directKeyReads, 1);
});

test('#5921 resolveDotenvPaths and loadDotenv resolve relative to import.meta.url, direct entry uses exitCode = 1, and source has zero Unicode dashes', async () => {
  const virtualModuleUrl = pathToFileURL(
    '/repo/apps/importer/src/shopee/jobs/set-master-status.ts'
  ).href;
  assert.deepEqual(resolveDotenvPaths(virtualModuleUrl), [
    path.resolve('/repo/apps/importer/.env'),
    path.resolve('/repo/.env'),
  ]);

  // Rejects non-file URLs, control chars, percent-encoded control chars, lone surrogates, non-strings
  assert.deepEqual(resolveDotenvPaths('https://example.com/set-master-status.ts'), []);
  assert.deepEqual(resolveDotenvPaths('file:///tmp/job\u0000.ts'), []);
  assert.deepEqual(resolveDotenvPaths('file:///tmp/job%00.ts'), []);
  assert.deepEqual(resolveDotenvPaths('file:///tmp/job%0a.ts'), []);
  assert.deepEqual(resolveDotenvPaths('file:///tmp/job\uD800.ts'), []);
  assert.deepEqual(resolveDotenvPaths(null), []);

  // loadDotenv passes resolved absolute paths with quiet: true and ignores config errors
  const seen: Array<{ path?: string; quiet?: boolean } | undefined> = [];
  assert.doesNotThrow(() =>
    loadDotenv(opts => {
      seen.push(opts);
      throw new Error('dotenv failed');
    }, virtualModuleUrl)
  );
  assert.deepEqual(seen, [
    { path: path.resolve('/repo/apps/importer/.env'), quiet: true },
    { path: path.resolve('/repo/.env'), quiet: true },
  ]);
  assert.doesNotThrow(() =>
    loadDotenv(null as unknown as typeof import('dotenv').config, virtualModuleUrl)
  );

  // Verify direct execution uses process.exitCode = 1 (not process.exit(1)),
  // shares envSnapshot, and neither source nor test contains Unicode em/en-dashes.
  const jobFilePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../jobs/set-master-status.ts'
  );
  const testFilePath = fileURLToPath(import.meta.url);
  const jobSource = await readFile(jobFilePath, 'utf8');
  const testSource = await readFile(testFilePath, 'utf8');

  assert.equal(jobSource.includes('process.exit(1)'), false, 'must not call process.exit(1)');
  assert.equal(jobSource.includes('process.exitCode = 1'), true, 'must set process.exitCode = 1');
  assert.equal(
    jobSource.includes('envSnapshot = snapshotStatusEnv('),
    true,
    'direct execution must capture single envSnapshot'
  );
  assert.equal(/[\u2013\u2014]/.test(jobSource), false, 'job source must have zero Unicode dashes');
  assert.equal(
    /[\u2013\u2014]/.test(testSource),
    false,
    'test source must have zero Unicode dashes'
  );
});

test('#5921 new redaction and env helpers stay prototype-safe under Array.prototype.push pollution', () => {
  const originalPush = Array.prototype.push;
  try {
    Object.defineProperty(Array.prototype, 'push', {
      configurable: true,
      writable: true,
      value() {
        throw new Error('Array.prototype.push must not be called');
      },
    });
    const secretKey = ['proto', 'safe', 'secret', '112233'].join('-');
    const pubKey = ['proto', 'safe', 'pub', '445566'].join('-');
    const env = snapshotStatusEnv({
      SUPABASE_URL: 'https://proto-safe.supabase.co/',
      SUPABASE_SECRET_KEY: secretKey,
      SUPABASE_PUBLISHABLE_KEY: pubKey,
    });
    const redacted = formatErrorMessage(
      new Error(`err https://proto-safe.supabase.co ${secretKey} ${pubKey} https://u:p@host/x`),
      env
    );
    assert.equal(
      redacted,
      'err [REDACTED] [REDACTED] [REDACTED] https://[REDACTED]:[REDACTED]@host/x'
    );
  } finally {
    Object.defineProperty(Array.prototype, 'push', {
      configurable: true,
      writable: true,
      value: originalPush,
    });
  }
});

test('#5921 partial-write recovery counts and rollback status survive 500-char fatal error formatting', async () => {
  const longDbErr = `upstream failure ${'e'.repeat(600)}`;
  const client = {
    from(table: string) {
      let isUpdate = false;
      let isIdIn = false;
      const eq: Array<[string, unknown]> = [];
      const builder = {
        select() {
          if (isUpdate) {
            const idCond = eq.find(([c]) => c === 'id' || c === 'master_id');
            const key = String(idCond?.[1] ?? '');
            if (table === 'master_products' && key === 'm2') {
              return Promise.resolve({ data: null, error: { message: longDbErr } });
            }
            return Promise.resolve({ data: [{ id: key }], error: null });
          }
          return builder;
        },
        in(col: string) {
          isIdIn = col === 'id';
          if (table === 'master_products' && isIdIn) {
            return Promise.resolve({
              data: [{ id: 'm2', status: 'published' }],
              error: null,
            });
          }
          if (table === 'master_products') {
            return Promise.resolve({
              data: [
                { id: 'm1', slug: 'hotel-a', status: 'published', item_id: 'i1' },
                { id: 'm2', slug: 'hotel-b', status: 'published', item_id: 'i2' },
              ],
              error: null,
            });
          }
          if (table === 'items') {
            return Promise.resolve({
              data: [
                { id: 'i1', status: 'published' },
                { id: 'i2', status: 'published' },
              ],
              error: null,
            });
          }
          return Promise.resolve({ data: [], error: null });
        },
        update() {
          isUpdate = true;
          return builder;
        },
        eq(c: string, v: unknown) {
          eq.push([c, v]);
          return builder;
        },
      };
      return builder;
    },
  } as unknown as RateSupabaseClient;

  await assert.rejects(
    () =>
      setMasterStatusWith(
        client,
        baseArgs({ slugs: ['hotel-a', 'hotel-b'], apply: true, expect: 2 }),
        async () => '/memory/snap.json'
      ),
    err => {
      assert.ok(err instanceof Error);
      const fatalMsg = formatErrorMessage(err, {});
      assert.ok(fatalMsg.length <= 500, `fatalMsg exceeded 500 chars: ${fatalMsg.length}`);
      assert.match(fatalMsg, /\(1 written before it\); master status unchanged \(published\)/);
      return true;
    }
  );
});

/* -------------------------------------------------------------------------- */
/* 5. Wave 189 P1 fixes (#5943): empty headers & URL-prefix/userinfo union    */
/* -------------------------------------------------------------------------- */

test('#5943 empty/multiline credential headers never swallow the next header name or leak its secret', () => {
  const cases: ReadonlyArray<{ label: string; raw: string }> = [
    {
      label: 'empty Authorization CRLF X-Api-Key',
      raw: 'Authorization:\r\nX-Api-Key: secret_token_12345',
    },
    {
      label: 'empty Authorization Bearer CRLF X-Api-Key',
      raw: 'Authorization: Bearer \r\nX-Api-Key: secret_token_12345',
    },
    {
      label: 'empty apikey LF password',
      raw: 'apikey:\npassword: secret_token_12345',
    },
    {
      label: 'empty standalone Bearer CRLF X-Api-Key',
      raw: 'Bearer \r\nX-Api-Key: secret_token_12345',
    },
    {
      label: 'empty Authorization Bearer CRLF Bearer token',
      raw: 'Authorization: Bearer \r\nBearer secret_token_12345',
    },
    {
      label: 'empty Authorization followed by quoted X-Api-Key',
      raw: 'Authorization:\r\n"X-Api-Key": "secret_token_12345"',
    },
    {
      label: 'chained empty headers before secret',
      raw: 'Authorization:\r\nX-Api-Key:\r\npassword: secret_token_12345',
    },
    {
      label: 'arbitrary 12-space run after Authorization Bearer',
      raw: `Authorization: Bearer${' '.repeat(12)}secret_token_12345`,
    },
    {
      label: 'arbitrary 12-space run after standalone Basic',
      raw: `Basic${' '.repeat(12)}secret_token_12345`,
    },
  ];

  for (const tc of cases) {
    const out = redactSecrets(tc.raw);
    assert.equal(
      out.includes('secret_token_12345'),
      false,
      `${tc.label}: leaked secret in "${out}"`
    );
    assert.match(out, /\[REDACTED\]/, `${tc.label}: expected [REDACTED] marker in "${out}"`);
  }

  // Quoted value containing key=value must still redact the entire quoted value
  assert.equal(
    redactSecrets('Authorization: "password=secret_token_12345" ok'),
    'Authorization: [REDACTED] ok'
  );
});

test('#5943 URL-prefix env/candidate literal unions with URL-userinfo span without leaking password', () => {
  // Exact reproduction: candidate matches scheme + host prefix before `:password@`
  const out = redactSecrets('https://db.internal:super_secret_pw@proxy.internal/v1', [
    'https://db.internal',
  ]);
  assert.equal(out.includes('super_secret_pw'), false, `leaked password: ${out}`);
  assert.equal(out.includes('db.internal'), false, `leaked candidate URL: ${out}`);
  assert.equal(out, '[REDACTED]@proxy.internal/v1');

  // Via formatErrorMessage with SUPABASE_URL having trailing slash (stripped to https://db.internal)
  const envOut = formatErrorMessage(
    new Error('connect https://db.internal:super_secret_pw@proxy.internal/v1 failed'),
    { SUPABASE_URL: 'https://db.internal/' }
  );
  assert.equal(envOut.includes('super_secret_pw'), false, `leaked password via env: ${envOut}`);
  assert.equal(envOut.includes('db.internal'), false, `leaked SUPABASE_URL via env: ${envOut}`);
  assert.equal(envOut, 'connect [REDACTED]@proxy.internal/v1 failed');

  // Non-overlapping URL userinfo + host candidate redacts both independently
  const hostOut = redactSecrets('https://admin:topSecret@db.internal/v1', ['db.internal']);
  assert.equal(hostOut, 'https://[REDACTED]:[REDACTED]@[REDACTED]/v1');

  // Candidate covering entire URL including userinfo redacts full span
  const fullOut = redactSecrets('https://u:p@db.internal/v1', ['https://u:p@db.internal']);
  assert.equal(fullOut, '[REDACTED]/v1');
});

test('#5943 oversized (>256KiB) extra secret after 6k or 262k prefix is included in scan margin and leaks zero fragments', () => {
  const secretHead = 'OVERSIZED_SECRET_HEAD_MARKER_112233';
  const secretTail = 'OVERSIZED_SECRET_TAIL_MARKER_445566';
  const oversizedSecret = `${secretHead}${'S'.repeat(304_000 - secretHead.length - secretTail.length)}${secretTail}`;
  assert.equal(oversizedSecret.length, 304_000);

  // 1. Exact Codex repro: 304,000-char secret after 6,000 chars of ordinary text
  const after6k = `${'a'.repeat(6000)} ${oversizedSecret}`;
  const out6kFull = redactSecretPatterns(after6k, [oversizedSecret]);
  assert.equal(out6kFull.includes(secretHead), false, 'leaked oversized secret head after 6k');
  assert.equal(out6kFull.includes('SSSSSSSS'), false, 'leaked oversized secret body after 6k');
  assert.equal(out6kFull.includes(secretTail), false, 'leaked oversized secret tail after 6k');
  assert.equal(out6kFull, `${'a'.repeat(6000)} [REDACTED]`);

  // 2. Oversized secret straddling the 256 KiB scan boundary leaks zero fragments
  const after262k = `msg ${'x'.repeat(262_132)} ${oversizedSecret}`;
  const out262k = formatErrorMessage(new Error(after262k), {
    SUPABASE_SECRET_KEY: oversizedSecret,
  });
  assert.equal(out262k.includes(secretHead), false, 'leaked oversized secret head at 262k');
  assert.equal(out262k.includes('SSSSSSSS'), false, 'leaked oversized secret body at 262k');
  assert.equal(out262k.includes(secretTail), false, 'leaked oversized secret tail at 262k');
});
