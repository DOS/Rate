/**
 * Wave 167 hardening tests (DOS/Rate#5622):
 * - official-site-fetch.ts: fixes deadlineTimer/req TDZ on synchronous requestImpl callbacks,
 *   clamps timeoutMs/deadlineMs/maxBytes (preventing Node TimeoutOverflowWarning and zlib DoS),
 *   sanitizes Accept header and validates rawUrl/redirect locations, guards nullish/hostile
 *   res/headers/getters/toString and non-Buffer stream chunks, isolates teardown try/catch,
 *   guards fetchBody/fetchPage/fetchImageBytes against nullish/non-plain/throwing options,
 *   and hardens cookieJarKey and Set-Cookie length/surrogate bounds.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  DEFAULT_DEADLINE_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_ACCEPT_HEADER_CHARS,
  MAX_DEADLINE_MS,
  MAX_FETCH_BYTES,
  MAX_SET_COOKIE_LINE_CHARS,
  MAX_TIMEOUT_MS,
  MAX_URL_LENGTH,
  MIN_TIMER_MS,
  cookieJarKey,
  fetchBody,
  fetchImageBytes,
  fetchPage,
} from '../official-site-fetch.js';

const publicLookup = async (): Promise<string[]> => ['93.184.216.34'];

interface SimpleReqMock {
  req: EventEmitter & { end: () => void; destroy: (err?: Error) => void };
  destroyed: boolean;
  destroyErr: Error | undefined;
  endCalled: boolean;
}

function makeSimpleReq(opts?: {
  emitErrorOnDestroy?: boolean;
  throwOnDestroy?: boolean;
  onEnd?: () => void;
}): SimpleReqMock {
  const state: SimpleReqMock = {
    req: new EventEmitter() as EventEmitter & { end: () => void; destroy: (err?: Error) => void },
    destroyed: false,
    destroyErr: undefined,
    endCalled: false,
  };
  state.req.destroy = (err?: Error) => {
    state.destroyed = true;
    state.destroyErr = err;
    if (opts?.emitErrorOnDestroy) {
      state.req.emit('error', err ?? new Error('req destroyed'));
    }
    if (opts?.throwOnDestroy) {
      throw new Error('req.destroy boom');
    }
  };
  state.req.end = () => {
    state.endCalled = true;
    opts?.onEnd?.();
  };
  return state;
}

describe('official-site-fetch TDZ, timer lifecycle, and teardown hardening (DOS/Rate#5622)', () => {
  it('handles synchronous non-2xx callback inside requestImpl without deadlineTimer or req TDZ', async () => {
    let reqDestroyed = false;
    let resDestroyed = false;
    let endCalled = false;

    const requestImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
      const res = new EventEmitter() as EventEmitter & {
        statusCode: number;
        headers: Record<string, string>;
        destroy: () => void;
      };
      res.statusCode = 404;
      res.headers = { 'content-type': 'text/html' };
      res.destroy = () => {
        resDestroyed = true;
      };
      // Synchronous callback invocation before impl() returns `req` and before deadlineTimer assignment.
      cb(res);

      const req = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: () => void;
      };
      req.destroy = () => {
        reqDestroyed = true;
        // Must not cause unhandled 'error' event because error listener is attached first.
        req.emit('error', new Error('destroyed sync'));
      };
      req.end = () => {
        endCalled = true;
      };
      return req;
    }) as unknown as typeof http.request;

    const got = await fetchBody('https://example.com/sync-404', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl,
    });
    assert.equal(got, null);
    assert.equal(resDestroyed, true);
    assert.equal(reqDestroyed, true);
    assert.equal(endCalled, false);
  });

  it('handles synchronous 302 redirect and synchronous 200 body inside requestImpl without TDZ', async () => {
    let hop = 0;
    let firstReqDestroyed = false;
    let secondReqDestroyed = false;

    const requestImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
      hop += 1;
      const isFirst = hop === 1;
      const res = new EventEmitter() as EventEmitter & {
        statusCode: number;
        headers: Record<string, string>;
        destroy: () => void;
      };
      res.destroy = () => undefined;
      if (isFirst) {
        res.statusCode = 302;
        res.headers = { location: 'https://example.com/final' };
        cb(res);
      } else {
        res.statusCode = 200;
        res.headers = { 'content-type': 'text/html' };
        cb(res);
        // Emit oversized chunk synchronously inside impl() to trigger early truncation + pending req.destroy().
        res.emit('data', Buffer.from('<html>sync-ok-extra</html>'));
        res.emit('end');
      }

      const req = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: () => void;
      };
      req.destroy = () => {
        if (isFirst) firstReqDestroyed = true;
        else secondReqDestroyed = true;
      };
      req.end = () => undefined;
      return req;
    }) as unknown as typeof http.request;

    const got = await fetchBody('https://example.com/start', {
      maxBytes: 13,
      lookup: publicLookup,
      requestImpl,
    });
    assert.ok(got);
    assert.equal(got.url, 'https://example.com/final');
    assert.equal(Buffer.from(got.bytes).toString('utf8'), '<html>sync-ok');
    assert.equal(firstReqDestroyed, true);
    assert.equal(secondReqDestroyed, true);
  });

  it('handles synchronous error emission during req.on registration and throwing/invalid requestImpl', async () => {
    const syncErrorImpl = ((_url: URL, _options: unknown, _cb: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: () => void;
      };
      const origOn = req.on.bind(req);
      req.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
        const out = origOn(event, listener);
        if (event === 'error') {
          listener(new Error('sync error on attach'));
        }
        return out;
      }) as typeof req.on;
      req.destroy = () => undefined;
      req.end = () => undefined;
      return req;
    }) as unknown as typeof http.request;

    assert.equal(
      await fetchBody('https://example.com/sync-err', {
        maxBytes: 1024,
        lookup: publicLookup,
        requestImpl: syncErrorImpl,
      }),
      null
    );

    const throwingImpl = (() => {
      throw new Error('impl threw synchronously');
    }) as unknown as typeof http.request;
    assert.equal(
      await fetchBody('https://example.com/throws', {
        maxBytes: 1024,
        lookup: publicLookup,
        requestImpl: throwingImpl,
      }),
      null
    );

    const nullReqImpl = (() => null) as unknown as typeof http.request;
    assert.equal(
      await fetchBody('https://example.com/null-req', {
        maxBytes: 1024,
        lookup: publicLookup,
        requestImpl: nullReqImpl,
      }),
      null
    );

    const noEndImpl = (() => ({
      on: () => undefined,
      destroy: () => undefined,
    })) as unknown as typeof http.request;
    assert.equal(
      await fetchBody('https://example.com/no-end', {
        maxBytes: 1024,
        lookup: publicLookup,
        requestImpl: noEndImpl,
      }),
      null
    );
  });

  it('enforces deadlineMs during a stalled compressed stream and tears down res and req cleanly', async () => {
    let resDestroyed = false;
    let reqDestroyed = false;

    const requestImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
      const reqMock = makeSimpleReq({
        onEnd: () => {
          const res = new PassThrough() as PassThrough & {
            statusCode: number;
            headers: Record<string, string>;
            complete: boolean;
          };
          res.statusCode = 200;
          res.headers = { 'content-type': 'text/html', 'content-encoding': 'gzip' };
          res.complete = false;
          const origDestroy = res.destroy.bind(res);
          res.destroy = ((err?: Error) => {
            resDestroyed = true;
            return origDestroy(err);
          }) as typeof res.destroy;
          cb(res);
          // Stall intentionally without ending the stream.
        },
      });
      const origDestroy = reqMock.req.destroy;
      reqMock.req.destroy = (err?: Error) => {
        reqDestroyed = true;
        origDestroy(err);
      };
      return reqMock.req;
    }) as unknown as typeof http.request;

    const keepAlive = setInterval(() => {}, 1000);
    try {
      const started = Date.now();
      const got = await fetchBody('https://example.com/stalled', {
        maxBytes: 4096,
        deadlineMs: 30,
        lookup: publicLookup,
        requestImpl,
      });
      assert.equal(got, null);
      assert.ok(Date.now() - started < 2000);
      assert.equal(resDestroyed, true);
      assert.equal(reqDestroyed, true);
    } finally {
      clearInterval(keepAlive);
    }
  });

  it('isolates teardown errors when res.destroy and req.destroy throw', async () => {
    let resDestroyAttempted = false;
    let reqDestroyAttempted = false;
    const requestImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: () => void;
      };
      req.destroy = () => {
        reqDestroyAttempted = true;
        throw new Error('req.destroy exploded');
      };
      req.end = () => {
        const res = new PassThrough({ autoDestroy: false }) as PassThrough & {
          statusCode: number;
          headers: Record<string, string>;
          complete: boolean;
        };
        res.statusCode = 200;
        res.headers = { 'content-type': 'text/plain' };
        res.complete = true;
        res.destroy = (() => {
          resDestroyAttempted = true;
          throw new Error('res.destroy exploded');
        }) as typeof res.destroy;
        cb(res);
        setImmediate(() => {
          res.write(Buffer.from('0123456789ABCDEF'));
          res.end();
        });
      };
      return req;
    }) as unknown as typeof http.request;

    const got = await fetchBody('https://example.com/teardown-throws', {
      maxBytes: 8,
      lookup: publicLookup,
      requestImpl,
    });
    assert.ok(got);
    assert.equal(Buffer.from(got.bytes).toString('utf8'), '01234567');
    assert.equal(resDestroyAttempted, true);
    assert.equal(reqDestroyAttempted, true);
  });
});

describe('official-site-fetch timer/byte clamps, Accept sanitization, and rawUrl guards (DOS/Rate#5622)', () => {
  it('clamps timeoutMs and deadlineMs without emitting Node TimeoutOverflowWarning', async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error) => {
      warnings.push(`${warning.name}:${warning.message}`);
    };
    process.on('warning', onWarning);
    try {
      const cases: ReadonlyArray<{
        timeoutMs: unknown;
        deadlineMs: unknown;
        expectedTimeout: number;
      }> = [
        { timeoutMs: Number.NaN, deadlineMs: Number.NaN, expectedTimeout: DEFAULT_TIMEOUT_MS },
        { timeoutMs: 0, deadlineMs: 0, expectedTimeout: DEFAULT_TIMEOUT_MS },
        { timeoutMs: -0, deadlineMs: -50, expectedTimeout: DEFAULT_TIMEOUT_MS },
        {
          timeoutMs: Number.POSITIVE_INFINITY,
          deadlineMs: Number.POSITIVE_INFINITY,
          expectedTimeout: DEFAULT_TIMEOUT_MS,
        },
        {
          timeoutMs: Number.NEGATIVE_INFINITY,
          deadlineMs: Number.NEGATIVE_INFINITY,
          expectedTimeout: DEFAULT_TIMEOUT_MS,
        },
        {
          timeoutMs: 2_147_483_648,
          deadlineMs: 9_999_999_999,
          expectedTimeout: MAX_TIMEOUT_MS,
        },
        {
          timeoutMs: Number.MAX_SAFE_INTEGER,
          deadlineMs: Number.MAX_SAFE_INTEGER,
          expectedTimeout: MAX_TIMEOUT_MS,
        },
        { timeoutMs: 0.5, deadlineMs: 500, expectedTimeout: MIN_TIMER_MS },
        { timeoutMs: '5000', deadlineMs: '10000', expectedTimeout: DEFAULT_TIMEOUT_MS },
      ];

      for (const tc of cases) {
        let seenTimeout: number | undefined;
        const requestImpl = ((
          _url: URL,
          options: http.RequestOptions,
          cb: (res: unknown) => void
        ) => {
          seenTimeout = options.timeout;
          const reqMock = makeSimpleReq({
            onEnd: () => {
              const res = new PassThrough() as PassThrough & {
                statusCode: number;
                headers: Record<string, string>;
                complete: boolean;
              };
              res.statusCode = 200;
              res.headers = { 'content-type': 'text/plain' };
              res.complete = true;
              cb(res);
              setImmediate(() => res.end(Buffer.from('ok')));
            },
          });
          return reqMock.req;
        }) as unknown as typeof http.request;

        const got = await fetchBody('https://example.com/timers', {
          maxBytes: 128,
          timeoutMs: tc.timeoutMs as number,
          deadlineMs: tc.deadlineMs as number,
          lookup: publicLookup,
          requestImpl,
        });
        assert.ok(got);
        assert.equal(seenTimeout, tc.expectedTimeout);
      }

      assert.ok(MAX_DEADLINE_MS <= 2_147_483_647);
      assert.ok(DEFAULT_DEADLINE_MS <= MAX_DEADLINE_MS);
      assert.deepEqual(
        warnings.filter(w => w.includes('TimeoutOverflowWarning')),
        []
      );
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('caps maxBytes at MAX_FETCH_BYTES for compressed bodies and handles 0/negative/non-finite', async () => {
    const gz = zlib.gzipSync(Buffer.from('compressed-ok'));

    const makeGzipImpl = (): typeof http.request =>
      ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
        const reqMock = makeSimpleReq({
          onEnd: () => {
            const res = new PassThrough() as PassThrough & {
              statusCode: number;
              headers: Record<string, string>;
              complete: boolean;
            };
            res.statusCode = 200;
            res.headers = { 'content-type': 'text/plain', 'content-encoding': 'gzip' };
            res.complete = true;
            cb(res);
            setImmediate(() => res.end(gz));
          },
        });
        return reqMock.req;
      }) as unknown as typeof http.request;

    // Previously Number.MAX_SAFE_INTEGER + headroom overflowed safe zlib output bounds.
    const huge = await fetchBody('https://example.com/huge-cap', {
      maxBytes: Number.MAX_SAFE_INTEGER,
      lookup: publicLookup,
      requestImpl: makeGzipImpl(),
    });
    assert.ok(huge);
    assert.equal(Buffer.from(huge.bytes).toString('utf8'), 'compressed-ok');
    assert.ok(MAX_FETCH_BYTES >= 5_000_000);

    // Non-finite maxBytes falls back safely.
    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = await fetchBody('https://example.com/non-finite', {
        maxBytes: badMax,
        lookup: publicLookup,
        requestImpl: makeGzipImpl(),
      });
      assert.ok(res);
      assert.equal(Buffer.from(res.bytes).toString('utf8'), 'compressed-ok');
    }

    // 0 and negative maxBytes yield empty bytes and destroy req early.
    for (const zeroOrNeg of [0, -100]) {
      let destroyed = false;
      const requestImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
        const reqMock = makeSimpleReq({
          onEnd: () => {
            const res = new PassThrough() as PassThrough & {
              statusCode: number;
              headers: Record<string, string>;
              complete: boolean;
            };
            res.statusCode = 200;
            res.headers = { 'content-type': 'text/plain' };
            res.complete = true;
            cb(res);
            setImmediate(() => res.end(Buffer.from('ignored')));
          },
        });
        const origDestroy = reqMock.req.destroy;
        reqMock.req.destroy = (err?: Error) => {
          destroyed = true;
          origDestroy(err);
        };
        return reqMock.req;
      }) as unknown as typeof http.request;

      const got = await fetchBody('https://example.com/zero-cap', {
        maxBytes: zeroOrNeg,
        lookup: publicLookup,
        requestImpl,
      });
      assert.ok(got);
      assert.equal(got.bytes.byteLength, 0);
      assert.equal(destroyed, true);
    }
  });

  it('sanitizes unsafe Accept headers to */* and preserves clean printable ASCII values', async () => {
    const unsafeAccepts: readonly unknown[] = [
      'text/html\r\nX-Injected: 1',
      'text/html\nX-Injected: 1',
      'text/html\rX-Injected: 1',
      'text/html\u0000evil',
      'text/html\u007f',
      'text/html\u0085',
      'text/html\ud800',
      'text/html\udc00',
      'text/html; charset=utf-\u00e9',
      '',
      '   ',
      'a'.repeat(MAX_ACCEPT_HEADER_CHARS + 1),
      123,
    ];

    for (const accept of unsafeAccepts) {
      let seenAccept: string | undefined;
      const requestImpl = ((
        _url: URL,
        options: http.RequestOptions,
        cb: (res: unknown) => void
      ) => {
        seenAccept = (options.headers as Record<string, string>).accept;
        const reqMock = makeSimpleReq({
          onEnd: () => {
            const res = new PassThrough() as PassThrough & {
              statusCode: number;
              headers: Record<string, string>;
              complete: boolean;
            };
            res.statusCode = 200;
            res.headers = { 'content-type': 'text/plain' };
            res.complete = true;
            cb(res);
            setImmediate(() => res.end(Buffer.from('ok')));
          },
        });
        return reqMock.req;
      }) as unknown as typeof http.request;

      const got = await fetchBody('https://example.com/accept', {
        maxBytes: 128,
        accept: accept as string,
        lookup: publicLookup,
        requestImpl,
      });
      assert.ok(got);
      assert.equal(seenAccept, '*/*');
    }

    let seenCleanAccept: string | undefined;
    const cleanImpl = ((_url: URL, options: http.RequestOptions, cb: (res: unknown) => void) => {
      seenCleanAccept = (options.headers as Record<string, string>).accept;
      const reqMock = makeSimpleReq({
        onEnd: () => {
          const res = new PassThrough() as PassThrough & {
            statusCode: number;
            headers: Record<string, string>;
            complete: boolean;
          };
          res.statusCode = 200;
          res.headers = { 'content-type': 'application/json' };
          res.complete = true;
          cb(res);
          setImmediate(() => res.end(Buffer.from('{}')));
        },
      });
      return reqMock.req;
    }) as unknown as typeof http.request;

    const cleanGot = await fetchBody('https://example.com/json', {
      maxBytes: 128,
      accept: '  application/json, text/plain;q=0.5  ',
      lookup: publicLookup,
      requestImpl: cleanImpl,
    });
    assert.ok(cleanGot);
    assert.equal(seenCleanAccept, 'application/json, text/plain;q=0.5');
  });

  it('rejects malformed, oversized, control-char, and lone-surrogate rawUrl and redirect Location', async () => {
    let lookupCalls = 0;
    const trackingLookup = async (): Promise<string[]> => {
      lookupCalls += 1;
      return ['93.184.216.34'];
    };

    const badUrls: readonly unknown[] = [
      null,
      undefined,
      123,
      {},
      '',
      `https://example.com/${'a'.repeat(MAX_URL_LENGTH)}`,
      'https://example.com/a\r\nb',
      'https://example.com/a\u0000b',
      'https://example.com/a\u0009b',
      'https://example.com/\ud800',
      'https://example.com/\udc00',
    ];

    for (const rawUrl of badUrls) {
      const got = await fetchBody(rawUrl as string, {
        maxBytes: 128,
        lookup: trackingLookup,
      });
      assert.equal(got, null);
    }
    assert.equal(lookupCalls, 0);

    const badLocations = [
      'https://example.com/next\r\nX-Bad: 1',
      'https://example.com/bad\ud800',
      `https://example.com/${'x'.repeat(MAX_URL_LENGTH)}`,
    ];
    for (const location of badLocations) {
      let hops = 0;
      const requestImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
        hops += 1;
        const reqMock = makeSimpleReq({
          onEnd: () => {
            const res = new EventEmitter() as EventEmitter & {
              statusCode: number;
              headers: Record<string, string>;
              destroy: () => void;
            };
            res.statusCode = 302;
            res.headers = { location };
            res.destroy = () => undefined;
            cb(res);
          },
        });
        return reqMock.req;
      }) as unknown as typeof http.request;

      const got = await fetchBody('https://example.com/start', {
        maxBytes: 128,
        lookup: publicLookup,
        requestImpl,
      });
      assert.equal(got, null);
      assert.equal(hops, 1);
    }
  });
});

