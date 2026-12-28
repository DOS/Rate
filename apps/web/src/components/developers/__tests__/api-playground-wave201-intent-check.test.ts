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
  MAX_SHOPPING_INTENT_CHECK_BATCH,
  MAX_SHOPPING_INTENT_CHECK_LIMIT,
  validateIntentCheckRequest,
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

const INTENT_CHECK_PATH = '/api/v1/rate/watchlist/intent-check';

const INTENT_CHECK_PAYLOAD = {
  intents: [
    {
      id: 'flagship-phone',
      criteria: {
        categorySlug: 'smartphones',
        maxPriceVnd: 25000000,
        minRamGb: 8,
        trustedMerchantsOnly: true,
        genuineDealsOnly: true,
      },
    },
    {
      id: 'work-laptop',
      criteria: {
        categorySlug: 'laptops',
        maxPriceVnd: 30000000,
        minRamGb: 16,
        trustedMerchantsOnly: true,
        minStars5: 4,
      },
    },
  ],
  locale: 'vi',
  limit: 3,
} as const;

const INTENT_CHECK_BODY = JSON.stringify(INTENT_CHECK_PAYLOAD, null, 2);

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

const INTENT_PRESETS: readonly ApiPresetEndpoint[] = [
  {
    id: 'intent-match',
    method: 'POST',
    title: 'Match shopping intent',
    path: '/api/v1/rate/watchlist/intent-match',
    description: 'Match shopping intent',
    defaultBody: INTENT_MATCH_BODY,
  },
  {
    id: 'intent-check',
    method: 'POST',
    title: 'Batch-check shopping intents',
    path: INTENT_CHECK_PATH,
    description: 'Batch-check shopping intents',
    defaultBody: INTENT_CHECK_BODY,
  },
];

