import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MasterProduct } from '@/lib/rate-api';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import { handleMcpHttpPost, type McpDataReaders } from '../mcp';
import { ORIGIN_PII_LABEL_RE, resolveMcpCompletion } from '../mcp-completions';

Object.assign(globalThis, { AsyncLocalStorage });

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const VALID_VN_EAN13 = '8934563138165';

const MIXED_SEPARATOR_AND_SPACE_IDS = [
  'INV-2026 001',
  'INV_2026 001',
  'INV.2026 001',
  'INV/2026 001',
  'INV - 2026 001',
  'INV-HD 001',
  'inv-2026 001',
  'ORDER-HD 00123',
  'ORDER_HD 00123',
  'ORDER.HD 00123',
  'ORDER/HD 00123',
  'ORDER - HD 00123',
  'order-hd 00123',
  'INVOICE-HD 00123',
  'INVOICE_2026 001',
  'INVOICE.2026 001',
  'INVOICE/2026 001',
  'INVOICE - 2026 001',
  'invoice-hd 00123',
] as const;

const BENIGN_ORIGIN_CODES = [
  'order-status',
  'inverter-2000w',
  'mobile-phone',
  'phone-case-iphone-16',
  'inv-draft',
  'order-tracking',
  'invoice-info',
  'INV2000W',
  'MYX33VN/A',
  VALID_VN_EAN13,
] as const;

function makeLimiter(): BoundedSlidingWindowRateLimiter {
  return new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 100,
    maxBuckets: 100,
  });
}

function makeMcpRequest(body: unknown): Request {
  return new Request('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-forwarded-for': '203.0.113.70',
    },
    body: JSON.stringify(body),
  });
}

function makeSampleProduct(): MasterProduct {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    item_id: '22222222-2222-4222-8222-222222222222',
    slug: 'apple-iphone-16-pro-max-256gb',
    name: 'Apple iPhone 16 Pro Max 256GB',
    brand: 'Apple',
    model: 'iPhone 16 Pro Max',
    model_key: 'apple:iphone-16-pro-max:256gb',
    category_slug: 'smartphones',
    status: 'published',
    min_price: 29_990_000,
    rating_score: 4.7,
    expert_rating: 9.2,
    expert_score_10: 9.2,
    total_reviews: 42,
    authentic_review_count: 38,
    metadata: { category_slug: 'smartphones' },
  } as unknown as MasterProduct;
}

