import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MCP_COMPLETION_MAX_QUERY_LENGTH,
  applyPromptArgCompletion,
  buildExecutablePromptArgs,
  buildMcpCompleteRequest,
  buildMcpPromptGetRequest,
  buildPromptCompletionContextArgs,
  executeMcpPromptGetCall,
  sanitizeCompletionQueryValue,
  serializePromptCompletionContextKey,
  type McpListedPrompt,
} from '../mcp-playground-config';
import {
  MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH,
  MAX_MCP_COMPLETION_VALUE_LENGTH,
  resolveMcpCompletion,
} from '@/server/rate/mcp-completions';

const here = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(here, '..');
const DASH_RE = new RegExp('[\\u2013\\u2014]|&[mn]dash;', 'i');
const TEN_POINT_RE = new RegExp('/' + '10\\b|thang\\s+10', 'i');
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makePrompt(
  name: string,
  argNames: readonly string[]
): McpListedPrompt {
  return {
    name,
    title: name,
    description: `${name} prompt`,
    arguments: argNames.map((argName) => ({
      name: argName,
      description: argName,
      required: false,
    })),
  };
}

const ALL_FIVE_PROMPTS = [
  makePrompt('compare-products', ['query_or_slugs', 'use_case', 'locale']),
  makePrompt('find-real-deals', ['category', 'budget_vnd', 'locale']),
  makePrompt('audit-merchant-trust', ['merchant_query', 'locale']),
  makePrompt('build-shopping-plan', ['goal', 'budget_vnd', 'locale']),
  makePrompt('advise-buy-or-wait', ['slug', 'locale']),
] as const;

