import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import McpPlaygroundClient from '../McpPlaygroundClient';
import {
  AI_DIGEST_INSPECTOR_DEFAULT_LIMIT,
  AI_DIGEST_INSPECTOR_PATH,
  MCP_AGENT_RECIPES,
  MCP_PLAYGROUND_COPY,
  MCP_TOOL_PRESETS,
  buildAiDigestInspectorUrl,
  buildMcpJsonRpcRequest,
  executeAiDigestInspectorCall,
  formatAiDigestCurlSnippet,
  formatPresetArgsJson,
  getMcpAgentRecipeById,
  parseAiDigestInspectorResponse,
  parseMcpArgumentsInput,
  parseMcpRpcResponse,
  resolveRecipeStepSelection,
} from '../mcp-playground-config';

const here = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(here, '..');
const DASH_RE = new RegExp('[\\u2013\\u2014]|&[mn]dash;', 'i');
const TEN_POINT_RE = new RegExp('/' + '10\\b|thang\\s+10', 'i');
const DOS_LABS_RE = new RegExp('\\bDOS' + ' Labs\\b', 'i');

describe('MCP Playground Wave 193 (DOS/Rate#5994)', () => {
  it('registers advise_buy_or_wait as preset #8 (of 21) and clears stale match_shopping_intent rollout copy', () => {
    assert.equal(MCP_TOOL_PRESETS.length, 21);
    assert.equal(MCP_TOOL_PRESETS[7]?.id, 'advise_buy_or_wait');
    assert.equal(MCP_TOOL_PRESETS[7]?.name, 'advise_buy_or_wait');

    for (const preset of MCP_TOOL_PRESETS) {
      assert.equal(preset.previewOnly, undefined, `${preset.id} is live`);
      for (const locale of ['vi', 'en'] as const) {
        assert.ok(preset.label[locale].trim().length > 0);
        assert.ok(preset.description[locale].trim().length > 0);
        assert.doesNotMatch(
          preset.description[locale],
          /awaits rollout|once enabled|chờ triển khai|khi máy chủ bật/i
        );
        const rawArgs = formatPresetArgsJson(preset, locale);
        const parsed = parseMcpArgumentsInput(rawArgs, locale);
        assert.equal(parsed.ok, true);
        if (parsed.ok) {
          if (Object.hasOwn(preset.defaultArgs, 'locale')) {
            assert.equal(parsed.args.locale, locale);
          } else {
            assert.equal(Object.hasOwn(parsed.args, 'locale'), false);
          }
          const rpc = buildMcpJsonRpcRequest(preset.name, parsed.args, 8);
          assert.equal(rpc.params.name, preset.name);
        }
      }
    }

    for (const locale of ['vi', 'en'] as const) {
      assert.doesNotMatch(
        MCP_PLAYGROUND_COPY[locale].toolNotFoundBody,
        /match_shopping_intent|awaits rollout|chờ triển khai|6 công cụ|6 live presets|8 công cụ|8 live/i
      );
      assert.match(MCP_PLAYGROUND_COPY[locale].toolNotFoundBody, /\b21\b/);
    }
  });

  it('defines declarative multi-step agent recipes with safe 1-click arg loading', () => {
    assert.ok(MCP_AGENT_RECIPES.length >= 2);
    const dealRecipe = getMcpAgentRecipeById('genuine-deal-to-buy-or-wait');
    const intentRecipe = getMcpAgentRecipeById('intent-match-to-origin-verify');
    assert.ok(dealRecipe);
    assert.ok(intentRecipe);
    assert.deepEqual(
      dealRecipe.steps.map((s) => s.toolId),
      ['get_genuine_deals', 'advise_buy_or_wait']
    );
    assert.deepEqual(
      intentRecipe.steps.map((s) => s.toolId),
      ['match_shopping_intent', 'verify_product_origin']
    );

    const presetIds = new Set(MCP_TOOL_PRESETS.map((p) => p.id));
    for (const recipe of MCP_AGENT_RECIPES) {
      assert.ok(recipe.title.vi.trim().length > 0);
      assert.ok(recipe.title.en.trim().length > 0);
      assert.ok(recipe.description.vi.trim().length > 0);
      assert.ok(recipe.description.en.trim().length > 0);
      assert.ok(recipe.steps.length >= 2);
      for (let i = 0; i < recipe.steps.length; i += 1) {
        const step = recipe.steps[i]!;
        assert.ok(presetIds.has(step.toolId));
        for (const locale of ['vi', 'en'] as const) {
          const resolved = resolveRecipeStepSelection(recipe.id, i, locale);
          assert.ok(resolved);
          assert.equal(resolved.toolId, step.toolId);
          assert.equal(resolved.args.locale, locale);
          const reparsed = parseMcpArgumentsInput(resolved.argsText, locale);
          assert.equal(reparsed.ok, true);
        }
      }
    }

    assert.equal(resolveRecipeStepSelection('missing', 0, 'en'), null);
    assert.equal(
      resolveRecipeStepSelection('genuine-deal-to-buy-or-wait', -1, 'en'),
      null
    );
    assert.equal(
      resolveRecipeStepSelection('genuine-deal-to-buy-or-wait', 9, 'en'),
      null
    );
    assert.equal(
      resolveRecipeStepSelection('genuine-deal-to-buy-or-wait', 0.5, 'en'),
      null
    );
  });

  it('extracts summary_markdown cleanly for advise_buy_or_wait with ASCII hyphens only', () => {
    const rpcPayload = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              tool: 'advise_buy_or_wait',
              verdict: 'buy_now',
              summary_markdown:
                '### Buy or wait advice: iphone-16\n- Verdict: **Buy now** \u2014 Confidence: 86%',
            }),
          },
        ],
      },
    };
    const parsed = parseMcpRpcResponse(JSON.stringify(rpcPayload), 200, 42, {
      locale: 'en',
      toolName: 'advise_buy_or_wait',
    });
    assert.equal(parsed.ok, true);
    assert.match(parsed.markdown, /### Buy or wait advice: iphone-16/);
    assert.match(parsed.markdown, /Confidence: 86%/);
    assert.doesNotMatch(parsed.markdown, DASH_RE);
  });

  it('builds and strictly validates same-origin ai-digest URLs and cURL snippets', () => {
    const def = buildAiDigestInspectorUrl({});
    assert.equal(def.ok, true);
    if (def.ok) {
      assert.equal(
        def.url,
        `${AI_DIGEST_INSPECTOR_PATH}?format=json&locale=vi&limit=${AI_DIGEST_INSPECTOR_DEFAULT_LIMIT}`
      );
      assert.equal(
        def.canonicalUrl,
        `https://rate.vn${AI_DIGEST_INSPECTOR_PATH}?format=json&locale=vi&limit=5`
      );
    }

    const md = buildAiDigestInspectorUrl({
      format: 'markdown',
      locale: 'en',
      limit: 10,
      category: 'smartphones',
    });
    assert.equal(md.ok, true);
    if (md.ok) {
      assert.equal(
        md.url,
        `${AI_DIGEST_INSPECTOR_PATH}?format=markdown&locale=en&category=smartphones&limit=10`
      );
    }

    const curl = formatAiDigestCurlSnippet({
      format: 'markdown',
      locale: 'en',
      limit: 5,
    });
    assert.match(
      curl,
      /https:\/\/rate\.vn\/api\/v1\/rate\/ai-digest\?format=markdown&locale=en&limit=5/
    );
    assert.match(curl, /Accept: text\/markdown, text\/plain/);

    assert.equal(
      buildAiDigestInspectorUrl({ format: 'xml' }).ok,
      false,
      'rejects unsupported format'
    );
    assert.equal(
      buildAiDigestInspectorUrl({ locale: 'fr' }).ok,
      false,
      'rejects unsupported locale'
    );
    assert.equal(
      buildAiDigestInspectorUrl({ limit: 0 }).ok,
      false,
      'rejects limit < 1'
    );
    assert.equal(
      buildAiDigestInspectorUrl({ limit: 21 }).ok,
      false,
      'rejects limit > 20'
    );
    assert.equal(
      buildAiDigestInspectorUrl({ limit: 5.5 }).ok,
      false,
      'rejects non-integer limit'
    );
    assert.equal(
      buildAiDigestInspectorUrl({ limit: '5' }).ok,
      false,
      'rejects non-numeric limit'
    );
    assert.equal(
      buildAiDigestInspectorUrl({ category: '../admin' }).ok,
      false,
      'rejects path traversal category'
    );
    assert.equal(
      buildAiDigestInspectorUrl({ category: '__proto__' }).ok,
      false,
      'rejects prototype-pollution category'
    );
  });

  it('guards ai-digest fetches against prototype pollution, timeout, oversize, abort, invalid JSON, and redirects', async () => {
    // Prototype pollution + freshness header check
    const poisoned =
      '{"ok":true,"__proto__":{"polluted":true},"constructor":{"bad":1},"data":{"ratingScale":"5-star"}}';
    const parsedJson = parseAiDigestInspectorResponse(poisoned, 200, 31, {
      format: 'json',
      locale: 'en',
      limit: 5,
      requestUrl: '/api/v1/rate/ai-digest?format=json&locale=en&limit=5',
      freshness: '2026-12-28T04:00:00Z',
    });
    assert.equal(parsedJson.ok, true);
    assert.equal(parsedJson.freshness, '2026-12-28T04:00:00Z');
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.doesNotMatch(parsedJson.output, /"__proto__"/);
    assert.doesNotMatch(parsedJson.output, /"constructor"/);

    // Control-char freshness header rejected
    const badFreshness = parseAiDigestInspectorResponse('{"ok":true}', 200, 5, {
      format: 'json',
      locale: 'en',
      limit: 5,
      requestUrl: '/api/v1/rate/ai-digest?format=json&locale=en&limit=5',
      freshness: 'bad\r\nheader',
    });
    assert.equal(badFreshness.freshness, null);

    // Markdown dash normalization + 503 JSON error decoding
    const parsedMd = parseAiDigestInspectorResponse(
      '# Rate AI Deal Digest \u2014 Test',
      200,
      19,
      {
        format: 'markdown',
        locale: 'en',
        limit: 5,
        requestUrl: '/api/v1/rate/ai-digest?format=markdown&locale=en&limit=5',
      }
    );
    assert.equal(parsedMd.ok, true);
    assert.doesNotMatch(parsedMd.output, DASH_RE);

    const parsedMdErr = parseAiDigestInspectorResponse(
      '{"ok":false,"code":"SERVICE_UNAVAILABLE"}',
      503,
      20,
      {
        format: 'markdown',
        locale: 'en',
        limit: 5,
        requestUrl: '/api/v1/rate/ai-digest?format=markdown&locale=en&limit=5',
      }
    );
    assert.equal(parsedMdErr.ok, false);
    assert.equal(parsedMdErr.statusCode, 503);
    assert.match(parsedMdErr.output, /"SERVICE_UNAVAILABLE"/);

    // Invalid query short-circuits before calling fetchImpl
    let fetchCalled = false;
    const invalidRes = await executeAiDigestInspectorCall({
      format: 'csv',
      locale: 'en',
      limit: 5,
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(fetchCalled, false);
    assert.equal(invalidRes.ok, false);
    assert.equal(invalidRes.errorKind, 'invalid_query');

    // Verifies redirect: 'error' and GET method + Accept header
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const okRes = await executeAiDigestInspectorCall({
      format: 'markdown',
      locale: 'en',
      limit: 5,
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response('# Digest\n- All ratings use 5-star scale.', {
          status: 200,
          headers: {
            'content-type': 'text/markdown; charset=utf-8',
            'x-rate-data-freshness': '2026-12-28T03:55:00Z',
          },
        });
      },
    });
    assert.equal(
      capturedUrl,
      '/api/v1/rate/ai-digest?format=markdown&locale=en&limit=5'
    );
    assert.equal(capturedInit?.method, 'GET');
    assert.equal(capturedInit?.redirect, 'error');
    assert.equal(okRes.ok, true);
    assert.equal(okRes.freshness, '2026-12-28T03:55:00Z');

    // Timeout
    const timeoutRes = await executeAiDigestInspectorCall({
      format: 'json',
      locale: 'en',
      limit: 5,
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
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.errorKind, 'timeout');

    // Oversize response
    const oversizeRes = await executeAiDigestInspectorCall({
      format: 'json',
      locale: 'en',
      limit: 5,
      maxBytes: 64,
      fetchImpl: async () =>
        new Response('{"ok":true,"data":"' + 'x'.repeat(200) + '"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.equal(oversizeRes.ok, false);
    assert.equal(oversizeRes.truncated, true);
    assert.equal(oversizeRes.errorKind, 'too_large');

    // Pre-aborted caller signal
    const abortController = new AbortController();
    abortController.abort();
    const abortedRes = await executeAiDigestInspectorCall({
      format: 'json',
      locale: 'vi',
      limit: 5,
      signal: abortController.signal,
      fetchImpl: async () => new Response('{}', { status: 200 }),
    });
    assert.equal(abortedRes.ok, false);
    assert.equal(abortedRes.errorKind, 'aborted');

    // Invalid JSON
    const badJsonRes = await executeAiDigestInspectorCall({
      format: 'json',
      locale: 'en',
      limit: 5,
      fetchImpl: async () =>
        new Response('not-json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.equal(badJsonRes.ok, false);
    assert.equal(badJsonRes.errorKind, 'invalid_json');

    // Network failure
    const netRes = await executeAiDigestInspectorCall({
      format: 'json',
      locale: 'en',
      limit: 5,
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    assert.equal(netRes.ok, false);
    assert.equal(netRes.errorKind, 'network_error');
  });

  it('renders Wave 193 UI cleanly for vi and en with anti-dash and 5-star hygiene', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(McpPlaygroundClient, { locale })
      );
      assert.ok(html.includes('advise_buy_or_wait'));
      assert.ok(html.includes('data-testid="mcp-recipes"'));
      assert.ok(html.includes('data-testid="ai-digest-inspector"'));
      assert.ok(html.includes('/api/v1/rate/ai-digest'));
      assert.ok(html.includes('min-h-[44px]'));
      assert.doesNotMatch(html, DASH_RE);
      assert.doesNotMatch(html, TEN_POINT_RE);
      assert.doesNotMatch(html, DOS_LABS_RE);
    }

    for (const rel of [
      'mcp-playground-config.ts',
      'McpPlaygroundClient.tsx',
      join('__tests__', 'mcp-playground-wave193.test.ts'),
    ]) {
      const src = readFileSync(join(mcpDir, rel), 'utf8');
      assert.doesNotMatch(src, DASH_RE, `${rel} must not contain em/en dashes`);
      assert.doesNotMatch(src, TEN_POINT_RE, `${rel} must not expose 10-point`);
      assert.doesNotMatch(src, DOS_LABS_RE, `${rel} must use DOS`);
    }
  });
});