describe('official-site-fetch hostile responses, non-Buffer chunks, and option guards (DOS/Rate#5622)', () => {
  it('handles nullish/hostile res, throwing headers/getters/toString, and duplicate callbacks', async () => {
    const hostileResponses: ReadonlyArray<unknown> = [
      null,
      undefined,
      'not-a-response',
      {
        get statusCode() {
          throw new Error('statusCode getter threw');
        },
        headers: {},
      },
      {
        statusCode: 200,
        get headers() {
          throw new Error('headers getter threw');
        },
      },
      {
        statusCode: 200,
        headers: {
          'content-encoding': {
            toString() {
              throw new Error('encoding toString threw');
            },
          },
        },
        on: () => undefined,
        destroy: () => undefined,
      },
      {
        statusCode: 200,
        headers: {
          'content-encoding': Symbol('bad-encoding'),
        },
        on: () => undefined,
        destroy: () => undefined,
      },
      {
        statusCode: 200,
        headers: {},
        // Missing res.on()
        destroy: () => undefined,
      },
    ];

    for (const hostileRes of hostileResponses) {
      let reqDestroyed = false;
      const requestImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
        const reqMock = makeSimpleReq({
          onEnd: () => cb(hostileRes),
        });
        const origDestroy = reqMock.req.destroy;
        reqMock.req.destroy = (err?: Error) => {
          reqDestroyed = true;
          origDestroy(err);
        };
        return reqMock.req;
      }) as unknown as typeof http.request;

      const got = await fetchBody('https://example.com/hostile', {
        maxBytes: 256,
        lookup: publicLookup,
        requestImpl,
      });
      assert.equal(got, null);
      assert.equal(reqDestroyed, true);
    }

    // Throwing content-type toString and null headers degrade safely to empty contentType on valid 200.
    const throwingContentTypeHeaders = {
      'content-type': {
        toString() {
          throw new Error('content-type toString threw');
        },
      },
      get 'set-cookie'() {
        throw new Error('set-cookie getter threw');
      },
    };
    const degradedImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
      const reqMock = makeSimpleReq({
        onEnd: () => {
          const res = new PassThrough() as PassThrough & {
            statusCode: number;
            headers: unknown;
            complete: boolean;
          };
          res.statusCode = 200;
          res.headers = throwingContentTypeHeaders;
          res.complete = true;
          cb(res);
          // Duplicate second callback must be destroyed without poisoning the first response.
          let dupDestroyed = false;
          const dupRes = new EventEmitter() as EventEmitter & {
            statusCode: number;
            headers: Record<string, string>;
            destroy: () => void;
          };
          dupRes.statusCode = 200;
          dupRes.headers = {};
          dupRes.destroy = () => {
            dupDestroyed = true;
          };
          cb(dupRes);
          assert.equal(dupDestroyed, true);
          setImmediate(() => res.end(Buffer.from('safe-body')));
        },
      });
      return reqMock.req;
    }) as unknown as typeof http.request;

    const ok = await fetchBody('https://example.com/degraded-headers', {
      maxBytes: 256,
      lookup: publicLookup,
      requestImpl: degradedImpl,
    });
    assert.ok(ok);
    assert.equal(ok.contentType, '');
    assert.equal(Buffer.from(ok.bytes).toString('utf8'), 'safe-body');
  });

  it('normalizes string and Uint8Array stream chunks before Buffer.concat and rejects invalid chunks', async () => {
    const mixedChunksImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
      const reqMock = makeSimpleReq({
        onEnd: () => {
          const res = new EventEmitter() as EventEmitter & {
            statusCode: number;
            headers: Record<string, string>;
            complete: boolean;
            destroy: () => void;
          };
          res.statusCode = 200;
          res.headers = { 'content-type': 'text/plain' };
          res.complete = true;
          res.destroy = () => undefined;
          cb(res);
          setImmediate(() => {
            res.emit('data', 'Xin chao ');
            const backing = new Uint8Array([0x00, 0x72, 0x61, 0x74, 0x65, 0x00]);
            // Non-zero byteOffset Uint8Array subarray ("rate")
            res.emit('data', backing.subarray(1, 5));
            res.emit('data', Buffer.from('!extra'));
            res.emit('end');
          });
        },
      });
      return reqMock.req;
    }) as unknown as typeof http.request;

    const got = await fetchBody('https://example.com/mixed-chunks', {
      maxBytes: 14,
      lookup: publicLookup,
      requestImpl: mixedChunksImpl,
    });
    assert.ok(got);
    assert.equal(Buffer.from(got.bytes).toString('utf8'), 'Xin chao rate!');

    // Invalid non-binary chunk fails cleanly without crashing Buffer.concat.
    for (const badChunk of [42, { bad: true }, null]) {
      let resDestroyed = false;
      let reqDestroyed = false;
      const badChunkImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
        const reqMock = makeSimpleReq({
          onEnd: () => {
            const res = new EventEmitter() as EventEmitter & {
              statusCode: number;
              headers: Record<string, string>;
              complete: boolean;
              destroy: () => void;
            };
            res.statusCode = 200;
            res.headers = { 'content-type': 'text/plain' };
            res.complete = false;
            res.destroy = () => {
              resDestroyed = true;
            };
            cb(res);
            setImmediate(() => {
              res.emit('data', badChunk);
            });
          },
        });
        const origDestroy = reqMock.req.destroy;
        reqMock.req.destroy = (err?: Error) => {
          reqDestroyed = true;
          origDestroy(err);
        };
        return reqMock.req;
      }) as unknown as typeof http.request;

      const res = await fetchBody('https://example.com/bad-chunk', {
        maxBytes: 64,
        lookup: publicLookup,
        requestImpl: badChunkImpl,
      });
      assert.equal(res, null);
      assert.equal(resDestroyed, true);
      assert.equal(reqDestroyed, true);
    }
  });

  it('guards fetchBody, fetchPage, and fetchImageBytes against nullish/non-plain/throwing options and throwing lookup', async () => {
    const throwingProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('getPrototypeOf boom');
        },
      }
    );

    const badOptions: readonly unknown[] = [
      null,
      [],
      new Date(),
      new Map(),
      'options',
      42,
      throwingProtoProxy,
      {
        get maxBytes() {
          throw new Error('maxBytes boom');
        },
      },
      {
        get timeoutMs() {
          throw new Error('timeoutMs boom');
        },
      },
      {
        get deadlineMs() {
          throw new Error('deadlineMs boom');
        },
      },
      {
        get accept() {
          throw new Error('accept boom');
        },
      },
      {
        get lookup() {
          throw new Error('lookup boom');
        },
      },
      {
        get requestImpl() {
          throw new Error('requestImpl boom');
        },
      },
      { lookup: 'not-a-function' },
      { requestImpl: 123 },
    ];

    assert.equal(
      await fetchBody('https://example.com/', undefined as unknown as { maxBytes: number }),
      null
    );

    for (const opts of badOptions) {
      assert.equal(
        await fetchBody('https://example.com/', opts as unknown as { maxBytes: number }),
        null
      );
      assert.equal(await fetchPage('https://example.com/', opts as Record<string, unknown>), null);
      assert.equal(
        await fetchImageBytes('https://example.com/', opts as Record<string, unknown>),
        null
      );
    }

    // Throwing lookup (sync throw and async reject) returns null per contract.
    const syncThrowLookup = (() => {
      throw new Error('sync dns failure');
    }) as unknown as (host: string) => Promise<string[]>;
    const asyncRejectLookup = async (): Promise<string[]> => {
      throw new Error('async dns failure');
    };

    for (const lookup of [syncThrowLookup, asyncRejectLookup]) {
      assert.equal(await fetchBody('https://example.com/', { maxBytes: 128, lookup }), null);
      assert.equal(await fetchPage('https://example.com/', { lookup }), null);
      assert.equal(await fetchImageBytes('https://example.com/', { lookup }), null);
    }

    // Valid fetchImageBytes and fetchPage still succeed.
    const okImpl = ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
      const reqMock = makeSimpleReq({
        onEnd: () => {
          const res = new PassThrough() as PassThrough & {
            statusCode: number;
            headers: Record<string, string>;
            complete: boolean;
          };
          res.statusCode = 200;
          res.headers = { 'content-type': 'image/png' };
          res.complete = true;
          cb(res);
          setImmediate(() => res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
        },
      });
      return reqMock.req;
    }) as unknown as typeof http.request;

    const img = await fetchImageBytes('https://example.com/logo.png', {
      lookup: publicLookup,
      requestImpl: okImpl,
    });
    assert.ok(img);
    assert.equal(img.contentType, 'image/png');
    assert.deepEqual(Array.from(img.bytes), [0x89, 0x50, 0x4e, 0x47]);
  });
});

