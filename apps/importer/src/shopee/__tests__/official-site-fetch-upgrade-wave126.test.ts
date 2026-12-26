/**
 * Wave 126 regression tests (DOS/Rate#5082):
 * - official-site-fetch.ts: normalizes default ports (http:80 and https:443) into a shared
 *   host cookie bucket so non-Secure cookies survive HTTP->HTTPS redirect upgrades on the
 *   same host, keeps explicit non-default ports strictly isolated, blocks HTTPS->HTTP
 *   downgrade leaks and Secure cookies over HTTP, enforces RFC 6265bis "Leave Secure Cookies
 *   Alone", and preserves 4096-byte header caps, 20-cookie bucket caps, and cross-host isolation.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  MAX_COOKIES_PER_ORIGIN,
  MAX_COOKIE_HEADER_BYTES,
  cookieJarKey,
  fetchBody,
} from '../official-site-fetch.js';

const publicLookup = async (): Promise<string[]> => ['93.184.216.34'];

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

describe('official-site-fetch cookieJarKey normalization (DOS/Rate#5082)', () => {
  it('maps default http:80 and https:443 URLs on the same host to the same bucket key', () => {
    const kHttp = cookieJarKey(new URL('http://example.com/a'));
    const kHttp80 = cookieJarKey(new URL('http://example.com:80/b'));
    const kHttps = cookieJarKey(new URL('https://example.com/c'));
    const kHttps443 = cookieJarKey(new URL('https://example.com:443/d'));
    const kUpper = cookieJarKey(new URL('HTTP://EXAMPLE.COM:80/e'));

    assert.ok(kHttp);
    assert.equal(kHttp, kHttp80);
    assert.equal(kHttp, kHttps);
    assert.equal(kHttp, kHttps443);
    assert.equal(kHttp, kUpper);
  });

  it('isolates explicit non-default ports, swapped default ports, subdomains, and other hosts', () => {
    const kDefault = cookieJarKey(new URL('https://example.com/'));
    const kHttp8080 = cookieJarKey(new URL('http://example.com:8080/a'));
    const kHttp8080Same = cookieJarKey(new URL('http://example.com:8080/b'));
    const kHttps8080 = cookieJarKey(new URL('https://example.com:8080/a'));
    const kHttps8443 = cookieJarKey(new URL('https://example.com:8443/a'));
    const kHttps8443Same = cookieJarKey(new URL('https://example.com:8443/b'));
    const kHttp443 = cookieJarKey(new URL('http://example.com:443/'));
    const kHttps80 = cookieJarKey(new URL('https://example.com:80/'));
    const kSub = cookieJarKey(new URL('https://sub.example.com/'));
    const kOther = cookieJarKey(new URL('https://other.example/'));

    const kTrailingDot = cookieJarKey(new URL('http://example.com./'));

    assert.equal(kHttp8080, kHttp8080Same);
    assert.equal(kHttps8443, kHttps8443Same);

    const distinct = new Set([
      kDefault,
      kHttp8080,
      kHttps8080,
      kHttps8443,
      kHttp443,
      kHttps80,
      kSub,
      kOther,
      kTrailingDot,
    ]);
    for (const key of distinct) {
      assert.ok(key, 'expected non-null bucket key');
    }
    assert.equal(distinct.size, 9);
  });

  it('normalizes default ports for IPv6 literals and rejects non-http(s) schemes', () => {
    const v6Http = cookieJarKey(new URL('http://[2606:2800:220:1:248:1893:25c8:1946]:80/a'));
    const v6Https = cookieJarKey(new URL('https://[2606:2800:220:1:248:1893:25c8:1946]:443/b'));
    const v6Alt = cookieJarKey(new URL('https://[2606:2800:220:1:248:1893:25c8:1946]:8443/b'));

    assert.ok(v6Http);
    assert.equal(v6Http, v6Https);
    assert.notEqual(v6Http, v6Alt);

    assert.equal(cookieJarKey(new URL('file:///etc/passwd')), null);
    assert.equal(cookieJarKey(new URL('ftp://example.com/file')), null);
    assert.equal(cookieJarKey(new URL('data:text/plain,hello')), null);
    assert.equal(cookieJarKey(new URL('blob:https://example.com/1234')), null);
    assert.equal(cookieJarKey(new URL('ws://example.com/socket')), null);
    assert.equal(cookieJarKey(new URL('wss://example.com/socket')), null);
  });
});

describe('official-site-fetch HTTP->HTTPS cookie upgrade and RFC 6265bis (DOS/Rate#5082)', () => {
  it('preserves non-Secure cookies across same-host HTTP->HTTPS upgrades (implicit and explicit :80/:443)', async () => {
    const recorded: RecordedHop[] = [];
    const got = await fetchBody('http://example.com/start', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 301,
            headers: {
              location: 'https://example.com/challenge',
              'set-cookie': ['bot_check=passed; Path=/', 'locale=vi'],
            },
          },
          {
            status: 302,
            headers: {
              location: 'https://example.com:443/final',
              'set-cookie': ['sid=https_only; Path=/; Secure; HttpOnly', 'bot_check=upgraded'],
            },
          },
          {
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html>ok</html>',
          },
        ],
        recorded
      ),
    });

    assert.ok(got);
    assert.equal(got.url, 'https://example.com/final');
    assert.equal(recorded.length, 3);
    assert.equal(recorded[0]!.cookie, undefined);
    assert.equal(recorded[1]!.cookie, 'bot_check=passed; locale=vi');
    assert.equal(recorded[2]!.cookie, 'bot_check=upgraded; locale=vi; sid=https_only');

    // Explicit :80 -> :443 with mixed-case host also shares the normalized bucket.
    const explicitRecorded: RecordedHop[] = [];
    const explicitGot = await fetchBody('http://EXAMPLE.COM:80/entry', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com:443/landing',
              'set-cookie': ['cf_clearance=abc123; Path=/'],
            },
          },
          {
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html>ok</html>',
          },
        ],
        explicitRecorded
      ),
    });
    assert.ok(explicitGot);
    assert.equal(explicitRecorded[1]!.cookie, 'cf_clearance=abc123');
  });

  it('rejects Secure-attributed and __Secure-/__Host- cookies set over plain HTTP even when upgrading to HTTPS', async () => {
    const recorded: RecordedHop[] = [];
    const got = await fetchBody('http://example.com/start', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com/final',
              'set-cookie': [
                'sec_attr=nope; Secure',
                '__Secure-token=nope',
                '__Host-session=nope; Path=/',
                '__secure-lower=nope',
                '__host-lower=nope; Path=/',
                'plain_ok=yes; Path=/',
              ],
            },
          },
          {
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html>ok</html>',
          },
        ],
        recorded
      ),
    });

    assert.ok(got);
    assert.equal(recorded[1]!.cookie, 'plain_ok=yes');
  });

  it('keeps explicit non-default ports strictly isolated while preserving same-origin non-default hops', async () => {
    const isolatedPairs: ReadonlyArray<{ from: string; to: string; label: string }> = [
      {
        from: 'http://example.com:8080/a',
        to: 'https://example.com/b',
        label: 'http:8080 -> https:443',
      },
      {
        from: 'http://example.com:8080/a',
        to: 'https://example.com:8443/b',
        label: 'http:8080 -> https:8443',
      },
      {
        from: 'http://example.com:8080/a',
        to: 'https://example.com:8080/b',
        label: 'http:8080 -> https:8080',
      },
      {
        from: 'http://example.com:443/a',
        to: 'https://example.com/b',
        label: 'http:443 -> https:443',
      },
      {
        from: 'https://example.com:80/a',
        to: 'http://example.com/b',
        label: 'https:80 -> http:80',
      },
      {
        from: 'https://example.com:8443/a',
        to: 'https://example.com/b',
        label: 'https:8443 -> https:443',
      },
    ];

    for (const { from, to, label } of isolatedPairs) {
      const recorded: RecordedHop[] = [];
      const got = await fetchBody(from, {
        maxBytes: 1024,
        lookup: publicLookup,
        requestImpl: createRedirectMockRequest(
          [
            {
              status: 302,
              headers: {
                location: to,
                'set-cookie': ['port_scoped=secret; Path=/'],
              },
            },
            { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
          ],
          recorded
        ),
      });
      assert.ok(got, label);
      assert.equal(recorded[1]!.cookie, undefined, `must isolate cookies for ${label}`);
    }

    // Same non-default origin redirects still preserve their own cookies.
    for (const [from, to] of [
      ['http://example.com:8080/step1', 'http://example.com:8080/step2'],
      ['https://example.com:8443/step1', 'https://example.com:8443/step2'],
    ] as const) {
      const recorded: RecordedHop[] = [];
      const got = await fetchBody(from, {
        maxBytes: 1024,
        lookup: publicLookup,
        requestImpl: createRedirectMockRequest(
          [
            {
              status: 302,
              headers: {
                location: to,
                'set-cookie': ['same_port=ok; Path=/'],
              },
            },
            { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
          ],
          recorded
        ),
      });
      assert.ok(got);
      assert.equal(recorded[1]!.cookie, 'same_port=ok');
    }
  });

  it('continues blocking HTTPS->HTTP downgrade leaks including cookies promoted over HTTPS', async () => {
    // 1. Direct HTTPS -> HTTP downgrade never leaks Secure or plain HTTPS cookies.
    const directRecorded: RecordedHop[] = [];
    const directGot = await fetchBody('https://example.com:443/start', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'http://example.com:80/downgrade',
              'set-cookie': ['sid=secret; Secure', 'plain_https=token'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        directRecorded
      ),
    });
    assert.ok(directGot);
    assert.equal(directRecorded[1]!.cookie, undefined);

    // 2. A cookie initially set on HTTP and then updated on HTTPS is promoted to secure:true
    // and must not leak if a later redirect downgrades back to HTTP.
    const promotedRecorded: RecordedHop[] = [];
    const promotedGot = await fetchBody('http://example.com/step1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com/step2',
              'set-cookie': ['session_tok=from_http'],
            },
          },
          {
            status: 302,
            headers: {
              location: 'http://example.com/step3',
              'set-cookie': ['session_tok=rotated_on_https'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        promotedRecorded
      ),
    });
    assert.ok(promotedGot);
    assert.equal(promotedRecorded[1]!.cookie, 'session_tok=from_http');
    assert.equal(promotedRecorded[2]!.cookie, undefined);

    // 3. In HTTP -> HTTPS -> HTTP, a newly-set HTTPS cookie is blocked on Hop 3 while
    // an untouched non-Secure HTTP cookie stays non-Secure.
    const mixedRecorded: RecordedHop[] = [];
    const mixedGot = await fetchBody('http://example.com/m1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com/m2',
              'set-cookie': ['http_pub=ok'],
            },
          },
          {
            status: 302,
            headers: {
              location: 'http://example.com/m3',
              'set-cookie': ['https_secret=nope; Secure', 'https_plain=nope2'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        mixedRecorded
      ),
    });
    assert.ok(mixedGot);
    assert.equal(mixedRecorded[1]!.cookie, 'http_pub=ok');
    assert.equal(mixedRecorded[2]!.cookie, 'http_pub=ok');
  });

  it('fails closed on Set-Cookie headers exceeding the attribute cap and rejects control chars before expiry deletion', async () => {
    const padAttrs = ';'.repeat(33);
    const recorded: RecordedHop[] = [];
    const got = await fetchBody('http://example.com/attr1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'http://example.com/attr2',
              'set-cookie': [
                `smuggled_sec=nope${padAttrs}Secure`,
                `smuggled_exp=stale${padAttrs}Max-Age=0`,
                `smuggled_date=stale2${padAttrs}Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
                'valid_keep=v1; Path=/',
              ],
            },
          },
          {
            status: 302,
            headers: {
              location: 'https://example.com/attr3',
              // Control char in value must be rejected before processing Max-Age=0 deletion.
              'set-cookie': ['valid_keep=bad\r\nval; Max-Age=0'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        recorded
      ),
    });

    assert.ok(got);
    assert.equal(recorded[1]!.cookie, 'valid_keep=v1');
    assert.equal(recorded[2]!.cookie, 'valid_keep=v1');
  });

  it('enforces RFC 6265bis Leave Secure Cookies Alone against insecure HTTP overwrite and deletion attempts', async () => {
    const recorded: RecordedHop[] = [];
    const got = await fetchBody('https://example.com/secure-start', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'http://example.com/insecure-hop',
              'set-cookie': [
                'sid=good_secret; Path=/; Secure; HttpOnly',
                'https_plain=good_plain; Path=/',
                'maxage_victim=keep_me; Secure',
                'expires_victim=keep_me_too; Secure',
                'combo_victim=keep_combo; Secure',
              ],
            },
          },
          {
            status: 302,
            headers: {
              location: 'https://example.com/secure-return',
              'set-cookie': [
                // Overwrite attempts (without and with Secure attribute)
                'sid=hijacked',
                'sid=hijacked_secure; Secure',
                'https_plain=hijacked_plain',
                // Deletion attempts (Max-Age=0, negative Max-Age, past Expires)
                'maxage_victim=; Max-Age=0',
                'https_plain=gone; Max-Age=-10',
                'expires_victim=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
                // Combined delete + overwrite in the same insecure response
                'combo_victim=; Max-Age=0',
                'combo_victim=replanted',
                // Legitimate new non-Secure cookie on HTTP is still allowed
                'http_added=allowed; Path=/',
              ],
            },
          },
          {
            status: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html>verified</html>',
          },
        ],
        recorded
      ),
    });

    assert.ok(got);
    assert.equal(recorded.length, 3);
    // Insecure middle hop must not receive any secure cookies.
    assert.equal(recorded[1]!.cookie, undefined);
    // Returning to HTTPS must preserve every secure cookie intact alongside the new HTTP cookie.
    assert.equal(
      recorded[2]!.cookie,
      'sid=good_secret; https_plain=good_plain; maxage_victim=keep_me; expires_victim=keep_me_too; combo_victim=keep_combo; http_added=allowed'
    );
  });

  it('still allows HTTPS responses to update/delete secure cookies and HTTP responses to update/delete non-Secure cookies', async () => {
    // 1. HTTPS can rotate and delete its own secure cookies.
    const httpsRecorded: RecordedHop[] = [];
    const httpsGot = await fetchBody('https://example.com/h1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com/h2',
              'set-cookie': ['keep=v1; Secure', 'drop=v1; Secure'],
            },
          },
          {
            status: 302,
            headers: {
              location: 'https://example.com/h3',
              'set-cookie': ['keep=v2; Secure', 'drop=; Max-Age=0'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        httpsRecorded
      ),
    });
    assert.ok(httpsGot);
    assert.equal(httpsRecorded[2]!.cookie, 'keep=v2');

    // 2. HTTP can update/delete its own non-Secure cookies, and ignores Secure-attributed
    // Set-Cookie without corrupting an existing non-Secure cookie.
    const httpRecorded: RecordedHop[] = [];
    const httpGot = await fetchBody('http://example.com/h1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'http://example.com/h2',
              'set-cookie': ['p1=v1', 'p2=v2', 'p3=v3'],
            },
          },
          {
            status: 302,
            headers: {
              location: 'https://example.com/h3',
              'set-cookie': ['p1=v1_updated', 'p2=; Max-Age=0', 'p3=ignored_sec; Secure'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        httpRecorded
      ),
    });
    assert.ok(httpGot);
    assert.equal(httpRecorded[2]!.cookie, 'p1=v1_updated; p3=v3');
  });

  it('preserves cross-host isolation, 20-cookie bucket cap, and 4096-byte header cap across HTTP->HTTPS upgrades', async () => {
    // 1. Cross-host HTTP -> HTTPS does not leak cookies.
    const crossHostRecorded: RecordedHop[] = [];
    const crossHostGot = await fetchBody('http://brand-a.example/start', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://brand-b.example/final',
              'set-cookie': ['host_only=secret'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        crossHostRecorded
      ),
    });
    assert.ok(crossHostGot);
    assert.equal(crossHostRecorded[1]!.cookie, undefined);

    // 2. Subdomain HTTP -> apex HTTPS does not leak cookies.
    const subRecorded: RecordedHop[] = [];
    const subGot = await fetchBody('http://sub.example.com/start', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: {
              location: 'https://example.com/final',
              'set-cookie': ['sub_only=secret'],
            },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        subRecorded
      ),
    });
    assert.ok(subGot);
    assert.equal(subRecorded[1]!.cookie, undefined);

    // 3. 20-cookie bucket cap holds across shared HTTP + HTTPS hops.
    const capRecorded: RecordedHop[] = [];
    const httpBatch = Array.from({ length: 15 }, (_, i) => `h${String(i + 1).padStart(2, '0')}=1`);
    const httpsBatch = Array.from({ length: 10 }, (_, i) => `s${String(i + 1).padStart(2, '0')}=2`);
    const capGot = await fetchBody('http://example.com/cap1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: { location: 'https://example.com/cap2', 'set-cookie': httpBatch },
          },
          {
            status: 302,
            headers: { location: 'https://example.com/cap3', 'set-cookie': httpsBatch },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        capRecorded
      ),
    });
    assert.ok(capGot);
    const capPairs = (capRecorded[2]!.cookie ?? '').split('; ').filter(Boolean);
    assert.equal(capPairs.length, MAX_COOKIES_PER_ORIGIN);
    assert.ok(capPairs.includes('h15=1'));
    assert.ok(capPairs.includes('s05=2'));
    assert.ok(!capPairs.includes('s06=2'));

    // 4. 4096-byte serialized Cookie header cap holds across HTTP -> HTTPS upgrade without truncation.
    const bigCookies = Array.from(
      { length: MAX_COOKIES_PER_ORIGIN },
      (_, i) => `k${String(i + 1).padStart(2, '0')}=${'x'.repeat(300)}`
    );
    const bigRecorded: RecordedHop[] = [];
    const bigGot = await fetchBody('http://example.com/big1', {
      maxBytes: 1024,
      lookup: publicLookup,
      requestImpl: createRedirectMockRequest(
        [
          {
            status: 302,
            headers: { location: 'https://example.com/big2', 'set-cookie': bigCookies },
          },
          { status: 200, headers: { 'content-type': 'text/html' }, body: 'ok' },
        ],
        bigRecorded
      ),
    });
    assert.ok(bigGot);
    const bigHeader = bigRecorded[1]!.cookie ?? '';
    assert.ok(bigHeader.length > 0);
    assert.ok(Buffer.byteLength(bigHeader, 'utf8') <= MAX_COOKIE_HEADER_BYTES);
    const bigPairs = bigHeader.split('; ');
    assert.ok(bigPairs.length < MAX_COOKIES_PER_ORIGIN);
    for (const pair of bigPairs) {
      assert.match(pair, /^k\d{2}=x{300}$/);
    }
  });
});
