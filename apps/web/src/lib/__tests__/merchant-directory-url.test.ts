import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
  buildMerchantDirectoryHistoryUrl,
  hasMerchantDirectoryUrlParams,
  isDefaultMerchantDirectoryUrlState,
  mergeMerchantDirectorySearchParams,
  parseMerchantDirectoryUrlState,
  syncMerchantDirectoryHistory,
} from '../merchant-directory-url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(testDir, '../..');

function main() {
  // 1. Parsing normalizes valid params (including verifiedSafeOnly) and clamps query length.
  assert.deepEqual(
    parseMerchantDirectoryUrlState(
      '?q=%20Apple%00%20%20Store%20&platform=SHOPEE&official=1&verifiedSafe=true&risk=SAFE&seeding=LOW&sort=FOLLOWERS_DESC'
    ),
    {
      query: 'Apple Store',
      platform: 'shopee',
      officialOnly: true,
      verifiedSafeOnly: true,
      riskTier: 'safe',
      seedingTier: 'low',
      sortBy: 'followers_desc',
    }
  );

  // Alias keys for officialOnly and verifiedSafeOnly are accepted on read.
  assert.deepEqual(
    parseMerchantDirectoryUrlState('?officialOnly=true&verified_safe=1'),
    {
      ...DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
      officialOnly: true,
      verifiedSafeOnly: true,
    }
  );
  assert.equal(
    parseMerchantDirectoryUrlState('?verifiedSafeOnly=TRUE').verifiedSafeOnly,
    true
  );

  // Query string is clamped to 160 chars after control-char stripping.
  const longQuery = `shop ${'x'.repeat(250)}`;
  assert.equal(
    parseMerchantDirectoryUrlState(new URLSearchParams({ q: longQuery })).query
      .length,
    160
  );

  // 2. Invalid/unsafe values and unknown platforms fall back safely.
  assert.deepEqual(
    parseMerchantDirectoryUrlState(
      '?platform=__proto__&official=maybe&verifiedSafe=2&risk=evil&seeding=bad&sort=hacked'
    ),
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE
  );
  assert.deepEqual(
    parseMerchantDirectoryUrlState('?platform=unknown_plat', {
      validPlatforms: ['shopee', 'lazada'],
    }),
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE
  );
  assert.equal(
    parseMerchantDirectoryUrlState('?platform=LAZADA', {
      validPlatforms: ['shopee', 'lazada'],
    }).platform,
    'lazada'
  );

  // 3. Serialization omits defaults, strips stale aliases, and preserves unrelated params & hash.
  const merged = mergeMerchantDirectorySearchParams(
    '?utm_source=newsletter&officialOnly=1&verified_safe=true&sort=trust_desc&q=old',
    {
      query: '  Anker   Official  ',
      platform: 'shopee',
      officialOnly: true,
      verifiedSafeOnly: true,
      riskTier: 'safe',
      seedingTier: 'low',
      sortBy: 'products_desc',
    }
  );
  assert.equal(merged.get('utm_source'), 'newsletter');
  assert.equal(merged.get('q'), 'Anker Official');
  assert.equal(merged.get('platform'), 'shopee');
  assert.equal(merged.get('official'), 'true');
  assert.equal(merged.get('officialOnly'), null);
  assert.equal(merged.get('verifiedSafe'), 'true');
  assert.equal(merged.get('verified_safe'), null);
  assert.equal(merged.get('risk'), 'safe');
  assert.equal(merged.get('seeding'), 'low');
  assert.equal(merged.get('sort'), 'products_desc');

  assert.equal(
    buildMerchantDirectoryHistoryUrl(
      {
        pathname: '/merchants',
        search:
          '?utm_source=fb&q=Anker&platform=shopee&verifiedSafe=true&sort=products_desc',
        hash: '#directory',
      },
      DEFAULT_MERCHANT_DIRECTORY_URL_STATE
    ),
    '/merchants?utm_source=fb#directory'
  );

  // 4. replaceState helper preserves history.state, ignores default URLs without directory params,
  // syncs non-default filter changes, and resets cleanly on clear-filters.
  const replaceCalls: Array<{
    state: unknown;
    url: string | URL | null | undefined;
  }> = [];
  const mockHistory = {
    state: { scrollKey: 'merchants-scroll' },
    replaceState: (
      data: unknown,
      _unused: string,
      url?: string | URL | null
    ) => {
      replaceCalls.push({ state: data, url });
    },
  };

  assert.equal(
    syncMerchantDirectoryHistory(
      {
        pathname: '/merchants',
        search: '?utm_source=fb',
        hash: '#top',
      },
      mockHistory,
      DEFAULT_MERCHANT_DIRECTORY_URL_STATE
    ),
    false,
    'default state without directory params must not trigger replaceState'
  );
  assert.equal(replaceCalls.length, 0);

  // Whitespace-only query counts as default state.
  assert.equal(
    isDefaultMerchantDirectoryUrlState({
      ...DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
      query: '   ',
    }),
    true
  );

  assert.equal(
    syncMerchantDirectoryHistory(
      {
        pathname: '/merchants',
        search: '?utm_source=fb&sort=bad_sort&verified_safe=1',
        hash: '#results',
      },
      mockHistory,
      {
        ...DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
        platform: 'shopee',
        verifiedSafeOnly: true,
      }
    ),
    true
  );
  assert.deepEqual(replaceCalls[0], {
    state: { scrollKey: 'merchants-scroll' },
    url: '/merchants?utm_source=fb&platform=shopee&verifiedSafe=true#results',
  });

  // Same canonical URL is a no-op.
  assert.equal(
    syncMerchantDirectoryHistory(
      {
        pathname: '/merchants',
        search: '?utm_source=fb&platform=shopee&verifiedSafe=true',
        hash: '#results',
      },
      mockHistory,
      {
        ...DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
        platform: 'shopee',
        verifiedSafeOnly: true,
      }
    ),
    false
  );
  assert.equal(replaceCalls.length, 1);

  // Clear-filters strips directory params while keeping unrelated params, hash, and history.state.
  assert.equal(
    syncMerchantDirectoryHistory(
      {
        pathname: '/merchants',
        search:
          '?utm_source=fb&q=Anker&platform=shopee&official=true&verifiedSafe=true&risk=safe&seeding=low&sort=followers_desc',
        hash: '#results',
      },
      mockHistory,
      DEFAULT_MERCHANT_DIRECTORY_URL_STATE
    ),
    true
  );
  assert.deepEqual(replaceCalls[1], {
    state: { scrollKey: 'merchants-scroll' },
    url: '/merchants?utm_source=fb#results',
  });

  assert.equal(hasMerchantDirectoryUrlParams('?utm_source=fb'), false);
  assert.equal(
    hasMerchantDirectoryUrlParams('?utm_source=fb&verifiedSafe=true'),
    true
  );

  // 5. Source contracts: ISR, two-way URL sync, Tailwind v4 migration, zero Bootstrap, 5-star UI.
  const explorerSrc = fs.readFileSync(
    path.join(webSrcDir, 'components/merchants/MerchantDirectoryExplorer.tsx'),
    'utf8'
  );
  const pageSrc = fs.readFileSync(
    path.join(webSrcDir, 'app/[locale]/merchants/page.tsx'),
    'utf8'
  );
  const tailwindSrc = fs.readFileSync(
    path.join(webSrcDir, 'app/style/tailwind.css'),
    'utf8'
  );

  assert.ok(pageSrc.includes('export const revalidate = 300;'));
  assert.ok(pageSrc.includes('withPublicReviewRisk'));
  for (const expectedSource of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindSrc.includes(expectedSource),
      `tailwind.css must include ${expectedSource}`
    );
  }

  for (const token of [
    'parseMerchantDirectoryUrlState',
    'syncMerchantDirectoryHistory',
    'setVerifiedSafeOnly(next.verifiedSafeOnly)',
    '<Input',
    '<Button',
    '<Badge',
    '<Card',
    '<StarRating',
    'data-slot="link"',
    'min-h-[44px] sm:min-h-9',
    'rate-card',
  ]) {
    assert.ok(
      explorerSrc.includes(token),
      `MerchantDirectoryExplorer.tsx must include ${token}`
    );
  }

  for (const [fileLabel, src] of [
    ['MerchantDirectoryExplorer.tsx', explorerSrc],
    ['app/[locale]/merchants/page.tsx', pageSrc],
  ] as const) {
    // Strip exported legacy badgeClass strings before checking JSX/Tailwind purity.
    const jsxAndComponentSrc =
      fileLabel === 'MerchantDirectoryExplorer.tsx'
        ? src.slice(
            src.indexOf('export default function MerchantDirectoryExplorer')
          )
        : src;
    for (const [patternLabel, re] of [
      ['input-group', /\binput-group(?:-text|-sm)?\b/],
      ['form-select / form-control', /\bform-(?:select|control)\b/],
      [
        'Bootstrap grid (row / col-*)',
        /(?:^|[\s"'`])(?:row|col-(?:xs|sm|md|lg|xl|12|6))(?=[\s"'`])/,
      ],
      [
        'd-flex / d-inline-flex / d-none',
        /\bd-(?:inline-)?(?:flex|none|block)\b/,
      ],
      [
        'bg-light / bg-white / bg-primary-subtle',
        /\bbg-(?:light|white|primary-subtle)\b/,
      ],
      [
        'text-muted / text-dark / text-white / text-uppercase',
        /\btext-(?:muted|dark|white|uppercase|decoration-none)\b/,
      ],
      [
        'border-end-sm / border-top',
        /\b(?:border-end-sm|border-top|border-start-0|border-end-0)\b/,
      ],
      ['hardcoded hex color', /#[0-9a-f]{3,8}/i],
      ['em/en-dash', /[\u2013\u2014]|&[mn]dash;/i],
    ] as const) {
      const target =
        patternLabel === 'hardcoded hex color'
          ? jsxAndComponentSrc
              .replace(/\/\*[\s\S]*?\*\//g, '')
              .replace(/\/\/.*$/gm, '')
          : jsxAndComponentSrc;
      assert.doesNotMatch(
        target,
        re,
        `${fileLabel} must not contain legacy pattern: ${patternLabel}`
      );
    }
  }

  console.log(
    '  ✅ Merchant directory URL two-way sync & Tailwind v4 migration suite passed (DOS/Rate#2220)'
  );
}

main();
