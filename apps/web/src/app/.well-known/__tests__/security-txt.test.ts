import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as securityTxtRoute from '../security.txt/route';

describe('RFC 9116 /.well-known/security.txt route (DOS/Rate#3353)', () => {
  it('exports only valid Next.js route symbols with force-static dynamic mode', () => {
    assert.deepEqual(
      Object.keys(securityTxtRoute).sort(),
      ['GET', 'OPTIONS', 'dynamic'],
      'security.txt/route.ts must export only GET, OPTIONS, and dynamic'
    );
    assert.equal(securityTxtRoute.dynamic, 'force-static');
  });

  it('GET returns 200 with RFC 9116 body, security headers, cache headers, and CORS headers', async () => {
    const beforeMs = Date.now();
    const res = await securityTxtRoute.GET();
    const afterMs = Date.now();

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(
      res.headers.get('cache-control'),
      'public, s-maxage=3600, stale-while-revalidate=86400'
    );
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      res.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(
      res.headers.get('access-control-expose-headers'),
      'Content-Signal'
    );
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.ok(
      res.headers.get('access-control-allow-methods'),
      'GET must include Access-Control-Allow-Methods'
    );

    const body = await res.text();
    assert.equal(
      body.endsWith('\n'),
      true,
      'security.txt must end with a trailing newline'
    );

    const lines = body.slice(0, -1).split('\n');
    assert.equal(
      lines.length,
      7,
      'security.txt must contain 7 directive lines'
    );
    assert.equal(
      lines[0],
      'Contact: https://github.com/DOS/Rate/security/advisories/new'
    );

    assert.match(
      lines[1]!,
      /^Expires: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      'Expires must be a valid ISO-8601 UTC timestamp'
    );
    const expiresMs = Date.parse(lines[1]!.slice('Expires: '.length));
    const expectedMinMs = beforeMs + 180 * 86400_000 - 1000;
    const expectedMaxMs = afterMs + 180 * 86400_000 + 1000;
    assert.ok(
      Number.isFinite(expiresMs) &&
        expiresMs >= expectedMinMs &&
        expiresMs <= expectedMaxMs,
      `Expires timestamp must be ~180 days in the future, got ${lines[1]}`
    );

    assert.equal(lines[2], 'Preferred-Languages: vi, en');
    assert.equal(
      lines[3],
      'Canonical: https://rate.vn/.well-known/security.txt'
    );
    assert.equal(
      lines[4],
      'Canonical: https://api.rate.vn/.well-known/security.txt'
    );
    assert.equal(
      lines[5],
      'Canonical: https://mcp.rate.vn/.well-known/security.txt'
    );
    assert.equal(
      lines[6],
      'Policy: https://github.com/DOS/Rate/blob/main/SECURITY.md'
    );
  });

  it('OPTIONS returns 204 with CORS headers and X-Content-Type-Options: nosniff', async () => {
    const res = await securityTxtRoute.OPTIONS();

    assert.equal(res.status, 204);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      res.headers.get('content-signal'),
      'ai-train=yes, search=yes, ai-input=yes'
    );
    assert.equal(
      res.headers.get('access-control-expose-headers'),
      'Content-Signal'
    );
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.ok(
      res.headers.get('access-control-allow-methods'),
      'OPTIONS must include Access-Control-Allow-Methods'
    );
    assert.equal(await res.text(), '');
  });
});
