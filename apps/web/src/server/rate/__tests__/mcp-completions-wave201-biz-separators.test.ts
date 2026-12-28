import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import { handleMcpHttpPost, type McpDataReaders } from '../mcp';
import {
  MAX_MCP_COMPLETION_VALUES,
  normalizeBusinessSlugPrefixQuery,
  resolveMcpCompletion,
} from '../mcp-completions';

Object.assign(globalThis, { AsyncLocalStorage });

const EM_EN_DASH_RE = /[\u2013\u2014]/;

function makeLimiter(maxRequests = 100): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests,
    maxBuckets: 100,
  });
}

function fakeBusiness(
  slug: string,
  meta?: { name?: string; primary_domain?: string }
): PublicBusinessProfile {
  return {
    id: `biz-${slug}`,
    slug,
    name: meta?.name ?? slug,
    primary_domain: meta?.primary_domain ?? `${slug}.vn`,
  } as unknown as PublicBusinessProfile;
}

async function callBusinessComplete(
  value: string,
  readers: Partial<McpDataReaders>
): Promise<{
  status: number;
  json: {
    result?: {
      completion: {
        values: string[];
        total?: number;
        hasMore: boolean;
      };
    };
    error?: { code: number; message: string };
  };
}> {
  const res = await handleMcpHttpPost(
    new Request('https://rate.vn/api/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-forwarded-for': '203.0.113.201',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'biz-sep-1',
        method: 'completion/complete',
        params: {
          ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
          argument: { name: 'slug', value },
        },
      }),
    }),
    {
      readers,
      rateLimiter: makeLimiter(),
      auditUrlRateLimiter: makeLimiter(),
    }
  );
  const json = (await res.json()) as {
    result?: {
      completion: {
        values: string[];
        total?: number;
        hasMore: boolean;
      };
    };
    error?: { code: number; message: string };
  };
  return { status: res.status, json };
}

