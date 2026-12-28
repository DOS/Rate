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
  DEVELOPERS_CLIENT_KEYS,
  pickClientMessages,
} from '@/lib/client-messages';
import {
  MCP_RESOURCE_TEMPLATE_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
} from '@/server/rate/mcp';
import { resolveMcpCompletion } from '@/server/rate/mcp-completions';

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

const playgroundSrc = fs.readFileSync(
  path.join(webRoot, 'src/components/developers/ApiPlaygroundClient.tsx'),
  'utf8'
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

const MCP_COMPLETION_BODY = JSON.stringify(
  {
    jsonrpc: '2.0',
    id: 3,
    method: 'completion/complete',
    params: {
      ref: {
        type: 'ref/resource',
        uri: 'rate://digest/deals/{category}',
      },
      argument: {
        name: 'category',
        value: 'smart',
      },
    },
  },
  null,
  2
);

const SHARED_MCP_PRESETS: readonly ApiPresetEndpoint[] = [
  {
    id: 'mcp-tools-list',
    method: 'POST',
    title: 'MCP tools list',
    path: '/api/mcp',
    description: 'Tools list',
    defaultBody: MCP_TOOLS_BODY,
  },
  {
    id: 'mcp-resources-read',
    method: 'POST',
    title: 'MCP deal digest resource',
    path: '/api/mcp',
    description: 'Deal digest resource',
    defaultBody: MCP_DIGEST_BODY,
  },
  {
    id: 'mcp-completion-complete',
    method: 'POST',
    title: 'MCP autocomplete',
    path: '/api/mcp',
    description: 'Completion suggestions',
    defaultBody: MCP_COMPLETION_BODY,
  },
];

describe('ApiPlaygroundClient Wave 197 completion/complete preset, Markdown controls & 21-tool/8-template copy (#6073)', () => {
  test('ep20Summary and commercialFreePoint1 match live MCP counts (21 tools, 8 templates)', () => {
    const liveTools = MCP_TOOL_DEFINITIONS.length;
    const liveTemplates = MCP_RESOURCE_TEMPLATE_DEFINITIONS.length;
    assert.equal(liveTools, 21);
    assert.equal(liveTemplates, 8);

    for (const locale of ['vi', 'en'] as const) {
      const dev = catalogs[locale]!.developers as Record<string, string>;
      const ep20 = dev.ep20Summary ?? '';
      const commercial1 = dev.commercialFreePoint1 ?? '';

      assert.ok(
        ep20.includes(`${liveTools} `),
        `${locale}.developers.ep20Summary must advertise ${liveTools} tools`
      );
      assert.ok(
        ep20.includes(`${liveTemplates} `),
        `${locale}.developers.ep20Summary must advertise ${liveTemplates} dynamic resource templates`
      );
      assert.equal(
        /\b7\b/.test(ep20),
        false,
        `${locale}.developers.ep20Summary must not reference stale 7 templates`
      );

      assert.ok(
        commercial1.includes(`${liveTools} `),
        `${locale}.developers.commercialFreePoint1 must advertise ${liveTools} tools`
      );
      assert.equal(
        /\b18\b/.test(commercial1),
        false,
        `${locale}.developers.commercialFreePoint1 must not reference stale 18 tools`
      );
    }
  });

  test('new Wave 197 keys are registered in DEVELOPERS_CLIENT_KEYS, symmetric, ASCII hyphen only, and zero /10', () => {
    const wave197Keys = [
      'pgPreset25Title',
      'pgPreset25Desc',
      'pgCopyMarkdownBtn',
      'pgCopyMarkdownDone',
      'pgDownloadMarkdownBtn',
    ] as const;

    for (const key of wave197Keys) {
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
  });

  test('mcp-completion-complete preset resolves via live engine, round-trips URL state, and builds valid snippets', async () => {
    const parsedBody = JSON.parse(MCP_COMPLETION_BODY) as {
      jsonrpc: string;
      id: number;
      method: string;
      params: unknown;
    };
    assert.equal(parsedBody.jsonrpc, '2.0');
    assert.equal(parsedBody.method, 'completion/complete');

    const outcome = await resolveMcpCompletion(parsedBody.params);
    assert.equal(outcome.kind, 'ok');
    if (outcome.kind === 'ok') {
      assert.deepEqual(outcome.result.completion.values, [
        'smartphones',
        'smartwatches',
      ]);
      assert.equal(outcome.result.completion.total, 2);
      assert.equal(outcome.result.completion.hasMore, false);
    }

    // Disambiguates shared POST /api/mcp even when keys are minified and reordered.
    assert.equal(
      findMatchingPlaygroundPreset(
        SHARED_MCP_PRESETS,
        'POST',
        '/api/mcp',
        '{"params":{"argument":{"value":"smart","name":"category"},"ref":{"uri":"rate://digest/deals/{category}","type":"ref/resource"}},"method":"completion/complete","id":3,"jsonrpc":"2.0"}'
      )?.id,
      'mcp-completion-complete'
    );

    const shareUrl = buildPlaygroundShareUrl({
      baseUrl: 'https://rate.vn/vi/developers',
      method: 'POST',
      customPath: '/api/mcp',
      requestBody: MCP_COMPLETION_BODY,
      snippetMode: 'fetch',
      presets: SHARED_MCP_PRESETS,
      hash: '#playground',
    });
    assert.equal(
      shareUrl,
      'https://rate.vn/vi/developers?preset=mcp-completion-complete&lang=fetch#playground'
    );
    assert.deepEqual(
      parsePlaygroundUrlState(new URL(shareUrl).search, SHARED_MCP_PRESETS),
      {
        presetId: 'mcp-completion-complete',
        method: 'POST',
        path: '/api/mcp',
        body: MCP_COMPLETION_BODY,
        snippetMode: 'fetch',
      }
    );
    assert.equal(
      createInitialPlaygroundResponseState(
        SHARED_MCP_PRESETS,
        'POST',
        '/api/mcp',
        MCP_COMPLETION_BODY
      ).responseDownloadSlug,
      'mcp-completion-complete'
    );

    const snippets = buildPlaygroundSnippets({
      method: 'POST',
      customPath: '/api/mcp',
      requestBody: MCP_COMPLETION_BODY,
    });
    assert.ok(
      snippets.curlSnippet.includes('curl -X POST') &&
        snippets.curlSnippet.includes("--data-raw '") &&
        snippets.curlSnippet.includes('completion/complete'),
      'curl snippet must send completion/complete JSON-RPC payload with --data-raw'
    );
    assert.doesNotThrow(() => {
      new vm.Script(`(async () => {\n${snippets.fetchSnippet}\n});`);
    }, 'fetch snippet must parse cleanly');
    assert.ok(
      snippets.fetchSnippet.includes('"completion/complete"'),
      'fetch snippet must include completion/complete'
    );
    assert.ok(
      snippets.pythonSnippet.includes('requests.post(') &&
        snippets.pythonSnippet.includes('"method": "completion/complete"'),
      'python snippet must use requests.post with completion/complete'
    );
  });

  test('response controls and liveAnnouncement dynamically switch between Markdown and JSON', async () => {
    const mdSample = '# Digest\n\n- Deal ready\n';
    const mdOutcome = await executePlaygroundRequest({
      method: 'GET',
      customPath:
        '/api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5&locale=en',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      fetchImpl: async () =>
        new Response(mdSample, {
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        }),
    });
    assert.equal(mdOutcome.responseMediaType, 'text/markdown');

    const jsonOutcome = await executePlaygroundRequest({
      method: 'POST',
      customPath: '/api/mcp',
      requestBody: MCP_COMPLETION_BODY,
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      fetchImpl: async () =>
        new Response('{"jsonrpc":"2.0","id":3,"result":{}}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.equal(jsonOutcome.responseMediaType, 'application/json');

    const acceptedMd = acceptExecutedPlaygroundResponseState(
      SHARED_MCP_PRESETS,
      'GET',
      '/api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5&locale=en',
      mdOutcome
    );
    assert.equal(acceptedMd.responseMediaType, 'text/markdown');

    const acceptedJson = acceptExecutedPlaygroundResponseState(
      SHARED_MCP_PRESETS,
      'POST',
      '/api/mcp',
      jsonOutcome
    );
    assert.equal(acceptedJson.responseMediaType, 'application/json');

    // Verify dynamic switching logic in ApiPlaygroundClient source.
    assert.match(
      playgroundSrc,
      /const isMarkdownResponse = responseMediaType === 'text\/markdown';/,
      'component must derive isMarkdownResponse from responseMediaType'
    );
    assert.match(
      playgroundSrc,
      /const copyResponseId = displayedResponseId;\s*const copyIsMarkdown = isMarkdownResponse;/,
      'handleCopyResponseJson must snapshot rendered displayedResponseId and media type before async clipboard write'
    );
    assert.match(
      playgroundSrc,
      /copyIsMarkdown \? t\('pgCopyMarkdownDone'\) : t\('pgCopyJsonDone'\)/,
      'liveAnnouncement must announce Markdown copy completion for Markdown responses'
    );
    assert.match(
      playgroundSrc,
      /copiedResponse\s*\?\s*isMarkdownResponse\s*\?\s*t\('pgCopyMarkdownDone'\)\s*:\s*t\('pgCopyJsonDone'\)\s*:\s*isMarkdownResponse\s*\?\s*t\('pgCopyMarkdownBtn'\)\s*:\s*t\('pgCopyJsonBtn'\)/,
      'Copy button label must switch dynamically between Markdown and JSON'
    );
    assert.match(
      playgroundSrc,
      /isMarkdownResponse\s*\?\s*t\('pgDownloadMarkdownBtn'\)\s*:\s*t\('pgDownloadJsonBtn'\)/,
      'Download button label must switch dynamically between Markdown and JSON'
    );
  });

  test('SSR renders mcp-completion-complete preset pill and JSON default labels across vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const dev = catalogs[locale]!.developers as Record<string, string>;
      const scoped = {
        ...pickClientMessages(catalogs[locale]!),
        developers: dev,
      };
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: scoped, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(ApiPlaygroundClient, {
            initialMethod: 'POST',
            initialPath: '/api/mcp',
            initialBody: MCP_COMPLETION_BODY,
          })
        )
      );

      const expectedLabel = `POST ${dev.pgPreset25Title}`
        .replace(/\s+/g, ' ')
        .trim();
      assert.deepEqual(
        getPressedPresetLabels(html),
        [expectedLabel],
        `${locale}: mcp-completion-complete must be the sole pressed pill`
      );
      assert.ok(
        decodeHtmlEntities(html).includes(dev.pgPreset25Desc!),
        `${locale}: must render pgPreset25Desc`
      );
      assert.ok(
        html.includes(dev.pgCopyJsonBtn!) &&
          html.includes(dev.pgDownloadJsonBtn!),
        `${locale}: default unfetched state keeps JSON Copy/Download labels`
      );
      assert.equal(
        html.includes(dev.pgCopyMarkdownBtn!) ||
          html.includes(dev.pgDownloadMarkdownBtn!),
        false,
        `${locale}: default unfetched state must not render Markdown Copy/Download labels`
      );
    }
  });
});
