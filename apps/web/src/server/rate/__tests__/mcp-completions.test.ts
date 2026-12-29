import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HAS_LONE_SURROGATE_RE } from '@/lib/client-guards';
import type { MasterProduct } from '@/lib/rate-api';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
} from '@/lib/rate-domain';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_SERVER_INSTRUCTIONS,
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
  handleMcpHttpPost,
  type McpDataReaders,
} from '../mcp';
import {
  DEAL_RADAR_CATEGORY_SLUGS,
  MAX_MCP_COMPLETION_VALUE_LENGTH,
  MAX_MCP_COMPLETION_VALUES,
  MCP_COMPLETION_LOCALES,
  MCP_COMPLETION_PERSONAS,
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

function makeMcpRequest(body: unknown, rawBody?: string): Request {
  return new Request('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-forwarded-for': '203.0.113.57',
    },
    body: rawBody ?? JSON.stringify(body),
  });
}

type FakeProduct = MasterProduct & { categorySlug: string };

function fakeProduct(
  slug: string,
  categorySlug = 'smartphones',
  meta?: { brand?: string; name?: string; model?: string; model_key?: string }
): FakeProduct {
  return {
    id: `mp-${slug}`,
    slug,
    name: meta?.name ?? slug.replace(/-/g, ' '),
    brand: meta?.brand ?? 'Apple',
    model: meta?.model ?? slug.replace(/-/g, ' '),
    model_key: meta?.model_key ?? slug.replace(/-/g, ':'),
    categorySlug,
  } as unknown as FakeProduct;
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

interface CompletionRpcResponse {
  result?: {
    completion: {
      values: string[];
      total?: number;
      hasMore: boolean;
    };
  };
  error?: {
    code: number;
    message: string;
  };
}

async function callComplete(
  params: unknown,
  options: {
    readers?: Partial<McpDataReaders>;
    rateLimiter?: BoundedSlidingWindowRateLimiter;
    rawBody?: string;
    id?: string | number;
  } = {}
): Promise<{ status: number; json: CompletionRpcResponse; headers: Headers }> {
  const res = await handleMcpHttpPost(
    makeMcpRequest(
      {
        jsonrpc: '2.0',
        id: options.id ?? 'cmp-1',
        method: 'completion/complete',
        params,
      },
      options.rawBody
    ),
    {
      readers: options.readers,
      rateLimiter: options.rateLimiter ?? makeLimiter(),
      auditUrlRateLimiter: makeLimiter(),
    }
  );
  const json = (await res.json()) as CompletionRpcResponse;
  return { status: res.status, json, headers: res.headers };
}

describe('DOS/Rate#6057 Wave 196 MCP completion/complete autocomplete engine', () => {
  it('advertises capabilities.completions: {} in initialize and well-known server card while keeping 21/4/9/6 counts', async () => {
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    assert.equal(MCP_RESOURCE_DEFINITIONS.length, 4);
    assert.equal(MCP_RESOURCE_TEMPLATE_DEFINITIONS.length, 9);
    assert.equal(MCP_PROMPT_DEFINITIONS.length, 6);
    assert.equal(DEAL_RADAR_CATEGORY_SLUGS.length, 19);

    for (const version of ['2025-06-18', '2025-03-26', '2024-11-05'] as const) {
      const res = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: `init-${version}`,
          method: 'initialize',
          params: { protocolVersion: version, capabilities: {} },
        }),
        {
          rateLimiter: makeLimiter(),
          auditUrlRateLimiter: makeLimiter(),
        }
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        result: {
          protocolVersion: string;
          capabilities: Record<string, unknown>;
        };
      };
      assert.equal(body.result.protocolVersion, version);
      assert.deepEqual(body.result.capabilities.completions, {});
    }

    const descriptor = buildRateWellKnownMcpDescriptor() as {
      capabilities: Record<string, unknown>;
      tools: unknown[];
      resources: unknown[];
      resourceTemplates: unknown[];
      prompts: unknown[];
    };
    assert.deepEqual(descriptor.capabilities.completions, {});
    assert.equal(descriptor.tools.length, 21);
    assert.equal(descriptor.resources.length, 4);
    assert.equal(descriptor.resourceTemplates.length, 9);
    assert.equal(descriptor.prompts.length, 6);
  });

  it('documents completion/complete in MCP_SERVER_INSTRUCTIONS, llms.txt (<= 20 KB), and llms-full.txt (<= 30 KB)', () => {
    assert.ok(MCP_SERVER_INSTRUCTIONS.includes('completion/complete'));
    assert.equal(EM_EN_DASH_RE.test(MCP_SERVER_INSTRUCTIONS), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(MCP_SERVER_INSTRUCTIONS), false);

    const llmsTxt = buildRateLlmsTxt();
    assert.ok(llmsTxt.includes('completion/complete'));
    assert.ok(
      Buffer.byteLength(llmsTxt, 'utf8') <= 20 * 1024,
      `llms.txt exceeded 20 KB: ${Buffer.byteLength(llmsTxt, 'utf8')} bytes`
    );
    assert.equal(EM_EN_DASH_RE.test(llmsTxt), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(llmsTxt), false);

    const llmsFullTxt = buildRateLlmsFullTxt();
    assert.ok(llmsFullTxt.includes('completion/complete'));
    assert.ok(
      Buffer.byteLength(llmsFullTxt, 'utf8') <= 30 * 1024,
      `llms-full.txt exceeded 30 KB: ${Buffer.byteLength(llmsFullTxt, 'utf8')} bytes`
    );
    assert.equal(EM_EN_DASH_RE.test(llmsFullTxt), false);
    assert.equal(TEN_SCALE_FORBIDDEN_RE.test(llmsFullTxt), false);
  });

  it('completes all 5 workflow prompt arguments including persona, Deal Radar categories, budgets, goals, and live slugs', async () => {
    // Mimic production search_master_products: matches brand/name/model/model_key
    // (never slug) and honors params.limit.
    const productReaders: Partial<McpDataReaders> = {
      getCachedMasterProducts: async (params) => {
        const all = [
          fakeProduct('apple-iphone-16-pro-max-256gb', 'smartphones', {
            brand: 'Apple',
            name: 'Apple iPhone 16 Pro Max 256GB',
            model: 'iPhone 16 Pro Max',
            model_key: 'apple:iphone-16-pro-max:256gb',
          }),
          fakeProduct('samsung-galaxy-s25-ultra-256gb', 'smartphones', {
            brand: 'Samsung',
            name: 'Samsung Galaxy S25 Ultra 256GB',
            model: 'Galaxy S25 Ultra',
            model_key: 'samsung:galaxy-s25-ultra:256gb',
          }),
          fakeProduct('samsung-galaxy-s25-plus-256gb', 'smartphones', {
            brand: 'Samsung',
            name: 'Samsung Galaxy S25 Plus 256GB',
            model: 'Galaxy S25 Plus',
            model_key: 'samsung:galaxy-s25-plus:256gb',
          }),
          fakeProduct('apple-macbook-air-m4-16gb', 'laptops', {
            brand: 'Apple',
            name: 'Apple MacBook Air M4 16GB',
            model: 'MacBook Air M4',
            model_key: 'apple:macbook-air-m4:16gb',
          }),
        ];
        const needle = params?.search?.trim().toLowerCase() ?? '';
        const filtered = all.filter((item) => {
          if (
            params?.categorySlug &&
            item.categorySlug !== params.categorySlug
          ) {
            return false;
          }
          if (needle.length > 0) {
            const haystack =
              `${item.brand} ${item.name} ${item.model} ${item.model_key}`.toLowerCase();
            return haystack.includes(needle);
          }
          return true;
        });
        return typeof params?.limit === 'number'
          ? filtered.slice(0, params.limit)
          : filtered;
      },
    };

    // 1. compare-products: use_case, locale, query_or_slugs (single + multi)
    const useCaseRes = await callComplete({
      ref: { type: 'ref/prompt', name: 'compare-products' },
      argument: { name: 'use_case', value: '' },
    });
    assert.equal(useCaseRes.status, 200);
    assert.deepEqual(useCaseRes.json.result?.completion.values, [
      ...MCP_COMPLETION_PERSONAS,
    ]);
    assert.equal(useCaseRes.json.result?.completion.hasMore, false);

    const useCaseFiltered = await callComplete({
      ref: { type: 'ref/prompt', name: 'compare-products' },
      argument: { name: 'use_case', value: 'c' },
    });
    assert.deepEqual(useCaseFiltered.json.result?.completion.values, [
      'camera',
      'creator',
      'commute_anc',
      'calls_work',
    ]);

    const compareSingle = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'compare-products' },
        argument: { name: 'query_or_slugs', value: 'apple-i' },
        context: { arguments: { category: 'smartphones' } },
      },
      { readers: productReaders }
    );
    assert.deepEqual(compareSingle.json.result?.completion.values, [
      'apple-iphone-16-pro-max-256gb',
    ]);

    const comparePartialTrailing = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'compare-products' },
        argument: { name: 'query_or_slugs', value: 'samsung-galaxy-s25-u' },
        context: { arguments: { category: 'smartphones' } },
      },
      { readers: productReaders }
    );
    assert.deepEqual(comparePartialTrailing.json.result?.completion.values, [
      'samsung-galaxy-s25-ultra-256gb',
    ]);

    const compareMulti = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'compare-products' },
        argument: {
          name: 'query_or_slugs',
          value: 'apple-iphone-16-pro-max-256gb, sam',
        },
      },
      { readers: productReaders }
    );
    assert.deepEqual(compareMulti.json.result?.completion.values, [
      'apple-iphone-16-pro-max-256gb, samsung-galaxy-s25-ultra-256gb',
      'apple-iphone-16-pro-max-256gb, samsung-galaxy-s25-plus-256gb',
    ]);

    const compareMaxed = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'compare-products' },
        argument: {
          name: 'query_or_slugs',
          value: 'a, b, c, d, sam',
        },
      },
      { readers: productReaders }
    );
    assert.deepEqual(compareMaxed.json.result?.completion, {
      values: [],
      total: 0,
      hasMore: false,
    });

    // 2. find-real-deals: category (all + 19 Deal Radar categories), budget_vnd, locale
    const dealsCat = await callComplete({
      ref: { type: 'ref/prompt', name: 'find-real-deals' },
      argument: { name: 'category', value: '' },
    });
    const dealValues = dealsCat.json.result?.completion.values ?? [];
    assert.equal(dealValues.length, 20);
    assert.equal(dealsCat.json.result?.completion.total, 20);
    assert.ok(dealValues.includes('all'));
    for (const slug of dealValues) {
      if (slug === 'all') continue;
      assert.equal(
        isPlaceCategorySlug(slug),
        false,
        `unexpected place: ${slug}`
      );
      assert.equal(
        isOrganizationCategorySlug(slug),
        false,
        `unexpected org: ${slug}`
      );
    }

    const dealsBudget = await callComplete({
      ref: { type: 'ref/prompt', name: 'find-real-deals' },
      argument: { name: 'budget_vnd', value: '1' },
    });
    assert.deepEqual(dealsBudget.json.result?.completion.values, [
      '10000000',
      '15000000',
      '100000000',
    ]);

    // 3. audit-merchant-trust: merchant_query + locale
    const merchantPrompt = await callComplete({
      ref: { type: 'ref/prompt', name: 'audit-merchant-trust' },
      argument: { name: 'merchant_query', value: 'cell' },
    });
    assert.deepEqual(merchantPrompt.json.result?.completion.values, [
      'cellphones',
    ]);

    const merchantAll = await callComplete({
      ref: { type: 'ref/prompt', name: 'audit-merchant-trust' },
      argument: { name: 'merchant_query', value: '' },
    });
    assert.equal(merchantAll.json.result?.completion.total, 22);

    // 4. build-shopping-plan: goal (vi/en), budget_vnd, locale
    const goalVi = await callComplete({
      ref: { type: 'ref/prompt', name: 'build-shopping-plan' },
      argument: { name: 'goal', value: 'laptop' },
      context: { arguments: { locale: 'vi' } },
    });
    assert.ok(
      goalVi.json.result?.completion.values.some((v) => v.includes('duoi 25tr'))
    );

    const goalEn = await callComplete({
      ref: { type: 'ref/prompt', name: 'build-shopping-plan' },
      argument: { name: 'goal', value: 'laptop' },
      context: { arguments: { locale: 'en' } },
    });
    assert.ok(
      goalEn.json.result?.completion.values.some((v) =>
        v.includes('genuine deal')
      )
    );

    const localeRes = await callComplete({
      ref: { type: 'ref/prompt', name: 'build-shopping-plan' },
      argument: { name: 'locale', value: '' },
    });
    assert.deepEqual(localeRes.json.result?.completion.values, [
      ...MCP_COMPLETION_LOCALES,
    ]);

    // 5. advise-buy-or-wait: slug + locale
    const adviseRes = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
        argument: { name: 'slug', value: 'apple-m' },
      },
      { readers: productReaders }
    );
    assert.deepEqual(adviseRes.json.result?.completion.values, [
      'apple-macbook-air-m4-16gb',
    ]);
  });

  it('completes all 9 resource templates and restricts rate://digest/deals/{category} to strictly 19 retail/service categories', async () => {
    const templateReaders: Partial<McpDataReaders> = {
      getCachedMasterProducts: async (params) => {
        if (params?.categorySlug === 'chains') {
          return [fakeProduct('highlands-coffee', 'chains')];
        }
        if (params?.categorySlug === 'banks') {
          return [
            fakeProduct('vietcombank', 'banks'),
            fakeProduct('highlands-coffee', 'chains'),
          ];
        }
        const catalog = [
          fakeProduct('apple-iphone-16-pro-max-256gb', 'smartphones'),
          fakeProduct('samsung-galaxy-s25-ultra-256gb', 'smartphones'),
          fakeProduct('lg-oled-c4-55', 'tvs'),
        ];
        return catalog.filter(
          (item) =>
            !params?.categorySlug || item.categorySlug === params.categorySlug
        );
      },
      listPublicBusinesses: async (options) => {
        const all = [
          fakeBusiness('fpt-retail', {
            name: 'FPT Retail',
            primary_domain: 'fptshop.com.vn',
          }),
          fakeBusiness('cellphones', {
            name: 'CellphoneS',
            primary_domain: 'cellphones.com.vn',
          }),
          fakeBusiness('example-com-vn', {
            name: 'Cong ty TNHH Mau',
            primary_domain: 'example.com.vn',
          }),
          fakeBusiness('invalid@email.com'),
          fakeBusiness('__proto__'),
        ];
        const needle = options?.q?.trim().toLowerCase() ?? '';
        const matched = all.filter((biz) => {
          if (!needle) return true;
          const haystack =
            `${biz.slug} ${biz.name} ${biz.primary_domain ?? ''}`.toLowerCase();
          return haystack.includes(needle);
        });
        return {
          businesses: matched,
          total: matched.length,
        };
      },
    };

    // 1. rate://product/{category}/{slug}
    const prodCat = await callComplete({
      ref: { type: 'ref/resource', uri: 'rate://product/{category}/{slug}' },
      argument: { name: 'category', value: '' },
    });
    assert.equal(prodCat.json.result?.completion.total, 38);
    assert.equal(prodCat.json.result?.completion.values.includes('all'), false);

    const prodSlug = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://product/{category}/{slug}' },
        argument: { name: 'slug', value: '' },
        context: { arguments: { category: 'tvs' } },
      },
      { readers: templateReaders }
    );
    assert.deepEqual(prodSlug.json.result?.completion.values, [
      'lg-oled-c4-55',
    ]);

    // 2. rate://merchant/{id} (never returns marketplace platform names)
    const merch = await callComplete({
      ref: { type: 'ref/resource', uri: 'rate://merchant/{id}' },
      argument: { name: 'id', value: 'sh' },
    });
    assert.deepEqual(merch.json.result?.completion, {
      values: [],
      total: 0,
      hasMore: false,
    });

    // 3. rate://business/{slug} (empty, hyphenated prefix, and exact slug)
    const biz = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: '' },
      },
      { readers: templateReaders }
    );
    assert.deepEqual(biz.json.result?.completion.values, [
      'fpt-retail',
      'cellphones',
      'example-com-vn',
    ]);

    const bizHyphenPrefix = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: 'example-c' },
      },
      { readers: templateReaders }
    );
    assert.deepEqual(bizHyphenPrefix.json.result?.completion.values, [
      'example-com-vn',
    ]);

    const bizExact = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: 'example-com-vn' },
      },
      { readers: templateReaders }
    );
    assert.deepEqual(bizExact.json.result?.completion.values, [
      'example-com-vn',
    ]);

    // 4. rate://versus/{slugA}-vs-{slugB}
    const versusB = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://versus/{slugA}-vs-{slugB}' },
        argument: { name: 'slugB', value: '' },
        context: {
          arguments: {
            category: 'smartphones',
            slugA: 'apple-iphone-16-pro-max-256gb',
          },
        },
      },
      { readers: templateReaders }
    );
    assert.deepEqual(versusB.json.result?.completion.values, [
      'samsung-galaxy-s25-ultra-256gb',
    ]);

    // 5. rate://categories/{slug}
    const catSlug = await callComplete({
      ref: { type: 'ref/resource', uri: 'rate://categories/{slug}' },
      argument: { name: 'slug', value: '' },
    });
    assert.equal(catSlug.json.result?.completion.total, 38);
    assert.deepEqual(catSlug.json.result?.completion.values, [
      ...ALL_CANONICAL_CATEGORY_SLUGS,
    ]);

    // 6. rate://chains/{slug}/branches
    const chains = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://chains/{slug}/branches' },
        argument: { name: 'slug', value: '' },
      },
      { readers: templateReaders }
    );
    assert.deepEqual(chains.json.result?.completion.values, [
      'highlands-coffee',
      'vietcombank',
    ]);

    // 7. rate://reviewers/{slug}
    const reviewers = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://reviewers/{slug}' },
        argument: { name: 'slug', value: 'tech' },
      },
      { readers: templateReaders }
    );
    assert.deepEqual(reviewers.json.result?.completion, {
      values: [],
      total: 0,
      hasMore: false,
    });

    // 8. rate://digest/deals/{category} -> strictly 19 retail/service categories
    const digestCat = await callComplete({
      ref: { type: 'ref/resource', uri: 'rate://digest/deals/{category}' },
      argument: { name: 'category', value: '' },
    });
    assert.equal(digestCat.json.result?.completion.total, 19);
    assert.equal(digestCat.json.result?.completion.values.length, 19);
    assert.equal(digestCat.json.result?.completion.hasMore, false);
    assert.equal(
      digestCat.json.result?.completion.values.includes('all'),
      false
    );
    assert.equal(
      digestCat.json.result?.completion.values.includes('restaurants'),
      false
    );
    assert.equal(
      digestCat.json.result?.completion.values.includes('chains'),
      false
    );
    assert.equal(
      digestCat.json.result?.completion.values.includes('banks'),
      false
    );
    assert.equal(
      digestCat.json.result?.completion.values.includes('schools'),
      false
    );
    assert.deepEqual(digestCat.json.result?.completion.values, [
      ...DEAL_RADAR_CATEGORY_SLUGS,
    ]);

    // 9. rate://origin/{code}
    assert.equal(MCP_RESOURCE_TEMPLATE_DEFINITIONS.length, 9);

    const originSlug = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://origin/{code}' },
        argument: { name: 'code', value: 'apple-i' },
      },
      { readers: templateReaders }
    );
    assert.equal(originSlug.status, 200);
    assert.deepEqual(originSlug.json.result?.completion.values, [
      'apple-iphone-16-pro-max-256gb',
    ]);

    let originGuardCalls = 0;
    const originGuardReaders: Partial<McpDataReaders> = {
      getCachedMasterProducts: async () => {
        originGuardCalls += 1;
        return [fakeProduct('apple-iphone-16-pro-max-256gb', 'smartphones')];
      },
    };

    const originDigits = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://origin/{code}' },
        argument: { name: 'code', value: '893' },
      },
      { readers: originGuardReaders }
    );
    assert.equal(originDigits.status, 200);
    assert.deepEqual(originDigits.json.result?.completion, {
      values: [],
      total: 0,
      hasMore: false,
    });

    const originImei = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://origin/{code}' },
        argument: { name: 'code', value: '356938035643809' },
      },
      { readers: originGuardReaders }
    );
    assert.equal(originImei.status, 200);
    assert.equal(originImei.json.error?.code, -32602);
    assert.equal(
      originImei.json.error?.message.includes('356938035643809'),
      false
    );
    assert.equal(originGuardCalls, 0);
  });

  it('caps completions at 100 values, omits total on truncated live reads, and drops PII, IMEI, emails, UUIDs, and unsafe slugs', async () => {
    const many = Array.from({ length: 125 }, (_, i) =>
      fakeProduct(`phone-model-${String(i).padStart(3, '0')}`)
    );
    const dirty = [
      fakeProduct('buyer@example.com'),
      fakeProduct('356938035643809'), // 15-digit IMEI
      fakeProduct('0901234567'), // VN phone
      fakeProduct('550e8400-e29b-41d4-a716-446655440000'), // UUID internal ID
      fakeProduct('__proto__'),
      fakeProduct('constructor'),
      fakeProduct('bad\u2014dash-slug'),
      fakeProduct('bad\u0000ctrl'),
    ];
    const outcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
        argument: { name: 'slug', value: '' },
      },
      {
        getCachedMasterProducts: async (params) => {
          const all = [...dirty, ...many];
          return typeof params?.limit === 'number'
            ? all.slice(0, params.limit)
            : all;
        },
      }
    );
    assert.equal(outcome.kind, 'ok');
    if (outcome.kind === 'ok') {
      assert.equal(outcome.result.completion.values.length, 93);
      assert.ok(
        outcome.result.completion.values.length <= MAX_MCP_COMPLETION_VALUES
      );
      assert.equal(outcome.result.completion.total, undefined);
      assert.equal(outcome.result.completion.hasMore, true);
      assert.ok(
        outcome.result.completion.values.every((v) =>
          v.startsWith('phone-model-')
        )
      );
    }

    // Truncated business directory page also sets hasMore: true and omits total.
    const bizOutcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
        argument: { name: 'slug', value: '' },
      },
      {
        listPublicBusinesses: async () => ({
          businesses: Array.from({ length: 50 }, (_, i) =>
            fakeBusiness(`verified-biz-${String(i).padStart(2, '0')}`)
          ),
          total: 80,
        }),
      }
    );
    assert.equal(bizOutcome.kind, 'ok');
    if (bizOutcome.kind === 'ok') {
      assert.equal(bizOutcome.result.completion.values.length, 50);
      assert.equal(bizOutcome.result.completion.total, undefined);
      assert.equal(bizOutcome.result.completion.hasMore, true);
    }

    // Allows MCP _meta (e.g. progressToken) over HTTP JSON-RPC.
    const metaRes = await callComplete({
      ref: { type: 'ref/prompt', name: 'find-real-deals' },
      argument: { name: 'locale', value: '' },
      _meta: { progressToken: 1 },
    });
    assert.equal(metaRes.status, 200);
    assert.deepEqual(metaRes.json.result?.completion.values, ['vi', 'en']);

    // Supports longer compare-products query_or_slugs lists (> 160 chars, <= 200 chars to match prompts/get).
    const longPrev = `${'a'.repeat(70)}, ${'b'.repeat(70)}`;
    const longCompareRes = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'compare-products' },
        argument: { name: 'query_or_slugs', value: `${longPrev}, sam` },
      },
      {
        readers: {
          getCachedMasterProducts: async () => [
            fakeProduct('samsung-galaxy-s25-ultra-256gb', 'smartphones', {
              brand: 'Samsung',
              name: 'Samsung Galaxy S25 Ultra',
            }),
          ],
        },
      }
    );
    assert.equal(longCompareRes.status, 200);
    assert.deepEqual(longCompareRes.json.result?.completion.values, [
      `${longPrev}, samsung-galaxy-s25-ultra-256gb`,
    ]);
    assert.ok(
      (longCompareRes.json.result?.completion.values[0]?.length ?? 0) >
        MAX_MCP_COMPLETION_VALUE_LENGTH
    );
  });

  it('fails closed to empty results on live reader error or timeout without leaking error details', async () => {
    const errRes = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
        argument: { name: 'slug', value: 'iphone' },
      },
      {
        readers: {
          getCachedMasterProducts: async () => {
            throw new Error('PGRST500 secret_internal_table');
          },
        },
      }
    );
    assert.equal(errRes.status, 200);
    assert.deepEqual(errRes.json.result?.completion, {
      values: [],
      total: 0,
      hasMore: false,
    });

    const stubTimers: Array<ReturnType<typeof setTimeout>> = [];
    const stubResolvers: Array<(rows: MasterProduct[]) => void> = [];
    let timeoutOutcome: Awaited<ReturnType<typeof resolveMcpCompletion>>;
    try {
      timeoutOutcome = await resolveMcpCompletion(
        {
          ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
          argument: { name: 'slug', value: 'iphone' },
        },
        {
          timeoutMs: 25,
          getCachedMasterProducts: () =>
            new Promise<MasterProduct[]>((resolve) => {
              stubResolvers.push(resolve);
              stubTimers.push(
                setTimeout(() => resolve([fakeProduct('late-slug')]), 250)
              );
            }),
        }
      );
    } finally {
      for (const timer of stubTimers) clearTimeout(timer);
      for (const resolve of stubResolvers) resolve([]);
    }
    assert.equal(timeoutOutcome.kind, 'ok');
    if (timeoutOutcome.kind === 'ok') {
      assert.deepEqual(timeoutOutcome.result.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }
  });

  it('rejects unknown refs, unknown args, oversized/control/surrogate inputs, and prototype keys with -32602', async () => {
    const invalidCases: Array<{ label: string; params: unknown }> = [
      { label: 'missing params', params: undefined },
      { label: 'array params', params: [] },
      {
        label: 'unknown prompt',
        params: {
          ref: { type: 'ref/prompt', name: 'non-existent-prompt' },
          argument: { name: 'slug', value: '' },
        },
      },
      {
        label: 'unknown prompt arg',
        params: {
          ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
          argument: { name: 'unknown_arg', value: '' },
        },
      },
      {
        label: 'unknown resource template',
        params: {
          ref: { type: 'ref/resource', uri: 'rate://llms.txt' },
          argument: { name: 'slug', value: '' },
        },
      },
      {
        label: 'unknown resource template arg',
        params: {
          ref: { type: 'ref/resource', uri: 'rate://digest/deals/{category}' },
          argument: { name: 'slug', value: '' },
        },
      },
      {
        label: 'oversized value',
        params: {
          ref: { type: 'ref/prompt', name: 'find-real-deals' },
          argument: {
            name: 'category',
            value: 'a'.repeat(MAX_MCP_COMPLETION_VALUE_LENGTH + 1),
          },
        },
      },
      {
        label: 'control char in value',
        params: {
          ref: { type: 'ref/prompt', name: 'find-real-deals' },
          argument: { name: 'category', value: 'smart\u0000phones' },
        },
      },
      {
        label: 'newline in value',
        params: {
          ref: { type: 'ref/prompt', name: 'find-real-deals' },
          argument: { name: 'category', value: 'smart\nphones' },
        },
      },
      {
        label: 'bidi char in value',
        params: {
          ref: { type: 'ref/prompt', name: 'find-real-deals' },
          argument: { name: 'category', value: 'smart\u202Ephones' },
        },
      },
      {
        label: 'lone surrogate in value',
        params: {
          ref: { type: 'ref/prompt', name: 'find-real-deals' },
          argument: { name: 'category', value: 'smart\uD800phones' },
        },
      },
      {
        label: 'extra top-level key',
        params: {
          ref: { type: 'ref/prompt', name: 'find-real-deals' },
          argument: { name: 'category', value: '' },
          extra: true,
        },
      },
      {
        label: 'constructor key in context.arguments',
        params: {
          ref: { type: 'ref/prompt', name: 'find-real-deals' },
          argument: { name: 'category', value: '' },
          context: { arguments: { constructor: 'polluted' } },
        },
      },
      {
        label: 'prototype key in ref',
        params: {
          ref: {
            type: 'ref/prompt',
            name: 'find-real-deals',
            prototype: 'bad',
          },
          argument: { name: 'category', value: '' },
        },
      },
      {
        label: 'toString key in argument',
        params: {
          ref: { type: 'ref/prompt', name: 'find-real-deals' },
          argument: { name: 'category', value: '', toString: 'bad' },
        },
      },
    ];

    for (const tc of invalidCases) {
      const outcome = await resolveMcpCompletion(tc.params);
      assert.equal(
        outcome.kind,
        'invalid_params',
        `expected invalid_params for ${tc.label}`
      );
      if (tc.params !== undefined && !tc.label.includes('lone surrogate')) {
        const res = await callComplete(tc.params);
        const isProtoGuardCase =
          tc.label.includes('constructor key') ||
          tc.label.includes('prototype key');
        if (isProtoGuardCase) {
          assert.ok(
            res.status === 200 || res.status === 400,
            `expected HTTP 200/400 for ${tc.label}`
          );
          assert.ok(
            res.json.error?.code === -32602 || res.json.error?.code === -32600,
            `expected -32602/-32600 for ${tc.label}`
          );
        } else if (tc.label.includes('toString key')) {
          // mcp.ts sanitizeJsonValueOrThrow strips Object.prototype keys like
          // toString before dispatch while resolveMcpCompletion rejects them directly.
          assert.equal(res.status, 200);
          assert.equal(res.json.error, undefined);
          assert.ok(res.json.result?.completion.values.includes('smartphones'));
        } else {
          assert.equal(res.status, 200, `expected HTTP 200 for ${tc.label}`);
          assert.equal(
            res.json.error?.code,
            -32602,
            `expected -32602 for ${tc.label}`
          );
        }
      }
    }

    // Raw JSON body with literal "__proto__" key is rejected before execution
    const protoRes = await callComplete(null, {
      rawBody:
        '{"jsonrpc":"2.0","id":"proto-1","method":"completion/complete","params":{"ref":{"type":"ref/prompt","name":"find-real-deals"},"argument":{"name":"category","value":""},"__proto__":{"admin":true}}}',
    });
    assert.ok(
      protoRes.json.error?.code === -32602 ||
        protoRes.json.error?.code === -32600
    );
  });

  it('enforces shared MCP rate limiting on completion/complete', async () => {
    const tightLimiter = makeLimiter(1);
    const first = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'find-real-deals' },
        argument: { name: 'locale', value: '' },
      },
      { rateLimiter: tightLimiter }
    );
    assert.equal(first.status, 200);

    const second = await callComplete(
      {
        ref: { type: 'ref/prompt', name: 'find-real-deals' },
        argument: { name: 'locale', value: '' },
      },
      { rateLimiter: tightLimiter }
    );
    assert.equal(second.status, 429);
    assert.ok(second.headers.get('Retry-After'));
  });

  it('restricts rate://versus/{slugA}-vs-{slugB} completions to compatible retail category and excludes sibling, same-item variants, and ambiguous -vs- slugs (DOS/Rate#6081)', async () => {
    const mixedCatalog: Array<Record<string, unknown>> = [
      {
        id: 'mp-ip16pm-256',
        item_id: 'item-ip16pm',
        item_slug: 'apple-iphone-16-pro-max',
        slug: 'apple-iphone-16-pro-max-256gb',
        brand: 'Apple',
        name: 'Apple iPhone 16 Pro Max 256GB',
        model: 'iPhone 16 Pro Max',
        model_key: 'apple:iphone-16-pro-max:256gb',
        metadata: { category_slug: 'smartphones' },
      },
      {
        id: 'mp-ip16pm-512',
        item_id: 'item-ip16pm',
        item_slug: 'apple-iphone-16-pro-max',
        slug: 'apple-iphone-16-pro-max-512gb',
        brand: 'Apple',
        name: 'Apple iPhone 16 Pro Max 512GB',
        model: 'iPhone 16 Pro Max',
        model_key: 'apple:iphone-16-pro-max:512gb',
        metadata: { category_slug: 'smartphones' },
      },
      {
        id: 'mp-ip16pm-1tb',
        slug: 'apple-iphone-16-pro-max-1tb',
        brand: 'Apple',
        name: 'Apple iPhone 16 Pro Max 1TB',
        model: 'iPhone 16 Pro Max',
        model_key: 'apple:iphone-16-pro-max:1024gb',
        specifications: { category_slug: 'smartphones' },
      },
      {
        id: 'mp-ip16pm-alias',
        item_slug: 'apple-iphone-16-pro-max',
        slug: 'iphone-16-pro-max-vna',
        brand: 'Apple',
        name: 'iPhone 16 Pro Max VN/A',
        model: 'iPhone 16 Pro Max',
        metadata: { category_slug: 'smartphones' },
      },
      {
        id: 'mp-s25u',
        item_id: 'item-s25u',
        item_slug: 'samsung-galaxy-s25-ultra',
        slug: 'samsung-galaxy-s25-ultra-256gb',
        brand: 'Samsung',
        name: 'Samsung Galaxy S25 Ultra 256GB',
        model: 'Galaxy S25 Ultra',
        model_key: 'samsung:galaxy-s25-ultra:256gb',
        metadata: { category_slug: 'smartphones' },
      },
      {
        id: 'mp-ambiguous-mid',
        item_id: 'item-amb-1',
        slug: 'phone-a-vs-b',
        brand: 'Demo',
        name: 'Phone A vs B',
        model: 'Phone A vs B',
        metadata: { category_slug: 'smartphones' },
      },
      {
        id: 'mp-ambiguous-end',
        item_id: 'item-amb-2',
        slug: 'phone-edition-vs',
        brand: 'Demo',
        name: 'Phone Edition VS',
        model: 'Phone Edition VS',
        metadata: { category_slug: 'smartphones' },
      },
      {
        id: 'mp-macbook',
        item_id: 'item-macbook-m4',
        slug: 'apple-macbook-air-m4-16gb',
        brand: 'Apple',
        name: 'Apple MacBook Air M4 16GB',
        model: 'MacBook Air M4',
        model_key: 'apple:macbook-air-m4:16gb',
        metadata: { category_slug: 'laptops' },
      },
      {
        id: 'mp-ipad',
        item_id: 'item-ipad-pro',
        slug: 'apple-ipad-pro-m4-256gb',
        brand: 'Apple',
        name: 'Apple iPad Pro M4 256GB',
        model: 'iPad Pro M4',
        model_key: 'apple:ipad-pro-m4:256gb',
        metadata: { category_slug: 'tablets' },
      },
      {
        id: 'mp-savings',
        item_id: 'item-vcb-sav',
        slug: 'vietcombank-savings-12m',
        brand: 'Vietcombank',
        name: 'Vietcombank Savings 12M',
        model: 'Savings 12M',
        metadata: { category_slug: 'bank-savings' },
      },
      {
        id: 'mp-untagged',
        item_id: 'item-untagged',
        slug: 'mystery-untagged-item',
        brand: 'Unknown',
        name: 'Mystery Item',
        model: 'Mystery',
      },
      {
        id: 'mp-restaurant',
        item_id: 'item-pho',
        slug: 'pho-thin-lo-duc',
        brand: 'Pho Thin',
        name: 'Pho Thin Lo Duc',
        model: 'Lo Duc',
        metadata: { category_slug: 'restaurants' },
      },
    ];

    const seenCategoryParams: Array<string | undefined> = [];
    const mixedReader: Partial<McpDataReaders> = {
      getCachedMasterProducts: async (params) => {
        seenCategoryParams.push(params?.categorySlug);
        const needle = params?.search?.trim().toLowerCase() ?? '';
        // Deliberately ignore categorySlug on return to verify defense-in-depth filtering.
        return mixedCatalog.filter((item) => {
          if (!needle) return true;
          const haystack =
            `${String(item.brand)} ${String(item.name)} ${String(item.model)} ${String(item.model_key ?? '')}`.toLowerCase();
          return haystack.includes(needle);
        }) as unknown as MasterProduct[];
      },
    };

    // Sibling slugA resolved without context.arguments.category -> restricts strictly to smartphones.
    const versusB = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://versus/{slugA}-vs-{slugB}' },
        argument: { name: 'slugB', value: '' },
        context: {
          arguments: { slugA: 'apple-iphone-16-pro-max-256gb' },
        },
      },
      { readers: mixedReader }
    );
    assert.equal(versusB.status, 200);
    assert.deepEqual(versusB.json.result?.completion, {
      values: ['samsung-galaxy-s25-ultra-256gb'],
      total: 1,
      hasMore: false,
    });
    assert.ok(seenCategoryParams.includes('smartphones'));

    // Also works when sibling is slugB and we complete slugA.
    const versusA = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://versus/{slugA}-vs-{slugB}' },
        argument: { name: 'slugA', value: 'apple-i' },
        context: {
          arguments: { slugB: 'samsung-galaxy-s25-ultra-256gb' },
        },
      },
      { readers: mixedReader }
    );
    assert.deepEqual(versusA.json.result?.completion.values, [
      'apple-iphone-16-pro-max-256gb',
      'apple-iphone-16-pro-max-512gb',
      'apple-iphone-16-pro-max-1tb',
    ]);

    // Conflicting context category fails closed.
    const conflictingCat = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://versus/{slugA}-vs-{slugB}' },
        argument: { name: 'slugB', value: '' },
        context: {
          arguments: {
            category: 'laptops',
            slugA: 'apple-iphone-16-pro-max-256gb',
          },
        },
      },
      { readers: mixedReader }
    );
    assert.deepEqual(conflictingCat.json.result?.completion, {
      values: [],
      total: 0,
      hasMore: false,
    });

    // Non-retail sibling (bank-savings, restaurants) fails closed.
    for (const badSibling of ['vietcombank-savings-12m', 'pho-thin-lo-duc']) {
      const res = await callComplete(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://versus/{slugA}-vs-{slugB}',
          },
          argument: { name: 'slugB', value: '' },
          context: { arguments: { slugA: badSibling } },
        },
        { readers: mixedReader }
      );
      assert.deepEqual(res.json.result?.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }

    // Untagged sibling (no explicit category_slug) fails closed instead of defaulting to smartphones.
    const untaggedRes = await callComplete(
      {
        ref: { type: 'ref/resource', uri: 'rate://versus/{slugA}-vs-{slugB}' },
        argument: { name: 'slugB', value: '' },
        context: { arguments: { slugA: 'mystery-untagged-item' } },
      },
      { readers: mixedReader }
    );
    assert.deepEqual(untaggedRes.json.result?.completion, {
      values: [],
      total: 0,
      hasMore: false,
    });

    // Unresolvable sibling or ambiguous sibling slug fails closed.
    for (const missingOrBad of [
      'non-existent-phone',
      'phone-a-vs-b',
      'phone-edition-vs',
      '__proto__',
    ]) {
      const res = await callComplete(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://versus/{slugA}-vs-{slugB}',
          },
          argument: { name: 'slugB', value: '' },
          context: { arguments: { slugA: missingOrBad } },
        },
        { readers: mixedReader }
      );
      assert.deepEqual(res.json.result?.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }

    // Non-retail or invalid context category without sibling fails closed.
    for (const badCat of ['bank-savings', 'restaurants', 'chains', 'unknown']) {
      const res = await callComplete(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://versus/{slugA}-vs-{slugB}',
          },
          argument: { name: 'slugA', value: '' },
          context: { arguments: { category: badCat } },
        },
        { readers: mixedReader }
      );
      assert.deepEqual(res.json.result?.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }

    // Shared deadline stops candidate read if sibling lookup consumes the budget.
    let callCount = 0;
    const versusTimers: Array<ReturnType<typeof setTimeout>> = [];
    const versusResolvers: Array<(rows: MasterProduct[]) => void> = [];
    let timeoutOutcome: Awaited<ReturnType<typeof resolveMcpCompletion>>;
    try {
      timeoutOutcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://versus/{slugA}-vs-{slugB}',
          },
          argument: { name: 'slugB', value: '' },
          context: { arguments: { slugA: 'apple-iphone-16-pro-max-256gb' } },
        },
        {
          timeoutMs: 30,
          getCachedMasterProducts: () => {
            callCount += 1;
            return new Promise<MasterProduct[]>((resolve) => {
              versusResolvers.push(resolve);
              versusTimers.push(
                setTimeout(
                  () => resolve([mixedCatalog[0] as unknown as MasterProduct]),
                  100
                )
              );
            });
          },
        }
      );
    } finally {
      for (const timer of versusTimers) clearTimeout(timer);
      for (const resolve of versusResolvers) resolve([]);
    }
    assert.equal(timeoutOutcome.kind, 'ok');
    assert.equal(callCount, 1);
    if (timeoutOutcome.kind === 'ok') {
      assert.deepEqual(timeoutOutcome.result.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }

    // rate://merchant/{id} never returns marketplace platform names for any query.
    for (const query of ['', 'sh', 'shopee', 'cell', 'tiki']) {
      const merchRes = await callComplete({
        ref: { type: 'ref/resource', uri: 'rate://merchant/{id}' },
        argument: { name: 'id', value: query },
      });
      assert.equal(merchRes.status, 200);
      assert.deepEqual(merchRes.json.result?.completion, {
        values: [],
        total: 0,
        hasMore: false,
      });
    }
  });

  it('truncates unknown ref.uri tokens with astral emoji at UTF-16 boundary 63..64 without lone surrogates or typographic dashes', async () => {
    const assertWellFormedToken = (message: string, expectedToken: string) => {
      const prefix = 'Unknown MCP resource template ref: ';
      assert.ok(message.startsWith(prefix), `unexpected prefix: ${message}`);
      const token = message.slice(prefix.length);
      assert.ok(token.length <= 64, `token exceeded 64 units: ${token.length}`);
      assert.equal(token, expectedToken);
      assert.equal(HAS_LONE_SURROGATE_RE.test(message), false);
      assert.equal(EM_EN_DASH_RE.test(message), false);
      const maybeToWellFormed = (
        message as unknown as { toWellFormed?: () => string }
      ).toWellFormed;
      if (typeof maybeToWellFormed === 'function') {
        assert.equal(maybeToWellFormed.call(message), message);
      }
    };

    // Astral emoji straddles UTF-16 indices 63..64 (9 + 54 = 63 before U+1F600).
    const straddlingUri = `rate://x/${'a'.repeat(54)}\u{1F600}-tail`;
    const straddlingExpected = `rate://x/${'a'.repeat(54)}`;
    const straddlingParams = {
      ref: { type: 'ref/resource', uri: straddlingUri },
      argument: { name: 'slug', value: '' },
    };
    const straddlingOutcome = await resolveMcpCompletion(straddlingParams);
    assert.equal(straddlingOutcome.kind, 'invalid_params');
    if (straddlingOutcome.kind === 'invalid_params') {
      assertWellFormedToken(straddlingOutcome.message, straddlingExpected);
    }

    const straddlingRpc = await callComplete(straddlingParams);
    assert.equal(straddlingRpc.status, 200);
    assert.equal(straddlingRpc.json.error?.code, -32602);
    assertWellFormedToken(
      straddlingRpc.json.error?.message ?? '',
      straddlingExpected
    );

    // Typographic en/em-dashes replaced with ASCII '-' and astral emoji straddling 63..64 dropped cleanly.
    const dashedUri = `rate://x/\u2013\u2014/${'b'.repeat(51)}\u{1F680}-end`;
    const dashedExpected = `rate://x/--/${'b'.repeat(51)}`;
    const dashedOutcome = await resolveMcpCompletion({
      ref: { type: 'ref/resource', uri: dashedUri },
      argument: { name: 'slug', value: '' },
    });
    assert.equal(dashedOutcome.kind, 'invalid_params');
    if (dashedOutcome.kind === 'invalid_params') {
      assertWellFormedToken(dashedOutcome.message, dashedExpected);
    }

    // Astral emoji ending exactly at UTF-16 index 64 (9 + 53 = 62 before U+1F600) is preserved intact.
    const exactFitUri = `rate://x/${'c'.repeat(53)}\u{1F600}-end`;
    const exactFitExpected = `rate://x/${'c'.repeat(53)}\u{1F600}`;
    const exactFitOutcome = await resolveMcpCompletion({
      ref: { type: 'ref/resource', uri: exactFitUri },
      argument: { name: 'slug', value: '' },
    });
    assert.equal(exactFitOutcome.kind, 'invalid_params');
    if (exactFitOutcome.kind === 'invalid_params') {
      assertWellFormedToken(exactFitOutcome.message, exactFitExpected);
    }
  });
});