describe('DOS/Rate#6370 mixed separator and space invoice/order IDs in ORIGIN_PII_LABEL_RE', () => {
  it('matches mixed separator and space INV/INVOICE/ORDER IDs while preserving benign inputs', () => {
    for (const id of MIXED_SEPARATOR_AND_SPACE_IDS) {
      assert.equal(
        ORIGIN_PII_LABEL_RE.test(id),
        true,
        `expected ORIGIN_PII_LABEL_RE to reject "${id}"`
      );
    }

    for (const safe of BENIGN_ORIGIN_CODES) {
      assert.equal(
        ORIGIN_PII_LABEL_RE.test(safe),
        false,
        `expected ORIGIN_PII_LABEL_RE to allow "${safe}"`
      );
    }
  });

  it('rejects mixed separator and space IDs on both origin completions with 0 DB reads', async () => {
    let readerCalls = 0;
    const guardReaders = {
      getCachedMasterProducts: async () => {
        readerCalls += 1;
        return [makeSampleProduct()];
      },
    };

    const refs = [
      { type: 'ref/prompt' as const, name: 'verify-product-origin' },
      { type: 'ref/resource' as const, uri: 'rate://origin/{code}' },
    ];

    for (const ref of refs) {
      for (const badCode of MIXED_SEPARATOR_AND_SPACE_IDS) {
        const outcome = await resolveMcpCompletion(
          { ref, argument: { name: 'code', value: badCode } },
          guardReaders
        );
        assert.equal(
          outcome.kind,
          'invalid_params',
          `expected invalid_params for "${badCode}" on ${ref.type}`
        );
        assert.equal(
          outcome.message.includes(badCode),
          false,
          `must not echo rejected input "${badCode}"`
        );
        assert.equal(
          EM_EN_DASH_RE.test(outcome.message),
          false,
          `must not contain em/en-dash for "${badCode}"`
        );
      }

      // Percent-encoded slash forms are decoded before PII matching.
      for (const encodedBad of [
        'INV%2F2026 001',
        'ORDER%2FHD 00123',
        'INVOICE%2F2026 001',
      ]) {
        const outcome = await resolveMcpCompletion(
          { ref, argument: { name: 'code', value: encodedBad } },
          guardReaders
        );
        assert.equal(
          outcome.kind,
          'invalid_params',
          `expected invalid_params for "${encodedBad}" on ${ref.type}`
        );
        assert.equal(
          outcome.message.includes(encodedBad),
          false,
          `must not echo rejected input "${encodedBad}"`
        );
      }
    }

    assert.equal(
      readerCalls,
      0,
      'mixed separator and space PII rejections must never query DB'
    );

    for (const ref of refs) {
      for (const safe of [...BENIGN_ORIGIN_CODES, 'MYX33VN%2FA']) {
        const outcome = await resolveMcpCompletion(
          { ref, argument: { name: 'code', value: safe } },
          { getCachedMasterProducts: async () => [] }
        );
        assert.equal(
          outcome.kind,
          'ok',
          `expected "${safe}" to remain accepted on ${ref.type}`
        );
      }
    }
  });

  it('rejects mixed separator and space IDs in verify-product-origin prompt and verify_product_origin tool via detectOriginPiiRejection', async () => {
    let dbTouched = false;
    const guardReaders: Partial<McpDataReaders> = {
      lookupMasterProductByGtin: async () => {
        dbTouched = true;
        return null;
      },
      getCachedMasterProductBySlug: async () => {
        dbTouched = true;
        return null;
      },
      getProductOriginProfile: async () => {
        dbTouched = true;
        return {
          identifiers: [],
          certifications: [],
          attestation: null,
          originProfile: null,
          schemaReady: false,
        };
      },
      lookupOriginByMpnOrCode: async () => {
        dbTouched = true;
        return null;
      },
      lookupOriginByAttestationUid: async () => {
        dbTouched = true;
        return null;
      },
    };

    for (const badCode of [
      'INV-2026 001',
      'ORDER-HD 00123',
      'INVOICE-HD 00123',
      'INV_2026 001',
      'ORDER.HD 00123',
      'ORDER/HD 00123',
    ]) {
      const promptRes = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: `prompt-${badCode}`,
          method: 'prompts/get',
          params: {
            name: 'verify-product-origin',
            arguments: { code: badCode },
          },
        }),
        {
          readers: guardReaders,
          rateLimiter: makeLimiter(),
          auditUrlRateLimiter: makeLimiter(),
        }
      );
      assert.equal(promptRes.status, 200);
      const promptJson = (await promptRes.json()) as {
        error?: { code: number; message: string };
      };
      assert.equal(
        promptJson.error?.code,
        -32602,
        `expected -32602 on prompts/get for "${badCode}"`
      );
      assert.equal(
        promptJson.error?.message.includes(badCode),
        false,
        `must not echo "${badCode}" in prompts/get error`
      );
      assert.equal(
        EM_EN_DASH_RE.test(promptJson.error?.message ?? ''),
        false,
        'prompts/get error must not contain em/en-dash'
      );

      const toolRes = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: `tool-${badCode}`,
          method: 'tools/call',
          params: {
            name: 'verify_product_origin',
            arguments: { code: badCode },
          },
        }),
        {
          readers: guardReaders,
          rateLimiter: makeLimiter(),
          auditUrlRateLimiter: makeLimiter(),
        }
      );
      assert.equal(toolRes.status, 200);
      const toolJson = (await toolRes.json()) as {
        result?: {
          isError?: boolean;
          content?: Array<{ type: string; text: string }>;
          structuredContent?: {
            code?: string;
            reason?: string;
            error?: string;
          };
        };
      };
      assert.equal(
        toolJson.result?.isError,
        true,
        `expected isError=true on verify_product_origin for "${badCode}"`
      );
      assert.equal(
        toolJson.result?.structuredContent?.code,
        'PII_IDENTIFIER_REJECTED',
        `expected PII_IDENTIFIER_REJECTED for "${badCode}"`
      );
      assert.equal(
        toolJson.result?.structuredContent?.reason,
        'pii_rejected',
        `expected pii_rejected reason for "${badCode}"`
      );
      const rawText = toolJson.result?.content?.[0]?.text ?? '';
      assert.equal(
        rawText.includes(badCode),
        false,
        `must not echo "${badCode}" in verify_product_origin response`
      );
    }

    assert.equal(
      dbTouched,
      false,
      'detectOriginPiiRejection must fail closed before any DB lookup'
    );

    // Benign slug prefixes, MPNs, and valid GTIN remain accepted on prompts/get.
    for (const safe of [
      'order-status',
      'inverter-2000w',
      'mobile-phone',
      'phone-case-iphone-16',
      'MYX33VN/A',
      VALID_VN_EAN13,
    ]) {
      const okRes = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: `prompt-ok-${safe}`,
          method: 'prompts/get',
          params: {
            name: 'verify-product-origin',
            arguments: { code: safe },
          },
        }),
        {
          readers: guardReaders,
          rateLimiter: makeLimiter(),
          auditUrlRateLimiter: makeLimiter(),
        }
      );
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as {
        error?: { code: number; message: string };
        result?: { messages?: Array<{ content: { text: string } }> };
      };
      assert.equal(
        okJson.error,
        undefined,
        `expected "${safe}" to be accepted on prompts/get`
      );
      assert.ok(okJson.result?.messages?.[0]?.content.text);
    }
  });
});
