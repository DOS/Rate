import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import { handleMcpHttpPost } from '../mcp';

function makeFreshLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
    maxBuckets: 100,
  });
}

async function postPingWithHeaders(headers: Record<string, string>) {
  const req = new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 'hdr-test', method: 'ping' }),
  });
  return handleMcpHttpPost(req, { rateLimiter: makeFreshLimiter() });
}

test('Content-Type parsing preserves valid application/json and handles quoted semicolons, escapes, and unmatched quotes', async () => {
  const cases: ReadonlyArray<{
    label: string;
    contentType: string;
    expectedStatus: 200 | 415;
  }> = [
    {
      label: 'bare application/json',
      contentType: 'application/json',
      expectedStatus: 200,
    },
    {
      label: 'application/json with utf-8 charset',
      contentType: 'application/json; charset=utf-8',
      expectedStatus: 200,
    },
    {
      label: 'application/json with uppercase quoted UTF-8 charset',
      contentType: 'APPLICATION/JSON; CHARSET="UTF-8"',
      expectedStatus: 200,
    },
    {
      label: 'application/json with utf8 charset',
      contentType: 'application/json; charset=utf8',
      expectedStatus: 200,
    },
    {
      label: 'application/json with latin1 charset rejected',
      contentType: 'application/json; charset=latin1',
      expectedStatus: 415,
    },
    {
      label: 'application/json with quoted latin1 charset rejected',
      contentType: 'application/json; charset="latin1"',
      expectedStatus: 415,
    },
    {
      label: 'quoted semicolon containing fake charset=latin1 is ignored',
      contentType: 'application/json; ext="a;charset=latin1"',
      expectedStatus: 200,
    },
    {
      label: 'escaped quote before fake charset=latin1 stays inside quotes',
      contentType: 'application/json; ext="a\\"b;charset=latin1"',
      expectedStatus: 200,
    },
    {
      label: 'escaped backslash closes quote before real charset=latin1',
      contentType: 'application/json; ext="a\\\\"; charset=latin1',
      expectedStatus: 415,
    },
    {
      label: 'quoted param with semicolon before real charset=latin1 rejected',
      contentType: 'application/json; ext="a;b"; charset=latin1',
      expectedStatus: 415,
    },
    {
      label: 'quoted param with semicolon before real charset=utf-8 accepted',
      contentType: 'application/json; ext="a;b"; charset=utf-8',
      expectedStatus: 200,
    },
    {
      label: 'real charset=latin1 before quoted charset=utf-8 rejected',
      contentType: 'application/json; charset=latin1; ext="a;charset=utf-8"',
      expectedStatus: 415,
    },
    {
      label: 'unmatched quote hiding charset=latin1 fails closed with 415',
      contentType: 'application/json; ext="unterminated; charset=latin1',
      expectedStatus: 415,
    },
    {
      label: 'unmatched quote on charset=utf-8 fails closed with 415',
      contentType: 'application/json; charset="utf-8',
      expectedStatus: 415,
    },
    {
      label: 'escaped closing quote leaves quote unmatched and fails closed',
      contentType: 'application/json; ext="unterminated\\"',
      expectedStatus: 415,
    },
    {
      label: 'trailing backslash inside unclosed quote fails closed',
      contentType: 'application/json; ext="abc\\',
      expectedStatus: 415,
    },
    {
      label: 'non-json media type with quoted application/json rejected',
      contentType: 'text/plain; ext="a;application/json"',
      expectedStatus: 415,
    },
  ];

  for (const tc of cases) {
    const res = await postPingWithHeaders({
      'content-type': tc.contentType,
      accept: 'application/json',
    });
    assert.equal(
      res.status,
      tc.expectedStatus,
      `${tc.label} (${tc.contentType})`
    );
  }
});

