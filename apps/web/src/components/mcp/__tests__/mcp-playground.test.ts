import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import McpPlaygroundClient from '../McpPlaygroundClient';
import {
  MCP_CLIENT_CONFIGS,
  MCP_CLIENT_CONFIG_IDS,
  MCP_PLAYGROUND_CANONICAL_URL,
  MCP_PLAYGROUND_COPY,
  MCP_PLAYGROUND_MAX_ARGS_CHARS,
  MCP_PLAYGROUND_MAX_RESPONSE_BYTES,
  MCP_PLAYGROUND_TIMEOUT_MS,
  MCP_TOOL_PRESETS,
  buildAllMcpClientConfigs,
  buildMcpClientConfig,
  buildMcpJsonRpcRequest,
  copyMcpTextSafe,
  executeMcpPlaygroundCall,
  extractMcpMarkdown,
  formatMcpCurlSnippet,
  formatPresetArgsJson,
  isToolNotFoundResponse,
  parseMcpArgumentsInput,
  parseMcpRpcResponse,
  parseSafeJson,
  sanitizeMcpEndpointUrl,
  sliceUtf8ToMaxBytes,
  stripUnsafeJsonKeys,
} from '../mcp-playground-config';

const here = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(here, '..');
const webSrcDir = join(mcpDir, '..', '..');

