import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import ApiPlaygroundClient from '@/components/developers/ApiPlaygroundClient';
import { pickClientMessages } from '@/lib/client-messages';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../..');
const pageSrc = fs.readFileSync(
  path.join(webRoot, 'src/app/[locale]/developers/page.tsx'),
  'utf8'
);
const playgroundSrc = fs.readFileSync(
  path.join(webRoot, 'src/components/developers/ApiPlaygroundClient.tsx'),
  'utf8'
);
const catalogs = Object.fromEntries(
  (['vi', 'en', 'cs'] as const).map((locale) => [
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

describe('Developers portal polish (DOS/Rate#3420)', () => {
  test('playgroundSubtitle renders styled <code> via t.rich with zero raw backticks', () => {
    assert.ok(
      pageSrc.includes("t.rich('playgroundSubtitle'"),
      'developers/page.tsx must render playgroundSubtitle via t.rich'
    );
    assert.ok(
      pageSrc.includes(
        'rounded-[4px] bg-elevated px-[5px] py-[1px] font-mono text-[13px] text-ink-primary'
      ),
      'developers/page.tsx must style the playgroundSubtitle <code> chunk'
    );
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const dev = catalogs[locale]!.developers as Record<string, unknown>;
      const subtitle = String(dev.playgroundSubtitle ?? '');
      assert.ok(
        subtitle.includes('<code>/api/v1/rate/*</code>'),
        `${locale}.developers.playgroundSubtitle must wrap /api/v1/rate/* in <code>`
      );
      assert.equal(
        subtitle.includes('`'),
        false,
        `${locale}.developers.playgroundSubtitle must not contain raw Markdown backticks`
      );
    }
  });

  test('hero CTAs use size="sm" inside items-center flex row', () => {
    const heroButtonsMatch = pageSrc.match(
      /<div className="flex flex-wrap items-center gap-\[8px\]">([\s\S]*?)<\/div>/
    );
    assert.ok(
      heroButtonsMatch,
      'developers/page.tsx hero CTA row must use flex flex-wrap items-center gap-[8px]'
    );
    const smButtons = [
      ...heroButtonsMatch[1]!.matchAll(/<Button\b[^>]*\bsize="sm"[^>]*>/g),
    ];
    assert.equal(
      smButtons.length,
      4,
      'all 4 hero CTA buttons must use size="sm"'
    );
  });

  test('ApiPlaygroundClient renders compact single-row preset rail, equal-height flex panes, and disabled JSON actions before response', () => {
    assert.ok(
      playgroundSrc.includes(
        'flex flex-nowrap gap-[8px] overflow-x-auto pb-[6px]'
      ),
      'preset rail must be a single-row horizontally scrollable container'
    );
    const flexPaneMatches = [
      ...playgroundSrc.matchAll(
        /className="flex h-full flex-col rounded-\[10px\] border-\[1px\] border-solid border-border-subtle bg-elevated p-\[16px\] text-fg-primary"/g
      ),
    ];
    assert.equal(
      flexPaneMatches.length,
      2,
      'both cURL and JSON inner pane containers must use flex h-full flex-col'
    );

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const clientScoped = {
        ...pickClientMessages(catalogs[locale]!),
        developers: catalogs[locale]!.developers,
      };
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages: clientScoped, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(ApiPlaygroundClient)
        )
      );

      // Preset rail group uses nowrap horizontal scroll and shrink-0 whitespace-nowrap buttons.
      const presetGroupMatch = html.match(
        /<div[^>]*class="([^"]*overflow-x-auto[^"]*)"[^>]*role="group"[^>]*aria-labelledby="[^"]*-presets"[^>]*>([\s\S]*?)<\/div>/
      );
      assert.ok(
        presetGroupMatch,
        `${locale}: preset group must render with overflow-x-auto`
      );
      assert.match(presetGroupMatch[1]!, /\bflex-nowrap\b/);
      const presetButtons = [
        ...presetGroupMatch[2]!.matchAll(/<button\b[^>]*>/g),
      ].map((m) => m[0]);
      assert.equal(presetButtons.length, 17, `${locale}: renders 17 presets`);
      for (const btn of presetButtons) {
        assert.match(
          btn,
          /\bshrink-0\b/,
          `${locale}: preset button uses shrink-0`
        );
        assert.match(
          btn,
          /\bwhitespace-nowrap\b/,
          `${locale}: preset button uses whitespace-nowrap`
        );
      }

      // Copy share link button renders cleanly in the playground header.
      const shareBtnMatch = html.match(
        /<button\b[^>]*data-testid="copy-api-share-link-btn"[^>]*>/
      );
      assert.ok(shareBtnMatch, `${locale}: renders copy-api-share-link-btn`);

      // Copy and Download JSON buttons are disabled before a response is fetched.
      const copyBtnMatch = html.match(
        /<button\b[^>]*data-testid="copy-api-response-btn"[^>]*>/
      );
      const downloadBtnMatch = html.match(
        /<button\b[^>]*data-testid="download-api-response-btn"[^>]*>/
      );
      assert.ok(copyBtnMatch, `${locale}: renders copy-api-response-btn`);
      assert.ok(
        downloadBtnMatch,
        `${locale}: renders download-api-response-btn`
      );
      assert.match(
        copyBtnMatch[0],
        /\bdisabled=""|\bdisabled(?:\s|>)/,
        `${locale}: copy-api-response-btn must be disabled before fetching a response`
      );
      assert.match(
        downloadBtnMatch[0],
        /\bdisabled=""|\bdisabled(?:\s|>)/,
        `${locale}: download-api-response-btn must be disabled before fetching a response`
      );
    }
  });

  test('MCP header uses items-start with crisp buttons, concise config heading, and zero JReviews jargon', () => {
    const mcpHeaderMatch = pageSrc.match(
      /<div className="mb-\[24px\] grid grid-cols-1 items-start gap-\[16px\] lg:grid-cols-12">([\s\S]*?)<\/div>\s*<div className="grid grid-cols-1 gap-\[24px\] lg:grid-cols-12">/
    );
    assert.ok(mcpHeaderMatch, 'MCP header grid must use items-start alignment');
    const nowrapDocButtons = [
      ...mcpHeaderMatch[1]!.matchAll(
        /<Button[\s\S]*?className="whitespace-nowrap"[\s\S]*?asChild[\s\S]*?>/g
      ),
    ];
    assert.equal(
      nowrapDocButtons.length,
      3,
      'all 3 MCP doc buttons must carry whitespace-nowrap'
    );

    const expectedHeadings: Record<'vi' | 'en' | 'cs', string> = {
      vi: 'Cấu hình kết nối nhanh',
      en: 'Quick connect',
      cs: 'Rychlé připojení',
    };
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const dev = catalogs[locale]!.developers as Record<string, unknown>;
      assert.equal(
        dev.mcpConfigHeading,
        expectedHeadings[locale],
        `${locale}.developers.mcpConfigHeading must be concise`
      );
      const serialized = JSON.stringify(dev);
      assert.equal(
        /jreviews/i.test(serialized),
        false,
        `${locale}.developers must not contain internal JReviews jargon`
      );
      assert.equal(
        /[\u2013\u2014]/.test(serialized),
        false,
        `${locale}.developers must not contain em-dashes or en-dashes`
      );
    }
  });

  test('/developers preserves ISR, IntentLink hygiene, and History API URL sync (DOS/Rate#3845)', () => {
    assert.ok(
      pageSrc.includes('export const revalidate = 300;'),
      'developers/page.tsx must keep revalidate = 300 for ISR'
    );
    assert.ok(
      pageSrc.includes(
        "import { IntentLink } from '@/components/elementary/IntentLink';"
      ) && pageSrc.includes('<IntentLink href="/compare">'),
      'developers/page.tsx must use IntentLink for /compare CTA'
    );
    assert.equal(
      pageSrc.includes('<Link href="/compare">'),
      false,
      'developers/page.tsx must not use raw <Link href="/compare">'
    );
    assert.ok(
      playgroundSrc.includes("addEventListener('popstate'") &&
        playgroundSrc.includes('history.replaceState(') &&
        playgroundSrc.includes('location?.search'),
      'ApiPlaygroundClient must sync URL state via History API and popstate'
    );
    assert.equal(
      playgroundSrc.includes('useSearchParams'),
      false,
      'ApiPlaygroundClient must not opt /developers out of ISR via useSearchParams'
    );
  });
});