test('Accept parsing preserves valid media ranges/q=0 and handles quoted commas, semicolons, escapes, and unmatched quotes', async () => {
  const cases: ReadonlyArray<{
    label: string;
    accept: string | null;
    expectedStatus: 200 | 406;
  }> = [
    {
      label: 'missing accept header defaults to accepting json',
      accept: null,
      expectedStatus: 200,
    },
    {
      label: 'empty accept header defaults to accepting json',
      accept: '   ',
      expectedStatus: 200,
    },
    {
      label: 'exact application/json',
      accept: 'application/json',
      expectedStatus: 200,
    },
    {
      label: 'application/json with charset param',
      accept: 'application/json; charset=utf-8',
      expectedStatus: 200,
    },
    {
      label: 'wildcard */*',
      accept: '*/*',
      expectedStatus: 200,
    },
    {
      label: 'wildcard application/*',
      accept: 'application/*',
      expectedStatus: 200,
    },
    {
      label: 'application/json with q=0 rejected',
      accept: 'application/json; q=0',
      expectedStatus: 406,
    },
    {
      label: 'application/json with q=0.000 rejected',
      accept: 'application/json; q=0.000',
      expectedStatus: 406,
    },
    {
      label: 'application/json with q=0 plus wildcard q=0.5 accepted',
      accept: 'application/json; q=0, */*; q=0.5',
      expectedStatus: 200,
    },
    {
      label: 'all matching ranges excluded by q=0 rejected',
      accept: 'application/*; q=0, */*; q=0.0',
      expectedStatus: 406,
    },
    {
      label: 'quoted comma containing application/json cannot bypass q=0',
      accept: 'text/html; profile="a,application/json", application/json; q=0',
      expectedStatus: 406,
    },
    {
      label: 'quoted comma containing wildcard */* cannot accept',
      accept: 'text/html; profile="a,*/*", text/plain',
      expectedStatus: 406,
    },
    {
      label: 'quoted comma containing application/* cannot bypass q=0',
      accept: 'text/html; profile="a,application/*", application/json; q=0',
      expectedStatus: 406,
    },
    {
      label: 'escaped quote before quoted comma cannot spoof application/json',
      accept:
        'text/html; profile="a\\",application/json", application/json; q=0',
      expectedStatus: 406,
    },
    {
      label: 'escaped backslash closes quote before real application/json',
      accept: 'text/html; profile="a\\\\", application/json',
      expectedStatus: 200,
    },
    {
      label:
        'quoted semicolon containing q=0 does not disable application/json',
      accept: 'application/json; ext="a;q=0"',
      expectedStatus: 200,
    },
    {
      label: 'escaped quote before fake q=0 stays inside quotes',
      accept: 'application/json; ext="a\\";q=0"',
      expectedStatus: 200,
    },
    {
      label: 'escaped backslash closes quote before real q=0',
      accept: 'application/json; ext="a\\\\"; q=0',
      expectedStatus: 406,
    },
    {
      label: 'quoted comma and semicolon inside accepted entry remain valid',
      accept: 'application/json; ext="a,b;q=0", text/plain',
      expectedStatus: 200,
    },
    {
      label:
        'quoted semicolon in earlier entry does not break later json entry',
      accept: 'text/html; profile="a;b", application/json; q=0.5',
      expectedStatus: 200,
    },
    {
      label: 'unmatched quote before application/json fails closed with 406',
      accept: 'text/html; profile="unterminated, application/json',
      expectedStatus: 406,
    },
    {
      label: 'unmatched quote on application/json entry fails closed with 406',
      accept: 'application/json; ext="unterminated',
      expectedStatus: 406,
    },
    {
      label: 'escaped closing quote leaves Accept unmatched and fails closed',
      accept: 'application/json; ext="unterminated\\"',
      expectedStatus: 406,
    },
    {
      label: 'trailing backslash inside unclosed Accept quote fails closed',
      accept: 'application/json; ext="abc\\',
      expectedStatus: 406,
    },
  ];

  for (const tc of cases) {
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
    };
    if (tc.accept !== null) {
      headers.accept = tc.accept;
    }
    const res = await postPingWithHeaders(headers);
    assert.equal(
      res.status,
      tc.expectedStatus,
      `${tc.label} (${String(tc.accept)})`
    );
  }
});
