import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { EMPTY_RADAR_SIGNAL } from '../../../lib/deal-radar';
import {
  parseEcommerceUrlOrQuery,
  type MerchantOffer,
  type UrlInspectionResult,
} from '../../../lib/rate-domain';

const LOCALES = ['vi', 'en'] as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-inspect-ux-parity',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function stubCssExtension(): void {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
}

function messagesForLocale(locale: (typeof LOCALES)[number]) {
  return locale === 'vi' ? viMessages : enMessages;
}

function makeOffer(
  id: string,
  platform: string,
  priceCurrent: number,
  logoUrl?: string | null
): MerchantOffer {
  return {
    id,
    platform,
    title: `Offer ${id}`,
    price_current: priceCurrent,
    price_original: priceCurrent + 2_000_000,
    stock: 8,
    rating_star: 4.8,
    rating_count: 30,
    url: `https://shopee.vn/item-i.3828.${id}`,
    availability: 'in_stock',
    merchant: {
      id: `merchant-${id}`,
      name: `Shop ${id}`,
      platform,
      ...(logoUrl !== undefined ? { logo_url: logoUrl } : {}),
      is_official: true,
      rating_star: 4.8,
      follower_count: 5000,
      location: 'VN',
      risk_score: 10,
      dosafe_risk_score: 10,
      review_risk_score: 12,
      review_risk_breakdown: { total_reviews: 45 },
    },
  } as unknown as MerchantOffer;
}

const workspacePath = join(__dirname, '..', 'DeepInspectWorkspace.tsx');
const workspaceSrc = readFileSync(workspacePath, 'utf8');

