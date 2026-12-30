import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { pickClientMessages } from '@/lib/client-messages';
import MerchantAvatar, {
  type MerchantAvatarFetchPriority,
  type MerchantAvatarSize,
} from '../MerchantAvatar';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');
const avatarPath = join(webSrcDir, 'components/merchants/MerchantAvatar.tsx');
const detailPagePath = join(webSrcDir, 'app/[locale]/merchants/[id]/page.tsx');
const detailCssPath = join(
  webSrcDir,
  'app/[locale]/merchants/[id]/merchant-profile.module.css'
);

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-merchant-cwv-containment',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone?: string;
  children?: React.ReactNode;
}>;

function extractImgTag(html: string): string {
  const match = /<img\b[^>]*>/.exec(html);
  assert.ok(match, `Expected an <img> tag in HTML: ${html}`);
  return match[0];
}

function extractBalancedBlock(css: string, openBraceIndex: number): string {
  assert.equal(
    css[openBraceIndex],
    '{',
    `Expected '{' at index ${openBraceIndex}`
  );
  let depth = 0;
  for (let i = openBraceIndex; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openBraceIndex, i + 1);
    }
  }
  assert.fail(`Unbalanced '{' at index ${openBraceIndex}`);
}

function collectMediaBlocks(css: string, mediaPattern: RegExp): string[] {
  const blocks: string[] = [];
  const re = new RegExp(mediaPattern.source, 'g');
  for (const match of css.matchAll(re)) {
    const start = match.index ?? 0;
    const openBrace = css.indexOf('{', start);
    if (openBrace !== -1) {
      blocks.push(extractBalancedBlock(css, openBrace));
    }
  }
  return blocks;
}

function normalizeCssWhitespace(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{:;,>])\s*/g, '$1')
    .trim();
}

