import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MasterProduct } from '@/lib/rate-api';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import { handleMcpHttpPost, type McpDataReaders } from '../mcp';
import {
  MAX_MCP_COMPLETION_VALUES,
  buildCompletionPayload,
  buildProductSearchQueries,
  resolveMcpCompletion,
} from '../mcp-completions';

Object.assign(globalThis, { AsyncLocalStorage });

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_SCALE_FORBIDDEN_RE =
  /(?<![\w/.,-])\d+(?:[.,]\d+)?\s?\/\s?10(?:\.0)?(?![\w/])|\bout of 10\b|\b10[- ]point\b/i;

function makeLimiter(maxRequests = 100): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests,
    maxBuckets: 100,
  });
}

function fakeProduct(
  slug: string,
  categorySlug = 'smartphones',
  meta?: { brand?: string; name?: string; model?: string; model_key?: string }
): MasterProduct & { categorySlug: string } {
  return {
    id: `mp-${slug}`,
    slug,
    name: meta?.name ?? slug.replace(/-/g, ' '),
    brand: meta?.brand ?? 'Demo',
    model: meta?.model ?? slug.replace(/-/g, ' '),
    model_key: meta?.model_key ?? slug.replace(/-/g, ':'),
    metadata: { category_slug: categorySlug },
    categorySlug,
  } as unknown as MasterProduct & { categorySlug: string };
}

