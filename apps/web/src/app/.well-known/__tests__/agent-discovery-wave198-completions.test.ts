import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@/lib/rate-api';
import {
  CANONICAL_RATE_ORIGIN,
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_RESOURCE_TEMPLATE_URI_DIGEST_DEALS_CATEGORY,
  MCP_RESOURCE_TEMPLATE_URI_ORIGIN,
  buildRateLlmsFullTxt,
  buildRateLlmsTxt,
  buildRateWellKnownMcpDescriptor,
} from '@/server/rate/mcp';
import {
  DEAL_RADAR_CATEGORY_SLUGS,
  MAX_MCP_COMPLETION_VALUES,
  resolveMcpCompletion,
} from '@/server/rate/mcp-completions';
import * as agentCardRoute from '../agent-card.json/route';
import * as serverCardRoute from '../mcp/server-card.json/route';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EM_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_SCALE_RE =
  /(?:(?<![\w/.,-])\d+(?:[.,]\d+)?\s?\/\s?10(?:\.0)?(?![\w/])|(?:^|\s)\/\s?10(?:\.0)?(?![\w/.,-])|\bout of 10\b|\b10[- ]point\b|\bthang (?:điểm )?10\b)/i;
const LOCALE_PREFIX_URL_RE = /https:\/\/rate\.vn\/(?:vi|en|cs)(?:\/|["'\s]|$)/i;

function assertDiscoveryClean(text: string, label: string) {
  assert.equal(
    EM_EN_DASH_RE.test(text),
    false,
    `${label} must contain zero em-dashes or en-dashes`
  );
  assert.equal(
    TEN_SCALE_RE.test(text),
    false,
    `${label} must never reference /10 ratings`
  );
  assert.equal(
    LOCALE_PREFIX_URL_RE.test(text),
    false,
    `${label} must use canonical cookie-only https://rate.vn URLs`
  );
}

describe('DOS/Rate#6096 Wave 198 agent discovery completion/complete and 9 resource templates', () => {
  it('aligns llms.txt wording for rate://digest/deals/{category} to 19 Deal Radar categories', () => {
    const llmsTxt = buildRateLlmsTxt();
    assertDiscoveryClean(llmsTxt, 'llms.txt');
    assert.ok(
      Buffer.byteLength(llmsTxt, 'utf8') <= 20 * 1024,
      `llms.txt exceeded 20 KB: ${Buffer.byteLength(llmsTxt, 'utf8')} bytes`
    );

    const templateLine = llmsTxt
      .split('\n')
      .find((line) =>
        line.includes(`\`${MCP_RESOURCE_TEMPLATE_URI_DIGEST_DEALS_CATEGORY}\``)
      );
    assert.ok(
      templateLine,
      'llms.txt must document rate://digest/deals/{category}'
    );
    assert.equal(DEAL_RADAR_CATEGORY_SLUGS.length, 19);
    assert.ok(
      templateLine.includes('for any of the 19 Deal Radar categories'),
      `expected aligned Deal Radar wording in llms.txt line, got: ${templateLine}`
    );
    assert.equal(
      templateLine.includes('for any canonical category'),
      false,
      'llms.txt must not retain vague "for any canonical category" wording on digest deals template'
    );
    assert.ok(
      llmsTxt.includes(
        '[AI Plugin](https://rate.vn/.well-known/ai-plugin.json)'
      ),
      'llms.txt must list https://rate.vn/.well-known/ai-plugin.json in its Discovery Index'
    );
  });

  it('documents valid executable completion/complete JSON-RPC 2.0 examples in llms-full.txt', async () => {
    const llmsFullTxt = buildRateLlmsFullTxt();
    assertDiscoveryClean(llmsFullTxt, 'llms-full.txt');
    assert.ok(
      Buffer.byteLength(llmsFullTxt, 'utf8') <= 30 * 1024,
      `llms-full.txt exceeded 30 KB: ${Buffer.byteLength(llmsFullTxt, 'utf8')} bytes`
    );
    assert.ok(
      llmsFullTxt.includes(
        '[AI Plugin](https://rate.vn/.well-known/ai-plugin.json)'
      ),
      'llms-full.txt must list https://rate.vn/.well-known/ai-plugin.json in its Discovery Index'
    );

    const exampleLines = llmsFullTxt
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('`{"jsonrpc":"2.0",'))
      .map((line) => line.slice(1, -1));

    assert.equal(
      exampleLines.length,
      5,
      'llms-full.txt must include 5 concise JSON-RPC 2.0 examples (4 completion/complete + 1 resources/read)'
    );

    const parsedPayloads = exampleLines.map(
      (raw) =>
        JSON.parse(raw) as {
          jsonrpc: string;
          id: number;
          method: string;
          params: Record<string, unknown> & {
            ref?: { type: string; uri?: string; name?: string };
            argument?: { name: string; value: string };
            context?: { arguments?: Record<string, string> };
            uri?: string;
          };
        }
    );

    const completionPayloads = parsedPayloads.filter(
      (p) => p.method === 'completion/complete'
    );
    assert.equal(
      completionPayloads.length,
      4,
      'llms-full.txt must include 4 concise completion/complete JSON-RPC 2.0 examples'
    );

    const readPayloads = parsedPayloads.filter(
      (p) => p.method === 'resources/read'
    );
    assert.equal(
      readPayloads.length,
      1,
      'llms-full.txt must include 1 resources/read JSON-RPC 2.0 example for %2F-encoded MPN'
    );
    assert.equal(readPayloads[0]!.jsonrpc, '2.0');
    assert.equal(readPayloads[0]!.params.uri, 'rate://origin/MYX33VN%2FA');

    const resourceExample = completionPayloads.find(
      (p) =>
        p.params.ref?.type === 'ref/resource' &&
        p.params.ref.uri === MCP_RESOURCE_TEMPLATE_URI_DIGEST_DEALS_CATEGORY
    );
    assert.ok(
      resourceExample,
      'llms-full.txt must include a ref/resource example for rate://digest/deals/{category}'
    );

    const originCompletionExample = completionPayloads.find(
      (p) =>
        p.params.ref?.type === 'ref/resource' &&
        p.params.ref.uri === MCP_RESOURCE_TEMPLATE_URI_ORIGIN
    );
    assert.ok(
      originCompletionExample,
      'llms-full.txt must include a ref/resource example for rate://origin/{code}'
    );

    const localePromptExample = completionPayloads.find(
      (p) =>
        p.params.ref?.type === 'ref/prompt' &&
        typeof p.params.context?.arguments?.locale === 'string'
    );
    assert.ok(
      localePromptExample,
      'llms-full.txt must include a ref/prompt example with context.arguments.locale'
    );

    const categoryPromptExample = completionPayloads.find(
      (p) =>
        p.params.ref?.type === 'ref/prompt' &&
        typeof p.params.context?.arguments?.category === 'string'
    );
    assert.ok(
      categoryPromptExample,
      'llms-full.txt must include a ref/prompt example with context.arguments.category'
    );

    const stubProduct = {
      id: '11111111-1111-4111-8111-111111111111',
      slug: 'apple-iphone-16-pro-max-256gb',
      name: 'Apple iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      model: 'iPhone 16 Pro Max',
      model_key: 'apple:iphone-16-pro-max:256gb',
      category_slug: 'smartphones',
      status: 'published',
    } as unknown as MasterProduct;

    for (const payload of completionPayloads) {
      assert.equal(payload.jsonrpc, '2.0');
      assert.equal(payload.method, 'completion/complete');
      const outcome = await resolveMcpCompletion(payload.params, {
        getCachedMasterProducts: async () => [stubProduct],
      });
      assert.equal(outcome.kind, 'ok');
      assert.ok(Array.isArray(outcome.result.completion.values));
      assert.ok(outcome.result.completion.values.length > 0);
      assert.equal(typeof outcome.result.completion.hasMore, 'boolean');
    }
  });

  it('exposes completions capability, 9 resourceTemplates, and completions summary in /.well-known/mcp/server-card.json', async () => {
    const res = await serverCardRoute.GET();
    assert.equal(res.status, 200);
    const rawText = await res.text();
    assertDiscoveryClean(rawText, 'GET /.well-known/mcp/server-card.json');
    assert.ok(Buffer.byteLength(rawText, 'utf8') < 128 * 1024);

    const descriptor = buildRateWellKnownMcpDescriptor() as {
      capabilities: Record<string, unknown>;
      resourceTemplates: Array<{
        uriTemplate: string;
        name: string;
        title: string;
        description: string;
        mimeType: string;
      }>;
    };

    const card = JSON.parse(rawText) as {
      capabilities: Record<string, unknown>;
      resourceTemplates: Array<{
        uriTemplate: string;
        name: string;
        title: string;
        description: string;
        mimeType: string;
      }>;
      completions: {
        method: string;
        maxValues: number;
        digestDealCategories: number;
      };
    };

    assert.deepEqual(card.capabilities.completions, {});
    assert.deepEqual(card.capabilities, descriptor.capabilities);
    assert.equal(MCP_RESOURCE_TEMPLATE_DEFINITIONS.length, 9);
    assert.equal(card.resourceTemplates.length, 9);
    assert.deepEqual(card.resourceTemplates, descriptor.resourceTemplates);
    assert.deepEqual(
      card.resourceTemplates.map((t) => t.uriTemplate),
      MCP_RESOURCE_TEMPLATE_DEFINITIONS.map((t) => t.uriTemplate)
    );
    assert.deepEqual(card.completions, {
      method: 'completion/complete',
      maxValues: MAX_MCP_COMPLETION_VALUES,
      digestDealCategories: DEAL_RADAR_CATEGORY_SLUGS.length,
    });
    assert.equal(card.completions.maxValues, 100);
    assert.equal(card.completions.digestDealCategories, 19);

    const routeSrc = fs.readFileSync(
      path.join(THIS_DIR, '../mcp/server-card.json/route.ts'),
      'utf8'
    );
    assert.match(
      routeSrc,
      /capabilities:\s*baseCapabilities\s*\?\?\s*\{[\s\S]*?completions:\s*\{\}/,
      'server-card.json fallback capabilities must include completions: {}'
    );
  });

  it('advertises completion/complete, 9 resource templates, and 19 Deal Radar categories in /.well-known/agent-card.json', async () => {
    const res = await agentCardRoute.GET();
    assert.equal(res.status, 200);
    const rawText = await res.text();
    assertDiscoveryClean(rawText, 'GET /.well-known/agent-card.json');

    const card = JSON.parse(rawText) as {
      capabilities: {
        extensions: Array<{
          uri: string;
          params: Record<string, unknown>;
        }>;
      };
    };
    const mcpExt = card.capabilities.extensions.find(
      (ext) => ext.uri === `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`
    );
    assert.ok(mcpExt, 'agent-card.json must include MCP extension');
    assert.equal(mcpExt.params.completions, true);
    assert.equal(mcpExt.params.completionMethod, 'completion/complete');
    assert.equal(
      mcpExt.params.resourceTemplateCount,
      MCP_RESOURCE_TEMPLATE_DEFINITIONS.length
    );
    assert.equal(mcpExt.params.resourceTemplateCount, 9);
    assert.equal(
      mcpExt.params.digestDealCategories,
      DEAL_RADAR_CATEGORY_SLUGS.length
    );
    assert.equal(mcpExt.params.digestDealCategories, 19);
  });
});