describe('MerchantAvatar LCP/CLS attributes and /merchants/[id] CSS containment (DOS/Rate#3929)', () => {
  it('emits explicit HTML width and height matching each MerchantAvatar size token', () => {
    const expectedSizes: ReadonlyArray<readonly [MerchantAvatarSize, number]> =
      [
        ['sm', 20],
        ['md', 40],
        ['lg', 56],
        ['xl', 72],
      ];

    for (const [size, px] of expectedSizes) {
      const html = renderToStaticMarkup(
        React.createElement(MerchantAvatar, {
          name: 'Anker Official Store',
          platform: 'shopee',
          logoUrl: 'https://cdn.rate.vn/logos/anker.webp',
          size,
        })
      );
      const img = extractImgTag(html);
      assert.match(
        img,
        new RegExp(`\\bwidth="${px}"`),
        `size="${size}" must emit width="${px}": ${img}`
      );
      assert.match(
        img,
        new RegExp(`\\bheight="${px}"`),
        `size="${size}" must emit height="${px}": ${img}`
      );
      assert.match(
        img,
        /\bloading="lazy"/,
        `size="${size}" defaults to loading="lazy": ${img}`
      );
      assert.doesNotMatch(
        img,
        /\bfetchpriority=/i,
        `size="${size}" must omit fetchPriority when unset: ${img}`
      );
    }

    // Default size (omitted) and unsafe/prototype runtime size both fall back to lg (56x56).
    for (const badSize of [undefined, 'toString', 'constructor', 'xxl']) {
      const html = renderToStaticMarkup(
        React.createElement(MerchantAvatar, {
          name: 'Anker Official Store',
          platform: 'shopee',
          logoUrl: 'https://cdn.rate.vn/logos/anker.webp',
          size: badSize as unknown as MerchantAvatarSize,
        })
      );
      const img = extractImgTag(html);
      assert.match(img, /\bwidth="56"/);
      assert.match(img, /\bheight="56"/);
    }
  });

  it('forwards valid fetchPriority before src via conditional spread and drops invalid values', () => {
    const validPriorities: readonly MerchantAvatarFetchPriority[] = [
      'high',
      'low',
      'auto',
    ];

    for (const priority of validPriorities) {
      const html = renderToStaticMarkup(
        React.createElement(MerchantAvatar, {
          name: 'Anker Official Store',
          platform: 'shopee',
          logoUrl: 'https://cdn.rate.vn/logos/anker.webp',
          size: 'xl',
          loading: 'eager',
          fetchPriority: priority,
        })
      );
      const img = extractImgTag(html);
      assert.match(
        img,
        new RegExp(`\\bfetchpriority="${priority}"`, 'i'),
        `fetchPriority="${priority}" must be rendered on <img>: ${img}`
      );
      const loadingIdx = img.indexOf('loading="eager"');
      const fpIdx = img.search(
        new RegExp(`\\bfetchpriority="${priority}"`, 'i')
      );
      const srcIdx = img.indexOf(' src="');
      assert.ok(
        loadingIdx >= 0 && srcIdx > loadingIdx,
        `loading="eager" must appear before src: ${img}`
      );
      assert.ok(
        fpIdx >= 0 && srcIdx > fpIdx,
        `fetchPriority must appear before src: ${img}`
      );
    }

    // Invalid runtime values for fetchPriority and loading are sanitized safely.
    for (const badPriority of ['urgent', '', 123, null]) {
      const html = renderToStaticMarkup(
        React.createElement(MerchantAvatar, {
          name: 'Anker Official Store',
          platform: 'shopee',
          logoUrl: 'https://cdn.rate.vn/logos/anker.webp',
          size: 'md',
          loading: 'instant' as unknown as 'eager',
          fetchPriority: badPriority as unknown as MerchantAvatarFetchPriority,
        })
      );
      const img = extractImgTag(html);
      assert.doesNotMatch(
        img,
        /\bfetchpriority=/i,
        `invalid fetchPriority=${String(badPriority)} must be omitted: ${img}`
      );
      assert.match(
        img,
        /\bloading="lazy"/,
        `invalid loading must fall back to lazy: ${img}`
      );
    }

    // Missing or unsafe logoUrl still falls back to StoreLogoIcon with zero <img>.
    const fallbackHtml = renderToStaticMarkup(
      React.createElement(MerchantAvatar, {
        name: 'Fallback Shop',
        platform: 'tiki',
        logoUrl: null,
        size: 'xl',
        loading: 'eager',
        fetchPriority: 'high',
      })
    );
    assert.equal(fallbackHtml.includes('<img'), false);
    assert.doesNotMatch(fallbackHtml, /\bfetchpriority=/i);

    const avatarSrc = readFileSync(avatarPath, 'utf8');
    assert.match(
      avatarSrc,
      /\{\.\.\.\(safeFetchPriority\s*\?\s*\{\s*fetchPriority:\s*safeFetchPriority\s*\}\s*:\s*\{\}\)\}/,
      'MerchantAvatar must forward fetchPriority via conditional spread so React Flight never serializes undefined'
    );
  });

  it('wires fetchPriority="high" and explicit 72x72 dimensions on the /merchants/[id] hero MerchantAvatar in SSR HTML', async () => {
    const activeMerchant = {
      id: '11111111-1111-4111-8111-111111113929',
      platform: 'shopee',
      platform_shop_id: 'shop_3929',
      name: 'Anker Official Store',
      slug: 'anker-official-store',
      url: 'https://shopee.vn/anker_official',
      logo_url: 'https://cdn.rate.vn/logos/anker.webp',
      is_official: true,
      trust_score: 94,
      dosafe_risk_score: 3,
      dosafe_risk_known: true,
      review_risk_score: 7,
      rating_star: 4.9,
      follower_count: 150_000,
      product_count: 1,
      location: 'Ho Chi Minh City',
      review_risk_breakdown: {
        total_reviews: 20,
        authentic_count: 19,
        coin_spam_count: 1,
        seeding_fake_count: 0,
        sabotage_or_bombing_count: 0,
        suspicious_ratio_pct: 5,
      },
      recent_reviews: [],
      listings: [],
    };

    const origLoad = (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load;

    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = function (req: string, parent: unknown, isMain: boolean) {
      if (req.endsWith('.module.css')) {
        return new Proxy(
          {},
          {
            get: (_target, prop) =>
              typeof prop === 'string' && prop !== '__esModule'
                ? prop
                : undefined,
          }
        );
      }
      if (req.endsWith('.css') || req.endsWith('.scss')) return {};
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getLocale: async () => 'vi',
          getTranslations: async ({
            locale,
            namespace,
          }: {
            locale: string;
            namespace: string;
          }) =>
            createTranslator({
              locale,
              messages: viMessages as unknown as Record<string, unknown>,
              namespace: namespace as never,
            }),
        };
      }
      if (
        req.endsWith('/components/page-shell') ||
        req === '../../components/page-shell'
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement('main', { id: 'main-content' }, children),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedMerchantProfileById: async () => activeMerchant,
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
          getCrossPlatformDealRadar: async () => ({
            totalOffersAnalyzed: 0,
            genuineDeals: [],
            fakeSaleTraps: [],
            spreads: [],
          }),
        };
      }
      if (req === '@/server/rate/item-directory') {
        return { getItemSlugsFor: async () => ({}) };
      }
      if (req === '@/server/rate/business-claim') {
        return { getMerchantBusinessClaimStatus: async () => null };
      }
      if (req === './merchant-v5-data' || req.endsWith('/merchant-v5-data')) {
        const real = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...real,
          getLinkedVerifiedBusinessForMerchant: async () => null,
          getSellerRepliesForReviewIds: async () => ({}),
          getSimilarMerchantsForProfile: async () => [],
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const { default: MerchantProfilePage } =
        await import('../../../app/[locale]/merchants/[id]/page');
      const el = await MerchantProfilePage({
        params: Promise.resolve({
          locale: 'vi',
          id: activeMerchant.id,
        }),
      });
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale: 'vi',
              messages: pickClientMessages(
                viMessages as unknown as Record<string, unknown>,
                'shared'
              ),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            el
          )
        )
      );

      const heroAvatarMatch =
        /data-merchant-avatar="logo"[\s\S]*?(<img\b[^>]*>)/.exec(html);
      assert.ok(heroAvatarMatch?.[1], 'Hero MerchantAvatar <img> must render');
      const heroImg = heroAvatarMatch[1];
      assert.match(heroImg, /\bloading="eager"/);
      assert.match(heroImg, /\bfetchpriority="high"/i);
      assert.match(heroImg, /\bwidth="72"/);
      assert.match(heroImg, /\bheight="72"/);
      const heroFpIdx = heroImg.search(/\bfetchpriority="high"/i);
      const heroSrcIdx = heroImg.indexOf(' src="');
      assert.ok(
        heroFpIdx >= 0 && heroSrcIdx > heroFpIdx,
        'Hero MerchantAvatar fetchPriority must appear before src'
      );

      // 100% SSR HTML and 5-star invariant remain intact.
      for (const marker of [
        'application/ld+json',
        'id="mer-reviews"',
        'id="mer-info"',
        'id="mer-products"',
      ]) {
        assert.ok(
          html.includes(marker),
          `/merchants/[id] SSR HTML must preserve ${marker}`
        );
      }
      assert.doesNotMatch(
        html,
        /\d+(?:[.,]\d+)?\s?\/\s?10\b/,
        '/merchants/[id] SSR HTML must never emit 10-point ratings'
      );
    } finally {
      (
        Module as unknown as {
          _load: (req: string, parent: unknown, isMain: boolean) => unknown;
        }
      )._load = origLoad;
    }

    const pageSrc = readFileSync(detailPagePath, 'utf8');
    assert.doesNotMatch(
      pageSrc,
      /\bssr\s*:\s*false\b/,
      'merchants/[id]/page.tsx must never use ssr: false'
    );
  });

  it('scopes below-the-fold CSS containment strictly to @media screen while protecting innerText cards and sticky sidebar', () => {
    const rawCss = readFileSync(detailCssPath, 'utf8');
    const uncommentedCss = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const screenBlocks = collectMediaBlocks(
      uncommentedCss,
      /@media\s+screen\s*\{/
    );
    assert.ok(
      screenBlocks.length > 0,
      'merchant-profile.module.css must declare @media screen containment block'
    );

    let strippedCss = uncommentedCss;
    for (const block of screenBlocks) {
      strippedCss = strippedCss.replace(block, '');
    }
    assert.doesNotMatch(
      strippedCss,
      /content-visibility\s*:\s*auto/,
      'content-visibility: auto must be scoped strictly to @media screen (never apply to print)'
    );

    // Never use bare CSS-Modules-mangled IDs (#mer-reviews, #mer-info, #mer-products).
    assert.doesNotMatch(
      uncommentedCss,
      /#mer-(?:reviews|info|products)\b/,
      'merchant-profile.module.css must use [id="mer-..."] attribute selectors so CSS Modules never hashes anchor IDs'
    );

    const normalizedCss = normalizeCssWhitespace(uncommentedCss);
    const normalizedScreenCss = normalizeCssWhitespace(screenBlocks.join('\n'));

    // Anchor jump targets rely on global html { scroll-padding-top } in
    // _custom.scss (DOS/Rate#6949) so offsets are never double-counted.
    const customScss = readFileSync(
      join(webSrcDir, 'app/style/scss/_custom.scss'),
      'utf8'
    );
    assert.match(
      customScss,
      /html\s*\{[^}]*scroll-padding-top:\s*calc\(5rem \+ var\(--rate-pdv-jump-clearance,\s*0px\)\)/
    );
    assert.doesNotMatch(
      normalizedCss,
      /scroll-margin-top:/,
      'merchant-profile.module.css must not duplicate scroll-margin-top on top of global scroll-padding-top'
    );

    // #mer-info, #mer-products, and merchant-sidebar-similar use layout+style containment
    // (never content-visibility: auto) so E2E innerText, risk badge overflow, and listings checks
    // at scroll y=0 stay intact and non-vacuous.
    assert.match(
      normalizedScreenCss,
      /\.grid>div>\[id='mer-info'\],\.grid>div>\[id='mer-products'\],\.grid>aside>\[data-testid='merchant-sidebar-similar'\]\{contain:layout style;?\}/,
      '#mer-info, #mer-products, and merchant-sidebar-similar must use contain: layout style inside @media screen'
    );
    assert.doesNotMatch(
      normalizedScreenCss,
      /(?:\[id='(?:mer-info|mer-products|mer-reviews)'\]|\[data-testid='merchant-sidebar-similar'\])[^}]*content-visibility:auto/,
      '#mer-reviews, #mer-info, #mer-products, and merchant-sidebar-similar must not apply content-visibility: auto'
    );

    // Below-the-fold review items (4th+) and lower sidebar top-deals card defer off-screen layout/paint.
    assert.match(
      normalizedScreenCss,
      /\.revList>article:not\(\[hidden\]\)\{contain:layout style;?\}/,
      'Visible review articles must apply contain: layout style'
    );
    assert.match(
      normalizedScreenCss,
      /\.revList>article:not\(\[hidden\]\):nth-child\(n \+ 4\)\{[^}]*content-visibility:auto;[^}]*contain-intrinsic-block-size:auto 180px;[^}]*overflow-clip-margin:6px;?/,
      'Below-the-fold review articles (4th+) must apply content-visibility: auto with intrinsic block size and 6px focus ring clip margin'
    );
    assert.match(
      normalizedScreenCss,
      /\.grid>aside>\[data-testid='merchant-sidebar-top-deals'\]\{[^}]*content-visibility:auto;[^}]*contain-intrinsic-block-size:auto 240px;?/,
      'Top deals sidebar card must apply content-visibility: auto with contain-intrinsic-block-size: auto 240px'
    );

    // Sticky sidebar container itself remains free of layout/paint containment across the entire stylesheet.
    assert.match(
      normalizedCss,
      /\.grid>aside\{position:sticky;top:80px;?\}/,
      'Desktop .grid > aside must preserve position: sticky; top: 80px'
    );
    assert.doesNotMatch(
      normalizedCss,
      /\.grid>aside\{[^}]*(?:contain:|content-visibility:)/,
      '.grid > aside container must never receive contain or content-visibility'
    );
  });

  it('contains zero em-dashes or en-dashes across all touched files', () => {
    for (const filePath of [
      avatarPath,
      detailPagePath,
      detailCssPath,
      fileURLToPath(import.meta.url),
    ]) {
      const content = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]/.test(content),
        false,
        `${filePath} must not contain em-dashes or en-dashes`
      );
    }
  });
});
