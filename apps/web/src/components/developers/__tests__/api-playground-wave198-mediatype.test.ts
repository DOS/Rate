import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import ApiPlaygroundClient, {
  acceptExecutedPlaygroundResponseState,
  executePlaygroundRequest,
  formatPlaygroundResponseAnnouncement,
} from '@/components/developers/ApiPlaygroundClient';
import {
  DEVELOPERS_CLIENT_KEYS,
  pickClientMessages,
  pickClientMessagesDelta,
} from '@/lib/client-messages';
import ClientMessagesDeltaProvider from '@/components/providers/ClientMessagesDeltaProvider';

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

describe('ApiPlaygroundClient Wave 198 media-type-aware response header, live region & ep20Params (#6099)', () => {
  test('registers Wave 198 response header and MIME badge keys in DEVELOPERS_CLIENT_KEYS with clean copy', () => {
    const expected = {
      pgResponseMarkdownTitle: {
        en: 'Markdown response',
        vi: 'Markdown trả về',
      },
      pgResponseMediaBadgeJson: {
        en: 'application/json',
        vi: 'application/json',
      },
      pgResponseMediaBadgeMarkdown: {
        en: 'text/markdown',
        vi: 'text/markdown',
      },
    } as const;

    for (const [key, values] of Object.entries(expected)) {
      assert.ok(
        DEVELOPERS_CLIENT_KEYS.has(key),
        `client-messages.ts must register developers.${key}`
      );
      for (const locale of ['en', 'vi'] as const) {
        const dev = catalogs[locale]!.developers as Record<string, string>;
        assert.equal(
          dev[key],
          values[locale],
          `${locale}.developers.${key} must match expected copy`
        );
        assert.doesNotMatch(
          dev[key]!,
          /[\u2013\u2014]|&[mn]dash;/i,
          `${locale}.developers.${key} must contain zero em/en-dashes`
        );
        assert.doesNotMatch(
          dev[key]!,
          /\/10\b|thang 10|10 scale/i,
          `${locale}.developers.${key} must not reference 10-point scores`
        );
      }
    }
  });

  test('ep20Params lists completion/complete alongside prompts/get in en and vi', () => {
    for (const locale of ['en', 'vi'] as const) {
      const dev = catalogs[locale]!.developers as Record<string, string>;
      const ep20Params = dev.ep20Params ?? '';
      assert.ok(
        ep20Params.includes('prompts/get') &&
          ep20Params.includes('completion/complete'),
        `${locale}.developers.ep20Params must list both prompts/get and completion/complete`
      );
      assert.doesNotMatch(
        ep20Params,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${locale}.developers.ep20Params must contain zero em/en-dashes`
      );
    }
  });

  test('announces Markdown title for text/markdown responses and JSON title for application/json responses', async () => {
    const mdOutcome = await executePlaygroundRequest({
      method: 'GET',
      customPath:
        '/api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5&locale=en',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      now: () => 42,
      fetchImpl: async () =>
        new Response('# AI Digest\n\n- Deal ready\n', {
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        }),
    });
    const acceptedMd = acceptExecutedPlaygroundResponseState(
      [],
      'GET',
      '/api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5&locale=en',
      mdOutcome
    );
    assert.equal(acceptedMd.responseMediaType, 'text/markdown');

    const jsonOutcome = await executePlaygroundRequest({
      method: 'GET',
      customPath: '/api/v1/rate/products?limit=3',
      requestBody: '',
      invalidPathMessage: 'Invalid path',
      connectErrorMessage: 'Connect error',
      now: () => 18,
      fetchImpl: async () =>
        new Response('{"items":[]}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    const acceptedJson = acceptExecutedPlaygroundResponseState(
      [],
      'GET',
      '/api/v1/rate/products?limit=3',
      jsonOutcome
    );
    assert.equal(acceptedJson.responseMediaType, 'application/json');

    const resolveResponseTitle = (
      dev: Record<string, string>,
      mediaType: string | null | undefined
    ): string =>
      mediaType === 'text/markdown'
        ? dev.pgResponseMarkdownTitle!
        : dev.pgResponsePayloadTitle!;

    for (const locale of ['en', 'vi'] as const) {
      const dev = catalogs[locale]!.developers as Record<string, string>;

      const mdAnnouncement = formatPlaygroundResponseAnnouncement({
        statusCode: acceptedMd.statusCode,
        latencyMs: acceptedMd.latencyMs,
        locale,
        responseTitle: resolveResponseTitle(dev, acceptedMd.responseMediaType),
        outcomeType: acceptedMd.outcomeType,
        invalidPathMessage: dev.pgErrPathPrefix!,
        connectErrorMessage: dev.pgErrConnect!,
      });
      assert.equal(
        mdAnnouncement,
        `${dev.pgResponseMarkdownTitle}: HTTP 200 (0 ms)`
      );
      assert.equal(
        mdAnnouncement.includes(dev.pgResponsePayloadTitle!),
        false,
        `${locale}: Markdown response must not announce JSON title`
      );

      const jsonAnnouncement = formatPlaygroundResponseAnnouncement({
        statusCode: acceptedJson.statusCode,
        latencyMs: acceptedJson.latencyMs,
        locale,
        responseTitle: resolveResponseTitle(
          dev,
          acceptedJson.responseMediaType
        ),
        outcomeType: acceptedJson.outcomeType,
        invalidPathMessage: dev.pgErrPathPrefix!,
        connectErrorMessage: dev.pgErrConnect!,
      });
      assert.equal(
        jsonAnnouncement,
        `${dev.pgResponsePayloadTitle}: HTTP 200 (0 ms)`
      );
      assert.equal(
        jsonAnnouncement.includes(dev.pgResponseMarkdownTitle!),
        false,
        `${locale}: JSON response must not announce Markdown title`
      );
    }
  });

  test('wires media-type-aware title, MIME badge, and non-stale announcement title in ApiPlaygroundClient', () => {
    assert.match(
      playgroundSrc,
      /const responsePayloadTitle = isMarkdownResponse\s*\?\s*t\('pgResponseMarkdownTitle'\)\s*:\s*t\('pgResponsePayloadTitle'\);/,
      'component must derive responsePayloadTitle from isMarkdownResponse'
    );
    assert.match(
      playgroundSrc,
      /const responseMediaBadge = isMarkdownResponse\s*\?\s*t\('pgResponseMediaBadgeMarkdown'\)\s*:\s*t\('pgResponseMediaBadgeJson'\);/,
      'component must derive responseMediaBadge from isMarkdownResponse'
    );
    assert.match(
      playgroundSrc,
      /const nextIsMarkdown = nextState\.responseMediaType === 'text\/markdown';\s*const announcement = formatPlaygroundResponseAnnouncement\(\{[\s\S]*?responseTitle:\s*nextIsMarkdown\s*\?\s*t\('pgResponseMarkdownTitle'\)\s*:\s*t\('pgResponsePayloadTitle'\),/,
      'handleRunRequest must pass the title matching nextState.responseMediaType to formatPlaygroundResponseAnnouncement'
    );
    assert.match(
      playgroundSrc,
      /data-testid="api-response-title"[\s\S]*?\{responsePayloadTitle\}/,
      'response header must render responsePayloadTitle'
    );
    assert.match(
      playgroundSrc,
      /\{hasResponse\s*&&\s*\([\s\S]*?data-testid="api-response-media-type"[\s\S]*?\{responseMediaBadge\}/,
      'response header must render MIME badge only when hasResponse is true'
    );
    assert.doesNotMatch(playgroundSrc, /[\u2013\u2014]|&[mn]dash;/i);
    assert.doesNotMatch(
      fs.readFileSync(fileURLToPath(import.meta.url), 'utf8'),
      /[\u2013\u2014]|&[mn]dash;/i
    );
  });

  test('SSR default unfetched state renders JSON title and hides MIME badge with slimmed developers delta', () => {
    for (const locale of ['en', 'vi'] as const) {
      const catalog = catalogs[locale]!;
      const dev = catalog.developers as Record<string, string>;
      const shared = pickClientMessages(catalog, 'shared');
      const delta = pickClientMessagesDelta(catalog, 'developers');

      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: shared, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(
            ClientMessagesDeltaProvider,
            { messages: delta },
            React.createElement(ApiPlaygroundClient)
          )
        )
      );

      assert.ok(
        html.includes('data-testid="api-response-title"') &&
          html.includes(dev.pgResponsePayloadTitle!),
        `${locale}: default unfetched state renders JSON response title`
      );
      assert.equal(
        html.includes(dev.pgResponseMarkdownTitle!),
        false,
        `${locale}: default unfetched state must not render Markdown title`
      );
      assert.equal(
        html.includes('data-testid="api-response-media-type"'),
        false,
        `${locale}: default unfetched state must hide MIME badge before a response arrives`
      );
      assert.doesNotMatch(html, /[\u2013\u2014]|&[mn]dash;/i);
    }
  });
});