describe('DeepInspectWorkspace source parity guards (DOS/Rate#3828)', () => {
  test('eliminates router.replace / useRouter double-fetch and wires popstate History API sync', () => {
    assert.doesNotMatch(
      workspaceSrc,
      /\buseRouter\b/,
      'DeepInspectWorkspace must not call useRouter (avoids duplicate force-dynamic SSR fetch)'
    );
    assert.doesNotMatch(
      workspaceSrc,
      /\brouter\.replace\s*\(/,
      'DeepInspectWorkspace must not call router.replace()'
    );
    assert.match(
      workspaceSrc,
      /\bpushState\b/,
      'DeepInspectWorkspace must support History API pushState'
    );
    assert.match(
      workspaceSrc,
      /\breplaceState\b/,
      'DeepInspectWorkspace must support History API replaceState'
    );
    assert.match(
      workspaceSrc,
      /window\.addEventListener\(\s*'popstate'/,
      'DeepInspectWorkspace must listen to window popstate events'
    );
    assert.match(
      workspaceSrc,
      /window\.removeEventListener\(\s*'popstate'/,
      'DeepInspectWorkspace must remove its window popstate listener on cleanup'
    );
  });

  test('replaces every internal <Link> with <IntentLink> and removes generic <BsShop>', () => {
    assert.doesNotMatch(
      workspaceSrc,
      /import\s*\{[^}]*\bLink\b[^}]*\}\s*from\s*'@\/lib\/navigation'/,
      'DeepInspectWorkspace must not import eager Link from @/lib/navigation'
    );
    assert.doesNotMatch(
      workspaceSrc,
      /<Link\b/,
      'Every internal link in DeepInspectWorkspace must use <IntentLink>'
    );
    const intentLinkMatches = workspaceSrc.match(/<IntentLink\b/g) ?? [];
    assert.ok(
      intentLinkMatches.length >= 5,
      'DeepInspectWorkspace should render all internal links as <IntentLink>'
    );
    assert.doesNotMatch(
      workspaceSrc,
      /\bBsShop\b/,
      'DeepInspectWorkspace must replace generic BsShop icon with <MerchantAvatar>'
    );
    const avatarMatches = workspaceSrc.match(/<MerchantAvatar\b/g) ?? [];
    assert.ok(
      avatarMatches.length >= 2,
      'DeepInspectWorkspace must render <MerchantAvatar> in both offers rows and merchant audit card'
    );
    assert.match(
      workspaceSrc,
      /\bpendingLiveSyncRef\b/,
      'DeepInspectWorkspace must guard mount live-URL reconciliation against React Strict Mode double-mount'
    );
  });

  test('contains zero em-dashes, en-dashes, or HTML dash entities', () => {
    for (const [label, src] of [
      ['DeepInspectWorkspace.tsx', workspaceSrc],
      ['deep-inspect-ux-parity.test.ts', readFileSync(__filename, 'utf8')],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${label} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});

describe('DeepInspectWorkspace URL & History API helpers (DOS/Rate#3828)', () => {
  test('isInspectPathname validates canonical inspect routes and rejects unsafe paths', async () => {
    stubCssExtension();
    const { isInspectPathname } = await import('../DeepInspectWorkspace');

    for (const valid of [
      '/inspect',
      '/inspect/',
      '/vi/inspect',
      '/en/inspect',
      '/cs/inspect/',
    ]) {
      assert.equal(isInspectPathname(valid), true, `accept ${valid}`);
    }

    for (const invalid of [
      '',
      '/',
      '/businesses',
      '/inspect/extra',
      '//evil.example/inspect',
      '/inspect?q=iphone',
      '/inspect#offers',
      '/inspect\\evil',
      '/inspect\n',
      '/inspect\u202E',
      '/inspect\uD800',
      '/'.repeat(3000),
      null,
      undefined,
      42,
    ]) {
      assert.equal(
        isInspectPathname(invalid),
        false,
        `reject ${String(invalid)}`
      );
    }
  });

  test('parseInspectQueryFromSearch parses q, falls back to legacy url, and sanitizes input', async () => {
    stubCssExtension();
    const { parseInspectQueryFromSearch } =
      await import('../DeepInspectWorkspace');

    assert.equal(parseInspectQueryFromSearch('?q=iphone+16'), 'iphone 16');
    assert.equal(
      parseInspectQueryFromSearch(
        '?q=https%3A%2F%2Fshopee.vn%2Fproduct%2F1%2F2'
      ),
      'https://shopee.vn/product/1/2'
    );
    assert.equal(
      parseInspectQueryFromSearch('?url=https%3A%2F%2Ftiki.vn%2Fitem-1'),
      'https://tiki.vn/item-1'
    );
    assert.equal(
      parseInspectQueryFromSearch('?q=airpods&url=https://shopee.vn/old'),
      'airpods'
    );
    assert.equal(
      parseInspectQueryFromSearch(new URLSearchParams('q=galaxy+s25')),
      'galaxy s25'
    );
    assert.equal(
      parseInspectQueryFromSearch('?q=%20%20iphone%0016%60pro%20'),
      "iphone 16'pro"
    );
    assert.equal(parseInspectQueryFromSearch(''), '');
    assert.equal(parseInspectQueryFromSearch('?utm_source=fb'), '');
    assert.equal(parseInspectQueryFromSearch(null), '');
    assert.equal(parseInspectQueryFromSearch(`?q=${'a'.repeat(20_000)}`), '');
  });

  test('buildInspectHistoryHref canonicalizes ?q=, drops legacy ?url=, preserves utm params and safe hash', async () => {
    stubCssExtension();
    const { buildInspectHistoryHref } = await import('../DeepInspectWorkspace');

    assert.equal(buildInspectHistoryHref(''), '/inspect');
    assert.equal(buildInspectHistoryHref('iphone 16'), '/inspect?q=iphone+16');
    assert.equal(
      buildInspectHistoryHref('https://shopee.vn/product/1/2'),
      '/inspect?q=https%3A%2F%2Fshopee.vn%2Fproduct%2F1%2F2'
    );
    assert.equal(
      buildInspectHistoryHref('airpods pro', {
        currentSearch: '?utm_source=google&url=old-link&__proto__=bad',
        hash: '#offers',
      }),
      '/inspect?utm_source=google&q=airpods+pro#offers'
    );
    assert.equal(
      buildInspectHistoryHref('', {
        currentSearch: '?utm_medium=cpc&q=old',
        hash: 'not-a-hash',
      }),
      '/inspect?utm_medium=cpc'
    );
    assert.equal(
      buildInspectHistoryHref('iphone\uD80016', { hash: '#bad\uD800' }),
      '/inspect?q=iphone16'
    );

    // Surrogate pair crossing the hash length limit (2048) never leaves a lone high surrogate.
    const longEmojiHash = `#${'a'.repeat(2046)}\uD83D\uDE00tail`;
    const builtLongHash = buildInspectHistoryHref('iphone 16', {
      hash: longEmojiHash,
    });
    assert.doesNotThrow(() => encodeURIComponent(builtLongHash));
    assert.ok(builtLongHash.startsWith('/inspect?q=iphone+16#'));

    // Bounded scan stops iterating large URLSearchParams inputs cleanly.
    const oversizedParams = new URLSearchParams();
    for (let i = 0; i < 600; i += 1) {
      oversizedParams.append('q', `dup-${i}`);
    }
    oversizedParams.append('utm_late', 'after-scan-limit');
    assert.equal(
      buildInspectHistoryHref('iphone 16', { currentSearch: oversizedParams }),
      '/inspect?q=iphone+16'
    );
  });

  test('sanitizeInspectQuery strips lone surrogates and truncates safely on UTF-16 boundaries', async () => {
    stubCssExtension();
    const { sanitizeInspectQuery } = await import('../DeepInspectWorkspace');

    assert.equal(
      sanitizeInspectQuery('iphone\uD800\u0000\uDC0016'),
      'iphone 16'
    );
    const boundaryEmojiQuery = `${'a'.repeat(511)}\uD83D\uDE00`;
    const truncated = sanitizeInspectQuery(boundaryEmojiQuery);
    assert.equal(truncated.length, 511);
    assert.doesNotThrow(() => encodeURIComponent(truncated));
  });

  test('syncInspectHistory pushes new queries, replaces on canonicalization, and skips exact no-ops', async () => {
    stubCssExtension();
    const { syncInspectHistory } = await import('../DeepInspectWorkspace');

    const calls: Array<{
      method: 'push' | 'replace';
      state: unknown;
      url: string;
    }> = [];
    const savedState = { __NA: true, tree: 'inspect' };
    const makeHistory = () => ({
      state: savedState,
      pushState: (
        data: unknown,
        _unused: string,
        url?: string | URL | null
      ) => {
        calls.push({ method: 'push', state: data, url: String(url ?? '') });
      },
      replaceState: (
        data: unknown,
        _unused: string,
        url?: string | URL | null
      ) => {
        calls.push({ method: 'replace', state: data, url: String(url ?? '') });
      },
    });

    // 1. Submitting a new query from bare /inspect pushes a new history entry.
    const mode1 = syncInspectHistory(
      { pathname: '/inspect', search: '', hash: '' },
      makeHistory(),
      'iphone 16',
      'push'
    );
    assert.equal(mode1, 'push');
    assert.deepEqual(calls.at(-1), {
      method: 'push',
      state: savedState,
      url: '/inspect?q=iphone+16',
    });

    // 2. Re-submitting the exact same canonical URL is a no-op (no duplicate entry).
    const prevCount = calls.length;
    const mode2 = syncInspectHistory(
      { pathname: '/inspect', search: '?q=iphone+16', hash: '' },
      makeHistory(),
      'iphone 16',
      'push'
    );
    assert.equal(mode2, null);
    assert.equal(calls.length, prevCount);

    // 3. Re-submitting same query with legacy ?url= or %20 encoding uses replaceState instead of pushing.
    const mode3 = syncInspectHistory(
      { pathname: '/inspect', search: '?url=iphone%2016', hash: '' },
      makeHistory(),
      'iphone 16',
      'push'
    );
    assert.equal(mode3, 'replace');
    assert.deepEqual(calls.at(-1), {
      method: 'replace',
      state: savedState,
      url: '/inspect?q=iphone+16',
    });

    // 4. Submitting a distinct second query pushes a second history entry while preserving utm + hash.
    const mode4 = syncInspectHistory(
      {
        pathname: '/inspect',
        search: '?utm_source=ext&q=iphone+16',
        hash: '#offers',
      },
      makeHistory(),
      'galaxy s25',
      'push'
    );
    assert.equal(mode4, 'push');
    assert.deepEqual(calls.at(-1), {
      method: 'push',
      state: savedState,
      url: '/inspect?utm_source=ext&q=galaxy+s25#offers',
    });

    // 5. Explicit replace mode uses replaceState even for a different query.
    const mode5 = syncInspectHistory(
      { pathname: '/inspect', search: '?q=iphone+16', hash: '' },
      makeHistory(),
      'macbook air',
      'replace'
    );
    assert.equal(mode5, 'replace');
    assert.deepEqual(calls.at(-1), {
      method: 'replace',
      state: savedState,
      url: '/inspect?q=macbook+air',
    });

    // 5b. Canonicalizing a locale-prefixed pathname with the same query uses replaceState.
    const mode5b = syncInspectHistory(
      { pathname: '/en/inspect', search: '?q=iphone+16', hash: '' },
      makeHistory(),
      'iphone 16',
      'push'
    );
    assert.equal(mode5b, 'replace');
    assert.deepEqual(calls.at(-1), {
      method: 'replace',
      state: savedState,
      url: '/inspect?q=iphone+16',
    });

    // 5c. Clearing query pushes canonical bare /inspect.
    const mode5c = syncInspectHistory(
      { pathname: '/inspect', search: '?q=iphone+16', hash: '' },
      makeHistory(),
      '',
      'push'
    );
    assert.equal(mode5c, 'push');
    assert.deepEqual(calls.at(-1), {
      method: 'push',
      state: savedState,
      url: '/inspect',
    });

    // 6. Rejects non-/inspect pathnames and throwing history safely.
    assert.equal(
      syncInspectHistory(
        { pathname: '/smartphones/iphone-16', search: '', hash: '' },
        makeHistory(),
        'iphone 16'
      ),
      null
    );
    assert.equal(
      syncInspectHistory(
        { pathname: '/inspect', search: '', hash: '' },
        {
          state: null,
          pushState: () => {
            throw new Error('SecurityError');
          },
          replaceState: () => {
            throw new Error('SecurityError');
          },
        },
        'iphone 16'
      ),
      null
    );
  });

  test('resolveInspectPopStateAction handles Back/Forward inspect, restore_initial, clear, and ignore', async () => {
    stubCssExtension();
    const { resolveInspectPopStateAction } =
      await import('../DeepInspectWorkspace');

    // Navigating away from /inspect is ignored.
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/smartphones/iphone-16',
        search: '?q=iphone',
        currentCommittedQuery: 'galaxy s25',
        initialQuery: '',
        hasInitialInspection: true,
      }),
      { kind: 'ignore' }
    );

    // Back/Forward to a different ?q= triggers inspection.
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '?q=iphone+16',
        currentCommittedQuery: 'galaxy s25',
        initialQuery: '',
        hasInitialInspection: true,
      }),
      { kind: 'inspect', query: 'iphone 16' }
    );

    // Back/Forward to a legacy ?url= entry also triggers inspection.
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '?url=https%3A%2F%2Fshopee.vn%2Fproduct%2F1%2F2',
        currentCommittedQuery: 'galaxy s25',
        initialQuery: '',
        hasInitialInspection: true,
      }),
      { kind: 'inspect', query: 'https://shopee.vn/product/1/2' }
    );

    // Hash-only change with same ?q= is ignored.
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '?q=iphone+16',
        currentCommittedQuery: 'iphone 16',
        initialQuery: '',
        hasInitialInspection: true,
      }),
      { kind: 'ignore' }
    );

    // Back to bare /inspect when originally SSR-rendered with default sample restores initial state.
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '',
        currentCommittedQuery: 'iphone 16',
        initialQuery: '',
        hasInitialInspection: true,
        defaultSampleQuery: 'https://shopee.vn/default-sample',
      }),
      { kind: 'restore_initial', query: 'https://shopee.vn/default-sample' }
    );

    // Back to bare /inspect when originally loaded with a specific ?q= clears cleanly.
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '',
        currentCommittedQuery: 'galaxy s25',
        initialQuery: 'iphone 16',
        hasInitialInspection: true,
      }),
      { kind: 'clear' }
    );

    // Back to bare /inspect when no initialInspection existed clears cleanly.
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '',
        currentCommittedQuery: 'galaxy s25',
        initialQuery: '',
        hasInitialInspection: false,
      }),
      { kind: 'clear' }
    );

    // Already on bare /inspect -> ignore.
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '',
        currentCommittedQuery: '',
        initialQuery: '',
        hasInitialInspection: true,
      }),
      { kind: 'ignore' }
    );

    // Back/Forward to a 15-digit IMEI, prefixed IMEI, or 16-digit IMEISV switches
    // to local origin mode and strips the history URL without backend inspect.
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '?q=490154203237518',
        currentCommittedQuery: 'galaxy s25',
        initialQuery: '',
        hasInitialInspection: true,
      }),
      { kind: 'origin', query: '490154203237518', stripHistory: true }
    );
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '?q=IMEI%3A+490154203237518',
        currentCommittedQuery: '',
        initialQuery: '',
        hasInitialInspection: true,
      }),
      { kind: 'origin', query: 'IMEI: 490154203237518', stripHistory: true }
    );
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '?q=4901542032375101',
        currentCommittedQuery: '',
        initialQuery: '',
        hasInitialInspection: true,
      }),
      { kind: 'origin', query: '4901542032375101', stripHistory: true }
    );

    // Back/Forward to a retail barcode switches to origin mode without backend inspect.
    assert.deepEqual(
      resolveInspectPopStateAction({
        pathname: '/inspect',
        search: '?q=8934588012112',
        currentCommittedQuery: 'galaxy s25',
        initialQuery: '',
        hasInitialInspection: true,
      }),
      { kind: 'origin', query: '8934588012112', stripHistory: false }
    );
  });
});

