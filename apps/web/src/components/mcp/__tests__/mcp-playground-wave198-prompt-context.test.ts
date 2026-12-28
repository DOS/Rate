import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import McpPlaygroundClient from '../McpPlaygroundClient';
import {
  MCP_COMPLETION_MAX_CONTEXT_ARGS,
  MCP_COMPLETION_MAX_QUERY_LENGTH,
  MCP_PLAYGROUND_COPY,
  MCP_PLAYGROUND_MAX_ARGS_CHARS,
  applyPromptArgCompletion,
  buildMcpCompleteRequest,
  buildPromptCompletionContextArgs,
  executeMcpCompleteCall,
  formatMcpCompleteCurlSnippet,
} from '../mcp-playground-config';

const here = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(here, '..');
const DASH_RE = new RegExp('[\\u2013\\u2014]|&[mn]dash;', 'i');
const TEN_POINT_RE = new RegExp('/' + '10\\b|thang\\s+10', 'i');
const HAS_CONTROL_RE = /\p{Cc}/u;
const HAS_BIDI_RE = /[\p{Cf}\uFEFF]/u;

function extractCurlJsonPayload(curl: string): Record<string, unknown> {
  const match = curl.match(/--data-raw '([\s\S]*)'$/);
  assert.ok(
    match,
    'Expected --data-raw single-quoted JSON body in cURL snippet'
  );
  const unescaped = match[1]!.replace(/'\\''/g, "'");
  return JSON.parse(unescaped) as Record<string, unknown>;
}

describe('MCP Playground Wave 198 Prompt Completion Context (DOS/Rate#6095)', () => {
  it('buildPromptCompletionContextArgs extracts prompt locale and bounded non-target args safely', () => {
    const ctx = buildPromptCompletionContextArgs(
      JSON.stringify({
        locale: 'en',
        category: 'smartphones',
        use_case: 'gaming',
        query_or_slugs: 'iphone-16',
      }),
      'query_or_slugs',
      'vi'
    );
    assert.deepEqual(
      { ...ctx },
      {
        locale: 'en',
        category: 'smartphones',
        use_case: 'gaming',
      }
    );

    // Immediate locale switch from en to vi
    const ctxVi = buildPromptCompletionContextArgs(
      JSON.stringify({
        locale: 'vi',
        category: 'laptops',
        goal: 'tim laptop',
      }),
      'goal',
      'en'
    );
    assert.deepEqual(
      { ...ctxVi },
      {
        locale: 'vi',
        category: 'laptops',
      }
    );

    // Falls back to playground locale on blank, empty, invalid, oversized JSON, or unsupported locale
    assert.deepEqual(
      { ...buildPromptCompletionContextArgs('', 'goal', 'en') },
      { locale: 'en' }
    );
    assert.deepEqual(
      { ...buildPromptCompletionContextArgs('{}', 'goal', 'vi') },
      { locale: 'vi' }
    );
    assert.deepEqual(
      { ...buildPromptCompletionContextArgs('{bad json', 'goal', 'en') },
      { locale: 'en' }
    );
    assert.deepEqual(
      {
        ...buildPromptCompletionContextArgs(
          JSON.stringify({ locale: 'fr', category: 'audio' }),
          'slug',
          'en'
        ),
      },
      { locale: 'en', category: 'audio' }
    );
    assert.deepEqual(
      {
        ...buildPromptCompletionContextArgs(
          '{"locale":"en","category":"' +
            'a'.repeat(MCP_PLAYGROUND_MAX_ARGS_CHARS + 50) +
            '"}',
          'slug',
          'vi'
        ),
      },
      { locale: 'vi' }
    );

    // Excludes locale itself when completing locale, while keeping other valid args
    assert.deepEqual(
      {
        ...buildPromptCompletionContextArgs(
          JSON.stringify({ locale: 'en', category: 'smartphones' }),
          'locale',
          'vi'
        ),
      },
      { category: 'smartphones' }
    );
  });

  it('strips prototype-pollution keys, invalid keys, oversized values, non-strings, and unsafe characters', () => {
    const raw =
      '{"locale":"en","category":"smart\\u0000\\u202Ephones","__proto__":"evil","constructor":"bad","prototype":"bad","CONSTRUCTOR":"bad","bad-key":"nope","oversized":"' +
      'x'.repeat(MCP_COMPLETION_MAX_QUERY_LENGTH + 1) +
      '","onlyControl":"\\u0000\\u0007\\u200B","whitespace":"   ","count":42,"nested":{"a":1},"arr":["x"],"flag":true,"empty":""}';
    const ctx = buildPromptCompletionContextArgs(raw, 'slug', 'vi');
    assert.equal(Object.getPrototypeOf(ctx), null);
    assert.equal(Object.hasOwn(ctx, '__proto__'), false);
    assert.equal(Object.hasOwn(ctx, 'constructor'), false);
    assert.equal(Object.hasOwn(ctx, 'prototype'), false);
    assert.equal(Object.hasOwn(ctx, 'CONSTRUCTOR'), false);
    assert.equal(Object.hasOwn(ctx, 'bad-key'), false);
    assert.equal(Object.hasOwn(ctx, 'oversized'), false);
    assert.equal(Object.hasOwn(ctx, 'onlyControl'), false);
    assert.equal(Object.hasOwn(ctx, 'whitespace'), false);
    assert.equal(Object.hasOwn(ctx, 'count'), false);
    assert.equal(Object.hasOwn(ctx, 'nested'), false);
    assert.equal(Object.hasOwn(ctx, 'arr'), false);
    assert.equal(Object.hasOwn(ctx, 'flag'), false);
    assert.equal(Object.hasOwn(ctx, 'empty'), false);
    assert.equal(ctx.locale, 'en');
    assert.equal(ctx.category, 'smartphones');
    assert.equal(HAS_CONTROL_RE.test(ctx.category!), false);
    assert.equal(HAS_BIDI_RE.test(ctx.category!), false);

    // Caps context entries at MCP_COMPLETION_MAX_CONTEXT_ARGS and keeps locale first
    const many: Record<string, string> = { locale: 'en' };
    for (let i = 0; i < 20; i += 1) {
      many[`arg_${i}`] = `val_${i}`;
    }
    const capped = buildPromptCompletionContextArgs(
      JSON.stringify(many),
      'slug',
      'vi'
    );
    const keys = Object.keys(capped);
    assert.equal(keys.length, MCP_COMPLETION_MAX_CONTEXT_ARGS);
    assert.equal(keys[0], 'locale');
    assert.equal(capped.locale, 'en');
  });

  it('formatMcpCompleteCurlSnippet and executeMcpCompleteCall emit identical params.context.arguments', async () => {
    const contextVi = buildPromptCompletionContextArgs(
      JSON.stringify({ locale: 'vi', category: 'smartphones', slug: 'old' }),
      'slug',
      'en'
    );
    const contextEn = buildPromptCompletionContextArgs(
      JSON.stringify({ locale: 'en', category: 'smartphones', slug: 'old' }),
      'slug',
      'vi'
    );

    const curlVi = formatMcpCompleteCurlSnippet({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: 'iphone',
      contextArgs: contextVi,
    });
    const curlEn = formatMcpCompleteCurlSnippet({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: 'iphone',
      contextArgs: contextEn,
    });

    const curlViBody = extractCurlJsonPayload(curlVi);
    const curlEnBody = extractCurlJsonPayload(curlEn);
    assert.deepEqual(
      (curlViBody.params as { context: { arguments: Record<string, string> } })
        .context.arguments,
      { locale: 'vi', category: 'smartphones' }
    );
    assert.deepEqual(
      (curlEnBody.params as { context: { arguments: Record<string, string> } })
        .context.arguments,
      { locale: 'en', category: 'smartphones' }
    );

    let capturedBody: Record<string, unknown> | null = null;
    const fetchMock = (async (
      _url: string | URL | Request,
      init?: RequestInit
    ) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          result: {
            completion: {
              values: ['apple-iphone-16-pro-max-256gb'],
              total: 1,
              hasMore: false,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const result = await executeMcpCompleteCall({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: 'iphone',
      contextArgs: contextEn,
      locale: 'vi',
      requestId: 7,
      fetchImpl: fetchMock,
    });

    assert.equal(result.ok, true);
    assert.ok(capturedBody);
    const builtReq = buildMcpCompleteRequest({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: 'iphone',
      contextArgs: contextEn,
      requestId: 7,
    });
    assert.ok(builtReq);
    assert.deepEqual(
      (
        (capturedBody as Record<string, unknown>).params as {
          context: { arguments: Record<string, string> };
        }
      ).context.arguments,
      (curlEnBody.params as { context: { arguments: Record<string, string> } })
        .context.arguments
    );
    assert.deepEqual(capturedBody, JSON.parse(JSON.stringify(builtReq)));
  });

  it('applyPromptArgCompletion preserves active prompt locale and sibling context args', () => {
    const applied = applyPromptArgCompletion(
      JSON.stringify({
        locale: 'en',
        category: 'smartphones',
        slug: 'old-slug',
      }),
      'slug',
      'apple-iphone-16-pro-max-256gb',
      'vi'
    );
    assert.equal(applied.ok, true);
    if (applied.ok) {
      assert.deepEqual(JSON.parse(applied.text), {
        locale: 'en',
        category: 'smartphones',
        slug: 'apple-iphone-16-pro-max-256gb',
      });
    }
  });

  it('wires active-context chip, Enter submit, Apply-and-Run flow, localization, and hygiene checks', () => {
    assert.deepEqual(
      Object.keys(MCP_PLAYGROUND_COPY.vi).sort(),
      Object.keys(MCP_PLAYGROUND_COPY.en).sort()
    );
    for (const locale of ['vi', 'en'] as const) {
      const c = MCP_PLAYGROUND_COPY[locale];
      assert.ok(c.completionContextLabel.length > 0);
      assert.ok(c.completionContextEmpty.length > 0);
      assert.ok(c.completionApplyAndRunButton.length > 0);
      assert.ok(c.completionApplyAndRunAriaPrefix.length > 0);
      assert.ok(c.completionAppliedAndRunningAnnouncement.length > 0);
      const html = renderToStaticMarkup(
        React.createElement(McpPlaygroundClient, { locale })
      );
      assert.ok(html.includes('min-h-[44px]'));
      assert.equal(DASH_RE.test(html), false);
      assert.equal(TEN_POINT_RE.test(html), false);
    }

    const clientSrc = readFileSync(
      join(mcpDir, 'McpPlaygroundClient.tsx'),
      'utf8'
    );
    const configSrc = readFileSync(
      join(mcpDir, 'mcp-playground-config.ts'),
      'utf8'
    );

    assert.match(
      clientSrc,
      /buildPromptCompletionContextArgs\(\s*promptArgsText,\s*activePromptCompleteArgName,\s*locale\s*\)/
    );
    assert.match(clientSrc, /data-testid="mcp-prompt-completion-context"/);
    assert.match(clientSrc, /contextArgs:\s*promptCompletionContextArgs/g);
    const ctxMatches = clientSrc.match(
      /contextArgs:\s*promptCompletionContextArgs/g
    );
    assert.equal(
      ctxMatches?.length,
      2,
      'contextArgs must be passed to both cURL snippet and live executeMcpCompleteCall'
    );
    assert.match(clientSrc, /!event\.nativeEvent\.isComposing/);
    assert.match(clientSrc, /event\.stopPropagation\(\)/);
    assert.match(clientSrc, /handleApplyAndRunPromptSuggestion/);
    assert.match(clientSrc, /void executeRunPrompt\(updated\.text\)/);
    assert.match(clientSrc, /copy\.completionApplyAndRunButton/);

    for (const src of [clientSrc, configSrc]) {
      assert.equal(DASH_RE.test(src), false);
      assert.equal(TEN_POINT_RE.test(src), false);
    }
  });
});