async function callComplete(
  params: unknown,
  readers?: Partial<McpDataReaders>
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
        'x-forwarded-for': '203.0.113.199',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'vi-fold-1',
        method: 'completion/complete',
        params,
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

describe('DOS/Rate#6114 Wave 199 Vietnamese diacritic-insensitive MCP completion/complete', () => {
  it('matches accented, uppercase, and NFD-decomposed Vietnamese goal queries against ASCII goal templates', async () => {
    const cases: Array<{ label: string; query: string; expected: string }> = [
      {
        label: 'lowercase accented phone',
        query: 'điện thoại',
        expected: 'dien thoai chup anh dep duoi 20tr tu cua hang uy tin',
      },
      {
        label: 'uppercase accented phone',
        query: 'ĐIỆN THOẠI',
        expected: 'dien thoai chup anh dep duoi 20tr tu cua hang uy tin',
      },
      {
        label: 'NFD decomposed phone',
        query: 'điện thoại'.normalize('NFD'),
        expected: 'dien thoai chup anh dep duoi 20tr tu cua hang uy tin',
      },
      {
        label: 'lowercase accented ANC',
        query: 'chống ồn',
        expected: 'tai nghe chong on duoi 5tr',
      },
      {
        label: 'lowercase accented air purifier',
        query: 'lọc không khí',
        expected: 'may loc khong khi cho phong ngu duoi 5tr',
      },
      {
        label: 'lowercase accented real deal',
        query: 'giảm giá thật',
        expected: 'laptop 16GB RAM duoi 25tr giam gia that',
      },
      {
        label: 'NFD decomposed real deal',
        query: 'giảm giá thật'.normalize('NFD'),
        expected: 'laptop 16GB RAM duoi 25tr giam gia that',
      },
      {
        label: 'uppercase D-stroke and tone marks',
        query: 'CHỐNG ỒN',
        expected: 'tai nghe chong on duoi 5tr',
      },
    ];

    for (const tc of cases) {
      const res = await callComplete({
        ref: { type: 'ref/prompt', name: 'build-shopping-plan' },
        argument: { name: 'goal', value: tc.query },
        context: { arguments: { locale: 'vi' } },
      });
      assert.equal(res.status, 200, tc.label);
      assert.equal(res.json.error, undefined, tc.label);
      const values = res.json.result?.completion.values ?? [];
      assert.deepEqual(values, [tc.expected], tc.label);
      assert.equal(res.json.result?.completion.total, 1, tc.label);
      assert.equal(res.json.result?.completion.hasMore, false, tc.label);
      for (const value of values) {
        assert.equal(EM_EN_DASH_RE.test(value), false, tc.label);
        assert.equal(TEN_SCALE_FORBIDDEN_RE.test(value), false, tc.label);
        assert.equal(value.includes('@'), false, tc.label);
      }
    }
  });

  it('preserves exact > case-insensitive > diacritic-folded ranking without duplicates in prefix and substring modes', () => {
    const prefixCandidates = [
      'dien thoai gia re',
      'Dien thoai cao cap',
      'Điện thoại chụp ảnh',
      'điện thoại chống nước',
      'điện thoại chụp ảnh', // duplicate of Điện thoại chụp ảnh under lower()
      'unrelated item',
    ];
    const prefixResult = buildCompletionPayload(
      prefixCandidates,
      'điện thoại',
      'prefix'
    );
    assert.deepEqual(prefixResult.completion.values, [
      'điện thoại chống nước', // exact
      'Điện thoại chụp ảnh', // case-insensitive
      'dien thoai gia re', // folded
      'Dien thoai cao cap', // folded (canonical casing preserved)
    ]);
    assert.equal(prefixResult.completion.total, 4);
    assert.equal(prefixResult.completion.hasMore, false);

    const substringCandidates = [
      'may loc khong khi mini',
      'Máy Lọc Không Khí Pro',
      'máy lọc không khí phòng ngủ',
      'Lọc Không Khí Cao Cấp',
      'Tai nghe không dây',
    ];
    const substringResult = buildCompletionPayload(
      substringCandidates,
      'lọc không khí',
      'substring'
    );
    assert.deepEqual(substringResult.completion.values, [
      'máy lọc không khí phòng ngủ', // exact
      'Máy Lọc Không Khí Pro', // case-insensitive
      'Lọc Không Khí Cao Cấp', // case-insensitive
      'may loc khong khi mini', // folded
    ]);
    assert.equal(substringResult.completion.total, 4);
    assert.equal(substringResult.completion.hasMore, false);

    const nfdResult = buildCompletionPayload(
      prefixCandidates,
      'ĐIỆN THOẠI'.normalize('NFD'),
      'prefix'
    );
    assert.deepEqual(nfdResult.completion.values, [
      'Điện thoại chụp ảnh', // case-insensitive (NFD !== NFC exact startsWith)
      'điện thoại chống nước', // case-insensitive
      'dien thoai gia re', // folded
      'Dien thoai cao cap', // folded
    ]);
    const uniqueLower = new Set(
      nfdResult.completion.values.map((v) => v.toLowerCase())
    );
    assert.equal(uniqueLower.size, nfdResult.completion.values.length);
  });

  it('respects excludedLower, safety rejections, MAX_MCP_COMPLETION_VALUES, sourceTruncated, and combining-mark-only queries', () => {
    const dirtyAndExcluded = [
      'điện thoại tốt',
      'dien thoai excluded',
      'điện thoại bad\u0000ctrl',
      'điện thoại bidi\u202E',
      'điện thoại lone\uD800',
      'điện thoại em\u2014dash',
      'điện thoại en\u2013dash',
      'dien thoai sạch',
    ];
    const excluded = new Set(['dien thoai excluded']);
    const cleaned = buildCompletionPayload(
      dirtyAndExcluded,
      'điện thoại',
      'prefix',
      excluded
    );
    assert.deepEqual(cleaned.completion.values, [
      'điện thoại tốt',
      'dien thoai sạch',
    ]);
    assert.equal(cleaned.completion.total, 2);
    assert.equal(cleaned.completion.hasMore, false);

    // Combining-mark-only query folds to empty string and must not match unrelated items.
    const markOnly = buildCompletionPayload(
      ['alpha', 'beta', 'dien thoai'],
      '\u0301',
      'substring'
    );
    assert.deepEqual(markOnly.completion, {
      values: [],
      total: 0,
      hasMore: false,
    });

    // MAX_MCP_COMPLETION_VALUES cap applies across exact + CI + folded tiers.
    const manyFolded = Array.from(
      { length: MAX_MCP_COMPLETION_VALUES + 15 },
      (_, i) => `dien thoai model ${String(i).padStart(3, '0')}`
    );
    const capped = buildCompletionPayload(
      ['điện thoại exact', 'Điện thoại ci', ...manyFolded],
      'điện thoại',
      'prefix'
    );
    assert.equal(capped.completion.values.length, MAX_MCP_COMPLETION_VALUES);
    assert.equal(capped.completion.values[0], 'điện thoại exact');
    assert.equal(capped.completion.values[1], 'Điện thoại ci');
    assert.equal(capped.completion.values[2], 'dien thoai model 000');
    assert.equal(capped.completion.total, MAX_MCP_COMPLETION_VALUES + 17);
    assert.equal(capped.completion.hasMore, true);

    // sourceTruncated omits total and forces hasMore: true.
    const truncated = buildCompletionPayload(
      ['dien thoai 1', 'dien thoai 2'],
      'điện thoại',
      'prefix',
      undefined,
      true
    );
    assert.deepEqual(truncated.completion, {
      values: ['dien thoai 1', 'dien thoai 2'],
      hasMore: true,
    });
    assert.equal('total' in truncated.completion, false);
  });

  it('adds folded ASCII fallback queries in buildProductSearchQueries only when input has diacritics', () => {
    assert.deepEqual(buildProductSearchQueries('điện-thoại', false), [
      'điện thoại',
      'dien thoai',
      'điện',
      'dien',
    ]);
    assert.deepEqual(
      buildProductSearchQueries('ĐIỆN-THOẠI'.normalize('NFD'), true),
      ['ĐIỆN THOẠI', 'dien thoai', 'ĐIỆN', 'dien', undefined]
    );
    assert.deepEqual(buildProductSearchQueries('chống-ồn-pro', false), [
      'chống ồn pro',
      'chong on pro',
      'chống ồn',
      'chong on',
      'chống',
      'chong',
    ]);
    // Pure ASCII (including uppercase) does not generate redundant lowercase queries.
    assert.deepEqual(buildProductSearchQueries('Samsung-Galaxy-S25', false), [
      'Samsung Galaxy S25',
      'Samsung Galaxy',
      'Samsung',
    ]);
    assert.deepEqual(buildProductSearchQueries('   ', true), [undefined]);
    assert.deepEqual(buildProductSearchQueries('\u0301', false), ['\u0301']);
  });

  it('falls back to folded ASCII product query on live slug lookup and stops immediately on reader error or timeout', async () => {
    const seenSearches: Array<string | undefined> = [];
    const fallbackRes = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
        argument: { name: 'slug', value: 'điện-thoại' },
        context: { arguments: { category: 'smartphones' } },
      },
      {
        getCachedMasterProducts: async (params) => {
          seenSearches.push(params?.search);
          if (params?.search === 'dien thoai') {
            return [
              fakeProduct('dien-thoai-samsung-s25', 'smartphones', {
                brand: 'Samsung',
                name: 'Dien thoai Samsung S25',
                model: 'Samsung S25',
              }),
            ];
          }
          return [];
        },
      }
    );
    assert.equal(fallbackRes.status, 200);
    assert.deepEqual(seenSearches, ['điện thoại', 'dien thoai']);
    assert.deepEqual(fallbackRes.json.result?.completion, {
      values: ['dien-thoai-samsung-s25'],
      total: 1,
      hasMore: false,
    });

    // Versus lookup also matches folded prefix cleanly and stops on folded hit.
    const versusSearches: Array<string | undefined> = [];
    const versusRes = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://versus/{slugA}-vs-{slugB}' },
        argument: { name: 'slugA', value: 'ĐIỆN-THOẠI' },
        context: { arguments: { category: 'smartphones' } },
      },
      {
        getCachedMasterProducts: async (params) => {
          versusSearches.push(params?.search);
          if (params?.search === 'dien thoai') {
            return [
              fakeProduct('dien-thoai-iphone-16', 'smartphones', {
                brand: 'Apple',
                name: 'Dien thoai iPhone 16',
                model: 'iPhone 16',
              }),
            ];
          }
          return [];
        },
      }
    );
    assert.equal(versusRes.status, 200);
    assert.deepEqual(versusSearches, ['ĐIỆN THOẠI', 'dien thoai']);
    assert.deepEqual(versusRes.json.result?.completion, {
      values: ['dien-thoai-iphone-16'],
      total: 1,
      hasMore: false,
    });

    // Reader error stops immediately after the first search query.
    let errorCalls = 0;
    const errOutcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
        argument: { name: 'slug', value: 'điện-thoại' },
      },
      {
        getCachedMasterProducts: async () => {
          errorCalls += 1;
          throw new Error('upstream failure');
        },
      }
    );
    assert.equal(errorCalls, 1);
    assert.equal(errOutcome.kind, 'ok');
    if (errOutcome.kind === 'ok') {
      assert.deepEqual(errOutcome.result.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }

    // Reader timeout stops immediately after the first search query.
    let timeoutCalls = 0;
    const stubTimers: Array<ReturnType<typeof setTimeout>> = [];
    const stubResolvers: Array<(rows: MasterProduct[]) => void> = [];
    let timeoutOutcome: Awaited<ReturnType<typeof resolveMcpCompletion>>;
    try {
      timeoutOutcome = await resolveMcpCompletion(
        {
          ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
          argument: { name: 'slug', value: 'chống-ồn' },
        },
        {
          timeoutMs: 25,
          getCachedMasterProducts: () => {
            timeoutCalls += 1;
            return new Promise<MasterProduct[]>((resolve) => {
              stubResolvers.push(resolve);
              stubTimers.push(
                setTimeout(() => resolve([fakeProduct('chong-on-late')]), 250)
              );
            });
          },
        }
      );
    } finally {
      for (const timer of stubTimers) clearTimeout(timer);
      for (const resolve of stubResolvers) resolve([]);
    }
    assert.equal(timeoutCalls, 1);
    assert.equal(timeoutOutcome.kind, 'ok');
    if (timeoutOutcome.kind === 'ok') {
      assert.deepEqual(timeoutOutcome.result.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }
  });

  it('normalizes NFD Vietnamese queries to NFC for product and business readers, matches hyphenated business slugs, and preserves early stop', async () => {
    const nfcProductQuery = 'điện thoại';
    const nfdProductArg = 'điện-thoại'.normalize('NFD');
    const seenProductSearches: Array<string | undefined> = [];
    const nfdProductRes = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
        argument: { name: 'slug', value: nfdProductArg },
      },
      {
        getCachedMasterProducts: async (params) => {
          seenProductSearches.push(params?.search);
          if (params?.search === nfcProductQuery) {
            return [
              fakeProduct('dien-thoai-pixel-9', 'smartphones', {
                brand: 'Google',
                name: 'Điện thoại Pixel 9',
                model: 'Pixel 9',
              }),
            ];
          }
          return [];
        },
      }
    );
    assert.equal(nfdProductRes.status, 200);
    assert.deepEqual(seenProductSearches, [nfcProductQuery]);
    assert.deepEqual(nfdProductRes.json.result?.completion, {
      values: ['dien-thoai-pixel-9'],
      total: 1,
      hasMore: false,
    });

    // Business reader returning rows only for the NFC spelling matches NFD input on first read.
    const seenBizNfc: Array<string | null | undefined> = [];
    const bizNfcRes = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: 'công-ty'.normalize('NFD') },
      },
      {
        listPublicBusinesses: async (options) => {
          seenBizNfc.push(options?.q);
          if (options?.q === 'công-ty') {
            return {
              businesses: [
                {
                  id: 'biz-cong-ty-mau',
                  slug: 'cong-ty-mau',
                  name: 'Công ty Mẫu',
                  primary_domain: 'congtymau.vn',
                } as unknown as PublicBusinessProfile,
              ],
              total: 1,
            };
          }
          return { businesses: [], total: 0 };
        },
      }
    );
    assert.equal(bizNfcRes.status, 200);
    assert.deepEqual(seenBizNfc, ['công-ty']);
    assert.deepEqual(bizNfcRes.json.result?.completion, {
      values: ['cong-ty-mau'],
      total: 1,
      hasMore: false,
    });

    // Space-to-hyphen folded prefix match stops early on first accented query
    // and preserves the hyphenated slug in the returned completion payload.
    const seenBizSpace: Array<string | null | undefined> = [];
    const bizSpaceRes = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: 'công ty' },
      },
      {
        listPublicBusinesses: async (options) => {
          seenBizSpace.push(options?.q);
          return {
            businesses: [
              {
                id: 'biz-cong-ty-mau',
                slug: 'cong-ty-mau',
                name: 'Công ty Mẫu',
                primary_domain: 'congtymau.vn',
              } as unknown as PublicBusinessProfile,
            ],
            total: 1,
          };
        },
      }
    );
    assert.equal(bizSpaceRes.status, 200);
    assert.deepEqual(seenBizSpace, ['công ty']);
    assert.deepEqual(bizSpaceRes.json.result?.completion, {
      values: ['cong-ty-mau'],
      total: 1,
      hasMore: false,
    });

    // ASCII space-separated query falls back to hyphenated query and returns hyphenated slug.
    const seenBizAsciiSpace: Array<string | null | undefined> = [];
    const bizAsciiSpaceRes = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: 'fpt retail' },
      },
      {
        listPublicBusinesses: async (options) => {
          seenBizAsciiSpace.push(options?.q);
          if (options?.q === 'fpt-retail') {
            return {
              businesses: [
                {
                  id: 'biz-fpt-retail',
                  slug: 'fpt-retail',
                  name: 'FPT Retail',
                  primary_domain: 'fptshop.com.vn',
                } as unknown as PublicBusinessProfile,
              ],
              total: 1,
            };
          }
          return { businesses: [], total: 0 };
        },
      }
    );
    assert.equal(bizAsciiSpaceRes.status, 200);
    assert.deepEqual(seenBizAsciiSpace, ['fpt retail', 'fpt-retail']);
    assert.deepEqual(bizAsciiSpaceRes.json.result?.completion, {
      values: ['fpt-retail'],
      total: 1,
      hasMore: false,
    });

    // Trailing hyphen does not falsely widen prefix matching.
    const bizTrailingHyphenRes = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: 'cong-' },
      },
      {
        listPublicBusinesses: async () => ({
          businesses: [
            {
              id: 'biz-cong-ty-mau',
              slug: 'cong-ty-mau',
              name: 'Cong Ty Mau',
              primary_domain: 'congtymau.vn',
            } as unknown as PublicBusinessProfile,
            {
              id: 'biz-conglomerate',
              slug: 'conglomerate',
              name: 'Conglomerate',
              primary_domain: 'conglomerate.vn',
            } as unknown as PublicBusinessProfile,
          ],
          total: 2,
        }),
      }
    );
    assert.equal(bizTrailingHyphenRes.status, 200);
    assert.deepEqual(bizTrailingHyphenRes.json.result?.completion, {
      values: ['cong-ty-mau'],
      total: 1,
      hasMore: false,
    });

    // Business reader falls back to folded ASCII when Vietnamese diacritics miss.
    const seenBizFallback: Array<string | null | undefined> = [];
    const bizFallbackRes = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: 'điện-máy' },
      },
      {
        listPublicBusinesses: async (options) => {
          seenBizFallback.push(options?.q);
          if (options?.q === 'dien-may') {
            return {
              businesses: [
                {
                  id: 'biz-dien-may-xanh',
                  slug: 'dien-may-xanh',
                  name: 'Dien May Xanh',
                  primary_domain: 'dienmayxanh.com',
                } as unknown as PublicBusinessProfile,
              ],
              total: 1,
            };
          }
          return { businesses: [], total: 0 };
        },
      }
    );
    assert.equal(bizFallbackRes.status, 200);
    assert.deepEqual(seenBizFallback, ['điện-máy', 'dien-may']);
    assert.deepEqual(bizFallbackRes.json.result?.completion, {
      values: ['dien-may-xanh'],
      total: 1,
      hasMore: false,
    });

    // Business reader does not add folded fallback for pure ASCII input.
    const seenBizAscii: Array<string | null | undefined> = [];
    await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: 'FPT-Retail' },
      },
      {
        listPublicBusinesses: async (options) => {
          seenBizAscii.push(options?.q);
          return { businesses: [], total: 0 };
        },
      }
    );
    assert.deepEqual(seenBizAscii, ['fpt-retail', 'fpt retail']);

    // Business reader error and timeout stop immediately after the first query.
    let bizErrorCalls = 0;
    const bizErrOutcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: 'điện-máy' },
      },
      {
        listPublicBusinesses: async () => {
          bizErrorCalls += 1;
          throw new Error('upstream business error');
        },
      }
    );
    assert.equal(bizErrorCalls, 1);
    assert.equal(bizErrOutcome.kind, 'ok');
    if (bizErrOutcome.kind === 'ok') {
      assert.deepEqual(bizErrOutcome.result.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }

    // Degraded empty envelope from listPublicBusinesses stops immediately after 1 call.
    let bizDegradedCalls = 0;
    const bizDegradedOutcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: 'công ty-mẫu' },
      },
      {
        listPublicBusinesses: async () => {
          bizDegradedCalls += 1;
          return {
            businesses: [],
            total: 0,
            degraded: true,
          };
        },
      }
    );
    assert.equal(bizDegradedCalls, 1);
    assert.equal(bizDegradedOutcome.kind, 'ok');
    if (bizDegradedOutcome.kind === 'ok') {
      assert.deepEqual(bizDegradedOutcome.result.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }

    let bizTimeoutCalls = 0;
    const bizTimers: Array<ReturnType<typeof setTimeout>> = [];
    const bizResolvers: Array<
      (result: { businesses: PublicBusinessProfile[]; total: number }) => void
    > = [];
    let bizTimeoutOutcome: Awaited<ReturnType<typeof resolveMcpCompletion>>;
    try {
      bizTimeoutOutcome = await resolveMcpCompletion(
        {
          ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
          argument: { name: 'slug', value: 'điện-máy' },
        },
        {
          timeoutMs: 25,
          listPublicBusinesses: () => {
            bizTimeoutCalls += 1;
            return new Promise((resolve) => {
              bizResolvers.push(resolve);
              bizTimers.push(
                setTimeout(() => resolve({ businesses: [], total: 0 }), 250)
              );
            });
          },
        }
      );
    } finally {
      for (const timer of bizTimers) clearTimeout(timer);
      for (const resolve of bizResolvers) resolve({ businesses: [], total: 0 });
    }
    assert.equal(bizTimeoutCalls, 1);
    assert.equal(bizTimeoutOutcome.kind, 'ok');
    if (bizTimeoutOutcome.kind === 'ok') {
      assert.deepEqual(bizTimeoutOutcome.result.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }
  });
});
