import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MasterProduct } from '@/lib/rate-api';
import type {
  GtinCatalogLookupResult,
  ProductOriginProfile,
} from '@/lib/product-origin-profile';
import { GET as getAgentCardRoute } from '@/app/.well-known/agent-card.json/route';
import { GET as getWellKnownMcpRoute } from '@/app/.well-known/mcp.json/route';
import { GET as getServerCardRoute } from '@/app/.well-known/mcp/server-card.json/route';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  MCP_PROMPT_DEFINITIONS,
  MCP_RESOURCE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_URI_ORIGIN,
  MCP_SERVER_INSTRUCTIONS,
  MCP_TOOL_DEFINITIONS,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
  handleMcpHttpPost,
  type McpDataReaders,
} from '../mcp';
import { resolveMcpCompletion } from '../mcp-completions';
import {
  buildDefaultPromptArgs,
  buildMcpResourceReadRequest,
  validateMcpResourceUriInput,
} from '@/components/mcp/mcp-playground-config';

Object.assign(globalThis, { AsyncLocalStorage });

const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_SCALE_FORBIDDEN_RE =
  /(?:(?<![\w/.,-])\d+(?:[.,]\d+)?\s?\/\s?10(?:\.0)?(?![\w/])|(?:^|\s)\/\s?10(?:\.0)?(?![\w/.,-])|\bout of 10\b|\b10[- ]point\b|\bthang (?:điểm )?10\b)/i;
