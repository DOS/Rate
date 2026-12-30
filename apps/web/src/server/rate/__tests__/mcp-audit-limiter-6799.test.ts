import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  parseEcommerceUrlOrQuery,
  type UrlInspectionResult,
} from '@/lib/rate-api';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import { handleMcpHttpPost, type McpDataReaders } from '@/server/rate/mcp';

const ANCHOR_ISO = '2026-12-30T08:00:00.000Z';
const INTERNAL_TOKEN = 'internal-secret-token-6799';
const TEST_LISTING_URL = 'https://cellphones.com.vn/iphone-16-pro-max.html';

function makeMcpRequest(
  body: string,
  ip: string,
  extraHeaders?: Record<string, string>
): NextRequest {
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-forwarded-for': ip,
      ...extraHeaders,
    },
    body,
  });
}

function makeAuditBody(id: string | number, url = TEST_LISTING_URL): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: 'audit_listing_url',
      arguments: { url, locale: 'en' },
    },
  });
}

function makeReaders(): Partial<McpDataReaders> {
  return {
    nowIso: () => ANCHOR_ISO,
    getCachedInspectProductOrShopUrl: async (
      rawQuery: string
    ): Promise<UrlInspectionResult> => ({
      query: rawQuery,
      matchedType: 'not_found',
      parsedUrl: parseEcommerceUrlOrQuery(rawQuery),
      masterProduct: null,
      matchedOffer: null,
      merchantProfile: null,
      allOffers: [],
      discountAnalysis: null,
      priceHistory: null,
      reviewSummary: null,
      suggestions: [],
    }),
  };
}

interface JsonRpcBody {
  error?: {
    code?: number;
    message?: string;
    data?: {
      code?: string;
      retryAfterSeconds?: number;
    };
  };
  result?: unknown;
}

describe('DOS/Rate#6799 audit_listing_url auditLimiter internal caller bypass', () => {
  it('allows >30 audit_listing_url calls for verified internal callers without draining the default per-IP inspectRateLimiter', async () => {
    const sharedIp = '198.51.100.231';
    const overallPublicLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 100,
      maxBuckets: 10,
    });
    const overallInternalLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 100,
      maxBuckets: 10,
    });
    // Omit auditUrlRateLimiter to verify the default inspectRateLimiter (30 req/min).
    const opts = {
      readers: makeReaders(),
      rateLimiter: overallPublicLimiter,
      internalRateLimiter: overallInternalLimiter,
      internalToken: INTERNAL_TOKEN,
    };

    for (let i = 1; i <= 35; i += 1) {
      const res = await handleMcpHttpPost(
        makeMcpRequest(makeAuditBody(`internal-${i}`), sharedIp, {
          authorization: `Bearer ${INTERNAL_TOKEN}`,
        }),
        opts
      );
      assert.equal(
        res.status,
        200,
        `internal call ${i} should not be rate limited`
      );
      const json = (await res.json()) as JsonRpcBody;
      assert.equal(
        json.error?.code,
        undefined,
        `internal call ${i} should not return JSON-RPC error`
      );
      assert.ok(json.result, `internal call ${i} should return a result`);
    }

    // Same IP unauthenticated caller still has its full 30 req/min bucket.
    for (let i = 1; i <= 30; i += 1) {
      const res = await handleMcpHttpPost(
        makeMcpRequest(makeAuditBody(`public-${i}`), sharedIp),
        opts
      );
      assert.equal(
        res.status,
        200,
        `unauthenticated call ${i} should succeed within 30/min limit`
      );
      const json = (await res.json()) as JsonRpcBody;
      assert.equal(json.error?.code, undefined);
    }

    const limitedRes = await handleMcpHttpPost(
      makeMcpRequest(makeAuditBody('public-31'), sharedIp),
      opts
    );
    assert.equal(limitedRes.status, 429);
    assert.ok(limitedRes.headers.get('retry-after'));
    const limitedJson = (await limitedRes.json()) as JsonRpcBody;
    assert.equal(limitedJson.error?.code, -32029);
    assert.equal(
      limitedJson.error?.message,
      'Rate limit exceeded. Maximum 30 listing URL audits per minute.'
    );
    assert.equal(limitedJson.error?.data?.code, 'RATE_LIMIT_EXCEEDED');
  });

  it('still enforces the 30/min auditLimiter for callers with an invalid internal token', async () => {
    const ip = '198.51.100.232';
    const opts = {
      readers: makeReaders(),
      rateLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 100,
        maxBuckets: 10,
      }),
      auditUrlRateLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 30,
        maxBuckets: 10,
      }),
      internalToken: INTERNAL_TOKEN,
    };

    for (let i = 1; i <= 30; i += 1) {
      const res = await handleMcpHttpPost(
        makeMcpRequest(makeAuditBody(`wrong-token-${i}`), ip, {
          authorization: 'Bearer wrong-token-value',
        }),
        opts
      );
      assert.equal(res.status, 200);
    }

    const limitedRes = await handleMcpHttpPost(
      makeMcpRequest(makeAuditBody('wrong-token-31'), ip, {
        authorization: 'Bearer wrong-token-value',
      }),
      opts
    );
    assert.equal(limitedRes.status, 429);
    const limitedJson = (await limitedRes.json()) as JsonRpcBody;
    assert.equal(limitedJson.error?.code, -32029);
    assert.equal(
      limitedJson.error?.message,
      'Rate limit exceeded. Maximum 30 listing URL audits per minute.'
    );
  });

  it('still validates input schema for verified internal callers', async () => {
    const res = await handleMcpHttpPost(
      makeMcpRequest(
        makeAuditBody('invalid-url', 'not-a-url'),
        '198.51.100.233',
        {
          authorization: `Bearer ${INTERNAL_TOKEN}`,
        }
      ),
      {
        readers: makeReaders(),
        internalToken: INTERNAL_TOKEN,
      }
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as JsonRpcBody;
    assert.equal(json.error?.code, -32602);
  });
});
