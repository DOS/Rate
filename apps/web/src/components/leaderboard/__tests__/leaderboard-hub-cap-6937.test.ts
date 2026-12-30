import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import {
  LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT,
  formatLeaderboardHubExpandLabel,
  type LeaderboardHubCategoryPreview,
} from '../../../lib/leaderboard-hub';
import type { CanonicalCategorySlug } from '../../../lib/rate-domain-shell';
import LeaderboardHubSsrFacade from '../LeaderboardHubSsrFacade';
import LeaderboardHubShell from '../LeaderboardHubShell';

const here = dirname(fileURLToPath(import.meta.url));
const leaderboardDir = join(here, '..');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const CATALOGS = {
  en: enMessages as unknown as Record<string, unknown>,
  vi: viMessages as unknown as Record<string, unknown>,
} as const;

const SAMPLE_SLUGS: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
];

function makeHubPreviews(count: number): LeaderboardHubCategoryPreview[] {
  return SAMPLE_SLUGS.slice(0, count).map((slug, idx) => ({
    slug,
    totalCount: 10 + idx,
    viewCount: 1000 - idx * 10,
    activityScore: 100 - idx,
    items: [
      {
        id: `${slug}-1`,
        slug: `${slug}-top-1`,
        name: `Top ${slug} Item 1`,
        brand: 'BrandA',
        productHref: `/${slug}/${slug}-top-1`,
        thumbnail: '',
        userScore5: 4.7,
        authenticCount: 18,
        expertScore10: 8.8,
        priceText: '5.000.000 ₫',
      },
    ],
  }));
}

function normalizePopoverIds(html: string): string {
  return html
    .replace(/\s+data-leaderboard-hub-facade="true"/g, '')
    .replace(/\baria-controls="[^"]*"/g, 'aria-controls="POPOVER_ID"')
    .replace(
      /\bid="[^"]*"(?=[^>]*data-testid="category-picker-popover")/g,
      'id="POPOVER_ID"'
    );
}

describe('/leaderboard hub default 8-board cap and expand toggle (DOS/Rate#6937)', () => {
  it('defines LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT = 8 and bilingual ASCII labels', () => {
    assert.equal(LEADERBOARD_HUB_DEFAULT_VISIBLE_COUNT, 8);
    assert.equal(
      formatLeaderboardHubExpandLabel(36, false, 'vi'),
      'Xem tất cả 36 bảng xếp hạng'
    );
    assert.equal(
      formatLeaderboardHubExpandLabel(36, true, 'vi'),
      'Thu gọn còn 8 bảng nổi bật'
    );
    assert.equal(
      formatLeaderboardHubExpandLabel(36, false, 'en'),
      'Show all 36 leaderboards'
    );
    assert.equal(
      formatLeaderboardHubExpandLabel(36, true, 'en'),
      'Show top 8 leaderboards'
    );
  });

  it('caps /leaderboard hub to 8 boards by default with 100% SSR/client parity', () => {
    const previews36 = makeHubPreviews(36);
    const categoryCounts = Object.fromEntries(
      previews36.map((p) => [p.slug, p.totalCount])
    );

    for (const locale of ['vi', 'en'] as const) {
      const messages = pickClientMessages(CATALOGS[locale], 'leaderboard');
      const facadeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LeaderboardHubSsrFacade, {
            categoryCounts,
            hubPreviews: previews36,
            locale,
          })
        )
      );
      const shellHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(LeaderboardHubShell, {
            categoryCounts,
            hubPreviews: previews36,
            initialView: 'hub',
            locale,
          })
        )
      );

      assert.equal(
        normalizePopoverIds(facadeHtml),
        normalizePopoverIds(shellHtml),
        `${locale}: LeaderboardHubSsrFacade and LeaderboardHubShell must stay byte-identical when capped at 8`
      );
      assert.equal(
        facadeHtml.match(/data-testid="hub-card-[^"]+"/g)?.length,
        8,
        `${locale}: hub must render exactly 8 featured category boards by default instead of 36`
      );
      assert.match(facadeHtml, /data-testid="leaderboard-hub-show-all-btn"/);
      assert.match(facadeHtml, /aria-expanded="false"/);
      assert.match(facadeHtml, /min-h-\[44px\]/);
      assert.match(
        facadeHtml,
        locale === 'vi'
          ? /Xem tất cả 36 bảng xếp hạng/
          : /Show all 36 leaderboards/
      );
      assert.doesNotMatch(facadeHtml, /\/10\b|thang 10/i);
      assert.doesNotMatch(facadeHtml, /[\u2013\u2014]/);
    }
  });

  it('omits the expand button when <= 8 boards are present', () => {
    const previews8 = makeHubPreviews(8);
    const messages = pickClientMessages(CATALOGS.vi, 'leaderboard');
    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'vi', messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(LeaderboardHubSsrFacade, {
          categoryCounts: Object.fromEntries(
            previews8.map((p) => [p.slug, p.totalCount])
          ),
          hubPreviews: previews8,
          locale: 'vi',
        })
      )
    );
    assert.equal(html.match(/data-testid="hub-card-[^"]+"/g)?.length, 8);
    assert.doesNotMatch(html, /data-testid="leaderboard-hub-show-all-btn"/);
  });

  it('bypasses the 8-board cap during search in both shell and explorer and keeps deferred content-visibility', () => {
    const shellSrc = readFileSync(
      join(leaderboardDir, 'LeaderboardHubShell.tsx'),
      'utf8'
    );
    const explorerSrc = readFileSync(
      join(leaderboardDir, 'LeaderboardExplorer.tsx'),
      'utf8'
    );
    const cssSrc = readFileSync(
      join(leaderboardDir, 'LeaderboardExplorer.module.css'),
      'utf8'
    );

    for (const [label, src] of [
      ['LeaderboardHubShell.tsx', shellSrc],
      ['LeaderboardExplorer.tsx', explorerSrc],
    ] as const) {
      assert.match(
        src,
        /const canToggleHubAll =\s*!isHubFiltering &&/,
        `${label} must disable the 8-board cap when searching so all 36 boards remain immediately reachable`
      );
      assert.match(
        src,
        /data-testid="leaderboard-hub-show-all-btn"/,
        `${label} must render the expand/collapse button`
      );
    }

    assert.match(
      cssSrc,
      /\.hubCardDeferred\s*\{[\s\S]*?content-visibility:\s*auto;[\s\S]*?contain-intrinsic-block-size:\s*auto\s+440px;/,
      'LeaderboardExplorer.module.css must keep content-visibility: auto + contain-intrinsic-block-size on below-the-fold hub cards'
    );
  });
});
