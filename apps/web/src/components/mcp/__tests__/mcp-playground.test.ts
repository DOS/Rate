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
  stripUnsafeJsonKeys,
} from '../mcp-playground-config';

const here = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(here, '..');
const webSrcDir = join(mcpDir, '..', '..');

describe('MCP Playground (DOS/Rate#5956)', () => {
  it('defines all 7 required read-only tool presets and builds valid JSON-RPC 2.0 requests', () => {
    const names = MCP_TOOL_PRESETS.map((preset) => preset.name);
    assert.deepEqual(names, [
      'search_verified_catalog',
      'audit_listing_url',
      'get_genuine_deals',
      'optimize_combo_cart',
      'get_price_history_summary',
      'verify_product_origin',
      'match_shopping_intent',
    ]);

    for (const preset of MCP_TOOL_PRESETS) {
      for (const locale of ['vi', 'en'] as const) {
        assert.ok(preset.label[locale].trim().length > 0);
        assert.ok(preset.description[locale].trim().length > 0);

        const formatted = formatPresetArgsJson(preset, locale);
        const parsed = parseMcpArgumentsInput(formatted, locale);
        assert.equal(parsed.ok, true, `${preset.id} (${locale}) args valid`);
        if (parsed.ok) {
          assert.equal(parsed.args.locale, locale);
          const rpc = buildMcpJsonRpcRequest(preset.name, parsed.args, 42);
          assert.equal(rpc.jsonrpc, '2.0');
          assert.equal(rpc.id, 42);
          assert.equal(rpc.method, 'tools/call');
          assert.equal(rpc.params.name, preset.name);
          assert.equal(rpc.params.arguments.locale, locale);
        }
      }
    }

    const matchPreset = MCP_TOOL_PRESETS.find(
      (preset) => preset.id === 'match_shopping_intent'
    );
    assert.equal(matchPreset?.previewOnly, true);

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
                    verified_floor_price_vnd: 25990000,
                    rating_5: 4.8,
                    citation_url: 'https://rate.vn/smartphones/iphone-16-pro',
                  },
                ],
              }),
            },
          ],
        },
      })}`,
    ].join('\n');

    const parsedSse = parseMcpRpcResponse(sseBody, 200, 88, {
      locale: 'vi',
      toolName: 'search_verified_catalog',
    });
    assert.equal(parsedSse.ok, true);
    assert.equal(parsedSse.latencyMs, 88);
    assert.match(parsedSse.markdown, /iPhone 16 Pro/);
    assert.match(parsedSse.markdown, /★ 4\.8/);
    assert.match(
      parsedSse.markdown,
      /https:\/\/rate\.vn\/smartphones\/iphone-16-pro/
    );
    assert.doesNotMatch(parsedSse.markdown, /\/10\b/);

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
      2,
      '/mcp page must interpolate MCP_TOOL_DEFINITIONS.length in both vi and en directory copy'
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