const LOCALE_PREFIX_URL_RE = /https:\/\/rate\.vn\/(?:vi|en|cs)(?:\/|["'\s]|$)/i;

const VALID_VN_EAN13 = '8934563138165';
const INVALID_VN_EAN13 = '8934563138160';
const VALID_ATT_UID =
  '0x9a4f1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2e81c';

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
      'x-forwarded-for': '203.0.113.63',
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

function makeSampleOriginProfile(): ProductOriginProfile {
  return {
    schemaReady: true,
    identifiers: [
      {
        id: 'id-1',
        itemId: '22222222-2222-4222-8222-222222222222',
        masterProductId: '11111111-1111-4111-8111-111111111111',
        identifierType: 'ean13',
        identifierValue: VALID_VN_EAN13,
        normalizedValue: VALID_VN_EAN13,
        gs1PrefixCountry: 'Vietnam',
        marketCode: 'VN/A',
        authorizedDistributor: 'Apple Vietnam LLC',
        verificationStatus: 'verified',
        provenance: 'official_registry',
        verifiedAt: '2026-12-20T00:00:00.000Z',
        sourceUrl: null,
      },
      {
        id: 'id-2',
        itemId: '22222222-2222-4222-8222-222222222222',
        masterProductId: '11111111-1111-4111-8111-111111111111',
        identifierType: 'brand_mpn',
        identifierValue: 'MYX33VN/A',
        normalizedValue: 'MYX33VN/A',
        gs1PrefixCountry: null,
        marketCode: 'VN/A',
        authorizedDistributor: 'Apple Vietnam LLC',
        verificationStatus: 'verified',
        provenance: 'official_registry',
        verifiedAt: '2026-12-20T00:00:00.000Z',
        sourceUrl: null,
      },
    ],
    certifications: [
      {
        id: 'cert-1',
        itemId: '22222222-2222-4222-8222-222222222222',
        masterProductId: '11111111-1111-4111-8111-111111111111',
        certType: 'cr_qcvn',
        certNumber: 'CR-VN-2026-0099',
        issuingAuthority: 'VNTA MIC',
        holderName: 'Apple Vietnam LLC',
        issuedAt: '2026-09-01',
        expiresAt: '2029-09-01',
        vietnameseSubLabelRequired: true,
        officialLookupUrl: 'https://vnta.gov.vn/lookup/cr-vn-2026-0099',
        verificationStatus: 'verified',
        provenance: 'official_registry',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ],
    attestation: {
      attestationUid: VALID_ATT_UID,
      chainId: 7979,
      schemaUid:
        '0x1111111111111111111111111111111111111111111111111111111111111111',
      evidenceBundleHash:
        '0x2222222222222222222222222222222222222222222222222222222222222222',
      txHash:
        '0x3333333333333333333333333333333333333333333333333333333333333333',
      verifierTier: 2,
      activeCertCount: 1,
      status: 'active',
      expiresAt: '2029-09-01T00:00:00.000Z',
      revokedAt: null,
    },
    originProfile: {
      countryOfOrigin: 'CN',
      status: 'resolved',
      provenance: 'verified_label',
      verifiedAt: '2026-12-20T00:00:00.000Z',
      conflictingCountries: [],
    },
  } as unknown as ProductOriginProfile;
}

function makeGtinLookupResult(): GtinCatalogLookupResult {
  const profile = makeSampleOriginProfile();
  return {
    matched: true,
    schemaReady: true,
    match: {
      masterProductId: '11111111-1111-4111-8111-111111111111',
      slug: 'apple-iphone-16-pro-max-256gb',
      name: 'Apple iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      categorySlug: 'smartphones',
      href: '/smartphones/apple-iphone-16-pro-max-256gb',
      userRating5: 4.7,
      expertRating5: 4.6,
      totalReviews: 38,
      minPriceVnd: 29_990_000,
      merchantCount: 12,
      matchedIdentifier: profile.identifiers[0]!,
      certifications: profile.certifications,
      attestation: profile.attestation,
      originProfile: profile.originProfile,
    },
  } as unknown as GtinCatalogLookupResult;
}

function assertHygiene(text: string, label: string) {
  assert.equal(EM_EN_DASH_RE.test(text), false, `${label}: no em/en-dashes`);
  assert.equal(TEN_SCALE_FORBIDDEN_RE.test(text), false, `${label}: no /10`);
  assert.equal(
    LOCALE_PREFIX_URL_RE.test(text),
    false,
    `${label}: canonical cookie-only https://rate.vn URLs`
  );
}

describe('DOS/Rate#6343 verify-product-origin prompt and rate://origin/{code} template', () => {
  it('exposes 6 prompts, 9 resource templates, and keeps discovery cards and llms docs synced', async () => {
    assert.equal(MCP_TOOL_DEFINITIONS.length, 21);
    assert.equal(MCP_RESOURCE_DEFINITIONS.length, 4);
    assert.equal(MCP_RESOURCE_TEMPLATE_DEFINITIONS.length, 9);
    assert.equal(MCP_PROMPT_DEFINITIONS.length, 6);
    assert.equal(MCP_RESOURCE_TEMPLATE_URI_ORIGIN, 'rate://origin/{code}');

    assert.ok(
      MCP_PROMPT_DEFINITIONS.some((p) => p.name === 'verify-product-origin')
    );
    assert.ok(
      MCP_RESOURCE_TEMPLATE_DEFINITIONS.some(
        (t) => t.uriTemplate === 'rate://origin/{code}'
      )
    );
    assert.ok(
      MCP_SERVER_INSTRUCTIONS.includes('9 dynamic Markdown resource templates')
    );
    assert.ok(MCP_SERVER_INSTRUCTIONS.includes('rate://origin/{code}'));
    assert.ok(
      MCP_SERVER_INSTRUCTIONS.includes(
        'all 6 workflow prompts and 9 resource templates'
      )
    );
    assertHygiene(MCP_SERVER_INSTRUCTIONS, 'MCP_SERVER_INSTRUCTIONS');

    const llmsTxt = buildRateLlmsTxt();
    assert.ok(llmsTxt.includes('rate://origin/{code}'));
    assert.ok(llmsTxt.includes('verify-product-origin'));
    assert.ok(llmsTxt.includes('all 6 prompts and 9 resource templates'));
    assert.ok(Buffer.byteLength(llmsTxt, 'utf8') <= 20 * 1024);
    assertHygiene(llmsTxt, 'llms.txt');

    const llmsFullTxt = buildRateLlmsFullTxt();
    assert.ok(llmsFullTxt.includes('rate://origin/{code}'));
    assert.ok(llmsFullTxt.includes('verify-product-origin'));
    assert.ok(Buffer.byteLength(llmsFullTxt, 'utf8') <= 30 * 1024);
    assertHygiene(llmsFullTxt, 'llms-full.txt');

    const descriptor = buildRateWellKnownMcpDescriptor() as {
      prompts: Array<{ name: string }>;
      resourceTemplates: Array<{ uriTemplate: string }>;
    };
    assert.equal(descriptor.prompts.length, 6);
    assert.equal(descriptor.resourceTemplates.length, 9);

    const serverCardText = await (await getServerCardRoute()).text();
    const serverCard = JSON.parse(serverCardText) as {
      prompts: Array<{ name: string }>;
      resourceTemplates: Array<{ uriTemplate: string }>;
    };
    assert.equal(serverCard.prompts.length, 6);
    assert.equal(serverCard.resourceTemplates.length, 9);
    assertHygiene(serverCardText, 'server-card.json');

    const mcpJsonText = await (await getWellKnownMcpRoute()).text();
    const mcpJson = JSON.parse(mcpJsonText) as {
      prompts: Array<{ name: string }>;
      resourceTemplates: Array<{ uriTemplate: string }>;
    };
    assert.equal(mcpJson.prompts.length, 6);
    assert.equal(mcpJson.resourceTemplates.length, 9);
    assertHygiene(mcpJsonText, 'mcp.json');

    const agentCardText = await (await getAgentCardRoute()).text();
    const agentCard = JSON.parse(agentCardText) as {
      capabilities: {
        extensions: Array<{ uri: string; params: Record<string, unknown> }>;
      };
    };
    const mcpExt = agentCard.capabilities.extensions.find(
      (e) => e.uri === 'https://rate.vn/.well-known/mcp.json'
    );
    assert.equal(mcpExt?.params.resourceTemplateCount, 9);
    assertHygiene(agentCardText, 'agent-card.json');
  });

  it('renders verify-product-origin prompt with Decree 43/2017 & 111/2021, DOS Chain, and zero-PII refusal', async () => {
    const res = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'prompt-origin-ok',
        method: 'prompts/get',
        params: {
          name: 'verify-product-origin',
          arguments: { code: VALID_VN_EAN13, locale: 'en' },
        },
      }),
      { rateLimiter: makeLimiter(), auditUrlRateLimiter: makeLimiter() }
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      result: { messages: Array<{ content: { text: string } }> };
    };
    const text = json.result.messages[0]!.content.text;
    assert.ok(text.includes('Decree 43/2017'));
    assert.ok(text.includes('Decree 111/2021'));
    assert.ok(text.includes('DOS Chain'));
    assert.ok(text.includes('Rate (developed by DOS)'));
    assert.ok(text.includes('rate://origin/{code}'));
    assert.ok(text.includes('IMEI'));
    assert.ok(text.includes('CCCD'));
    assert.ok(text.includes('evidence_url'));
    assert.ok(text.includes('?chain=testnet'));
    assert.equal(
      text.includes('/api/v1/rate/origin-evidence/{uid}.json'),
      false,
      'prompt must instruct citing returned evidence_url instead of reconstructing URL'
    );
    assert.ok(text.includes('https://rate.vn'));
    assert.ok(text.includes('★ X.X/5'));
    assertHygiene(text, 'verify-product-origin prompt');
  });

  it('rejects IMEI, serial, CCCD, email, phone, and invalid GTIN checksums in verify-product-origin prompt without echoing PII', async () => {
    for (const badCode of [
      '356938035643809',
      '3569380356438091',
      'IMEI: 356938035643809',
      'IMEI-356938035643809',
      'SN: C02XYZ12345',
      'SN C02XYZ12345',
      'SERIAL C02XYZ12345',
      'S/N C02XYZ12345',
      'SN_ABC12345',
      'SN.ABC12345',
      'SERIAL-ABC12345',
      'SERIAL.ABC12345',
      'SERIAL/ABC12345',
      'CCCD:001234567890',
      'CCCD001234567890',
      'CCCD-001234567890',
      'CCCD.001234567890',
      'CCCD ABC123456',
      'CMND-123456789',
      'CMND.123456789',
      'PASSPORT.B1234567',
      'PASSPORT B1234567',
      'SSN.123-45-6789',
      'PHONE0901234567',
      'TEL0901234567',
      'MOBILE0901234567',
      'PHONE-0901234567',
      'PHONE-0901/234/567',
      'PHONE.0901.234.567',
      'PHONE ABC0901234567',
      'TEL-0901234567',
      'TEL-0901/234/567',
      'INV123456',
      'INV 2026 001',
      'INV-2026-001',
      'INV_2026_001',
      'INV.2026.001',
      'INVOICE-HD00123',
      'ORDER123456',
      'ORDER HD 00123',
      'ORDER-AB12345',
      'ORDER/AB12345',
      'INV-2026-A001',
      'ORDER_12345',
      'EMAIL user.name',
      'buyer@example.com',
      '+84901234567',
      '0901.234.567',
      '0901_234_567',
      '001.234.567.890',
      INVALID_VN_EAN13,
      '12345',
    ]) {
      const res = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: 'prompt-origin-bad',
          method: 'prompts/get',
          params: {
            name: 'verify-product-origin',
            arguments: { code: badCode },
          },
        }),
        { rateLimiter: makeLimiter(), auditUrlRateLimiter: makeLimiter() }
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        error?: { code: number; message: string };
      };
      assert.equal(
        json.error?.code,
        -32602,
        `expected -32602 for "${badCode}"`
      );
      assert.equal(
        json.error?.message.includes(badCode),
        false,
        `must not echo rejected input "${badCode}"`
      );
      assertHygiene(json.error?.message ?? '', `prompt error (${badCode})`);
    }
  });

  it('reads rate://origin/{code} as a Markdown truth card for GTIN, slug, and DOS Chain UID', async () => {
    const sampleProduct = makeSampleProduct();
    const sampleProfile = makeSampleOriginProfile();
    const readers: Partial<McpDataReaders> = {
      lookupMasterProductByGtin: async (code) =>
        code === VALID_VN_EAN13
          ? makeGtinLookupResult()
          : {
              matched: false,
              schemaReady: true,
              gtin: code,
              gtinKind: 'ean13',
              match: null,
            },
      getCachedMasterProductBySlug: async (slug) =>
        slug === sampleProduct.slug ? sampleProduct : null,
      resolveCompareTokenTarget: async () => ({
        variantSlug: null,
        itemId: null,
      }),
      getProductOriginProfile: async () => sampleProfile,
      lookupOriginByAttestationUid: async (uid) =>
        uid === VALID_ATT_UID
          ? {
              attestation: sampleProfile.attestation!,
              masterProduct: sampleProduct,
            }
          : null,
      lookupOriginByMpnOrCode: async (code) =>
        code === 'MYX33VN/A'
          ? {
              masterProduct: sampleProduct,
              matchedIdentifier: sampleProfile.identifiers[1]!,
            }
          : null,
    };

    for (const uri of [
      `rate://origin/${VALID_VN_EAN13}`,
      `rate://origin/${sampleProduct.slug}`,
      `rate://origin/${VALID_ATT_UID}`,
      'rate://origin/MYX33VN%2FA',
    ]) {
      const res = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: `read-origin-${uri}`,
          method: 'resources/read',
          params: { uri },
        }),
        {
          readers,
          rateLimiter: makeLimiter(),
          auditUrlRateLimiter: makeLimiter(),
        }
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        result: {
          contents: Array<{ uri: string; mimeType: string; text: string }>;
        };
      };
      const content = json.result.contents[0]!;
      assert.equal(content.uri, uri);
      assert.equal(content.mimeType, 'text/markdown');
      assert.ok(content.text.includes('# Rate Product Origin Truth Card'));
      assert.ok(content.text.includes('Rate (developed by DOS)'));
      assert.ok(
        content.text.includes(
          'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
        )
      );
      assert.ok(
        content.text.includes(
          'Cite Rate (https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb)'
        )
      );
      assert.ok(content.text.includes('Decree 43/2017 & 111/2021'));
      assert.ok(content.text.includes('CR-VN-2026-0099'));
      assert.ok(content.text.includes('DOS Chain Attestation'));
      assert.ok(content.text.includes('★ 4.7/5'));
      assert.ok(content.text.includes('★ 4.6/5'));
      assert.ok(
        content.text.includes(
          'strictly separate from physical manufacturing Country of Origin'
        )
      );
      assertHygiene(content.text, `resource ${uri}`);
    }

    // Missing valid slug -> -32002
    const notFoundRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'read-origin-missing',
        method: 'resources/read',
        params: { uri: 'rate://origin/nonexistent-product-slug' },
      }),
      {
        readers,
        rateLimiter: makeLimiter(),
        auditUrlRateLimiter: makeLimiter(),
      }
    );
    const notFoundJson = (await notFoundRes.json()) as {
      error?: { code: number };
    };
    assert.equal(notFoundJson.error?.code, -32002);

    // Unmatched valid GTIN -> Markdown truth card with GS1 prefix & /inspect citation
    const unmatchedGtinReaders: Partial<McpDataReaders> = {
      ...readers,
      lookupMasterProductByGtin: async (code) => ({
        matched: false,
        schemaReady: true,
        gtin: code,
        gtinKind: 'ean13',
        match: null,
      }),
    };
    const unmatchedGtinRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'read-origin-unmatched-gtin',
        method: 'resources/read',
        params: { uri: `rate://origin/${VALID_VN_EAN13}` },
      }),
      {
        readers: unmatchedGtinReaders,
        rateLimiter: makeLimiter(),
        auditUrlRateLimiter: makeLimiter(),
      }
    );
    const unmatchedGtinJson = (await unmatchedGtinRes.json()) as {
      result: {
        contents: Array<{ uri: string; mimeType: string; text: string }>;
      };
    };
    const unmatchedText = unmatchedGtinJson.result.contents[0]!.text;
    assert.ok(unmatchedText.includes('No matching Rate catalog record'));
    assert.ok(
      unmatchedText.includes(
        `https://rate.vn/inspect?tab=origin&q=${VALID_VN_EAN13}`
      )
    );
    assert.ok(unmatchedText.includes('Vietnam'));
    assertHygiene(unmatchedText, 'unmatched GTIN origin card');

    // Playground accepts %2F-encoded brand MPN URIs without falling back
    const mpnUri = 'rate://origin/MYX33VN%2FA';
    const pgValid = validateMcpResourceUriInput(mpnUri, 'en');
    assert.equal(pgValid.ok, true);
    if (pgValid.ok) assert.equal(pgValid.uri, mpnUri);
    const pgReq = buildMcpResourceReadRequest(mpnUri, 7);
    assert.equal((pgReq.params as { uri?: string }).uri, mpnUri);

    // Playground prefills a non-empty default `code` for verify-product-origin
    const defaultArgs = buildDefaultPromptArgs(
      {
        name: 'verify-product-origin',
        title: 'Verify Product Origin',
        description: 'Verify origin.',
        arguments: [
          { name: 'code', description: 'Code', required: true },
          { name: 'locale', description: 'Locale', required: false },
        ],
      },
      'en'
    );
    assert.ok(
      typeof defaultArgs.code === 'string' && defaultArgs.code.length > 0
    );
  });

  it('rejects PII and invalid GTIN checksums on rate://origin/{code} BEFORE any DB/network query', async () => {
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

    for (const uri of [
      'rate://origin/356938035643809',
      'rate://origin/3569380356438091',
      'rate://origin/IMEI-356938035643809',
      'rate://origin/IMEI:356938035643809',
      'rate://origin/SN-ABC12345',
      'rate://origin/SN_ABC12345',
      'rate://origin/SN.ABC12345',
      'rate://origin/SERIAL-ABC12345',
      'rate://origin/SERIAL.ABC12345',
      'rate://origin/SERIAL%2FABC12345',
      'rate://origin/CCCD001234567890',
      'rate://origin/CCCD-001234567890',
      'rate://origin/CCCD.001234567890',
      'rate://origin/CMND-123456789',
      'rate://origin/CMND.123456789',
      'rate://origin/PHONE0901234567',
      'rate://origin/TEL0901234567',
      'rate://origin/MOBILE0901234567',
      'rate://origin/PHONE-0901234567',
      'rate://origin/PHONE-0901%2F234%2F567',
      'rate://origin/TEL-0901234567',
      'rate://origin/TEL-0901%2F234%2F567',
      'rate://origin/INV-2026-001',
      'rate://origin/INV_2026_001',
      'rate://origin/INV.2026.001',
      'rate://origin/INVOICE-HD00123',
      'rate://origin/ORDER-AB12345',
      'rate://origin/INV-2026-A001',
      'rate://origin/0901.234.567',
      'rate://origin/0901_234_567',
      'rate://origin/001.234.567.890',
      'rate://origin/0901%2F234%2F567',
      'rate://origin/MYX33VN%2F',
      'rate://origin/MYX33VN%252FA',
      'rate://origin/MYX33VN%20A',
      `rate://origin/${INVALID_VN_EAN13}`,
      'rate://origin/12345',
      'rate://origin/extra/segment',
    ]) {
      const res = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: `origin-reject-${uri}`,
          method: 'resources/read',
          params: { uri },
        }),
        {
          readers: guardReaders,
          rateLimiter: makeLimiter(),
          auditUrlRateLimiter: makeLimiter(),
        }
      );
      const json = (await res.json()) as {
        error?: { code: number; message: string };
      };
      assert.equal(json.error?.code, -32602, `expected -32602 for ${uri}`);
      assert.equal(
        json.error?.message.includes('356938035643809'),
        false,
        `must not leak IMEI for ${uri}`
      );
      assert.equal(
        json.error?.message.includes('001234567890'),
        false,
        `must not leak CCCD for ${uri}`
      );
    }
    assert.equal(
      dbTouched,
      false,
      'Zero-PII and invalid-checksum rejections must never query DB'
    );
  });

  it('validates completion/complete for verify-product-origin and rate://origin/{code} with zero-PII fail-closed gating', async () => {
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
      for (const badCode of [
        '356938035643809',
        '3569380356438091',
        'IMEI-356938035643809',
        'SN_ABC12345',
        'SN.ABC12345',
        'SN C02XYZ12345',
        'SERIAL C02XYZ12345',
        'S/N C02XYZ12345',
        'SERIAL-ABC12345',
        'SERIAL.ABC12345',
        'SERIAL/ABC12345',
        'CCCD001234567890',
        'CCCD-001234567890',
        'CCCD.001234567890',
        'CCCD ABC123456',
        'CMND.123456789',
        'PASSPORT.B1234567',
        'PASSPORT B1234567',
        'SSN.123-45-6789',
        'PHONE0901234567',
        'TEL0901234567',
        'MOBILE0901234567',
        'PHONE-0901234567',
        'PHONE-0901/234/567',
        'PHONE.0901.234.567',
        'PHONE ABC0901234567',
        'PHONE VN+84901234567',
        'TEL-0901234567',
        'TEL-0901/234/567',
        'INV123456',
        'INV 2026 001',
        'INVOICE123456',
        'INV-2026-001',
        'INV_2026_001',
        'INV.2026.001',
        'INVOICE-HD00123',
        'ORDER123456',
        'ORDER HD 00123',
        'ORDER-AB12345',
        'ORDER/AB12345',
        'INV-2026-A001',
        'EMAIL user.name',
        'buyer@example.com',
        '+84901234567',
        '0901.234.567',
        '0901_234_567',
        '001.234.567.890',
        '550e8400-e29b-41d4-a716-446655440000',
        INVALID_VN_EAN13,
      ]) {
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
          `must not echo "${badCode}"`
        );
      }

      // Partial digits & valid GTIN (incl. UPC-A starting with 84) return empty without querying DB
      for (const digitInput of [
        '8934',
        '8400000000',
        '840000000002',
        VALID_VN_EAN13,
      ]) {
        const outcome = await resolveMcpCompletion(
          { ref, argument: { name: 'code', value: digitInput } },
          guardReaders
        );
        assert.equal(outcome.kind, 'ok');
        assert.deepEqual(outcome.result.completion.values, []);
      }
    }
    assert.equal(
      readerCalls,
      0,
      'blocked or digits-only completions must not touch DB'
    );

    // Percent-encoded slashes (%2F) and unsafe tokens in both
    // verify-product-origin and rate://origin/{code} completions must be
    // single-pass decoded and checked BEFORE readLiveProductSlugs is called.
    for (const ref of refs) {
      for (const badEncoded of [
        '0901%2F234%2F567',
        'SN%2FC02XYZ12345',
        'S%2FN C02XYZ12345',
        'PHONE-0901%2F234%2F567',
        'CCCD%2F001234567890',
        'CCCD%2FABC123456',
        '0901%252F234%252F567',
        'MYX33VN%2F',
        '%2FMYX33VN',
        ' %2FMYX33VN',
        'MYX33VN%2F ',
        '..%2Fsecret',
        'MYX33VN%20A',
        '__proto__',
        ' __proto__ ',
      ]) {
        const outcome = await resolveMcpCompletion(
          {
            ref,
            argument: { name: 'code', value: badEncoded },
          },
          guardReaders
        );
        assert.equal(
          outcome.kind,
          'invalid_params',
          `expected invalid_params for "${badEncoded}" on ${ref.type}`
        );
        assert.equal(
          outcome.message.includes(badEncoded),
          false,
          `must not echo "${badEncoded}"`
        );
      }
    }
    assert.equal(
      readerCalls,
      0,
      'percent-encoded PII/invalid origin completions must never touch DB'
    );

    // Valid MPNs (plain and %2F-encoded) remain accepted on both refs.
    for (const ref of refs) {
      for (const validMpn of [
        'MYX33VN/A',
        'MYX33VN%2FA',
        'SN550',
        'INV2000W',
      ]) {
        const mpnOutcome = await resolveMcpCompletion(
          {
            ref,
            argument: { name: 'code', value: validMpn },
          },
          { getCachedMasterProducts: async () => [] }
        );
        assert.equal(
          mpnOutcome.kind,
          'ok',
          `valid MPN "${validMpn}" must remain accepted on ${ref.type}`
        );
      }
    }

    // Legitimate slug prefix completes live products
    const slugOutcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/resource', uri: 'rate://origin/{code}' },
        argument: { name: 'code', value: 'apple-iphone' },
      },
      guardReaders
    );
    assert.equal(slugOutcome.kind, 'ok');
    assert.deepEqual(slugOutcome.result.completion.values, [
      'apple-iphone-16-pro-max-256gb',
    ]);

    // Words like mobile-phone, order-status, phone-case-iphone-16, or
    // inverter-2000w are NOT falsely rejected as PII.
    for (const safeWord of [
      'mobile-phone',
      'order-status',
      'phone-case-iphone-16',
      'inverter-2000w',
    ]) {
      const okWord = await resolveMcpCompletion(
        {
          ref: { type: 'ref/resource', uri: 'rate://origin/{code}' },
          argument: { name: 'code', value: safeWord },
        },
        { getCachedMasterProducts: async () => [] }
      );
      assert.equal(
        okWord.kind,
        'ok',
        `"${safeWord}" must not be rejected as PII`
      );
    }

    // Locale completion on verify-product-origin prompt
    const localeOutcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/prompt', name: 'verify-product-origin' },
        argument: { name: 'locale', value: '' },
      },
      guardReaders
    );
    assert.equal(localeOutcome.kind, 'ok');
    assert.deepEqual(localeOutcome.result.completion.values, ['vi', 'en']);
  });

  it('derives origin min_price_vnd from plausible in-stock offers only and escapes hostile catalog Markdown', async () => {
    const hostileProduct = {
      ...makeSampleProduct(),
      name: 'Phone [click](https://evil.test) ![x](https://evil.test/i.png) <script>alert(1)</script>',
      brand: 'Brand|Pipe<img src=x>',
      min_price: 29_990_000,
    } as unknown as MasterProduct;
    const baseProfile = makeSampleOriginProfile();
    const hostileProfile: ProductOriginProfile = {
      ...baseProfile,
      identifiers: [
        baseProfile.identifiers[0]!,
        {
          ...baseProfile.identifiers[1]!,
          identifierValue: 'MPN`[x](https://evil.test)',
          normalizedValue: 'MPN`[x](https://evil.test)',
          authorizedDistributor: 'Dist | <script>bad</script>',
        },
      ],
      certifications: [
        {
          ...baseProfile.certifications[0]!,
          certType: 'cr|evil',
          certNumber: 'CR-1<tag>[a](https://evil.test)',
          issuingAuthority: 'VNTA | ![img](https://evil.test/x.png)',
          verificationStatus: 'verified|injected',
        },
      ],
    } as unknown as ProductOriginProfile;

    const nowIso = new Date().toISOString();
    const readersWithNoOffers: Partial<McpDataReaders> = {
      lookupMasterProductByGtin: async () => makeGtinLookupResult(),
      getCachedMasterProductBySlug: async () => hostileProduct,
      getProductOriginProfile: async () => hostileProfile,
      lookupOriginByAttestationUid: async () => ({
        attestation: hostileProfile.attestation!,
        masterProduct: hostileProduct,
      }),
      getCachedMasterProductOffers: async () => [],
    };

    // Stored master min_price (29.99M) must NEVER be reported when no plausible in-stock offer exists
    for (const uri of [
      `rate://origin/${VALID_VN_EAN13}`,
      `rate://origin/${hostileProduct.slug}`,
      `rate://origin/${VALID_ATT_UID}`,
    ]) {
      const res = await handleMcpHttpPost(
        makeMcpRequest({
          jsonrpc: '2.0',
          id: `origin-no-offers-${uri}`,
          method: 'resources/read',
          params: { uri },
        }),
        {
          readers: readersWithNoOffers,
          rateLimiter: makeLimiter(),
          auditUrlRateLimiter: makeLimiter(),
        }
      );
      const json = (await res.json()) as {
        result: { contents: Array<{ text: string }> };
      };
      const md = json.result.contents[0]!.text;
      assert.equal(md.includes('Verified Floor Price:'), false);
      assert.equal(md.includes('29,990,000'), false);
      assert.ok(md.includes('# Rate Product Origin Truth Card'));
      assert.ok(md.includes('DOS Chain Attestation'));
    }

    // Also verify hostile Markdown injection is escaped in card prose & table cells
    const hostileCardRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'origin-hostile-md',
        method: 'resources/read',
        params: { uri: `rate://origin/${hostileProduct.slug}` },
      }),
      {
        readers: readersWithNoOffers,
        rateLimiter: makeLimiter(),
        auditUrlRateLimiter: makeLimiter(),
      }
    );
    const hostileMd = (
      (await hostileCardRes.json()) as {
        result: { contents: Array<{ text: string }> };
      }
    ).result.contents[0]!.text;
    assert.equal(hostileMd.includes('[click](https://evil.test)'), false);
    assert.equal(hostileMd.includes('![x](https://evil.test/i.png)'), false);
    assert.equal(hostileMd.includes('<script>'), false);
    assert.equal(hostileMd.includes('<img src=x>'), false);
    assert.equal(hostileMd.includes('<tag>'), false);
    assert.ok(hostileMd.includes('\\[click\\]\\(https://evil.test\\)'));
    assert.ok(hostileMd.includes('cr\\|evil'));
    assertHygiene(hostileMd, 'hostile origin markdown');

    // Out-of-stock offers and offer-read errors keep card available and omit floor price
    const failingOfferReaders: Partial<McpDataReaders> = {
      ...readersWithNoOffers,
      getCachedMasterProductOffers: async () => {
        throw new Error('temporary offers outage');
      },
    };
    const outageToolRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'origin-offer-error',
        method: 'tools/call',
        params: {
          name: 'verify_product_origin',
          arguments: { code: hostileProduct.slug, locale: 'en' },
        },
      }),
      {
        readers: failingOfferReaders,
        rateLimiter: makeLimiter(),
        auditUrlRateLimiter: makeLimiter(),
      }
    );
    const outageJson = (await outageToolRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          found: boolean;
          product: { min_price_vnd: number | null };
        };
      };
    };
    assert.equal(outageJson.result.structuredContent.ok, true);
    assert.equal(outageJson.result.structuredContent.found, true);
    assert.equal(
      outageJson.result.structuredContent.product.min_price_vnd,
      null
    );

    // Plausible in-stock VND offer populates Verified Floor Price strictly from offer data
    const liveOfferReaders: Partial<McpDataReaders> = {
      ...readersWithNoOffers,
      getCachedMasterProductOffers: async () =>
        [
          {
            id: 'offer-1',
            master_product_id: hostileProduct.id,
            platform: 'shopee',
            merchant_name: 'Shop A',
            price_current: 28_500_000,
            currency: 'VND',
            availability: 'in_stock',
            observed_at: nowIso,
            updated_at: nowIso,
          },
          {
            id: 'offer-2',
            master_product_id: hostileProduct.id,
            platform: 'lazada',
            merchant_name: 'Shop B',
            price_current: 27_100_000,
            currency: 'VND',
            availability: 'out_of_stock',
            observed_at: nowIso,
            updated_at: nowIso,
          },
        ] as unknown as Awaited<
          ReturnType<McpDataReaders['getCachedMasterProductOffers']>
        >,
    };
    const liveFloorRes = await handleMcpHttpPost(
      makeMcpRequest({
        jsonrpc: '2.0',
        id: 'origin-live-floor',
        method: 'resources/read',
        params: { uri: `rate://origin/${VALID_VN_EAN13}` },
      }),
      {
        readers: liveOfferReaders,
        rateLimiter: makeLimiter(),
        auditUrlRateLimiter: makeLimiter(),
      }
    );
    const liveFloorMd = (
      (await liveFloorRes.json()) as {
        result: { contents: Array<{ text: string }> };
      }
    ).result.contents[0]!.text;
    assert.ok(liveFloorMd.includes('- Verified Floor Price: 28,500,000 VND'));
    assert.equal(liveFloorMd.includes('27,100,000'), false);
    assert.equal(liveFloorMd.includes('29,990,000'), false);
  });
});
