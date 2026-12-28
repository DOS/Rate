import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import ApiPlaygroundClient, {
  acceptExecutedPlaygroundResponseState,
  buildPlaygroundShareUrl,
  buildPlaygroundSnippets,
  createInitialPlaygroundResponseState,
  executePlaygroundRequest,
  findMatchingPlaygroundPreset,
  parsePlaygroundUrlState,
  type ApiPresetEndpoint,
} from '@/components/developers/ApiPlaygroundClient';
import {
  parseAiDigestCategoryStrict,
  parseAiDigestFormatStrict,
  parseAiDigestLimitStrict,
  parseAiDigestLocaleStrict,
} from '@/lib/ai-digest';
import {
  DEVELOPERS_CLIENT_KEYS,
  pickClientMessages,
} from '@/lib/client-messages';
import { normalizeGtinQuery } from '@/lib/product-origin-profile';
import { MCP_TOOL_DEFINITIONS } from '@/server/rate/mcp';
import {
  validateIntentMatchRequest,
  validateIntentParseRequest,
} from '@/server/rate/shopping-intent';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../..');

const catalogs = Object.fromEntries(
  (['vi', 'en'] as const).map((locale) => [
    locale,
    JSON.parse(
      fs.readFileSync(path.join(webRoot, `locales/${locale}.json`), 'utf8')
    ) as Record<string, unknown>,
  ])
);

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const HTML_ENTITY_MAP: Record<string, string> = {
  '&quot;': '"',
  '&#x27;': "'",
  '&#39;': "'",
  '&apos;': "'",
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
};

function decodeHtmlEntities(html: string): string {
  return html.replace(
    /&(?:quot|#x27|#39|apos|lt|gt|amp);/g,
    (entity) => HTML_ENTITY_MAP[entity] ?? entity
  );
}

function stripMarkupTags(value: string): string {
  return value.replace(/<[^>]*>/g, ' ');
}

function getPressedPresetLabels(html: string): string[] {
  const groupMatch = html.match(
    /<div\b[^>]*\brole="group"[^>]*\baria-labelledby="[^"]*-presets"[^>]*>([\s\S]*?)<\/div>/
  );
  assert.ok(groupMatch, 'expected presets role="group"');
  const buttons = [
    ...groupMatch[1]!.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g),
  ];
  const pressed: string[] = [];
  for (const [, attrs, inner] of buttons) {
    if (/\baria-pressed="true"/.test(attrs!)) {
      pressed.push(
        decodeHtmlEntities(stripMarkupTags(inner!)).replace(/\s+/g, ' ').trim()
      );
    }
  }
  return pressed;
}

