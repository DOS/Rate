import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { handleMcpHttpPost, type McpDataReaders } from '@/server/rate/mcp';

const ANCHOR_ISO = '2026-12-30T08:45:00.000Z';
const CANONICAL_ORIGIN = 'https://rate.vn';
const EXPECTED_ERROR =
  'Temporary service error while reading verified catalog data. Please retry shortly.';

interface ToolCallErrorResult {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: {
    ok?: boolean;
    tool?: string;
    error?: string;
    canonical_citation_url?: string;
    observed_at?: string;
  };
}

interface JsonRpcResponseBody {
  jsonrpc?: string;
  id?: string | number | null;
  error?: unknown;
  result?: ToolCallErrorResult;
}

function makeMcpToolCallRequest(
  id: string,
  name: string,
  args: Record<string, unknown>,
  ip: string
): NextRequest {
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
}

describe('DOS/Rate#6820 outer tools/call catch error payload includes tool name', () => {
  it('returns sanitized structuredContent.tool, ok: false, and isError: true when a tool reader throws unexpectedly', async () => {
    const readers: Partial<McpDataReaders> = {
      nowIso: () => ANCHOR_ISO,
      getCachedMasterProducts: async () => {
        throw new Error('simulated upstream catalog outage with secret=abc');
      },
    };

    const res = await handleMcpHttpPost(
      makeMcpToolCallRequest(
        'throw-leaderboard',
        'get_category_leaderboard',
        { category: 'smartphones', locale: 'en' },
        '198.51.100.241'
      ),
      { readers }
    );

    assert.equal(res.status, 200);
    const body = (await res.json()) as JsonRpcResponseBody;
    assert.equal(body.error, undefined);
    assert.equal(body.result?.isError, true);

    const structured = body.result?.structuredContent;
    assert.ok(structured, 'structuredContent must be present');
    assert.equal(structured.ok, false);
    assert.equal(structured.tool, 'get_category_leaderboard');
    assert.equal(structured.error, EXPECTED_ERROR);
    assert.equal(structured.canonical_citation_url, CANONICAL_ORIGIN);
    assert.equal(structured.observed_at, ANCHOR_ISO);

    const textBlock = body.result?.content?.[0];
    assert.equal(textBlock?.type, 'text');
    assert.deepEqual(JSON.parse(textBlock?.text ?? '{}'), structured);
  });

  it('matches the invoked tool name across distinct throwing tools without leaking exception text', async () => {
    const readers: Partial<McpDataReaders> = {
      nowIso: () => ANCHOR_ISO,
      getCachedInspectProductOrShopUrl: async () => {
        throw new Error('database timeout stack trace leak');
      },
    };

    const res = await handleMcpHttpPost(
      makeMcpToolCallRequest(
        'throw-audit',
        'audit_listing_url',
        {
          url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
          locale: 'en',
        },
        '198.51.100.242'
      ),
      { readers }
    );

    assert.equal(res.status, 200);
    const body = (await res.json()) as JsonRpcResponseBody;
    assert.equal(body.error, undefined);
    assert.equal(body.result?.isError, true);

    const structured = body.result?.structuredContent;
    assert.ok(structured, 'structuredContent must be present');
    assert.equal(structured.ok, false);
    assert.equal(structured.tool, 'audit_listing_url');
    assert.equal(structured.error, EXPECTED_ERROR);
    assert.equal(structured.canonical_citation_url, CANONICAL_ORIGIN);
    assert.equal(structured.observed_at, ANCHOR_ISO);

    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes('database timeout'), false);
    assert.equal(serialized.includes('stack trace leak'), false);
  });
});
