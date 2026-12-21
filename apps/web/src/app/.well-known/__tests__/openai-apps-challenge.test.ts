import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { isDirectNonLocalePath, localeProxy } from '@/proxy';
import * as challengeRoute from '../openai-apps-challenge/route';

const ENV_KEY = 'OPENAI_APPS_CHALLENGE_TOKEN';
const ORIGINAL_ENV_VALUE = process.env[ENV_KEY];

function restoreEnv(): void {
  if (ORIGINAL_ENV_VALUE === undefined) {
    delete process.env[ENV_KEY];
  } else {
    process.env[ENV_KEY] = ORIGINAL_ENV_VALUE;
  }
}

function makeReq(
  url: string,
  options?: { method?: string; headers?: Record<string, string> }
): NextRequest {
  return new NextRequest(url, {
    method: options?.method ?? 'GET',
    headers: {
      'x-forwarded-proto': 'https',
      ...(options?.headers ?? {}),
    },
  });
}

describe('/.well-known/openai-apps-challenge route (DOS/Rate#4571)', () => {
  afterEach(() => {
    restoreEnv();
  });

  it('exports only valid Next.js route symbols with force-dynamic mode', () => {
    assert.deepEqual(
      Object.keys(challengeRoute).sort(),
      ['GET', 'HEAD', 'dynamic'],
      'openai-apps-challenge/route.ts must export only GET, HEAD, and dynamic'
    );
    assert.equal(challengeRoute.dynamic, 'force-dynamic');
  });

  it('GET and HEAD return 200 with raw plain-text token and expected headers when configured', async () => {
    const token = 'oai_challenge_test_token_abc123-XYZ_789.+/=';
    process.env[ENV_KEY] = token;

    const getRes = await challengeRoute.GET();
    assert.equal(getRes.status, 200);
    assert.equal(
      getRes.headers.get('content-type'),
      'text/plain; charset=utf-8'
    );
    assert.equal(getRes.headers.get('cache-control'), 'public, max-age=300');
    assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await getRes.text(), token);

    const headRes = await challengeRoute.HEAD();
    assert.equal(headRes.status, 200);
    assert.equal(
      headRes.headers.get('content-type'),
      'text/plain; charset=utf-8'
    );
    assert.equal(headRes.headers.get('cache-control'), 'public, max-age=300');
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await headRes.text(), '');
  });

  it('accepts a valid token at the exact 512-character boundary', async () => {
    const token = 'a'.repeat(512);
    process.env[ENV_KEY] = token;

    const res = await challengeRoute.GET();
    assert.equal(res.status, 200);
    assert.equal(await res.text(), token);
  });

  it('fails closed with 404 when OPENAI_APPS_CHALLENGE_TOKEN is unset', async () => {
    delete process.env[ENV_KEY];

    const getRes = await challengeRoute.GET();
    assert.equal(getRes.status, 404);
    assert.equal(
      getRes.headers.get('content-type'),
      'text/plain; charset=utf-8'
    );
    assert.equal(getRes.headers.get('cache-control'), 'no-store');
    assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await getRes.text(), 'Not Found');

    const headRes = await challengeRoute.HEAD();
    assert.equal(headRes.status, 404);
    assert.equal(headRes.headers.get('cache-control'), 'no-store');
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await headRes.text(), '');
  });

  it('fails closed with 404 for empty, whitespace, control-char, format-char, lone-surrogate, or oversized (>512) tokens', async () => {
    const invalidTokens = [
      '',
      '   ',
      ' leading-space',
      'trailing-space ',
      'internal space',
      'tab\ttoken',
      'newline\ntoken',
      'carriage\rtoken',
      'soh\x01token',
      'esc\x1btoken',
      'del\x7ftoken',
      'c1\u0085token',
      'zwsp\u200Btoken',
      'high-surrogate\uD800token',
      'low-surrogate\uDC00token',
      'a'.repeat(513),
    ];

    for (const invalid of invalidTokens) {
      process.env[ENV_KEY] = invalid;
      const res = await challengeRoute.GET();
      assert.equal(
        res.status,
        404,
        `expected 404 for invalid token ${JSON.stringify(invalid)}`
      );
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(await res.text(), 'Not Found');
    }
  });

  it('passes through /.well-known/openai-apps-challenge on both mcp.rate.vn and rate.vn without rewriting to /api/mcp', () => {
    assert.equal(
      isDirectNonLocalePath('/.well-known/openai-apps-challenge'),
      true
    );

    for (const method of ['GET', 'HEAD'] as const) {
      const mcpRes = localeProxy(
        makeReq('https://mcp.rate.vn/.well-known/openai-apps-challenge', {
          method,
          headers: { host: 'mcp.rate.vn' },
        })
      );
      assert.equal(
        mcpRes.status,
        200,
        `mcp.rate.vn ${method} /.well-known/openai-apps-challenge must pass through`
      );
      assert.equal(
        mcpRes.headers.get('x-middleware-next'),
        '1',
        `mcp.rate.vn ${method} must pass through via NextResponse.next()`
      );
      assert.equal(
        mcpRes.headers.get('x-middleware-rewrite'),
        null,
        `mcp.rate.vn ${method} must not rewrite to /api/mcp`
      );
      assert.equal(mcpRes.headers.get('x-robots-tag'), 'noindex, nofollow');

      const mainRes = localeProxy(
        makeReq('https://rate.vn/.well-known/openai-apps-challenge', {
          method,
          headers: { host: 'rate.vn' },
        })
      );
      assert.equal(
        mainRes.status,
        200,
        `rate.vn ${method} /.well-known/openai-apps-challenge must pass through`
      );
      assert.equal(
        mainRes.headers.get('x-middleware-next'),
        '1',
        `rate.vn ${method} must pass through without locale rewriting`
      );
      assert.equal(mainRes.headers.get('x-middleware-rewrite'), null);
    }

    const upperMcpRes = localeProxy(
      makeReq('https://mcp.rate.vn/.WELL-KNOWN/OPENAI-APPS-CHALLENGE', {
        method: 'GET',
        headers: { host: 'mcp.rate.vn' },
      })
    );
    assert.equal(
      upperMcpRes.headers.get('x-middleware-rewrite'),
      'https://mcp.rate.vn/.well-known/openai-apps-challenge'
    );
    assert.equal(upperMcpRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  });
});