const MCP_TOOLS_BODY = JSON.stringify(
  { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  null,
  2
);
const MCP_DIGEST_BODY = JSON.stringify(
  {
    jsonrpc: '2.0',
    id: 2,
    method: 'resources/read',
    params: { uri: 'rate://digest/deals' },
  },
  null,
  2
);
const INTENT_PARSE_BODY = JSON.stringify(
  {
    query: 'điện thoại Samsung dưới 20tr RAM 8GB pin trâu cửa hàng uy tín',
    locale: 'vi',
  },
  null,
  2
);
const INTENT_MATCH_BODY = JSON.stringify(
  {
    criteria: {
      categorySlug: 'smartphones',
      maxPriceVnd: 25000000,
      minRamGb: 8,
      trustedMerchantsOnly: true,
      genuineDealsOnly: true,
    },
    locale: 'vi',
    limit: 5,
  },
  null,
  2
);

const WAVE195_PRESETS: readonly ApiPresetEndpoint[] = [
  {
    id: 'mcp-tools-list',
    method: 'POST',
    title: 'MCP tools list',
    path: '/api/mcp',
    description: 'Tools list',
    defaultBody: MCP_TOOLS_BODY,
  },
  {
    id: 'buy-or-wait',
    method: 'GET',
    title: 'Buy or wait',
    path: '/api/v1/rate/buy-or-wait?slug=apple-iphone-16-128gb&locale=vi',
    description: 'Buy or wait',
  },
  {
    id: 'ai-digest-json',
    method: 'GET',
    title: 'AI digest JSON',
    path: '/api/v1/rate/ai-digest?format=json&limit=5&locale=vi',
    description: 'AI digest JSON',
  },
  {
    id: 'ai-digest-markdown',
    method: 'GET',
    title: 'AI digest Markdown',
    path: '/api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5&locale=en',
    description: 'AI digest Markdown',
  },
  {
    id: 'intent-parse',
    method: 'POST',
    title: 'Intent parse',
    path: '/api/v1/rate/watchlist/intent-parse',
    description: 'Intent parse',
    defaultBody: INTENT_PARSE_BODY,
  },
  {
    id: 'intent-match',
    method: 'POST',
    title: 'Intent match',
    path: '/api/v1/rate/watchlist/intent-match',
    description: 'Intent match',
    defaultBody: INTENT_MATCH_BODY,
  },
  {
    id: 'origin-lookup',
    method: 'GET',
    title: 'Origin lookup',
    path: '/api/v1/rate/origin-lookup?code=8934563138165',
    description: 'Origin lookup',
  },
  {
    id: 'mcp-resources-read',
    method: 'POST',
    title: 'MCP deal digest resource',
    path: '/api/mcp',
    description: 'MCP deal digest resource',
    defaultBody: MCP_DIGEST_BODY,
  },
];

describe('ApiPlaygroundClient Wave 195 AI/agent presets and 21-tool copy (#6042)', () => {
  test('pgPreset17Desc matches live MCP_TOOL_DEFINITIONS count (21) with zero stale 14 references', () => {
    const liveToolCount = MCP_TOOL_DEFINITIONS.length;
    assert.equal(liveToolCount, 21);

    for (const locale of ['vi', 'en'] as const) {
      const dev = catalogs[locale]!.developers as Record<string, string>;
      const desc = dev.pgPreset17Desc ?? '';
      assert.ok(
        desc.includes(`${liveToolCount} `),
        `${locale}.developers.pgPreset17Desc must advertise ${liveToolCount} tools`
      );
      assert.equal(
        /\b14\b/.test(desc),
        false,
        `${locale}.developers.pgPreset17Desc must not mention stale 14 tools`
      );
    }
  });

  test('all pgPreset18..pgPreset24 keys are registered in client-messages.ts, symmetric, ASCII hyphen only, and zero /10', () => {
    for (let i = 18; i <= 24; i++) {
      for (const suffix of ['Title', 'Desc'] as const) {
        const key = `pgPreset${i}${suffix}`;
        assert.ok(
          DEVELOPERS_CLIENT_KEYS.has(key),
          `client-messages.ts must register developers.${key}`
        );
        const viVal = (catalogs.vi!.developers as Record<string, string>)[key];
        const enVal = (catalogs.en!.developers as Record<string, string>)[key];
        assert.ok(
          typeof viVal === 'string' && viVal.trim().length > 0,
          `vi.developers.${key} must be non-empty`
        );
        assert.ok(
          typeof enVal === 'string' && enVal.trim().length > 0,
          `en.developers.${key} must be non-empty`
        );
        assert.notEqual(viVal, enVal, `vi.developers.${key} must be localized`);
        for (const [loc, val] of [
          ['vi', viVal],
          ['en', enVal],
        ] as const) {
          assert.equal(
            /[\u2013\u2014]/.test(val),
            false,
            `${loc}.developers.${key} must contain zero em/en-dashes`
          );
          assert.equal(
            /\/10\b|thang 10|10 scale/i.test(val),
            false,
            `${loc}.developers.${key} must not reference 10-point scores`
          );
        }
      }
    }
  });

  test('disambiguates shared POST /api/mcp presets by canonical JSON body and round-trips URL state', () => {
    // Minified & reordered keys still match the right preset.
    assert.equal(
      findMatchingPlaygroundPreset(
        WAVE195_PRESETS,
        'POST',
        '/api/mcp',
        '{"params":{"uri":"rate://digest/deals"},"method":"resources/read","id":2,"jsonrpc":"2.0"}'
      )?.id,
      'mcp-resources-read'
    );
    assert.equal(
      findMatchingPlaygroundPreset(
        WAVE195_PRESETS,
        'POST',
        '/api/mcp',
        '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
      )?.id,
      'mcp-tools-list'
    );
    // Unrecognized body on shared POST /api/mcp returns null instead of falsely matching tools/list.
    assert.equal(
      findMatchingPlaygroundPreset(
        WAVE195_PRESETS,
        'POST',
        '/api/mcp',
        '{"jsonrpc":"2.0","id":9,"method":"prompts/list","params":{}}'
      ),
      null
    );
    // Empty body on shared POST /api/mcp returns null.
    assert.equal(
      findMatchingPlaygroundPreset(WAVE195_PRESETS, 'POST', '/api/mcp', ''),
      null
    );
    // Omitted body preserves backward-compatible fallback to first match.
    assert.equal(
      findMatchingPlaygroundPreset(WAVE195_PRESETS, 'POST', '/api/mcp')?.id,
      'mcp-tools-list'
    );

    // Share URL and URL hydration preserve mcp-resources-read without overwriting with mcp-tools-list.
    const digestShareUrl = buildPlaygroundShareUrl({
      baseUrl: 'https://rate.vn/vi/developers',
      method: 'POST',
      customPath: '/api/mcp',
      requestBody: MCP_DIGEST_BODY,
      snippetMode: 'python',
      presets: WAVE195_PRESETS,
      hash: '#playground',
    });
    assert.equal(
      digestShareUrl,
      'https://rate.vn/vi/developers?preset=mcp-resources-read&lang=python#playground'
    );
    assert.deepEqual(
      parsePlaygroundUrlState(new URL(digestShareUrl).search, WAVE195_PRESETS),
      {
        presetId: 'mcp-resources-read',
        method: 'POST',
        path: '/api/mcp',
        body: MCP_DIGEST_BODY,
        snippetMode: 'python',
      }
    );
    // Response download slug tracks body-matched preset.
    assert.equal(
      createInitialPlaygroundResponseState(
        WAVE195_PRESETS,
        'POST',
        '/api/mcp',
        MCP_DIGEST_BODY
      ).responseDownloadSlug,
      'mcp-resources-read'
    );

    // Custom/unmatched body on shared POST /api/mcp emits body=custom and reloads
    // cleanly without silently substituting tools/list.
    const customMcpShareUrl = buildPlaygroundShareUrl({
      baseUrl: 'https://rate.vn/vi/developers',
      method: 'POST',
      customPath: '/api/mcp',
      requestBody: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'prompts/list',
        params: {},
      }),
      snippetMode: 'curl',
      presets: WAVE195_PRESETS,
      hash: '#playground',
    });
    assert.equal(
      customMcpShareUrl,
      'https://rate.vn/vi/developers?method=POST&path=%2Fapi%2Fmcp&body=custom#playground'
    );
    assert.deepEqual(
      parsePlaygroundUrlState(
        new URL(customMcpShareUrl).search,
        WAVE195_PRESETS
      ),
      {
        presetId: null,
        method: 'POST',
        path: '/api/mcp',
        body: '',
        snippetMode: 'curl',
      }
    );
  });

  test('new preset payloads pass live endpoint validators and generate valid curl/fetch/python snippets', () => {
    // ai-digest query validation (omitting category defaults to 'all').
    const digestJsonUrl = new URL(
      WAVE195_PRESETS.find((p) => p.id === 'ai-digest-json')!.path,
      'https://rate.vn'
    );
    assert.equal(
      parseAiDigestFormatStrict(
        digestJsonUrl.searchParams.get('format') ?? undefined
      ),
      'json'
    );
    assert.equal(
      parseAiDigestLocaleStrict(
        digestJsonUrl.searchParams.get('locale') ?? undefined
      ),
      'vi'
    );
    assert.deepEqual(
      parseAiDigestCategoryStrict(
        digestJsonUrl.searchParams.get('category') ?? undefined
      ),
      { ok: true, value: 'all' }
    );
    assert.equal(
      parseAiDigestLimitStrict(
        digestJsonUrl.searchParams.get('limit') ?? undefined
      ),
      5
    );

    const digestMdUrl = new URL(
      WAVE195_PRESETS.find((p) => p.id === 'ai-digest-markdown')!.path,
      'https://rate.vn'
    );
    assert.equal(
      parseAiDigestFormatStrict(
        digestMdUrl.searchParams.get('format') ?? undefined
      ),
      'markdown'
    );
    assert.equal(
      parseAiDigestLocaleStrict(
        digestMdUrl.searchParams.get('locale') ?? undefined
      ),
      'en'
    );
    assert.deepEqual(
      parseAiDigestCategoryStrict(
        digestMdUrl.searchParams.get('category') ?? undefined
      ),
      { ok: true, value: 'smartphones' }
    );

    // origin-lookup GTIN check digit validation.
    const originUrl = new URL(
      WAVE195_PRESETS.find((p) => p.id === 'origin-lookup')!.path,
      'https://rate.vn'
    );
    const gtinResult = normalizeGtinQuery(
      originUrl.searchParams.get('code') ?? ''
    );
    assert.equal(gtinResult.ok, true);
    if (gtinResult.ok) {
      assert.equal(gtinResult.normalized, '8934563138165');
      assert.equal(gtinResult.kind, 'ean13');
    }

    // intent-parse and intent-match request body validators.
    assert.doesNotThrow(() =>
      validateIntentParseRequest(JSON.parse(INTENT_PARSE_BODY))
    );
    assert.doesNotThrow(() =>
      validateIntentMatchRequest(JSON.parse(INTENT_MATCH_BODY))
    );

    // Snippet syntax & content checks for every Wave 195 preset.
    for (const preset of WAVE195_PRESETS) {
      const snippets = buildPlaygroundSnippets({
        method: preset.method,
        customPath: preset.path,
        requestBody: preset.defaultBody ?? '',
      });
      assert.doesNotThrow(() => {
        new vm.Script(`(async () => {\n${snippets.fetchSnippet}\n});`);
      }, `fetch snippet must parse cleanly for ${preset.id}`);
      assert.ok(
        snippets.curlSnippet.includes(`curl -X ${preset.method}`),
        `curl snippet must include method for ${preset.id}`
      );
      assert.ok(
        snippets.pythonSnippet.includes(
          preset.method === 'POST' ? 'requests.post(' : 'requests.get('
        ),
        `python snippet must use matching requests helper for ${preset.id}`
      );
      if (preset.method === 'POST') {
        assert.ok(
          snippets.curlSnippet.includes("--data-raw '"),
          `POST curl snippet must use --data-raw for ${preset.id}`
        );
      }
      if (preset.id === 'ai-digest-markdown') {
        assert.ok(
          snippets.curlSnippet.includes('Accept: text/markdown'),
          'ai-digest-markdown curl snippet must request text/markdown'
        );
        assert.ok(
          snippets.fetchSnippet.includes('await res.text()') &&
            !snippets.fetchSnippet.includes('.json()'),
          'ai-digest-markdown fetch snippet must read res.text() without .json()'
        );
        assert.ok(
          snippets.pythonSnippet.includes('res.text') &&
            !snippets.pythonSnippet.includes('.json()'),
          'ai-digest-markdown python snippet must read res.text without .json()'
        );
      }
    }
  });

  test('executePlaygroundRequest preserves text/markdown media type and textarea edits mark history mutation', async () => {
    const mdSample = '# Rate AI Market Digest\n\n- Verified deals ready\n';
    let seenAccept: string | null = null;
    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath:
        '/api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5&locale=en',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      fetchImpl: async (_input, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        seenAccept = headers?.Accept ?? null;
        return new Response(mdSample, {
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        });
      },
    });
    assert.equal(seenAccept, 'text/markdown');
    assert.equal(outcome.statusCode, 200);
    assert.equal(outcome.responseMediaType, 'text/markdown');
    assert.equal(outcome.responseJson, mdSample);

    const accepted = acceptExecutedPlaygroundResponseState(
      WAVE195_PRESETS,
      'GET',
      '/api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5&locale=en',
      outcome
    );
    assert.equal(accepted.responseDownloadSlug, 'ai-digest-markdown');
    assert.equal(accepted.responseMediaType, 'text/markdown');

    const playgroundSrc = fs.readFileSync(
      path.join(webRoot, 'src/components/developers/ApiPlaygroundClient.tsx'),
      'utf8'
    );
    assert.match(
      playgroundSrc,
      /onChange=\{\(e\) => \{\s*hasUserMutatedRef\.current = true;\s*setRequestBody\(sanitizePlaygroundRequestBody\(e\.target\.value\)\);\s*\}\}/,
      'request body textarea onChange must mark hasUserMutatedRef.current = true'
    );
    assert.match(
      playgroundSrc,
      /a\.download = isMarkdown\s*\?\s*`rate-api-\$\{responseDownloadSlug\}\.md`\s*:\s*`rate-api-\$\{responseDownloadSlug\}\.json`;/,
      'download handler must save Markdown responses with .md extension'
    );
  });

  test('SSR renders exact pressed pill and description for every Wave 195 preset across vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const dev = catalogs[locale]!.developers as Record<string, string>;
      const scoped = {
        ...pickClientMessages(catalogs[locale]!),
        developers: dev,
      };

      const cases: Array<{
        num: number;
        method: 'GET' | 'POST';
        path: string;
        body?: string;
      }> = [
        {
          num: 18,
          method: 'GET',
          path: '/api/v1/rate/buy-or-wait?slug=apple-iphone-16-128gb&locale=vi',
        },
        {
          num: 19,
          method: 'GET',
          path: '/api/v1/rate/ai-digest?format=json&limit=5&locale=vi',
        },
        {
          num: 20,
          method: 'GET',
          path: '/api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5&locale=en',
        },
        {
          num: 21,
          method: 'POST',
          path: '/api/v1/rate/watchlist/intent-parse',
          body: INTENT_PARSE_BODY,
        },
        {
          num: 22,
          method: 'POST',
          path: '/api/v1/rate/watchlist/intent-match',
          body: INTENT_MATCH_BODY,
        },
        {
          num: 23,
          method: 'GET',
          path: '/api/v1/rate/origin-lookup?code=8934563138165',
        },
        {
          num: 24,
          method: 'POST',
          path: '/api/mcp',
          body: MCP_DIGEST_BODY,
        },
      ];

      for (const c of cases) {
        const html = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            { locale, messages: scoped, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(ApiPlaygroundClient, {
              initialMethod: c.method,
              initialPath: c.path,
              initialBody: c.body,
            })
          )
        );
        const expectedLabel = `${c.method} ${dev[`pgPreset${c.num}Title`]}`
          .replace(/\s+/g, ' ')
          .trim();
        assert.deepEqual(
          getPressedPresetLabels(html),
          [expectedLabel],
          `${locale}: preset ${c.num} must be the sole pressed pill`
        );
        assert.ok(
          html.includes(dev[`pgPreset${c.num}Desc`]!),
          `${locale}: preset ${c.num} must render pgPreset${c.num}Desc`
        );
      }

      // Unrecognized POST /api/mcp body leaves 0 preset pills pressed.
      const customMcpHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: scoped, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(ApiPlaygroundClient, {
            initialMethod: 'POST',
            initialPath: '/api/mcp',
            initialBody: JSON.stringify({
              jsonrpc: '2.0',
              id: 99,
              method: 'prompts/list',
              params: {},
            }),
          })
        )
      );
      assert.deepEqual(
        getPressedPresetLabels(customMcpHtml),
        [],
        `${locale}: unrecognized POST /api/mcp body clears pressed preset pills`
      );
    }
  });
});
