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
  buildPlaygroundSnippets,
  executePlaygroundRequest,
  isMarkdownPlaygroundPath,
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

const AI_DIGEST_SHORTS_PATH =
  '/api/v1/rate/ai-digest?format=shorts&limit=3&locale=vi';

const SHORTS_PRESETS: readonly ApiPresetEndpoint[] = [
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
    id: 'ai-digest-shorts',
    method: 'GET',
    title: 'AI daily shorts script pack (/ai-digest)',
    path: AI_DIGEST_SHORTS_PATH,
    description: 'AI daily shorts script pack',
  },
];

describe('ApiPlaygroundClient ai-digest-shorts preset (#7135)', () => {
  test('pgPreset31 keys are registered, symmetric, localized, ASCII-hyphen safe, and 5-star only', () => {
    for (const key of ['pgPreset31Title', 'pgPreset31Desc'] as const) {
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
      }
    }

    assert.ok(
      playgroundSrc.includes("id: 'ai-digest-shorts'") &&
        playgroundSrc.includes(`path: '${AI_DIGEST_SHORTS_PATH}'`) &&
        playgroundSrc.includes("title: t('pgPreset31Title')") &&
        playgroundSrc.includes("description: t('pgPreset31Desc')"),
      'ApiPlaygroundClient.tsx must declare ai-digest-shorts preset with pgPreset31Title/Desc'
    );
  });

  test('validates query params against strict ai-digest parsers and treats format=shorts as JSON', async () => {
    const parsed = new URL(AI_DIGEST_SHORTS_PATH, 'https://rate.vn');
    assert.equal(
      parseAiDigestFormatStrict(parsed.searchParams.get('format') ?? undefined),
      'shorts'
    );
    assert.equal(
      parseAiDigestLocaleStrict(parsed.searchParams.get('locale') ?? undefined),
      'vi'
    );
    assert.deepEqual(
      parseAiDigestCategoryStrict(
        parsed.searchParams.get('category') ?? undefined
      ),
      { ok: true, value: 'all' }
    );
    assert.equal(
      parseAiDigestLimitStrict(parsed.searchParams.get('limit') ?? undefined),
      3
    );

    assert.equal(isMarkdownPlaygroundPath(AI_DIGEST_SHORTS_PATH), false);
    assert.equal(
      isMarkdownPlaygroundPath('/api/v1/rate/ai-digest?format=SHORTS&limit=3'),
      false
    );
    assert.equal(
      isMarkdownPlaygroundPath(
        '/api/v1/rate/ai-digest?format=markdown&limit=5&locale=en'
      ),
      true
    );

    const snippets = buildPlaygroundSnippets({
      method: 'GET',
      customPath: AI_DIGEST_SHORTS_PATH,
      requestBody: '',
    });
    assert.doesNotThrow(() => {
      new vm.Script(`(async () => {\n${snippets.fetchSnippet}\n});`);
    });
    assert.ok(snippets.curlSnippet.includes('Accept: application/json'));
    assert.ok(snippets.fetchSnippet.includes('await res.json()'));
    assert.ok(snippets.pythonSnippet.includes('res.json()'));

    let seenAccept: string | null = null;
    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: AI_DIGEST_SHORTS_PATH,
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      fetchImpl: async (_input, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        seenAccept = headers?.Accept ?? null;
        return new Response(
          JSON.stringify({
            schemaVersion: '1.0',
            format: 'shorts',
            locale: 'vi',
            scripts: [],
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          }
        );
      },
    });
    assert.equal(seenAccept, 'application/json');
    assert.equal(outcome.statusCode, 200);
    assert.equal(outcome.responseMediaType, 'application/json');

    const accepted = acceptExecutedPlaygroundResponseState(
      SHORTS_PRESETS,
      'GET',
      AI_DIGEST_SHORTS_PATH,
      outcome
    );
    assert.equal(accepted.responseDownloadSlug, 'ai-digest-shorts');
    assert.equal(accepted.responseMediaType, 'application/json');
  });

  test('SSR renders ai-digest-shorts as sole pressed pill across vi and en with 31 presets', () => {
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
            initialPath: AI_DIGEST_SHORTS_PATH,
          })
        )
      );

      const groupInner = getPresetGroupHtml(html);
      const presetButtons = [...groupInner.matchAll(/<button\b[^>]*>/g)];
      assert.equal(presetButtons.length, 31, `${locale}: renders 31 presets`);

      const expectedLabel = `GET ${dev.pgPreset31Title}`
        .replace(/\s+/g, ' ')
        .trim();
      assert.deepEqual(
        getPressedPresetLabels(html),
        [expectedLabel],
        `${locale}: ai-digest-shorts must be the sole pressed pill`
      );
      assert.ok(
        decodeHtmlEntities(html).includes(dev.pgPreset31Desc!),
        `${locale}: must render pgPreset31Desc`
      );
    }
  });
});
