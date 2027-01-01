/**
 * DOS/Rate#5905 (Wave 188): harden repair-dead-images env, CLI entry, args,
 * pagination bounds, and linear-time secret redaction.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import type { ImageProbe } from '../image-probe.js';
import {
  MAX_ENV_CREDENTIAL_LENGTH,
  MAX_LISTING_PAGES,
  MAX_PAGES,
  MAX_SLUG_LENGTH,
  createRateSupabaseClientFromEnv,
  formatErrorMessage,
  isDirectExecutionPath,
  loadDotenv,
  parseDeadImageArgs,
  planDeadImageRepairs,
  redactSecrets,
  repairDeadImagesWith,
  resolveDotenvPaths,
  type DeadImageRepairArgs,
} from '../jobs/repair-dead-images.js';
import type { RateSupabaseClient } from '../types.js';

const MODULE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../jobs/repair-dead-images.ts'
);
const MODULE_URL = pathToFileURL(MODULE_PATH).href;
const IMPORTER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeClient(
  handler: (op: {
    op: 'select' | 'update';
    table: string;
    rangeBounds?: readonly [number, number];
    updateValues?: unknown;
  }) => unknown
): RateSupabaseClient {
  const makeBuilder = (
    op: 'select' | 'update',
    table: string,
    updateValues?: unknown
  ): Record<string, unknown> => {
    let eqCount = 0;
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => {
        eqCount += 1;
        if (op === 'update' && eqCount === 2) {
          return Promise.resolve(handler({ op, table, updateValues }));
        }
        return builder;
      },
      order: () => builder,
      range: (from: number, to: number) =>
        Promise.resolve(handler({ op, table, rangeBounds: [from, to] })),
    };
    return builder;
  };
  return {
    from(table: string) {
      return {
        select: () => makeBuilder('select', table),
        update: (values: unknown) => makeBuilder('update', table, values),
      };
    },
  } as unknown as RateSupabaseClient;
}

async function captureLoggerOutput<T>(fn: () => Promise<T>): Promise<{
  result: T;
  stdout: string[];
  stderr: string[];
}> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  process.stdout.write = ((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  console.log = (...args: unknown[]) => {
    stdout.push(args.map(String).join(' '));
  };
  console.warn = (...args: unknown[]) => {
    stderr.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    stderr.push(args.map(String).join(' '));
  };
  try {
    const result = await fn();
    return { result, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

// CI-safe upper bound on synthetic 150k-char / 256 KiB ReDoS inputs: still orders of
// magnitude tighter than quadratic/exponential backtracking while avoiding flaky failures
// under shared runner contention (DOS/Rate#7129).
const LINEAR_TIME_CI_MAX_MS = 1500;

describe('Wave 188: linear-time secret redaction, overlapping spans, escaped quotes, and UTF-16 safety', () => {
  it(`completes linear-time URL-userinfo scanning on 150_000 chars in well under ${LINEAR_TIME_CI_MAX_MS} ms`, () => {
    const longAlpha = 'a'.repeat(150_000);
    const startAlpha = performance.now();
    const outAlpha = redactSecrets(longAlpha);
    const elapsedAlpha = performance.now() - startAlpha;
    assert.ok(
      elapsedAlpha < LINEAR_TIME_CI_MAX_MS,
      `expected < ${LINEAR_TIME_CI_MAX_MS} ms on 150_000 'a' chars, took ${elapsedAlpha.toFixed(2)} ms`
    );
    assert.equal(outAlpha.length, 500);

    const longSchemePrefix = `${'a'.repeat(120_000)}https://admin:topsecret@db.internal/v1`;
    const startPrefix = performance.now();
    const outPrefix = redactSecrets(longSchemePrefix);
    const elapsedPrefix = performance.now() - startPrefix;
    assert.ok(
      elapsedPrefix < LINEAR_TIME_CI_MAX_MS,
      `expected < ${LINEAR_TIME_CI_MAX_MS} ms on long scheme-like prefix, took ${elapsedPrefix.toFixed(2)} ms`
    );
    assert.ok(!outPrefix.includes('topsecret'));

    const repeatedSeps = 'a://'.repeat(30_000);
    const startSeps = performance.now();
    redactSecrets(repeatedSeps);
    const elapsedSeps = performance.now() - startSeps;
    assert.ok(
      elapsedSeps < LINEAR_TIME_CI_MAX_MS,
      `expected < ${LINEAR_TIME_CI_MAX_MS} ms on repeated 'a://', took ${elapsedSeps.toFixed(2)} ms`
    );
  });

  it('redacts URL userinfo (user:pass, user-only, password with @) without false positives on neighbor emails', () => {
    assert.equal(
      redactSecrets('connect https://alice:s3cr3t@db.example.com:5432/prod?apikey=mykey999'),
      'connect https://[REDACTED]:[REDACTED]@db.example.com:5432/prod?apikey=[REDACTED]'
    );
    assert.equal(
      redactSecrets('connect https://alice:p@ss:w0rd@db.example.com/rest/v1'),
      'connect https://[REDACTED]:[REDACTED]@db.example.com/rest/v1'
    );
    assert.equal(
      redactSecrets('connect postgres://tokenonly@db.example.com/prod'),
      'connect postgres://[REDACTED]@db.example.com/prod'
    );
    assert.equal(
      redactSecrets('{"url":"https://db.example.com","email":"alice@example.com"}'),
      '{"url":"https://db.example.com","email":"alice@example.com"}'
    );

    // RFC 3986 sub-delim punctuation in userinfo must still be redacted.
    const rfcSubDelims = redactSecrets("connect https://user,a:p;a(s)s'1@db.example.com/path");
    assert.equal(rfcSubDelims, 'connect https://[REDACTED]:[REDACTED]@db.example.com/path');
    assert.ok(!rfcSubDelims.includes('user,a'));
    assert.ok(!rfcSubDelims.includes("p;a(s)s'1"));

    // Partially redacted userinfo ([REDACTED] after candidate secret replacement) must still redact the remaining password.
    const partialRedacted = redactSecrets(
      'connect https://known-user:private-pass@db.example.com/path',
      ['known-user']
    );
    assert.equal(partialRedacted, 'connect https://[REDACTED]:[REDACTED]@db.example.com/path');
    assert.ok(!partialRedacted.includes('known-user'));
    assert.ok(!partialRedacted.includes('private-pass'));

    // Chained URLs without path separators between them must still redact the second URL's userinfo.
    for (const chained of [
      'http://proxy:8080:https://admin:secret123@db.internal/v1',
      '[http://a][https://admin:secret123@db.internal/v1]',
      'http://u1:p1@b:https://admin:secret123@db.internal/v1',
      'http://foo|https://admin:secret123@db.internal/v1',
    ]) {
      const redacted = redactSecrets(chained);
      assert.ok(!redacted.includes('secret123'), `leaked secret in: ${redacted}`);
      assert.ok(!redacted.includes('p1@'), `leaked first secret in: ${redacted}`);
      assert.ok(redacted.includes('[REDACTED]:[REDACTED]@db.internal/v1'));
    }
  });

  it('merges overlapping and self-overlapping secret spans so no partial secret tail leaks', () => {
    const overlap = redactSecrets('failed with secret-alpha-123-omega in payload', [
      'secret-alpha-123',
      'alpha-123-omega',
    ]);
    assert.equal(overlap, 'failed with [REDACTED] in payload');
    assert.ok(!overlap.includes('secret-'));
    assert.ok(!overlap.includes('omega'));

    const selfOverlap = redactSecrets('leak abababab end', ['ababab']);
    assert.equal(selfOverlap, 'leak [REDACTED] end');

    const adjacent = redactSecrets('pair secretOne111secretTwo222 ok', [
      'secretOne111',
      'secretTwo222',
    ]);
    assert.equal(adjacent, 'pair [REDACTED] ok');
  });

  it(`scans 16 periodic 4 KiB candidate secrets over 256 KiB in < ${LINEAR_TIME_CI_MAX_MS} ms using KMP (#5927)`, () => {
    const haystack = 'a'.repeat(256 * 1024);
    const periodicCandidates = Array.from({ length: 16 }, (_, idx) => 'a'.repeat(4096 - idx));
    const start = performance.now();
    const redacted = redactSecrets(haystack, periodicCandidates);
    const elapsed = performance.now() - start;
    assert.ok(
      elapsed < LINEAR_TIME_CI_MAX_MS,
      `expected KMP candidate scan < ${LINEAR_TIME_CI_MAX_MS} ms on 16x4KiB periodic candidates over 256 KiB, took ${elapsed.toFixed(2)} ms`
    );
    assert.equal(redacted, '[REDACTED]');
  });

  it('redacts key=scheme credential pairs without leaving token behind (#5927)', () => {
    for (const sample of [
      'api_key=Basic fakeToken123',
      'apikey=Bearer fakeToken123',
      'authorization=Bearer fakeToken123',
      'authorization: Basic fakeToken123',
      'token=Bearer fakeToken123',
      'secret=Basic "fakeToken123\\',
    ]) {
      const redacted = redactSecrets(sample);
      assert.ok(!redacted.includes('fakeToken123'), `leaked token in: ${redacted}`);
      assert.ok(redacted.includes('[REDACTED]'), `missing [REDACTED] in: ${redacted}`);
    }
  });

  it('redacts escaped-quote secrets (double, single, JSON-in-JSON, escaped trailing backslash, authorization, Bearer)', () => {
    const dq = redactSecrets('err apikey="my\\"secret\\"tail" ok=1');
    assert.equal(dq, 'err apikey=[REDACTED] ok=1');
    assert.ok(!dq.includes('secret'));
    assert.ok(!dq.includes('tail'));

    const sq = redactSecrets("err password='my\\'secret\\'tail' ok=1");
    assert.equal(sq, 'err password=[REDACTED] ok=1');
    assert.ok(!sq.includes('tail'));

    const jsonInJson = redactSecrets('{\\"apikey\\":\\"foo\\\\\\"bar_secret\\",\\"ok\\":1}');
    assert.ok(!jsonInJson.includes('foo'));
    assert.ok(!jsonInJson.includes('bar_secret'));
    assert.ok(jsonInJson.includes('[REDACTED]'));
    assert.ok(jsonInJson.includes('ok'));

    const escapedSlash = redactSecrets('apikey="secret\\\\" next=visible');
    assert.equal(escapedSlash, 'apikey=[REDACTED] next=visible');

    const authEscaped = redactSecrets('{"authorization":"Bearer my\\"jwt\\"tail","status":401}');
    assert.equal(authEscaped, '{"authorization":[REDACTED],"status":401}');
    assert.ok(!authEscaped.includes('jwt'));
    assert.ok(!authEscaped.includes('tail'));

    const bearerEscaped = redactSecrets('header Bearer "tok\\"hidden\\"end" failed');
    assert.equal(bearerEscaped, 'header Bearer [REDACTED] failed');
    assert.ok(!bearerEscaped.includes('hidden'));

    const unterminated = redactSecrets('secret="unterminated\\"leak123');
    assert.equal(unterminated, 'secret=[REDACTED]');
    assert.ok(!unterminated.includes('leak123'));

    // Truncated escaped-quote secrets wrapped inside an outer JSON/quoted string must not leak.
    for (const wrapped of [
      '{"error":"apikey=\\"super_secret_123"}',
      '{"error":"apikey=\\"foo\\\\"}',
      '{"err":"Bearer \\"tok_secret_123"}',
      '{"err":"authorization=\\"raw_auth_secret_123"}',
      "{'err':'apikey=\\'my_secret_123'}",
      'password="top_secret_123\\',
      "password='top_secret_123\\",
      'Bearer "top_secret_123\\',
      'Bearer \\"top_secret_123\\\\',
      '{\\"password\\":\\"secret\\\\\\nvalue\\"}',
      '{\\"password\\":\\"top_secret_123\\\\',
    ]) {
      const redacted = redactSecrets(wrapped);
      assert.ok(!redacted.includes('super_secret_123'), `leaked in: ${redacted}`);
      assert.ok(!redacted.includes('tok_secret_123'), `leaked in: ${redacted}`);
      assert.ok(!redacted.includes('raw_auth_secret_123'), `leaked in: ${redacted}`);
      assert.ok(!redacted.includes('my_secret_123'), `leaked in: ${redacted}`);
      assert.ok(!redacted.includes('top_secret_123'), `leaked in: ${redacted}`);
      assert.ok(!redacted.includes('secret'), `leaked in: ${redacted}`);
      assert.ok(!redacted.includes('value'), `leaked in: ${redacted}`);
      assert.ok(!redacted.includes('foo'), `leaked in: ${redacted}`);
      assert.ok(redacted.includes('[REDACTED]'), `missing [REDACTED] in: ${redacted}`);
    }
  });

  it('handles > 256 KiB truncation boundaries without leaking straddling secrets', () => {
    const straddleSecret = 'straddle-secret-value-998877';
    const oversized = `${'a'.repeat(256 * 1024 - 10)} ${straddleSecret} trailing`;
    const redacted = redactSecrets(oversized, [straddleSecret]);
    assert.ok(!redacted.includes('straddle-secret'));
    assert.ok(!redacted.includes('998877'));
    assert.ok(redacted.length <= 500);
  });

  it('strips lone surrogates, preserves valid astral pairs, and truncates UTF-16-safely', () => {
    const cleaned = redactSecrets('bad \uD800 mid \uDC00 emoji \uD83D\uDE00 ok');
    assert.equal(hasLoneSurrogate(cleaned), false);
    assert.ok(cleaned.includes('\uD83D\uDE00'));

    const atBoundary = `${'a'.repeat(499)}\uD83D\uDE00tail`;
    const truncated = redactSecrets(atBoundary);
    assert.equal(truncated.length, 499);
    assert.equal(hasLoneSurrogate(truncated), false);

    const formatted = formatErrorMessage(new Error('boom with my-custom-env-secret-999'), {
      SUPABASE_SECRET_KEY: 'my-custom-env-secret-999',
    });
    assert.equal(formatted, 'boom with [REDACTED]');

    // Preserves `(N written before it)` recovery suffix even when error detail exceeds 500 chars (#5927).
    const longPartialErr = new Error(
      `Updating long-slug failed: ${'e'.repeat(900)} (42 written before it)`
    );
    const formattedPartial = formatErrorMessage(longPartialErr, {});
    assert.ok(formattedPartial.length <= 500);
    assert.ok(formattedPartial.endsWith('(42 written before it)'));
  });

  it('preserves partial-write recovery count under 500 chars when a later master update fails with a long slug and DB error (#5927)', async () => {
    const deadUrl = 'https://dead.example/x.png';
    const liveUrl = 'https://live.example/y.png';
    let updateCalls = 0;
    const longSlug = 's'.repeat(500);
    const longDbErr = `db detail ${'x'.repeat(600)}`;
    const client = makeClient(op => {
      if (op.op === 'update') {
        updateCalls += 1;
        if (updateCalls === 1) {
          return { data: [{ id: 'm1' }], error: null, status: 200 };
        }
        return { data: null, error: { message: longDbErr }, status: 500 };
      }
      if (op.table === 'master_products') {
        return {
          data: [
            { id: 'm1', slug: 'first-master', images: [deadUrl, liveUrl], thumbnail: deadUrl },
            { id: 'm2', slug: longSlug, images: [deadUrl, liveUrl], thumbnail: deadUrl },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });

    await assert.rejects(
      () =>
        repairDeadImagesWith(client, { apply: true, expect: 2 }, async url =>
          url === deadUrl ? 'dead' : 'ok'
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.length <= 500, `expected <= 500 chars, got ${err.message.length}`);
        assert.ok(err.message.endsWith('(1 written before it)'));
        const fatalFormatted = formatErrorMessage(err, {});
        assert.ok(fatalFormatted.length <= 500);
        assert.ok(fatalFormatted.endsWith('(1 written before it)'));
        return true;
      }
    );
  });

  it('redacts secrets in PostgREST error messages across reads and writes', async () => {
    const prevKey = process.env.SUPABASE_SECRET_KEY;
    process.env.SUPABASE_SECRET_KEY = 'env-secret-postgrest-98765';
    try {
      const readErrClient = makeClient(() => ({
        data: null,
        error: {
          message:
            'db failed https://user:pass@pg.internal/db Bearer tok_secret_123 env-secret-postgrest-98765 \uD800',
        },
      }));
      await assert.rejects(
        () => planDeadImageRepairs(readErrClient, async () => 'ok'),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(!err.message.includes('user:pass'));
          assert.ok(!err.message.includes('tok_secret_123'));
          assert.ok(!err.message.includes('env-secret-postgrest-98765'));
          assert.equal(hasLoneSurrogate(err.message), false);
          assert.ok(err.message.includes('[REDACTED]'));
          return true;
        }
      );

      const writeErrClient = makeClient(op => {
        if (op.op === 'update') {
          return {
            data: null,
            error: { details: 'apikey="write\\"secret\\"val" sb_secret_abc12345' },
          };
        }
        if (op.table === 'master_products') {
          return {
            data: [
              {
                id: 'm1',
                slug: 'master-1',
                images: ['https://dead.example/a.png', 'https://live.example/b.png'],
                thumbnail: 'https://dead.example/a.png',
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });
      await assert.rejects(
        () =>
          repairDeadImagesWith(writeErrClient, { apply: true, expect: 1 }, async url =>
            url.includes('dead') ? 'dead' : 'ok'
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(!err.message.includes('sb_secret_abc12345'));
          assert.ok(!err.message.includes('write\\"secret'));
          assert.ok(err.message.includes('[REDACTED]'));
          return true;
        }
      );
    } finally {
      if (prevKey === undefined) delete process.env.SUPABASE_SECRET_KEY;
      else process.env.SUPABASE_SECRET_KEY = prevKey;
    }
  });

  it('redacts secrets in logged d.url, d.reason, and r.plan.thumbnail while preserving DB write payload', async () => {
    const deadSecretUrl = 'https://cdnuser:deadpass@cdn.example/dead.png?token=deadtoken123';
    const liveSecretUrl = 'https://cdnuser:livepass@cdn.example/live.png?apikey=livekey123';
    let writtenPayload: unknown;
    const client = makeClient(op => {
      if (op.op === 'update') {
        writtenPayload = op.updateValues;
        return { data: [{ id: 'm1' }], error: null, status: 200 };
      }
      if (op.table === 'master_products') {
        return {
          data: [
            {
              id: 'm1',
              slug: 'secret-url-master',
              model_key: 'brand:secret:1',
              images: [deadSecretUrl, liveSecretUrl],
              thumbnail: deadSecretUrl,
            },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });

    const probe: ImageProbe = async url =>
      url === deadSecretUrl
        ? { verdict: 'dead', reason: 'http 404 Bearer leak_\u200Breason_tok_123' }
        : 'ok';

    const { result, stdout, stderr } = await captureLoggerOutput(() =>
      repairDeadImagesWith(client, { apply: true, expect: 1 }, probe)
    );
    assert.equal(result.written, 1);
    assert.deepEqual(writtenPayload, { images: [liveSecretUrl], thumbnail: liveSecretUrl });

    const combinedLogs = [...stdout, ...stderr].join('\n');
    assert.ok(combinedLogs.includes('images.replace'));
    assert.ok(combinedLogs.includes('images.dead'));
    assert.ok(!combinedLogs.includes('deadpass'));
    assert.ok(!combinedLogs.includes('deadtoken123'));
    assert.ok(!combinedLogs.includes('livepass'));
    assert.ok(!combinedLogs.includes('livekey123'));
    assert.ok(!combinedLogs.includes('leak_reason_tok_123'));
    assert.ok(!combinedLogs.includes('reason_tok_123'));
    assert.ok(combinedLogs.includes('[REDACTED]'));
  });
});

describe('Wave 188: createRateSupabaseClientFromEnv strict env validation and error redaction', () => {
  it('rejects non-plain env objects, unsafe own keys, throwing getters, and write-only accessors', async () => {
    for (const badEnv of [
      null,
      [],
      new Date(),
      new Map(),
      Object.defineProperty({}, '__proto__', { value: {}, enumerable: true }),
      { constructor: 'bad' },
      { prototype: 'bad' },
      new Proxy(
        {},
        {
          ownKeys() {
            throw new Error('ownKeys exploded');
          },
        }
      ),
    ]) {
      await assert.rejects(
        () => createRateSupabaseClientFromEnv(badEnv as Record<string, string | undefined>),
        /plain object/
      );
    }

    const throwingUrlEnv: Record<string, string | undefined> = {
      NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SECRET_KEY: 'test-key-aaaaaaaa',
    };
    Object.defineProperty(throwingUrlEnv, 'SUPABASE_URL', {
      enumerable: true,
      get() {
        throw new Error('url getter exploded');
      },
    });
    await assert.rejects(
      () => createRateSupabaseClientFromEnv(throwingUrlEnv),
      /Environment variable "SUPABASE_URL" could not be read/
    );

    const writeOnlyKeyEnv: Record<string, string | undefined> = {
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_KEY: 'sb_secret_fallback_1234',
    };
    Object.defineProperty(writeOnlyKeyEnv, 'SUPABASE_SECRET_KEY', {
      enumerable: true,
      set() {
        // write-only
      },
    });
    await assert.rejects(
      () => createRateSupabaseClientFromEnv(writeOnlyKeyEnv),
      /Environment variable "SUPABASE_SECRET_KEY" is a write-only accessor/
    );
  });

  it('rejects lone surrogates, control chars, whitespace, non-ASCII keys, and > MAX_ENV_CREDENTIAL_LENGTH', async () => {
    assert.equal(MAX_ENV_CREDENTIAL_LENGTH, 4096);
    const validKey = 'test-key-aaaaaaaa';
    const validUrl = 'https://example.supabase.co';

    for (const badUrl of [
      `https://example.supabase.co/\uD800`,
      `https://example.supabase.co/\u0000`,
      `https://example.supabase.co/has space`,
      `https://example.supabase.co/${'a'.repeat(MAX_ENV_CREDENTIAL_LENGTH)}`,
      123 as unknown as string,
    ]) {
      await assert.rejects(
        () =>
          createRateSupabaseClientFromEnv({
            SUPABASE_URL: badUrl,
            SUPABASE_SECRET_KEY: validKey,
          }),
        /Environment variable "SUPABASE_URL"/
      );
    }

    for (const badKey of [
      `sb_secret_\uD800`,
      `sb_secret_\nline`,
      `sb_secret_has space`,
      `sb_secret_nonascii_\u00e9`,
      'k'.repeat(MAX_ENV_CREDENTIAL_LENGTH + 1),
      456 as unknown as string,
    ]) {
      await assert.rejects(
        () =>
          createRateSupabaseClientFromEnv({
            SUPABASE_URL: validUrl,
            SUPABASE_SECRET_KEY: badKey,
          }),
        /Environment variable "SUPABASE_SECRET_KEY"/
      );
    }
  });

  it('wraps and redacts resolveTargetFn and createClientFn errors and succeeds on null-proto env', async () => {
    const opaqueSecret = 'opaque-custom-secret-778899';
    await assert.rejects(
      () =>
        createRateSupabaseClientFromEnv(
          {
            SUPABASE_URL: 'https://user:urlpass@example.supabase.co',
            SUPABASE_SECRET_KEY: opaqueSecret,
          },
          {
            resolveTargetFn: () => {
              throw new Error(
                `bad target https://user:urlpass@example.supabase.co key=${opaqueSecret}`
              );
            },
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes('urlpass'));
        assert.ok(!err.message.includes(opaqueSecret));
        assert.ok(err.message.includes('[REDACTED]'));
        return true;
      }
    );

    await assert.rejects(
      () =>
        createRateSupabaseClientFromEnv(
          {
            SUPABASE_URL: 'https://example.supabase.co',
            SUPABASE_SECRET_KEY: opaqueSecret,
          },
          {
            resolveTargetFn: () => ({
              url: 'https://example.supabase.co',
              host: 'example.supabase.co',
            }),
            createClientFn: () => {
              throw new Error(`client init failed with ${opaqueSecret}`);
            },
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes(opaqueSecret));
        assert.match(err.message, /Failed to initialize Supabase client: .*\[REDACTED\]/);
        return true;
      }
    );

    const nullEnv = Object.assign(Object.create(null) as Record<string, string>, {
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SECRET_KEY: opaqueSecret,
    });

    await assert.rejects(
      () => createRateSupabaseClientFromEnv(nullEnv, null as never),
      /options must be a plain object/
    );

    await assert.rejects(
      () =>
        createRateSupabaseClientFromEnv(nullEnv, {
          resolveTargetFn: () => ({
            url: ' https://example.supabase.co ',
            host: 'example.supabase.co',
          }),
        }),
      /Missing or malformed SUPABASE_URL/
    );

    await assert.rejects(
      () =>
        createRateSupabaseClientFromEnv(nullEnv, {
          resolveTargetFn: () => ({
            url: 'https://example.supabase.co',
            host: 'example.supabase.co',
          }),
          createClientFn: (() => ({
            schema: () => {
              throw new Error(`scope failed for ${opaqueSecret}`);
            },
          })) as unknown as typeof import('@supabase/supabase-js').createClient,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes(opaqueSecret));
        assert.match(err.message, /Failed to scope Supabase client: .*\[REDACTED\]/);
        return true;
      }
    );

    const fakeRateClient = { from: () => ({}) } as unknown as RateSupabaseClient;
    const created = await createRateSupabaseClientFromEnv(nullEnv, {
      resolveTargetFn: () => ({ url: 'https://example.supabase.co', host: 'example.supabase.co' }),
      createClientFn: (() => ({
        schema: (name: string) => {
          assert.equal(name, 'rate');
          return fakeRateClient;
        },
      })) as unknown as typeof import('@supabase/supabase-js').createClient,
    });
    assert.equal(created, fakeRateClient);
  });
});

describe('Wave 188: isDirectExecutionPath, module-relative dotenv loading, and CLI fatal behavior', () => {
  it('matches real paths, relative paths, symlinks, and virtual fallback paths, and safely rejects NUL/invalid paths', () => {
    assert.equal(isDirectExecutionPath(MODULE_PATH, MODULE_URL), true);
    assert.equal(
      isDirectExecutionPath(path.relative(process.cwd(), MODULE_PATH), MODULE_URL),
      true
    );
    assert.equal(
      isDirectExecutionPath('/no/such/virtual/job.ts', 'file:///no/such/virtual/job.ts'),
      true
    );
    assert.equal(
      isDirectExecutionPath('/no/such/virtual/other.ts', 'file:///no/such/virtual/job.ts'),
      false
    );

    const tempDir = mkdtempSync(path.join(tmpdir(), 'rate-5905-'));
    try {
      const realTarget = path.join(tempDir, 'target.ts');
      const linkPath = path.join(tempDir, 'link.ts');
      writeFileSync(realTarget, '// target\n', 'utf8');
      symlinkSync(realTarget, linkPath);
      assert.equal(isDirectExecutionPath(linkPath, pathToFileURL(realTarget).href), true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    for (const [entryArg, modUrl] of [
      ['/tmp/bad\u0000path.ts', MODULE_URL],
      ['/tmp/bad\uD800path.ts', MODULE_URL],
      ['', MODULE_URL],
      [null, MODULE_URL],
      [undefined, MODULE_URL],
      ['x'.repeat(1025), MODULE_URL],
      [MODULE_PATH, 'https://example.com/job.ts'],
      [MODULE_PATH, 'file:///tmp/bad\u0000.ts'],
      [MODULE_PATH, 'file://%ZZinvalid'],
      [MODULE_PATH, null],
    ] as const) {
      assert.doesNotThrow(() => {
        assert.equal(isDirectExecutionPath(entryArg, modUrl), false);
      });
    }
  });

  it('resolves package and repo .env paths relative to import.meta.url regardless of CWD', () => {
    const paths = resolveDotenvPaths(MODULE_URL);
    assert.equal(paths.length, 2);
    assert.equal(paths[0], path.resolve(IMPORTER_ROOT, '.env'));
    assert.equal(paths[1], path.resolve(IMPORTER_ROOT, '..', '..', '.env'));

    const loaded: string[] = [];
    loadDotenv(opts => {
      if (opts?.path) loaded.push(opts.path);
      if (loaded.length === 1) throw new Error('first dotenv unreadable');
    }, MODULE_URL);
    assert.deepEqual(loaded, [...paths]);

    assert.deepEqual(resolveDotenvPaths('https://not-a-file.invalid'), []);
    assert.deepEqual(resolveDotenvPaths('file:///tmp/bad\u0000.ts'), []);
  });

  it('does not throw at import time when process.argv[1] has a NUL byte and redacts secrets on CLI fatal exit', () => {
    const tsxBin = path.resolve(IMPORTER_ROOT, 'node_modules/.bin/tsx');
    const importOut = execFileSync(
      tsxBin,
      [
        '-e',
        `process.argv[1] = '/tmp/bad\\u0000entry.ts'; import(${JSON.stringify(MODULE_URL)}).then(() => console.log('IMPORT_OK'));`,
      ],
      { cwd: IMPORTER_ROOT, encoding: 'utf8' }
    );
    assert.ok(importOut.includes('IMPORT_OK'));

    let exitStatus = 0;
    let combinedFatal = '';
    try {
      execFileSync(
        tsxBin,
        [MODULE_PATH, '--bad=https://cliuser:clipass@host.internal?token=clitok999'],
        {
          cwd: IMPORTER_ROOT,
          encoding: 'utf8',
          env: {
            ...process.env,
            SUPABASE_SECRET_KEY: 'cli-fatal-secret-123456',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      exitStatus = e.status ?? 0;
      combinedFatal = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
    }
    assert.equal(exitStatus, 1);
    assert.ok(combinedFatal.includes('images.fatal'));
    assert.ok(!combinedFatal.includes('clipass'));
    assert.ok(!combinedFatal.includes('clitok999'));
    assert.ok(!combinedFatal.includes('cli-fatal-secret-123456'));
    assert.ok(combinedFatal.includes('[REDACTED]'));
  });
});

describe('Wave 188: lone-surrogate rejection, bounded CLI echoes, args.only guard, -0 expect, and MAX_PAGES', () => {
  it('rejects lone surrogates in parseDeadImageArgs and bounds/sanitizes echoed invalid CLI args', () => {
    assert.throws(() => parseDeadImageArgs(['--apply\uD800']), /invalid characters/);
    assert.throws(() => parseDeadImageArgs(['--only', 'brand:\uDC00']), /invalid characters/);
    assert.throws(() => parseDeadImageArgs(['--expect', '1\uD800']), /invalid characters/);

    const hugeUnknown = `--${'z'.repeat(10_000)}`;
    assert.throws(
      () => parseDeadImageArgs([hugeUnknown]),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.startsWith('Unknown argument '));
        assert.ok(err.message.length < 200, `expected bounded echo, got len ${err.message.length}`);
        assert.ok(err.message.includes('...'));
        return true;
      }
    );

    assert.throws(
      () => parseDeadImageArgs(['--secret-flag=https://u:p@host.invalid?apikey=secret999']),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes('u:p@'));
        assert.ok(!err.message.includes('secret999'));
        assert.ok(err.message.includes('[REDACTED]'));
        return true;
      }
    );

    // Invisible format characters (\p{Cf}) must be stripped without splitting URLs or tokens.
    assert.throws(
      () => parseDeadImageArgs(['--bad=https://user:pa\u200Bss@host.internal']),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes('pa'));
        assert.ok(!err.message.includes('ss@'));
        assert.ok(err.message.includes('[REDACTED]:[REDACTED]@host.internal'));
        return true;
      }
    );
    assert.throws(
      () => parseDeadImageArgs(['--bad=apikey=my\u200Bsecret999']),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes('secret999'));
        assert.ok(err.message.includes('apikey=[REDACTED]'));
        return true;
      }
    );

    const hugeExpect = '9'.repeat(5000);
    assert.throws(
      () => parseDeadImageArgs(['--expect', hugeExpect]),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes('--expect must be a safe whole number'));
        assert.ok(err.message.length < 220);
        return true;
      }
    );
  });

  it('rejects lone surrogates in id, images, slug (bounded to 500 chars), and rawThumb', async () => {
    const deadUrl = 'https://dead.example/x.png';
    const liveUrl = 'https://live.example/y.png';
    const longSlugWithEmojiAtBoundary = `${'s'.repeat(MAX_SLUG_LENGTH - 1)}\uD83D\uDE00tail`;

    const client = makeClient(op => {
      if (op.table === 'master_products') {
        return {
          data: [
            {
              id: 'bad-\uD800-id',
              slug: 'skipped-id',
              images: [deadUrl],
              thumbnail: deadUrl,
            },
            {
              id: 'm-lone-slug-and-thumb',
              slug: 'bad-\uDC00-slug',
              images: ['https://bad.example/\uD800.png', deadUrl, liveUrl],
              thumbnail: 'https://bad.example/\uD800-thumb.png',
            },
            {
              id: 'm-long-slug',
              slug: longSlugWithEmojiAtBoundary,
              images: [deadUrl, liveUrl],
              thumbnail: deadUrl,
            },
          ],
          error: null,
        };
      }
      return {
        data: [{ images: ['https://bad.example/\uDC00.png', liveUrl] }],
        error: null,
      };
    });

    const plan = await planDeadImageRepairs(client, async url => (url === deadUrl ? 'dead' : 'ok'));
    assert.equal(plan.scanned, 2);
    assert.equal(plan.replace.length, 2);

    const first = plan.replace.find(r => r.id === 'm-lone-slug-and-thumb');
    assert.ok(first);
    assert.equal(first.slug, '');
    assert.deepEqual(first.plan.images, [liveUrl]);
    assert.equal(first.plan.thumbnail, liveUrl);

    const second = plan.replace.find(r => r.id === 'm-long-slug');
    assert.ok(second);
    assert.equal(second.slug.length, MAX_SLUG_LENGTH - 1);
    assert.equal(hasLoneSurrogate(second.slug), false);
  });

  it('guards args.only throwing/write-only getters and normalizes -0 on args.expect', async () => {
    const client = makeClient(() => ({ data: [], error: null }));

    const throwingOnlyArgs = { apply: false } as DeadImageRepairArgs;
    Object.defineProperty(throwingOnlyArgs, 'only', {
      enumerable: true,
      get() {
        throw new Error('only getter exploded');
      },
    });
    await assert.rejects(
      () => repairDeadImagesWith(client, throwingOnlyArgs, async () => 'ok'),
      /repairDeadImagesWith could not read args\.only/
    );

    const writeOnlyArgs = { apply: false } as DeadImageRepairArgs;
    Object.defineProperty(writeOnlyArgs, 'only', {
      enumerable: true,
      set() {
        // write-only
      },
    });
    await assert.rejects(
      () => repairDeadImagesWith(client, writeOnlyArgs, async () => 'ok'),
      /repairDeadImagesWith could not read args\.only/
    );

    await assert.rejects(
      () =>
        repairDeadImagesWith(client, { apply: false, only: ['brand:\uD800'] }, async () => 'ok'),
      /--only needs a comma-separated list of model_keys/
    );

    const { result, stdout } = await captureLoggerOutput(() =>
      repairDeadImagesWith(client, { apply: false, expect: -0 }, async () => 'ok')
    );
    assert.equal(result.written, 0);
    const planLine = stdout.find(line => line.includes('"images.plan"'));
    assert.ok(planLine);
    const parsed = JSON.parse(planLine) as { meta?: { expect?: number } };
    assert.equal(Object.is(parsed.meta?.expect, 0), true);
    assert.equal(Object.is(parsed.meta?.expect, -0), false);
  });

  it('enforces explicit MAX_PAGES bounds in readAll and listing pagination', async () => {
    assert.equal(MAX_PAGES, 2001);
    assert.equal(MAX_LISTING_PAGES, 20_001);

    const fullMasterPage = Array.from({ length: 1000 }, (_, i) => ({
      id: `m-${i}`,
      slug: `slug-${i}`,
      images: ['https://live.example/a.png'],
      thumbnail: 'https://live.example/a.png',
    }));
    let masterPagesRead = 0;
    const infiniteMasters = makeClient(() => {
      masterPagesRead += 1;
      return { data: fullMasterPage, error: null };
    });
    await assert.rejects(
      () => planDeadImageRepairs(infiniteMasters, async () => 'ok', undefined, { maxPages: 2 }),
      /Failed to read master_products: exceeded maximum page limit \(2\)/
    );
    assert.equal(masterPagesRead, 2);

    const deadUrl = 'https://dead.example/x.png';
    const fullListingPage = Array.from({ length: 100 }, () => ({ images: [deadUrl] }));
    let listingPagesRead = 0;
    const infiniteListings = makeClient(op => {
      if (op.table === 'master_products') {
        return {
          data: [{ id: 'm1', slug: 's1', images: [deadUrl], thumbnail: deadUrl }],
          error: null,
        };
      }
      listingPagesRead += 1;
      return { data: fullListingPage, error: null };
    });
    await assert.rejects(
      () =>
        planDeadImageRepairs(infiniteListings, async () => 'dead', undefined, {
          maxListingPages: 2,
        }),
      /Failed to read listings of s1: exceeded maximum page limit \(2\)/
    );
    assert.equal(listingPagesRead, 2);

    // Invalid pagination options fail closed.
    for (const badOpt of [
      null,
      { maxPages: 0 },
      { maxPages: -0 },
      { maxListingPages: -1 },
      { maxPages: 1.5 },
      (() => {
        const o: Record<string, unknown> = {};
        Object.defineProperty(o, 'maxPages', {
          enumerable: true,
          get() {
            throw new Error('boom');
          },
        });
        return o;
      })(),
    ]) {
      await assert.rejects(
        () => planDeadImageRepairs(infiniteMasters, async () => 'ok', undefined, badOpt as never),
        /planDeadImageRepairs/
      );
    }
  });
});
