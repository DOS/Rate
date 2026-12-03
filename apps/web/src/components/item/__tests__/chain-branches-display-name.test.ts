import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import ChainBranchesSection, {
  buildChainBranchesApiPath,
  resolveChainBranchDisplayName,
  type ChainBranchesPayloadWithDisplayName,
} from '../ChainBranchesSection';

const LOCALES = ['vi', 'en', 'cs'] as const;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

function main() {
  // 1. Source contract: ChainBranchesSection forwards locale to buildChainBranchesApiPath,
  // includes locale in fetchBranches dependencies, and renders resolveChainBranchDisplayName(branch).
  const webRoot = join(__dirname, '..', '..', '..', '..');
  const sectionPath = join(
    webRoot,
    'src/components/item/ChainBranchesSection.tsx'
  );
  const testPath = join(
    webRoot,
    'src/components/item/__tests__/chain-branches-display-name.test.ts'
  );

  const sectionSrc = readFileSync(sectionPath, 'utf8');
  const testSrc = readFileSync(testPath, 'utf8');

  assert.match(
    sectionSrc,
    /buildChainBranchesApiPath\(\s*chainSlug\s*,\s*\{[\s\S]*?\blocale\b[\s\S]*?\}\s*\)/,
    'ChainBranchesSection must pass locale into buildChainBranchesApiPath'
  );
  assert.match(
    sectionSrc,
    /\[\s*chainSlug\s*,\s*locale\s*\]/,
    'fetchBranches useCallback dependency array must include locale'
  );
  assert.match(
    sectionSrc,
    /\{resolveChainBranchDisplayName\(branch\)\}/,
    'ChainBranchesSection JSX must render resolveChainBranchDisplayName(branch)'
  );
  assert.equal(
    /\{branch\.name\}/.test(sectionSrc),
    false,
    'ChainBranchesSection JSX must not render raw {branch.name}'
  );

  // 2. Zero em-dashes, en-dashes, or HTML dash entities across owned files.
  const dashPattern = /[\u2013\u2014]|&[mn]dash;/i;
  for (const [label, src] of [
    ['ChainBranchesSection.tsx', sectionSrc],
    ['chain-branches-display-name.test.ts', testSrc],
  ] as const) {
    assert.equal(
      dashPattern.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 3. buildChainBranchesApiPath locale handling and backwards compatibility.
  const baseOptions = {
    provinceCode: 'ho-chi-minh',
    districtCode: 'quan-1',
    sort: 'rating_desc' as const,
    limit: 24,
    offset: 0,
  };

  const omittedUrl = buildChainBranchesApiPath('highlands-coffee', baseOptions);
  assert.equal(
    omittedUrl.includes('locale='),
    false,
    'buildChainBranchesApiPath must omit locale when options.locale is omitted'
  );
  assert.equal(
    omittedUrl,
    '/api/v1/rate/chains/highlands-coffee/branches?province=ho-chi-minh&district=quan-1&sort=rating_desc&limit=24&offset=0'
  );

  for (const blankLocale of [null, undefined, '', '   '] as const) {
    const blankUrl = buildChainBranchesApiPath('highlands-coffee', {
      ...baseOptions,
      locale: blankLocale,
    });
    assert.equal(
      blankUrl.includes('locale='),
      false,
      `buildChainBranchesApiPath must omit locale for ${JSON.stringify(blankLocale)}`
    );
  }

  const localeExpectations: ReadonlyArray<readonly [string, string]> = [
    ['vi', 'vi'],
    ['en', 'en'],
    ['cs', 'cs'],
    ['en-US', 'en'],
    ['cs-CZ', 'cs'],
    ['fr-FR', 'vi'],
    ['invalid-locale', 'vi'],
  ];

  for (const [inputLocale, expectedLocale] of localeExpectations) {
    const url = buildChainBranchesApiPath('highlands-coffee', {
      ...baseOptions,
      locale: inputLocale,
    });
    const parsed = new URL(url, 'https://rate.vn');
    assert.equal(
      parsed.searchParams.get('locale'),
      expectedLocale,
      `buildChainBranchesApiPath(${inputLocale}) must normalize locale to ${expectedLocale}`
    );
  }

  // 4. resolveChainBranchDisplayName prefers trimmed display_name and falls back to name.
  assert.equal(
    resolveChainBranchDisplayName({
      name: 'Raw Branch Name',
      display_name: '  Localized Branch Name  ',
    }),
    'Localized Branch Name'
  );
  assert.equal(
    resolveChainBranchDisplayName({
      name: 'Raw Branch Name',
      display_name: '   ',
    }),
    'Raw Branch Name'
  );
  assert.equal(
    resolveChainBranchDisplayName({
      name: 'Raw Branch Name',
      display_name: null,
    }),
    'Raw Branch Name'
  );
  assert.equal(
    resolveChainBranchDisplayName({
      name: 'Raw Branch Name',
    }),
    'Raw Branch Name'
  );

  // 5. SSR rendering prefers display_name when present and falls back to name otherwise.
  for (const locale of LOCALES) {
    const localizedLabel = `Samsung Showroom ${locale.toUpperCase()} 65 inch`;
    const fallbackLabel = 'Fallback Branch Raw Name';
    const payload: ChainBranchesPayloadWithDisplayName = {
      total: 2,
      filtered_total: 2,
      limit: 24,
      offset: 0,
      provinces: [{ code: 'ho-chi-minh', count: 2 }],
      districts: [{ code: 'quan-1', province_code: 'ho-chi-minh', count: 2 }],
      branches: [
        {
          item_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
          slug: 'branch-with-display-name',
          name: 'Raw Showroom Name Should Not Render',
          display_name: `  ${localizedLabel}  `,
          category_slug: 'tvs',
          thumbnail_url: null,
          rating_score: 4.6,
          user_rating_weighted: 4.5,
          authentic_review_count: 14,
          expert_rating: 8.6,
          expert_source_count: 1,
          address: '100 Dong Khoi, Quan 1',
          province_code: 'ho-chi-minh',
          district_code: 'quan-1',
          price_min: 20_000_000,
          price_max: 25_000_000,
          price_tier: null,
          price_unit: 'VND',
          opening_hours: '09:00-21:00',
          phone: null,
          star_rating: 4.6,
        },
        {
          item_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
          slug: 'branch-without-display-name',
          name: fallbackLabel,
          display_name: '   ',
          category_slug: 'cafes',
          thumbnail_url: null,
          rating_score: 4.4,
          user_rating_weighted: 4.3,
          authentic_review_count: 9,
          expert_rating: null,
          expert_source_count: 0,
          address: '200 Nguyen Hue, Quan 1',
          province_code: 'ho-chi-minh',
          district_code: 'quan-1',
          price_min: 45_000,
          price_max: 75_000,
          price_tier: '$$',
          price_unit: 'VND',
          opening_hours: '07:00-22:00',
          phone: null,
          star_rating: 4.4,
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: messagesForLocale(locale) as unknown as Record<
            string,
            unknown
          >,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(ChainBranchesSection, {
          chainSlug: 'test-chain',
          chainName: 'Test Chain',
          initialData: payload,
          locale,
        })
      )
    );

    assert.ok(
      html.includes(localizedLabel),
      `SSR(${locale}) must render trimmed branch display_name`
    );
    assert.equal(
      html.includes('Raw Showroom Name Should Not Render'),
      false,
      `SSR(${locale}) must not render raw branch.name when display_name is set`
    );
    assert.ok(
      html.includes(fallbackLabel),
      `SSR(${locale}) must fall back to branch.name when display_name is blank`
    );
  }

  console.warn(
    'ChainBranchesSection client locale & display_name test suite passed (#2509)'
  );
}

main();