describe('ApiPlaygroundClient Wave 201 intent-check batch preset (#6145)', () => {
  test('pgPreset26 keys are registered in DEVELOPERS_CLIENT_KEYS, symmetric, ASCII hyphen only, 5-star safe, and avoid Deal Radar title-case', () => {
    const wave201Keys = ['pgPreset26Title', 'pgPreset26Desc'] as const;

    for (const key of wave201Keys) {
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

  test('intent-check preset defaultBody matches component source and passes validateIntentCheckRequest', () => {
    assert.ok(
      playgroundSrc.includes("id: 'intent-check'") &&
        playgroundSrc.includes(`path: '${INTENT_CHECK_PATH}'`) &&
        playgroundSrc.includes("title: t('pgPreset26Title')") &&
        playgroundSrc.includes("description: t('pgPreset26Desc')"),
      'ApiPlaygroundClient.tsx must declare preset intent-check with pgPreset26Title/Desc'
    );

    const presetBlockMatch = playgroundSrc.match(
      /\{\s*id:\s*'intent-check',[\s\S]*?defaultBody:\s*JSON\.stringify\(\s*([\s\S]*?),\s*null,\s*2\s*\),?\s*\}/
    );
    assert.ok(
      presetBlockMatch,
      'ApiPlaygroundClient.tsx must declare intent-check defaultBody via JSON.stringify(..., null, 2)'
    );
    // Evaluate pure object literal from component source and normalize realm prototype to verify zero drift.
    const sourcePayload = JSON.parse(
      JSON.stringify(vm.runInNewContext(`(${presetBlockMatch[1]})`))
    ) as unknown;
    assert.deepEqual(
      sourcePayload,
      INTENT_CHECK_PAYLOAD,
      'intent-check defaultBody in ApiPlaygroundClient.tsx must match test payload'
    );

    const validated = validateIntentCheckRequest(sourcePayload);
    assert.equal(validated.locale, 'vi');
    assert.equal(validated.limit, 3);
    assert.ok(validated.limit <= MAX_SHOPPING_INTENT_CHECK_LIMIT);
    assert.equal(validated.intents.length, 2);
    assert.ok(validated.intents.length <= MAX_SHOPPING_INTENT_CHECK_BATCH);
    assert.equal(validated.intents[0]!.id, 'flagship-phone');
    assert.equal(validated.intents[0]!.criteria.categorySlug, 'smartphones');
    assert.equal(validated.intents[0]!.criteria.trustedMerchantsOnly, true);
    assert.equal(validated.intents[0]!.criteria.genuineDealsOnly, true);
    assert.equal(validated.intents[1]!.id, 'work-laptop');
    assert.equal(validated.intents[1]!.criteria.categorySlug, 'laptops');
    assert.equal(validated.intents[1]!.criteria.minStars5, 4);
  });

  test('intent-check preset round-trips URL state, builds runnable snippets, and handles mock 200 JSON responses', async () => {
    const reorderedBody = JSON.stringify({
      limit: 3,
      locale: 'vi',
      intents: [
        {
          criteria: {
            genuineDealsOnly: true,
            trustedMerchantsOnly: true,
            minRamGb: 8,
            maxPriceVnd: 25000000,
            categorySlug: 'smartphones',
          },
          id: 'flagship-phone',
        },
        {
          criteria: {
            minStars5: 4,
            trustedMerchantsOnly: true,
            minRamGb: 16,
            maxPriceVnd: 30000000,
            categorySlug: 'laptops',
          },
          id: 'work-laptop',
        },
      ],
    });
    assert.equal(
      findMatchingPlaygroundPreset(
        INTENT_PRESETS,
        'POST',
        INTENT_CHECK_PATH,
        reorderedBody
      )?.id,
      'intent-check'
    );

    const shareUrl = buildPlaygroundShareUrl({
      baseUrl: 'https://rate.vn/vi/developers',
      method: 'POST',
      customPath: INTENT_CHECK_PATH,
      requestBody: INTENT_CHECK_BODY,
      snippetMode: 'fetch',
      presets: INTENT_PRESETS,
      hash: '#playground',
    });
    assert.equal(
      shareUrl,
      'https://rate.vn/vi/developers?preset=intent-check&lang=fetch#playground'
    );
    assert.deepEqual(
      parsePlaygroundUrlState(new URL(shareUrl).search, INTENT_PRESETS),
      {
        presetId: 'intent-check',
        method: 'POST',
        path: INTENT_CHECK_PATH,
        body: INTENT_CHECK_BODY,
        snippetMode: 'fetch',
      }
    );
    assert.equal(
      createInitialPlaygroundResponseState(
        INTENT_PRESETS,
        'POST',
        INTENT_CHECK_PATH,
        INTENT_CHECK_BODY
      ).responseDownloadSlug,
      'intent-check'
    );

    const snippets = buildPlaygroundSnippets({
      method: 'POST',
      customPath: INTENT_CHECK_PATH,
      requestBody: INTENT_CHECK_BODY,
    });
    assert.ok(
      snippets.curlSnippet.includes('curl -X POST') &&
        snippets.curlSnippet.includes(INTENT_CHECK_PATH) &&
        snippets.curlSnippet.includes("--data-raw '") &&
        snippets.curlSnippet.includes('flagship-phone'),
      'curl snippet must POST intent-check JSON payload with --data-raw'
    );
    assert.doesNotThrow(() => {
      new vm.Script(`(async () => {\n${snippets.fetchSnippet}\n});`);
    }, 'fetch snippet must parse cleanly');
    assert.ok(
      snippets.fetchSnippet.includes(INTENT_CHECK_PATH) &&
        snippets.fetchSnippet.includes('"work-laptop"'),
      'fetch snippet must include intent-check path and intents payload'
    );
    assert.ok(
      snippets.pythonSnippet.includes('requests.post(') &&
        snippets.pythonSnippet.includes(INTENT_CHECK_PATH) &&
        snippets.pythonSnippet.includes('"trustedMerchantsOnly": True'),
      'python snippet must use requests.post with Python True literal'
    );

    const outcome = await executePlaygroundRequest({
      method: 'POST',
      customPath: INTENT_CHECK_PATH,
      requestBody: INTENT_CHECK_BODY,
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      fetchImpl: async () =>
        new Response(JSON.stringify({ results: [], locale: 'vi' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.equal(outcome.statusCode, 200);
    assert.equal(outcome.responseMediaType, 'application/json');
    const accepted = acceptExecutedPlaygroundResponseState(
      INTENT_PRESETS,
      'POST',
      INTENT_CHECK_PATH,
      outcome
    );
    assert.equal(accepted.responseMediaType, 'application/json');
    assert.equal(accepted.statusCode, 200);
  });

  test('SSR renders intent-check preset pill as sole pressed button across vi and en', () => {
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
            initialPath: INTENT_CHECK_PATH,
            initialBody: INTENT_CHECK_BODY,
          })
        )
      );

      const groupInner = getPresetGroupHtml(html);
      const presetButtons = [...groupInner.matchAll(/<button\b[^>]*>/g)];
      assert.ok(
        presetButtons.length >= 26,
        `${locale}: renders at least 26 presets`
      );

      const expectedLabel = `POST ${dev.pgPreset26Title}`
        .replace(/\s+/g, ' ')
        .trim();
      assert.deepEqual(
        getPressedPresetLabels(html),
        [expectedLabel],
        `${locale}: intent-check must be the sole pressed pill`
      );
      assert.ok(
        decodeHtmlEntities(html).includes(dev.pgPreset26Desc!),
        `${locale}: must render pgPreset26Desc`
      );
    }
  });
});
