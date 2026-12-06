import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CACHED_DETAIL_PAGE_SEGMENTS,
  CACHED_STATIC_PAGE_SEGMENTS,
  isCachedPagePath,
} from '../csp-routes';
import {
  createLogger,
  redact,
  serializeError,
  type LogFields,
} from '../logger';
import {
  collectServerTiming,
  formatServerTiming,
  timeStep,
} from '../server-timing';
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

async function withGlobalAsyncLocalStorage<T>(
  value: unknown,
  fn: () => Promise<T> | T
): Promise<T> {
  const hadOwn = Object.hasOwn(globalThis, 'AsyncLocalStorage');
  const prevDescriptor = hadOwn
    ? Object.getOwnPropertyDescriptor(globalThis, 'AsyncLocalStorage')
    : undefined;
  defineRaw(globalThis, 'AsyncLocalStorage', {
    value,
    configurable: true,
    writable: true,
  });
  try {
    return await fn();
  } finally {
    if (hadOwn && prevDescriptor) {
      defineRaw(globalThis, 'AsyncLocalStorage', prevDescriptor);
    } else {
      delete (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage;
    }
  }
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

describe('logger, server-timing, and csp-routes guards (DOS/Rate#3175)', () => {
  it('stays client-safe (zero node:* imports) and free of non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = ['../logger.ts', '../server-timing.ts', '../csp-routes.ts'];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(
        src,
        /['"]node:/,
        `${rel} must not import any node:* module`
      );
      assert.doesNotMatch(
        src,
        /\b(?:import|require)\b[^\n]*['"][^'"]*async_hooks['"]/,
        `${rel} must not import or require async_hooks`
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
    assert.ok(CACHED_STATIC_PAGE_SEGMENTS.length > 0);
    assert.ok(CACHED_DETAIL_PAGE_SEGMENTS.length > 0);
  });

  it('resists Object.prototype throwing accessors and unsafe keys across all three modules', () => {
    const plainSparse = new Array<unknown>(10_000_000);
    plainSparse[9_999_999] = 'user@example.com';

    const pollutedKeys = [
      'get',
      'set',
      '0',
      '1',
      '2',
      'ts',
      'level',
      'scope',
      'msg',
      'name',
      'message',
      'code',
      'digest',
      'stack',
      'items',
      'serializationError',
      'AsyncLocalStorage',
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

    let redacted!: Record<string, unknown>;
    let serialized!: LogFields;
    let lines!: string[];
    let sparseOut!: unknown[];
    let header!: string;
    const cspChecks: boolean[] = [];

    try {
      // logger: redact, serializeError, createLogger
      const raw = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","safe":"ok","token":"secret"}'
      ) as LogFields;
      redacted = redact(raw) as Record<string, unknown>;

      const err = new Error('boom');
      defineRaw(err, 'code', {
        value: 'E_TEST',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      serialized = serializeError(err);

      lines = captureConsole(() => {
        createLogger('api.guard').info('hello', { safe: 'value' });
      });

      sparseOut = redact(plainSparse) as unknown[];

      // server-timing: formatServerTiming resists polluted Object.prototype['0']/['1'] and unsafe step names
      header = formatServerTiming(
        new Map<string, number>([
          ['rpc', 2.5],
          ['__proto__', 1],
          ['constructor', 1],
          ['prototype', 1],
        ])
      );

      // csp-routes: resists polluted Object.prototype['0'] / ['1'] and unsafe segments
      const paths = [
        '/about-us',
        '/smartphones/iphone-17',
        '/__proto__',
        '/constructor',
        '/prototype',
        '/smartphones/__proto__',
        '/smartphones/constructor',
        '/smartphones/prototype',
      ];
      for (let i = 0; i < paths.length; i += 1) {
        defineRaw(cspChecks, i, {
          value: isCachedPagePath(paths[i]),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    } finally {
      for (const [key, prev] of saved) {
        if (prev) {
          defineRaw(Object.prototype, key, prev);
        } else {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }
    }

    assert.equal(redacted.safe, 'ok');
    assert.equal(redacted.token, '[redacted]');
    assert.equal(Object.hasOwn(redacted, '__proto__'), false);
    assert.equal(Object.hasOwn(redacted, 'constructor'), false);
    assert.equal(Object.hasOwn(redacted, 'prototype'), false);

    assert.equal(serialized.name, 'Error');
    assert.equal(serialized.message, 'boom');
    assert.equal(serialized.code, 'E_TEST');

    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(parsed.scope, 'api.guard');
    assert.equal(parsed.msg, 'hello');
    assert.equal(parsed.safe, 'value');

    assert.deepEqual(sparseOut, ['[email]']);

    assert.equal(header, 'rpc;dur=2.5');
    assert.deepEqual(cspChecks, [
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('ignores polluted Object.prototype.AsyncLocalStorage in collectServerTiming and timeStep', async () => {
    const prev = Object.getOwnPropertyDescriptor(
      Object.prototype,
      'AsyncLocalStorage'
    );
    defineRaw(Object.prototype, 'AsyncLocalStorage', {
      configurable: true,
      enumerable: false,
      get() {
        throw new Error('polluted Object.prototype.AsyncLocalStorage getter');
      },
      set() {
        throw new Error('polluted Object.prototype.AsyncLocalStorage setter');
      },
    });
    try {
      const timingRes = await collectServerTiming(async () =>
        timeStep('rpc', async () => 'ok')
      );
      assert.deepEqual(timingRes, { result: 'ok', header: '' });
    } finally {
      if (prev) {
        defineRaw(Object.prototype, 'AsyncLocalStorage', prev);
      } else {
        delete (Object.prototype as Record<string, unknown>).AsyncLocalStorage;
      }
    }
  });

  it('handles revoked Proxies safely in logger, server-timing, and csp-routes', async () => {
    const revObj = Proxy.revocable<Record<string, unknown>>({ a: 1 }, {});
    revObj.revoke();

    const revErr = Proxy.revocable(new Error('revoked error'), {});
    revErr.revoke();

    const revArr = Proxy.revocable([1, 2, 3], {});
    revArr.revoke();

    const revMap = Proxy.revocable(new Map<string, number>([['rpc', 1]]), {});
    revMap.revoke();

    const revSet = Proxy.revocable(new Set<object>(), {});
    revSet.revoke();

    // logger: revoked Proxy as Error, object, array, seen Set, fields, and msg
    assert.equal(redact(revErr.proxy), '[Unserializable]');
    assert.equal(redact(revObj.proxy), '[Unserializable]');
    assert.equal(redact(revArr.proxy), '[Unserializable]');
    assert.deepEqual(
      redact({ ok: 1 }, 0, revSet.proxy as unknown as Set<object>),
      { ok: 1 }
    );

    const serializedRevErr = serializeError(revErr.proxy);
    assert.equal(serializedRevErr.message, '[Unserializable]');

    const serializedRevObj = serializeError(revObj.proxy);
    assert.equal(serializedRevObj.message, '[Unserializable]');

    const lines = captureConsole(() => {
      createLogger('api.proxy').error(
        revObj.proxy as unknown as string,
        revObj.proxy
      );
    });
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(parsed.msg, '[Unserializable]');

    // server-timing: revoked Proxy passed to formatServerTiming and as AsyncLocalStorage
    assert.equal(
      formatServerTiming(
        revMap.proxy as unknown as ReadonlyMap<string, number>
      ),
      ''
    );

    const revCtor = Proxy.revocable(
      class DummyAls {
        getStore() {
          return undefined;
        }
        run<R>(_store: Map<string, number>, cb: () => R): R {
          return cb();
        }
      },
      {}
    );
    revCtor.revoke();

    await withGlobalAsyncLocalStorage(revCtor.proxy, async () => {
      const res = await collectServerTiming(async () =>
        timeStep('rpc', async () => 'revoked-ctor-ok')
      );
      assert.deepEqual(res, { result: 'revoked-ctor-ok', header: '' });
    });

    // Store whose getStore() returns a revoked Proxy Map
    await withGlobalAsyncLocalStorage(
      class RevokedStoreAls {
        getStore() {
          return revMap.proxy;
        }
        run<R>(_store: Map<string, number>, cb: () => R): R {
          return cb();
        }
      },
      async () => {
        const res = await collectServerTiming(async () =>
          timeStep('rpc', async () => 'revoked-map-ok')
        );
        assert.equal(res.result, 'revoked-map-ok');
        assert.match(res.header, /^total;dur=\d+\.\d$/);
      }
    );

    // Cached StepStore instance that becomes revoked between calls
    let revokeInstance: (() => void) | null = null;
    await withGlobalAsyncLocalStorage(
      class RevocableInstanceAls {
        constructor() {
          let current: Map<string, number> | undefined;
          const inner = {
            getStore() {
              return current;
            },
            run<R>(store: Map<string, number>, cb: () => R): R {
              const prev = current;
              current = store;
              try {
                return cb();
              } finally {
                current = prev;
              }
            },
          };
          const pair = Proxy.revocable(inner, {});
          revokeInstance = pair.revoke;
          return pair.proxy as unknown as RevocableInstanceAls;
        }
      },
      async () => {
        const first = await collectServerTiming(async () =>
          timeStep('rpc', async () => 'before-revoke')
        );
        assert.equal(first.result, 'before-revoke');
        assert.match(first.header, /^rpc;dur=\d+\.\d, total;dur=\d+\.\d$/);

        revokeInstance?.();
        const second = await collectServerTiming(async () =>
          timeStep('rpc', async () => 'after-revoke')
        );
        assert.equal(second.result, 'after-revoke');
        assert.match(second.header, /^rpc;dur=\d+\.\d, total;dur=\d+\.\d$/);
      }
    );

    // csp-routes: revoked Proxy returns false
    assert.equal(isCachedPagePath(revObj.proxy), false);
    assert.equal(isCachedPagePath(revArr.proxy), false);
  });

  it('guards against tampered AsyncLocalStorage stores with throwing Map methods', async () => {
    const tamperedMap = new Map<string, number>();
    defineRaw(tamperedMap, 'get', {
      value() {
        throw new Error('tampered get');
      },
      configurable: true,
    });
    defineRaw(tamperedMap, 'set', {
      value() {
        throw new Error('tampered set');
      },
      configurable: true,
    });

    await withGlobalAsyncLocalStorage(
      class TamperedMapAls {
        getStore() {
          return tamperedMap;
        }
        run<R>(_store: Map<string, number>, cb: () => R): R {
          return cb();
        }
      },
      async () => {
        const res = await collectServerTiming(async () =>
          timeStep('rpc', async () => 'survived-tampered-map')
        );
        assert.equal(res.result, 'survived-tampered-map');
        assert.match(res.header, /^total;dur=\d+\.\d$/);
      }
    );

    // run() that returns without calling the callback falls back cleanly
    await withGlobalAsyncLocalStorage(
      class NoopRunAls {
        getStore() {
          return undefined;
        }
        run() {
          return undefined;
        }
      },
      async () => {
        const res = await collectServerTiming(async () => 'fallback-run');
        assert.deepEqual(res, { result: 'fallback-run', header: '' });
      }
    );
  });

  it('handles cyclic objects, cyclic Errors, depth bounds, and throwing getters without crashing', () => {
    // Cyclic object + array
    const cycObj: Record<string, unknown> = { ok: 1 };
    cycObj.self = cycObj;
    const cycArr: unknown[] = ['a'];
    cycArr.push(cycArr);
    cycObj.arr = cycArr;

    const redactedCyc = redact(cycObj) as Record<string, unknown>;
    assert.equal(redactedCyc.ok, 1);
    assert.equal(redactedCyc.self, '[Circular]');
    assert.deepEqual(redactedCyc.arr, ['a', '[Circular]']);

    // Cyclic Error (err.code = err)
    const cycErr = new Error('cyclic boom') as Error & {
      code?: unknown;
      digest?: unknown;
    };
    cycErr.code = cycErr;
    cycErr.digest = { nested: cycErr };
    const serializedCycErr = serializeError(cycErr);
    assert.equal(serializedCycErr.name, 'Error');
    assert.equal(serializedCycErr.message, 'cyclic boom');
    assert.equal(serializedCycErr.code, '[Circular]');
    assert.deepEqual(serializedCycErr.digest, { nested: '[Circular]' });

    // Depth bound
    const deep = { l1: { l2: { l3: { l4: { l5: 'too-deep' } } } } };
    assert.deepEqual(redact(deep), {
      l1: { l2: { l3: { l4: '[truncated]' } } },
    });

    // Throwing getters on normal object properties
    const withThrowingGetter: Record<string, unknown> = { ok: 'yes' };
    Object.defineProperty(withThrowingGetter, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter exploded');
      },
    });
    assert.deepEqual(redact(withThrowingGetter), { ok: 'yes' });
    assert.deepEqual(serializeError(withThrowingGetter), { ok: 'yes' });

    // Error with throwing name/message/stack/code getters
    const hostileErr = new Error('fallback');
    Object.defineProperty(hostileErr, 'name', {
      get() {
        throw new Error('name getter boom');
      },
    });
    Object.defineProperty(hostileErr, 'message', {
      get() {
        throw new Error('message getter boom');
      },
    });
    Object.defineProperty(hostileErr, 'stack', {
      get() {
        throw new Error('stack getter boom');
      },
    });
    Object.defineProperty(hostileErr, 'code', {
      enumerable: true,
      get() {
        throw new Error('code getter boom');
      },
    });
    const serializedHostile = serializeError(hostileErr);
    assert.equal(serializedHostile.name, 'Error');
    assert.equal(serializedHostile.message, '');
    assert.equal(Object.hasOwn(serializedHostile, 'code'), false);

    // Throwing toString on non-object / msg
    const badMsg = {
      toString() {
        throw new Error('toString boom');
      },
    };
    const lines = captureConsole(() => {
      createLogger('api.msg').warn(badMsg as unknown as string);
    });
    assert.equal(lines.length, 1);
    assert.equal(
      (JSON.parse(lines[0]!) as Record<string, unknown>).msg,
      '[Unserializable]'
    );
  });

  it('iterates sparse arrays by own index without scanning holes', () => {
    const watch = createHoleWatch();
    const sparse = new Array<unknown>(10_000_000);
    sparse[9_999_999] = 'contact victim@example.com';
    const tracked = watch.track(sparse);

    assert.deepEqual(redact(tracked), ['contact [email]']);
    assert.deepEqual(serializeError(tracked), {
      items: ['contact [email]'],
    });
    watch.assertNoHoleScan();
  });

  it('normalizes -0 and rejects NaN and Infinity in logger and server-timing', async () => {
    assert.equal(Object.is(redact(-0), 0), true);
    assert.equal(redact(Number.NaN), null);
    assert.equal(redact(Number.POSITIVE_INFINITY), null);
    assert.equal(redact(Number.NEGATIVE_INFINITY), null);

    assert.equal(
      formatServerTiming(
        new Map<string, number>([
          ['neg-zero', -0],
          ['nan', Number.NaN],
          ['pos-inf', Number.POSITIVE_INFINITY],
          ['neg-inf', Number.NEGATIVE_INFINITY],
          ['negative', -5],
          ['valid', 3.45],
        ])
      ),
      'neg-zero;dur=0.0, valid;dur=3.5'
    );

    await withGlobalAsyncLocalStorage(AsyncLocalStorage, async () => {
      const res = await withMockedPerformanceNow(
        () => -0,
        () => collectServerTiming(() => timeStep('rpc', async () => 'ok'))
      );
      assert.equal(res.result, 'ok');
      assert.equal(res.header, 'rpc;dur=0.0, total;dur=0.0');
    });
  });

  it('sanitizes lone UTF-16 surrogates while preserving valid emoji pairs', () => {
    const dirty = 'hello \uD800 world \uDC00 \uD83D\uDE00';
    const clean = redact(dirty) as string;
    assert.equal(LONE_SURROGATE_RE.test(clean), false);
    assert.equal(clean, 'hello  world  \uD83D\uDE00');

    // Truncation at MAX_STRING (2000) landing inside a surrogate pair must not leave a lone high surrogate
    const boundarySurrogate = `${'a'.repeat(1999)}\uD83D\uDE00tail`;
    const truncated = redact(boundarySurrogate) as string;
    assert.equal(LONE_SURROGATE_RE.test(truncated), false);
    assert.equal(truncated.length, 1999);

    const objOut = redact({ ['key\uD800bad']: 'val\uDC00end' }) as Record<
      string,
      unknown
    >;
    assert.equal(objOut.keybad, 'valend');

    const lines = captureConsole(() => {
      createLogger('scope\uD800test').info('msg\uDC00ok');
    });
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(LONE_SURROGATE_RE.test(String(parsed.scope)), false);
    assert.equal(LONE_SURROGATE_RE.test(String(parsed.msg)), false);
    assert.equal(parsed.scope, 'scopetest');
    assert.equal(parsed.msg, 'msgok');

    // csp-routes rejects lone surrogates and control chars (fails closed)
    assert.equal(isCachedPagePath('/smartphones/iphone-\uD800'), false);
    assert.equal(isCachedPagePath('/smartphones/iphone-\uDC00'), false);
    assert.equal(isCachedPagePath('/about-us\u0000'), false);
    assert.equal(isCachedPagePath('/about-us\n'), false);
    assert.equal(isCachedPagePath('/smartphones/iphone-\uD83D\uDE00'), true);
  });

  it('preserves secret/PII redaction and stateless regex behavior across consecutive calls', () => {
    const jwt = `eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}`;
    const sample =
      `email=user@example.com bearer=Bearer secretToken12345 ` +
      `url=https://admin:topsecret@db.example.com/v1 jwt=${jwt}`;
    const expected =
      'email=[email] bearer=Bearer [redacted] ' +
      'url=https://admin:[redacted]@db.example.com/v1 jwt=[redacted]';

    for (let i = 0; i < 5; i += 1) {
      assert.equal(redact(sample), expected);
      assert.deepEqual(
        redact({
          api_key: 'k1',
          password: 'p1',
          authorization: 'Bearer abcdefgh1234',
          email: 'a@b.co',
          ok: 'yes',
        }),
        {
          api_key: '[redacted]',
          password: '[redacted]',
          authorization: '[redacted]',
          email: '[redacted]',
          ok: 'yes',
        }
      );
      assert.equal(
        formatServerTiming(
          new Map([
            ['rpc', 1.2],
            ['total', 2.3],
          ])
        ),
        'rpc;dur=1.2, total;dur=2.3'
      );
      assert.equal(isCachedPagePath('/vi/smartphones/iphone-17/'), true);
      assert.equal(isCachedPagePath('/en/about-us'), true);
      assert.equal(isCachedPagePath('/smartphones'), false);
    }
  });
});