describe('DOS/Rate#6142 Wave 201 business-slug separator normalization in completion/complete', () => {
  it('normalizes leading, trailing, internal, repeated separators and NFC/NFD Vietnamese inputs consistently', () => {
    const cases: Array<{ raw: string; expected: string }> = [
      { raw: 'cellphones.', expected: 'cellphones' },
      { raw: 'cellphones_', expected: 'cellphones' },
      { raw: 'cellphones   ', expected: 'cellphones' },
      { raw: 'cellphones . _ ', expected: 'cellphones' },
      { raw: 'the gioi di dong.', expected: 'the-gioi-di-dong' },
      { raw: 'cellphones.vn', expected: 'cellphones-vn' },
      { raw: '.cellphones', expected: 'cellphones' },
      { raw: '_cellphones', expected: 'cellphones' },
      { raw: '-cellphones', expected: 'cellphones' },
      { raw: '  ..__--cellphones..__--vn__..  ', expected: 'cellphones-vn' },
      { raw: 'fpt   retail', expected: 'fpt-retail' },
      { raw: 'FPT_Retail.', expected: 'fpt-retail' },
      { raw: '\u00a0cellphones\u00a0.\u00a0', expected: 'cellphones' },
      // Trailing hyphen stays intact to prevent widening cong- to conglomerate.
      { raw: 'cong-', expected: 'cong-' },
      { raw: 'cong--', expected: 'cong-' },
      { raw: 'công-', expected: 'công-' },
      { raw: 'công-'.normalize('NFD'), expected: 'công-' },
      { raw: 'công-. ', expected: 'công-' },
      // Accented Vietnamese inputs with trailing dot (NFC and NFD parity).
      { raw: 'điện máy.', expected: 'điện-máy' },
      { raw: 'điện máy.'.normalize('NFD'), expected: 'điện-máy' },
      { raw: 'ĐIỆN_MÁY.', expected: 'điện-máy' },
      // Separator-only inputs collapse to empty string.
      { raw: '', expected: '' },
      { raw: '   ', expected: '' },
      { raw: '...', expected: '' },
      { raw: '___', expected: '' },
      { raw: '---', expected: '' },
      { raw: ' -_. ', expected: '' },
      // Combining-mark-only input must not collapse to empty string.
      { raw: '\u0301', expected: '\u0301' },
    ];

    for (const tc of cases) {
      assert.equal(
        normalizeBusinessSlugPrefixQuery(tc.raw),
        tc.expected,
        `input=${JSON.stringify(tc.raw)}`
      );
    }
  });

  it('matches trailing-dot, dotted-domain, and leading/repeated-separator business queries cleanly', async () => {
    const trailingDotRes = await callBusinessComplete('cellphones.', {
      listPublicBusinesses: async () => ({
        businesses: [
          fakeBusiness('cellphones', { name: 'CellphoneS' }),
          fakeBusiness('cellphones-vn', { name: 'CellphoneS VN' }),
          fakeBusiness('fpt-retail', { name: 'FPT Retail' }),
        ],
        total: 3,
      }),
    });
    assert.equal(trailingDotRes.status, 200);
    assert.deepEqual(trailingDotRes.json.result?.completion, {
      values: ['cellphones', 'cellphones-vn'],
      total: 2,
      hasMore: false,
    });

    const trailingDotQueriesSeen: Array<string | null | undefined> = [];
    const trailingDotSubsetRes = await callBusinessComplete('fpt.', {
      listPublicBusinesses: async (options) => {
        trailingDotQueriesSeen.push(options?.q);
        // Simulate raw query matching only fpt.vn while normalized `fpt` matches both.
        if (options?.q === 'fpt.') {
          return {
            businesses: [fakeBusiness('fpt-vn', { primary_domain: 'fpt.vn' })],
            total: 1,
          };
        }
        if (options?.q === 'fpt') {
          return {
            businesses: [
              fakeBusiness('fpt-vn', { primary_domain: 'fpt.vn' }),
              fakeBusiness('fptshop-com-vn', {
                primary_domain: 'fptshop.com.vn',
              }),
            ],
            total: 2,
          };
        }
        return { businesses: [], total: 0 };
      },
    });
    assert.equal(trailingDotSubsetRes.status, 200);
    assert.deepEqual(trailingDotQueriesSeen, ['fpt']);
    assert.deepEqual(trailingDotSubsetRes.json.result?.completion, {
      values: ['fpt-vn', 'fptshop-com-vn'],
      total: 2,
      hasMore: false,
    });

    const spaceDotRes = await callBusinessComplete('the gioi di dong.', {
      listPublicBusinesses: async (options) => {
        if (options?.q === 'the-gioi-di-dong') {
          return {
            businesses: [fakeBusiness('the-gioi-di-dong')],
            total: 1,
          };
        }
        return { businesses: [], total: 0 };
      },
    });
    assert.equal(spaceDotRes.status, 200);
    assert.deepEqual(spaceDotRes.json.result?.completion, {
      values: ['the-gioi-di-dong'],
      total: 1,
      hasMore: false,
    });

    const domainRes = await callBusinessComplete('cellphones.vn', {
      listPublicBusinesses: async (options) => {
        if (options?.q === 'cellphones-vn') {
          return {
            businesses: [fakeBusiness('cellphones-vn')],
            total: 1,
          };
        }
        return { businesses: [], total: 0 };
      },
    });
    assert.equal(domainRes.status, 200);
    assert.deepEqual(domainRes.json.result?.completion, {
      values: ['cellphones-vn'],
      total: 1,
      hasMore: false,
    });

    const repeatedRes = await callBusinessComplete('..__--fpt..retail__', {
      listPublicBusinesses: async (options) => {
        if (options?.q === 'fpt-retail') {
          return {
            businesses: [fakeBusiness('fpt-retail')],
            total: 1,
          };
        }
        return { businesses: [], total: 0 };
      },
    });
    assert.equal(repeatedRes.status, 200);
    assert.deepEqual(repeatedRes.json.result?.completion, {
      values: ['fpt-retail'],
      total: 1,
      hasMore: false,
    });
  });

  it('does not early-terminate on non-matching conglomerate for cong- or accented công- (Wave 200 Codex P2)', async () => {
    const seenAscii: Array<string | null | undefined> = [];
    const asciiRes = await callBusinessComplete('cong-', {
      listPublicBusinesses: async (options) => {
        seenAscii.push(options?.q);
        if (options?.q === 'cong-') {
          return {
            businesses: [fakeBusiness('conglomerate')],
            total: 1,
          };
        }
        if (options?.q === 'cong') {
          return {
            businesses: [
              fakeBusiness('conglomerate'),
              fakeBusiness('cong-ty-mau'),
            ],
            total: 2,
          };
        }
        return { businesses: [], total: 0 };
      },
    });
    assert.equal(asciiRes.status, 200);
    assert.deepEqual(seenAscii, ['cong-', 'cong']);
    assert.deepEqual(asciiRes.json.result?.completion, {
      values: ['cong-ty-mau'],
      total: 1,
      hasMore: false,
    });

    const seenAccented: Array<string | null | undefined> = [];
    const accentedRes = await callBusinessComplete('công-', {
      listPublicBusinesses: async (options) => {
        seenAccented.push(options?.q);
        if (options?.q === 'công-') {
          return {
            businesses: [fakeBusiness('conglomerate')],
            total: 1,
          };
        }
        if (options?.q === 'cong') {
          return {
            businesses: [
              fakeBusiness('conglomerate'),
              fakeBusiness('cong-ty-abc'),
            ],
            total: 2,
          };
        }
        return { businesses: [], total: 0 };
      },
    });
    assert.equal(accentedRes.status, 200);
    assert.deepEqual(seenAccented, ['công-', 'cong-', 'công', 'cong']);
    assert.deepEqual(accentedRes.json.result?.completion, {
      values: ['cong-ty-abc'],
      total: 1,
      hasMore: false,
    });
  });

  it('preserves Vietnamese diacritic-insensitive matching, NFC/NFD parity, <= 100 cap, and fail-closed PII filtering', async () => {
    const nfcRes = await callBusinessComplete('điện máy.', {
      listPublicBusinesses: async (options) => {
        if (options?.q === 'dien-may') {
          return {
            businesses: [
              fakeBusiness('dien-may-xanh'),
              fakeBusiness('dien-may-cho-lon'),
            ],
            total: 2,
          };
        }
        return { businesses: [], total: 0 };
      },
    });
    const nfdRes = await callBusinessComplete('điện máy.'.normalize('NFD'), {
      listPublicBusinesses: async (options) => {
        if (options?.q === 'dien-may') {
          return {
            businesses: [
              fakeBusiness('dien-may-xanh'),
              fakeBusiness('dien-may-cho-lon'),
            ],
            total: 2,
          };
        }
        return { businesses: [], total: 0 };
      },
    });
    assert.equal(nfcRes.status, 200);
    assert.equal(nfdRes.status, 200);
    assert.deepEqual(nfcRes.json.result?.completion, {
      values: ['dien-may-xanh', 'dien-may-cho-lon'],
      total: 2,
      hasMore: false,
    });
    assert.deepEqual(
      nfdRes.json.result?.completion,
      nfcRes.json.result?.completion
    );

    // Separator-only query treats prefix as empty while enforcing PII filtering and cap.
    const seenSepOnly: Array<string | null | undefined> = [];
    const manyClean = Array.from({ length: 110 }, (_, i) =>
      fakeBusiness(`verified-shop-${String(i).padStart(3, '0')}`)
    );
    const sepOnlyOutcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: '---' },
      },
      {
        listPublicBusinesses: async (options) => {
          seenSepOnly.push(options?.q);
          return {
            businesses: [
              fakeBusiness('owner@example.com'),
              fakeBusiness('0901234567'),
              fakeBusiness('356938035643809'),
              fakeBusiness('550e8400-e29b-41d4-a716-446655440000'),
              fakeBusiness('__proto__'),
              ...manyClean,
            ],
            total: manyClean.length + 5,
          };
        },
      }
    );
    assert.deepEqual(seenSepOnly, [undefined]);
    assert.equal(sepOnlyOutcome.kind, 'ok');
    if (sepOnlyOutcome.kind === 'ok') {
      const vals = sepOnlyOutcome.result.completion.values;
      assert.equal(vals.length, MAX_MCP_COMPLETION_VALUES);
      assert.equal(sepOnlyOutcome.result.completion.total, undefined);
      assert.equal(sepOnlyOutcome.result.completion.hasMore, true);
      for (const v of vals) {
        assert.ok(v.startsWith('verified-shop-'));
        assert.equal(EM_EN_DASH_RE.test(v), false);
      }
    }

    // Combining-mark-only query fails closed to empty values.
    const markOnlyOutcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: '\u0301' },
      },
      {
        listPublicBusinesses: async () => ({
          businesses: [fakeBusiness('cellphones')],
          total: 1,
        }),
      }
    );
    assert.equal(markOnlyOutcome.kind, 'ok');
    if (markOnlyOutcome.kind === 'ok') {
      assert.deepEqual(markOnlyOutcome.result.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }
  });
});
