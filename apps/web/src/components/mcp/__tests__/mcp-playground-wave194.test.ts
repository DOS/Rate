import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ALL_CANONICAL_CATEGORY_SLUGS } from '@/lib/canonical-category-slugs';
import McpPlaygroundClient from '../McpPlaygroundClient';
import {
  AI_DIGEST_INSPECTOR_CATEGORIES,
  MCP_PLAYGROUND_COPY,
  MCP_TOOL_PRESETS,
  MCP_TOOL_PRESET_GROUPS,
  buildAiDigestInspectorUrl,
  buildDefaultPromptArgs,
  buildMcpPromptGetRequest,
  buildMcpPromptsListRequest,
  buildMcpResourceReadRequest,
  buildMcpResourceTemplatesListRequest,
  buildMcpResourcesListRequest,
  doesAiDigestResponseMatchParams,
  executeAiDigestInspectorCall,
  executeMcpPromptGetCall,
  executeMcpPromptsListCall,
  executeMcpResourceReadCall,
  executeMcpResourceTemplatesListCall,
  executeMcpResourcesListCall,
  extractMcpMarkdown,
  formatAiDigestCurlSnippet,
  formatMcpPromptGetCurlSnippet,
  formatMcpResourceReadCurlSnippet,
  formatPresetArgsJson,
  parseMcpArgumentsInput,
  parseMcpPromptsListResponse,
  parseMcpResourceTemplatesListResponse,
  parseMcpResourcesListResponse,
  validateMcpResourceUriInput,
} from '../mcp-playground-config';

const here = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(here, '..');
const DASH_RE = new RegExp('[\\u2013\\u2014]|&[mn]dash;', 'i');
const TEN_POINT_RE = new RegExp('/' + '10\\b|thang\\s+10', 'i');
const DOS_LABS_RE = new RegExp('\\bDOS' + ' Labs\\b', 'i');
const CONSUMER_EXPORT_RE = new RegExp('Xuất ' + 'dữ liệu', 'i');

const ALL_21_SERVER_TOOL_NAMES = [
  'search_verified_catalog',
  'get_22_store_offers_and_price_truth',
  'compare_devices_by_use_case',
  'audit_listing_url',
  'get_genuine_deals',
  'optimize_combo_cart',
  'calculate_effective_price',
  'get_chain_branches',
  'get_place_location_facets',
  'get_item_relations',
  'get_bank_type_facets',
  'search_verified_businesses',
  'get_business_profile',
  'get_merchant_trust_profile',
  'get_category_leaderboard',
  'get_reviewer_profile',
  'get_price_history_summary',
  'get_item_review_highlights',
  'verify_product_origin',
  'match_shopping_intent',
  'advise_buy_or_wait',
] as const;

const NO_LOCALE_STRICT_TOOLS = new Set([
  'get_reviewer_profile',
  'get_place_location_facets',
  'get_bank_type_facets',
  'search_verified_businesses',
  'get_business_profile',
]);

