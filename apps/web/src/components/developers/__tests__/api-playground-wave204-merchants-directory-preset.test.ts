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
import { parseMerchantDirectoryFilters } from '@/lib/merchant-directory';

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

const MERCHANTS_DIRECTORY_PATH =
  '/api/v1/rate/merchants/directory?platform=shopee&officialOnly=true&limit=5';

const MERCHANTS_PRESETS: readonly ApiPresetEndpoint[] = [
  {
    id: 'markdown-deals',
    method: 'GET',
    title: 'Deals page as Markdown (/markdown)',
    path: '/api/v1/rate/markdown?path=/deals&locale=vi',
    description: 'Deals page as Markdown',
  },
  {
    id: 'merchants-directory',
    method: 'GET',
    title: 'Merchant trust directory (/merchants/directory)',
    path: MERCHANTS_DIRECTORY_PATH,
    description: 'Merchant trust directory',
  },
];

describe('ApiPlaygroundClient Wave 204 merchants-directory preset (#6185)', () => {
  test('pgPreset28 keys are registered in DEVELOPERS_CLIENT_KEYS, symmetric, ASCII hyphen only, 5-star safe, and avoid consumer export wording', () => {
    const wave204Keys = ['pgPreset28Title', 'pgPreset28Desc'] as const;

    for (const key of wave204Keys) {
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
          /\b(?:csv|export|download)\b|xuất\s+(?:file|dữ liệu|csv)|tải xuống/i.test(
            val
          ),
          false,
          `${loc}.developers.${key} must avoid consumer export wording`
        );
        assert.equal(
          val.includes('Deal Radar'),
          false,
          `${loc}.developers.${key} must avoid title-case "Deal Radar"`
        );
      }
    }
  });

  test('merchants-directory preset is declared right after markdown-deals and uses supported query params', () => {
    const markdownIdx = playgroundSrc.indexOf("id: 'markdown-deals'");
    const merchantsIdx = playgroundSrc.indexOf("id: 'merchants-directory'");
    assert.ok(markdownIdx > -1, 'expected markdown-deals preset declaration');
    assert.ok(
      merchantsIdx > markdownIdx,
      'merchants-directory must follow markdown-deals'
    );

    assert.ok(
      playgroundSrc.includes("id: 'merchants-directory'") &&
        playgroundSrc.includes("method: 'GET'") &&
        playgroundSrc.includes(`path: '${MERCHANTS_DIRECTORY_PATH}'`) &&
        playgroundSrc.includes("title: t('pgPreset28Title')") &&
        playgroundSrc.includes("description: t('pgPreset28Desc')"),
      'ApiPlaygroundClient.tsx must declare preset merchants-directory with pgPreset28Title/Desc'
    );

    const parsed = new URL(MERCHANTS_DIRECTORY_PATH, 'https://rate.vn');
    assert.equal(parsed.pathname, '/api/v1/rate/merchants/directory');
    assert.equal(parsed.searchParams.get('limit'), '5');
    const filters = parseMerchantDirectoryFilters((key) =>
      parsed.searchParams.get(key)
    );
    assert.equal(filters.platform, 'shopee');
    assert.equal(filters.officialOnly, true);
  });

  test('merchants-directory preset round-trips ?preset=merchants-directory, builds JSON snippets, and executes GET cleanly', async () => {
    assert.equal(
      findMatchingPlaygroundPreset(
        MERCHANTS_PRESETS,
        'GET',
        MERCHANTS_DIRECTORY_PATH
      )?.id,
      'merchants-directory'
    );

    const shareUrl = buildPlaygroundShareUrl({
      baseUrl: 'https://rate.vn/vi/developers',
      method: 'GET',
      customPath: MERCHANTS_DIRECTORY_PATH,
      snippetMode: 'fetch',
      presets: MERCHANTS_PRESETS,
      hash: '#playground',
    });
    assert.equal(
      shareUrl,
      'https://rate.vn/vi/developers?preset=merchants-directory&lang=fetch#playground'
    );
    assert.deepEqual(
      parsePlaygroundUrlState(new URL(shareUrl).search, MERCHANTS_PRESETS),
      {
        presetId: 'merchants-directory',
        method: 'GET',
        path: MERCHANTS_DIRECTORY_PATH,
        body: '',
        snippetMode: 'fetch',
      }
    );
    assert.equal(
      createInitialPlaygroundResponseState(
        MERCHANTS_PRESETS,
        'GET',
        MERCHANTS_DIRECTORY_PATH
      ).responseDownloadSlug,
      'merchants-directory'
    );

    const snippets = buildPlaygroundSnippets({
      method: 'GET',
      customPath: MERCHANTS_DIRECTORY_PATH,
      requestBody: '',
    });
    assert.ok(
      snippets.curlSnippet.includes('curl -X GET') &&
        snippets.curlSnippet.includes(MERCHANTS_DIRECTORY_PATH),
      'curl snippet must GET merchants-directory'
    );
    assert.equal(
      snippets.curlSnippet.includes('Accept: text/markdown'),
      false,
      'curl snippet must not send Accept: text/markdown for JSON directory endpoint'
    );
    assert.doesNotThrow(() => {
      new vm.Script(`(async () => {\n${snippets.fetchSnippet}\n});`);
    }, 'fetch snippet must parse cleanly');
    assert.ok(
      snippets.fetchSnippet.includes(MERCHANTS_DIRECTORY_PATH) &&
        snippets.fetchSnippet.includes('res.json()'),
      'fetch snippet must call merchants-directory and parse JSON'
    );
    assert.ok(
      snippets.pythonSnippet.includes('requests.get(') &&
        snippets.pythonSnippet.includes(MERCHANTS_DIRECTORY_PATH),
      'python snippet must request merchants-directory via requests.get'
    );

    let seenAccept: string | null = null;
    const outcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: MERCHANTS_DIRECTORY_PATH,
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      fetchImpl: async (_url, init) => {
        seenAccept = new Headers(init?.headers).get('Accept');
        return new Response(
          JSON.stringify({
            ok: true,
            data: { items: [], matched: 0, offset: 0 },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          }
        );
      },
    });
    assert.notEqual(seenAccept, 'text/markdown');
    assert.equal(outcome.statusCode, 200);
    assert.deepEqual(JSON.parse(outcome.responseJson), {
      ok: true,
      data: { items: [], matched: 0, offset: 0 },
    });
    const accepted = acceptExecutedPlaygroundResponseState(
      MERCHANTS_PRESETS,
      'GET',
      MERCHANTS_DIRECTORY_PATH,
      outcome
    );
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.responseMediaType, 'application/json');
  });

  test('SSR renders merchants-directory preset pill as sole pressed button across vi and en', () => {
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
            initialPath: MERCHANTS_DIRECTORY_PATH,
          })
        )
      );

      const groupInner = getPresetGroupHtml(html);
      const presetButtons = [...groupInner.matchAll(/<button\b[^>]*>/g)];
      assert.equal(presetButtons.length, 28, `${locale}: renders 28 presets`);

      const expectedLabel = `GET ${dev.pgPreset28Title}`
        .replace(/\s+/g, ' ')
        .trim();
      assert.deepEqual(
        getPressedPresetLabels(html),
        [expectedLabel],
        `${locale}: merchants-directory must be the sole pressed pill`
      );
      assert.ok(
        decodeHtmlEntities(html).includes(dev.pgPreset28Desc!),
        `${locale}: must render pgPreset28Desc`
      );
    }
  });
});
