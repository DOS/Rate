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
import { normalizeDirectMarkdownApiPath } from '@/lib/markdown-view';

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

function getPresetGroupHtml(html: string): string {
  const groupMatch = html.match(
    /<div\b[^>]*\brole="group"[^>]*\baria-labelledby="[^"]*-presets"[^>]*>([\s\S]*?)<\/div>/
  );
  assert.ok(groupMatch, 'expected presets role="group"');
  return groupMatch[1]!;
}

function getPressedPresetLabels(html: string): string[] {
  const groupInner = getPresetGroupHtml(html);
  const buttons = [
    ...groupInner.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g),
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

const MARKDOWN_DEALS_PATH = '/api/v1/rate/markdown?path=/deals&locale=vi';

const MARKDOWN_PRESETS: readonly ApiPresetEndpoint[] = [
  {
    id: 'ai-digest-markdown',
    method: 'GET',
    title: 'AI market digest Markdown (/ai-digest)',
    path: '/api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5&locale=en',
    description: 'AI market digest Markdown',
  },
  {
    id: 'markdown-deals',
    method: 'GET',
    title: 'Deals page as Markdown (/markdown)',
    path: MARKDOWN_DEALS_PATH,
    description: 'Deals page as Markdown',
  },
];

describe('ApiPlaygroundClient Wave 203 markdown-deals preset (#6173)', () => {
  test('pgPreset27 keys are registered in DEVELOPERS_CLIENT_KEYS, symmetric, ASCII hyphen only, 5-star safe, and avoid Deal Radar title-case', () => {
    const wave203Keys = ['pgPreset27Title', 'pgPreset27Desc'] as const;

    for (const key of wave203Keys) {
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
      const maxLen = key.endsWith('Title') ? 160 : 400;
      for (const [loc, val] of [
        ['vi', viVal],
        ['en', enVal],
      ] as const) {
        assert.ok(
          val.length <= maxLen,
          `${loc}.developers.${key} must be <= ${maxLen} chars`
        );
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
        assert.equal(
          val.includes('Deal Radar'),
          false,
          `${loc}.developers.${key} must avoid title-case "Deal Radar"`
        );
      }
    }
  });

  test('markdown-deals preset is declared right after intent-check and targets a valid direct Markdown path', () => {
    const intentIdx = playgroundSrc.indexOf("id: 'intent-check'");
    const markdownIdx = playgroundSrc.indexOf("id: 'markdown-deals'");
    assert.ok(intentIdx > -1, 'expected intent-check preset declaration');
    assert.ok(
      markdownIdx > intentIdx,
      'markdown-deals must follow intent-check'
    );

    assert.ok(
      playgroundSrc.includes("id: 'markdown-deals'") &&
        playgroundSrc.includes("method: 'GET'") &&
        playgroundSrc.includes(`path: '${MARKDOWN_DEALS_PATH}'`) &&
        playgroundSrc.includes("title: t('pgPreset27Title')") &&
        playgroundSrc.includes("description: t('pgPreset27Desc')"),
      'ApiPlaygroundClient.tsx must declare preset markdown-deals with pgPreset27Title/Desc'
    );

    const parsed = new URL(MARKDOWN_DEALS_PATH, 'https://rate.vn');
    assert.equal(
      normalizeDirectMarkdownApiPath(parsed.searchParams.get('path') ?? ''),
      '/deals',
      'markdown-deals target path=/deals must be accepted by normalizeDirectMarkdownApiPath'
    );
  });

  test('markdown-deals preset round-trips ?preset=markdown-deals, builds text/markdown snippets, and sends Accept: text/markdown', async () => {
    assert.equal(
      findMatchingPlaygroundPreset(MARKDOWN_PRESETS, 'GET', MARKDOWN_DEALS_PATH)
        ?.id,
      'markdown-deals'
    );

    const shareUrl = buildPlaygroundShareUrl({
      baseUrl: 'https://rate.vn/vi/developers',
      method: 'GET',
      customPath: MARKDOWN_DEALS_PATH,
      snippetMode: 'fetch',
      presets: MARKDOWN_PRESETS,
      hash: '#playground',
    });
    assert.equal(
      shareUrl,
      'https://rate.vn/vi/developers?preset=markdown-deals&lang=fetch#playground'
    );
    assert.deepEqual(
      parsePlaygroundUrlState(new URL(shareUrl).search, MARKDOWN_PRESETS),
      {
        presetId: 'markdown-deals',
        method: 'GET',
        path: MARKDOWN_DEALS_PATH,
        body: '',
        snippetMode: 'fetch',
      }
    );
    assert.equal(
      createInitialPlaygroundResponseState(
        MARKDOWN_PRESETS,
        'GET',
        MARKDOWN_DEALS_PATH
      ).responseDownloadSlug,
      'markdown-deals'
    );

    const snippets = buildPlaygroundSnippets({
      method: 'GET',
      customPath: MARKDOWN_DEALS_PATH,
      requestBody: '',
    });
    assert.ok(
      snippets.curlSnippet.includes('curl -X GET') &&
        snippets.curlSnippet.includes(MARKDOWN_DEALS_PATH) &&
        snippets.curlSnippet.includes('Accept: text/markdown'),
      'curl snippet must GET markdown-deals with Accept: text/markdown'
    );
    assert.doesNotThrow(() => {
      new vm.Script(`(async () => {\n${snippets.fetchSnippet}\n});`);
    }, 'fetch snippet must parse cleanly');
    assert.ok(
      snippets.fetchSnippet.includes(MARKDOWN_DEALS_PATH) &&
        snippets.fetchSnippet.includes('Accept: "text/markdown"') &&
        snippets.fetchSnippet.includes('res.text()'),
      'fetch snippet must request text/markdown and read text()'
    );
    assert.ok(
      snippets.pythonSnippet.includes('requests.get(') &&
        snippets.pythonSnippet.includes(MARKDOWN_DEALS_PATH) &&
        snippets.pythonSnippet.includes('"Accept": "text/markdown"'),
      'python snippet must request text/markdown via requests.get'
    );

    let seenAccept: string | null = null;
    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: MARKDOWN_DEALS_PATH,
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      fetchImpl: async (_url, init) => {
        seenAccept = new Headers(init?.headers).get('Accept');
        return new Response('# Deals\n\n- Sample deal', {
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        });
      },
    });
    assert.equal(seenAccept, 'text/markdown');
    assert.equal(outcome.statusCode, 200);
    assert.equal(outcome.responseMediaType, 'text/markdown');
    const accepted = acceptExecutedPlaygroundResponseState(
      MARKDOWN_PRESETS,
      'GET',
      MARKDOWN_DEALS_PATH,
      outcome
    );
    assert.equal(accepted.responseMediaType, 'text/markdown');
    assert.equal(accepted.statusCode, 200);
  });

  test('SSR renders markdown-deals preset pill as sole pressed button across vi and en', () => {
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
            initialMethod: 'GET',
            initialPath: MARKDOWN_DEALS_PATH,
          })
        )
      );

      const groupInner = getPresetGroupHtml(html);
      const presetButtons = [...groupInner.matchAll(/<button\b[^>]*>/g)];
      assert.ok(
        presetButtons.length >= 27,
        `${locale}: renders at least 27 presets`
      );

      const expectedLabel = `GET ${dev.pgPreset27Title}`
        .replace(/\s+/g, ' ')
        .trim();
      assert.deepEqual(
        getPressedPresetLabels(html),
        [expectedLabel],
        `${locale}: markdown-deals must be the sole pressed pill`
      );
      assert.ok(
        decodeHtmlEntities(html).includes(dev.pgPreset27Desc!),
        `${locale}: must render pgPreset27Desc`
      );
    }
  });
});