describe('MCP Playground Wave 194 (DOS/Rate#6018)', () => {
  it('covers all 21 read-only MCP tools grouped cleanly with strict schema args', () => {
    assert.equal(MCP_TOOL_PRESETS.length, 21);
    const presetNames = new Set(MCP_TOOL_PRESETS.map((p) => p.name));
    assert.equal(presetNames.size, 21, 'no duplicate preset names');
    for (const toolName of ALL_21_SERVER_TOOL_NAMES) {
      assert.ok(presetNames.has(toolName), `missing preset for ${toolName}`);
    }

    const groupIds = new Set(MCP_TOOL_PRESET_GROUPS.map((g) => g.id));
    assert.equal(groupIds.size, 4);

    let groupedTotal = 0;
    for (const group of MCP_TOOL_PRESET_GROUPS) {
      assert.ok(group.label.vi.trim().length > 0);
      assert.ok(group.label.en.trim().length > 0);
      const members = MCP_TOOL_PRESETS.filter((p) => p.group === group.id);
      assert.ok(members.length >= 4, `group ${group.id} should be populated`);
      groupedTotal += members.length;
    }
    assert.equal(groupedTotal, 21);

    for (const preset of MCP_TOOL_PRESETS) {
      assert.ok(groupIds.has(preset.group));
      for (const locale of ['vi', 'en'] as const) {
        const parsed = parseMcpArgumentsInput(
          formatPresetArgsJson(preset, locale),
          locale
        );
        assert.equal(parsed.ok, true, `${preset.id} (${locale}) args valid`);
        if (parsed.ok) {
          if (NO_LOCALE_STRICT_TOOLS.has(preset.name)) {
            assert.equal(
              Object.hasOwn(parsed.args, 'locale'),
              false,
              `${preset.name} must not send unexpected locale key`
            );
          } else {
            assert.equal(parsed.args.locale, locale);
          }
        }
      }
    }
  });

  it('builds and parses dynamic prompts/list and prompts/get requests safely (4 or 5 prompts)', async () => {
    const listReq = buildMcpPromptsListRequest(7);
    assert.deepEqual(listReq, {
      jsonrpc: '2.0',
      id: 7,
      method: 'prompts/list',
      params: {},
    });

    const getReq = buildMcpPromptGetRequest(
      'advise-buy-or-wait',
      {
        slug: 'apple-iphone-16-pro-max-256gb',
        locale: 'vi',
        __proto__: { evil: true },
      },
      9
    );
    assert.equal(getReq.method, 'prompts/get');
    assert.equal(getReq.params.name, 'advise-buy-or-wait');
    assert.equal(
      Object.hasOwn(
        getReq.params.arguments as Record<string, unknown>,
        '__proto__'
      ),
      false
    );

    const curl = formatMcpPromptGetCurlSnippet('advise-buy-or-wait', {
      slug: 'apple-iphone-16-pro-max-256gb',
      locale: 'en',
    });
    assert.match(curl, /prompts\/get/);
    assert.match(curl, /advise-buy-or-wait/);

    // Dynamic list works for 5 prompts (post-#6019) as well as 4 prompts (pre-#6019)
    const mockPromptsPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        prompts: [
          {
            name: 'compare-products',
            title: 'Compare Products on Rate',
            description: 'Compare 2 to 4 products \u2014 verified pricing.',
            arguments: [
              { name: 'query_or_slugs', description: 'Slugs', required: true },
              { name: 'locale', description: 'Locale', required: false },
            ],
          },
          {
            name: 'advise-buy-or-wait',
            title: 'Advise Buy or Wait',
            description: 'Verify timing verdict and 5-star ratings.',
            arguments: [
              { name: 'slug', description: 'Product slug', required: true },
              { name: 'locale', description: 'vi|en', required: false },
            ],
          },
          {
            name: '../invalid',
            title: 'Rejected invalid name',
            description: 'Should be filtered out',
            arguments: [],
          },
        ],
      },
    });
    const parsedPrompts = parseMcpPromptsListResponse(mockPromptsPayload);
    assert.equal(parsedPrompts.length, 2);
    assert.equal(parsedPrompts[1]?.name, 'advise-buy-or-wait');
    assert.doesNotMatch(parsedPrompts[0]!.description, DASH_RE);

    const defaultArgs = buildDefaultPromptArgs(parsedPrompts[1]!, 'vi');
    assert.equal(defaultArgs.slug, 'apple-iphone-16-pro-max-256gb');
    assert.equal(defaultArgs.locale, 'vi');

    const listOutcome = await executeMcpPromptsListCall({
      locale: 'en',
      fetchImpl: async () =>
        new Response(mockPromptsPayload, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.equal(listOutcome.response.ok, true);
    assert.equal(listOutcome.prompts.length, 2);

    const promptGetOutcome = await executeMcpPromptGetCall({
      promptName: 'advise-buy-or-wait',
      args: { slug: 'apple-iphone-16-pro-max-256gb', locale: 'en' },
      locale: 'en',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              description: 'Buy or wait advice \u2014 verified',
              messages: [
                {
                  role: 'user',
                  content: {
                    type: 'text',
                    text: 'Evaluate timing and ★ 4.6 rating.',
                  },
                },
              ],
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        ),
    });
    assert.equal(promptGetOutcome.ok, true);
    assert.match(promptGetOutcome.markdown, /#### user/);
    assert.match(promptGetOutcome.markdown, /★ 4\.6/);
    assert.doesNotMatch(promptGetOutcome.markdown, DASH_RE);

    // Timeout enforcement reuses shared bounded helper
    const timeoutOutcome = await executeMcpPromptGetCall({
      promptName: 'compare-products',
      args: { query_or_slugs: 'a, b' },
      locale: 'en',
      timeoutMs: 15,
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });
    assert.equal(timeoutOutcome.ok, false);
    assert.equal(timeoutOutcome.errorKind, 'timeout');
  });

  it('validates rate:// URIs and dynamically handles resources/list, templates, and resources/read', async () => {
    assert.deepEqual(buildMcpResourcesListRequest(3), {
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/list',
      params: {},
    });
    assert.deepEqual(buildMcpResourceTemplatesListRequest(4), {
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/templates/list',
      params: {},
    });

    assert.equal(validateMcpResourceUriInput('rate://llms.txt', 'en').ok, true);
    assert.equal(
      validateMcpResourceUriInput('rate://digest/deals', 'en').ok,
      true
    );
    assert.equal(
      validateMcpResourceUriInput('rate://product/{category}/{slug}', 'en').ok,
      false,
      'unfilled template placeholders must be rejected before read'
    );
    assert.equal(
      validateMcpResourceUriInput('https://evil.example/a', 'vi').ok,
      false
    );
    assert.equal(
      validateMcpResourceUriInput('rate://product/../secret', 'en').ok,
      false
    );

    const readReq = buildMcpResourceReadRequest('rate://digest/deals', 5);
    assert.deepEqual(readReq, {
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'rate://digest/deals' },
    });

    const curl = formatMcpResourceReadCurlSnippet('rate://digest/deals');
    assert.match(curl, /resources\/read/);
    assert.match(curl, /rate:\/\/digest\/deals/);

    const mockResourcesPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        resources: [
          {
            uri: 'rate://llms.txt',
            name: 'llms-txt',
            title: 'Rate AI Agent Guide',
            description: 'Guide \u2014 canonical.',
            mimeType: 'text/markdown',
          },
          {
            uri: 'rate://digest/deals',
            name: 'deals-digest',
            title: 'Live Deal Digest',
            description: 'Verified deals digest.',
            mimeType: 'text/markdown',
          },
          {
            uri: 'http://evil.example/x',
            name: 'bad',
            title: 'Bad',
            description: 'Filtered',
            mimeType: 'text/plain',
          },
        ],
      },
    });
    const parsedResources = parseMcpResourcesListResponse(mockResourcesPayload);
    assert.equal(parsedResources.length, 2);
    assert.equal(parsedResources[1]?.uri, 'rate://digest/deals');
    assert.doesNotMatch(parsedResources[0]!.description, DASH_RE);

    const mockTemplatesPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      result: {
        resourceTemplates: [
          {
            uriTemplate: 'rate://product/{category}/{slug}',
            name: 'product-truth-card',
            title: 'Product Truth Card',
            description: 'Truth card template.',
            mimeType: 'text/markdown',
          },
          {
            uriTemplate: 'rate://merchant/{id}',
            name: 'merchant-trust-profile',
            title: 'Merchant Trust Profile',
            description: 'Merchant template.',
            mimeType: 'text/markdown',
          },
          {
            uriTemplate: 'rate://business/{slug}',
            name: 'verified-business-profile',
            title: 'Business Profile',
            description: 'Business template.',
            mimeType: 'text/markdown',
          },
          {
            uriTemplate: 'rate://versus/{slugA}-vs-{slugB}',
            name: 'versus-comparison-truth-card',
            title: 'Versus Comparison',
            description: 'Mixed literal and placeholder segment template.',
            mimeType: 'text/markdown',
          },
          {
            uriTemplate: 'rate://categories/{slug}',
            name: 'category-directory-truth-card',
            title: 'Category Directory',
            description: 'Category template.',
            mimeType: 'text/markdown',
          },
          {
            uriTemplate: 'rate://chains/{slug}/branches',
            name: 'chain-branches-directory',
            title: 'Chain Branches',
            description: 'Branches template.',
            mimeType: 'text/markdown',
          },
          {
            uriTemplate: 'rate://reviewers/{slug}',
            name: 'reviewer-profile-truth-card',
            title: 'Reviewer Profile',
            description: 'Reviewer template.',
            mimeType: 'text/markdown',
          },
          {
            uriTemplate: 'rate://digest/deals/{category}',
            name: 'category-deal-digest',
            title: 'Category Deal Digest',
            description: 'Category-scoped deal digest template.',
            mimeType: 'text/markdown',
          },
          {
            uriTemplate: 'rate://product/../{slug}',
            name: 'bad-tpl',
            title: 'Bad',
            description: 'Filtered',
            mimeType: 'text/markdown',
          },
        ],
      },
    });
    const parsedTemplates =
      parseMcpResourceTemplatesListResponse(mockTemplatesPayload);
    assert.equal(parsedTemplates.length, 8);
    assert.ok(
      parsedTemplates.some(
        (tpl) => tpl.uriTemplate === 'rate://versus/{slugA}-vs-{slugB}'
      ),
      'mixed segment template rate://versus/{slugA}-vs-{slugB} must survive parsing'
    );
    assert.ok(
      parsedTemplates.some(
        (tpl) => tpl.uriTemplate === 'rate://digest/deals/{category}'
      ),
      'category deal digest template must survive parsing'
    );

    const resListOutcome = await executeMcpResourcesListCall({
      locale: 'en',
      fetchImpl: async () =>
        new Response(mockResourcesPayload, { status: 200 }),
    });
    assert.equal(resListOutcome.resources.length, 2);

    const tplListOutcome = await executeMcpResourceTemplatesListCall({
      locale: 'en',
      fetchImpl: async () =>
        new Response(mockTemplatesPayload, { status: 200 }),
    });
    assert.equal(tplListOutcome.templates.length, 8);

    // Regression checks for claude-review P1/P2 findings in McpPlaygroundClient.tsx
    const clientSrc = readFileSync(
      join(mcpDir, 'McpPlaygroundClient.tsx'),
      'utf8'
    );
    assert.match(clientSrc, /const handleResourceUriChange =/);
    assert.match(
      clientSrc,
      /onClick=\{\(\) => handleResourceUriChange\(resource\.uri\)\}/
    );
    assert.match(
      clientSrc,
      /onClick=\{\(\) => handleResourceUriChange\(tpl\.uriTemplate\)\}/
    );
    assert.match(clientSrc, /handleResourceUriChange\(event\.target\.value\)/);
    assert.match(
      clientSrc,
      /const bothOk = resOutcome\.response\.ok && tplOutcome\.response\.ok;/
    );
    assert.match(clientSrc, /setResourcesListLoaded\(bothOk\);/);
    assert.match(clientSrc, /disabled=\{!validatedResourceUri\.ok\}/);
    assert.match(clientSrc, /const selectedPromptNameRef = useRef\(''\);/);
    assert.doesNotMatch(
      clientSrc,
      /resOutcome\.resources\[0\]!\.uri/,
      'handleLoadResourcesList must never overwrite user-entered resourceUri after await'
    );

    // Invalid URI short-circuits before fetch
    let fetchCalled = false;
    const badUriOutcome = await executeMcpResourceReadCall({
      uri: 'rate://product/{category}/{slug}',
      locale: 'en',
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(fetchCalled, false);
    assert.equal(badUriOutcome.ok, false);

    // Oversized 1 MB cap on resources/read
    const oversizeOutcome = await executeMcpResourceReadCall({
      uri: 'rate://llms.txt',
      locale: 'en',
      maxBytes: 64,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              contents: [
                {
                  uri: 'rate://llms.txt',
                  mimeType: 'text/markdown',
                  text: 'x'.repeat(200),
                },
              ],
            },
          }),
          { status: 200 }
        ),
    });
    assert.equal(oversizeOutcome.ok, false);
    assert.equal(oversizeOutcome.truncated, true);
    assert.equal(oversizeOutcome.errorKind, 'too_large');

    // JSON resource markdown extraction pretty-prints JSON safely
    const extractedJson = extractMcpMarkdown({
      result: {
        contents: [
          {
            uri: 'rate://catalog/categories',
            mimeType: 'application/json',
            text: '{"count":38}',
          },
        ],
      },
    });
    assert.match(extractedJson, /### rate:\/\/catalog\/categories/);
    assert.match(extractedJson, /```json/);
    assert.match(extractedJson, /"count": 38/);
  });

  it('wires all 38 canonical category slugs into the ai-digest inspector and rejects invalid slugs', async () => {
    assert.equal(AI_DIGEST_INSPECTOR_CATEGORIES.length, 38);
    assert.deepEqual(
      AI_DIGEST_INSPECTOR_CATEGORIES,
      ALL_CANONICAL_CATEGORY_SLUGS
    );

    const built = buildAiDigestInspectorUrl({
      format: 'markdown',
      locale: 'vi',
      category: 'laptops',
      limit: 10,
    });
    assert.equal(built.ok, true);
    if (built.ok) {
      assert.equal(
        built.url,
        '/api/v1/rate/ai-digest?format=markdown&locale=vi&category=laptops&limit=10'
      );
      assert.equal(built.category, 'laptops');
    }

    assert.equal(
      buildAiDigestInspectorUrl({ category: 'nonexistent-category-xyz' }).ok,
      false,
      'rejects non-canonical category slug'
    );

    const curl = formatAiDigestCurlSnippet({
      format: 'json',
      locale: 'en',
      category: 'earbuds',
      limit: 5,
    });
    assert.match(curl, /category=earbuds/);

    let capturedUrl = '';
    const okRes = await executeAiDigestInspectorCall({
      format: 'json',
      locale: 'en',
      category: 'smartwatches',
      limit: 5,
      fetchImpl: async (input) => {
        capturedUrl = String(input);
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    assert.equal(
      capturedUrl,
      '/api/v1/rate/ai-digest?format=json&locale=en&category=smartwatches&limit=5'
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.category, 'smartwatches');

    // Wave 193 Codex high finding: stale response must never match changed params
    assert.equal(
      doesAiDigestResponseMatchParams(okRes, {
        format: 'json',
        locale: 'en',
        category: 'smartwatches',
        limit: 5,
      }),
      true
    );
    assert.equal(
      doesAiDigestResponseMatchParams(okRes, {
        format: 'markdown',
        locale: 'en',
        category: 'smartwatches',
        limit: 5,
      }),
      false,
      'switching format must invalidate stale json response'
    );
    assert.equal(
      doesAiDigestResponseMatchParams(okRes, {
        format: 'json',
        locale: 'vi',
        category: 'smartwatches',
        limit: 5,
      }),
      false,
      'switching locale must invalidate stale response'
    );
    assert.equal(
      doesAiDigestResponseMatchParams(okRes, {
        format: 'json',
        locale: 'en',
        category: 'laptops',
        limit: 5,
      }),
      false,
      'switching category must invalidate stale response'
    );
    assert.equal(
      doesAiDigestResponseMatchParams(okRes, {
        format: 'json',
        locale: 'en',
        category: 'smartwatches',
        limit: 10,
      }),
      false,
      'switching limit must invalidate stale response'
    );
    assert.equal(
      doesAiDigestResponseMatchParams(null, {
        format: 'json',
        locale: 'en',
        limit: 5,
      }),
      false
    );

    const clientSrc = readFileSync(
      join(mcpDir, 'McpPlaygroundClient.tsx'),
      'utf8'
    );
    assert.match(clientSrc, /const handleDigestParamChange =/);
    assert.match(clientSrc, /handleDigestParamChange\(\{ format: fmt \}\)/);
    assert.match(
      clientSrc,
      /handleDigestParamChange\(\{ category: event\.target\.value \}\)/
    );
    assert.match(clientSrc, /handleDigestParamChange\(\{ limit: next \}\)/);
    assert.match(clientSrc, /digestAbortRef\.current\?\.abort\(\)/);
    assert.match(clientSrc, /setDigestResponse\(null\)/);
  });

  it('renders mode tabs, 4 grouped preset sections (21 tools), prompts/resources panels, and 38-category ai-digest filter with strict hygiene', () => {
    assert.deepEqual(
      Object.keys(MCP_PLAYGROUND_COPY.vi).sort(),
      Object.keys(MCP_PLAYGROUND_COPY.en).sort()
    );

    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(McpPlaygroundClient, { locale })
      );
      assert.ok(html.includes('data-testid="mcp-tool-preset-groups"'));
      for (const group of MCP_TOOL_PRESET_GROUPS) {
        assert.ok(html.includes(`data-testid="mcp-preset-group-${group.id}"`));
      }
      for (const toolName of ALL_21_SERVER_TOOL_NAMES) {
        assert.ok(html.includes(toolName), `${locale}: missing ${toolName}`);
      }
      assert.ok(html.includes('data-testid="mcp-prompts-panel"'));
      assert.ok(html.includes('data-testid="mcp-resources-panel"'));
      assert.ok(html.includes('prompts/get'));
      assert.ok(html.includes('resources/read'));
      for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
        assert.ok(
          html.includes(`<option value="${slug}">${slug}</option>`),
          `${locale}: missing ai-digest category option ${slug}`
        );
      }
      assert.ok(html.includes('min-h-[44px]'));
      assert.doesNotMatch(html, DASH_RE);
      assert.doesNotMatch(html, TEN_POINT_RE);
      assert.doesNotMatch(html, DOS_LABS_RE);
      assert.doesNotMatch(html, CONSUMER_EXPORT_RE);
    }

    for (const rel of [
      'mcp-playground-config.ts',
      'McpPlaygroundClient.tsx',
      join('__tests__', 'mcp-playground-wave194.test.ts'),
    ]) {
      const src = readFileSync(join(mcpDir, rel), 'utf8');
      assert.doesNotMatch(src, DASH_RE, `${rel} must not contain em/en dashes`);
      assert.doesNotMatch(src, TEN_POINT_RE, `${rel} must not expose 10-point`);
      assert.doesNotMatch(src, DOS_LABS_RE, `${rel} must use DOS`);
      assert.doesNotMatch(
        src,
        CONSUMER_EXPORT_RE,
        `${rel} must stay within developer playground scope`
      );
    }
  });
});