describe('DeepInspectWorkspace merchant logo resolution & SSR rendering (DOS/Rate#3828)', () => {
  test('resolveInspectMerchantLogoUrl and resolveInspectOfferMerchantLogoUrl sanitize and scope fallbacks', async () => {
    stubCssExtension();
    const {
      resolveInspectMerchantLogoUrl,
      resolveInspectOfferMerchantLogoUrl,
    } = await import('../DeepInspectWorkspace');

    assert.equal(
      resolveInspectMerchantLogoUrl({
        logo_url: 'https://cdn.cellphones.com.vn/logo.png',
      }),
      'https://cdn.cellphones.com.vn/logo.png'
    );
    assert.equal(
      resolveInspectMerchantLogoUrl({
        metadata: { logo_url: 'https://cdn.fptshop.com.vn/logo.webp' },
      }),
      'https://cdn.fptshop.com.vn/logo.webp'
    );
    assert.equal(
      resolveInspectMerchantLogoUrl({
        logo_url: 'http://insecure.example/logo.png',
      }),
      null
    );
    assert.equal(
      resolveInspectMerchantLogoUrl({
        logo_url: 'javascript:alert(1)',
      }),
      null
    );

    // Offer with own logo_url uses it directly.
    assert.equal(
      resolveInspectOfferMerchantLogoUrl(
        {
          merchant: {
            id: 'm-1',
            logo_url: 'https://cdn.shopee.vn/shop-1.png',
          } as unknown as { id: string },
        },
        { id: 'm-1', logo_url: 'https://cdn.shopee.vn/other.png' }
      ),
      'https://cdn.shopee.vn/shop-1.png'
    );

    // Offer without logo_url inherits merchantProfile logo_url ONLY when IDs match.
    assert.equal(
      resolveInspectOfferMerchantLogoUrl(
        { merchant: { id: 'm-1' } },
        { id: 'm-1', logo_url: 'https://cdn.shopee.vn/profile-logo.png' }
      ),
      'https://cdn.shopee.vn/profile-logo.png'
    );
    assert.equal(
      resolveInspectOfferMerchantLogoUrl(
        { merchant: { id: 'm-2' } },
        { id: 'm-1', logo_url: 'https://cdn.shopee.vn/profile-logo.png' }
      ),
      null
    );
  });

  test('SSR renders real MerchantAvatar logos with fallback, IntentLinks, and 5-star ratings across vi, en, cs', async () => {
    stubCssExtension();
    const { default: DeepInspectWorkspace } =
      await import('../DeepInspectWorkspace');

    const logoShopA = 'https://cdn.shop-a.example/logo.png';
    const logoShopB = 'https://cdn.shop-b.example/avatar.webp';
    const offerWithLogo = makeOffer('alpha', 'shopee', 19_990_000, logoShopA);
    const offerFallback = makeOffer('beta', 'lazada', 20_490_000, null);
    const offerUnsafeLogo = makeOffer(
      'gamma',
      'tiki',
      21_000_000,
      'http://evil.example/insecure.png'
    );

    for (const locale of LOCALES) {
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pickClientMessages(
                messagesForLocale(locale) as unknown as Record<string, unknown>,
                'inspect'
              ),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(DeepInspectWorkspace, {
              initialQuery: 'iphone-16',
              initialInspection: {
                query: 'iphone-16',
                matchedType: 'product_listing',
                parsedUrl: parseEcommerceUrlOrQuery('iphone-16'),
                masterProduct: {
                  id: 'mp-3828',
                  slug: 'iphone-16',
                  name: 'iPhone 16',
                  brand: 'Apple',
                  model: 'iPhone 16',
                  model_key: 'apple_iphone_16',
                  entity_type: 'product',
                  min_price: 19_990_000,
                  max_price: 21_000_000,
                  merchant_count: 3,
                  rating_score: 4.7,
                  expert_rating: 4.4,
                  expert_criteria_scores: { overall: 8.8 },
                  authentic_review_count: 95,
                  total_reviews: 95,
                  status: 'published',
                  metadata: { category_slug: 'smartphones' },
                } as unknown as NonNullable<
                  UrlInspectionResult['masterProduct']
                >,
                matchedOffer: offerWithLogo,
                allOffers: [offerWithLogo, offerFallback, offerUnsafeLogo],
                discountAnalysis: null,
                priceHistory: null,
                radarSignal: EMPTY_RADAR_SIGNAL,
                reviewSummary: null,
                merchantProfile: {
                  id: 'merchant-profile-3828',
                  name: 'Flagship Audio Store',
                  platform: 'shopee',
                  platform_shop_id: '382801',
                  logo_url: logoShopB,
                  is_official: true,
                  trust_score: 94,
                  dosafe_risk_score: 6,
                  dosafe_risk_known: true,
                  review_risk_score: 10,
                  review_risk_breakdown: { total_reviews: 45 },
                } as unknown as NonNullable<
                  UrlInspectionResult['merchantProfile']
                >,
                suggestions: [],
              },
            })
          )
        )
      );

      // Both offers row and merchant audit card render real logos via MerchantAvatar.
      assert.ok(
        html.includes(`src="${logoShopA}"`),
        `${locale}: offers row renders real merchant logo_url`
      );
      assert.ok(
        html.includes(`src="${logoShopB}"`),
        `${locale}: merchant audit card renders real merchant logo_url`
      );
      const logoAvatarCount = (html.match(/data-merchant-avatar="logo"/g) ?? [])
        .length;
      assert.equal(
        logoAvatarCount,
        2,
        `${locale}: expected 2 real MerchantAvatar logo containers (1 offer + 1 audit card)`
      );

      // Offers without valid HTTPS logo_url fall back cleanly to StoreLogoIcon.
      assert.ok(
        html.includes('data-store-brand="lazada"'),
        `${locale}: null logo_url offer falls back to StoreLogoIcon`
      );
      assert.ok(
        html.includes('data-store-brand="tiki"'),
        `${locale}: insecure logo_url offer falls back to StoreLogoIcon`
      );
      assert.equal(
        html.includes('http://evil.example/insecure.png'),
        false,
        `${locale}: insecure logo_url must never render in img src`
      );

      // Internal links render expected hrefs.
      assert.ok(
        html.includes('href="/smartphones/iphone-16"'),
        `${locale}: renders product IntentLink`
      );
      assert.ok(
        html.includes('href="/merchants/merchant-alpha"'),
        `${locale}: renders offer merchant IntentLink`
      );
      assert.ok(
        html.includes('href="/merchants/merchant-profile-3828"'),
        `${locale}: renders audit card merchant IntentLink`
      );

      // 5-star ratings only (zero /10 user-visible scores).
      assert.ok(
        html.includes('rate-stars') && html.includes('rate-expert-stars'),
        `${locale}: renders 5-star buyer and expert ratings`
      );
      const visibleHtml = html.replace(/<svg[\s\S]*?<\/svg>/g, '');
      assert.equal(
        /\d\/10(?![0-9])/.test(visibleHtml) ||
          visibleHtml.includes('8.8') ||
          visibleHtml.includes('8,8'),
        false,
        `${locale}: must never display /10 expert scores`
      );
    }
  });
});

