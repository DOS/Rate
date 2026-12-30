/**
 * DOS/Rate#5937 (Wave 190): hardening regression suite for `backfill-review-risk.ts`:
 * - Linear-time O(n) `redactUrlUserinfo` scanner tracking the last `@` before RFC 3986
 *   authority terminators (`/`, `?`, `#`, `"`, `` ` ``, `<`, `>`, `\`, whitespace, nested `://`)
 *   while preserving RFC 3986 sub-delims (`, ; ( ) '`) and skipping `[REDACTED]` markers
 * - Linear-time KMP O(N + M) + merged-interval span replacement for overlapping secrets
 *   (including 16 periodic 4 KiB candidates over 256 KiB completing in `< 1000 ms`)
 * - Unified linear-time key-value and `authorization` / `Bearer` / `Basic` redaction
 *   (including `api_key=Basic ...`, quoted, JSON-escaped-quote `\"...\"`, triple-backslash
 *   escapes `\\\n`, trailing `\`/`\\` at EOF, and standalone quoted/escaped `Bearer|Basic`),
 *   plus `SUPABASE_ANON_KEY` in `collectEnvSecrets`
 * - Pre-truncation bounded scan window (`MAX_REDACT_SCAN_LENGTH`, 256 KiB) BEFORE capping
 *   output at `MAX_REDACT_INPUT_LENGTH` (16 KiB) / 500 chars
 * - Single-read frozen null-prototype env snapshot (`snapshotBackfillEnv`) shared across
 *   `createRateSupabaseClientFromEnv` and `.catch()` fatal redaction
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_REDACT_INPUT_LENGTH,
  MAX_REDACT_SCAN_LENGTH,
  createRateSupabaseClientFromEnv,
  formatErrorMessage,
  redactSecretPatterns,
  redactSecrets,
  redactUrlUserinfo,
  snapshotBackfillEnv,
  type CreateRateSupabaseClientOptions,
} from '../jobs/backfill-review-risk.js';

const makeOpaque = (...parts: string[]): string => parts.join('');
const OPAQUE_URL = makeOpaque('https://', 'opaque-tenant-w190', '.supabase.co');
const OPAQUE_NEXT_URL = makeOpaque('https://', 'opaque-next-w190', '.supabase.co');
const OPAQUE_SECRET_KEY = makeOpaque('opaque_', 'supa_', 'secret_', 'w190_', '1001');
const OPAQUE_LEGACY_KEY = makeOpaque('opaque_', 'supa_', 'key_', 'w190_', '1002');
const OPAQUE_SERVICE_ROLE = makeOpaque('opaque_', 'supa_', 'svcrole_', 'w190_', '1003');
const OPAQUE_PUBLISHABLE = makeOpaque('opaque_', 'supa_', 'pub_', 'w190_', '1004');
const OPAQUE_ANON_KEY = makeOpaque('opaque_', 'supa_', 'anon_', 'w190_', '1005');
const OPAQUE_NEXT_ANON = makeOpaque('opaque_', 'supa_', 'nextanon_', 'w190_', '1006');

// Wall-clock ceiling (after warm-up, best of 3 for KMP checks) absorbs shared CI runner
// contention while still failing orders-of-magnitude slower quadratic regressions (DOS/Rate#6856).
const LINEAR_TIMING_MAX_MS = 1000;

function measureBestMs<T>(fn: () => T, attempts = 3): { result: T; elapsedMs: number } {
  // Run one un-timed warm-up call so JIT overhead does not inflate the first timing on cold runners.
  let result = fn();
  let bestMs = Number.POSITIVE_INFINITY;
  for (let i = 0; i < attempts; i += 1) {
    const start = performance.now();
    result = fn();
    const elapsedMs = performance.now() - start;
    if (elapsedMs < bestMs) {
      bestMs = elapsedMs;
    }
  }
  return { result, elapsedMs: bestMs };
}

describe('backfill-review-risk Wave 190 hardening (DOS/Rate#5937)', () => {
  describe('linear-time redactUrlUserinfo scanner, RFC 3986 punctuation, and [REDACTED] markers', () => {
    it(`completes in strictly linear time (< ${LINEAR_TIMING_MAX_MS} ms) on 150k-char ReDoS payloads`, () => {
      formatErrorMessage(new Error('a'.repeat(4096)), {});
      const t0 = performance.now();
      const outLong = formatErrorMessage(new Error('a'.repeat(150_000)), {});
      const elapsedMs = performance.now() - t0;
      assert.ok(
        elapsedMs < LINEAR_TIMING_MAX_MS,
        `formatErrorMessage(150k 'a') took ${elapsedMs.toFixed(1)} ms (expected < ${LINEAR_TIMING_MAX_MS} ms)`
      );
      assert.equal(outLong.length, 500);
      assert.equal(outLong, 'a'.repeat(500));

      const adversarialPayloads = [
        'a://'.repeat(35_000),
        `a${'1'.repeat(150_000)}://user:pass@host/path`,
        `${'1'.repeat(150_000)}://user:pass@host/path`,
        `${'1'.repeat(100)}://`.repeat(1500),
        `https://${'[REDACTED]'.repeat(12_000)}@host/path`,
        `https://${'[REDACTED]'.repeat(12_000)}/path`,
      ];
      for (const payload of adversarialPayloads) {
        const start = performance.now();
        redactUrlUserinfo(payload);
        formatErrorMessage(new Error(payload), {});
        const dt = performance.now() - start;
        assert.ok(
          dt < LINEAR_TIMING_MAX_MS,
          `adversarial URL payload took ${dt.toFixed(1)} ms (expected < ${LINEAR_TIMING_MAX_MS} ms)`
        );
      }
    });

    it('tracks last @ before authority terminators, preserves RFC 3986 sub-delims, and skips [REDACTED] markers', () => {
      // @-in-password tracks last '@' before authority boundary so password tail never leaks
      assert.equal(
        redactUrlUserinfo('https://user:p@ssword@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://u:p@extra@host:5432/p'),
        'https://[REDACTED]:[REDACTED]@host:5432/p'
      );

      // RFC 3986 sub-delim punctuation (, ; ( ) ') inside userinfo
      assert.equal(
        redactUrlUserinfo("https://user,name;1(a)'b:p,a;s(s)'@db.example.com:5432/app"),
        'https://[REDACTED]:[REDACTED]@db.example.com:5432/app'
      );
      assert.equal(
        redactUrlUserinfo("postgres+async-1.0://tok,en;1(2)'3@db.example.com/app"),
        'postgres+async-1.0://[REDACTED]@db.example.com/app'
      );

      // Skipping [REDACTED] markers without premature authority breaks
      assert.equal(
        redactUrlUserinfo('https://[REDACTED]:rawSecretPass@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://rawUserName:[REDACTED]@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://[REDACTED]:[REDACTED]@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://[REDACTED]@db.example.com/app'),
        'https://[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://[REDACTED]user:secretPass@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://user:pass@[REDACTED]/app'),
        'https://[REDACTED]:[REDACTED]@[REDACTED]/app'
      );
      assert.equal(
        redactUrlUserinfo('https://[REDACTED]/users/alice@example.com'),
        'https://[REDACTED]/users/alice@example.com'
      );
      // Pre-redacted env secret inside URL userinfo does not leak adjacent password
      assert.equal(
        redactSecrets('https://knownUser99:otherSecret88@db.example.com/app', ['knownUser99']),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );

      // Authority terminators prevent false-positive redaction of later '@' emails
      assert.equal(
        redactUrlUserinfo('https://db.example.com/users/alice@example.com'),
        'https://db.example.com/users/alice@example.com'
      );
      assert.equal(
        redactUrlUserinfo('https://db.example.com?email=alice@example.com'),
        'https://db.example.com?email=alice@example.com'
      );
      assert.equal(
        redactUrlUserinfo('https://db.example.com#section@example.com'),
        'https://db.example.com#section@example.com'
      );
      assert.equal(
        redactUrlUserinfo('{"url":"https://db.example.com","email":"alice@example.com"}'),
        '{"url":"https://db.example.com","email":"alice@example.com"}'
      );
      assert.equal(
        redactUrlUserinfo('`https://db.example.com` alice@example.com'),
        '`https://db.example.com` alice@example.com'
      );
      assert.equal(
        redactUrlUserinfo('<https://db.example.com> <alice@example.com>'),
        '<https://db.example.com> <alice@example.com>'
      );
      assert.equal(
        redactUrlUserinfo('https://db.example.com\\alice@example.com'),
        'https://db.example.com\\alice@example.com'
      );
      assert.equal(
        redactUrlUserinfo('https://db.example.com mail alice@example.com'),
        'https://db.example.com mail alice@example.com'
      );

      // Nested '://', comma-adjacent URLs, IPv6 literals, and edge schemes
      assert.equal(
        redactUrlUserinfo('foo://a.b.c://u:p@host/p'),
        'foo://a.b.c://[REDACTED]:[REDACTED]@host/p'
      );
      assert.equal(
        redactUrlUserinfo('https://host1.example,https://u:p@host2.example/p'),
        'https://host1.example,https://[REDACTED]:[REDACTED]@host2.example/p'
      );
      assert.equal(
        redactUrlUserinfo('https://u1:p1@h1.example,https://u2:p2@h2.example/p'),
        'https://[REDACTED]:[REDACTED]@h1.example,https://[REDACTED]:[REDACTED]@h2.example/p'
      );
      assert.equal(
        redactUrlUserinfo('https://user:pass@[::1]:5432/db'),
        'https://[REDACTED]:[REDACTED]@[::1]:5432/db'
      );
      assert.equal(
        redactUrlUserinfo('https://userOnly@db.example.com:5432/app'),
        'https://[REDACTED]@db.example.com:5432/app'
      );
      assert.equal(
        redactUrlUserinfo('HTTPS://:passOnly@db.example.com/app'),
        'HTTPS://[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://userOnly:@db.example.com/app'),
        'https://[REDACTED]@db.example.com/app'
      );
      assert.equal(redactUrlUserinfo('https://@db.example.com/app'), 'https://@db.example.com/app');
      assert.equal(
        redactUrlUserinfo('123://user:pass@db.example.com/app'),
        '123://user:pass@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('://user:pass@db.example.com/app'),
        '://user:pass@db.example.com/app'
      );
    });
  });

  describe('KMP O(N + M) overlapping explicit-secret redaction and 256 KiB pre-truncation window', () => {
    it('exports expected scan and output cap constants', () => {
      assert.equal(MAX_REDACT_INPUT_LENGTH, 16_384);
      assert.equal(MAX_REDACT_SCAN_LENGTH, 256 * 1024);
    });

    it(`merges overlapping and self-overlapping secrets without leaking tails and handles 16 periodic 4 KiB candidates over 256 KiB in < ${LINEAR_TIMING_MAX_MS} ms`, () => {
      // Overlapping secret pairs in both orders
      assert.equal(redactSecrets('abcdefghIJ', ['abcdefgh', 'cdefghIJ']), '[REDACTED]');
      assert.equal(redactSecrets('abcdefghIJ', ['cdefghIJ', 'abcdefgh']), '[REDACTED]');

      // Chained 3-way and nested overlaps
      assert.equal(
        redactSecrets('prefix aaaaaa11bbbb2222 suffix', [
          'aaaaaa11',
          'aa11bbbb',
          'bbbb2222',
          '11bbbb',
        ]),
        'prefix [REDACTED] suffix'
      );

      // Self-overlapping single secret leaves zero unredacted tail
      assert.equal(redactSecrets('xxababababxx', ['ababab']), 'xx[REDACTED]xx');

      // Adjacent non-overlapping secrets stay distinct
      assert.equal(
        redactSecrets('secretAAsecretBB', ['secretAA', 'secretBB']),
        '[REDACTED][REDACTED]'
      );

      // Candidate overlapping with URL userinfo (merged on original text) never leaks the password
      const urlOverlapOut = redactSecrets('https://supabase.local:opaquePass987@db.example/v1', [
        'https://supabase.local',
      ]);
      assert.equal(urlOverlapOut.includes('opaquePass987'), false, `got: ${urlOverlapOut}`);
      assert.equal(
        urlOverlapOut.includes('https://supabase.local'),
        false,
        `got: ${urlOverlapOut}`
      );
      assert.equal(urlOverlapOut, '[REDACTED]@db.example/v1');

      // 16 periodic 4 KiB candidates over 256 KiB complete in < 1000 ms (best of 3 after warm-up)
      const haystack256k = 'ab'.repeat(131_072);
      const periodic4kCandidates = Array.from({ length: 16 }, (_, idx) => {
        const suffix = idx % 2 === 0 ? 'ab' : `x${idx}`;
        return `${'ab'.repeat(2047)}${suffix}`;
      });
      const { result: periodicOut, elapsedMs } = measureBestMs(() =>
        redactSecretPatterns(haystack256k, periodic4kCandidates)
      );
      assert.ok(
        elapsedMs < LINEAR_TIMING_MAX_MS,
        `16 periodic 4 KiB KMP candidates over 256 KiB took ${elapsedMs.toFixed(1)} ms (expected < ${LINEAR_TIMING_MAX_MS} ms)`
      );
      assert.equal(periodicOut, '[REDACTED]');

      // #5968: 16 mid-tail mismatch 4 KiB candidates against 256 KiB repeated text run pure KMP
      const repeated256k = 'a'.repeat(262_144);
      const midTailMismatchCandidates = Array.from(
        { length: 16 },
        (_, idx) => `${'a'.repeat(2000)}${String.fromCharCode(0x41 + idx)}${'a'.repeat(2095)}`
      );
      const { result: midTailOut, elapsedMs: midTailMs } = measureBestMs(() =>
        redactSecretPatterns(repeated256k, midTailMismatchCandidates)
      );
      assert.ok(
        midTailMs < LINEAR_TIMING_MAX_MS,
        `16 mid-tail mismatch 4 KiB KMP candidates over 256 KiB took ${midTailMs.toFixed(1)} ms (expected < ${LINEAR_TIMING_MAX_MS} ms)`
      );
      assert.equal(midTailOut.length, MAX_REDACT_INPUT_LENGTH);

      // Repetitive 4,000-char single secret against 150k-char input stays linear (< 1000 ms)
      const repeatSecret = 'a'.repeat(4000);
      const repeatHaystack = 'a'.repeat(150_000);
      const { result: repeatOut, elapsedMs: elapsedRepeatMs } = measureBestMs(() =>
        redactSecrets(repeatHaystack, [repeatSecret])
      );
      assert.ok(
        elapsedRepeatMs < LINEAR_TIMING_MAX_MS,
        `self-overlapping KMP took ${elapsedRepeatMs.toFixed(1)} ms (expected < ${LINEAR_TIMING_MAX_MS} ms)`
      );
      assert.equal(repeatOut, '[REDACTED]');

      // Oversized secrets (> 4,096 chars and > 256 KiB) fail closed without leaking prefixes
      const secret4097 = `OVERSIZED_${'x'.repeat(4087)}`;
      assert.equal(secret4097.length, 4097);
      const out4097 = redactSecrets(`leak ${secret4097} ok`, [secret4097]);
      assert.equal(out4097, 'leak [REDACTED] ok');
      assert.equal(out4097.includes('OVERSIZED_'), false);

      const secret300k = `HUGE_${'q'.repeat(300_000)}`;
      const out300k = redactSecrets(secret300k, [secret300k]);
      assert.equal(out300k.includes('HUGE_'), false, `got: ${out300k}`);
      assert.equal(out300k.includes('qqqq'), false, `got: ${out300k}`);

      // Oversized secret appearing after a 20 KiB Bearer prefix still fails closed without leaking its head
      const lateOversizedSecret = `private fragment ${'z'.repeat(300_000)}`;
      const outLateOversized = redactSecrets(
        `Bearer ${'x'.repeat(20_000)} ${lateOversizedSecret}`,
        [lateOversizedSecret]
      );
      assert.equal(outLateOversized.includes('private'), false, `got: ${outLateOversized}`);
      assert.equal(outLateOversized.includes('fragment'), false, `got: ${outLateOversized}`);
      assert.equal(outLateOversized, 'Bearer [REDACTED] [REDACTED] [truncated]');

      // Oversized secret with >266 KiB leading control/whitespace chars still redacts its tail
      const wsPaddedOversized = `${'\n'.repeat(300_000)}TOP_SECRET_TAIL_999`;
      assert.equal(redactSecrets(wsPaddedOversized, [wsPaddedOversized]), '[REDACTED]');

      // Whitespace-padded raw candidate with length >= 6 and trimmed length < 6 remains redacted
      assert.equal(redactSecrets('fatal abcde done', ['abcde ']), 'fatal [REDACTED]done');
    });

    it('redacts secrets crossing 500-char, 16 KiB, and 256 KiB boundaries before capping output', () => {
      const lateSecret = makeOpaque('LATE_', 'POST_16K_', 'SECRET_', '778899');

      // 1. Secret straddling 500-char cap in redactSecrets leaks zero characters
      const straddle500 = `${'a'.repeat(495)}${lateSecret} end`;
      const out500 = redactSecrets(straddle500, [lateSecret]);
      assert.equal(out500.includes('LATE_'), false, `got: ${out500}`);
      assert.equal(out500.length, 500);

      // 2. Post-16 KiB secret after a 20 KiB Bearer header is redacted before truncation
      const post16kPayload = `Bearer ${'x'.repeat(20_000)} tail=${lateSecret} done`;
      const post16kOut = redactSecrets(post16kPayload, [lateSecret]);
      assert.equal(post16kOut, 'Bearer [REDACTED] tail=[REDACTED] done');

      // 3. Leading whitespace/control chars > 16 KiB do not hide a secret beyond 16 KiB
      const paddedPayload = `${'\n\t '.repeat(6000)}err ${lateSecret}`;
      assert.equal(redactSecrets(paddedPayload, [lateSecret]), 'err [REDACTED]');

      // 4. Secret straddling 16 KiB cap in redactSecretPatterns leaks zero characters
      const straddle16k = `${'a'.repeat(16_380)}${lateSecret}`;
      const out16k = redactSecretPatterns(straddle16k, [lateSecret]);
      assert.equal(out16k.includes('LATE_'), false);
      assert.equal(out16k.length <= MAX_REDACT_INPUT_LENGTH, true);

      // 5. Overlapping secrets straddling 256 KiB safeLimit cut boundary leak zero fragments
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

      // 6. Overlapping secrets before safeLimit in a >256 KiB payload preserve safe prefix + [truncated]
      const beforeCutPayload = `ok ${mergedText} zzz ${'z'.repeat(270_000)}`;
      const beforeCutOut = formatErrorMessage(new Error(beforeCutPayload), env);
      assert.equal(beforeCutOut.startsWith('ok [REDACTED] zzz'), true, `got: ${beforeCutOut}`);
      assert.equal(beforeCutOut.includes('OVERLAP'), false);
      assert.equal(beforeCutOut.includes('BBB222'), false);
      assert.match(beforeCutOut, /\[truncated\]/);
    });
  });

  describe('unified key-value, authorization, Bearer/Basic redaction and SUPABASE_ANON_KEY', () => {
    it('redacts key-value auth schemes, quoted, JSON-escaped, triple-backslash, trailing EOF backslashes, and standalone Bearer/Basic in linear time', () => {
      // api_key=Basic / Bearer and authorization=Bearer / Basic
      assert.equal(redactSecrets('err api_key=Basic fakeToken123 ok'), 'err api_key=[REDACTED] ok');
      assert.equal(
        redactSecrets('err api_key=Bearer fakeToken123 ok'),
        'err api_key=[REDACTED] ok'
      );
      assert.equal(
        redactSecrets('err authorization=Bearer fakeToken123 ok'),
        'err authorization=[REDACTED] ok'
      );
      assert.equal(
        redactSecrets('err authorization=Basic fakeToken123 ok'),
        'err authorization=[REDACTED] ok'
      );
      assert.equal(
        redactSecrets('err authorization: Bearer "tok\\"tail" ok'),
        'err authorization: [REDACTED] ok'
      );
      // Unlimited whitespace runs after Bearer / Basic (no 16-char slice truncation)
      assert.equal(
        redactSecrets(`Authorization: Bearer${' '.repeat(12)}opaqueToken123 ok`),
        'Authorization: [REDACTED] ok'
      );
      assert.equal(
        redactSecrets(`Authorization: Basic${' '.repeat(20)}opaqueToken123 ok`),
        'Authorization: [REDACTED] ok'
      );
      assert.equal(
        redactSecrets(`err Bearer${' '.repeat(12)}opaqueToken123 ok`),
        'err Bearer [REDACTED] ok'
      );

      // Standard quoted values and escaped quotes / escaped backslashes
      assert.equal(redactSecrets('err password="foo\\"bar" ok'), 'err password=[REDACTED] ok');
      assert.equal(redactSecrets("err password='foo\\'bar' ok"), 'err password=[REDACTED] ok');
      assert.equal(redactSecrets('err api_key="part1\\"part2" ok'), 'err api_key=[REDACTED] ok');
      assert.equal(
        redactSecrets('{"api_key":"json\\"secret","ok":true}'),
        '{"api_key":[REDACTED],"ok":true}'
      );
      assert.equal(
        redactSecrets('password="foo\\\\" visible=ok'),
        'password=[REDACTED] visible=ok'
      );
      assert.equal(redactSecrets("api_key='foo\\\\' visible=ok"), 'api_key=[REDACTED] visible=ok');

      // Cross-embedded key-value / Bearer / Basic constructs stay atomic
      assert.equal(
        redactSecrets('authorization="Bearer foo password=\\"secret_tail\\" end" ok'),
        'authorization=[REDACTED] ok'
      );
      assert.equal(
        redactSecrets('password="foo authorization=\\"secret_tail\\" end" ok'),
        'password=[REDACTED] ok'
      );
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
      // Single-pass atomic scan: KV prefix inside quoted / JSON-escaped Bearer never unescapes or leaks tail
      assert.equal(
        redactSecrets('Bearer "foo api_key=bar\\" real_secret_tail_999"'),
        'Bearer [REDACTED]'
      );
      assert.equal(
        redactSecrets('Bearer \\"foo api_key=bar\\\\\\" tail_secret_999\\"'),
        'Bearer [REDACTED]'
      );

      // Empty headers before another header never swallow the next header key
      const headerVal = makeOpaque('opaque', 'Header', 'Secret', '5937');
      assert.equal(
        redactSecrets(`Authorization:\r\nX-Api-Key: ${headerVal}`),
        'Authorization: X-Api-Key: [REDACTED]'
      );
      assert.equal(
        redactSecrets(`Authorization: Bearer\r\nX-Api-Key: ${headerVal}`),
        'Authorization: Bearer X-Api-Key: [REDACTED]'
      );
      assert.equal(
        redactSecrets(`X-Api-Key:\r\nAuthorization: ${headerVal}`),
        'X-Api-Key: Authorization: [REDACTED]'
      );
      assert.equal(
        redactSecrets(`apikey:\r\nX-Api-Key: ${headerVal}`),
        'apikey: X-Api-Key: [REDACTED]'
      );
      assert.equal(
        redactSecrets(`Authorization:\r\npassword: ${headerVal}`),
        'Authorization: password: [REDACTED]'
      );
      assert.equal(
        redactSecrets(`Bearer\r\nX-Api-Key: ${headerVal}`),
        'Bearer X-Api-Key: [REDACTED]'
      );
      // #5968: adjacent credential headers without optional whitespace after colon
      assert.equal(
        redactSecrets('X-Api-Key:\r\nAuthorization:Bearer fixture-abc'),
        'X-Api-Key: Authorization:[REDACTED]'
      );
      assert.equal(
        redactSecrets('X-Api-Key:\r\nAuthorization:Basic fixture-abc'),
        'X-Api-Key: Authorization:[REDACTED]'
      );
      assert.equal(
        redactSecrets('X-Api-Key:\r\nAuthorization:Token fixture-abc'),
        'X-Api-Key: Authorization:[REDACTED]'
      );
      assert.equal(
        redactSecrets(`Authorization:\r\nX-Api-Key:${headerVal}`),
        'Authorization: X-Api-Key:[REDACTED]'
      );
      assert.equal(
        redactSecrets('Authorization: Token fixture-abc ok'),
        'Authorization: [REDACTED] ok'
      );
      assert.equal(redactSecrets('Error: Token expired'), 'Error: Token expired');
      assert.equal(
        redactSecrets('type=token password="fixture"'),
        'type=token password=[REDACTED]'
      );
      assert.equal(redactSecrets('type=token ok'), 'type=token ok');
      assert.equal(
        redactSecrets('authorization=Token\r\nX-Api-Key: fixture-abc'),
        'authorization=Token X-Api-Key: [REDACTED]'
      );
      assert.equal(
        redactSecrets('authorization=Bearer\r\nX-Api-Key: fixture-abc'),
        'authorization=Bearer X-Api-Key: [REDACTED]'
      );
      assert.equal(redactSecrets('Bearer apiKey=='), 'Bearer [REDACTED]');
      assert.equal(redactSecrets('Bearer password="fixture"'), 'Bearer password=[REDACTED]');
      assert.equal(
        redactSecrets('SUPABASE_SECRET_KEY=\nSUPABASE_KEY="super secret"'),
        'SUPABASE_SECRET_KEY= SUPABASE_KEY=[REDACTED]'
      );
      assert.equal(
        redactSecrets('X-Api-Key:\r\npassword="super secret"'),
        'X-Api-Key: password=[REDACTED]'
      );
      assert.equal(
        redactSecrets('authorization=Token\r\npassword="super secret"'),
        'authorization=Token password=[REDACTED]'
      );
      assert.equal(
        redactSecrets('SUPABASE_SECRET_KEY=\nSUPABASE_KEY= supersecret123'),
        'SUPABASE_SECRET_KEY= SUPABASE_KEY= [REDACTED]'
      );
      assert.equal(
        redactSecrets('Authorization:\r\nAuthorization=Token fixture-abc'),
        'Authorization: Authorization=[REDACTED]'
      );
      assert.equal(
        redactSecrets('X-Api-Key:\r\nauth=Token fixture-abc'),
        'X-Api-Key: auth=Token [REDACTED]'
      );

      // Ambiguous values resembling key names (without a real header boundary) are redacted
      assert.equal(redactSecrets('password=Password='), 'password=[REDACTED]');
      assert.equal(redactSecrets('Authorization: Basic apiKey=='), 'Authorization: [REDACTED]');

      // Chained ampersand query/form fields redact subsequent sensitive fields and auth schemes while keeping non-field '&' inside values
      assert.equal(
        redactSecrets('api_key=opaque&auth=Bearer fixture-abc'),
        'api_key=[REDACTED]&auth=Bearer [REDACTED]'
      );
      assert.equal(
        redactSecrets('api_key=opaque&auth=Basic fixture-abc'),
        'api_key=[REDACTED]&auth=Basic [REDACTED]'
      );
      assert.equal(
        redactSecrets('api_key=opaque&auth=Token fixture-abc'),
        'api_key=[REDACTED]&auth=Token [REDACTED]'
      );
      assert.equal(
        redactSecrets('api_key=foo=Bearer fixture-abc'),
        'api_key=[REDACTED]Bearer [REDACTED]'
      );
      // Skip complete whitespace run after auth scheme (no 32-char or 112-char slice truncation)
      assert.equal(
        redactSecrets(`api_key=foo=Bearer${' '.repeat(35)}fixture-abc`),
        'api_key=[REDACTED]Bearer [REDACTED]'
      );
      assert.equal(
        redactSecrets(`api_key=opaque&auth=Bearer${' '.repeat(150)}fixture-abc`),
        'api_key=[REDACTED]&auth=Bearer [REDACTED]'
      );
      assert.equal(
        redactSecrets('password=one&authorization=Bearer opaqueSecond'),
        'password=[REDACTED]&authorization=[REDACTED]'
      );
      assert.equal(
        redactSecrets('Bearer tok1&authorization=Bearer opaqueSecond'),
        'Bearer [REDACTED]&authorization=[REDACTED]'
      );
      assert.equal(
        redactSecrets('Basic tok1&x-api-key: opaqueSecond'),
        'Basic [REDACTED]&x-api-key: [REDACTED]'
      );
      assert.equal(redactSecrets('password=foo&bar ok'), 'password=[REDACTED] ok');
      assert.equal(redactSecrets('password=foo&key:mySecretTail'), 'password=[REDACTED]');
      assert.equal(redactSecrets('password=foo&token:mySecretTail'), 'password=[REDACTED]');
      assert.equal(redactSecrets('password=foo&secret:mySecretTail'), 'password=[REDACTED]');
      assert.equal(
        redactSecrets('password=one&token=opaqueQueryTok'),
        'password=[REDACTED]&token=[REDACTED]'
      );

      // #5968: literal backslashes in unquoted credentials stay masked; escaped \n/\r/\t split only on real sensitive boundaries
      assert.equal(redactSecrets('api_key=\\notAToken'), 'api_key=[REDACTED]');
      assert.equal(redactSecrets('api_key=\\rnotAToken'), 'api_key=[REDACTED]');
      assert.equal(redactSecrets('api_key=\\tnotAToken'), 'api_key=[REDACTED]');
      assert.equal(redactSecrets('api_key=foo\\nbar'), 'api_key=[REDACTED]');
      assert.equal(
        redactSecrets('api_key=secret1\\nX-Api-Key: secret2'),
        'api_key=[REDACTED]\\nX-Api-Key: [REDACTED]'
      );
      assert.equal(
        redactSecrets('api_key=secret1\\r\\nAuthorization:Bearer secret2'),
        'api_key=[REDACTED]\\r\\nAuthorization:[REDACTED]'
      );
      assert.equal(
        redactSecrets('api_key=\\nX-Api-Key: secret2'),
        'api_key=\\nX-Api-Key: [REDACTED]'
      );

      // Unclosed quoted values and trailing \ / \\ at EOF across kv and standalone Bearer/Basic
      assert.equal(redactSecrets('db password="unclosed secret'), 'db password=[REDACTED]');
      assert.equal(redactSecrets('db password="unclosed secret\\'), 'db password=[REDACTED]');
      assert.equal(redactSecrets('{"password":"top_secret_123\\\\'), '{"password":[REDACTED]');
      assert.equal(redactSecrets('{"password":"top_secret_123\\\\\\'), '{"password":[REDACTED]');
      assert.equal(
        redactSecrets("db authorization='unclosed secret\\"),
        'db authorization=[REDACTED]'
      );
      assert.equal(
        redactSecrets('db authorization=Bearer "sample-value\\'),
        'db authorization=[REDACTED]'
      );
      assert.equal(redactSecrets('db Bearer "unclosed secret\\'), 'db Bearer [REDACTED]');
      assert.equal(redactSecrets("db Basic 'unclosed secret\\"), 'db Basic [REDACTED]');
      assert.equal(redactSecrets('err Bearer "tok\\"tail" ok'), 'err Bearer [REDACTED] ok');
      assert.equal(
        redactSecrets('err Bearer "foo\\\\" visible=ok'),
        'err Bearer [REDACTED] visible=ok'
      );

      // Triple-backslash escapes \\\n (both literal n and newline control char) & JSON-escaped \"...\"
      assert.equal(redactSecrets('{"password":"secret\\\\\\nvalue"}'), '{"password":[REDACTED]}');
      assert.equal(
        redactSecrets('{\\"password\\":\\"secret\\\\\\nvalue\\"}'),
        '{\\"password\\":[REDACTED]}'
      );
      assert.equal(
        redactSecrets('{\\"password\\":\\"secret\\\\\\\nvalue\\"}'),
        '{\\"password\\":[REDACTED]}'
      );
      assert.equal(
        redactSecrets('{\\"password\\":\\"foo\\\\\\"bar\\"}'),
        '{\\"password\\":[REDACTED]}'
      );
      assert.equal(
        redactSecrets('{\\"password\\":\\"foo\\\\\\\\\\"}'),
        '{\\"password\\":[REDACTED]}'
      );
      assert.equal(
        redactSecrets('msg="{\\"password\\":\\"secret_val\\\\"}", ok=1'),
        'msg="{\\"password\\":[REDACTED]"}", ok=1'
      );
      assert.equal(
        redactSecrets('{\\"password\\":\\"top_secret_123\\\\'),
        '{\\"password\\":[REDACTED]'
      );
      assert.equal(
        redactSecrets('{\\"password\\":\\"top_secret_123\\'),
        '{\\"password\\":[REDACTED]'
      );
      assert.equal(redactSecrets('err Bearer \\"tok\\\\\\"tail\\" ok'), 'err Bearer [REDACTED] ok');
      assert.equal(redactSecrets('err Bearer \\"tok\\\\'), 'err Bearer [REDACTED]');
      assert.equal(redactSecrets("err Basic \\'tok\\\\\\'tail\\' ok"), 'err Basic [REDACTED] ok');

      // Linear time (< 1000 ms) on adversarial unclosed quoted/escaped and repeated key prefixes
      const adversarialKvPayloads = [
        `password="${'a'.repeat(150_000)}`,
        `password="${'\\a'.repeat(75_000)}`,
        `authorization='Bearer ${'\\"'.repeat(75_000)}`,
        `Bearer "${'\\a'.repeat(75_000)}`,
        `{\\"password\\":\\"${'\\\\a'.repeat(50_000)}`,
        `api_key=${'\\n'.repeat(75_000)}notAToken`,
        'supabase_'.repeat(20_000),
      ];
      formatErrorMessage(new Error('password="warmup'), {});
      for (const payload of adversarialKvPayloads) {
        const start = performance.now();
        const out = formatErrorMessage(new Error(payload), {});
        const dt = performance.now() - start;
        assert.ok(
          dt < LINEAR_TIMING_MAX_MS,
          `adversarial kv payload took ${dt.toFixed(1)} ms (expected < ${LINEAR_TIMING_MAX_MS} ms)`
        );
        assert.equal(out.includes('aaaaaa'), false);
      }
    });

    it('includes SUPABASE_ANON_KEY and all other Supabase keys in collectEnvSecrets', () => {
      const env = {
        SUPABASE_SECRET_KEY: OPAQUE_SECRET_KEY,
        SUPABASE_KEY: OPAQUE_LEGACY_KEY,
        SUPABASE_SERVICE_ROLE_KEY: OPAQUE_SERVICE_ROLE,
        SUPABASE_PUBLISHABLE_KEY: OPAQUE_PUBLISHABLE,
        SUPABASE_ANON_KEY: OPAQUE_ANON_KEY,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: OPAQUE_NEXT_ANON,
      };
      const raw = [
        'fatal',
        OPAQUE_SECRET_KEY,
        OPAQUE_LEGACY_KEY,
        OPAQUE_SERVICE_ROLE,
        OPAQUE_PUBLISHABLE,
        OPAQUE_ANON_KEY,
        OPAQUE_NEXT_ANON,
      ].join(' ');
      const cleaned = formatErrorMessage(new Error(raw), env);
      for (const secret of [
        OPAQUE_SECRET_KEY,
        OPAQUE_LEGACY_KEY,
        OPAQUE_SERVICE_ROLE,
        OPAQUE_PUBLISHABLE,
        OPAQUE_ANON_KEY,
        OPAQUE_NEXT_ANON,
      ]) {
        assert.equal(cleaned.includes(secret), false, `leaked ${secret} in: ${cleaned}`);
      }
      assert.equal(
        cleaned,
        'fatal [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED]'
      );
    });
  });

  describe('single-read frozen null-prototype snapshotBackfillEnv and CLI source checks', () => {
    const ALL_SNAPSHOT_VALUES: Record<string, string> = {
      SUPABASE_URL: OPAQUE_URL,
      NEXT_PUBLIC_SUPABASE_URL: OPAQUE_NEXT_URL,
      SUPABASE_SECRET_KEY: OPAQUE_SECRET_KEY,
      SUPABASE_KEY: OPAQUE_LEGACY_KEY,
      SUPABASE_SERVICE_ROLE_KEY: OPAQUE_SERVICE_ROLE,
      SUPABASE_PUBLISHABLE_KEY: OPAQUE_PUBLISHABLE,
      SUPABASE_ANON_KEY: OPAQUE_ANON_KEY,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: OPAQUE_NEXT_ANON,
    };

    function makeSingleReadEnv(values: Record<string, string>): {
      env: Record<string, string | undefined>;
      reads: Record<string, number>;
    } {
      const reads: Record<string, number> = {};
      const env: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(values)) {
        reads[k] = 0;
        Object.defineProperty(env, k, {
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
      return { env, reads };
    }

    it('reads every env getter strictly once into a frozen null-prototype snapshot shared across client creation and fatal redaction', async () => {
      const { env, reads } = makeSingleReadEnv(ALL_SNAPSHOT_VALUES);

      const snapshot = snapshotBackfillEnv(env);
      assert.equal(Object.getPrototypeOf(snapshot), null, 'env snapshot must have null prototype');
      assert.equal(Object.isFrozen(snapshot), true, 'env snapshot must be frozen');
      for (const [key, expected] of Object.entries(ALL_SNAPSHOT_VALUES)) {
        assert.equal(reads[key], 1, `${key} must be read strictly once`);
        assert.equal(snapshot[key], expected);
      }

      // Idempotent when called again on an existing snapshot
      const snapshotAgain = snapshotBackfillEnv(snapshot);
      assert.strictEqual(snapshotAgain, snapshot);
      for (const key of Object.keys(ALL_SNAPSHOT_VALUES)) {
        assert.equal(reads[key], 1, `${key} must not be re-read on idempotent snapshot`);
      }

      // Shared across createRateSupabaseClientFromEnv and .catch() formatErrorMessage
      let caught: unknown;
      try {
        await createRateSupabaseClientFromEnv(snapshot as Record<string, string | undefined>, {
          resolveTargetFn: rawUrl => ({
            url: String(rawUrl ?? ''),
            host: 'opaque-tenant-w190.supabase.co',
          }),
          createClientFn: (() => {
            throw new Error(
              `init failed ${OPAQUE_SECRET_KEY} ${OPAQUE_ANON_KEY} ${OPAQUE_SERVICE_ROLE} ${OPAQUE_PUBLISHABLE} ${OPAQUE_NEXT_ANON}`
            );
          }) as unknown as NonNullable<CreateRateSupabaseClientOptions['createClientFn']>,
        });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof Error);
      const fatalMsg = formatErrorMessage(caught, snapshot);
      for (const secret of [
        OPAQUE_SECRET_KEY,
        OPAQUE_ANON_KEY,
        OPAQUE_SERVICE_ROLE,
        OPAQUE_PUBLISHABLE,
        OPAQUE_NEXT_ANON,
      ]) {
        assert.equal(caught.message.includes(secret), false, `client error leaked ${secret}`);
        assert.equal(fatalMsg.includes(secret), false, `fatal message leaked ${secret}`);
      }
      assert.match(fatalMsg, /\[REDACTED\]/);

      // Every getter across all 8 keys was still called strictly ONCE
      for (const key of Object.keys(ALL_SNAPSHOT_VALUES)) {
        assert.equal(reads[key], 1, `${key} must never be re-read`);
      }
    });

    it('rejects hostile, inherited, unsafe-key, revoked, throwing-getter, and write-only envs', () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      for (const badEnv of [
        null,
        [],
        'env',
        new Map(),
        Object.create({ SUPABASE_URL: OPAQUE_URL }),
        Object.defineProperty({}, '__proto__', { value: {}, enumerable: true }),
        Object.defineProperty({}, 'constructor', { value: {}, enumerable: true }),
        Object.defineProperty({}, 'prototype', { value: {}, enumerable: true }),
        proxy,
      ]) {
        assert.throws(
          () => snapshotBackfillEnv(badEnv),
          /Environment (must be a plain object|contains an unsafe property key)/
        );
      }

      const throwingEnv = Object.defineProperty({}, 'SUPABASE_ANON_KEY', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('DO_NOT_LEAK_GETTER_ERR');
        },
      });
      assert.throws(
        () => snapshotBackfillEnv(throwingEnv),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Environment variable "SUPABASE_ANON_KEY" could not be read/);
          assert.doesNotMatch(err.message, /DO_NOT_LEAK_GETTER_ERR/);
          return true;
        }
      );

      const writeOnlyEnv = Object.defineProperty({}, 'SUPABASE_PUBLISHABLE_KEY', {
        enumerable: true,
        configurable: true,
        set() {
          // write-only
        },
      });
      assert.throws(
        () => snapshotBackfillEnv(writeOnlyEnv),
        /Environment variable "SUPABASE_PUBLISHABLE_KEY" is a write-only accessor/
      );
    });

    it('stays prototype-safe under Array.prototype.push and Array.prototype[0] setter pollution', () => {
      const origPushDesc = Object.getOwnPropertyDescriptor(Array.prototype, 'push');
      const origZeroDesc = Object.getOwnPropertyDescriptor(Array.prototype, 0);
      try {
        Object.defineProperty(Array.prototype, 'push', {
          configurable: true,
          writable: true,
          value() {
            throw new Error('Array.prototype.push must not be called');
          },
        });
        Object.defineProperty(Array.prototype, 0, {
          configurable: true,
          set() {
            throw new Error('Array.prototype[0] setter must not be called');
          },
        });

        const snap = snapshotBackfillEnv({
          SUPABASE_URL: OPAQUE_URL,
          SUPABASE_SECRET_KEY: OPAQUE_SECRET_KEY,
          SUPABASE_ANON_KEY: OPAQUE_ANON_KEY,
        });
        const cleaned = formatErrorMessage(
          new Error(`err ${OPAQUE_SECRET_KEY} ${OPAQUE_ANON_KEY} https://u:p@host/x`),
          snap
        );
        assert.equal(cleaned, 'err [REDACTED] [REDACTED] https://[REDACTED]:[REDACTED]@host/x');
      } finally {
        if (origPushDesc) Object.defineProperty(Array.prototype, 'push', origPushDesc);
        if (origZeroDesc) {
          Object.defineProperty(Array.prototype, 0, origZeroDesc);
        } else {
          Reflect.deleteProperty(Array.prototype, 0);
        }
      }
    });

    it('uses single-read CLI env snapshot with process.exitCode = 1 and contains zero Unicode dashes', async () => {
      const jobFilePath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../jobs/backfill-review-risk.ts'
      );
      const testFilePath = fileURLToPath(import.meta.url);
      const jobSource = await readFile(jobFilePath, 'utf8');
      const testSource = await readFile(testFilePath, 'utf8');

      assert.equal(jobSource.includes('process.exit(1)'), false, 'must not call process.exit(1)');
      assert.equal(
        jobSource.includes('process.exitCode = 1'),
        true,
        'must set process.exitCode = 1'
      );
      assert.equal(
        jobSource.includes('captureCliEnvSnapshot(process.env)'),
        true,
        'direct CLI entry must snapshot process.env once'
      );
      assert.equal(
        jobSource.includes('createRateSupabaseClientFromEnv(cliEnvSnapshot)'),
        true,
        'direct CLI entry must pass cliEnvSnapshot to createRateSupabaseClientFromEnv'
      );
      assert.equal(
        jobSource.includes('formatErrorMessage(err, cliEnvSnapshot)'),
        true,
        'fatal .catch() must reuse cliEnvSnapshot'
      );
      assert.equal(
        /[\u2013\u2014]/.test(jobSource),
        false,
        'job source must have zero Unicode em/en-dashes'
      );
      assert.equal(
        /[\u2013\u2014]/.test(testSource),
        false,
        'test source must have zero Unicode em/en-dashes'
      );
    });
  });
});
