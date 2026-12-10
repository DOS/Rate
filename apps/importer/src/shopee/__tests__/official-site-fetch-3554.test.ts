/**
 * DOS/Rate#3554: the official-site fetch never reaches an internal host (not on the first URL and
 * not through a redirect), and reads no more than its cap.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import { MAX_REDIRECTS, fetchBody, fetchPage } from '../official-site-fetch.js';

interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: Buffer;
}

function fakeRequest(answers: Record<string, Answer>, seen: string[]): typeof http.request {
  return ((url: URL, _options: unknown, cb: (res: unknown) => void) => {
    seen.push(url.toString());
    const req = new EventEmitter() as EventEmitter & {
      end: () => void;
      destroy: (e?: Error) => void;
    };
    req.destroy = () => undefined;
    req.end = () => {
      const answer = answers[url.toString()] ?? { status: 404 };
      const res = new EventEmitter() as EventEmitter & {
        statusCode: number;
        headers: Record<string, string>;
        destroy: () => void;
        pipe: <T>(t: T) => T;
      };
      res.statusCode = answer.status;
      res.headers = answer.headers ?? {};
      res.destroy = () => undefined;
      res.pipe = t => t;
      cb(res);
      if (answer.status < 300 || answer.status >= 400) {
        setImmediate(() => {
          if (answer.body) res.emit('data', answer.body);
          res.emit('end');
        });
      }
    };
    return req;
  }) as unknown as typeof http.request;
}

const publicLookup = async (host: string): Promise<string[]> =>
  host === 'internal.vn' ? ['10.0.0.5'] : ['203.0.113.9'].map(() => '8.8.8.8');

test('#3554 fetch: an internal address is refused before any request', async () => {
  const seen: string[] = [];
  const got = await fetchBody('https://internal.vn/', {
    maxBytes: 1000,
    lookup: publicLookup,
    requestImpl: fakeRequest({}, seen),
  });
  assert.equal(got, null);
  assert.deepEqual(seen, []);
  assert.equal(
    await fetchBody('http://169.254.169.254/latest', {
      maxBytes: 10,
      requestImpl: fakeRequest({}, seen),
    }),
    null
  );
  assert.equal(
    await fetchBody('file:///etc/passwd', { maxBytes: 10, requestImpl: fakeRequest({}, seen) }),
    null
  );
  assert.deepEqual(seen, []);
});

test('#3554 fetch: a redirect to an internal host is not followed; a public redirect is', async () => {
  const seen: string[] = [];
  const answers: Record<string, Answer> = {
    'https://acb.vn/': { status: 301, headers: { location: 'https://www.acb.vn/home' } },
    'https://www.acb.vn/home': {
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: Buffer.from('<html>ok</html>'),
    },
    'https://evil.vn/': { status: 302, headers: { location: 'https://internal.vn/admin' } },
  };
  const opts = { lookup: publicLookup, requestImpl: fakeRequest(answers, seen) };
  const page = await fetchPage('https://acb.vn/', opts);
  assert.equal(page?.url, 'https://www.acb.vn/home');
  assert.equal(page?.html, '<html>ok</html>');
  assert.equal(await fetchPage('https://evil.vn/', opts), null);
  assert.deepEqual(
    seen.filter(u => new URL(u).hostname === 'internal.vn'),
    []
  );
});

test('#3554 fetch: redirect loops stop, a non-html page is no page, the body is capped', async () => {
  const seen: string[] = [];
  const answers: Record<string, Answer> = {
    'https://loop.vn/': { status: 302, headers: { location: 'https://loop.vn/' } },
    'https://img.vn/': {
      status: 200,
      headers: { 'content-type': 'image/png' },
      body: Buffer.from('x'),
    },
    'https://big.vn/': {
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: Buffer.alloc(5000, 97),
    },
  };
  const opts = { lookup: publicLookup, requestImpl: fakeRequest(answers, seen) };
  assert.equal(await fetchBody('https://loop.vn/', { ...opts, maxBytes: 100 }), null);
  assert.equal(seen.filter(u => u === 'https://loop.vn/').length, MAX_REDIRECTS + 1);
  assert.equal(await fetchPage('https://img.vn/', opts), null);
  const big = await fetchBody('https://big.vn/', { ...opts, maxBytes: 1000 });
  assert.ok(big && big.bytes.length >= 1000 && big.bytes.length <= 5000);
  assert.equal(await fetchBody('https://missing.vn/', { ...opts, maxBytes: 100 }), null);
});

function streamingRequest(
  make: (res: PassThrough & { statusCode: number; headers: Record<string, string> }) => void
): typeof http.request {
  return ((_url: URL, _options: unknown, cb: (res: unknown) => void) => {
    const req = new EventEmitter() as EventEmitter & {
      end: () => void;
      destroy: (e?: Error) => void;
    };
    req.destroy = () => undefined;
    req.end = () => {
      const res = new PassThrough() as PassThrough & {
        statusCode: number;
        headers: Record<string, string>;
      };
      res.statusCode = 200;
      res.headers = { 'content-type': 'text/html', 'content-encoding': 'gzip' };
      (res as unknown as { complete: boolean }).complete = false;
      cb(res);
      setImmediate(() => make(res));
    };
    return req;
  }) as unknown as typeof http.request;
}

test('#3554 fetch: a connection that drops in the middle of a compressed body ends the fetch', async () => {
  const gz = zlib.gzipSync(Buffer.from('<html>'.repeat(500)));
  const started = Date.now();
  const got = await fetchBody('https://a.vn/', {
    maxBytes: 100_000,
    lookup: publicLookup,
    requestImpl: streamingRequest(res => {
      res.write(gz.subarray(0, 20));
      res.destroy(new Error('socket hang up'));
    }),
  });
  assert.equal(got, null);
  assert.ok(Date.now() - started < 3000);
});

test('#3554 fetch: a compressed body is read and a compression bomb stops at the cap', async () => {
  const body = Buffer.from('<html>hello</html>');
  const ok = await fetchBody('https://a.vn/', {
    maxBytes: 100_000,
    lookup: publicLookup,
    requestImpl: streamingRequest(res => {
      (res as unknown as { complete: boolean }).complete = true;
      res.end(zlib.gzipSync(body));
    }),
  });
  assert.equal(Buffer.from(ok!.bytes).toString(), '<html>hello</html>');
  const bomb = await fetchBody('https://a.vn/', {
    maxBytes: 50_000,
    lookup: publicLookup,
    requestImpl: streamingRequest(res => {
      (res as unknown as { complete: boolean }).complete = true;
      res.end(zlib.gzipSync(Buffer.alloc(20_000_000)));
    }),
  });
  assert.ok(bomb!.bytes.length >= 50_000 && bomb!.bytes.length < 5_000_000);
});