describe('DeepInspectWorkspace rapid Back/Forward abort race guard (DOS/Rate#3828)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('out-of-order responses during rapid Back/Forward and clear never overwrite state', async () => {
    stubCssExtension();
    const { startDeepInspectionFetch } =
      await import('../DeepInspectWorkspace');

    const inspectAbortRef: { current: AbortController | null } = {
      current: null,
    };
    let requestSeq = 0;
    let loading = false;
    let activeResult: UrlInspectionResult | null = null;
    let bodyACancelled = false;
    let bodyBCancelled = false;
    let resolveA!: (res: Response) => void;
    let resolveB!: (res: Response) => void;

    let callCount = 0;
    globalThis.fetch = (() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveA = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        resolveB = resolve;
      });
    }) as typeof fetch;

    const launch = (query: string) => {
      const seq = ++requestSeq;
      const isCurrentSeq = () => requestSeq === seq;
      return startDeepInspectionFetch(query, 'vi', inspectAbortRef, {
        isMounted: isCurrentSeq,
        onStart: () => {
          if (!isCurrentSeq()) return;
          loading = true;
        },
        onSuccess: (data) => {
          if (!isCurrentSeq()) return;
          activeResult = data;
        },
        onInspectError: () => {},
        onNetworkError: () => {},
        onClearLoading: () => {
          if (!isCurrentSeq()) return;
          loading = false;
        },
      });
    };

    const pA = launch('iphone 16');
    const pB = launch('galaxy s25');
    assert.equal(loading, true);

    // User clicks Back to bare /inspect (clear/restore_initial) while both A and B are in flight.
    requestSeq += 1;
    inspectAbortRef.current?.abort();
    inspectAbortRef.current = null;
    loading = false;
    activeResult = null;

    // Both stale fetches resolve out of order after the popstate clear.
    resolveB({
      ok: true,
      body: {
        cancel: () => {
          bodyBCancelled = true;
          return Promise.resolve();
        },
      },
      json: async () => ({ ok: true, data: { query: 'galaxy s25' } }),
    } as unknown as Response);
    resolveA({
      ok: true,
      body: {
        cancel: () => {
          bodyACancelled = true;
          return Promise.resolve();
        },
      },
      json: async () => ({ ok: true, data: { query: 'iphone 16' } }),
    } as unknown as Response);

    await Promise.all([pA, pB]);

    assert.equal(bodyACancelled, true);
    assert.equal(bodyBCancelled, true);
    assert.equal(activeResult, null);
    assert.equal(loading, false);
  });
});
