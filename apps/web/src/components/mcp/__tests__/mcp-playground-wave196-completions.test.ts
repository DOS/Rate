import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import McpPlaygroundClient from '../McpPlaygroundClient';
import {
  MCP_COMPLETION_MAX_QUERY_LENGTH,
  MCP_COMPLETION_MAX_RESPONSE_BYTES,
  MCP_COMPLETION_MAX_VALUES,
  MCP_PLAYGROUND_COPY,
  applyPromptArgCompletion,
  applyResourceTemplateCompletion,
  buildMcpCompleteRequest,
  computeResourceUriTransition,
  executeMcpCompleteCall,
  extractTemplatePlaceholders,
  formatMcpCompleteCurlSnippet,
  matchResourceTemplateUri,
  parseMcpCompletionResponse,
  resolveSelectedResourceTemplate,
  sanitizeMcpDisplayText,
  validateMcpResourceUriInput,
  type McpListedResourceTemplate,
} from '../mcp-playground-config';

const here = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(here, '..');
const repoRoot = join(here, '../../../../../..');
const DASH_RE = new RegExp('[\\u2013\\u2014]|&[mn]dash;', 'i');
const TEN_POINT_RE = new RegExp('/' + '10\\b|thang\\s+10', 'i');
const HAS_CONTROL_RE = /\p{Cc}/u;

