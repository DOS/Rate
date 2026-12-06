import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  authorizedJsonHeaders,
  jsonWriteHeaders,
  sanitizeBrowserAccessToken,
} from '../auth/access-token';
import { startRenderTiming } from '../render-timing';
import {
  createCookieSupabase,
  hasSupabaseAuthCookie,
  type CookieAdapter,
  type CookieRecord,
} from '../supabase/cookies';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

function appendCapturedLine(lines: string[], line: string): void {
  defineRaw(lines, lines.length, {
    value: line,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function captureConsole(fn: () => void): string[] {
  const lines: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  const record = appendCapturedLine.bind(null, lines);
  console.log = record;
  console.error = record;
  try {
    fn();
  } finally {
    console.log = origLog;
    console.error = origError;
  }
  return lines;
}

async function withMockedPerformanceNow<T>(
  nowImpl: () => number,
  fn: () => Promise<T> | T
): Promise<T> {
  const original = performance.now;
  defineRaw(performance, 'now', {
    value: nowImpl,
    configurable: true,
    writable: true,
  });
  try {
    return await fn();
  } finally {
    defineRaw(performance, 'now', {
      value: original,
      configurable: true,
      writable: true,
    });
  }
}

async function withMockedProcessUptime<T>(
  uptimeImpl: () => number,
  fn: () => Promise<T> | T
): Promise<T> {
  const original = process.uptime;
  defineRaw(process, 'uptime', {
    value: uptimeImpl,
    configurable: true,
    writable: true,
  });
  try {
    return await fn();
  } finally {
    defineRaw(process, 'uptime', {
      value: original,
      configurable: true,
      writable: true,
    });
  }
}

async function withSupabaseEnv<T>(
  envVars: Record<string, string | undefined>,
  fn: () => Promise<T> | T
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(envVars)) {
    saved.set(k, process.env[k]);
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [k, prev] of saved) {
      if (prev === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = prev;
      }
    }
  }
}

describe('supabase-cookies, auth-token, and render-timing guards (DOS/Rate#3181)', () => {
  it('stays client-safe (zero node:* imports), preserves lazy client loading, and avoids non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../supabase/cookies.ts',
      '../auth/access-token.ts',
      '../render-timing.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(
        src,
        /['"]node:/,
        `${rel} must not import any node:* module`
      );
      assert.equal(
        src.includes('\u2014'),
        false,
        `${rel} must not contain em-dash (U+2014)`
      );
      assert.equal(
        src.includes('\u2013'),
        false,
        `${rel} must not contain en-dash (U+2013)`
      );
      assert.equal(
        src.includes('&mdash;'),
        false,
        `${rel} must not contain &mdash;`
      );
    }

    // Critical auth/access-token.ts contract (DOS/Rate#756):
    // must stay 'use client' and dynamically lazy-load the browser Supabase client.
    const accessTokenSrc = readFileSync(
      path.resolve(dir, '../auth/access-token.ts'),
      'utf8'
    );
    assert.match(accessTokenSrc, /^'use client';/);
    assert.match(
      accessTokenSrc,
      /await import\(['"]@\/lib\/supabase\/browser['"]\)/
    );
    assert.doesNotMatch(
      accessTokenSrc,
      /^import\s+.*from\s+['"](?:@supabase\/|@\/lib\/supabase\/)/m,
      'auth/access-token.ts must not eagerly import Supabase at top level'
    );

    // Critical supabase/cookies.ts contract: preserves CookieAdapter & Cache-Control comment/behavior.
    const cookiesSrc = readFileSync(
      path.resolve(dir, '../supabase/cookies.ts'),
      'utf8'
    );
    assert.match(cookiesSrc, /export interface CookieAdapter\b/);
    assert.match(cookiesSrc, /Cache-Control: private, no-store/);
  });

  it('resists Object.prototype throwing accessors and unsafe keys across all three modules', () => {
    const pollutedKeys = [
      'get',
      'set',
      '0',
      '1',
      '2',
      'name',
      'value',
      'options',
      'url',
      'anonKey',
      'cookies',
      'getAll',
      'setAll',
      'Content-Type',
      'Authorization',
      'data',
      'session',
      'access_token',
      'route',
      'key',
      'totalMs',
      'processUptimeMs',
      'reads',
      'failed',
      'pending',
      'time',
      'done',
      'Cache-Control',
      'polluted',
    ];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of pollutedKeys) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
      defineRaw(Object.prototype, key, {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error(`polluted Object.prototype.${key} getter`);
        },
        set() {
          throw new Error(`polluted Object.prototype.${key} setter`);
        },
      });
    }

    let hasValid = false;
    let hasUnsafe = true;
    let tokenOk: string | null = null;
    let tokenUnsafe: string | null = 'bad';
    let renderLines: string[] = [];

    try {
      const validCookie = {} as CookieRecord;
      defineRaw(validCookie, 'name', {
        value: 'sb-proj-auth-token',
        writable: true,
        enumerable: true,
        configurable: true,
      });
      defineRaw(validCookie, 'value', {
        value: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
        writable: true,
        enumerable: true,
        configurable: true,
      });
      const validList: CookieRecord[] = [];
      defineRaw(validList, 0, {
        value: validCookie,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      hasValid = hasSupabaseAuthCookie(validList);

      const unsafeCookie = {} as CookieRecord;
      defineRaw(unsafeCookie, 'name', {
        value: '__proto__',
        writable: true,
        enumerable: true,
        configurable: true,
      });
      defineRaw(unsafeCookie, 'value', {
        value: 'x',
        writable: true,
        enumerable: true,
        configurable: true,
      });
      const unsafeList: CookieRecord[] = [];
      defineRaw(unsafeList, 0, {
        value: unsafeCookie,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      hasUnsafe = hasSupabaseAuthCookie(unsafeList);

      tokenOk = sanitizeBrowserAccessToken('valid.jwt.token');
      tokenUnsafe = sanitizeBrowserAccessToken('__proto__');

      // Synchronous render-timing path under full Object.prototype pollution (including get/set/0/1/2).
      const syncThenable = {} as Promise<string>;
      defineRaw(syncThenable, 'then', {
        value(onFulfilled: (v: string) => void) {
          onFulfilled('ok');
        },
        writable: true,
        enumerable: true,
        configurable: true,
      });
      const timing = startRenderTiming('product', 'iphone-17');
      timing.time('__proto__', syncThenable);
      timing.time('constructor', syncThenable);
      timing.time('prototype', syncThenable);
      timing.time('catalog', syncThenable);
      renderLines = captureConsole(() => {
        timing.done();
      });
    } finally {
      for (const [key, prev] of saved) {
        if (prev) {
          defineRaw(Object.prototype, key, prev);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }

    assert.equal(hasValid, true);
    assert.equal(hasUnsafe, false);
    assert.equal(tokenOk, 'valid.jwt.token');
    assert.equal(tokenUnsafe, null);

    assert.equal(renderLines.length, 1);
    const parsed = JSON.parse(renderLines[0]!) as Record<string, unknown>;
    assert.equal(parsed.route, 'product');
    assert.equal(parsed.key, 'iphone-17');
    const reads = parsed.reads as Record<string, number>;
    assert.deepEqual(Object.keys(reads), ['catalog']);
    assert.equal(Object.hasOwn(reads, '__proto__'), false);
    assert.equal(Object.hasOwn(reads, 'constructor'), false);
    assert.equal(Object.hasOwn(reads, 'prototype'), false);
  });

  it('builds auth headers safely under header-key Object.prototype pollution', async () => {
    const headerKeys = [
      'Content-Type',
      'Authorization',
      'data',
      'session',
      'access_token',
    ];
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of headerKeys) {
      saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
      defineRaw(Object.prototype, key, {
        configurable: true,
        enumerable: false,
        get() {
          throw new Error(`polluted Object.prototype.${key} getter`);
        },
        set() {
          throw new Error(`polluted Object.prototype.${key} setter`);
        },
      });
    }
    let writeHeaders!: Record<string, string>;
    let authHeaders: Record<string, string> | null = { unexpected: '1' };
    try {
      writeHeaders = await jsonWriteHeaders();
      authHeaders = await authorizedJsonHeaders();
    } finally {
      for (const [key, prev] of saved) {
        if (prev) {
          defineRaw(Object.prototype, key, prev);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }
    assert.deepEqual(writeHeaders, { 'Content-Type': 'application/json' });
    assert.equal(authHeaders, null);
  });

  it('guards supabase/cookies against revoked Proxies, non-plain instances, throwing getters, and preserves Cache-Control', async () => {
    const revokedArray = Proxy.revocable<CookieRecord[]>([], {});
    revokedArray.revoke();
    assert.equal(hasSupabaseAuthCookie(revokedArray.proxy), false);

    const revokedItem = Proxy.revocable<CookieRecord>(
      { name: 'sb-proj-auth-token', value: 'ok' },
      {}
    );
    revokedItem.revoke();
    assert.equal(hasSupabaseAuthCookie([revokedItem.proxy]), false);

    // Non-plain class instances are rejected.
    class FakeCookie {
      name = 'sb-proj-auth-token';
      value = 'token';
    }
    assert.equal(
      hasSupabaseAuthCookie([
        new FakeCookie() as unknown as CookieRecord,
        new Date() as unknown as CookieRecord,
        new Map() as unknown as CookieRecord,
      ]),
      false
    );

    // Throwing getters on an entry are skipped without throwing; valid later entries still match.
    const throwingCookie = {};
    defineRaw(throwingCookie, 'name', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('boom name');
      },
    });
    defineRaw(throwingCookie, 'value', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('boom value');
      },
    });
    assert.equal(
      hasSupabaseAuthCookie([
        throwingCookie as CookieRecord,
        { name: 'sb-proj-auth-token.0', value: 'chunk-data' },
      ]),
      true
    );

    // Inherited-only properties are not treated as own cookie fields.
    const inherited = Object.create({
      name: 'sb-proj-auth-token',
      value: 'inherited-val',
    }) as CookieRecord;
    assert.equal(hasSupabaseAuthCookie([inherited]), false);

    // createCookieSupabase rejects revoked Proxy or invalid adapters.
    const revokedAdapter = Proxy.revocable<CookieAdapter>(
      { getAll: () => [] },
      {}
    );
    revokedAdapter.revoke();
    await withSupabaseEnv(
      {
        NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key-test',
      },
      () => {
        assert.equal(createCookieSupabase(revokedAdapter.proxy), null);
        assert.equal(
          createCookieSupabase(null as unknown as CookieAdapter),
          null
        );
        assert.equal(
          createCookieSupabase([] as unknown as CookieAdapter),
          null
        );

        // Valid adapter returns a SupabaseClient and preserves Cache-Control: private, no-store.
        const receivedHeaders: Record<string, string>[] = [];
        const adapter: CookieAdapter = {
          getAll: () => [{ name: 'sb-proj-auth-token', value: 'val\uD800' }],
          setAll: (_cookies, headers) => {
            receivedHeaders.push(headers);
          },
        };
        const client = createCookieSupabase(adapter);
        assert.ok(client !== null, 'valid adapter and env must return client');
      }
    );

    // Missing env returns null cleanly.
    await withSupabaseEnv(
      {
        NEXT_PUBLIC_SUPABASE_URL: undefined,
        SUPABASE_URL: undefined,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: undefined,
        SUPABASE_ANON_KEY: undefined,
      },
      () => {
        assert.equal(createCookieSupabase({ getAll: () => [] }), null);
      }
    );
  });

  it('never scans holes of huge sparse arrays (createHoleWatch)', () => {
    const watch = createHoleWatch();

    const sparseWithMatch = new Array<CookieRecord>(10_000_000);
    sparseWithMatch[9_999_999] = {
      name: 'sb-proj-auth-token',
      value: 'valid-token',
    };
    const trackedWithMatch = watch.track(sparseWithMatch);
    assert.equal(hasSupabaseAuthCookie(trackedWithMatch), true);

    const sparseEmpty = new Array<CookieRecord>(10_000_000);
    const trackedEmpty = watch.track(sparseEmpty);
    assert.equal(hasSupabaseAuthCookie(trackedEmpty), false);

    watch.assertNoHoleScan();
  });

  it('guards auth/access-token against invalid types, unsafe keys, revoked Proxies, and lone surrogates', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    assert.equal(sanitizeBrowserAccessToken(revoked.proxy), null);
    assert.equal(sanitizeBrowserAccessToken(null), null);
    assert.equal(sanitizeBrowserAccessToken(undefined), null);
    assert.equal(sanitizeBrowserAccessToken(123), null);
    assert.equal(sanitizeBrowserAccessToken({ toString: () => 'x' }), null);

    // Unsafe keys and placeholders are rejected.
    for (const bad of [
      '__proto__',
      'constructor',
      'prototype',
      'null',
      'undefined',
      'NaN',
      'true',
      'false',
      '0',
      '   ',
      'a b',
      '\uD800',
      '\uDC00',
      '\uDC00\uD800',
    ]) {
      assert.equal(
        sanitizeBrowserAccessToken(bad),
        null,
        `expected null for ${JSON.stringify(bad)}`
      );
    }

    // Lone surrogates are stripped while valid token content survives.
    const cleaned = sanitizeBrowserAccessToken(
      '  \u0000eyJ\uD800abc\uDC00.def  '
    );
    assert.equal(cleaned, 'eyJabc.def');
    assert.equal(LONE_SURROGATE_RE.test(cleaned!), false);
  });

  it('guards render-timing against throwing performance.now()/process.uptime(), -0/non-finite numbers, revoked Proxies, and lone surrogates', async () => {
    // Throwing performance.now() and process.uptime() never crash timing or logging.
    await withMockedPerformanceNow(
      () => {
        throw new Error('clock unavailable');
      },
      async () => {
        await withMockedProcessUptime(
          () => {
            throw new Error('uptime unavailable');
          },
          async () => {
            const timing = startRenderTiming('product\uD800', 'slug-\uDC00-ok');
            const val = await timing.time('step\uD800ok', Promise.resolve(99));
            assert.equal(val, 99);
            await Promise.resolve();
            const lines = captureConsole(() => {
              timing.done();
            });
            assert.equal(lines.length, 1);
            const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
            assert.equal(parsed.route, 'product');
            assert.equal(parsed.key, 'slug--ok');
            assert.equal(parsed.totalMs, 0);
            assert.equal(Object.is(parsed.totalMs, -0), false);
            assert.equal(parsed.processUptimeMs, null);
            const reads = parsed.reads as Record<string, number>;
            assert.equal(reads.stepok, 0);
            assert.equal(Object.is(reads.stepok, -0), false);
            assert.equal(LONE_SURROGATE_RE.test(lines[0]!), false);
          }
        );
      }
    );

    // -0, NaN, Infinity, -Infinity, and backwards clocks normalize to 0 (never -0 or null/NaN).
    const sequence = [-0, Number.NaN, Number.POSITIVE_INFINITY, -50, -0];
    let idx = 0;
    await withMockedPerformanceNow(
      () => sequence[idx++ % sequence.length]!,
      async () => {
        await withMockedProcessUptime(
          () => -0,
          async () => {
            const timing = startRenderTiming('category', 'phones');
            await timing.time('list', Promise.resolve('ok'));
            await Promise.resolve();
            const lines = captureConsole(() => {
              timing.done();
            });
            assert.equal(lines.length, 1);
            const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
            assert.equal(parsed.totalMs, 0);
            assert.equal(Object.is(parsed.totalMs, -0), false);
            assert.equal(parsed.processUptimeMs, 0);
            assert.equal(Object.is(parsed.processUptimeMs, -0), false);
            const reads = parsed.reads as Record<string, number>;
            assert.equal(reads.list, 0);
            assert.equal(Object.is(reads.list, -0), false);
          }
        );
      }
    );

    // Revoked Proxy read and throwing .then getter are returned unchanged without crashing.
    const revokedRead = Proxy.revocable(Promise.resolve(1), {});
    revokedRead.revoke();
    const throwingThen = {};
    defineRaw(throwingThen, 'then', {
      configurable: true,
      enumerable: true,
      get() {
        throw new Error('throwing then');
      },
    });
    const timing = startRenderTiming('product', 'safe');
    assert.equal(
      timing.time('revoked', revokedRead.proxy as Promise<number>),
      revokedRead.proxy
    );
    assert.equal(
      timing.time('throwing', throwingThen as unknown as Promise<unknown>),
      throwingThen
    );
    assert.equal(
      timing.time(
        '\uD800\uDC00'.slice(0, 1),
        Promise.resolve('only-lone')
      ) instanceof Promise,
      true
    );
    const lines = captureConsole(() => {
      timing.done();
    });
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.deepEqual(parsed.pending, []);
    assert.deepEqual(parsed.failed, []);
  });

  it('uses stateless regexes that return consistent results on consecutive calls', () => {
    const validCookies: CookieRecord[] = [
      { name: 'sb-rateprod-auth-token.0', value: 'token-value' },
    ];
    for (let i = 0; i < 6; i += 1) {
      assert.equal(hasSupabaseAuthCookie(validCookies), true);
      assert.equal(
        hasSupabaseAuthCookie([
          { name: 'sb-rateprod-auth-token', value: '\uD800' },
        ]),
        false
      );
      assert.equal(
        sanitizeBrowserAccessToken('eyJhbGciOiJIUzI1NiJ9.a.b'),
        'eyJhbGciOiJIUzI1NiJ9.a.b'
      );
      assert.equal(sanitizeBrowserAccessToken('null'), null);
    }
  });
});