describe('MCP Playground Wave 199 Prompt Execution & Completion Invalidation (DOS/Rate#6113)', () => {
  it('strips completion-only context args across all 5 prompts and preserves valid prompt args', () => {
    const advisePrompt = ALL_FIVE_PROMPTS[4];
    const applied = applyPromptArgCompletion(
      JSON.stringify({ category: 'smartphones', slug: 'old-slug' }),
      'slug',
      'apple-iphone-16-pro-max-256gb',
      'en'
    );
    assert.equal(applied.ok, true);
    if (!applied.ok) return;

    // Completion context chip keeps category so subsequent completions stay scoped
    const keptInText = JSON.parse(applied.text) as Record<string, unknown>;
    assert.equal(keptInText.category, 'smartphones');
    assert.equal(keptInText.slug, 'apple-iphone-16-pro-max-256gb');

    const ctxAfterApply = buildPromptCompletionContextArgs(
      applied.text,
      'slug',
      'en'
    );
    assert.deepEqual(
      { ...ctxAfterApply },
      { locale: 'en', category: 'smartphones' }
    );

    // Executable prompt args strip completion-only category and apply fallback locale
    const execAdvise = buildExecutablePromptArgs(
      keptInText,
      advisePrompt,
      'en'
    );
    assert.deepEqual(
      { ...execAdvise },
      { slug: 'apple-iphone-16-pro-max-256gb', locale: 'en' }
    );

    // Every prompt accepts only its declared args
    const noisyInput = {
      query_or_slugs: 'iphone-16, galaxy-s25',
      use_case: 'camera',
      category: 'smartphones',
      budget_vnd: '20000000',
      merchant_query: 'cellphones-official',
      goal: 'laptop 16GB RAM',
      slug: 'apple-iphone-16-pro-max-256gb',
      completion_only_extra: 'ignore-me',
    };

    for (const prompt of ALL_FIVE_PROMPTS) {
      const filtered = buildExecutablePromptArgs(noisyInput, prompt, 'en');
      const expectedKeys = new Set(prompt.arguments.map((a) => a.name));
      assert.deepEqual(
        Object.keys(filtered).sort(),
        Array.from(expectedKeys).sort(),
        `Unexpected keys for prompt ${prompt.name}`
      );
      assert.equal(filtered.locale, 'en');
      if (prompt.name === 'find-real-deals') {
        assert.equal(filtered.category, 'smartphones');
      } else {
        assert.equal(Object.hasOwn(filtered, 'category'), false);
      }
    }

    // Drift guard against mcp.ts *_ALLOWED_ARGS declarations
    const mcpServerSrc = readFileSync(
      join(mcpDir, '../../server/rate/mcp.ts'),
      'utf8'
    );
    const serverAllowedArgSets: Readonly<Record<string, string>> = {
      'compare-products': 'COMPARE_PRODUCTS_ALLOWED_ARGS',
      'find-real-deals': 'FIND_REAL_DEALS_ALLOWED_ARGS',
      'audit-merchant-trust': 'AUDIT_MERCHANT_TRUST_ALLOWED_ARGS',
      'build-shopping-plan': 'BUILD_SHOPPING_PLAN_ALLOWED_ARGS',
      'advise-buy-or-wait': 'ADVISE_BUY_OR_WAIT_ALLOWED_ARGS',
    };
    for (const prompt of ALL_FIVE_PROMPTS) {
      const constName = serverAllowedArgSets[prompt.name]!;
      const re = new RegExp(
        `const\\s+${constName}\\s*=\\s*new Set\\(\\[([\\s\\S]*?)\\]\\);`
      );
      const match = mcpServerSrc.match(re);
      assert.ok(match, `Expected ${constName} in mcp.ts`);
      const parsedKeys = Array.from(match[1]!.matchAll(/'([^']+)'/g)).map(
        (m) => m[1]!
      );
      assert.deepEqual(
        parsedKeys.sort(),
        prompt.arguments.map((a) => a.name).sort(),
        `Server ${constName} drifted from test fixture for ${prompt.name}`
      );
    }
  });

  it('applies fallback locale consistently when optional locale is absent or blank and preserves explicit values', async () => {
    const advisePrompt = ALL_FIVE_PROMPTS[4];

    for (const rawLocale of [
      undefined,
      null,
      '',
      '   ',
      '\u0000\u200B',
    ] as const) {
      const rawArgs: Record<string, unknown> = {
        slug: 'apple-iphone-16-pro-max-256gb',
        category: 'smartphones',
      };
      if (rawLocale !== undefined) {
        rawArgs.locale = rawLocale;
      }

      const execEn = buildExecutablePromptArgs(rawArgs, advisePrompt, 'en');
      assert.deepEqual(
        { ...execEn },
        { slug: 'apple-iphone-16-pro-max-256gb', locale: 'en' }
      );

      const execVi = buildExecutablePromptArgs(rawArgs, advisePrompt, 'vi');
      assert.deepEqual(
        { ...execVi },
        { slug: 'apple-iphone-16-pro-max-256gb', locale: 'vi' }
      );
    }

    // Explicit locale overrides playground fallback
    assert.equal(
      buildExecutablePromptArgs(
        { slug: 'iphone-16', locale: 'vi' },
        advisePrompt,
        'en'
      ).locale,
      'vi'
    );
    assert.equal(
      buildExecutablePromptArgs(
        { slug: 'iphone-16', locale: 'fr' },
        advisePrompt,
        'en'
      ).locale,
      'fr'
    );

    // Prompts without a locale arg do not receive injected locale
    const noLocalePrompt = makePrompt('custom-no-locale', ['slug']);
    const noLocaleExec = buildExecutablePromptArgs(
      { slug: 'iphone-16', category: 'smartphones' },
      noLocalePrompt,
      'en'
    );
    assert.deepEqual({ ...noLocaleExec }, { slug: 'iphone-16' });

    // Null prompt keeps stripped args untouched
    const rawWithoutPrompt = buildExecutablePromptArgs(
      { slug: 'iphone-16', category: 'smartphones' },
      null,
      'en'
    );
    assert.deepEqual(
      { ...rawWithoutPrompt },
      { slug: 'iphone-16', category: 'smartphones' }
    );

    // End-to-end payload check via executeMcpPromptGetCall
    let sentBody: Record<string, unknown> | null = null;
    const result = await executeMcpPromptGetCall({
      promptName: 'advise-buy-or-wait',
      args: buildExecutablePromptArgs(
        { slug: 'apple-iphone-16-pro-max-256gb', category: 'smartphones' },
        advisePrompt,
        'en'
      ),
      locale: 'en',
      requestId: 12,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 12,
            result: {
              description: 'Buy or wait advice',
              messages: [
                {
                  role: 'user',
                  content: { type: 'text', text: 'Check rating.' },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(
      sentBody,
      JSON.parse(
        JSON.stringify(
          buildMcpPromptGetRequest(
            'advise-buy-or-wait',
            { slug: 'apple-iphone-16-pro-max-256gb', locale: 'en' },
            12
          )
        )
      )
    );
  });

  it('serializePromptCompletionContextKey is key-order independent, collision-free, and tracks context changes', () => {
    const nullProtoA: Record<string, string> = Object.create(null) as Record<
      string,
      string
    >;
    nullProtoA.locale = 'vi';
    nullProtoA.category = 'smartphones';

    const nullProtoB: Record<string, string> = Object.create(null) as Record<
      string,
      string
    >;
    nullProtoB.category = 'smartphones';
    nullProtoB.locale = 'vi';

    const keyA = serializePromptCompletionContextKey(nullProtoA);
    const keyB = serializePromptCompletionContextKey(nullProtoB);
    assert.equal(keyA, keyB);

    const keyEn = serializePromptCompletionContextKey({
      locale: 'en',
      category: 'smartphones',
    });
    assert.notEqual(keyA, keyEn);

    const keyOtherCat = serializePromptCompletionContextKey({
      locale: 'vi',
      category: 'laptops',
    });
    assert.notEqual(keyA, keyOtherCat);

    // No delimiter collision between keys and values
    const collisionA = serializePromptCompletionContextKey({
      a: 'b=c',
    });
    const collisionB = serializePromptCompletionContextKey({
      'a=b': 'c',
    });
    assert.notEqual(collisionA, collisionB);
  });

  it('enforces surrogate-safe UTF-16 length caps matching server completion/complete limits', async () => {
    // Place a 2-code-unit astral character (emoji) right across the UTF-16 boundary
    const prefix = 'a'.repeat(MCP_COMPLETION_MAX_QUERY_LENGTH - 1);
    const emoji = '\u{1F4F1}'; // mobile phone emoji (UTF-16 length 2, code points 1)
    const boundaryInput = `${prefix}${emoji}extra`;

    const req = buildMcpCompleteRequest({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: boundaryInput,
      contextArgs: {
        locale: 'en',
        note: `${prefix}${emoji}\u{1F680}`,
      },
      requestId: 3,
    });
    assert.ok(req);
    const params = req.params as {
      argument: { value: string };
      context: { arguments: Record<string, string> };
    };
    const truncatedValue = params.argument.value;
    assert.ok(truncatedValue.length <= MCP_COMPLETION_MAX_QUERY_LENGTH);
    assert.equal(truncatedValue.length, MCP_COMPLETION_MAX_QUERY_LENGTH - 1);
    assert.equal(truncatedValue, prefix);
    assert.equal(LONE_SURROGATE_RE.test(truncatedValue), false);

    const truncatedContextNote = params.context.arguments.note!;
    assert.ok(truncatedContextNote.length <= MCP_COMPLETION_MAX_QUERY_LENGTH);
    assert.equal(
      truncatedContextNote.length,
      MCP_COMPLETION_MAX_QUERY_LENGTH - 1
    );
    assert.equal(truncatedContextNote, prefix);
    assert.equal(LONE_SURROGATE_RE.test(truncatedContextNote), false);

    // All-emoji string fits strictly within the UTF-16 cap without splitting pairs
    const maxWholeEmojis = Math.floor(MCP_COMPLETION_MAX_QUERY_LENGTH / 2);
    const allEmoji = emoji.repeat(MCP_COMPLETION_MAX_QUERY_LENGTH + 5);
    const allEmojiReq = buildMcpCompleteRequest({
      ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
      argumentName: 'slug',
      value: allEmoji,
      contextArgs: {
        locale: 'en',
        note: allEmoji,
      },
      requestId: 4,
    });
    assert.ok(allEmojiReq);
    const allEmojiParams = allEmojiReq.params as {
      argument: { value: string };
      context: { arguments: Record<string, string> };
    };
    const allEmojiValue = allEmojiParams.argument.value;
    assert.ok(allEmojiValue.length <= MCP_COMPLETION_MAX_QUERY_LENGTH);
    assert.equal(allEmojiValue.length, maxWholeEmojis * 2);
    assert.equal(LONE_SURROGATE_RE.test(allEmojiValue), false);
    assert.equal(allEmojiValue, emoji.repeat(maxWholeEmojis));

    const allEmojiContext = allEmojiParams.context.arguments.note!;
    assert.ok(allEmojiContext.length <= MCP_COMPLETION_MAX_QUERY_LENGTH);
    assert.equal(allEmojiContext, emoji.repeat(maxWholeEmojis));
    assert.equal(LONE_SURROGATE_RE.test(allEmojiContext), false);

    // Odd-offset emoji string drops trailing high surrogate cleanly
    const oddEmoji = sanitizeCompletionQueryValue(`a${allEmoji}`);
    assert.equal(oddEmoji.length, MCP_COMPLETION_MAX_QUERY_LENGTH - 1);
    assert.equal(LONE_SURROGATE_RE.test(oddEmoji), false);
    assert.equal(
      oddEmoji,
      `a${emoji.repeat(Math.floor((MCP_COMPLETION_MAX_QUERY_LENGTH - 1) / 2))}`
    );

    // Trailing space exposed by dropping a boundary surrogate is trimmed
    const spacedPrefix = 'a'.repeat(MCP_COMPLETION_MAX_QUERY_LENGTH - 2);
    assert.equal(
      sanitizeCompletionQueryValue(`${spacedPrefix} ${emoji}extra`),
      spacedPrefix
    );

    // Verify server acceptance for default 128 cap and explicit 160 / 200 caps
    const stubReaders = {
      getCachedMasterProducts: async () => [],
    };
    assert.ok(
      MCP_COMPLETION_MAX_QUERY_LENGTH <= MAX_MCP_COMPLETION_VALUE_LENGTH
    );
    assert.ok(
      MAX_MCP_COMPLETION_VALUE_LENGTH <= MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH
    );

    const serverDefaultOutcome = await resolveMcpCompletion(
      allEmojiReq.params,
      stubReaders
    );
    assert.equal(serverDefaultOutcome.kind, 'ok');

    const capped160 = sanitizeCompletionQueryValue(
      `${'b'.repeat(MAX_MCP_COMPLETION_VALUE_LENGTH - 1)}${emoji}extra`,
      MAX_MCP_COMPLETION_VALUE_LENGTH
    );
    assert.ok(capped160.length <= MAX_MCP_COMPLETION_VALUE_LENGTH);
    assert.equal(capped160.length, MAX_MCP_COMPLETION_VALUE_LENGTH - 1);
    assert.equal(LONE_SURROGATE_RE.test(capped160), false);

    const capped160AllEmoji = sanitizeCompletionQueryValue(
      emoji.repeat(MAX_MCP_COMPLETION_VALUE_LENGTH),
      MAX_MCP_COMPLETION_VALUE_LENGTH
    );
    assert.equal(capped160AllEmoji.length, MAX_MCP_COMPLETION_VALUE_LENGTH);
    assert.equal(LONE_SURROGATE_RE.test(capped160AllEmoji), false);

    const server160Outcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/prompt', name: 'advise-buy-or-wait' },
        argument: { name: 'slug', value: capped160AllEmoji },
        context: { arguments: { locale: 'en', note: capped160 } },
      },
      stubReaders
    );
    assert.equal(server160Outcome.kind, 'ok');

    const capped200 = sanitizeCompletionQueryValue(
      `${'c'.repeat(MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH - 1)}${emoji}extra`,
      MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH
    );
    assert.ok(capped200.length <= MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH);
    assert.equal(capped200.length, MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH - 1);
    assert.equal(LONE_SURROGATE_RE.test(capped200), false);

    const capped200AllEmoji = sanitizeCompletionQueryValue(
      emoji.repeat(MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH),
      MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH
    );
    assert.equal(
      capped200AllEmoji.length,
      MAX_MCP_COMPLETION_COMPARE_LIST_LENGTH
    );
    assert.equal(LONE_SURROGATE_RE.test(capped200AllEmoji), false);

    const server200Outcome = await resolveMcpCompletion(
      {
        ref: { type: 'ref/prompt', name: 'compare-products' },
        argument: { name: 'query_or_slugs', value: capped200AllEmoji },
        context: { arguments: { locale: 'en', note: capped200AllEmoji } },
      },
      stubReaders
    );
    assert.equal(server200Outcome.kind, 'ok');
  });

  it('wires context-key invalidation and executable prompt arg filtering in McpPlaygroundClient', () => {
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
      /serializePromptCompletionContextKey\(promptCompletionContextArgs\)/
    );
    assert.match(
      clientSrc,
      /prevPromptCompletionContextKeyRef\.current === null/
    );
    assert.match(
      clientSrc,
      /prevPromptCompletionContextKeyRef\.current ===\s*promptCompletionContextKey/
    );
    assert.match(
      clientSrc,
      /useEffect\(\(\) => \{[\s\S]*?prevPromptCompletionContextKeyRef\.current = promptCompletionContextKey;[\s\S]*?promptCompleteAbortRef\.current\?\.abort\(\);[\s\S]*?promptCompleteSeqRef\.current \+= 1;[\s\S]*?setPromptCompleteLoading\(false\);[\s\S]*?setPromptCompleteResult\(null\);[\s\S]*?\}, \[promptCompletionContextKey\]\);/
    );

    const execMatches = clientSrc.match(
      /buildExecutablePromptArgs\(\s*(?:parsedPromptArgsPreview|parsed)\.args,\s*selectedPrompt,\s*locale\s*\)/g
    );
    assert.equal(
      execMatches?.length,
      2,
      'buildExecutablePromptArgs must be used for both prompts/get cURL preview and live executeRunPrompt'
    );
    assert.match(clientSrc, /args:\s*executableArgs/);
    assert.match(configSrc, /sliceUtf16Safe\(cleaned, maxUtf16Len\)\.trim\(\)/);

    for (const src of [clientSrc, configSrc]) {
      assert.equal(DASH_RE.test(src), false);
      assert.equal(TEN_POINT_RE.test(src), false);
    }
  });
});
