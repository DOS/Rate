/**
 * Wave 125 regression tests (DOS/Rate#5067):
 * - official-site-fetch.ts: origin-keyed redirect cookie jar blocks HTTPS->HTTP
 *   downgrade cookie leaks, preserves same-origin HTTPS bot-check cookies,
 *   honors Max-Age=0 / negative Max-Age deletions, caps per-origin cookies at 20,
 *   and caps serialized Cookie header length at 4096 bytes.
 * - http-bounded-body.ts, ai-spec-enricher.ts, and attest-product-origins.ts:
 *   reject response.json() fallback returning undefined / function / Symbol /
 *   unserializable values with SyntaxError and release the response body.
 * - ai-spec-enricher.ts (readResponseTextBounded & readResponseJsonBounded) and
 *   attest-product-origins.ts: fail closed when response.text() resolves to a
 *   non-string and release the response body in finally on all exits.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { Hex32, HexAddress } from '@repo/shared-data/origin';
import {
  ZERO_ADDRESS,
  ZERO_BYTES32,
  createDefaultChainTransport,
  type EasAttestTxRequest,
} from '../../origin/attest-product-origins.js';
import { readResponseJsonBounded, readResponseTextBounded } from '../ai-spec-enricher.js';
import { readBoundedJsonValue } from '../http-bounded-body.js';
import {
  MAX_COOKIES_PER_ORIGIN,
  MAX_COOKIE_HEADER_BYTES,
  fetchBody,
} from '../official-site-fetch.js';

const publicLookup = async (): Promise<string[]> => ['93.184.216.34'];

const KEY_HEX: Hex32 = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SCHEMA_UID: Hex32 = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const CONTRACT_ADDR: HexAddress = '0x1111111111111111111111111111111111111111';

const SAMPLE_ATTEST_REQUEST: EasAttestTxRequest = {
  chainId: 3939,
  contractAddress: CONTRACT_ADDR,
  schemaUid: SCHEMA_UID,
  recipient: ZERO_ADDRESS,
  expirationTime: 1_831_536_000,
  revocable: true,
  refUid: ZERO_BYTES32,
  encodedData: '0x1234',
  calldata: '0x1234',
  idempotencyKey: KEY_HEX,
  payload: {
    masterProductHash: KEY_HEX,
    gtin14: '08934588012112',
    originCountry: 'VN',
    originCountryBytes2: '0x564e',
    certBundleHash: KEY_HEX,
    issuerOrgHash: KEY_HEX,
    verifierTier: 1,
    activeCertCount: 1,
    verifiedAt: 1_800_000_000,
  },
};

function withRelayerEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevUrl = process.env.DOS_CHAIN_RELAYER_URL;
  const prevToken = process.env.DOS_CHAIN_RELAYER_TOKEN;
  process.env.DOS_CHAIN_RELAYER_URL = 'https://relayer.dos.me/api/v1/eas';
  process.env.DOS_CHAIN_RELAYER_TOKEN = 'test-relayer-token-1234567890';
  return fn().finally(() => {
    if (prevUrl === undefined) delete process.env.DOS_CHAIN_RELAYER_URL;
    else process.env.DOS_CHAIN_RELAYER_URL = prevUrl;
    if (prevToken === undefined) delete process.env.DOS_CHAIN_RELAYER_TOKEN;
    else process.env.DOS_CHAIN_RELAYER_TOKEN = prevToken;
  });
}

interface HopAnswer {
  status: number;
  headers?: Record<string, string | string[]>;
  body?: string;
}

interface RecordedHop {
  url: string;
  cookie: string | undefined;
}

function createRedirectMockRequest(
  hops: readonly HopAnswer[],
  recorded: RecordedHop[]
): typeof http.request {
  let hopIndex = 0;
  return ((url: URL, options: http.RequestOptions, cb: (res: unknown) => void) => {
    const headers = (options.headers ?? {}) as Record<string, string | undefined>;
    recorded.push({ url: url.toString(), cookie: headers.cookie });
    const answer = hops[hopIndex++] ?? { status: 404 };
    const req = new EventEmitter() as EventEmitter & {
      end: () => void;
      destroy: () => void;
    };
    req.destroy = () => undefined;
    req.end = () => {
      const res = new PassThrough() as PassThrough & {
        statusCode: number;
        headers: Record<string, string | string[]>;
        complete: boolean;
      };
      res.statusCode = answer.status;
      res.headers = answer.headers ?? {};
      res.complete = true;
      cb(res);
      if (answer.status >= 200 && answer.status < 300) {
        setImmediate(() => {
          res.end(Buffer.from(answer.body ?? 'ok'));
        });
      }
    };
    return req;
  }) as unknown as typeof http.request;
}

describe('official-site-fetch redirect cookie jar hardening (DOS/Rate#5067)', () => {
  it('never transmits Secure or plain HTTPS cookies across an HTTPS-to-HTTP downgrade redirect', async () => {
    const recorded: RecordedHop[] = [];
    const got = await fetchBody('https://example.com/start', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'http://example.com/downgrade',
              'set-cookie': [
                'secure_sid=secret123; Path=/; Secure; HttpOnly',
                'plain_https=token456; Path=/',
              ],
            },
          },
          {
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html>downgraded</html>',
          },
        ],
        recorded
      ),
    });

    assert.ok(got);
    assert.equal(got.url, 'http://example.com/downgrade');
    assert.equal(recorded.length, 2);
    assert.equal(recorded[0]!.cookie, undefined);
    assert.equal(recorded[1]!.cookie, undefined);
  });

  it('preserves bot-check cookies across same-origin HTTPS redirects and isolates cross-port / cross-host hops', async () => {
    // 1. Same-origin HTTPS -> HTTPS preserves cookies (including Secure).
    const sameOriginRecorded: RecordedHop[] = [];
    const sameOrigin = await fetchBody('https://example.com/challenge', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com/final',
              'set-cookie': ['bot_check=passed; Path=/; Secure; HttpOnly', 'theme=dark'],
            },
          },
          {
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html>verified</html>',
          },
        ],
        sameOriginRecorded
      ),
    });
    assert.ok(sameOrigin);
    assert.equal(sameOriginRecorded[0]!.cookie, undefined);
    assert.equal(sameOriginRecorded[1]!.cookie, 'bot_check=passed; theme=dark');

    // 2. Cross-port HTTPS:8443 -> HTTPS:443 does not leak cookies.
    const crossPortRecorded: RecordedHop[] = [];
    const crossPort = await fetchBody('https://example.com:8443/start', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com/final',
              'set-cookie': ['port_cookie=secret; Path=/'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        crossPortRecorded
      ),
    });
    assert.ok(crossPort);
    assert.equal(crossPortRecorded[1]!.cookie, undefined);

    // 3. Cross-host HTTPS redirect does not leak cookies.
    const crossHostRecorded: RecordedHop[] = [];
    const crossHost = await fetchBody('https://brand-a.example/start', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://brand-b.example/final',
              'set-cookie': ['host_cookie=secret; Path=/'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        crossHostRecorded
      ),
    });
    assert.ok(crossHost);
    assert.equal(crossHostRecorded[1]!.cookie, undefined);
  });

  it('never transmits cookies marked Secure over an HTTP hop', async () => {
    const recorded: RecordedHop[] = [];
    const got = await fetchBody('http://example.com/step1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'http://example.com/step2',
              'set-cookie': ['secret=nope; Secure', 'public_ok=yes; Path=/'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        recorded
      ),
    });
    assert.ok(got);
    assert.equal(recorded[1]!.cookie, 'public_ok=yes');
  });

  it('honors Max-Age=0, negative Max-Age, and past Expires cookie deletions', async () => {
    const recorded: RecordedHop[] = [];
    const got = await fetchBody('https://example.com/hop1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com/hop2',
              'set-cookie': [
                'a=1; Path=/',
                'b=2; Path=/',
                'c=3; Path=/',
                'd=4; Path=/',
                'never_set=x; Max-Age=0',
              ],
            },
          },
          {
            status: 302,
            headers: {
              location: 'https://example.com/hop3',
              'set-cookie': [
                'a=; Max-Age=0',
                'b=gone; max-age=-10',
                'c=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
                'd=kept; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
              ],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        recorded
      ),
    });

    assert.ok(got);
    assert.equal(recorded.length, 3);
    assert.equal(recorded[1]!.cookie, 'a=1; b=2; c=3; d=4');
    assert.equal(recorded[2]!.cookie, 'd=kept');
  });

  it('caps stored cookies per origin at 20 and rejects control characters', async () => {
    const setCookies: string[] = [];
    for (let i = 1; i <= 25; i += 1) {
      setCookies.push(`c${String(i).padStart(2, '0')}=v${i}`);
    }
    setCookies.push('bad\r\nname=1', 'badval=abc\r\nX-Evil: 1');

    const recorded: RecordedHop[] = [];
    const got = await fetchBody('https://example.com/hop1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com/hop2',
              'set-cookie': setCookies,
            },
          },
          {
            status: 302,
            headers: {
              location: 'https://example.com/hop3',
              // Updating existing c01 and deleting c02 frees one slot for c26.
              'set-cookie': ['c01=updated', 'c02=; Max-Age=0', 'c26=added', 'c27=overflow'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        recorded
      ),
    });

    assert.ok(got);
    const hop2Pairs = (recorded[1]!.cookie ?? '').split('; ').filter(Boolean);
    assert.equal(hop2Pairs.length, MAX_COOKIES_PER_ORIGIN);
    assert.equal(hop2Pairs[0], 'c01=v1');
    assert.equal(hop2Pairs[19], 'c20=v20');
    assert.ok(!recorded[1]!.cookie!.includes('c21='));

    const hop3Pairs = (recorded[2]!.cookie ?? '').split('; ').filter(Boolean);
    assert.equal(hop3Pairs.length, MAX_COOKIES_PER_ORIGIN);
    assert.ok(hop3Pairs.includes('c01=updated'));
    assert.ok(!hop3Pairs.some(pair => pair.startsWith('c02=')));
    assert.ok(hop3Pairs.includes('c26=added'));
    assert.ok(!hop3Pairs.some(pair => pair.startsWith('c27=')));
  });

  it('caps serialized Cookie header length at 4096 bytes without partial cookie pairs', async () => {
    const bigCookies: string[] = [];
    for (let i = 1; i <= MAX_COOKIES_PER_ORIGIN; i += 1) {
      bigCookies.push(`k${String(i).padStart(2, '0')}=${'x'.repeat(300)}`);
    }

    const recorded: RecordedHop[] = [];
    const got = await fetchBody('https://example.com/big1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com/big2',
              'set-cookie': bigCookies,
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        recorded
      ),
    });

    assert.ok(got);
    const cookieHeader = recorded[1]!.cookie ?? '';
    assert.ok(cookieHeader.length > 0, 'expected non-empty Cookie header');
    assert.ok(
      Buffer.byteLength(cookieHeader, 'utf8') <= MAX_COOKIE_HEADER_BYTES,
      `Cookie header exceeded ${MAX_COOKIE_HEADER_BYTES} bytes`
    );
    const pairs = cookieHeader.split('; ');
    assert.ok(pairs.length < MAX_COOKIES_PER_ORIGIN, 'header cap should omit trailing cookies');
    for (const pair of pairs) {
      assert.match(pair, /^k\d{2}=x{300}$/, 'must not truncate a cookie pair mid-value');
    }
  });
});

describe('bounded JSON fallback non-serializable guards and body release (DOS/Rate#5067)', () => {
  const nonSerializableValues: ReadonlyArray<{ label: string; value: unknown }> = [
    { label: 'undefined', value: undefined },
    { label: 'function', value: () => 'fn' },
    { label: 'Symbol', value: Symbol('non-json') },
    {
      label: 'toJSON returning undefined',
      value: {
        toJSON() {
          return undefined;
        },
      },
    },
  ];

  it('http-bounded-body readBoundedJsonValue rejects undefined/function/Symbol with SyntaxError and releases body', async () => {
    for (const { label, value } of nonSerializableValues) {
      let cancelCalls = 0;
      await assert.rejects(
        readBoundedJsonValue(
          {
            json: async () => value,
            body: {
              cancel() {
                cancelCalls += 1;
              },
            },
          },
          { maxBytes: 1024 }
        ),
        SyntaxError,
        `expected SyntaxError for ${label}`
      );
      assert.equal(cancelCalls, 1, `expected response body release for ${label}`);
    }

    // Valid JSON primitives still resolve cleanly.
    for (const valid of [null, false, 0, '']) {
      const got = await readBoundedJsonValue({ json: async () => valid }, { maxBytes: 1024 });
      assert.equal(got, valid);
    }
  });

  it('ai-spec-enricher readResponseJsonBounded rejects undefined/function/Symbol with SyntaxError and releases body in finally', async () => {
    for (const { label, value } of nonSerializableValues) {
      let cancelCalls = 0;
      await assert.rejects(
        readResponseJsonBounded(
          {
            json: async () => value,
            body: {
              cancel() {
                cancelCalls += 1;
              },
            },
          } as unknown as Response,
          1024
        ),
        SyntaxError,
        `expected SyntaxError for ${label}`
      );
      assert.equal(cancelCalls, 1, `expected body.cancel() once for ${label}`);
    }

    // Rejecting or sync-throwing response.json() still releases body in finally.
    for (const jsonImpl of [
      () => Promise.reject(new Error('json decode boom')),
      () => {
        throw new Error('sync json boom');
      },
    ]) {
      let cancelCalls = 0;
      await assert.rejects(
        readResponseJsonBounded(
          {
            json: jsonImpl,
            body: {
              cancel() {
                cancelCalls += 1;
              },
            },
          } as unknown as Response,
          1024
        ),
        /boom/
      );
      assert.equal(cancelCalls, 1);
    }
  });

  it('ai-spec-enricher readResponseTextBounded fails closed on non-string text() and releases body in finally on all exits', async () => {
    for (const badText of [undefined, null, 42, {}, []]) {
      let cancelCalls = 0;
      await assert.rejects(
        readResponseTextBounded(
          {
            text: async () => badText,
            body: {
              cancel() {
                cancelCalls += 1;
              },
            },
          } as unknown as Response,
          1024
        ),
        TypeError
      );
      assert.equal(cancelCalls, 1);
    }

    // readResponseJsonBounded delegating to response.text() also fails closed and releases body.
    {
      let cancelCalls = 0;
      await assert.rejects(
        readResponseJsonBounded(
          {
            text: async () => undefined,
            body: {
              cancel() {
                cancelCalls += 1;
              },
            },
          } as unknown as Response,
          1024
        ),
        TypeError
      );
      assert.equal(cancelCalls, 1);
    }

    // Rejecting or sync-throwing response.text() still releases body in finally.
    for (const textImpl of [
      () => Promise.reject(new Error('text stream boom')),
      () => {
        throw new Error('sync text boom');
      },
    ]) {
      let cancelCalls = 0;
      await assert.rejects(
        readResponseTextBounded(
          {
            text: textImpl,
            body: {
              cancel() {
                cancelCalls += 1;
              },
            },
          } as unknown as Response,
          1024
        ),
        /boom/
      );
      assert.equal(cancelCalls, 1);
    }

    // Normal exit also runs releaseResponseBody exactly once on fallback text() responses.
    {
      let cancelCalls = 0;
      const ok = await readResponseTextBounded(
        {
          text: async () => 'hello',
          body: {
            cancel() {
              cancelCalls += 1;
            },
          },
        } as unknown as Response,
        1024
      );
      assert.equal(ok, 'hello');
      assert.equal(cancelCalls, 1);
    }
  });

  it('attest-product-origins relayer rejects non-serializable response.json() and non-string response.text() with SyntaxError and releases body', async () => {
    await withRelayerEnv(async () => {
      for (const { label, value } of nonSerializableValues) {
        let cancelCalls = 0;
        const transport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          maxResponseBytes: 1024,
          fetchImpl: (async () =>
            ({
              ok: true,
              status: 200,
              headers: new Headers(),
              json: async () => value,
              body: {
                cancel() {
                  cancelCalls += 1;
                },
              },
            }) as unknown as Response) as unknown as typeof fetch,
        });

        await assert.rejects(
          transport.attest(SAMPLE_ATTEST_REQUEST),
          (err: unknown) =>
            err instanceof SyntaxError && /returned invalid JSON on attest/.test(err.message),
          `expected SyntaxError relayer error for ${label}`
        );
        assert.equal(cancelCalls, 1, `expected body.cancel() once for ${label}`);
      }

      // Non-string response.text() fails closed with SyntaxError and releases body.
      for (const badText of [undefined, null, 123, {}]) {
        let cancelCalls = 0;
        const transport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          maxResponseBytes: 1024,
          fetchImpl: (async () =>
            ({
              ok: true,
              status: 200,
              headers: new Headers(),
              text: async () => badText,
              body: {
                cancel() {
                  cancelCalls += 1;
                },
              },
            }) as unknown as Response) as unknown as typeof fetch,
        });

        await assert.rejects(
          transport.attest(SAMPLE_ATTEST_REQUEST),
          (err: unknown) =>
            err instanceof SyntaxError && /returned invalid JSON on attest/.test(err.message)
        );
        assert.equal(cancelCalls, 1);
      }

      // Rejecting response.text() or response.json() releases body in finally.
      for (const mode of ['text', 'json'] as const) {
        let cancelCalls = 0;
        const transport = await createDefaultChainTransport({
          chain: 'testnet',
          apply: true,
          maxResponseBytes: 1024,
          fetchImpl: (async () =>
            ({
              ok: true,
              status: 200,
              headers: new Headers(),
              [mode]: () => Promise.reject(new Error(`${mode} failed`)),
              body: {
                cancel() {
                  cancelCalls += 1;
                },
              },
            }) as unknown as Response) as unknown as typeof fetch,
        });

        await assert.rejects(transport.attest(SAMPLE_ATTEST_REQUEST), new RegExp(`${mode} failed`));
        assert.equal(cancelCalls, 1);
      }
    });
  });
});