describe('MCP Playground (DOS/Rate#5956)', () => {
  it('defines all 21 read-only tool presets (keeping core 8 first) and builds valid JSON-RPC 2.0 requests', () => {
    const names = MCP_TOOL_PRESETS.map((preset) => preset.name);
    assert.equal(names.length, 21);
    assert.deepEqual(names.slice(0, 8), [
      'search_verified_catalog',
      'audit_listing_url',
      'get_genuine_deals',
      'optimize_combo_cart',
      'get_price_history_summary',
      'verify_product_origin',
      'match_shopping_intent',
      'advise_buy_or_wait',
    ]);

    for (const preset of MCP_TOOL_PRESETS) {
      for (const locale of ['vi', 'en'] as const) {
        assert.ok(preset.label[locale].trim().length > 0);
        assert.ok(preset.description[locale].trim().length > 0);

        const formatted = formatPresetArgsJson(preset, locale);
        const parsed = parseMcpArgumentsInput(formatted, locale);
        assert.equal(parsed.ok, true, `${preset.id} (${locale}) args valid`);
        if (parsed.ok) {
          if (Object.hasOwn(preset.defaultArgs, 'locale')) {
            assert.equal(parsed.args.locale, locale);
          } else {
            assert.equal(Object.hasOwn(parsed.args, 'locale'), false);
          }
          const rpc = buildMcpJsonRpcRequest(preset.name, parsed.args, 42);
          assert.equal(rpc.jsonrpc, '2.0');
          assert.equal(rpc.id, 42);
          assert.equal(rpc.method, 'tools/call');
          assert.equal(rpc.params.name, preset.name);
          if (Object.hasOwn(preset.defaultArgs, 'locale')) {
            assert.equal(rpc.params.arguments.locale, locale);
          }
        }
      }
    }

    const matchPreset = MCP_TOOL_PRESETS.find(
      (preset) => preset.id === 'match_shopping_intent'
    );
    assert.equal(matchPreset?.previewOnly, undefined);

    const curl = formatMcpCurlSnippet('search_verified_catalog', {
      query: "iPhone '16'",
      locale: 'en',
    });
    assert.match(curl, /^curl -sS -X POST 'https:\/\/mcp\.rate\.vn'/);
    assert.match(curl, /tools\/call/);
    assert.match(curl, /search_verified_catalog/);
  });

  it('generates valid 1-click configs for all 5 MCP clients including Antigravity', () => {
    assert.deepEqual(MCP_CLIENT_CONFIG_IDS, [
      'claude-desktop',
      'cursor-claude-code',
      'chatgpt-codex',
      'gemini-cli',
      'antigravity',
    ]);
    assert.equal(MCP_CLIENT_CONFIGS.length, 5);

    const customEndpoint = 'https://mcp.rate.vn/';
    const configs = buildAllMcpClientConfigs(customEndpoint);
    assert.equal(configs.length, 5);

    const claude = JSON.parse(
      buildMcpClientConfig('claude-desktop', customEndpoint).snippet
    ) as { mcpServers: { 'rate-vn': { command: string; args: string[] } } };
    assert.equal(claude.mcpServers['rate-vn'].command, 'npx');
    assert.deepEqual(claude.mcpServers['rate-vn'].args, [
      '-y',
      'mcp-remote',
      MCP_PLAYGROUND_CANONICAL_URL,
    ]);

    const cursor = JSON.parse(
      buildMcpClientConfig('cursor-claude-code', customEndpoint).snippet
    ) as { mcpServers: { 'rate-vn': { type: string; url: string } } };
    assert.equal(cursor.mcpServers['rate-vn'].type, 'streamable-http');
    assert.equal(
      cursor.mcpServers['rate-vn'].url,
      MCP_PLAYGROUND_CANONICAL_URL
    );

    const codex = buildMcpClientConfig('chatgpt-codex', customEndpoint);
    assert.match(
      codex.snippet,
      /codex mcp add rate-vn --url https:\/\/mcp\.rate\.vn/
    );

    const gemini = JSON.parse(
      buildMcpClientConfig('gemini-cli', customEndpoint).snippet
    ) as { mcpServers: { 'rate-vn': { httpUrl: string } } };
    assert.equal(
      gemini.mcpServers['rate-vn'].httpUrl,
      MCP_PLAYGROUND_CANONICAL_URL
    );

    const antigravity = buildMcpClientConfig('antigravity', customEndpoint);
    const parsedAntigravity = JSON.parse(antigravity.snippet) as {
      mcpServers: { 'rate-vn': { serverUrl: string } };
    };
    assert.equal(
      parsedAntigravity.mcpServers['rate-vn'].serverUrl,
      MCP_PLAYGROUND_CANONICAL_URL
    );
    assert.equal(antigravity.filename, '~/.gemini/config/mcp_config.json');

    assert.equal(
      sanitizeMcpEndpointUrl('javascript:alert(1)'),
      MCP_PLAYGROUND_CANONICAL_URL
    );
    assert.equal(
      sanitizeMcpEndpointUrl('https://user:pass@mcp.rate.vn'),
      MCP_PLAYGROUND_CANONICAL_URL
    );
  });

  it('strips __proto__, constructor, and prototype keys and enforces depth/size/timeout guards', async () => {
    const poisoned =
      '{"ok":true,"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"evil":2},"nested":{"__proto__":{"x":1},"safe":"value"}}';
    const safe = parseSafeJson(poisoned);
    assert.equal(safe.ok, true);
    if (safe.ok) {
      const obj = safe.value as Record<string, unknown>;
      assert.equal(Object.hasOwn(obj, '__proto__'), false);
      assert.equal(Object.hasOwn(obj, 'constructor'), false);
      assert.equal(Object.hasOwn(obj, 'prototype'), false);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      const nested = obj.nested as Record<string, unknown>;
      assert.equal(nested.safe, 'value');
      assert.equal(Object.hasOwn(nested, '__proto__'), false);
    }

    const deep = { a: { b: { c: { d: 'leaf' } } } };
    const capped = stripUnsafeJsonKeys(deep, 3) as {
      a: { b: { c: unknown } };
    };
    assert.equal(capped.a.b.c, null);

    const tooLargeArgs = 'a'.repeat(MCP_PLAYGROUND_MAX_ARGS_CHARS + 10);
    assert.equal(parseMcpArgumentsInput(tooLargeArgs, 'en').ok, false);
    assert.equal(parseMcpArgumentsInput('[1,2,3]', 'vi').ok, false);
    assert.equal(parseMcpArgumentsInput('{bad json', 'en').ok, false);

    assert.equal(MCP_PLAYGROUND_MAX_RESPONSE_BYTES, 1_048_576);
    assert.equal(MCP_PLAYGROUND_TIMEOUT_MS, 15_000);

    // Oversized response cap
    const bigPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { text: 'x'.repeat(MCP_PLAYGROUND_MAX_RESPONSE_BYTES + 2048) },
    });
    const oversized = parseMcpRpcResponse(bigPayload, 200, 12, {
      locale: 'en',
      toolName: 'search_verified_catalog',
    });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.truncated, true);
    assert.equal(oversized.errorKind, 'too_large');

    // Timeout abort handling
    const timedOutResult = await executeMcpPlaygroundCall({
      toolName: 'search_verified_catalog',
      args: { query: 'iPhone' },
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
    assert.equal(timedOutResult.ok, false);
    assert.equal(timedOutResult.errorKind, 'timeout');
    assert.equal(
      timedOutResult.errorMessage,
      MCP_PLAYGROUND_COPY.en.statusTimeout
    );

    // Stream byte cap enforcement inside executeMcpPlaygroundCall
    const streamRes = await executeMcpPlaygroundCall({
      toolName: 'search_verified_catalog',
      args: {},
      locale: 'en',
      maxBytes: 64,
      fetchImpl: async () =>
        new Response(
          '{"jsonrpc":"2.0","result":{"msg":"' + 'z'.repeat(200) + '"}}',
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        ),
    });
    assert.equal(streamRes.truncated, true);
    assert.equal(streamRes.errorKind, 'too_large');
  });

  it('parses SSE payloads, extracts Markdown with 5-star ratings, and handles tool-not-found gracefully', () => {
    const toolNotFoundPayload = {
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32601,
        message: 'Unknown tool: match_shopping_intent',
      },
    };
    assert.equal(isToolNotFoundResponse(toolNotFoundPayload), true);
    const parsedMissing = parseMcpRpcResponse(
      JSON.stringify(toolNotFoundPayload),
      200,
      35,
      { locale: 'en', toolName: 'match_shopping_intent' }
    );
    assert.equal(parsedMissing.ok, false);
    assert.equal(parsedMissing.isToolNotFound, true);
    assert.equal(
      parsedMissing.errorMessage,
      MCP_PLAYGROUND_COPY.en.toolNotFoundTitle
    );

    const sseBody = [
      'event: message',
      `data: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                returned_count: 1,
                items: [
                  {
                    display_name: 'iPhone 16 Pro',
                    verified_min_price_vnd: 25990000,
                    bayesian_rating_5: 4.8,
                    expert_rating_10: 8.8,
                    canonical_citation_url:
                      'https://rate.vn/smartphones/iphone-16-pro',
                  },
                ],
              }),
            },
          ],
        },
      })}`,
    ].join('\n');

    const parsedSseVi = parseMcpRpcResponse(sseBody, 200, 88, {
      locale: 'vi',
      toolName: 'search_verified_catalog',
    });
    assert.equal(parsedSseVi.ok, true);
    assert.equal(parsedSseVi.latencyMs, 88);
    assert.match(parsedSseVi.markdown, /iPhone 16 Pro/);
    assert.match(parsedSseVi.markdown, /25\.990\.000 VND/);
    assert.match(parsedSseVi.markdown, /★ 4,8/);
    assert.match(parsedSseVi.markdown, /Chuyên gia: ★ 4,4/);
    assert.doesNotMatch(parsedSseVi.markdown, /8\.8/);
    assert.match(
      parsedSseVi.markdown,
      /https:\/\/rate\.vn\/smartphones\/iphone-16-pro/
    );

    const parsedSseEn = parseMcpRpcResponse(sseBody, 200, 88, {
      locale: 'en',
      toolName: 'search_verified_catalog',
    });
    assert.match(parsedSseEn.markdown, /25,990,000 VND/);
    assert.match(parsedSseEn.markdown, /Expert: ★ 4\.4/);
    assert.doesNotMatch(parsedSseEn.markdown, /8\.8/);

    // Verify actual audit_listing_url matched_product.expert_rating_10 converts to 5-star expert label
    const auditPayload = {
      jsonrpc: '2.0',
      id: 3,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              matched_type: 'product',
              matched_product: {
                name: 'iPhone 16 Pro Max',
                expert_rating_10: 8.8,
                canonical_citation_url:
                  'https://rate.vn/smartphones/iphone-16-pro-max',
              },
            }),
          },
        ],
      },
    };
    const parsedAudit = parseMcpRpcResponse(
      JSON.stringify(auditPayload),
      200,
      54,
      { locale: 'en', toolName: 'audit_listing_url' }
    );
    assert.match(parsedAudit.markdown, /\*\*Expert\*\*: ★ 4\.4/);
    assert.doesNotMatch(parsedAudit.markdown, /expert_rating_10/);
    assert.doesNotMatch(parsedAudit.markdown, /8\.8/);

    // Verify actual get_genuine_deals server fields render title, price, provenance-aware stars once, and URL
    const dealsPayload = {
      jsonrpc: '2.0',
      id: 4,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              returned_count: 2,
              deals: [
                {
                  product_name: 'Galaxy S25 Ultra',
                  price_current_vnd: 27490000,
                  jreviews_score_10: 9.0,
                  rating_5: 4.5,
                  rating_display: '★ 4.5/5',
                  rating_source: 'expert',
                  canonical_citation_url:
                    'https://rate.vn/smartphones/samsung-galaxy-s25-ultra',
                },
                {
                  product_name: 'iPhone 16 Pro',
                  price_current_vnd: 25990000,
                  jreviews_score_10: 8.7,
                  rating_5: 4.4,
                  rating_display: '★ 4.4/5',
                  rating_source: 'buyer',
                  canonical_citation_url:
                    'https://rate.vn/smartphones/apple-iphone-16-pro',
                },
              ],
            }),
          },
        ],
      },
    };
    const parsedDeals = parseMcpRpcResponse(
      JSON.stringify(dealsPayload),
      200,
      61,
      { locale: 'en', toolName: 'get_genuine_deals' }
    );
    assert.match(parsedDeals.markdown, /\*\*Galaxy S25 Ultra\*\*/);
    assert.match(parsedDeals.markdown, /27,490,000 VND/);
    assert.match(parsedDeals.markdown, /Expert: ★ 4\.5/);
    assert.equal(
      (parsedDeals.markdown.match(/4\.5/g) ?? []).length,
      1,
      'expert deal rating must render once'
    );
    assert.doesNotMatch(parsedDeals.markdown, /9\.0/);
    assert.match(parsedDeals.markdown, /\*\*iPhone 16 Pro\*\*/);
    assert.match(parsedDeals.markdown, /\| ★ 4\.4 \|/);
    assert.doesNotMatch(parsedDeals.markdown, /Expert: ★ 4\.4/);
    assert.equal(
      (parsedDeals.markdown.match(/4\.4/g) ?? []).length,
      1,
      'buyer deal rating must render once without Expert label'
    );
    assert.match(
      parsedDeals.markdown,
      /https:\/\/rate\.vn\/smartphones\/samsung-galaxy-s25-ultra/
    );

    // Verify optimize_combo_cart preserves nested allocations & store_groups in Markdown
    const comboPayload = {
      jsonrpc: '2.0',
      id: 5,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              single_store_best: {
                kind: 'single_store',
                distinct_store_count: 1,
                total_vnd: 25980000,
                allocations: [
                  {
                    item_slug: 'apple-iphone-16-128gb',
                    display_name: 'iPhone 16 128GB',
                    merchant_name: 'CellphoneS',
                    price_vnd: 20490000,
                    offer_url: 'https://cellphones.com.vn/iphone-16-128gb.html',
                  },
                ],
                store_groups: [
                  {
                    merchant_name: 'CellphoneS',
                    store_total_vnd: 25980000,
                    canonical_citation_url:
                      'https://rate.vn/merchants/cellphones',
                    items: [
                      {
                        display_name: 'iPhone 16 128GB',
                        price_vnd: 20490000,
                        offer_url:
                          'https://cellphones.com.vn/iphone-16-128gb.html',
                      },
                    ],
                  },
                ],
              },
              multi_store_optimal: {
                kind: 'multi_store',
                distinct_store_count: 2,
                total_vnd: 25100000,
                allocations: [
                  {
                    item_slug: 'apple-airpods-pro-2-usb-c',
                    display_name: 'AirPods Pro 2 USB-C',
                    merchant_name: 'Shopee Mall',
                    price_vnd: 4990000,
                    offer_url: 'https://shopee.vn/airpods-pro-2',
                  },
                ],
                store_groups: [],
              },
            }),
          },
        ],
      },
    };
    const parsedCombo = parseMcpRpcResponse(
      JSON.stringify(comboPayload),
      200,
      92,
      { locale: 'en', toolName: 'optimize_combo_cart' }
    );
    assert.match(parsedCombo.markdown, /##### allocations \(1\)/);
    assert.match(
      parsedCombo.markdown,
      /\*\*iPhone 16 128GB\*\* \| CellphoneS \| 20,490,000 VND/
    );
    assert.match(
      parsedCombo.markdown,
      /https:\/\/cellphones\.com\.vn\/iphone-16-128gb\.html/
    );
    assert.match(parsedCombo.markdown, /##### store_groups \(1\)/);
    assert.match(
      parsedCombo.markdown,
      /https:\/\/rate\.vn\/merchants\/cellphones/
    );
    assert.match(
      parsedCombo.markdown,
      /\*\*AirPods Pro 2 USB-C\*\* \| Shopee Mall \| 4,990,000 VND/
    );
    assert.match(parsedCombo.markdown, /https:\/\/shopee\.vn\/airpods-pro-2/);

    // Verify bank-savings PCT currency preserves decimal precision (never rounds to VND)
    const pctPayload = {
      jsonrpc: '2.0',
      id: 6,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              returned_count: 1,
              items: [
                {
                  display_name: 'Techcombank Savings 12M',
                  currency: 'PCT',
                  verified_min_price_vnd: 4.85,
                  canonical_citation_url:
                    'https://rate.vn/bank-savings/techcombank-12m',
                },
              ],
            }),
          },
        ],
      },
    };
    const parsedPctEn = parseMcpRpcResponse(
      JSON.stringify(pctPayload),
      200,
      44,
      { locale: 'en', toolName: 'search_verified_catalog' }
    );
    assert.match(parsedPctEn.markdown, /4\.85%/);
    assert.doesNotMatch(parsedPctEn.markdown, /5 VND/);
    const parsedPctVi = parseMcpRpcResponse(
      JSON.stringify(pctPayload),
      200,
      44,
      { locale: 'vi', toolName: 'search_verified_catalog' }
    );
    assert.match(parsedPctVi.markdown, /4,85%/);
    assert.doesNotMatch(parsedPctVi.markdown, /5 VND/);

    // Verify get_price_history_summary preserves buy-timing signals beyond 12 fields
    const priceHistoryPayload = {
      jsonrpc: '2.0',
      id: 7,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              price_summary: {
                f1: 1,
                f2: 2,
                f3: 3,
                f4: 4,
                f5: 5,
                f6: 6,
                f7: 7,
                f8: 8,
                f9: 9,
                f10: 10,
                f11: 11,
                f12: 12,
                current_price_percentile: 14,
                price_signal: 'near_all_time_low',
                window_days: 30,
              },
            }),
          },
        ],
      },
    };
    const parsedHistory = parseMcpRpcResponse(
      JSON.stringify(priceHistoryPayload),
      200,
      51,
      { locale: 'en', toolName: 'get_price_history_summary' }
    );
    assert.match(
      parsedHistory.markdown,
      /\*\*price_signal\*\*: near_all_time_low/
    );
    assert.match(
      parsedHistory.markdown,
      /\*\*current_price_percentile\*\*: 14/
    );

    // Verify UTF-8 boundary slicing never emits replacement characters
    assert.equal(sliceUtf8ToMaxBytes('a€', 1), 'a');
    assert.equal(sliceUtf8ToMaxBytes('a€', 2), 'a');
    assert.equal(sliceUtf8ToMaxBytes('a€', 3), 'a');
    assert.equal(sliceUtf8ToMaxBytes('a€', 4), 'a€');
    assert.equal(sliceUtf8ToMaxBytes('ok🔥', 3), 'ok');
    assert.equal(sliceUtf8ToMaxBytes('ok🔥', 5), 'ok');
    assert.equal(sliceUtf8ToMaxBytes('ok🔥', 6), 'ok🔥');

    assert.match(
      extractMcpMarkdown({ error: { code: -32602, message: 'Bad params' } }),
      /JSON-RPC Error \(-32602\)/
    );
  });

  it('handles clipboard copy success and failure safely', async () => {
    let copied = '';
    const ok = await copyMcpTextSafe('hello', {
      writeText: async (value) => {
        copied = value;
      },
    });
    assert.equal(ok, true);
    assert.equal(copied, 'hello');

    const failed = await copyMcpTextSafe('hello', {
      writeText: async () => {
        throw new Error('denied');
      },
    });
    assert.equal(failed, false);
    assert.equal(
      await copyMcpTextSafe('', { writeText: async () => {} }),
      false
    );
  });

  it('maintains vi/en copy parity, typography rules, brand rules, and dynamic /mcp tool count', () => {
    const viKeys = Object.keys(MCP_PLAYGROUND_COPY.vi).sort();
    const enKeys = Object.keys(MCP_PLAYGROUND_COPY.en).sort();
    assert.deepEqual(viKeys, enKeys);

    const filesToCheck = [
      join(mcpDir, 'mcp-playground-config.ts'),
      join(mcpDir, 'McpPlaygroundClient.tsx'),
      join(mcpDir, 'LazyMcpPlaygroundClient.tsx'),
      join(webSrcDir, 'app/[locale]/mcp/page.tsx'),
    ];

    for (const filePath of filesToCheck) {
      const src = readFileSync(filePath, 'utf8');
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${filePath} must not contain Unicode em/en dashes`
      );
      assert.doesNotMatch(
        src,
        /\bDOS Labs\b/i,
        `${filePath} must use DOS, never DOS Labs`
      );
    }

    const mcpPageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/mcp/page.tsx'),
      'utf8'
    );
    assert.match(mcpPageSrc, /export const revalidate = 3600;/);
    assert.match(
      mcpPageSrc,
      /<LazyMcpPlaygroundClient\s+locale=\{lang\}\s*\/>/
    );
    const dynamicCountMatches = mcpPageSrc.match(
      /\$\{MCP_TOOL_DEFINITIONS\.length\}/g
    );
    assert.equal(
      dynamicCountMatches?.length,
      4,
      '/mcp page must interpolate MCP_TOOL_DEFINITIONS.length in both vi and en directory copy and read-only notes'
    );
    assert.doesNotMatch(mcpPageSrc, /\(19 (?:công cụ|read-only tools)/);
  });

  it('renders McpPlaygroundClient cleanly for both vi and en with a11y live region and 5 client tabs', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(McpPlaygroundClient, { locale })
      );
      assert.ok(
        html.includes(
          'role="status" aria-live="polite" aria-atomic="true" class="sr-only" data-testid="mcp-playground-status"></div>'
        ),
        `${locale}: persistent empty polite live region must be rendered`
      );
      assert.ok(html.includes('Claude Desktop'));
      assert.ok(html.includes('Cursor / Claude Code'));
      assert.ok(html.includes('ChatGPT / Codex'));
      assert.ok(html.includes('Gemini CLI'));
      assert.ok(html.includes('Antigravity'));
      assert.ok(html.includes('serverUrl'));
      assert.ok(html.includes('search_verified_catalog'));
      assert.ok(html.includes('match_shopping_intent'));
      assert.ok(html.includes('min-h-[44px]'));
      assert.doesNotMatch(html, /[\u2013\u2014]|&[mn]dash;/i);
    }
  });
});
