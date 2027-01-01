/**
 * DOS/Rate#5922 (Wave 189): hardening regression suite for `refresh-google-place-ids.ts`:
 * - Linear-time O(n) `redactUrlUserinfo` scanner (ReDoS-safe on 150k-char payloads),
 *   RFC 3986 userinfo sub-delim punctuation (`, ; ( ) '`), `[REDACTED]` marker skipping,
 *   and strict authority terminators (control/whitespace, `/`, `?`, `#`, `"`, `` ` ``, `<`, `>`, `\`).
 * - Pre-truncation 256 KiB scan window (`MAX_REDACT_SCAN_LENGTH`), KMP/merged-span overlapping
 *   secret redaction, post-16 KiB secret redaction, and escaped-quote regex redaction BEFORE
 *   capping output at `MAX_REDACT_INPUT_LENGTH`.
 * - Single-read `snapshotRefreshEnv(env)` returning a frozen null-prototype snapshot of all
 *   credential env vars read at most once per getter, forwarded as a frozen null-prototype
 *   snapshot to `clientFactory`, and reused across `refreshGooglePlaceIds` + fatal/partial-apply
 *   redaction.
 * - Module-relative `resolveDotenvPaths(moduleUrl)` and `loadDotenv(configFn, moduleUrl)`.
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  MAX_REDACT_INPUT_LENGTH,
  MAX_REDACT_SCAN_LENGTH,
  PartialRefreshApplyError,
  extractPartialApplyAudit,
  formatErrorMessage,
  formatRefreshPlan,
  loadDotenv,
  redactSecrets,
  redactUrlUserinfo,
  refreshGooglePlaceIds,
  resolveDotenvPaths,
  snapshotRefreshEnv,
  type StoredPlace,
} from '../jobs/refresh-google-place-ids.js';
import type { RateSupabaseClient } from '../types.js';

const ID_A = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
const ID_B = 'ChIJ2xYk3Z4vdTERAbCdEfGhIjK';

const makeOpaque = (...parts: string[]): string => parts.join('');
const OPAQUE_GOOGLE_SRV = makeOpaque('opaque_', 'gplaces_', 'srv_', 'w189_', '1001');
const OPAQUE_GOOGLE_API = makeOpaque('opaque_', 'gplaces_', 'api_', 'w189_', '1002');
const OPAQUE_SUPA_URL = makeOpaque('https://', 'opaque-tenant-w189', '.example.internal/');
const OPAQUE_SUPA_URL_NO_SLASH = makeOpaque('https://', 'opaque-tenant-w189', '.example.internal');
const OPAQUE_SUPA_HOST = makeOpaque('opaque-tenant-w189', '.example.internal');
const OPAQUE_NEXT_URL = makeOpaque('https://', 'opaque-next-w189', '.example.internal/');
const OPAQUE_SUPA_SECRET = makeOpaque('opaque_', 'supa_', 'secret_', 'w189_', '1003');
const OPAQUE_SUPA_KEY = makeOpaque('opaque_', 'supa_', 'key_', 'w189_', '1004');
const OPAQUE_SUPA_SVC = makeOpaque('opaque_', 'supa_', 'svcrole_', 'w189_', '1005');
const OPAQUE_SUPA_PUB = makeOpaque('opaque_', 'supa_', 'pub_', 'w189_', '1006');
const OPAQUE_SUPA_ANON = makeOpaque('opaque_', 'supa_', 'anon_', 'w189_', '1007');

function makePlace(key: string, googlePlaceId: string): StoredPlace {
  return {
    masterId: `id-${key}`,
    modelKey: key,
    name: `Place ${key}`,
    address: '1 Nguyen Hue, Quan 1',
    lat: 10.7769,
    lng: 106.7009,
    googlePlaceId,
  };
}

function makeDbRow(place: StoredPlace): Record<string, unknown> {
  return {
    master_id: place.masterId,
    address: place.address,
    geo_lat: place.lat,
    geo_lng: place.lng,
    google_place_id: place.googlePlaceId,
    master_products: {
      model_key: place.modelKey,
      name: place.name,
      status: 'published',
      entity_type: 'place',
    },
  };
}

function makeSupabaseClient(handlers: {
  readonly onSelect: () => Promise<unknown> | unknown;
  readonly onUpdate?: (targetMasterId: string) => Promise<unknown> | unknown;
}): RateSupabaseClient {
  return {
    from() {
      let isUpdate = false;
      let targetMasterId = '';
      const builder: Record<string, unknown> = {
        select: () => (isUpdate ? dispatchUpdate() : builder),
        not: () => builder,
        eq: (col: string, val: unknown) => {
          if (col === 'master_id' && typeof val === 'string') targetMasterId = val;
          return builder;
        },
        order: () => builder,
        range: () => builder,
        in: () => builder,
        update: () => {
          isUpdate = true;
          return builder;
        },
        then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
          Promise.resolve()
            .then(() => handlers.onSelect())
            .then(resolve, reject);
        },
      };
      const dispatchUpdate = () => ({
        then: (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
          Promise.resolve()
            .then(() =>
              handlers.onUpdate
                ? handlers.onUpdate(targetMasterId)
                : { data: [{ master_id: targetMasterId }], error: null, status: 200 }
            )
            .then(resolve, reject);
        },
      });
      return builder;
    },
  } as unknown as RateSupabaseClient;
}

// CI-safe upper bound on synthetic 150k-char / 256 KiB ReDoS inputs: still orders of
// magnitude tighter than quadratic/exponential backtracking while avoiding flaky failures
// under shared runner contention (DOS/Rate#7129).
const LINEAR_TIME_CI_MAX_MS = 1500;

describe('refresh-google-place-ids Wave 189 hardening (DOS/Rate#5922)', () => {
  describe('linear-time redactUrlUserinfo scanner & RFC 3986 / [REDACTED] semantics', () => {
    it(`runs in strictly linear time (< ${LINEAR_TIME_CI_MAX_MS} ms) on 150k-char ReDoS payloads`, () => {
      const t0 = performance.now();
      const outLong = formatErrorMessage(new Error('a'.repeat(150_000)), {});
      const elapsedMs = performance.now() - t0;
      assert.ok(
        elapsedMs < LINEAR_TIME_CI_MAX_MS,
        `formatErrorMessage(150k 'a') took ${elapsedMs.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
      );
      assert.equal(outLong.length, 500);
      assert.equal(outLong, 'a'.repeat(500));

      const adversarialPayloads = [
        'a://'.repeat(35_000),
        `a${'1'.repeat(150_000)}://user:pass@host/path`,
        `${'1'.repeat(150_000)}://user:pass@host/path`,
        `${'1'.repeat(100)}://`.repeat(1500),
        `https://${'[REDACTED]'.repeat(10_000)}@host/path`,
        `https://${'[REDACTED]'.repeat(10_000)}/path`,
      ];
      for (const payload of adversarialPayloads) {
        const start = performance.now();
        redactUrlUserinfo(payload);
        formatErrorMessage(new Error(payload), {});
        const dt = performance.now() - start;
        assert.ok(
          dt < LINEAR_TIME_CI_MAX_MS,
          `adversarial URL payload took ${dt.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
        );
      }
    });

    it('preserves RFC 3986 userinfo punctuation, skips [REDACTED] markers, and stops only on true authority terminators', () => {
      // RFC 3986 sub-delim punctuation inside userinfo: , ; ( ) '
      assert.equal(
        redactUrlUserinfo("https://user,name;1(a)'b:p,a;s(s)'@db.example.com:5432/app"),
        'https://[REDACTED]:[REDACTED]@db.example.com:5432/app'
      );
      assert.equal(
        redactUrlUserinfo("postgres+async-1.0://tok,en;1(2)'3@db.example.com/app"),
        'postgres+async-1.0://[REDACTED]@db.example.com/app'
      );
      // Multiple '@' in password uses last '@' before authority boundary so password tail never leaks
      assert.equal(
        redactUrlUserinfo('https://user:p@ssword@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      // Existing [REDACTED] markers skipped cleanly without stopping scan before raw user/pass
      assert.equal(
        redactUrlUserinfo('https://[REDACTED]:[REDACTED]@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://[REDACTED]:rawSecretPass@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://rawUserName:[REDACTED]@db.example.com/app'),
        'https://[REDACTED]:[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://[REDACTED]@db.example.com/app'),
        'https://[REDACTED]@db.example.com/app'
      );
      assert.equal(
        redactUrlUserinfo('https://user:pass@[REDACTED]/app'),
        'https://[REDACTED]:[REDACTED]@[REDACTED]/app'
      );
      assert.equal(
        redactUrlUserinfo('https://[REDACTED]/users/alice@example.com'),
        'https://[REDACTED]/users/alice@example.com'
      );
      // IPv6 host literals remain intact
      assert.equal(
        redactUrlUserinfo('https://user:pass@[::1]:5432/db'),
        'https://[REDACTED]:[REDACTED]@[::1]:5432/db'
      );
      // True authority terminators prevent false-positive redaction of later '@' emails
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
      // Nested/comma-adjacent URLs with '://'
      assert.equal(
        redactUrlUserinfo('foo://a.b.c://u:p@host/p'),
        'foo://a.b.c://[REDACTED]:[REDACTED]@host/p'
      );
      assert.equal(
        redactUrlUserinfo('https://host1.example,https://u:p@host2.example/p'),
        'https://host1.example,https://[REDACTED]:[REDACTED]@host2.example/p'
      );
      // Empty userinfo and non-letter/missing schemes are left untouched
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

  describe('256 KiB pre-truncation scan window, KMP overlapping secrets, and escaped-quote regexes', () => {
    it('exports expected scan and output cap constants', () => {
      assert.equal(MAX_REDACT_INPUT_LENGTH, 16_384);
      assert.equal(MAX_REDACT_SCAN_LENGTH, 256 * 1024);
    });

    it('unions overlapping and self-overlapping secrets via KMP in linear time without leaking fragments', () => {
      // Direct overlapping pair in both orders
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

      // 16 periodic 4 KiB candidate secrets against 256 KiB input run in strictly linear time (#5927)
      const haystack = 'a'.repeat(256 * 1024);
      const periodicCandidates = Array.from({ length: 16 }, (_, idx) => 'a'.repeat(4096 - idx));
      const start = performance.now();
      const repeatOut = redactSecrets(haystack, periodicCandidates);
      const elapsed = performance.now() - start;
      assert.ok(
        elapsed < LINEAR_TIME_CI_MAX_MS,
        `expected KMP candidate scan < ${LINEAR_TIME_CI_MAX_MS} ms on 16x4KiB periodic candidates over 256 KiB, took ${elapsed.toFixed(2)} ms`
      );
      assert.equal(repeatOut, '[REDACTED]');
    });

    it('redacts secrets appearing past 16 KiB (within 256 KiB window) and across the 256 KiB boundary', () => {
      // 1. 20 KiB Bearer token pushes trailing secret past 16 KiB; both redact before capping
      const trailingSecret = makeOpaque('opaque_', 'post16k_', 'secret_', '9901');
      const payloadPast16k = `Bearer ${'t'.repeat(20_000)} leak=${trailingSecret}`;
      const outPast16k = redactSecrets(payloadPast16k, [trailingSecret]);
      assert.equal(outPast16k, 'Bearer [REDACTED] leak=[REDACTED]');
      assert.equal(outPast16k.includes(trailingSecret), false);

      // 2. Leading whitespace/control chars > 16 KiB are skipped before bounding
      const leadingNoisePayload = `${' \n\t '.repeat(6000)}token=${trailingSecret}`;
      const outLeadingNoise = redactSecrets(leadingNoisePayload, [trailingSecret]);
      assert.equal(outLeadingNoise, 'token=[REDACTED]');

      // 3. Overlapping secrets straddling the 256 KiB safeLimit cut boundary leak zero fragments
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

      // 4. Overlapping secrets before safeLimit in a >256 KiB payload preserve safe prefix + [truncated]
      const beforeCutPayload = `ok ${mergedText} zzz ${'z'.repeat(270_000)}`;
      const beforeCutOut = formatErrorMessage(new Error(beforeCutPayload), env);
      assert.equal(beforeCutOut.startsWith('ok [REDACTED] zzz'), true, `got: ${beforeCutOut}`);
      assert.equal(beforeCutOut.includes('OVERLAP'), false);
      assert.equal(beforeCutOut.includes('BBB222'), false);
      assert.match(beforeCutOut, /\[truncated\]/);
    });

    it('redacts escaped-quote values in linear time including cross-embedded headers and unclosed EOF quotes', () => {
      assert.equal(redactSecrets('err password="foo\\"bar" ok'), 'err password=[REDACTED] ok');
      assert.equal(redactSecrets("err password='foo\\'bar' ok"), 'err password=[REDACTED] ok');
      assert.equal(
        redactSecrets('err x-goog-api-key="part1\\"part2" ok'),
        'err x-goog-api-key=[REDACTED] ok'
      );
      assert.equal(
        redactSecrets('{"google_places_server_key": "part1\\"part2"}'),
        '{"google_places_server_key": [REDACTED]}'
      );
      assert.equal(
        redactSecrets('err authorization="Bearer tok\\"tail" ok'),
        'err authorization=[REDACTED] ok'
      );
      assert.equal(
        redactSecrets('err authorization: Bearer "tok\\"tail" ok'),
        'err authorization: [REDACTED] ok'
      );
      // Cross-embedded key-value pairs with escaped quotes
      assert.equal(
        redactSecrets('authorization="Bearer foo password=\\"secret_tail\\" end" ok'),
        'authorization=[REDACTED] ok'
      );
      assert.equal(
        redactSecrets('password="foo authorization=\\"secret_tail\\" end" ok'),
        'password=[REDACTED] ok'
      );
      // Escaped backslash immediately before closing quote does not swallow trailing text
      assert.equal(
        redactSecrets('password="foo\\\\" visible=ok'),
        'password=[REDACTED] visible=ok'
      );
      assert.equal(redactSecrets("api_key='foo\\\\' visible=ok"), 'api_key=[REDACTED] visible=ok');
      // key=Bearer|Basic token must consume both scheme and token without leaking the token
      assert.equal(redactSecrets('err api_key=Basic fakeToken123 ok'), 'err api_key=[REDACTED] ok');
      assert.equal(
        redactSecrets('err api_key=Bearer fakeToken123 ok'),
        'err api_key=[REDACTED] ok'
      );
      assert.equal(
        redactSecrets('err x-goog-api-key: Bearer fakeToken123 ok'),
        'err x-goog-api-key: [REDACTED] ok'
      );
      assert.equal(
        redactSecrets('err authorization=Bearer fakeToken123 ok'),
        'err authorization=[REDACTED] ok'
      );
      // Empty Authorization / Bearer header before another header must NOT swallow the next header key
      const headerFixtureVal = makeOpaque('opaque', 'Header', 'Fixture', '123');
      assert.equal(
        redactSecrets(`Authorization:\r\nX-Api-Key: ${headerFixtureVal}`),
        'Authorization: X-Api-Key: [REDACTED]'
      );
      assert.equal(
        redactSecrets(`Authorization: Bearer\r\nX-Api-Key: ${headerFixtureVal}`),
        'Authorization: Bearer X-Api-Key: [REDACTED]'
      );
      // URL origin candidate overlapping with URL userinfo must still redact the password
      const originOverlapOut = formatErrorMessage(
        new Error('https://supabase:opaquePass987@db.example/v1'),
        { SUPABASE_URL: 'https://supabase/' }
      );
      assert.equal(originOverlapOut.includes('opaquePass987'), false, `got: ${originOverlapOut}`);
      assert.equal(
        originOverlapOut.includes('https://supabase'),
        false,
        `got: ${originOverlapOut}`
      );
      assert.equal(originOverlapOut, '[REDACTED]@db.example/v1');
      // Oversized secrets (> 4,096 chars and > 256 KiB) remain redacted without leaking raw prefixes
      const secret4097 = `OVERSIZED_${'x'.repeat(4087)}`;
      assert.equal(secret4097.length, 4097);
      const out4097 = redactSecrets(`leak ${secret4097} ok`, [secret4097]);
      assert.equal(out4097, 'leak [REDACTED] ok');
      assert.equal(out4097.includes('OVERSIZED_'), false);
      const secret300k = `HUGE_${'q'.repeat(300_000)}`;
      const out300k = redactSecrets(secret300k, [secret300k]);
      assert.equal(out300k.includes('HUGE_'), false, `got: ${out300k}`);
      assert.equal(out300k.includes('qqqq'), false, `got: ${out300k}`);
      // Unclosed quoted values and trailing lone backslashes at EOF across password, authorization, and Bearer/Basic
      assert.equal(redactSecrets('db password="unclosed secret'), 'db password=[REDACTED]');
      assert.equal(redactSecrets('db password="unclosed secret\\'), 'db password=[REDACTED]');
      assert.equal(redactSecrets('db password="sample-value\\'), 'db password=[REDACTED]');
      assert.equal(
        redactSecrets("db authorization='unclosed secret\\"),
        'db authorization=[REDACTED]'
      );
      assert.equal(
        redactSecrets('db authorization=Bearer "sample-value\\'),
        'db authorization=[REDACTED]'
      );
      assert.equal(redactSecrets('hdr Bearer "sample-value\\'), 'hdr Bearer [REDACTED]');
      assert.equal(redactSecrets("hdr Basic 'sample-value\\"), 'hdr Basic [REDACTED]');
      assert.equal(redactSecrets('hdr Bearer "tok\\"tail" ok'), 'hdr Bearer [REDACTED] ok');
      assert.equal(
        redactSecrets('hdr Bearer "foo\\\\" visible=ok'),
        'hdr Bearer [REDACTED] visible=ok'
      );

      // Escaped-quote JSON secrets with triple-backslash escapes and trailing \ / \\ at EOF
      assert.equal(
        redactSecrets('{\\"password\\":\\"secret\\\\\\nvalue\\"}'),
        '{\\"password\\":[REDACTED]}'
      );
      assert.equal(
        redactSecrets('{\\"password\\":\\"foo\\\\\\"bar\\"}'),
        '{\\"password\\":[REDACTED]}'
      );
      assert.equal(
        redactSecrets('{\\"password\\":\\"top_secret_123\\\\'),
        '{\\"password\\":[REDACTED]'
      );
      assert.equal(
        redactSecrets('{\\"password\\":\\"top_secret_123\\'),
        '{\\"password\\":[REDACTED]'
      );
      assert.equal(
        redactSecrets('{"body":"{\\"password\\":\\"top_secret_123\\\\"}'),
        '{"body":"{\\"password\\":[REDACTED]"}'
      );
      assert.equal(
        redactSecrets('hdr Bearer \\"sample-value\\\\\\"tail\\" ok'),
        'hdr Bearer [REDACTED] ok'
      );
      assert.equal(redactSecrets('hdr Bearer \\"sample-value\\\\'), 'hdr Bearer [REDACTED]');
      // DOS/Rate#5944: single-pass combined scanner prevents inner KV prefixes inside quoted or
      // JSON-escaped Bearer/Basic tokens from breaking enclosing quotes and leaking tails
      const quotedTail = makeOpaque('real_', 'secret_', 'tail_', '999');
      const escapedTail = makeOpaque('tail_', 'secret_', '999');
      const bearerQuotedWithKv = redactSecrets(`Bearer "foo api_key=bar\\" ${quotedTail}"`);
      assert.equal(bearerQuotedWithKv, 'Bearer [REDACTED]');
      assert.equal(bearerQuotedWithKv.includes(quotedTail), false);
      const bearerEscapedWithKv = redactSecrets(
        `Bearer \\"foo api_key=bar\\\\\\" ${escapedTail}\\"`
      );
      assert.equal(bearerEscapedWithKv, 'Bearer [REDACTED]');
      assert.equal(bearerEscapedWithKv.includes(escapedTail), false);
      // DOS/Rate#5944: whitespace-padded Bearer/Basic tokens (>16 chars) redact completely
      const paddedToken = makeOpaque('my_', 'real_', 'secret_', 'token');
      const paddedAuthOut = redactSecrets(`Authorization: Bearer           ${paddedToken}`);
      assert.equal(paddedAuthOut, 'Authorization: [REDACTED]');
      assert.equal(paddedAuthOut.includes(paddedToken), false);
      const paddedKvOut = redactSecrets(`api_key=Basic            ${paddedToken}`);
      assert.equal(paddedKvOut, 'api_key=[REDACTED]');
      assert.equal(paddedKvOut.includes(paddedToken), false);
      const paddedEmptyHeaderOut = redactSecrets(
        `Authorization: Bearer           X-Api-Key: ${paddedToken}`
      );
      assert.equal(paddedEmptyHeaderOut, 'Authorization: Bearer           X-Api-Key: [REDACTED]');
      assert.equal(paddedEmptyHeaderOut.includes(paddedToken), false);
      // DOS/Rate#5944: overlapping credential keys extending past a standalone Bearer/Basic token
      // must remain fully redacted without breaking quoted-token protection
      const overlapFixture = makeOpaque('opaque', 'Overlap', 'Val', '5944');
      for (const payload of [
        `Bearer "X-Api-Key": "${overlapFixture}"`,
        `Basic (password: ${overlapFixture})`,
        `Bearer abc&api_key="${overlapFixture}"`,
        `Basic username=tom&password= ${overlapFixture}`,
        `Basic proxy-authorization: ${overlapFixture}`,
        `Bearer abc&api_key=Basic ${overlapFixture}`,
        `Bearer /?api_key="${overlapFixture}"`,
        `Bearer \\"password\\": \\"${overlapFixture}\\"`,
      ]) {
        const redactedOverlap = redactSecrets(payload);
        assert.equal(
          redactedOverlap.includes(overlapFixture),
          false,
          `leaked fixture in: ${payload} -> ${redactedOverlap}`
        );
      }
      // Inner unclosed single quote inside a double-quoted Bearer must not swallow trailing visible text
      assert.equal(
        redactSecrets('Bearer "foo api_key=\'unclosed_single" visible=ok'),
        'Bearer [REDACTED] visible=ok'
      );
      // Repeated standalone Bearer tokens with no KV keys stay strictly linear
      const bearerRepeatStart = performance.now();
      formatErrorMessage(new Error('Bearer tok '.repeat(15_000)), {});
      const bearerRepeatDt = performance.now() - bearerRepeatStart;
      assert.ok(
        bearerRepeatDt < LINEAR_TIME_CI_MAX_MS,
        `15k repeated Bearer tokens took ${bearerRepeatDt.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
      );
      // Long &-separated credential query chain inside an unquoted Bearer token stays strictly O(n)
      const chainedQuery = `Bearer x${'&api_key=v'.repeat(20_000)}&api_key="${overlapFixture}"`;
      const chainedStart = performance.now();
      const chainedOut = redactSecrets(chainedQuery);
      const chainedDt = performance.now() - chainedStart;
      assert.ok(
        chainedDt < LINEAR_TIME_CI_MAX_MS,
        `20k &-chained credential params took ${chainedDt.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
      );
      assert.equal(chainedOut, 'Bearer [REDACTED]');
      assert.equal(chainedOut.includes(overlapFixture), false);
      // Overlapping KV extension must not swallow a chained standalone auth scheme token
      const chainedAuthOut = redactSecrets(`api_key=foo&password=Basic Bearer ${overlapFixture}`);
      assert.equal(chainedAuthOut, 'api_key=[REDACTED]');
      assert.equal(chainedAuthOut.includes(overlapFixture), false);
      // Cached unquoted resume must keep a terminating quote as a boundary (never treat it as an opener)
      assert.equal(
        redactSecrets('"Bearer abc&api_key=value" HTTP 403 permission denied'),
        '"Bearer [REDACTED]" HTTP 403 permission denied'
      );
      // Quote boundaries introduced during extension protect trailing diagnostic text
      assert.equal(
        redactSecrets('Bearer abc&api_key="Bearer " HTTP 403 permission denied'),
        'Bearer [REDACTED] HTTP 403 permission denied'
      );
      assert.equal(
        redactSecrets('Bearer abc&password="foo api_key=\'unclosed" visible=ok'),
        'Bearer [REDACTED] visible=ok'
      );
      // Credential values starting immediately at a closing quote must still be redacted
      const closingQuoteOut = redactSecrets(`Bearer "api_key="${overlapFixture}" HTTP 403`);
      assert.equal(closingQuoteOut, 'Bearer [REDACTED] HTTP 403');
      assert.equal(closingQuoteOut.includes(overlapFixture), false);
      const escapedClosingQuoteOut = redactSecrets(`Bearer \\"api_key=\\"${overlapFixture}\\"`);
      assert.equal(escapedClosingQuoteOut, 'Bearer [REDACTED]');
      assert.equal(escapedClosingQuoteOut.includes(overlapFixture), false);
      // Periodic 16-candidate KMP scan over 256 KiB stays strictly linear
      const periodicCandidates = Array.from({ length: 16 }, (_, i) => `${'ab'.repeat(20)}${i}`);
      const kmpStart = performance.now();
      redactSecrets('ab'.repeat(130_000), periodicCandidates);
      const kmpDt = performance.now() - kmpStart;
      assert.ok(
        kmpDt < LINEAR_TIME_CI_MAX_MS,
        `16 periodic KMP candidates over 256 KiB took ${kmpDt.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
      );

      // Linear time on 150k-char unclosed quoted values with escapes
      const quotedPayloads = [
        `password="${'a'.repeat(150_000)}`,
        `password="${'\\a'.repeat(75_000)}`,
        `authorization='Bearer ${'\\"'.repeat(75_000)}`,
        `Bearer "${'\\a'.repeat(75_000)}`,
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
  });

  describe('single-read frozen null-prototype snapshotRefreshEnv', () => {
    const ALL_CREDENTIAL_VALUES: Record<string, string> = {
      GOOGLE_PLACES_SERVER_KEY: OPAQUE_GOOGLE_SRV,
      GOOGLE_PLACES_API_KEY: OPAQUE_GOOGLE_API,
      SUPABASE_URL: OPAQUE_SUPA_URL,
      NEXT_PUBLIC_SUPABASE_URL: OPAQUE_NEXT_URL,
      SUPABASE_SECRET_KEY: OPAQUE_SUPA_SECRET,
      SUPABASE_KEY: OPAQUE_SUPA_KEY,
      SUPABASE_SERVICE_ROLE_KEY: OPAQUE_SUPA_SVC,
      SUPABASE_PUBLISHABLE_KEY: OPAQUE_SUPA_PUB,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: OPAQUE_SUPA_ANON,
    };

    function makeCountingEnv(values: Record<string, string>): {
      env: NodeJS.ProcessEnv;
      counts: Record<string, number>;
    } {
      const counts: Record<string, number> = {};
      const env: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(values)) {
        counts[k] = 0;
        Object.defineProperty(env, k, {
          enumerable: true,
          configurable: true,
          get() {
            counts[k] = (counts[k] ?? 0) + 1;
            return counts[k] === 1 ? v : `MUTATED_SECOND_READ_${k}`;
          },
        });
      }
      return { env: env as NodeJS.ProcessEnv, counts };
    }

    it('returns a frozen null-prototype snapshot reading each getter at most once and is idempotent', () => {
      const { env, counts } = makeCountingEnv(ALL_CREDENTIAL_VALUES);
      const snapshot = snapshotRefreshEnv(env);

      assert.equal(Object.getPrototypeOf(snapshot), null);
      assert.equal(Object.isFrozen(snapshot), true);
      for (const [key, expected] of Object.entries(ALL_CREDENTIAL_VALUES)) {
        assert.equal(snapshot[key], expected);
        assert.equal(counts[key], 1, `expected getter for ${key} to be read once`);
      }

      // Calling snapshotRefreshEnv again on the existing snapshot returns it without re-reading
      const snapshotAgain = snapshotRefreshEnv(snapshot);
      assert.equal(snapshotAgain, snapshot);
      for (const key of Object.keys(ALL_CREDENTIAL_VALUES)) {
        assert.equal(counts[key], 1);
      }

      // Rejects non-plain, inherited, unsafe-key, revoked, throwing-getter, and write-only envs
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      for (const badEnv of [
        null,
        [],
        'env',
        new Map(),
        Object.create({ SUPABASE_URL: OPAQUE_SUPA_URL }),
        Object.defineProperty({}, '__proto__', { value: {}, enumerable: true }),
        proxy,
      ]) {
        assert.throws(
          () => snapshotRefreshEnv(badEnv),
          /Environment (must be a plain object|contains an unsafe property key)/
        );
      }

      const throwingEnv = Object.defineProperty({}, 'SUPABASE_SERVICE_ROLE_KEY', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('DO_NOT_LEAK_GETTER_MSG');
        },
      });
      assert.throws(
        () => snapshotRefreshEnv(throwingEnv),
        err => {
          assert.ok(err instanceof Error);
          assert.match(
            err.message,
            /Environment variable "SUPABASE_SERVICE_ROLE_KEY" could not be read/
          );
          assert.doesNotMatch(err.message, /DO_NOT_LEAK_GETTER_MSG/);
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
        () => snapshotRefreshEnv(writeOnlyEnv),
        /Environment variable "SUPABASE_PUBLISHABLE_KEY" is a write-only accessor/
      );
    });

    it('reads every getter at most once across CLI-style startup + refreshGooglePlaceIds + fatal/partial-apply redaction and forwards frozen null-proto env to clientFactory', async () => {
      const { env, counts } = makeCountingEnv(ALL_CREDENTIAL_VALUES);

      // Simulate CLI startup capturing the snapshot once for both run and .catch() redaction
      const envSnapshot = snapshotRefreshEnv(env);

      let receivedClientEnv: Record<string, string | undefined> | undefined;
      const places = [makePlace('place:hcm:first', ID_A), makePlace('place:hcm:second', ID_B)];
      let updates = 0;

      const allSecretBlob = [
        OPAQUE_GOOGLE_SRV,
        OPAQUE_GOOGLE_API,
        OPAQUE_SUPA_URL,
        OPAQUE_SUPA_URL_NO_SLASH,
        OPAQUE_SUPA_HOST,
        OPAQUE_NEXT_URL,
        OPAQUE_SUPA_SECRET,
        OPAQUE_SUPA_KEY,
        OPAQUE_SUPA_SVC,
        OPAQUE_SUPA_PUB,
        OPAQUE_SUPA_ANON,
      ].join(' ');

      let caught: unknown;
      try {
        await refreshGooglePlaceIds({ apply: true, expect: 2, maxCalls: 10 }, envSnapshot, {
          createClientFn: async clientEnv => {
            receivedClientEnv = clientEnv;
            return makeSupabaseClient({
              onSelect: () => ({ data: places.map(makeDbRow), error: null, status: 200 }),
              onUpdate: targetMasterId => {
                updates += 1;
                if (updates === 2) {
                  throw new Error(`write failed leaking ${allSecretBlob}`);
                }
                return { data: [{ master_id: targetMasterId }], error: null, status: 200 };
              },
            });
          },
          createCheckFn: () => async () => ({ kind: 'moved', id: 'ChIJmovedWave18900000001' }),
          createSearchFn: () => async () => [],
        });
      } catch (err) {
        caught = err;
      }

      // clientFactory received a frozen null-prototype snapshot with resolved DB credentials
      assert.ok(receivedClientEnv !== undefined);
      assert.equal(Object.getPrototypeOf(receivedClientEnv), null);
      assert.equal(Object.isFrozen(receivedClientEnv), true);
      assert.equal(receivedClientEnv.SUPABASE_URL, OPAQUE_SUPA_URL);
      assert.equal(receivedClientEnv.SUPABASE_SECRET_KEY, OPAQUE_SUPA_SECRET);

      // PartialRefreshApplyError and .catch() redaction using envSnapshot redact every credential
      assert.ok(caught instanceof PartialRefreshApplyError);
      const partialAudit = extractPartialApplyAudit(caught, envSnapshot);
      assert.ok(partialAudit !== null);
      const formatted = formatErrorMessage(caught, envSnapshot);

      for (const secret of [
        OPAQUE_GOOGLE_SRV,
        OPAQUE_GOOGLE_API,
        OPAQUE_SUPA_URL,
        OPAQUE_SUPA_URL_NO_SLASH,
        OPAQUE_SUPA_HOST,
        OPAQUE_NEXT_URL,
        OPAQUE_SUPA_SECRET,
        OPAQUE_SUPA_KEY,
        OPAQUE_SUPA_SVC,
        OPAQUE_SUPA_PUB,
        OPAQUE_SUPA_ANON,
      ]) {
        assert.equal(caught.summary.includes(secret), false, `caught.summary leaked ${secret}`);
        assert.equal(
          partialAudit.summary.includes(secret),
          false,
          `partialAudit.summary leaked ${secret}`
        );
        assert.equal(formatted.includes(secret), false, `formatted leaked ${secret}`);
      }

      // Every getter across ALL 9 env vars was called EXACTLY ONCE across startup + run + .catch()
      for (const key of Object.keys(ALL_CREDENTIAL_VALUES)) {
        assert.equal(
          counts[key],
          1,
          `expected getter ${key} to be read exactly once, got ${counts[key]}`
        );
      }
    });

    it('reads getters at most once when passing raw getter env directly to refreshGooglePlaceIds and supports fallback keys', async () => {
      const { env, counts } = makeCountingEnv({
        GOOGLE_PLACES_SERVER_KEY: OPAQUE_GOOGLE_SRV,
        SUPABASE_URL: '   ',
        NEXT_PUBLIC_SUPABASE_URL: OPAQUE_NEXT_URL,
        SUPABASE_KEY: OPAQUE_SUPA_KEY,
        SUPABASE_SERVICE_ROLE_KEY: OPAQUE_SUPA_SVC,
      });

      let seenClientEnv: Record<string, string | undefined> | undefined;
      await assert.rejects(
        refreshGooglePlaceIds({ apply: false, maxCalls: 5 }, env, {
          createClientFn: async clientEnv => {
            seenClientEnv = clientEnv;
            throw new Error(`client failed with ${OPAQUE_SUPA_SVC} and ${OPAQUE_SUPA_KEY}`);
          },
        }),
        err => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes(OPAQUE_SUPA_SVC), false);
          assert.equal(err.message.includes(OPAQUE_SUPA_KEY), false);
          assert.match(err.message, /\[REDACTED\]/);
          return true;
        }
      );

      assert.ok(seenClientEnv !== undefined);
      assert.equal(Object.getPrototypeOf(seenClientEnv), null);
      assert.equal(Object.isFrozen(seenClientEnv), true);
      assert.equal(seenClientEnv.SUPABASE_URL, OPAQUE_NEXT_URL);
      assert.equal(seenClientEnv.SUPABASE_SECRET_KEY, OPAQUE_SUPA_KEY);
      for (const [key, count] of Object.entries(counts)) {
        assert.equal(count, 1, `expected getter ${key} to be read once, got ${count}`);
      }
    });

    it('retains ambient process.env secret masking during custom-env runs without using process.env as config fallback', async () => {
      const ambientSecret = makeOpaque('ambient_', 'proc_', 'secret_', 'w189_', '5555');
      const prevSecret = process.env.SUPABASE_SECRET_KEY;
      process.env.SUPABASE_SECRET_KEY = ambientSecret;
      try {
        const customEnv: NodeJS.ProcessEnv = {
          GOOGLE_PLACES_SERVER_KEY: OPAQUE_GOOGLE_SRV,
          SUPABASE_URL: OPAQUE_SUPA_URL,
          SUPABASE_SECRET_KEY: OPAQUE_SUPA_SECRET,
        };
        const result = await refreshGooglePlaceIds({ apply: false, maxCalls: 5 }, customEnv, {
          createClientFn: async () =>
            makeSupabaseClient({
              onSelect: () => ({
                data: [makeDbRow(makePlace('place:hcm:ambient', ID_A))],
                error: null,
                status: 200,
              }),
            }),
          createCheckFn: () => async () => {
            throw new Error(`boom leaking ${ambientSecret} and ${OPAQUE_SUPA_SECRET}`);
          },
          createSearchFn: () => async () => [],
        });

        assert.equal(result.plan.failed.length, 1);
        const reason = result.plan.failed[0]!.reason;
        const planText = formatRefreshPlan(result.plan);
        assert.equal(
          reason.includes(ambientSecret),
          false,
          `reason leaked ambient secret: ${reason}`
        );
        assert.equal(reason.includes(OPAQUE_SUPA_SECRET), false);
        assert.equal(planText.includes(ambientSecret), false);
        assert.match(reason, /\[REDACTED\]/);
      } finally {
        if (prevSecret === undefined) delete process.env.SUPABASE_SECRET_KEY;
        else process.env.SUPABASE_SECRET_KEY = prevSecret;
      }
    });
  });

  describe('module-relative resolveDotenvPaths and loadDotenv', () => {
    it('resolves package and repo .env paths relative to moduleUrl independent of CWD and follows symlinks', async () => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'refresh-dotenv-w189-'));
      try {
        const jobDir = path.join(tmpRoot, 'apps', 'importer', 'src', 'shopee', 'jobs');
        const linkDir = path.join(tmpRoot, 'elsewhere');
        await mkdir(jobDir, { recursive: true });
        await mkdir(linkDir, { recursive: true });
        const realJob = path.join(jobDir, 'refresh-google-place-ids.ts');
        const linkJob = path.join(linkDir, 'refresh-link.ts');
        await writeFile(realJob, '// test\n', 'utf8');
        await symlink(realJob, linkJob);

        const realPaths = resolveDotenvPaths(pathToFileURL(realJob).href);
        const linkPaths = resolveDotenvPaths(pathToFileURL(linkJob).href);
        assert.equal(realPaths.length, 2);
        assert.ok(realPaths[0]!.endsWith(path.join('apps', 'importer', '.env')));
        assert.ok(realPaths[1]!.endsWith(path.join(path.basename(tmpRoot), '.env')));
        assert.deepEqual(linkPaths, realPaths);

        // loadDotenv forwards explicit module-relative paths (never CWD-relative '../../.env')
        const calls: Array<{ path?: string; quiet?: boolean } | undefined> = [];
        loadDotenv(opts => {
          calls.push(opts);
        }, pathToFileURL(realJob).href);
        assert.deepEqual(calls, [
          { path: realPaths[0], quiet: true },
          { path: realPaths[1], quiet: true },
        ]);
      } finally {
        await rm(tmpRoot, { recursive: true, force: true });
      }

      // Deduplicates when packageEnv and repoEnv collapse to the filesystem root
      const rootPaths = resolveDotenvPaths('file:///a/b/c.ts');
      assert.equal(rootPaths.length, 1);

      // Default invocation (no args) resolves relative to this module
      const defaultPaths = resolveDotenvPaths();
      assert.equal(defaultPaths.length, 2);
      assert.ok(defaultPaths[0]!.endsWith(path.join('apps', 'importer', '.env')));
      assert.ok(defaultPaths[1]!.endsWith(`${path.sep}.env`));

      // Fails closed on invalid moduleUrl inputs
      for (const badUrl of [
        null,
        123,
        '',
        'https://example.com/job.ts',
        'file://%ZZ',
        'file:///tmp/job\n.ts',
        'file:///tmp/job\uD800.ts',
        `file:///${'a'.repeat(5000)}.ts`,
      ]) {
        assert.deepEqual(resolveDotenvPaths(badUrl), []);
      }
    });
  });
});
