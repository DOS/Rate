/**
 * DOS/Rate#5938 (Wave 190): hardening regression suite for `plan-place-merges.ts`:
 * - Linear-time O(n) `redactUrlUserinfo` scanner tracking last `@` before RFC 3986
 *   authority terminators (`/ ? # " \` < > \`, whitespace, nested `://`) while preserving
 *   RFC 3986 sub-delims (`, ; ( ) '`) and `[REDACTED]` markers.
 * - `extraSecrets` cap (`<= 64`), raw + trimmed normalization, and KMP O(N + M) merged-interval
 *   replacement (16 periodic 4 KiB candidates over 256 KiB `< 2000 ms`).
 * - Bounded 256 KiB pre-truncation scan window (`MAX_REDACT_SCAN_LENGTH`) before final
 *   `1000`-char slice (`MAX_REDACT_OUTPUT_LENGTH`), unified linear-time auth/kv redaction
 *   (`api_key=Basic ...`, quoted, JSON-escaped `\"...\"`, triple-backslash `\\\n`, trailing
 *   `\`/`\\` at EOF, standalone quoted/escaped `Bearer|Basic`, non-base64 Basic tokens), and
 *   `SUPABASE_PUBLISHABLE_KEY` redaction in `formatFatalErrorMessage`.
 * - Write-only `Error.message` accessors (own and inherited) and `Symbol` inputs handled
 *   safely without throwing.
 * - Module-relative `resolveDotenvPaths` + guarded `loadDotenv`, single-read frozen
 *   null-prototype `snapshotPlanPlaceMergesEnv` shared across `createRateSupabaseClientFromEnv`
 *   and `formatFatalErrorMessage`, `process.exitCode = 1`, preserved `emitRekeyCommands`
 *   stdout behavior, and zero Unicode em/en-dashes.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MAX_EXTRA_SECRETS,
  MAX_REDACT_OUTPUT_LENGTH,
  MAX_REDACT_SCAN_LENGTH,
  createRateSupabaseClientFromEnv,
  emitRekeyCommands,
  formatFatalErrorMessage,
  loadDotenv,
  redactSecretPatterns,
  redactSecrets,
  redactUrlUserinfo,
  resolveDotenvPaths,
  snapshotPlanPlaceMergesEnv,
} from '../jobs/plan-place-merges.js';

const makeOpaque = (...parts: string[]): string => parts.join('');
const OPAQUE_SECRET_KEY = makeOpaque('opaque_', 'supa_', 'secret_', 'w190_', '0001');
const OPAQUE_LEGACY_KEY = makeOpaque('opaque_', 'supa_', 'legacy_', 'w190_', '0002');
const OPAQUE_SERVICE_ROLE = makeOpaque('opaque_', 'supa_', 'svcrole_', 'w190_', '0003');
const OPAQUE_PUBLISHABLE_KEY = makeOpaque('opaque_', 'supa_', 'pub_', 'w190_', '0004');
const OPAQUE_ANON_KEY = makeOpaque('opaque_', 'supa_', 'anon_', 'w190_', '0005');
const OPAQUE_NEXT_ANON_KEY = makeOpaque('opaque_', 'supa_', 'nextanon_', 'w190_', '0006');
const VALID_URL = 'https://plan-merges-w190.supabase.co';

describe('plan-place-merges Wave 190 hardening (DOS/Rate#5938)', () => {
  describe('linear-time redactUrlUserinfo scanner & RFC 3986 / [REDACTED] semantics', () => {
    it('runs in strictly linear time (< 2000 ms) on 150k-char ReDoS payloads', () => {
      const t0 = performance.now();
      const outLong = formatFatalErrorMessage(new Error('a'.repeat(150_000)), {});
      const elapsedMs = performance.now() - t0;
      assert.ok(
        elapsedMs < 2000,
        `formatFatalErrorMessage(150k 'a') took ${elapsedMs.toFixed(1)} ms (expected < 2000 ms)`
      );
      assert.equal(outLong.length, MAX_REDACT_OUTPUT_LENGTH);
      assert.equal(outLong, 'a'.repeat(MAX_REDACT_OUTPUT_LENGTH));

      const adversarialPayloads = [
        'a://'.repeat(35_000),
        `a${'1'.repeat(150_000)}://user:pass@host/path`,
        `${'1'.repeat(150_000)}://user:pass@host/path`,
        `${'1'.repeat(100)}://`.repeat(1500),
        `https://${'[REDACTED]'.repeat(15_000)}`,
        `https://${'[REDACTED]'.repeat(10_000)}@host/path`,
      ];
      for (const payload of adversarialPayloads) {
        const start = performance.now();
        redactUrlUserinfo(payload);
        formatFatalErrorMessage(new Error(payload), {});
        const dt = performance.now() - start;
        assert.ok(
          dt < 2000,
          `adversarial URL payload took ${dt.toFixed(1)} ms (expected < 2000 ms)`
        );
      }
    });

    it('tracks last @ before RFC 3986 terminators, preserves sub-delims and [REDACTED], and covers user:pass@host + token@host', () => {
      // RFC 3986 sub-delims (, ; ( ) ')
      assert.equal(
        redactUrlUserinfo("https://u,1;2(3)'4:p,a;s(s)'@db.example.com:5432/app"),
        'https://[REDACTED]:[REDACTED]@db.example.com:5432/app'
      );
      assert.equal(
        redactUrlUserinfo("postgres+async-1.0://tok,1;2(3)'@db.example.com:5432/app"),
        'postgres+async-1.0://[REDACTED]@db.example.com:5432/app'
      );

      // Multiple '@' inside userinfo uses last '@' before authority boundary
      assert.equal(
        redactUrlUserinfo('https://user:p@ssword@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://u:p@extra@host/p'),
        'https://[REDACTED]:[REDACTED]@host/p'
      );

      // Existing [REDACTED] markers skipped without premature break
      assert.equal(
        redactUrlUserinfo('https://[REDACTED]:topSecret@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://admin:[REDACTED]@db.example.com/app'),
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
      assert.equal(
        redactUrlUserinfo('https://user:pass@[::1]:5432/db'),
        'https://[REDACTED]:[REDACTED]@[::1]:5432/db'
      );

      // True RFC 3986 authority terminators: / ? # " ` < > \ whitespace nested ://
      assert.equal(
        redactUrlUserinfo('https://db.example.com/users/alice@example.com'),
        'https://db.example.com/users/alice@example.com'
      );
      assert.equal(
        redactUrlUserinfo('https://db.example.com?email=alice@example.com'),
        'https://db.example.com?email=alice@example.com'
      );
      assert.equal(
        redactUrlUserinfo('https://db.example.com#alice@example.com'),
        'https://db.example.com#alice@example.com'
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
      assert.equal(
        redactUrlUserinfo('foo://a.b.c://u:p@host/p'),
        'foo://a.b.c://[REDACTED]:[REDACTED]@host/p'
      );
      assert.equal(
        redactUrlUserinfo('https://host1.example,https://u:p@host2.example/p'),
        'https://host1.example,https://[REDACTED]:[REDACTED]@host2.example/p'
      );

      // Empty user/pass and invalid scheme edges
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

      // Pre-redacted env secret inside or overlapping URL userinfo leaves zero password fragments
      assert.equal(
        redactSecrets('https://knownUser99:otherSecret88@db.example.com/app', ['knownUser99']),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      const originOverlapOut = redactSecrets('https://supabase.local:opaquePass987@db.example/v1', [
        'https://supabase.local',
      ]);
      assert.equal(originOverlapOut.includes('opaquePass987'), false);
      assert.equal(originOverlapOut, '[REDACTED]@db.example/v1');
    });
  });

  describe('extraSecrets cap (<= 64), raw + trimmed normalization, and KMP merged-interval redaction', () => {
    it('exports expected redaction bounds and enforces MAX_EXTRA_SECRETS = 64', () => {
      assert.equal(MAX_EXTRA_SECRETS, 64);
      assert.equal(MAX_REDACT_SCAN_LENGTH, 256 * 1024);
      assert.equal(MAX_REDACT_OUTPUT_LENGTH, 1000);

      const secrets = Array.from(
        { length: 80 },
        (_, i) => `capped_secret_${String(i).padStart(3, '0')}`
      );
      const out = redactSecrets(`${secrets[0]} ${secrets[63]} ${secrets[64]}`, secrets);
      assert.equal(out.includes(secrets[0]!), false);
      assert.equal(out.includes(secrets[63]!), false);
      assert.equal(out.includes(secrets[64]!), true);

      // Hostile sparse / write-only / throwing extraSecrets arrays do not throw
      const hostileSecrets = new Array<string | undefined>(10_000);
      hostileSecrets[0] = '  padded_secret_w190_a  ';
      Object.defineProperty(hostileSecrets, 1, { set() {}, enumerable: true, configurable: true });
      Object.defineProperty(hostileSecrets, 2, {
        get() {
          throw new Error('getter boom');
        },
        enumerable: true,
        configurable: true,
      });
      hostileSecrets[3] = 'secret\r\nwith_ctrl';
      assert.equal(
        redactSecrets(
          'x  padded_secret_w190_a  y padded_secret_w190_a z secret\nwith_ctrl',
          hostileSecrets
        ),
        'x[REDACTED]y [REDACTED] z [REDACTED]'
      );
    });

    it('unions overlapping and self-overlapping secrets via KMP and runs 16 periodic 4 KiB candidates over 256 KiB in < 2000 ms', () => {
      assert.equal(redactSecrets('abcdefghIJ', ['abcdefgh', 'cdefghIJ']), '[REDACTED]');
      assert.equal(redactSecrets('abcdefghIJ', ['cdefghIJ', 'abcdefgh']), '[REDACTED]');
      assert.equal(
        redactSecrets('prefix aaaaaa11bbbb2222 suffix', [
          'aaaaaa11',
          'aa11bbbb',
          'bbbb2222',
          '11bbbb',
        ]),
        'prefix [REDACTED] suffix'
      );
      assert.equal(redactSecrets('xxababababxx', ['ababab']), 'xx[REDACTED]xx');
      assert.equal(
        redactSecrets('secretAAsecretBB', ['secretAA', 'secretBB']),
        '[REDACTED][REDACTED]'
      );

      // Warm up KMP redaction so JIT compilation overhead does not inflate the first timing on cold runners.
      redactSecrets('a'.repeat(4096), ['a'.repeat(256)]);

      // Self-overlapping 4 KiB secret over 150 KiB stays linear
      const repeatSecret = 'a'.repeat(4096);
      const tRepeat = performance.now();
      const repeatOut = redactSecrets('a'.repeat(150_000), [repeatSecret]);
      const repeatMs = performance.now() - tRepeat;
      assert.ok(
        repeatMs < 2000,
        `self-overlapping KMP took ${repeatMs.toFixed(1)} ms (expected < 2000 ms)`
      );
      assert.equal(repeatOut, '[REDACTED]');

      // 16 periodic 4 KiB candidates over 256 KiB (< 2000 ms): both matching and near-miss periodic inputs
      const periodicNearMiss = Array.from(
        { length: 16 },
        (_, i) => `${'ab'.repeat(2044)}${String(i).padStart(8, '0')}`
      );
      const tNear = performance.now();
      redactSecrets('ab'.repeat(131_072), periodicNearMiss);
      const nearMs = performance.now() - tNear;
      assert.ok(
        nearMs < 2000,
        `16 periodic 4 KiB near-miss candidates over 256 KiB took ${nearMs.toFixed(1)} ms (expected < 2000 ms)`
      );

      const periodicMatching = Array.from({ length: 16 }, (_, i) => 'ab'.repeat(2040 + i));
      const tMatch = performance.now();
      const matchOut = redactSecrets('ab'.repeat(131_072), periodicMatching);
      const matchMs = performance.now() - tMatch;
      assert.ok(
        matchMs < 2000,
        `16 periodic 4 KiB matching candidates over 256 KiB took ${matchMs.toFixed(1)} ms (expected < 2000 ms)`
      );
      assert.equal(matchOut, '[REDACTED]');

      // 16 periodic 4 KiB mid-tail mismatch candidates (3583 'a' + diff + 512 'a') over 256 KiB of 'a'
      const periodicMidMismatch = Array.from(
        { length: 16 },
        (_, i) => `${'a'.repeat(3583)}${String.fromCharCode(65 + i)}${'a'.repeat(512)}`
      );
      const tMid = performance.now();
      redactSecrets('a'.repeat(262_144), periodicMidMismatch);
      const midMs = performance.now() - tMid;
      assert.ok(
        midMs < 2000,
        `16 periodic 4 KiB mid-tail mismatch candidates over 256 KiB took ${midMs.toFixed(1)} ms (expected < 2000 ms)`
      );

      // Oversized secrets (> 4 KiB and > 256 KiB) fail closed even when offset past a 5 KiB Bearer token
      const secret4097 = `OVERSIZED_${'x'.repeat(4087)}`;
      assert.equal(secret4097.length, 4097);
      const out4097 = redactSecrets(`leak ${secret4097} ok`, [secret4097]);
      assert.equal(out4097, 'leak [REDACTED] ok');
      assert.equal(out4097.includes('OVERSIZED_'), false);

      const secret300k = `HUGE_${'q'.repeat(300_000)}`;
      const out300k = redactSecrets(secret300k, [secret300k]);
      assert.equal(out300k.includes('HUGE_'), false);
      assert.equal(out300k.includes('qqqq'), false);

      const offsetSecret300k = `confidential prefix ${'q'.repeat(300_000)}`;
      const outOffset300k = redactSecrets(`Bearer ${'x'.repeat(5000)} ${offsetSecret300k}`, [
        offsetSecret300k,
      ]);
      assert.equal(outOffset300k.includes('confidential'), false, `got: ${outOffset300k}`);
      assert.equal(outOffset300k.includes('qqqq'), false, `got: ${outOffset300k}`);
      assert.match(outOffset300k, /Bearer \[REDACTED\] \[REDACTED\]/);
    });
  });

  describe('256 KiB pre-truncation window, unified linear auth/kv scanner, and SUPABASE_PUBLISHABLE_KEY', () => {
    it('redacts post-16 KiB secrets before 1000-char slice and leaks zero fragments across the 256 KiB boundary', () => {
      const lateSecret = makeOpaque('LATE_POST_16K_', 'SECRET_', '778899');
      const post16kPayload = `Bearer ${'x'.repeat(20_000)} tail=${lateSecret} done`;
      assert.equal(
        redactSecrets(post16kPayload, [lateSecret]),
        'Bearer [REDACTED] tail=[REDACTED] done'
      );

      const paddedPayload = `${'\n\t '.repeat(6000)}err ${lateSecret}`;
      assert.equal(redactSecrets(paddedPayload, [lateSecret]), 'err [REDACTED]');

      const overlapA = 'OVERLAP_SEC_AAA111';
      const overlapB = 'SEC_AAA111_BBB222';
      const mergedText = 'OVERLAP_SEC_AAA111_BBB222';
      const env = {
        SUPABASE_SECRET_KEY: overlapA,
        SUPABASE_SERVICE_ROLE_KEY: overlapB,
      };
      const straddlingPayload = `msg ${'x'.repeat(262_136)}${mergedText}${'y'.repeat(10_000)}`;
      const straddlingOut = formatFatalErrorMessage(new Error(straddlingPayload), env);
      assert.equal(straddlingOut.includes('OVERLAP'), false);
      assert.equal(straddlingOut.includes('BBB222'), false);
      assert.match(straddlingOut, /\[truncated\]/);
      assert.ok(straddlingOut.length <= MAX_REDACT_OUTPUT_LENGTH);

      const beforeCutPayload = `ok ${mergedText} zzz ${'z'.repeat(270_000)}`;
      const beforeCutOut = formatFatalErrorMessage(new Error(beforeCutPayload), env);
      assert.equal(beforeCutOut.startsWith('ok [REDACTED] zzz'), true);
      assert.equal(beforeCutOut.includes('OVERLAP'), false);
      assert.equal(beforeCutOut.includes('BBB222'), false);
      assert.match(beforeCutOut, /\[truncated\]/);

      // Large whitespace-delimited payload > 256 KiB still carries [truncated] within 1000 chars
      const hugeWords = 'word '.repeat(60_000);
      const hugeOut = redactSecrets(hugeWords);
      assert.ok(hugeOut.length <= MAX_REDACT_OUTPUT_LENGTH);
      assert.equal(hugeOut.endsWith('[truncated]'), true);
    });

    it('unifies auth/kv + Bearer/Basic redaction in O(n) including quotes, JSON escapes, triple-backslash, EOF backslashes, and non-base64 Basic tokens', () => {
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
      assert.equal(
        redactSecrets('password="foo\\\\" visible=ok'),
        'password=[REDACTED] visible=ok'
      );
      assert.equal(redactSecrets("api_key='foo\\\\' visible=ok"), 'api_key=[REDACTED] visible=ok');

      // api_key=Basic/Bearer and authorization=Basic/Bearer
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
        redactSecrets(
          'err supabase_publishable_key=pubVal123 next_public_supabase_anon_key=anonVal456 ok'
        ),
        'err supabase_publishable_key=[REDACTED] next_public_supabase_anon_key=[REDACTED] ok'
      );

      // Standalone quoted / JSON-escaped Bearer & Basic, plus non-base64 Basic tokens
      assert.equal(redactSecrets('err Basic user:pass!@# ok'), 'err Basic [REDACTED] ok');
      assert.equal(redactSecrets('err Basic short ok'), 'err Basic [REDACTED] ok');
      assert.equal(redactSecrets('err Basic "non-base64!\\"tok" ok'), 'err Basic [REDACTED] ok');
      assert.equal(
        redactSecrets('err Basic \\"non-base64!\\\\\\"tok\\" ok'),
        'err Basic [REDACTED] ok'
      );
      assert.equal(redactSecrets('err Bearer "tok\\"tail" ok'), 'err Bearer [REDACTED] ok');
      assert.equal(redactSecrets('err Bearer \\"tok\\\\\\"tail\\" ok'), 'err Bearer [REDACTED] ok');
      assert.equal(
        redactSecrets('err Bearer "foo password=\\"secret_tail\\" end" ok'),
        'err Bearer [REDACTED] ok'
      );
      assert.equal(
        redactSecrets('err Bearer "foo api_key=bar\\" real_secret_tail_999" ok'),
        'err Bearer [REDACTED] ok'
      );
      assert.equal(
        redactSecrets('err Bearer \\"foo api_key=bar\\\\\\" tail_secret_999\\" ok'),
        'err Bearer [REDACTED] ok'
      );
      assert.equal(
        redactSecrets("err Basic 'foo api_key=\\'secret_tail\\' end' ok"),
        'err Basic [REDACTED] ok'
      );

      // Triple-backslash \\\n, trailing \ and \\ at EOF, and JSON-escaped strings
      assert.equal(redactSecrets('{"password":"secret\\\\\\nvalue"}'), '{"password":[REDACTED]}');
      assert.equal(redactSecrets('{"password":"top_secret_123\\'), '{"password":[REDACTED]');
      assert.equal(redactSecrets('{"password":"top_secret_123\\\\'), '{"password":[REDACTED]');
      assert.equal(redactSecrets('{"password":"top_secret_123\\\\\\'), '{"password":[REDACTED]');
      assert.equal(
        redactSecrets('{\\"password\\":\\"secret\\\\\\nvalue\\"}'),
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
        redactSecrets('{\\"password\\":\\"top_secret_123\\'),
        '{\\"password\\":[REDACTED]'
      );
      assert.equal(
        redactSecrets('{\\"password\\":\\"top_secret_123\\\\'),
        '{\\"password\\":[REDACTED]'
      );
      assert.equal(
        redactSecrets('msg="{\\"password\\":\\"secret_val\\\\"}", ok=1'),
        'msg="{\\"password\\":[REDACTED]"}", ok=1'
      );
      assert.equal(redactSecrets('hdr Bearer "sample-value\\'), 'hdr Bearer [REDACTED]');
      assert.equal(redactSecrets("hdr Basic 'sample-value\\"), 'hdr Basic [REDACTED]');
      assert.equal(redactSecrets('hdr Bearer \\"sample-value\\\\'), 'hdr Bearer [REDACTED]');

      // Empty Authorization / Bearer / Basic headers before next header or auth scheme must not leak
      const hdrVal = makeOpaque('opaque', 'Hdr', 'Val', '987');
      assert.equal(
        redactSecrets(`Authorization:\r\nX-Api-Key: ${hdrVal}`),
        'Authorization: X-Api-Key: [REDACTED]'
      );
      assert.equal(
        redactSecrets(`Authorization: Bearer\r\nX-Api-Key: ${hdrVal}`),
        'Authorization: Bearer X-Api-Key: [REDACTED]'
      );
      assert.equal(
        redactSecrets(`X-Api-Key:\r\nAuthorization:Bearer ${hdrVal}`),
        'X-Api-Key: Authorization:[REDACTED]'
      );
      assert.equal(
        redactSecrets(`X-Api-Key:Authorization:Bearer ${hdrVal}`),
        'X-Api-Key:Authorization:[REDACTED]'
      );
      assert.equal(
        redactSecrets(`X-Api-Key:\r\nAuthorization:Token ${hdrVal}`),
        'X-Api-Key: Authorization:[REDACTED]'
      );
      assert.equal(
        redactSecrets(`X-Api-Key:\r\n"api_key":"${hdrVal}"`),
        'X-Api-Key: "api_key":[REDACTED]'
      );
      assert.equal(redactSecrets(`Basic\r\nBearer ${hdrVal}`), 'Basic Bearer [REDACTED]');
      assert.equal(redactSecrets(`Bearer\r\nBasic ${hdrVal}`), 'Bearer Basic [REDACTED]');
      assert.equal(
        redactSecrets(`Authorization: Bearer\r\nBasic ${hdrVal}`),
        'Authorization: Bearer Basic [REDACTED]'
      );

      // Unlimited whitespace after Bearer/Basic must still redact the following token
      assert.equal(
        redactSecrets(`Authorization: Bearer${' '.repeat(24)}${hdrVal}`),
        'Authorization: [REDACTED]'
      );
      assert.equal(redactSecrets(`Bearer${' '.repeat(24)}${hdrVal}`), 'Bearer [REDACTED]');
      assert.equal(redactSecrets(`Basic${' '.repeat(24)}${hdrVal}`), 'Basic [REDACTED]');

      // JSON-escaped newlines/tabs before auth schemes and credential headers
      assert.equal(
        redactSecrets(JSON.stringify({ message: `failed\nBearer ${hdrVal}` })),
        '{"message":"failed\\nBearer [REDACTED]"}'
      );
      assert.equal(
        redactSecrets(JSON.stringify({ message: `failed\tBasic nonBase64!${hdrVal}` })),
        '{"message":"failed\\tBasic [REDACTED]"}'
      );
      assert.equal(
        redactSecrets(JSON.stringify({ message: `Authorization: secret1\nX-Api-Key: ${hdrVal}` })),
        '{"message":"Authorization: [REDACTED]\\nX-Api-Key: [REDACTED]"}'
      );
      assert.equal(
        redactSecrets(JSON.stringify({ message: `Authorization:\nBearer ${hdrVal}` })),
        '{"message":"Authorization:\\nBearer [REDACTED]"}'
      );
      assert.equal(
        redactSecrets(JSON.stringify({ message: `X-Api-Key:\r\nAuthorization:Bearer ${hdrVal}` })),
        '{"message":"X-Api-Key:\\r\\nAuthorization:[REDACTED]"}'
      );

      // Literal backslashes in unquoted credentials must stay redacted (never expose \notAToken)
      assert.equal(redactSecrets('api_key=\\notAToken'), 'api_key=[REDACTED]');
      assert.equal(redactSecrets('api_key=abc\\notAToken'), 'api_key=[REDACTED]');
      assert.equal(redactSecrets('password=\\readSecret'), 'password=[REDACTED]');
      assert.equal(redactSecrets('password=\\topSecret'), 'password=[REDACTED]');
      assert.equal(redactSecrets('Bearer \\notAToken'), 'Bearer [REDACTED]');
      assert.equal(
        redactSecrets('api_key=\\notAToken&auth=Bearer fixture-abc'),
        'api_key=[REDACTED]&auth=Bearer [REDACTED]'
      );

      // Form-encoded consecutive credential fields, unrecognized fields before auth schemes, and query params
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
        redactSecrets('Bearer tok1&auth=Bearer fixture-abc'),
        'Bearer [REDACTED]&auth=Bearer [REDACTED]'
      );
      assert.equal(
        redactSecrets('Token expired while connecting'),
        'Token expired while connecting'
      );
      assert.equal(
        redactSecrets('password=foo&api_key="my-token"'),
        'password=[REDACTED]&api_key=[REDACTED]'
      );
      assert.equal(
        redactSecrets(`password=foo&token=${hdrVal}`),
        'password=[REDACTED]&token=[REDACTED]'
      );
      assert.equal(
        redactSecrets(`password=foo&bar=1&authorization=Bearer ${hdrVal}`),
        'password=[REDACTED]&authorization=[REDACTED]'
      );
      assert.equal(redactSecrets('password=a&b'), 'password=[REDACTED]');
      assert.equal(
        redactSecrets('https://example.supabase.co/rest/v1?apikey=abc123456&x=1'),
        'https://example.supabase.co/rest/v1?apikey=[REDACTED]&x=1'
      );

      // Linear time on 150k-char unclosed quoted/escaped payloads and long \n runs
      const quotedPayloads = [
        `password="${'a'.repeat(150_000)}`,
        `password="${'\\a'.repeat(75_000)}`,
        `authorization='Bearer ${'\\"'.repeat(75_000)}`,
        `Bearer "${'\\a'.repeat(75_000)}`,
        `{\\"password\\":\\"${'\\\\a'.repeat(50_000)}`,
        `api_key=${'\\n'.repeat(75_000)}`,
      ];
      for (const payload of quotedPayloads) {
        const start = performance.now();
        const out = formatFatalErrorMessage(new Error(payload), {});
        const dt = performance.now() - start;
        assert.ok(dt < 2000, `quoted payload took ${dt.toFixed(1)} ms (expected < 2000 ms)`);
        assert.equal(out.includes('aaaaaa'), false);
      }
    });

    it('redacts SUPABASE_PUBLISHABLE_KEY alongside all other Supabase env keys in formatFatalErrorMessage', () => {
      const env = {
        SUPABASE_SECRET_KEY: OPAQUE_SECRET_KEY,
        SUPABASE_KEY: OPAQUE_LEGACY_KEY,
        SUPABASE_SERVICE_ROLE_KEY: OPAQUE_SERVICE_ROLE,
        SUPABASE_PUBLISHABLE_KEY: OPAQUE_PUBLISHABLE_KEY,
        SUPABASE_ANON_KEY: OPAQUE_ANON_KEY,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: OPAQUE_NEXT_ANON_KEY,
      };
      const raw = [
        'fatal',
        OPAQUE_SECRET_KEY,
        OPAQUE_LEGACY_KEY,
        OPAQUE_SERVICE_ROLE,
        OPAQUE_PUBLISHABLE_KEY,
        OPAQUE_ANON_KEY,
        OPAQUE_NEXT_ANON_KEY,
      ].join(' ');
      const cleaned = formatFatalErrorMessage(new Error(raw), env);
      for (const secret of Object.values(env)) {
        assert.equal(cleaned.includes(secret), false, `leaked ${secret}`);
      }
      assert.equal(
        cleaned,
        'fatal [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED]'
      );
    });
  });

  describe('write-only Error.message accessors, Symbol inputs, and prototype safety', () => {
    it('handles own and inherited write-only Error.message accessors and Symbol inputs without throwing', () => {
      // Own write-only Error.message
      const ownWriteOnlyErr = new Error('ignored');
      let setterCalled = false;
      Object.defineProperty(ownWriteOnlyErr, 'message', {
        set() {
          setterCalled = true;
        },
        configurable: true,
      });
      assert.equal(redactSecrets(ownWriteOnlyErr), 'unknown error');
      assert.equal(formatFatalErrorMessage(ownWriteOnlyErr, {}), 'unknown error');
      assert.equal(setterCalled, false);

      // Inherited write-only Error.message on subclass prototype
      class WriteOnlyMessageError extends Error {}
      Object.defineProperty(WriteOnlyMessageError.prototype, 'message', {
        set() {
          setterCalled = true;
        },
        configurable: true,
      });
      const inheritedErr = Object.create(WriteOnlyMessageError.prototype) as Error;
      assert.equal(redactSecrets(inheritedErr), 'unknown error');
      assert.equal(setterCalled, false);

      // Plain object with write-only message accessor
      const plainWriteOnly: Record<string, unknown> = {};
      Object.defineProperty(plainWriteOnly, 'message', {
        set() {},
        enumerable: true,
        configurable: true,
      });
      assert.doesNotThrow(() => redactSecrets(plainWriteOnly));

      // Symbol inputs (including embedded secrets)
      assert.equal(redactSecrets(Symbol('plain-sym')), 'Symbol(plain-sym)');
      assert.equal(
        redactSecrets(Symbol('Bearer secret_symbol_tok_123')),
        'Symbol(Bearer [REDACTED])'
      );
      assert.equal(
        formatFatalErrorMessage(Symbol(`err ${OPAQUE_PUBLISHABLE_KEY}`), {
          SUPABASE_PUBLISHABLE_KEY: OPAQUE_PUBLISHABLE_KEY,
        }),
        'Symbol(err [REDACTED])'
      );

      // Boxed Symbol object (String(Object(Symbol(...))) throws TypeError)
      const boxedSym = Object(Symbol('boxed-sym'));
      assert.equal(redactSecrets(boxedSym), 'unknown error');
    });

    it('stays prototype-safe under Array.prototype.push pollution', () => {
      const originalPush = Array.prototype.push;
      try {
        Object.defineProperty(Array.prototype, 'push', {
          configurable: true,
          writable: true,
          value() {
            throw new Error('Array.prototype.push must not be called');
          },
        });
        const snap = snapshotPlanPlaceMergesEnv({
          SUPABASE_URL: VALID_URL,
          SUPABASE_SECRET_KEY: OPAQUE_SECRET_KEY,
          SUPABASE_PUBLISHABLE_KEY: OPAQUE_PUBLISHABLE_KEY,
        });
        const cleaned = formatFatalErrorMessage(
          new Error(`err ${OPAQUE_SECRET_KEY} ${OPAQUE_PUBLISHABLE_KEY} https://u:p@host/x`),
          snap
        );
        assert.equal(cleaned, 'err [REDACTED] [REDACTED] https://[REDACTED]:[REDACTED]@host/x');
        assert.equal(
          redactSecretPatterns(`abc ${OPAQUE_SECRET_KEY}`, [OPAQUE_SECRET_KEY]),
          'abc [REDACTED]'
        );
      } finally {
        Object.defineProperty(Array.prototype, 'push', {
          configurable: true,
          writable: true,
          value: originalPush,
        });
      }
    });
  });

  describe('module-relative resolveDotenvPaths, guarded loadDotenv, single-read env snapshot, and CLI exit', () => {
    it('resolves package (3 ..) and repo (5 ..) .env paths relative to import.meta.url, follows symlinks, and guards loadDotenv', async () => {
      const virtualModuleUrl = pathToFileURL(
        '/repo/apps/importer/src/shopee/jobs/plan-place-merges.ts'
      ).href;
      assert.deepEqual(resolveDotenvPaths(virtualModuleUrl), [
        path.resolve('/repo/apps/importer/.env'),
        path.resolve('/repo/.env'),
      ]);

      // Default invocation resolves relative to plan-place-merges.ts
      const defaultPaths = resolveDotenvPaths();
      assert.equal(defaultPaths.length, 2);
      assert.ok(defaultPaths[0]!.endsWith(path.join('apps', 'importer', '.env')));
      assert.ok(defaultPaths[1]!.endsWith(`${path.sep}.env`));

      // Follows symlinks via realpathSync
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'plan-merges-dotenv-w190-'));
      try {
        const jobDir = path.join(tmpRoot, 'apps', 'importer', 'src', 'shopee', 'jobs');
        const linkDir = path.join(tmpRoot, 'elsewhere');
        await mkdir(jobDir, { recursive: true });
        await mkdir(linkDir, { recursive: true });
        const realJob = path.join(jobDir, 'plan-place-merges.ts');
        const linkJob = path.join(linkDir, 'plan-merges-link.ts');
        await writeFile(realJob, '// test\n', 'utf8');
        await symlink(realJob, linkJob);

        const realPaths = resolveDotenvPaths(pathToFileURL(realJob).href);
        const linkPaths = resolveDotenvPaths(pathToFileURL(linkJob).href);
        assert.equal(realPaths.length, 2);
        assert.ok(realPaths[0]!.endsWith(path.join('apps', 'importer', '.env')));
        assert.ok(realPaths[1]!.endsWith(path.join(path.basename(tmpRoot), '.env')));
        assert.deepEqual(linkPaths, realPaths);
      } finally {
        await rm(tmpRoot, { recursive: true, force: true });
      }

      // Deduplicates when 3 .. and 5 .. collapse at filesystem root
      assert.equal(resolveDotenvPaths('file:///a/b/c.ts').length, 1);

      // Fails closed on invalid moduleUrl inputs
      for (const badUrl of [
        null,
        undefined,
        123,
        '',
        'https://example.com/plan-place-merges.ts',
        'file://%ZZ',
        'file:///tmp/job\u0000.ts',
        'file:///tmp/job%00.ts',
        'file:///tmp/job%0a.ts',
        'file:///tmp/job\uD800.ts',
        `file:///${'a'.repeat(5000)}.ts`,
      ]) {
        if (badUrl === undefined) continue;
        assert.deepEqual(resolveDotenvPaths(badUrl), []);
      }

      // loadDotenv passes explicit paths with quiet: true and swallows thrown errors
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
        loadDotenv(
          null as unknown as (o?: { path?: string; quiet?: boolean }) => unknown,
          virtualModuleUrl
        )
      );
    });

    it('snapshots process.env once into a frozen null-prototype object shared across createRateSupabaseClientFromEnv and formatFatalErrorMessage', async () => {
      const envValues: Record<string, string> = {
        SUPABASE_URL: VALID_URL,
        NEXT_PUBLIC_SUPABASE_URL: 'https://fallback-w190.supabase.co',
        SUPABASE_SECRET_KEY: OPAQUE_SECRET_KEY,
        SUPABASE_KEY: OPAQUE_LEGACY_KEY,
        SUPABASE_SERVICE_ROLE_KEY: OPAQUE_SERVICE_ROLE,
        SUPABASE_PUBLISHABLE_KEY: OPAQUE_PUBLISHABLE_KEY,
        SUPABASE_ANON_KEY: OPAQUE_ANON_KEY,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: OPAQUE_NEXT_ANON_KEY,
      };
      const counts: Record<string, number> = {};
      const singleReadEnv: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(envValues)) {
        counts[k] = 0;
        Object.defineProperty(singleReadEnv, k, {
          enumerable: true,
          configurable: true,
          get() {
            counts[k] = (counts[k] ?? 0) + 1;
            if (counts[k]! > 1) {
              throw new Error(`TOCTOU: ${k} read more than once`);
            }
            return v;
          },
        });
      }

      const snap = snapshotPlanPlaceMergesEnv(singleReadEnv);
      assert.equal(Object.getPrototypeOf(snap), null, 'snapshot must have null prototype');
      assert.equal(Object.isFrozen(snap), true, 'snapshot must be frozen');
      assert.equal(snapshotPlanPlaceMergesEnv(snap), snap, 'snapshot must be idempotent');

      // Reuse snapshot across createRateSupabaseClientFromEnv and formatFatalErrorMessage
      let initErr: unknown;
      try {
        await createRateSupabaseClientFromEnv(snap as Record<string, string | undefined>, () => {
          throw new Error(
            `init boom ${OPAQUE_SECRET_KEY} ${OPAQUE_PUBLISHABLE_KEY} ${OPAQUE_SERVICE_ROLE}`
          );
        });
      } catch (err) {
        initErr = err;
      }
      assert.ok(initErr instanceof Error);
      assert.equal(initErr.message.includes(OPAQUE_SECRET_KEY), false);
      assert.equal(initErr.message.includes(OPAQUE_PUBLISHABLE_KEY), false);
      assert.equal(initErr.message.includes(OPAQUE_SERVICE_ROLE), false);

      const fatal = formatFatalErrorMessage(
        new Error(`fatal ${OPAQUE_PUBLISHABLE_KEY} ${OPAQUE_ANON_KEY} ${OPAQUE_NEXT_ANON_KEY}`),
        snap
      );
      assert.equal(fatal.includes(OPAQUE_PUBLISHABLE_KEY), false);
      assert.equal(fatal.includes(OPAQUE_ANON_KEY), false);
      assert.equal(fatal.includes(OPAQUE_NEXT_ANON_KEY), false);
      assert.match(fatal, /\[REDACTED\]/);

      for (const key of Object.keys(envValues)) {
        assert.equal(counts[key], 1, `expected ${key} getter to be read strictly once`);
      }

      // Direct raw single-read env passed straight to createRateSupabaseClientFromEnv also reads once
      let directUrlReads = 0;
      let directKeyReads = 0;
      const directEnv: Record<string, string | undefined> = {};
      Object.defineProperty(directEnv, 'SUPABASE_URL', {
        enumerable: true,
        configurable: true,
        get() {
          directUrlReads += 1;
          if (directUrlReads > 1) throw new Error('TOCTOU url');
          return VALID_URL;
        },
      });
      Object.defineProperty(directEnv, 'SUPABASE_SECRET_KEY', {
        enumerable: true,
        configurable: true,
        get() {
          directKeyReads += 1;
          if (directKeyReads > 1) throw new Error('TOCTOU key');
          return OPAQUE_SECRET_KEY;
        },
      });
      const fakeScoped = { from: () => ({}) };
      const client = await createRateSupabaseClientFromEnv(directEnv, () => ({
        schema: () => fakeScoped,
      }));
      assert.equal(client as unknown, fakeScoped);
      assert.equal(directUrlReads, 1);
      assert.equal(directKeyReads, 1);

      // Explicitly passing undefined or hostile envs is rejected
      assert.throws(
        () => snapshotPlanPlaceMergesEnv(undefined),
        /Environment record must be a plain object/
      );
      const { proxy: revoked, revoke } = Proxy.revocable({}, {});
      revoke();
      const writeOnlyEnv: Record<string, unknown> = {};
      Object.defineProperty(writeOnlyEnv, 'SUPABASE_PUBLISHABLE_KEY', {
        set() {},
        enumerable: true,
      });
      const throwingEnv: Record<string, unknown> = {};
      Object.defineProperty(throwingEnv, 'SUPABASE_SERVICE_ROLE_KEY', {
        get() {
          throw new Error('SECRET_GETTER_MSG');
        },
        enumerable: true,
      });
      for (const bad of [null, [], 'env', revoked, writeOnlyEnv, throwingEnv]) {
        assert.throws(() => snapshotPlanPlaceMergesEnv(bad));
      }
    });

    it('preserves emitRekeyCommands stdout behavior, uses process.exitCode = 1, and contains zero Unicode em/en-dashes', async () => {
      const emitted: string[] = [];
      emitRekeyCommands(['place:dup-a:vn-1=place:surv-a:hcm-1'], chunk => {
        emitted.push(chunk);
      });
      assert.deepEqual(emitted, [
        'chunk 1/1: pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts --place-duplicates --pairs place:dup-a:vn-1=place:surv-a:hcm-1\n',
      ]);

      const jobFilePath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../jobs/plan-place-merges.ts'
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
        jobSource.includes("dotenv.config({ path: '../../.env'"),
        false,
        'must not use CWD-relative ../../.env'
      );
      assert.equal(
        jobSource.includes('envSnapshot = snapshotPlanPlaceMergesEnv('),
        true,
        'direct execution must capture single envSnapshot'
      );
      assert.equal(
        /[\u2013\u2014]/.test(jobSource),
        false,
        'plan-place-merges.ts must have zero Unicode em/en-dashes'
      );
      assert.equal(
        /[\u2013\u2014]/.test(testSource),
        false,
        'plan-place-merges-wave190.test.ts must have zero Unicode em/en-dashes'
      );
    });
  });
});