describe('official-site-fetch cookieJarKey and bounded Set-Cookie hardening (DOS/Rate#5622)', () => {
  it('returns null from cookieJarKey on non-URL inputs and URL instances/proxies with throwing getters', () => {
    const fakeUrl = {
      origin: 'https://example.com',
      protocol: 'https:',
      hostname: 'example.com',
      port: '',
    };

    for (const bad of [null, undefined, 'https://example.com/', 123, {}, fakeUrl]) {
      assert.equal(cookieJarKey(bad as unknown as URL), null);
    }

    for (const prop of ['origin', 'protocol', 'hostname', 'port'] as const) {
      const u = new URL('https://example.com/');
      Object.defineProperty(u, prop, {
        get() {
          throw new Error(`${prop} getter threw`);
        },
      });
      assert.equal(cookieJarKey(u), null);
    }

    const throwingProxyUrl = new Proxy(new URL('https://example.com/'), {
      get() {
        throw new Error('proxy getter threw');
      },
    });
    assert.equal(cookieJarKey(throwingProxyUrl), null);
  });

  it('bounds raw Set-Cookie header length before split and rejects lone surrogates prior to deletion', async () => {
    const seenCookies: Array<string | undefined> = [];
    let hop = 0;
    const oversizedPadding = 'a'.repeat(MAX_SET_COOKIE_LINE_CHARS + 50);

    const requestImpl = ((_url: URL, options: http.RequestOptions, cb: (res: unknown) => void) => {
      seenCookies.push((options.headers as Record<string, string | undefined>).cookie);
      hop += 1;
      const currentHop = hop;
      const reqMock = makeSimpleReq({
        onEnd: () => {
          const res = new PassThrough() as PassThrough & {
            statusCode: number;
            headers: Record<string, string | string[]>;
            complete: boolean;
          };
          res.complete = true;
          if (currentHop === 1) {
            res.statusCode = 302;
            res.headers = {
              location: 'https://example.com/step2',
              'set-cookie': [
                'keep=v1; Path=/',
                'utf8_raw=v\u00c4\u0091; Path=/',
                `too_long=1; Path=/${oversizedPadding}`,
                'bad_hi=val\ud800; Path=/',
                'bad_lo=val\udc00; Path=/',
                'bad_attr=1; Path=/\ud800',
              ],
            };
            cb(res);
          } else if (currentHop === 2) {
            res.statusCode = 302;
            res.headers = {
              location: 'https://example.com/step3',
              // Oversized and lone-surrogate headers must not delete `keep` via Max-Age=0.
              'set-cookie': [
                `keep=; Max-Age=0; Path=/${oversizedPadding}`,
                'keep=\ud800; Max-Age=0',
                'keep=; Path=/\udc00; Max-Age=0',
                'good2=v2; Path=/',
              ],
            };
            cb(res);
          } else {
            res.statusCode = 200;
            res.headers = { 'content-type': 'text/plain' };
            cb(res);
            setImmediate(() => res.end(Buffer.from('done')));
          }
        },
      });
      return reqMock.req;
    }) as unknown as typeof http.request;

    const got = await fetchBody('https://example.com/step1', {
      maxBytes: 256,
      lookup: publicLookup,
      requestImpl,
    });
    assert.ok(got);
    assert.equal(seenCookies.length, 3);
    assert.equal(seenCookies[0], undefined);
    assert.equal(seenCookies[1], 'keep=v1; utf8_raw=v\u00c4\u0091');
    assert.equal(seenCookies[2], 'keep=v1; utf8_raw=v\u00c4\u0091; good2=v2');
  });
});
