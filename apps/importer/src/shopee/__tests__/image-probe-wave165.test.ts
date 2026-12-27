/**
 * Wave 165 hardening tests (DOS/Rate#5599):
 * - Special-use IPv6/IPv4 SSRF filter coverage and `isPublicAddress` input guards
 * - `resolveProbeTarget` URL validation, DNS timeout with unref'd timer, and dense address bounds
 * - `createPinnedLookup` empty/invalid address validation and 2-arg Node lookup signature
 * - `createPinnedFetch` malformed response headers, isolated finally destroys, and close fallback
 * - `probeImageUrlDetailed` options/timeout/response/Content-Type guards and own-property `failureReason`
 * - `selectWorkingImages` and `planMasterImages` non-array, sparse, oversized, non-plain, and probe-throw guards
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { describe, it } from 'node:test';
import {
  classifyProbeTarget,
  createPinnedFetch,
  createPinnedLookup,
  createTimedHostLookup,
  failureReason,
  isPublicAddress,
  planMasterImages,
  probeImageUrl,
  probeImageUrlDetailed,
  resolveProbeTarget,
  selectWorkingImages,
  type ImageProbe,
  type MasterImageState,
  type ProbeImageOptions,
} from '../image-probe.js';

const publicLookup = async (): Promise<string[]> => ['93.184.216.34'];

function withPollutedProto<T>(proto: object, key: string | number, value: unknown, fn: () => T): T {
  const prev = Object.getOwnPropertyDescriptor(proto, key);
  Object.defineProperty(proto, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: true,
  });
  try {
    return fn();
  } finally {
    if (prev) Object.defineProperty(proto, key, prev);
    else Reflect.deleteProperty(proto, key);
  }
}

async function withPollutedProtoAsync<T>(
  proto: object,
  key: string | number,
  value: unknown,
  fn: () => Promise<T>
): Promise<T> {
  const prev = Object.getOwnPropertyDescriptor(proto, key);
  Object.defineProperty(proto, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: true,
  });
  try {
    return await fn();
  } finally {
    if (prev) Object.defineProperty(proto, key, prev);
    else Reflect.deleteProperty(proto, key);
  }
}

describe('Wave 165 SSRF IP filters and isPublicAddress guards (DOS/Rate#5599)', () => {
  it('blocks special-use IPv6 ranges and IPv4 192.88.99.0/24 while preserving public ranges', () => {
    const blockedAddresses = [
      // Discard-only 0100::/64 (RFC 6666)
      '0100::',
      '0100::1',
      '100::ffff:ffff:ffff:ffff',
      // IETF Protocol Assignments 2001::/23
      '2001::1', // Teredo 2001:0000::/32
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      '2001:1::1', // Port Control Protocol Anycast
      '2001:2::1', // Benchmarking 2001:2::/48
      '2001:2:0:ffff::1',
      '2001:10::1', // ORCHID 2001:10::/28
      '2001:1f:ffff::1',
      '2001:20::1', // ORCHIDv2 2001:20::/28
      '2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff', // Upper edge of 2001::/23
      // Local-use NAT64 64:ff9b:1::/48 (RFC 8215)
      '64:ff9b:1::1',
      '64:ff9b:1:ffff::8.8.8.8',
      '0064:ff9b:0001::1234',
      // IPv4-translated ::ffff:0:0:0/96 (RFC 2765 SIIT)
      '::ffff:0:127.0.0.1',
      '::ffff:0:8.8.8.8',
      '::ffff:0:7f00:1',
      '::ffff:0:0808:0808',
      '0000:0000:0000:0000:ffff:0000:0808:0808',
      // Documentation 3fff::/20 (RFC 9637) and SRv6 SIDs 5f00::/16 (RFC 9602)
      '3fff::1',
      '3fff:0fff:ffff::1',
      '5f00::1',
      '5f00:ffff::1',
      // IPv4 6to4 relay anycast 192.88.99.0/24 (RFC 3068 / RFC 7526)
      '192.88.99.0',
      '192.88.99.1',
      '192.88.99.255',
      // Embedded 192.88.99.0/24 in IPv4-mapped, NAT64, and 6to4
      '::ffff:192.88.99.1',
      '64:ff9b::192.88.99.1',
      '2002:c058:6301::1',
    ];
    for (const ip of blockedAddresses) {
      assert.equal(isPublicAddress(ip), false, `expected blocked: ${ip}`);
    }

    const publicAddresses = [
      '93.184.216.34',
      '8.8.8.8',
      '192.88.98.255',
      '192.88.100.1',
      '2001:200::1', // First block above 2001::/23 (APNIC)
      '2001:4860:4860::8888',
      '2606:4700:4700::1111',
      '[2606:4700:4700::1111]',
      '0100:0:0:1::1', // Outside 0100::/64
      '64:ff9b::8.8.8.8', // Well-known NAT64 with public IPv4
      '::ffff:8.8.8.8', // IPv4-mapped public IPv4
    ];
    for (const ip of publicAddresses) {
      assert.equal(isPublicAddress(ip), true, `expected public: ${ip}`);
    }
  });

  it('guards isPublicAddress against non-string, oversized, control-char, and malformed inputs', () => {
    const badInputs: unknown[] = [
      null,
      undefined,
      42,
      true,
      {},
      ['8.8.8.8'],
      Symbol('ip'),
      '',
      ' ',
      '8.8.8.8\n',
      '8.8.8.8\r',
      '\t8.8.8.8',
      '8.8.8.8\0',
      '8.8.8.8\x1b',
      '8.8.8.8\x7f',
      '8.8.8.8\uD800',
      '\uDC008.8.8.8',
      '0'.repeat(100),
      `[${'a'.repeat(100)}]`,
      '[8.8.8.8]',
      '[2606:4700::1111',
      '2606:4700::1111]',
      '2606:4700:4700::1111%eth0',
      '08.8.8.8',
      '010.0.0.1',
    ];
    for (const input of badInputs) {
      assert.equal(isPublicAddress(input as string), false, `expected false for ${String(input)}`);
    }
  });
});

describe('Wave 165 resolveProbeTarget and DNS lookup guards (DOS/Rate#5599)', () => {
  it('blocks non-string, oversized, control-char, and lone-surrogate URLs without calling lookup', async () => {
    let lookupCalls = 0;
    const countingLookup = async (): Promise<string[]> => {
      lookupCalls += 1;
      return ['93.184.216.34'];
    };

    const badUrls: unknown[] = [
      null,
      undefined,
      123,
      {},
      ['https://cdn.example/a.png'],
      '',
      'https://cdn.example/\ta.png',
      'https://cdn.example/\ra.png',
      'https://cdn.example/\na.png',
      'https://cdn.example/\0a.png',
      'https://cdn.example/\u007fa.png',
      'https://cdn.example/\u0085a.png',
      'https://cdn.example/hi\uD800.png',
      'https://cdn.example/lo\uDC00.png',
      'https://[2001:0::1]/teredo.png',
      'https://[0100::1]/discard.png',
      'https://[64:ff9b:1::1]/nat64-local.png',
      'https://[::ffff:0:8.8.8.8]/siit.png',
      'https://192.88.99.1/6to4-relay.png',
    ];

    for (const raw of badUrls) {
      const target = await resolveProbeTarget(raw as string, countingLookup);
      assert.deepEqual(target, { kind: 'blocked' }, `expected blocked for ${String(raw)}`);
    }

    // Oversized URLs fail closed as unresolved (never fetched, never falsely marked dead)
    const oversizedUrl = `https://cdn.example/${'a'.repeat(4100)}.png`;
    assert.deepEqual(await resolveProbeTarget(oversizedUrl, countingLookup), {
      kind: 'unresolved',
    });
    assert.equal(lookupCalls, 0, 'lookup must not be invoked for rejected rawUrl inputs');
  });

  it('rejects sparse, non-array, oversized, or non-string lookup results without .every bypass', async () => {
    // Sparse array with no own elements (Array.prototype.every would return true!)
    const sparseOnly = new Array<string>(3);
    assert.deepEqual(
      await resolveProbeTarget('https://cdn.example/a.png', async () => sparseOnly),
      { kind: 'blocked' }
    );

    // Sparse array with a hole after a public IP
    const sparseTail: string[] = [];
    sparseTail[0] = '93.184.216.34';
    sparseTail.length = 2;
    assert.deepEqual(
      await resolveProbeTarget('https://cdn.example/a.png', async () => sparseTail),
      { kind: 'blocked' }
    );

    // Sparse array even when Array.prototype is polluted with a public IP
    await withPollutedProtoAsync(Array.prototype, 1, '93.184.216.34', async () => {
      assert.deepEqual(
        await resolveProbeTarget('https://cdn.example/a.png', async () => sparseTail),
        { kind: 'blocked' }
      );
    });

    // Non-array lookup results
    for (const badResult of [
      null,
      undefined,
      '93.184.216.34',
      42,
      { 0: '93.184.216.34', length: 1 },
    ]) {
      assert.deepEqual(
        await resolveProbeTarget(
          'https://cdn.example/a.png',
          async () => badResult as unknown as string[]
        ),
        { kind: 'unresolved' }
      );
    }

    // Oversized lookup result (> 64 addresses)
    const oversized = Array.from({ length: 65 }, () => '93.184.216.34');
    assert.deepEqual(await resolveProbeTarget('https://cdn.example/a.png', async () => oversized), {
      kind: 'unresolved',
    });

    // Non-string entries and special-use IPv6 entries fail closed
    assert.deepEqual(
      await resolveProbeTarget('https://cdn.example/a.png', async () => [
        '93.184.216.34',
        123 as unknown as string,
      ]),
      { kind: 'blocked' }
    );
    assert.deepEqual(
      await resolveProbeTarget('https://cdn.example/a.png', async () => [
        '93.184.216.34',
        '2001:2::1',
      ]),
      { kind: 'blocked' }
    );

    // Invalid non-function lookup parameter degrades cleanly to unresolved
    assert.deepEqual(
      await resolveProbeTarget(
        'https://cdn.example/a.png',
        'bad' as unknown as typeof publicLookup
      ),
      { kind: 'unresolved' }
    );
  });

  it('times out hanging DNS lookups via unref-ed timer and suppresses late rejections', async () => {
    let unrefCalled = false;
    const origSetTimeout = globalThis.setTimeout;
    const patchedSetTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      const handle = origSetTimeout(fn, ms, ...rest);
      const origUnref = handle.unref.bind(handle);
      handle.unref = () => {
        unrefCalled = true;
        return origUnref();
      };
      return handle;
    }) as typeof setTimeout;

    let rejectLate!: (err: Error) => void;
    const hangingLookup = createTimedHostLookup(
      () =>
        new Promise<string[]>((_resolve, reject) => {
          rejectLate = reject;
        }),
      100
    );

    globalThis.setTimeout = patchedSetTimeout;
    // Keep the event loop ref'd on Node 22 while awaiting the intentionally unref'd DNS timeout.
    const keepAlive = setInterval(() => {}, 1000);
    try {
      const started = Date.now();
      const target = await resolveProbeTarget('https://hang.example/pic.png', hangingLookup);
      const elapsed = Date.now() - started;
      assert.deepEqual(target, { kind: 'unresolved' });
      assert.equal(unrefCalled, true, 'DNS timeout timer must call unref()');
      assert.ok(elapsed >= 80 && elapsed < 2000, `expected ~100ms timeout, got ${elapsed}ms`);

      // Trigger a late rejection from the abandoned lookup; must not cause unhandledRejection.
      rejectLate(new Error('late ENOTFOUND'));
      await new Promise(resolve => origSetTimeout(resolve, 20));
    } finally {
      clearInterval(keepAlive);
      globalThis.setTimeout = origSetTimeout;
    }

    // Fast lookup resolves normally and classifies as public
    const fastLookup = createTimedHostLookup(async () => ['93.184.216.34'], 500);
    assert.equal(await classifyProbeTarget('https://fast.example/pic.png', fastLookup), 'public');
  });
});

describe('Wave 165 createPinnedLookup and createPinnedFetch hardening (DOS/Rate#5599)', () => {
  it('validates addresses eagerly and supports Node 2-arg and 3-arg lookup signatures', () => {
    assert.throws(() => createPinnedLookup([]), RangeError);
    assert.throws(() => createPinnedLookup(null as unknown as string[]), RangeError);
    assert.throws(
      () => createPinnedLookup(Array.from({ length: 65 }, () => '93.184.216.34')),
      RangeError
    );

    const sparse: string[] = [];
    sparse[0] = '93.184.216.34';
    sparse.length = 2;
    assert.throws(() => createPinnedLookup(sparse), TypeError);
    assert.throws(() => createPinnedLookup(['not-an-ip']), TypeError);
    assert.throws(() => createPinnedLookup(['93.184.216.34', '127.0.0.1\n']), TypeError);
    assert.throws(() => createPinnedLookup(['[8.8.8.8]']), TypeError);

    // Mutating the input array after creation must not affect the lookup
    const source = ['2606:4700::1111', '93.184.216.34', '93.184.216.34'];
    const lookup = createPinnedLookup(source);
    source[0] = '127.0.0.1';
    source.length = 0;

    // 2-arg signature: lookup(hostname, cb)
    let twoArgResult: unknown;
    lookup('cdn.example', (err, address, family) => {
      twoArgResult = [err, address, family];
    });
    assert.deepEqual(twoArgResult, [null, '2606:4700::1111', 6]);

    // 3-arg numeric family signature: lookup(hostname, 4, cb)
    let numericOptResult: unknown;
    lookup('cdn.example', 4, (err, address, family) => {
      numericOptResult = [err, address, family];
    });
    assert.deepEqual(numericOptResult, [null, '2606:4700::1111', 6]);

    // 3-arg { all: true } returns deduplicated defensive copies
    let allResult: unknown;
    lookup('cdn.example', { all: true }, (err, address) => {
      assert.equal(err, null);
      allResult = address;
    });
    assert.deepEqual(allResult, [
      { address: '2606:4700::1111', family: 6 },
      { address: '93.184.216.34', family: 4 },
    ]);

    // Polluted Object.prototype.all must not flip default single-address lookup into all-mode
    withPollutedProto(Object.prototype, 'all', true, () => {
      let single: unknown;
      lookup('cdn.example', {}, (_err, address, family) => {
        single = [address, family];
      });
      assert.deepEqual(single, ['2606:4700::1111', 6]);
    });
  });

  it('skips invalid response header names/values while preserving valid headers in createPinnedFetch', async () => {
    assert.throws(
      () => createPinnedFetch(['93.184.216.34'], 'bad' as unknown as typeof http.request),
      TypeError
    );

    const sparseHeaderArray: string[] = [];
    sparseHeaderArray[0] = 'ok-val';
    sparseHeaderArray.length = 2;

    const rawHeaders: Record<string, unknown> = {
      'content-type': 'image/png',
      'bad header name': 'value',
      '': 'empty-name',
      'x-crlf': 'good\r\nX-Injected: bad',
      'x-nul': 'good\0bad',
      'x-esc': 'good\x1bbad',
      'x-unicode': 'snowman \u2603',
      'x-array': ['first', 'bad\r\nsecond', 'third'],
      'x-sparse': sparseHeaderArray,
      'x-valid': 'kept',
    };
    Object.defineProperty(rawHeaders, 'x-throwing', {
      enumerable: true,
      get() {
        throw new Error('header getter boom');
      },
    });

    const requestImpl = ((_url: URL, _opts: unknown, cb: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => undefined;
      req.end = () => {
        cb({
          statusCode: 200,
          headers: rawHeaders,
          on() {},
          destroy() {},
        });
      };
      return req;
    }) as unknown as typeof http.request;

    const pinnedFetch = createPinnedFetch(['93.184.216.34'], requestImpl);
    const res = await pinnedFetch('https://cdn.example/pic.png');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('x-valid'), 'kept');
    assert.equal(res.headers.get('x-array'), 'first, third');
    assert.equal(res.headers.get('x-sparse'), 'ok-val');
    assert.equal(res.headers.get('x-crlf'), null);
    assert.equal(res.headers.get('x-nul'), null);
    assert.equal(res.headers.get('x-esc'), null);
    assert.equal(res.headers.get('x-unicode'), null);
  });

  it('guards res.destroy() and req.destroy() individually in finally', async () => {
    let reqDestroyed = false;
    const requestImpl = ((_url: URL, _opts: unknown, cb: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => {
        reqDestroyed = true;
        throw new Error('req.destroy boom');
      };
      req.end = () => {
        cb({
          statusCode: 200,
          headers: { 'content-type': 'image/jpeg' },
          on() {},
          destroy() {
            throw new Error('res.destroy boom');
          },
        });
      };
      return req;
    }) as unknown as typeof http.request;

    const pinnedFetch = createPinnedFetch(['93.184.216.34'], requestImpl);
    const res = await pinnedFetch('https://cdn.example/pic.jpg');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(reqDestroyed, true, 'req.destroy() must still run when res.destroy() throws');
  });

  it('settles cleanly via req.on("close") fallback when request closes without response or error', async () => {
    const silentCloseRequestImpl = ((_url: URL, _opts: unknown, _cb: (res: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => undefined;
      req.end = () => {
        setImmediate(() => req.emit('close'));
      };
      return req;
    }) as unknown as typeof http.request;

    const pinnedFetch = createPinnedFetch(['93.184.216.34'], silentCloseRequestImpl);
    await assert.rejects(
      () => pinnedFetch('https://cdn.example/closed.png'),
      /request closed before response/
    );

    // When AbortSignal caused the close, the abort reason is preserved so failureReason reports timeout
    const abortCloseRequestImpl = ((
      _url: URL,
      opts: { signal?: AbortSignal },
      _cb: (res: unknown) => void
    ) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => undefined;
      req.end = () => {
        opts.signal?.addEventListener('abort', () => req.emit('close'), { once: true });
      };
      return req;
    }) as unknown as typeof http.request;

    // Keep the event loop ref'd on Node 22 while awaiting AbortSignal.timeout(100).
    const keepAlive = setInterval(() => {}, 1000);
    let detail;
    try {
      detail = await probeImageUrlDetailed('https://cdn.example/stalled.png', {
        lookup: publicLookup,
        requestImpl: abortCloseRequestImpl,
        timeoutMs: 100,
      });
    } finally {
      clearInterval(keepAlive);
    }
    assert.deepEqual(detail, { verdict: 'unknown', reason: 'timeout' });
  });
});

describe('Wave 165 probeImageUrlDetailed and failureReason guards (DOS/Rate#5599)', () => {
  it('handles null, non-plain, throwing-getter, and prototype-polluted options safely', async () => {
    // Non-plain options never crash even on blocked URLs
    for (const badOpts of [null, undefined, 42, 'opts', [], new Date()]) {
      const detail = await probeImageUrlDetailed(
        'http://127.0.0.1/a.png',
        badOpts as unknown as ProbeImageOptions
      );
      assert.deepEqual(detail, { verdict: 'dead', reason: 'blocked address or scheme' });
      assert.equal(
        await probeImageUrl('http://127.0.0.1/a.png', badOpts as unknown as ProbeImageOptions),
        'dead'
      );
    }

    // Throwing getters on options fall back to defaults without crashing
    const throwingOpts: Record<string, unknown> = {
      lookup: publicLookup,
      fetchImpl: async () =>
        new Response(null, { status: 200, headers: { 'content-type': 'image/png' } }),
    };
    Object.defineProperty(throwingOpts, 'timeoutMs', {
      enumerable: true,
      get() {
        throw new Error('timeoutMs getter boom');
      },
    });
    assert.deepEqual(
      await probeImageUrlDetailed('https://cdn.example/a.png', throwingOpts as ProbeImageOptions),
      { verdict: 'ok' }
    );

    // Polluted Object.prototype.fetchImpl must be ignored
    await withPollutedProtoAsync(
      Object.prototype,
      'fetchImpl',
      async () => new Response(null, { status: 404 }),
      async () => {
        const res = await probeImageUrlDetailed('https://cdn.example/a.png', {
          lookup: publicLookup,
          requestImpl: ((_u: URL, _o: unknown, cb: (r: unknown) => void) => {
            const req = new EventEmitter() as EventEmitter & {
              end: () => void;
              destroy: () => void;
            };
            req.destroy = () => undefined;
            req.end = () =>
              cb({
                statusCode: 200,
                headers: { 'content-type': 'image/webp' },
                on() {},
                destroy() {},
              });
            return req;
          }) as unknown as typeof http.request,
        });
        assert.deepEqual(res, { verdict: 'ok' });
      }
    );

    // Invalid non-function fetchImpl / requestImpl / lookup fail closed
    assert.deepEqual(
      await probeImageUrlDetailed('https://cdn.example/a.png', {
        lookup: publicLookup,
        fetchImpl: 'not-a-fn' as unknown as typeof fetch,
      }),
      { verdict: 'unknown', reason: 'request failed' }
    );
    assert.deepEqual(
      await probeImageUrlDetailed('https://cdn.example/a.png', {
        lookup: publicLookup,
        requestImpl: 123 as unknown as typeof http.request,
      }),
      { verdict: 'unknown', reason: 'request failed' }
    );
    assert.deepEqual(
      await probeImageUrlDetailed('https://cdn.example/a.png', {
        lookup: 123 as unknown as typeof publicLookup,
      }),
      { verdict: 'unknown', reason: 'host did not resolve' }
    );
  });

  it('clamps invalid or extreme timeoutMs values so AbortSignal.timeout never throws', async () => {
    for (const badTimeout of [
      NaN,
      Infinity,
      -Infinity,
      -50,
      0,
      1,
      9_999_999_999,
      '8000' as unknown as number,
    ]) {
      const detail = await probeImageUrlDetailed('https://cdn.example/a.png', {
        lookup: publicLookup,
        timeoutMs: badTimeout,
        fetchImpl: (async (_url, init) => {
          assert.ok(init?.signal instanceof AbortSignal);
          assert.equal(init.signal.aborted, false);
          return new Response(null, { status: 200, headers: { 'content-type': 'image/png' } });
        }) as typeof fetch,
      });
      assert.deepEqual(detail, { verdict: 'ok' }, `timeoutMs=${String(badTimeout)}`);
    }
  });

  it('guards against malformed custom fetchImpl response shapes', async () => {
    const malformedResponses: unknown[] = [
      null,
      undefined,
      42,
      '200',
      {},
      { status: 404 }, // missing headers
      { status: 404, headers: null },
      { status: 200, headers: {} }, // missing headers.get
      { status: '200', headers: new Headers({ 'content-type': 'image/png' }) },
      { status: 99, headers: new Headers() },
      { status: 600, headers: new Headers() },
      { status: 200.5, headers: new Headers({ 'content-type': 'image/png' }) },
      { status: Number.NaN, headers: new Headers({ 'content-type': 'image/png' }) },
      {
        status: 200,
        headers: {
          get() {
            return 12345;
          },
        },
      },
      {
        status: 200,
        headers: {
          get() {
            throw new Error('headers.get boom');
          },
        },
      },
    ];

    for (const badRes of malformedResponses) {
      const detail = await probeImageUrlDetailed('https://cdn.example/a.png', {
        lookup: publicLookup,
        fetchImpl: (async () => badRes as Response) as typeof fetch,
      });
      assert.deepEqual(detail, { verdict: 'unknown', reason: 'request failed' });
    }
  });

  it('sanitizes and bounds remote Content-Type values and keeps non-strict image/* variants unknown', async () => {
    const probeType = async (rawContentType: string) =>
      probeImageUrlDetailed('https://cdn.example/a.png', {
        lookup: publicLookup,
        fetchImpl: (async () =>
          ({
            status: 200,
            headers: { get: () => rawContentType },
          }) as unknown as Response) as typeof fetch,
      });

    // Non-strict image/* labels (mobile/S3 uploads, duplicate headers, empty subtype) stay unknown
    for (const nonStrictImageType of [
      'image/',
      'image/*',
      'image/jpeg,image/jpeg',
      'image/jpeg charset=utf-8',
    ]) {
      const res = await probeType(nonStrictImageType);
      assert.equal(res.verdict, 'unknown', `expected unknown for ${nonStrictImageType}`);
      assert.ok((res.reason ?? '').startsWith('http 200 content-type '));
    }

    // Trailing CRLF injection in image/* degrades to unknown with sanitized reason
    const crlfImage = await probeType('image/png\r\nX-Injected: yes');
    assert.equal(crlfImage.verdict, 'unknown');
    assert.equal(crlfImage.reason, 'http 200 content-type image/png');
    assert.ok(!/[\r\n]/.test(crlfImage.reason ?? ''));

    // CRLF log injection in text/html drops injected lines
    const crlfHtml = await probeType('text/html\r\n{"event":"forged"}');
    assert.deepEqual(crlfHtml, { verdict: 'dead', reason: 'http 200 content-type text/html' });

    // ANSI escape and control chars are stripped; all-garbage becomes "invalid"
    const ansiType = await probeType('\u001b[31m\u001b[0m\x00\x01');
    assert.deepEqual(ansiType, { verdict: 'dead', reason: 'http 200 content-type invalid' });

    // Lone surrogates never leak into reason
    const surrogateType = await probeType('text/plain\uD800\uDC00\uD800');
    assert.equal(surrogateType.verdict, 'dead');
    assert.equal(/[\uD800-\uDFFF]/.test(surrogateType.reason ?? ''), false);

    // Oversized Content-Type is strictly bounded
    const hugeType = await probeType(`application/${'x'.repeat(5000)}`);
    assert.equal(hugeType.verdict, 'dead');
    assert.ok(
      (hugeType.reason ?? '').length <= 96,
      `reason too long: ${(hugeType.reason ?? '').length}`
    );
  });

  it('reads failureReason fields as own properties without walking Object.prototype', () => {
    withPollutedProto(Object.prototype, 'name', 'TimeoutError', () => {
      assert.equal(failureReason({}), 'request failed');
      assert.equal(failureReason(new Error('plain')), 'request failed');
      // Real DOMException still resolves to timeout
      assert.equal(failureReason(new DOMException('timed out', 'TimeoutError')), 'timeout');
      assert.equal(failureReason(new DOMException('aborted', 'AbortError')), 'timeout');
      // Own name still resolves to timeout
      assert.equal(failureReason({ name: 'TimeoutError' }), 'timeout');
    });

    withPollutedProto(Object.prototype, 'code', 'ECONNRESET', () => {
      assert.equal(failureReason({}), 'request failed');
      assert.equal(failureReason(new Error('plain')), 'request failed');
      // Own code still works
      assert.equal(
        failureReason(Object.assign(new Error('reset'), { code: 'ECONNREFUSED' })),
        'request failed (ECONNREFUSED)'
      );
    });

    withPollutedProto(Object.prototype, 'cause', { code: 'POLLUTED_CAUSE' }, () => {
      assert.equal(failureReason(new Error('plain')), 'request failed');
      assert.equal(
        failureReason(
          Object.assign(new TypeError('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } })
        ),
        'request failed (CERT_HAS_EXPIRED)'
      );
    });
  });
});

describe('Wave 165 selectWorkingImages and planMasterImages batch guards (DOS/Rate#5599)', () => {
  it('guards selectWorkingImages against non-arrays, sparse holes, oversized inputs, and probe throws', async () => {
    const okProbe: ImageProbe = async () => 'ok';

    // Non-arrays (including strings, which are iterable) return empty results safely
    for (const bad of [null, undefined, 'https://cdn.example/a.png', 123, {}]) {
      assert.deepEqual(await selectWorkingImages(bad as unknown as string[], okProbe), {
        images: [],
        dead: [],
        deadDetails: [],
        unprobed: 0,
      });
    }

    // Sparse arrays, non-strings, empty strings, and polluted Array.prototype holes are ignored
    const sparse: unknown[] = [];
    sparse[0] = 'https://cdn.example/a.png';
    sparse[2] = null;
    sparse[3] = '';
    sparse[4] = 42;
    sparse[5] = 'https://cdn.example/b.png';
    sparse.length = 8;

    await withPollutedProtoAsync(
      Array.prototype,
      1,
      'https://evil.example/polluted.png',
      async () => {
        const res = await selectWorkingImages(sparse as string[], okProbe);
        assert.deepEqual(res.images, ['https://cdn.example/a.png', 'https://cdn.example/b.png']);
        assert.deepEqual(res.dead, []);
      }
    );

    // Oversized sparse input (length 1_000_000) finishes quickly without OOM
    const hugeSparse = new Array<string>(1_000_000);
    hugeSparse[0] = 'https://cdn.example/first.png';
    const hugeRes = await selectWorkingImages(hugeSparse, okProbe);
    assert.deepEqual(hugeRes.images, ['https://cdn.example/first.png']);

    // Per-URL sync throw, async rejection, and malformed verdict degrade only that URL to unknown
    const flakyProbe: ImageProbe = (url => {
      if (url === 'https://cdn.example/sync-throw.png') {
        throw new Error('sync boom');
      }
      if (url === 'https://cdn.example/async-reject.png') {
        return Promise.reject(new Error('async boom'));
      }
      if (url === 'https://cdn.example/dead.png') {
        return Promise.resolve({ verdict: 'dead', reason: 'http 404' });
      }
      if (url === 'https://cdn.example/weird-return.png') {
        return Promise.resolve({ verdict: 'not-a-verdict' } as unknown as 'ok');
      }
      return Promise.resolve('ok');
    }) as ImageProbe;

    const batch = await selectWorkingImages(
      [
        'https://cdn.example/ok.png',
        'https://cdn.example/sync-throw.png',
        'https://cdn.example/dead.png',
        'https://cdn.example/async-reject.png',
        'https://cdn.example/weird-return.png',
      ],
      flakyProbe
    );
    assert.deepEqual(batch.images, [
      'https://cdn.example/ok.png',
      'https://cdn.example/sync-throw.png',
      'https://cdn.example/async-reject.png',
      'https://cdn.example/weird-return.png',
    ]);
    assert.deepEqual(batch.dead, ['https://cdn.example/dead.png']);
    assert.deepEqual(batch.deadDetails, [
      { url: 'https://cdn.example/dead.png', reason: 'http 404' },
    ]);

    // Non-function probe conservatively keeps all valid URLs
    const noProbe = await selectWorkingImages(
      ['https://cdn.example/a.png'],
      null as unknown as ImageProbe
    );
    assert.deepEqual(noProbe.images, ['https://cdn.example/a.png']);
    assert.deepEqual(noProbe.dead, []);
  });

  it('guards planMasterImages against non-plain master, malformed/oversized listingImages, and probe throws', async () => {
    const okProbe: ImageProbe = async () => 'ok';

    // Non-plain master with non-array listingImages degrades cleanly to action: 'none'
    for (const badMaster of [null, undefined, 'bad', 123, [], new Date()]) {
      const plan = await planMasterImages(
        badMaster as unknown as MasterImageState,
        null as unknown as string[][],
        okProbe
      );
      assert.deepEqual(plan, {
        action: 'none',
        images: [],
        thumbnail: null,
        dead: [],
        deadDetails: [],
        kept: 0,
        unprobed: 0,
        fromListing: false,
      });
    }

    // Polluted Object.prototype.thumbnail / images must not leak into master state
    await withPollutedProtoAsync(
      Object.prototype,
      'thumbnail',
      'https://evil.example/thumb.png',
      async () => {
        const plan = await planMasterImages({} as unknown as MasterImageState, [], okProbe);
        assert.equal(plan.action, 'none');
        assert.equal(plan.thumbnail, null);
      }
    );

    // Sparse / malformed / oversized nested listingImages still recover valid listing URLs safely
    const hugeInner = new Array<string>(1_000_000);
    hugeInner[0] = 'https://cdn.example/live-1.png';
    hugeInner[2] = 'https://cdn.example/live-2.png';

    const outerListing = new Array<unknown>(100_000);
    outerListing[0] = null;
    outerListing[1] = 'not-an-array';
    outerListing[2] = hugeInner;

    const throwingForOne: ImageProbe = async url => {
      if (url === 'https://cdn.example/dead-own.png')
        return { verdict: 'dead', reason: 'http 404' };
      if (url === 'https://cdn.example/live-1.png') throw new Error('transient CDN crash');
      return 'ok';
    };

    const recovered = await planMasterImages(
      {
        images: ['https://cdn.example/dead-own.png'],
        thumbnail: 'https://cdn.example/dead-own.png',
      },
      outerListing as unknown as string[][],
      throwingForOne
    );
    assert.equal(recovered.action, 'replace');
    assert.equal(recovered.fromListing, true);
    assert.deepEqual(recovered.images, [
      'https://cdn.example/live-1.png',
      'https://cdn.example/live-2.png',
    ]);
    assert.equal(recovered.thumbnail, 'https://cdn.example/live-1.png');
    assert.deepEqual(recovered.dead, ['https://cdn.example/dead-own.png']);
  });
});