describe('MCP Playground Wave 196 Completions (DOS/Rate#6058)', () => {
  it('sanitizeMcpDisplayText strips ALL control chars, em/en-dashes, and lone surrogates', () => {
    const dirty =
      'alpha\x00beta\x07gamma\n\t\x1fdelta \u2014 epsilon \u2013 zeta \uD800 tail';
    const cleaned = sanitizeMcpDisplayText(dirty, 200);
    assert.equal(HAS_CONTROL_RE.test(cleaned), false);
    assert.equal(DASH_RE.test(cleaned), false);
    assert.equal(cleaned.includes('\uD800'), false);
    assert.equal(cleaned, 'alpha beta gamma delta - epsilon - zeta  tail');

    assert.equal(
      sanitizeMcpDisplayText('  hello\x00\x01world\x02  ', 50),
      'hello world'
    );
    assert.equal(sanitizeMcpDisplayText('x'.repeat(500), 120).length, 120);
    assert.equal(sanitizeMcpDisplayText(null), '');
    assert.equal(sanitizeMcpDisplayText(123), '');
  });

  it('buildMcpCompleteRequest validates refs, argument names, bounds query length, and sanitizes context', () => {
    const promptReq = buildMcpCompleteRequest({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: '  iphone\x0016\x07  ',
      contextArgs: {
        locale: 'vi',
        __proto__: 'evil',
        badKey: 'x'.repeat(300),
      },
      requestId: 42,
    });
    assert.ok(promptReq);
    assert.equal(promptReq.jsonrpc, '2.0');
    assert.equal(promptReq.id, 42);
    assert.equal(promptReq.method, 'completion/complete');
    assert.deepEqual(promptReq.params.ref, {
      type: 'ref/prompt',
      name: 'advise-buy-or-wait',
    });
    assert.deepEqual(promptReq.params.argument, {
      name: 'slug',
      value: 'iphone16',
    });
    const ctxArgs = (
      promptReq.params.context as { arguments: Record<string, string> }
    ).arguments;
    assert.equal(ctxArgs.locale, 'vi');
    assert.equal(Object.hasOwn(ctxArgs, '__proto__'), false);
    assert.equal(ctxArgs.badKey!.length, MCP_COMPLETION_MAX_QUERY_LENGTH);

    const resourceReq = buildMcpCompleteRequest({
      ref: { type: 'ref/resource', uri: 'rate://products/{slug}' },
      argumentName: 'slug',
      value: 'a'.repeat(500),
      requestId: 'req-9',
    });
    assert.ok(resourceReq);
    assert.deepEqual(resourceReq.params.ref, {
      type: 'ref/resource',
      uri: 'rate://products/{slug}',
    });
    assert.equal(
      (resourceReq.params.argument as { value: string }).value.length,
      MCP_COMPLETION_MAX_QUERY_LENGTH
    );

    assert.equal(
      buildMcpCompleteRequest({
        ref: { type: 'ref/prompt', name: '../escape' },
        argumentName: 'slug',
        value: 'iphone',
      }),
      null
    );
    assert.equal(
      buildMcpCompleteRequest({
        ref: { type: 'ref/resource', uri: 'https://evil.example/{slug}' },
        argumentName: 'slug',
        value: 'iphone',
      }),
      null
    );
    assert.equal(
      buildMcpCompleteRequest({
        ref: { type: 'ref/resource', uri: 'rate://products/../{slug}' },
        argumentName: 'slug',
        value: 'iphone',
      }),
      null
    );
    assert.equal(
      buildMcpCompleteRequest({
        ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
        argumentName: '__proto__',
        value: 'iphone',
      }),
      null
    );

    const curl = formatMcpCompleteCurlSnippet({
      ref: { type: 'ref/resource', uri: 'rate://products/{slug}' },
      argumentName: 'slug',
      value: 'galaxy',
    });
    assert.match(curl, /completion\/complete/);
    assert.match(curl, /rate:\/\/products\/\{slug\}/);
    assert.match(curl, /https:\/\/mcp\.rate\.vn/);

    assert.equal(
      formatMcpCompleteCurlSnippet({
        ref: { type: 'ref/prompt', name: '../bad' },
        argumentName: 'slug',
        value: 'x',
      }),
      ''
    );
  });

  it('parseMcpCompletionResponse caps values, strips control chars, handles SSE, -32601, empty, and oversized payloads', () => {
    const manyValues = Array.from(
      { length: 30 },
      (_, idx) => `item\x00-\u2014-${idx}`
    );
    manyValues.push('item\x00-\u2014-0'); // duplicate after sanitize
    const sseRaw = [
      'event: message',
      `data: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          completion: {
            values: manyValues,
            total: 30,
            hasMore: false,
          },
        },
      })}`,
    ].join('\n');

    const okRes = parseMcpCompletionResponse(sseRaw, 200, 18, { locale: 'en' });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.values.length, MCP_COMPLETION_MAX_VALUES);
    assert.equal(okRes.hasMore, true);
    assert.equal(okRes.total, 30);
    assert.equal(okRes.methodNotFound, false);
    assert.equal(okRes.latencyMs, 18);
    for (const val of okRes.values) {
      assert.equal(HAS_CONTROL_RE.test(val), false);
      assert.equal(DASH_RE.test(val), false);
    }

    const emptyRes = parseMcpCompletionResponse(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { completion: { values: [], total: 0, hasMore: false } },
      }),
      200,
      9,
      { locale: 'vi' }
    );
    assert.equal(emptyRes.ok, true);
    assert.deepEqual(emptyRes.values, []);
    assert.equal(emptyRes.hasMore, false);

    const notSupported = parseMcpCompletionResponse(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32601, message: 'Method not found' },
      }),
      200,
      5,
      { locale: 'en' }
    );
    assert.equal(notSupported.ok, false);
    assert.equal(notSupported.methodNotFound, true);
    assert.equal(
      notSupported.errorMessage,
      MCP_PLAYGROUND_COPY.en.completionNotSupported
    );

    const httpErr = parseMcpCompletionResponse('bad gateway', 502, 12, {
      locale: 'vi',
    });
    assert.equal(httpErr.ok, false);
    assert.equal(httpErr.methodNotFound, false);
    assert.equal(httpErr.errorKind, 'invalid_json');

    const httpJsonErr = parseMcpCompletionResponse(
      JSON.stringify({ status: 'fail' }),
      500,
      11,
      { locale: 'vi' }
    );
    assert.equal(httpJsonErr.ok, false);
    assert.equal(
      httpJsonErr.errorMessage,
      MCP_PLAYGROUND_COPY.vi.completionError
    );

    const tooLarge = parseMcpCompletionResponse('{"a":1}', 200, 10, {
      locale: 'en',
      byteLength: MCP_COMPLETION_MAX_RESPONSE_BYTES + 1,
      truncated: true,
    });
    assert.equal(tooLarge.ok, false);
    assert.equal(tooLarge.truncated, true);
    assert.equal(tooLarge.errorKind, 'too_large');
  });

  it('executeMcpCompleteCall handles success, -32601, abort, timeout, and network error', async () => {
    let seenRedirect: RequestRedirect | undefined;
    const okFetch = (async (
      _url: string | URL | Request,
      init?: RequestInit
    ) => {
      seenRedirect = init?.redirect;
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            completion: {
              values: [
                'apple-iphone-16-pro-max-256gb',
                'apple-iphone-16-128gb',
              ],
              total: 2,
              hasMore: false,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const ok = await executeMcpCompleteCall({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: 'iphone',
      locale: 'vi',
      fetchImpl: okFetch,
    });
    assert.equal(ok.ok, true);
    assert.equal(seenRedirect, 'error');
    assert.deepEqual(ok.values, [
      'apple-iphone-16-pro-max-256gb',
      'apple-iphone-16-128gb',
    ]);

    const preAborted = new AbortController();
    preAborted.abort();
    const abortedRes = await executeMcpCompleteCall({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: 'iphone',
      locale: 'en',
      signal: preAborted.signal,
      fetchImpl: okFetch,
    });
    assert.equal(abortedRes.errorKind, 'aborted');

    const slowFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      })) as typeof fetch;

    const timedOutRes = await executeMcpCompleteCall({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: 'iphone',
      locale: 'en',
      timeoutMs: 10,
      fetchImpl: slowFetch,
    });
    assert.equal(timedOutRes.errorKind, 'timeout');

    const netErrFetch = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    const netErr = await executeMcpCompleteCall({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: 'iphone',
      locale: 'vi',
      fetchImpl: netErrFetch,
    });
    assert.equal(netErr.errorKind, 'network_error');

    const oversizedFetch = (async () =>
      new Response('x'.repeat(MCP_COMPLETION_MAX_RESPONSE_BYTES + 2048), {
        status: 200,
      })) as typeof fetch;
    const oversized = await executeMcpCompleteCall({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: 'iphone',
      locale: 'en',
      fetchImpl: oversizedFetch,
    });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.truncated, true);
    assert.equal(oversized.errorKind, 'too_large');
  });

  it('template placeholder helpers handle all 9 live templates including 2-placeholder product, versus, and origin URIs safely', () => {
    const templates: readonly McpListedResourceTemplate[] = [
      {
        uriTemplate: 'rate://product/{category}/{slug}',
        name: 'product',
        title: 'Product',
        description: 'Product markdown',
        mimeType: 'text/markdown',
      },
      {
        uriTemplate: 'rate://merchant/{id}',
        name: 'merchant',
        title: 'Merchant',
        description: 'Merchant trust markdown',
        mimeType: 'text/markdown',
      },
      {
        uriTemplate: 'rate://business/{slug}',
        name: 'business',
        title: 'Business',
        description: 'Business profile markdown',
        mimeType: 'text/markdown',
      },
      {
        uriTemplate: 'rate://versus/{slugA}-vs-{slugB}',
        name: 'versus',
        title: 'Versus',
        description: 'Comparison markdown',
        mimeType: 'text/markdown',
      },
      {
        uriTemplate: 'rate://categories/{slug}',
        name: 'category',
        title: 'Category',
        description: 'Category markdown',
        mimeType: 'text/markdown',
      },
      {
        uriTemplate: 'rate://chains/{slug}/branches',
        name: 'chain_branches',
        title: 'Chain Branches',
        description: 'Branches markdown',
        mimeType: 'text/markdown',
      },
      {
        uriTemplate: 'rate://reviewers/{slug}',
        name: 'reviewer',
        title: 'Reviewer',
        description: 'Reviewer markdown',
        mimeType: 'text/markdown',
      },
      {
        uriTemplate: 'rate://digest/deals/{category}',
        name: 'digest_deals_category',
        title: 'Digest Deals Category',
        description: 'Deals digest markdown',
        mimeType: 'text/markdown',
      },
      {
        uriTemplate: 'rate://origin/{code}',
        name: 'origin',
        title: 'Origin Verification',
        description: 'Product origin truth card markdown',
        mimeType: 'text/markdown',
      },
    ];

    assert.equal(templates.length, 9);

    assert.deepEqual(
      extractTemplatePlaceholders('rate://product/{category}/{slug}'),
      ['category', 'slug']
    );
    assert.deepEqual(
      extractTemplatePlaceholders('rate://versus/{slugA}-vs-{slugB}'),
      ['slugA', 'slugB']
    );

    // Multi-placeholder product template: fill category, preserve {slug}, advance target + contextArgs
    const prodStep1Uri = applyResourceTemplateCompletion(
      'rate://product/{category}/{slug}',
      'category',
      'smartphones',
      'rate://product/{category}/{slug}'
    );
    assert.equal(prodStep1Uri, 'rate://product/smartphones/{slug}');
    const prodResolvedStep2 = resolveSelectedResourceTemplate(
      templates,
      prodStep1Uri
    );
    assert.ok(prodResolvedStep2);
    assert.equal(
      prodResolvedStep2.template.uriTemplate,
      'rate://product/{category}/{slug}'
    );
    assert.equal(prodResolvedStep2.placeholder, 'slug');
    assert.equal(prodResolvedStep2.queryValue, '');
    assert.deepEqual(
      { ...prodResolvedStep2.contextArgs },
      {
        category: 'smartphones',
      }
    );

    // Updating category while slug is already filled must preserve slug
    const prodPreserved = applyResourceTemplateCompletion(
      'rate://product/{category}/{slug}',
      'category',
      'laptops',
      'rate://product/smartphones/macbook-air-m3'
    );
    assert.equal(prodPreserved, 'rate://product/laptops/macbook-air-m3');

    // Explicit preferred placeholder lets user request category or slug anytime
    const prodExplicitSlug = resolveSelectedResourceTemplate(
      templates,
      'rate://product/smartphones/iphone-16',
      'rate://product/{category}/{slug}',
      'slug'
    );
    assert.ok(prodExplicitSlug);
    assert.equal(prodExplicitSlug.placeholder, 'slug');
    assert.equal(prodExplicitSlug.queryValue, 'iphone-16');
    assert.deepEqual(
      { ...prodExplicitSlug.contextArgs },
      { category: 'smartphones' }
    );

    // Multi-placeholder versus template with literal -vs- separator
    const versusMatch = matchResourceTemplateUri(
      'rate://versus/{slugA}-vs-{slugB}',
      'rate://versus/iphone-16-vs-{slugB}'
    );
    assert.equal(versusMatch.matched, true);
    assert.equal(versusMatch.values.slugA, 'iphone-16');
    assert.equal(versusMatch.values.slugB, '');
    const versusStep2 = resolveSelectedResourceTemplate(
      templates,
      'rate://versus/iphone-16-vs-{slugB}'
    );
    assert.ok(versusStep2);
    assert.equal(versusStep2.placeholder, 'slugB');
    assert.deepEqual({ ...versusStep2.contextArgs }, { slugA: 'iphone-16' });
    assert.equal(
      applyResourceTemplateCompletion(
        'rate://versus/{slugA}-vs-{slugB}',
        'slugB',
        'galaxy-s25',
        'rate://versus/iphone-16-vs-{slugB}'
      ),
      'rate://versus/iphone-16-vs-galaxy-s25'
    );

    // Single-placeholder live templates
    const merchantPartial = resolveSelectedResourceTemplate(
      templates,
      'rate://merchant/cell'
    );
    assert.ok(merchantPartial);
    assert.equal(merchantPartial.template.uriTemplate, 'rate://merchant/{id}');
    assert.equal(merchantPartial.placeholder, 'id');
    assert.equal(merchantPartial.queryValue, 'cell');

    const chainPartial = resolveSelectedResourceTemplate(
      templates,
      'rate://chains/thegioi/branches'
    );
    assert.ok(chainPartial);
    assert.equal(
      chainPartial.template.uriTemplate,
      'rate://chains/{slug}/branches'
    );
    assert.equal(chainPartial.queryValue, 'thegioi');

    const bizPartial = resolveSelectedResourceTemplate(
      templates,
      'rate://business/fpt'
    );
    assert.ok(bizPartial);
    assert.equal(bizPartial.template.uriTemplate, 'rate://business/{slug}');
    assert.equal(bizPartial.queryValue, 'fpt');

    assert.equal(
      applyResourceTemplateCompletion(
        'rate://categories/{slug}',
        'slug',
        '../smartphones\x00/bad'
      ),
      'rate://categories/smartphonesbad'
    );

    // rate://origin/{code} preserves "/" encoded as %2F for slash-bearing MPNs
    const originMpnUri = applyResourceTemplateCompletion(
      'rate://origin/{code}',
      'code',
      'MYX33VN/A',
      'rate://origin/{code}'
    );
    assert.equal(originMpnUri, 'rate://origin/MYX33VN%2FA');
    assert.deepEqual(validateMcpResourceUriInput(originMpnUri, 'en'), {
      ok: true,
      uri: 'rate://origin/MYX33VN%2FA',
    });
    const originResolved = resolveSelectedResourceTemplate(
      templates,
      originMpnUri
    );
    assert.ok(originResolved);
    assert.equal(originResolved.template.uriTemplate, 'rate://origin/{code}');
    assert.equal(originResolved.placeholder, 'code');
    assert.equal(originResolved.queryValue, 'MYX33VN%2FA');

    // Origin template still strips .., {}, control chars, whitespace, lone surrogates,
    // and leading/trailing slashes; slash-only/traversal-only input leaves current URI untouched
    assert.equal(
      applyResourceTemplateCompletion(
        'rate://origin/{code}',
        'code',
        '../MYX33VN\x00 / {A\uD800}/',
        'rate://origin/{code}'
      ),
      'rate://origin/MYX33VN%2FA'
    );
    assert.equal(
      applyResourceTemplateCompletion(
        'rate://origin/{code}',
        'code',
        '   .. / ..  ',
        'rate://origin/{code}'
      ),
      'rate://origin/{code}'
    );
    assert.equal(
      applyResourceTemplateCompletion(
        'rate://origin/{code}',
        'code',
        `${'a'.repeat(126)}/b`,
        'rate://origin/{code}'
      ),
      `rate://origin/${'a'.repeat(126)}`
    );
    assert.equal(
      applyResourceTemplateCompletion(
        'rate://origin/{code}',
        'code',
        `${'a'.repeat(125)}/b`,
        'rate://origin/{code}'
      ),
      `rate://origin/${'a'.repeat(125)}`
    );
    // Other templates keep stripping "/" even for slash-bearing MPN inputs
    assert.equal(
      applyResourceTemplateCompletion(
        'rate://categories/{slug}',
        'slug',
        'MYX33VN/A'
      ),
      'rate://categories/MYX33VNA'
    );
    assert.equal(
      applyResourceTemplateCompletion(
        'rate://origin/{other}',
        'other',
        'MYX33VN/A'
      ),
      'rate://origin/MYX33VNA'
    );
    assert.equal(
      applyResourceTemplateCompletion(
        'rate://origin/{code}',
        'other',
        'MYX33VN/A',
        'rate://origin/{code}'
      ),
      'rate://origin/{code}'
    );

    // Prompt arg applicator preserves valid JSON and refuses to clobber invalid JSON
    const updatedPrompt = applyPromptArgCompletion(
      '{"locale":"vi","slug":"old"}',
      'slug',
      'apple-iphone-16-pro-max-256gb',
      'en'
    );
    assert.equal(updatedPrompt.ok, true);
    if (updatedPrompt.ok) {
      const parsedPrompt = JSON.parse(updatedPrompt.text) as Record<
        string,
        unknown
      >;
      assert.equal(parsedPrompt.locale, 'vi');
      assert.equal(parsedPrompt.slug, 'apple-iphone-16-pro-max-256gb');
    }

    const fromBlank = applyPromptArgCompletion('', 'slug', 'iphone-16', 'en');
    assert.equal(fromBlank.ok, true);
    if (fromBlank.ok) {
      assert.deepEqual(JSON.parse(fromBlank.text), { slug: 'iphone-16' });
    }

    const invalidJson = applyPromptArgCompletion(
      '{"locale":"vi","slug":"old",}',
      'slug',
      'new-slug',
      'en'
    );
    assert.equal(invalidJson.ok, false);

    const invalidKey = applyPromptArgCompletion(
      '{"slug":"old"}',
      '__proto__',
      'evil',
      'en'
    );
    assert.equal(invalidKey.ok, false);

    // Regression: second slug click preserves category when preferred placeholder is locked
    const filledOnce = applyResourceTemplateCompletion(
      'rate://product/{category}/{slug}',
      'slug',
      'iphone-16',
      'rate://product/smartphones/{slug}'
    );
    assert.equal(filledOnce, 'rate://product/smartphones/iphone-16');
    const lockedAfterFirstClick = resolveSelectedResourceTemplate(
      templates,
      filledOnce,
      'rate://product/{category}/{slug}',
      'slug'
    );
    assert.ok(lockedAfterFirstClick);
    assert.equal(lockedAfterFirstClick.placeholder, 'slug');
    const filledTwice = applyResourceTemplateCompletion(
      'rate://product/{category}/{slug}',
      lockedAfterFirstClick.placeholder,
      'iphone-16-pro',
      filledOnce
    );
    assert.equal(filledTwice, 'rate://product/smartphones/iphone-16-pro');

    // Regression: unlocked URI edit from category-unfilled to slug-unfilled shifts placeholder
    const beforeManualEdit = resolveSelectedResourceTemplate(
      templates,
      'rate://product/{category}/{slug}',
      null,
      null
    );
    const afterManualEdit = resolveSelectedResourceTemplate(
      templates,
      'rate://product/smartphones/{slug}',
      null,
      null
    );
    assert.equal(beforeManualEdit?.placeholder, 'category');
    assert.equal(afterManualEdit?.placeholder, 'slug');
    assert.notEqual(
      beforeManualEdit?.placeholder,
      afterManualEdit?.placeholder
    );

    // Regression: computeResourceUriTransition handles manual edit, template restart, changed sibling, and static switch
    const manualEdit = computeResourceUriTransition({
      templates,
      staticResourceUris: ['rate://llms.txt'],
      prevUri: 'rate://merchant/cellphones',
      nextUri: 'rate://merchant/fpt',
      prevSelectedTemplateUri: 'rate://merchant/{id}',
      prevArgName: 'id',
    });
    assert.equal(manualEdit.shouldResetCompletion, true);
    assert.equal(manualEdit.nextQuery, null);
    assert.equal(manualEdit.nextSelectedTemplateUri, 'rate://merchant/{id}');

    const templateRestart = computeResourceUriTransition({
      templates,
      staticResourceUris: ['rate://llms.txt'],
      prevUri: 'rate://product/smartphones/iphone-16',
      nextUri: 'rate://product/{category}/{slug}',
      prevSelectedTemplateUri: 'rate://product/{category}/{slug}',
      prevArgName: 'slug',
    });
    assert.equal(templateRestart.shouldResetCompletion, true);
    assert.equal(templateRestart.nextArgName, '');
    assert.equal(templateRestart.nextQuery, null);
    assert.equal(
      templateRestart.nextSelectedTemplateUri,
      'rate://product/{category}/{slug}'
    );

    const changedSibling = computeResourceUriTransition({
      templates,
      staticResourceUris: ['rate://llms.txt'],
      prevUri: 'rate://product/smartphones/{slug}',
      nextUri: 'rate://product/laptops/{slug}',
      prevSelectedTemplateUri: 'rate://product/{category}/{slug}',
      prevArgName: 'slug',
    });
    assert.equal(changedSibling.shouldResetCompletion, true);
    assert.equal(changedSibling.nextQuery, null);
    assert.equal(
      changedSibling.nextSelectedTemplateUri,
      'rate://product/{category}/{slug}'
    );

    const staticSwitch = computeResourceUriTransition({
      templates,
      staticResourceUris: ['rate://llms.txt'],
      prevUri: 'rate://merchant/cellphones',
      nextUri: 'rate://llms.txt',
      prevSelectedTemplateUri: 'rate://merchant/{id}',
      prevArgName: 'id',
    });
    assert.equal(staticSwitch.shouldResetCompletion, true);
    assert.equal(staticSwitch.nextSelectedTemplateUri, null);
    assert.equal(staticSwitch.nextArgName, '');
    assert.equal(staticSwitch.nextQuery, null);

    const chipPreserve = computeResourceUriTransition({
      templates,
      staticResourceUris: ['rate://llms.txt'],
      prevUri: 'rate://product/smartphones/{slug}',
      nextUri: 'rate://product/smartphones/iphone-16',
      prevSelectedTemplateUri: 'rate://product/{category}/{slug}',
      prevArgName: 'slug',
      explicitTemplateUri: 'rate://product/{category}/{slug}',
      preserveCompletion: true,
    });
    assert.equal(chipPreserve.shouldResetCompletion, false);
    assert.equal(chipPreserve.nextArgName, 'slug');

    // Regression: explicit empty query '' must override derived queryValue with ??
    const explicitClearedQuery: string | null = '';
    assert.equal(explicitClearedQuery ?? lockedAfterFirstClick.queryValue, '');
  });

  it('syncs README.md MCP counts to 21 tools, 9 resource templates, 6 prompts and passes hygiene checks', () => {
    const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
    assert.equal(/19[ _](?:Tools|read-only|live)/i.test(readme), false);
    assert.equal(
      /7 (?:dynamic Markdown|resource templates)/i.test(readme),
      false
    );
    assert.equal(
      /8 (?:dynamic Markdown|resource templates)/i.test(readme),
      false
    );
    assert.equal(/5 (?:workflow )?prompts/i.test(readme), false);
    assert.ok(readme.includes('MCP-21_Tools'));
    assert.ok(readme.includes('21 read-only tools'));
    assert.ok(readme.includes('9 dynamic Markdown resource templates'));
    assert.ok(readme.includes('6 workflow prompts'));
    assert.ok(readme.includes('match_shopping_intent'));
    assert.ok(readme.includes('advise_buy_or_wait'));
    assert.equal(DASH_RE.test(readme), false);
    assert.equal(TEN_POINT_RE.test(readme), false);

    assert.deepEqual(
      Object.keys(MCP_PLAYGROUND_COPY.vi).sort(),
      Object.keys(MCP_PLAYGROUND_COPY.en).sort()
    );

    for (const locale of ['vi', 'en'] as const) {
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
    assert.match(clientSrc, /data-testid="mcp-prompt-completions"/);
    assert.match(clientSrc, /data-testid="mcp-resource-completions"/);
    assert.match(clientSrc, /promptCompleteAbortRef\.current\?\.abort\(\)/);
    assert.match(clientSrc, /resourceCompleteAbortRef\.current\?\.abort\(\)/);
    assert.match(clientSrc, /methodNotFound/);
    assert.match(clientSrc, /computeResourceUriTransition\(/);
    assert.match(clientSrc, /if \(transition\.shouldResetCompletion\)/);
    assert.match(clientSrc, /resourceCompleteResult\.templateUri !==/);
    assert.match(clientSrc, /resourceCompleteResult\.placeholder !==/);
    assert.match(
      clientSrc,
      /const targetPlaceholder = resourceCompleteResult\.placeholder;/
    );
    assert.match(
      clientSrc,
      /resourceCompleteQuery \?\? resolvedResourceTemplate\.queryValue/
    );
    assert.match(clientSrc, /setResourceCompleteArgName\(targetPlaceholder\);/);
    assert.match(
      clientSrc,
      /contextArgs: resolvedResourceTemplate\.contextArgs/
    );
    assert.match(clientSrc, /if \(!updated\.ok\)/);
    assert.equal(DASH_RE.test(clientSrc), false);
    assert.equal(TEN_POINT_RE.test(clientSrc), false);
  });
});
