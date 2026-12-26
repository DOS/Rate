/**
 * DOS/Rate#5016: harden official-site-fetch decompression/non-2xx teardown and
 * image-probe pinned fetch / stream-cancel cleanup.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import { createPinnedFetch, probeImageUrlDetailed } from '../image-probe.js';
import { fetchBody } from '../official-site-fetch.js';

const publicLookup = async (): Promise<string[]> => ['93.184.216.34'];

interface MockResponseState {
  destroyed: boolean;
  errorListenerBeforeDestroy: boolean;
  reqDestroyed: boolean;
  dataListenersAttached: number;
}

type MockIncomingResponse = PassThrough & {
  statusCode?: number;
  headers: Record<string, string | string[]>;
  complete: boolean;
};

function makeMockRequest(
  answer: {
    statusCode?: number;
    headers?: Record<string, string | string[]>;
    emitErrorOnResDestroy?: boolean;
    emitErrorOnReqDestroy?: boolean;
    onResponse?: (res: MockIncomingResponse) => void;
  },
  state: MockResponseState
): typeof http.request {
  return ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & {
      end: () => void;
      destroy: (err?: Error) => void;
    };
    req.destroy = () => {
      state.reqDestroyed = true;
      if (answer.emitErrorOnReqDestroy) {
        req.emit('error', new Error('req destroyed'));
      }
    };
    req.end = () => {
      const res = new PassThrough() as MockIncomingResponse;
      res.statusCode = answer.statusCode;
      res.headers = answer.headers ?? {};
      res.complete = false;
      const origOn = res.on.bind(res);
      res.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
        if (event === 'data') state.dataListenersAttached += 1;
        return origOn(event, listener);
      }) as typeof res.on;
      const origDestroy = res.destroy.bind(res);
      res.destroy = ((err?: Error) => {
        if (!state.destroyed) {
          state.destroyed = true;
          state.errorListenerBeforeDestroy = res.listenerCount('error') > 0;
        }
        if (answer.emitErrorOnResDestroy) {
          res.emit('error', new Error('res destroyed'));
        }
        return origDestroy(err);
      }) as typeof res.destroy;
      cb(res);
      if (answer.onResponse) {
        setImmediate(() => answer.onResponse!(res));
      }
    };
    return req;
  }) as unknown as typeof http.request;
}

test('#5016 official-site-fetch: non-2xx responses destroy immediately without decompressing', async () => {
  for (const statusCode of [100, 403, 404, 500, 503]) {
    const state: MockResponseState = {
      destroyed: false,
      errorListenerBeforeDestroy: false,
      reqDestroyed: false,
      dataListenersAttached: 0,
    };
    let chunkSentAfterHeaders = false;
    const got = await fetchBody('https://brand.example/page', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: makeMockRequest(
        {
          statusCode,
          headers: {
            'content-type': 'text/html',
            'content-encoding': 'gzip',
          },
          emitErrorOnResDestroy: true,
          emitErrorOnReqDestroy: true,
          onResponse: res => {
            // Even if a corrupt gzip body would have followed, the response is already torn down.
            chunkSentAfterHeaders = true;
            if (!res.destroyed) res.end(Buffer.from('not-valid-gzip'));
          },
        },
        state
      ),
    });
    assert.equal(got, null, `status ${statusCode} must return null`);
    assert.equal(state.destroyed, true, `status ${statusCode} must destroy res`);
    assert.equal(
      state.errorListenerBeforeDestroy,
      true,
      `status ${statusCode} must attach res error handler before destroy`
    );
    assert.equal(state.reqDestroyed, true, `status ${statusCode} must destroy req`);
    assert.equal(
      state.dataListenersAttached,
      0,
      `status ${statusCode} must not attach data listeners or decompress`
    );
    assert.equal(chunkSentAfterHeaders, false, `status ${statusCode} settles before body arrives`);
  }
});

test('#5016 official-site-fetch: 3xx preserves location and set-cookie while tearing down hop', async () => {
  const seenCookies: string[] = [];
  let redirectHopReqDestroyed = false;
  let redirectHopResDestroyed = false;
  const requestImpl = ((url: URL, options: http.RequestOptions, cb: (res: unknown) => void) => {
    const headers = (options.headers ?? {}) as Record<string, string>;
    seenCookies.push(headers.cookie ?? '');
    const req = new EventEmitter() as EventEmitter & {
      end: () => void;
      destroy: () => void;
    };
    const isFirstHop = url.pathname === '/start';
    req.destroy = () => {
      if (isFirstHop) redirectHopReqDestroyed = true;
    };
    req.end = () => {
      const res = new PassThrough() as PassThrough & {
        statusCode: number;
        headers: Record<string, string | string[]>;
        complete: boolean;
      };
      res.complete = true;
      if (isFirstHop) {
        res.statusCode = 302;
        res.headers = {
          location: 'https://brand.example/final',
          'set-cookie': ['challenge=ok; Path=/; HttpOnly'],
        };
        const origDestroy = res.destroy.bind(res);
        res.destroy = (() => {
          redirectHopResDestroyed = true;
          return origDestroy();
        }) as typeof res.destroy;
        cb(res);
        return;
      }
      res.statusCode = 200;
      res.headers = { 'content-type': 'text/html' };
      cb(res);
      setImmediate(() => res.end(Buffer.from('<html>ok</html>')));
    };
    return req;
  }) as unknown as typeof http.request;

  const got = await fetchBody('https://brand.example/start', {
    maxBytes: 1024,
    lookup: publicLookup,
    requestImpl,
  });
  assert.ok(got);
  assert.equal(got.url, 'https://brand.example/final');
  assert.equal(Buffer.from(got.bytes).toString(), '<html>ok</html>');
  assert.equal(redirectHopResDestroyed, true);
  assert.equal(redirectHopReqDestroyed, true);
  assert.deepEqual(seenCookies, ['', 'challenge=ok']);
});

test('#5016 official-site-fetch: uncompressed oversized body truncates to exact maxBytes and destroys req', async () => {
  const state: MockResponseState = {
    destroyed: false,
    errorListenerBeforeDestroy: false,
    reqDestroyed: false,
    dataListenersAttached: 0,
  };
  const got = await fetchBody('https://brand.example/big', {
    maxBytes: 100,
    lookup: publicLookup,
    requestImpl: makeMockRequest(
      {
        statusCode: 200,
        headers: { 'content-type': 'text/plain' },
        emitErrorOnResDestroy: true,
        emitErrorOnReqDestroy: true,
        onResponse: res => {
          res.write(Buffer.alloc(60, 0x41)); // 60 'A'
          res.write(Buffer.alloc(80, 0x42)); // 80 'B' -> only first 40 should be kept
          res.complete = true;
          res.end();
        },
      },
      state
    ),
  });
  assert.ok(got);
  assert.equal(got.bytes.byteLength, 100);
  assert.equal(Buffer.from(got.bytes).toString(), `${'A'.repeat(60)}${'B'.repeat(40)}`);
  assert.equal(state.destroyed, true);
  assert.equal(state.reqDestroyed, true);
});

test('#5016 official-site-fetch: gzip, deflate, and brotli bombs truncate to exact maxBytes', async () => {
  const payload = Buffer.alloc(4_000_000, 0x7a); // 4 MB of 'z'
  const cases: Array<{ encoding: string; compressed: Buffer }> = [
    { encoding: 'gzip', compressed: zlib.gzipSync(payload) },
    { encoding: 'deflate', compressed: zlib.deflateSync(payload) },
    { encoding: 'br', compressed: zlib.brotliCompressSync(payload) },
  ];

  for (const { encoding, compressed } of cases) {
    const state: MockResponseState = {
      destroyed: false,
      errorListenerBeforeDestroy: false,
      reqDestroyed: false,
      dataListenersAttached: 0,
    };
    const got = await fetchBody(`https://brand.example/bomb-${encoding}`, {
      maxBytes: 20_000,
      lookup: publicLookup,
      requestImpl: makeMockRequest(
        {
          statusCode: 200,
          headers: { 'content-type': 'text/html', 'content-encoding': encoding },
          emitErrorOnReqDestroy: true,
          onResponse: res => {
            res.complete = true;
            res.end(compressed);
          },
        },
        state
      ),
    });
    assert.ok(got, `${encoding} should return truncated body`);
    assert.equal(got.bytes.byteLength, 20_000, `${encoding} must never exceed maxBytes`);
    assert.equal(got.bytes[0], 0x7a);
    assert.equal(got.bytes[19_999], 0x7a);
    assert.equal(state.destroyed, true, `${encoding} must destroy res`);
    assert.equal(state.reqDestroyed, true, `${encoding} must destroy req on early truncation`);
  }
});

test('#5016 official-site-fetch: compressed response error on res rejects cleanly without crash', async () => {
  const state: MockResponseState = {
    destroyed: false,
    errorListenerBeforeDestroy: false,
    reqDestroyed: false,
    dataListenersAttached: 0,
  };
  const got = await fetchBody('https://brand.example/err-gzip', {
    maxBytes: 4096,
    lookup: publicLookup,
    requestImpl: makeMockRequest(
      {
        statusCode: 200,
        headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' },
        onResponse: res => {
          res.emit('error', new Error('ECONNRESET'));
        },
      },
      state
    ),
  });
  assert.equal(got, null);
  assert.equal(state.reqDestroyed, true);
});

test('#5016 official-site-fetch: real loopback socket closes early on oversized compressed body', async () => {
  let serverClosedEarly = false;
  let serverResolveClose!: () => void;
  const serverClosePromise = new Promise<void>(resolve => {
    serverResolveClose = resolve;
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
    const gz = zlib.createGzip();
    gz.pipe(res);
    let writes = 0;
    const interval = setInterval(() => {
      if (res.destroyed || res.writableEnded || writes >= 200) {
        clearInterval(interval);
        if (!gz.destroyed) gz.end();
        return;
      }
      writes += 1;
      gz.write(Buffer.alloc(16 * 1024, 0x61));
      gz.flush();
    }, 5);
    res.on('close', () => {
      clearInterval(interval);
      if (!gz.destroyed) gz.destroy();
      if (writes < 200) serverClosedEarly = true;
      serverResolveClose();
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const localRequestImpl = ((
      _url: URL,
      options: http.RequestOptions,
      cb: (res: http.IncomingMessage) => void
    ) =>
      http.request(
        {
          ...options,
          hostname: '127.0.0.1',
          port,
          path: '/',
          lookup: undefined,
        },
        cb
      )) as unknown as typeof http.request;

    const got = await fetchBody('http://brand.example/stream', {
      maxBytes: 12_345,
      lookup: publicLookup,
      requestImpl: localRequestImpl,
    });
    assert.ok(got);
    assert.equal(got.bytes.byteLength, 12_345);
    await Promise.race([
      serverClosePromise,
      new Promise<void>((_r, reject) =>
        setTimeout(() => reject(new Error('server did not observe early close')), 3000)
      ),
    ]);
    assert.equal(serverClosedEarly, true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('#5016 image-probe createPinnedFetch: attaches res error handler before destroy and destroys req', async () => {
  const state: MockResponseState = {
    destroyed: false,
    errorListenerBeforeDestroy: false,
    reqDestroyed: false,
    dataListenersAttached: 0,
  };
  const pinnedFetch = createPinnedFetch(
    ['93.184.216.34'],
    makeMockRequest(
      {
        statusCode: 200,
        headers: { 'content-type': 'image/png' },
        emitErrorOnResDestroy: true,
        emitErrorOnReqDestroy: true,
      },
      state
    )
  );
  const res = await pinnedFetch('https://cdn.example/photo.png');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(state.destroyed, true);
  assert.equal(state.errorListenerBeforeDestroy, true);
  assert.equal(state.reqDestroyed, true);
});

test('#5016 image-probe createPinnedFetch: rejects malformed statusCode cleanly and tears down req/res', async () => {
  for (const badStatus of [undefined, 0, 100, 199, 600, Number.NaN, 200.5]) {
    const state: MockResponseState = {
      destroyed: false,
      errorListenerBeforeDestroy: false,
      reqDestroyed: false,
      dataListenersAttached: 0,
    };
    const pinnedFetch = createPinnedFetch(
      ['93.184.216.34'],
      makeMockRequest(
        {
          statusCode: badStatus,
          headers: { 'content-type': 'image/png' },
          emitErrorOnResDestroy: true,
          emitErrorOnReqDestroy: true,
        },
        state
      )
    );
    await assert.rejects(
      () => pinnedFetch('https://cdn.example/bad-status.png'),
      RangeError,
      `statusCode ${String(badStatus)} must reject with RangeError`
    );
    assert.equal(state.destroyed, true);
    assert.equal(state.errorListenerBeforeDestroy, true);
    assert.equal(state.reqDestroyed, true);

    const detail = await probeImageUrlDetailed('https://cdn.example/bad-status.png', {
      lookup: publicLookup,
      requestImpl: makeMockRequest(
        {
          statusCode: badStatus,
          headers: { 'content-type': 'image/png' },
        },
        {
          destroyed: false,
          errorListenerBeforeDestroy: false,
          reqDestroyed: false,
          dataListenersAttached: 0,
        }
      ),
    });
    assert.deepEqual(detail, { verdict: 'unknown', reason: 'request failed' });
  }
});

test('#5016 image-probe createPinnedFetch: handles real loopback HTTP response and early teardown', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'image/webp' });
    res.end(Buffer.alloc(4096, 0x55));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const pinnedFetch = createPinnedFetch(['127.0.0.1']);
    const res = await pinnedFetch(`http://localhost:${port}/thumb.webp`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/webp');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('#5016 image-probe probeImageUrlDetailed: sync throw or rejected cancel never poisons 200 image/*', async () => {
  const syncThrowResponse = {
    status: 200,
    headers: new Headers({ 'content-type': 'image/jpeg' }),
    body: {
      cancel() {
        throw new TypeError('ReadableStream is locked');
      },
    },
  } as unknown as Response;

  const rejectedCancelResponse = {
    status: 200,
    headers: new Headers({ 'content-type': 'image/png' }),
    body: {
      cancel() {
        return Promise.reject(new Error('stream already closed'));
      },
    },
  } as unknown as Response;

  const getterThrowResponse = {
    status: 200,
    headers: new Headers({ 'content-type': 'image/webp' }),
    get body() {
      throw new Error('body getter failed');
    },
  } as unknown as Response;

  const nonPromiseCancelResponse = {
    status: 200,
    headers: new Headers({ 'content-type': 'image/gif' }),
    body: {
      cancel() {
        return undefined;
      },
    },
  } as unknown as Response;

  for (const mockRes of [
    syncThrowResponse,
    rejectedCancelResponse,
    getterThrowResponse,
    nonPromiseCancelResponse,
  ]) {
    const detail = await probeImageUrlDetailed('https://cdn.example/pic.jpg', {
      lookup: publicLookup,
      fetchImpl: (async () => mockRes) as typeof fetch,
    });
    assert.deepEqual(detail, { verdict: 'ok' });
  }
});
