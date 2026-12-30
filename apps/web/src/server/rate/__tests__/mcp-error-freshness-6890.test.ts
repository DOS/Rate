import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import type {
  MasterProduct,
  MasterProductPriceHistorySummary,
  MerchantOffer,
  ReviewAnalysisSummary,
} from '@/lib/rate-api';
import { extractMcpPayloadFreshness } from '../agent-telemetry';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  handleMcpHttpPost,
  MCP_TOOL_DEFINITIONS,
  type HandleMcpRequestOptions,
  type McpDataReaders,
} from '../mcp';

const NOW_ISO = '2026-12-30T13:00:00.000Z';

interface ToolCallEnvelope {
  result: {
    isError?: boolean;
    structuredContent: Record<string, unknown>;
  };
}

let reqCounter = 0;

function makeToolCallRequest(
  name: string,
  args: Record<string, unknown>
): NextRequest {
  reqCounter += 1;
  return new NextRequest('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-forwarded-for': `198.51.100.${(reqCounter % 200) + 1}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `error-freshness-6890-${reqCounter}`,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
}

function makeBaseOpts(
  overrides: Partial<McpDataReaders>
): HandleMcpRequestOptions {
  const limiter = new BoundedSlidingWindowRateLimiter({
    maxRequests: 1000,
    windowMs: 60_000,
  });
  const baseReaders: Partial<McpDataReaders> = {
    nowIso: () => NOW_ISO,
    getCachedMasterProducts: async () => [],
    getCachedMasterProductBySlug: async () => null,
    getCachedMasterProductOffers: async () => [],
    getCachedMasterProductReviews: async () => [],
    getCachedMasterProductReviewSummary: async () =>
      ({
        total_analyzed: 0,
        authentic_pct: 0,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: [],
        cons: [],
        ai_summary: '',
      }) as ReviewAnalysisSummary,
    getCachedMasterProductPriceHistory: async () =>
      ({
        points: [],
        min_price: null,
        max_price: null,
        median_price: null,
      }) as unknown as MasterProductPriceHistorySummary,
    resolveCompareTokenTarget: async () => ({
      variantSlug: null,
      itemId: null,
    }),
    getCachedFilteredReviewCountsByMaster: async () => ({}),
    groupCatalogRowsByItem: async (rows) => rows as MasterProduct[],
    getItemSlugsFor: async () => ({}),
    getCachedCategorySlugById: async () => new Map<string, string>(),
    getCategorySlugByIdUncached: async () => undefined,
    ...overrides,
  };
  return {
    readers: baseReaders,
    rateLimiter: limiter,
    auditUrlRateLimiter: limiter,
  };
}

function matchesOutputSchemaType(
  value: unknown,
  expectedType?: string | string[]
): boolean {
  if (!expectedType) return true;
  const allowed = Array.isArray(expectedType) ? expectedType : [expectedType];
  for (const t of allowed) {
    if (t === 'null' && value === null) return true;
    if (t === 'string' && typeof value === 'string') return true;
    if (t === 'boolean' && typeof value === 'boolean') return true;
    if (
      t === 'integer' &&
      typeof value === 'number' &&
      Number.isInteger(value)
    ) {
      return true;
    }
    if (t === 'number' && typeof value === 'number' && Number.isFinite(value)) {
      return true;
    }
    if (t === 'array' && Array.isArray(value)) return true;
    if (
      t === 'object' &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      return true;
    }
  }
  return false;
}

function assertMatchesOutputSchema(
  toolName: string,
  payload: Record<string, unknown>
): void {
  const def = MCP_TOOL_DEFINITIONS.find((t) => t.name === toolName);
  assert.ok(def, `Missing tool definition for ${toolName}`);
  const schema = def.outputSchema as {
    type: string;
    properties: Record<string, { type?: string | string[] }>;
    required?: string[];
  };
  assert.equal(schema.type, 'object');
  for (const reqKey of schema.required ?? []) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(payload, reqKey),
      `${toolName} missing required outputSchema field "${reqKey}"`
    );
  }
  for (const [key, val] of Object.entries(payload)) {
    const prop = schema.properties[key];
    assert.ok(prop, `${toolName} emitted undocumented top-level key "${key}"`);
    assert.equal(
      matchesOutputSchemaType(val, prop.type),
      true,
      `${toolName}.${key} violates outputSchema type ${JSON.stringify(prop.type)}`
    );
  }
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  overrides: Partial<McpDataReaders>
): Promise<{
  status: number;
  headerFreshness: string | null;
  isError: boolean;
  data: Record<string, unknown>;
}> {
  const res = await handleMcpHttpPost(
    makeToolCallRequest(name, args),
    makeBaseOpts(overrides)
  );
  const body = (await res.json()) as ToolCallEnvelope;
  const isError = body.result.isError === true;
  const data = body.result.structuredContent;
  assertMatchesOutputSchema(name, data);
  return {
    status: res.status,
    headerFreshness: res.headers.get('X-Rate-Data-Freshness'),
    isError,
    data,
  };
}

function makeMasterProduct(
  overrides: Partial<MasterProduct> & Record<string, unknown> = {}
): MasterProduct {
  return {
    id: 'mp-6890-1',
    item_id: 'item-6890-1',
    slug: 'apple-watch-s10-45mm',
    name: 'Apple Watch Series 10 45mm',
    brand: 'Apple',
    status: 'published',
    category_slug: 'smartwatches',
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    authentic_review_count: 10,
    total_reviews: 10,
    merchant_count: 1,
    min_price: 10_000_000,
    updated_at: '2026-12-20T00:00:00.000Z',
    ...overrides,
  } as MasterProduct;
}

describe('DOS/Rate#6890 MCP error and catch-all freshness_source + code', () => {
  it('declares optional code and freshness_source across all 21 tools outputSchemas', () => {
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    for (const tool of MCP_TOOL_DEFINITIONS) {
      const schema = tool.outputSchema as {
        properties: Record<string, { type?: string }>;
      };
      assert.equal(
        schema.properties.code?.type,
        'string',
        `${tool.name} outputSchema must declare optional string "code"`
      );
      assert.equal(
        schema.properties.freshness_source?.type,
        'string',
        `${tool.name} outputSchema must declare optional string "freshness_source"`
      );
    }
  });

  it('search_verified_catalog rejects invalid location filters via JSON-RPC -32602 without leaking wall-clock freshness', async () => {
    const res = await handleMcpHttpPost(
      makeToolCallRequest('search_verified_catalog', {
        category: 'smartphones',
        province: 'ho-chi-minh',
      }),
      makeBaseOpts({})
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      error?: { code?: number; message?: string };
      result?: unknown;
    };
    assert.equal(body.result, undefined);
    assert.equal(body.error?.code, -32602);
    assert.match(body.error?.message ?? '', /province/i);
    assert.equal(
      res.headers.get('X-Rate-Data-Freshness') ?? 'unknown',
      'unknown'
    );
  });

  it('get_22_store_offers_and_price_truth marks missing slug as cache_snapshot + NOT_FOUND', async () => {
    const res = await callTool(
      'get_22_store_offers_and_price_truth',
      { slug: 'non-existent-phone-6890' },
      {}
    );
    assert.equal(res.status, 200);
    assert.equal(res.isError, true);
    assert.equal(res.data.ok, false);
    assert.equal(res.data.code, 'NOT_FOUND');
    assert.equal(res.data.freshness_source, 'cache_snapshot');
    assert.equal(res.data.observed_at, NOW_ISO);
    assert.equal(res.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(res.data, res.isError), 'unknown');
  });

  it('get_22_store_offers_and_price_truth marks mmPin mismatch as cache_snapshot + NOT_FOUND', async () => {
    const watch45 = makeMasterProduct({
      id: 'mp-watch-45',
      item_id: 'item-watch-45',
      slug: 'apple-watch-s10-45mm',
      name: 'Apple Watch Series 10 45mm',
      category_slug: 'smartwatches',
    });
    const watch45Offer = {
      id: 'offer-watch-45',
      product_id: watch45.id,
      master_product_id: watch45.id,
      merchant_name: 'CellphoneS',
      merchant_url: 'https://cellphones.com.vn/apple-watch-s10-45mm',
      offer_url: 'https://cellphones.com.vn/apple-watch-s10-45mm',
      title: 'Apple Watch Series 10 45mm GPS',
      price_current: 10_990_000,
      in_stock: true,
      availability: 'in_stock',
      observed_at: '2026-12-20T00:00:00.000Z',
    } as unknown as MerchantOffer;

    const res = await callTool(
      'get_22_store_offers_and_price_truth',
      { slug: 'apple-watch-s10-45mm@41mm' },
      {
        resolveCompareTokenTarget: async () => ({
          variantSlug: 'apple-watch-s10-45mm',
          itemId: 'item-watch-45',
        }),
        getCachedMasterProductBySlug: async (slug) =>
          slug === 'apple-watch-s10-45mm' ? watch45 : null,
        getCachedMasterProductOffers: async () => [watch45Offer],
      }
    );
    assert.equal(res.status, 200);
    assert.equal(res.isError, true);
    assert.equal(res.data.ok, false);
    assert.equal(res.data.code, 'NOT_FOUND');
    assert.equal(res.data.freshness_source, 'cache_snapshot');
    assert.equal(res.data.observed_at, NOW_ISO);
    assert.equal(res.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(res.data, res.isError), 'unknown');
  });

  it('get_22_store_offers_and_price_truth marks specPin mismatch as cache_snapshot + NOT_FOUND', async () => {
    const phone256 = makeMasterProduct({
      id: 'mp-phone-256',
      item_id: 'item-phone-256',
      slug: 'iphone-16-pro-max-256gb',
      name: 'Apple iPhone 16 Pro Max 256GB',
      category_slug: 'smartphones',
      metadata: { storage_gb: 256 },
    });
    const phone256Offer = {
      id: 'offer-phone-256',
      product_id: phone256.id,
      master_product_id: phone256.id,
      merchant_name: 'FPT Shop',
      merchant_url: 'https://fptshop.com.vn/iphone-16-pro-max-256gb',
      offer_url: 'https://fptshop.com.vn/iphone-16-pro-max-256gb',
      title: 'Apple iPhone 16 Pro Max 256GB VN/A',
      price_current: 32_990_000,
      in_stock: true,
      availability: 'in_stock',
      observed_at: '2026-12-20T00:00:00.000Z',
    } as unknown as MerchantOffer;

    const res = await callTool(
      'get_22_store_offers_and_price_truth',
      { slug: 'iphone-16-pro-max-256gb@rom512gb' },
      {
        resolveCompareTokenTarget: async () => ({
          variantSlug: 'iphone-16-pro-max-256gb',
          itemId: 'item-phone-256',
        }),
        getCachedMasterProductBySlug: async (slug) =>
          slug === 'iphone-16-pro-max-256gb' ? phone256 : null,
        getCachedMasterProductOffers: async () => [phone256Offer],
      }
    );
    assert.equal(res.status, 200);
    assert.equal(res.isError, true);
    assert.equal(res.data.ok, false);
    assert.equal(res.data.code, 'NOT_FOUND');
    assert.equal(res.data.freshness_source, 'cache_snapshot');
    assert.equal(res.data.observed_at, NOW_ISO);
    assert.equal(res.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(res.data, res.isError), 'unknown');
  });

  it('compare_devices_by_use_case marks < 2 valid slugs as cache_snapshot + INVALID_ARGUMENT', async () => {
    const res = await callTool(
      'compare_devices_by_use_case',
      { slugs: ['missing-a-6890', 'missing-b-6890'] },
      {}
    );
    assert.equal(res.status, 200);
    assert.equal(res.isError, true);
    assert.equal(res.data.ok, false);
    assert.equal(res.data.code, 'INVALID_ARGUMENT');
    assert.equal(res.data.freshness_source, 'cache_snapshot');
    assert.equal(res.data.observed_at, NOW_ISO);
    assert.equal(res.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(res.data, res.isError), 'unknown');
  });

  it('optimize_combo_cart marks duplicate resolved product error as cache_snapshot + INVALID_ARGUMENT', async () => {
    const sharedProduct = makeMasterProduct({
      id: 'mp-shared-6890',
      item_id: 'item-shared-6890',
      slug: 'shared-phone-6890',
      name: 'Shared Phone 6890',
      category_slug: 'smartphones',
    });

    const res = await callTool(
      'optimize_combo_cart',
      { items: ['alias-one-6890', 'alias-two-6890'] },
      {
        resolveWatchlistSlug: async () => ({
          variantSlug: 'shared-phone-6890',
          itemSlug: 'shared-phone-6890',
          itemId: 'item-shared-6890',
          itemCategoryId: 'cat-smartphones',
          sizeRequired: false,
        }),
        getCachedMasterProductBySlug: async (slug) =>
          slug === 'shared-phone-6890' ? sharedProduct : null,
      }
    );
    assert.equal(res.status, 200);
    assert.equal(res.isError, true);
    assert.equal(res.data.ok, false);
    assert.equal(res.data.tool, 'optimize_combo_cart');
    assert.equal(res.data.code, 'INVALID_ARGUMENT');
    assert.equal(res.data.freshness_source, 'cache_snapshot');
    assert.equal(res.data.observed_at, NOW_ISO);
    assert.equal(res.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(res.data, res.isError), 'unknown');
  });

  it('generic tools/call catch block marks unexpected throws as cache_snapshot + INTERNAL_ERROR', async () => {
    const res = await callTool(
      'search_verified_catalog',
      { query: 'iphone' },
      {
        getCachedMasterProducts: async () => {
          throw new Error('simulated upstream failure');
        },
      }
    );
    assert.equal(res.status, 200);
    assert.equal(res.isError, true);
    assert.equal(res.data.ok, false);
    assert.equal(res.data.tool, 'search_verified_catalog');
    assert.equal(res.data.code, 'INTERNAL_ERROR');
    assert.equal(res.data.freshness_source, 'cache_snapshot');
    assert.equal(res.data.observed_at, NOW_ISO);
    assert.equal(res.headerFreshness, 'unknown');
    assert.equal(extractMcpPayloadFreshness(res.data, res.isError), 'unknown');
  });
});
