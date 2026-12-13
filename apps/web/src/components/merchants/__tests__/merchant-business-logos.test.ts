import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';

import {
  MAX_MERCHANT_LOGO_URL_LENGTH,
  extractMerchantLogoUrl,
  sanitizeMerchantLogoUrl,
} from '@/lib/merchant-logo';
import { pickClientMessages } from '@/lib/client-messages';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import MerchantAvatar from '../MerchantAvatar';
import MerchantDirectoryExplorer, {
  sanitizeMerchantDirectoryItem,
  sanitizeMerchantDirectoryItems,
  type MerchantDirectoryExplorerItem,
} from '../MerchantDirectoryExplorer';
import BusinessLogoImage from '../../business/BusinessLogoImage';
import BusinessDirectoryView from '../../business/BusinessDirectoryView';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-merchant-business-logos',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone?: string;
  children?: React.ReactNode;
}>;

function makeMerchantItem(
  overrides: Partial<MerchantDirectoryExplorerItem> = {}
): MerchantDirectoryExplorerItem {
  return {
    id: '11111111-1111-4111-8111-111111113788',
    platform: 'shopee',
    platform_shop_id: 'shop-3788',
    name: 'Anker Official Store',
    slug: 'anker-official-store',
    url: 'https://shopee.vn/anker_official',
    logo_url: null,
    is_official: true,
    rating_star: 4.9,
    follower_count: 120_000,
    location: 'Ho Chi Minh City',
    dosafe_risk_score: 5,
    dosafe_risk_known: true,
    review_risk_score: 8,
    risk_score: 8,
    trust_score: 92,
    product_count: 30,
    min_price: 290_000,
    max_price: 2_990_000,
    review_risk_breakdown: {
      total_reviews: 100,
      authentic_count: 94,
      coin_spam_count: 4,
      seeding_fake_count: 2,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 6,
    },
    updated_at: '2026-12-13T00:00:00Z',
    activeFakeDiscountCount: 0,
    ...overrides,
  };
}

function makeBusinessProfile(
  overrides: Partial<PublicBusinessProfile> = {}
): PublicBusinessProfile {
  return {
    id: '22222222-2222-4222-8222-222222223788',
    slug: 'anker-vietnam',
    name: 'Anker Vietnam',
    legal_name: 'Anker Innovations Vietnam Co., Ltd.',
    primary_type: 'brand',
    business_roles: ['brand', 'seller'],
    country_code: 'VN',
    website_url: 'https://anker.vn',
    primary_domain: 'anker.vn',
    additional_domains: [],
    logo_url: null,
    description: 'Official charging and audio accessories brand in Vietnam.',
    verification_status: 'verified',
    domain_verified_at: '2026-12-01T00:00:00.000Z',
    verified_at: '2026-12-01T00:00:00.000Z',
    approved_listing_count: 8,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Merchant & Business real logos (DOS/Rate#3788)', () => {
  test('sanitizeMerchantLogoUrl accepts valid public HTTPS URLs and rejects all unsafe schemes, hosts, credentials, and control chars', () => {
    const validUrls = [
      'https://cdn.rate.vn/logos/anker.webp',
      '  https://cf.shopee.vn/file/vn-11134216-7r98o-logo.webp?v=2  ',
      'https://gulptwduchsjcsbndmua.supabase.co/storage/v1/object/public/logos/shop.webp',
      'https://media.example.com:443/brand/logo.png',
      'https://cdn.example.com/logo.png?label=a/../b',
    ];
    assert.equal(
      sanitizeMerchantLogoUrl(validUrls[0]),
      'https://cdn.rate.vn/logos/anker.webp'
    );
    assert.equal(
      sanitizeMerchantLogoUrl(validUrls[1]),
      'https://cf.shopee.vn/file/vn-11134216-7r98o-logo.webp?v=2'
    );
    assert.equal(
      sanitizeMerchantLogoUrl(validUrls[2]),
      'https://gulptwduchsjcsbndmua.supabase.co/storage/v1/object/public/logos/shop.webp'
    );
    assert.equal(
      sanitizeMerchantLogoUrl(validUrls[3]),
      'https://media.example.com/brand/logo.png'
    );
    assert.equal(
      sanitizeMerchantLogoUrl(validUrls[4]),
      'https://cdn.example.com/logo.png?label=a/../b'
    );

    const overlongUrl = `https://cdn.rate.vn/${'a'.repeat(MAX_MERCHANT_LOGO_URL_LENGTH)}`;
    const invalidInputs: unknown[] = [
      null,
      undefined,
      '',
      '   ',
      123,
      true,
      {},
      [],
      Symbol('logo'),
      'http://cdn.rate.vn/logo.png',
      'javascript:alert(1)',
      'data:image/svg+xml,<svg/>',
      'blob:https://rate.vn/abc',
      'file:///etc/passwd',
      'ftp://cdn.rate.vn/logo.png',
      '/img/logo.png',
      '//cdn.rate.vn/logo.png',
      'https://user:pass@cdn.rate.vn/logo.png',
      'https://user@cdn.rate.vn/logo.png',
      'https://cdn.rate.vn:8443/logo.png',
      'https://cdn.rate.vn/logo\u0000.png',
      'https://cdn.rate.vn/logo\n.png',
      'https://cdn.rate.vn/logo\u202E.png',
      'https://cdn.rate.vn/logo\uD800.png',
      'https://cdn.rate.vn/logo\uDC00.png',
      'https://cdn.rate.vn/has space.png',
      'https://cdn.rate.vn/a\\b.png',
      'https://cdn.rate.vn/a/../secret.png',
      'https://cdn.rate.vn/%2e%2e/secret.png',
      'https://localhost/logo.png',
      'https://shop.localhost/logo.png',
      'https://printer.local/logo.png',
      'https://service.internal/logo.png',
      'https://router.lan/logo.png',
      'https://intranet/logo.png',
      'https://127.0.0.1/logo.png',
      'https://0x7f000001/logo.png',
      'https://10.0.0.1/logo.png',
      'https://172.16.5.1/logo.png',
      'https://192.168.1.10/logo.png',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/logo.png',
      'https://0.0.0.0/logo.png',
      'https://192.88.99.1/logo.png',
      'https://8.8.8.8/logo.png',
      'https://224.0.0.1/logo.png',
      'https://[::1]/logo.png',
      'https://[fe80::1]/logo.png',
      'https://[fc00::1]/logo.png',
      'https://[::ffff:127.0.0.1]/logo.png',
      'https://cdn.rate.vn./logo.png',
      overlongUrl,
    ];
    for (const bad of invalidInputs) {
      assert.equal(
        sanitizeMerchantLogoUrl(bad),
        null,
        `expected sanitizeMerchantLogoUrl to reject ${String(bad).slice(0, 80)}`
      );
    }
  });

  test('extractMerchantLogoUrl enforces direct logo_url > metadata.logo_url > metadata.avatar_url and blocks prototype pollution', () => {
    // 1. Direct row.logo_url wins over metadata fields
    assert.equal(
      extractMerchantLogoUrl({
        logo_url: 'https://cdn.rate.vn/direct.webp',
        metadata: {
          logo_url: 'https://cdn.rate.vn/meta-logo.webp',
          avatar_url: 'https://cdn.rate.vn/meta-avatar.webp',
        },
      }),
      'https://cdn.rate.vn/direct.webp'
    );

    // 2. Falls through invalid direct logo_url to metadata.logo_url
    assert.equal(
      extractMerchantLogoUrl({
        logo_url: 'http://insecure.example.com/direct.png',
        metadata: {
          logo_url: 'https://cdn.rate.vn/meta-logo.webp',
          avatar_url: 'https://cdn.rate.vn/meta-avatar.webp',
        },
      }),
      'https://cdn.rate.vn/meta-logo.webp'
    );

    // 3. Falls through absent/invalid metadata.logo_url to metadata.avatar_url
    assert.equal(
      extractMerchantLogoUrl({
        metadata: {
          logo_url: 'javascript:alert(1)',
          avatar_url: 'https://cf.shopee.vn/file/shop-avatar.webp',
        },
      }),
      'https://cf.shopee.vn/file/shop-avatar.webp'
    );

    // 4. Returns null when none are valid HTTPS
    assert.equal(
      extractMerchantLogoUrl({
        logo_url: null,
        metadata: {
          logo_url: 'http://example.com/a.png',
          avatar_url: 'https://127.0.0.1/a.png',
        },
      }),
      null
    );
    assert.equal(extractMerchantLogoUrl(null), null);
    assert.equal(extractMerchantLogoUrl([]), null);

    // 5. Ignores inherited prototype properties and survives throwing getters / revoked Proxies
    const inheritedRow = Object.create({
      logo_url: 'https://evil.example.com/inherited.png',
      metadata: { logo_url: 'https://evil.example.com/inherited-meta.png' },
    }) as Record<string, unknown>;
    assert.equal(extractMerchantLogoUrl(inheritedRow), null);

    const inheritedMeta = Object.create({
      logo_url: 'https://evil.example.com/meta-proto.png',
      avatar_url: 'https://evil.example.com/avatar-proto.png',
    }) as Record<string, unknown>;
    assert.equal(extractMerchantLogoUrl({ metadata: inheritedMeta }), null);

    const proto = Object.prototype as Record<string, unknown>;
    const prevDesc = Object.getOwnPropertyDescriptor(proto, 'logo_url');
    try {
      Object.defineProperty(proto, 'logo_url', {
        value: 'https://evil.example.com/polluted.png',
        configurable: true,
        writable: true,
      });
      assert.equal(extractMerchantLogoUrl({ metadata: {} }), null);
    } finally {
      if (prevDesc) Object.defineProperty(proto, 'logo_url', prevDesc);
      else delete proto.logo_url;
    }

    const throwingRow: Record<string, unknown> = {};
    Object.defineProperty(throwingRow, 'logo_url', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    Object.defineProperty(throwingRow, 'metadata', {
      enumerable: true,
      get() {
        throw new Error('boom-meta');
      },
    });
    assert.equal(extractMerchantLogoUrl(throwingRow), null);

    const { proxy, revoke } = Proxy.revocable(
      { logo_url: 'https://cdn.rate.vn/revoked.webp' },
      {}
    );
    revoke();
    assert.equal(extractMerchantLogoUrl(proxy), null);
  });

  test('getMerchantsList and getMerchantProfileBase extract sanitized logo_url from Supabase rows without selecting an unmigrated logo_url column', async () => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const origFetch = globalThis.fetch;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'stub-anon-key';

    const recordedQueries: string[] = [];
    const shopDirectId = '11111111-1111-4111-8111-111111110001';
    const shopMetaLogoId = '11111111-1111-4111-8111-111111110002';
    const shopMetaAvatarId = '11111111-1111-4111-8111-111111110003';
    const shopUnsafeId = '11111111-1111-4111-8111-111111110004';

    const stubRows = [
      {
        id: shopDirectId,
        platform: 'shopee',
        platform_shop_id: 'shop-direct',
        name: 'Direct Logo Shop',
        slug: 'direct-logo-shop',
        url: 'https://shopee.vn/direct',
        logo_url: 'https://cdn.rate.vn/logos/direct.webp',
        is_official: true,
        rating_star: 4.9,
        follower_count: 10_000,
        location: 'HCM',
        risk_score: 5,
        review_risk_score: 5,
        review_risk_breakdown: null,
        metadata: {
          logo_url: 'https://cdn.rate.vn/logos/meta-ignored.webp',
          avatar_url: 'https://cdn.rate.vn/logos/avatar-ignored.webp',
        },
        updated_at: '2026-12-13T00:00:00Z',
      },
      {
        id: shopMetaLogoId,
        platform: 'lazada',
        platform_shop_id: 'shop-meta-logo',
        name: 'Metadata Logo Shop',
        slug: 'metadata-logo-shop',
        url: 'https://lazada.vn/shop/meta',
        is_official: true,
        rating_star: 4.8,
        follower_count: 8_000,
        location: 'HN',
        risk_score: 10,
        review_risk_score: 8,
        review_risk_breakdown: null,
        metadata: {
          logo_url: 'https://cdn.rate.vn/logos/meta-logo.webp',
          avatar_url: 'https://cdn.rate.vn/logos/avatar-ignored.webp',
        },
        updated_at: '2026-12-13T00:00:00Z',
      },
      {
        id: shopMetaAvatarId,
        platform: 'tiki',
        platform_shop_id: 'shop-meta-avatar',
        name: 'Metadata Avatar Shop',
        slug: 'metadata-avatar-shop',
        url: 'https://tiki.vn/cua-hang/avatar',
        is_official: false,
        rating_star: 4.7,
        follower_count: 5_000,
        location: 'DN',
        risk_score: 12,
        review_risk_score: 9,
        review_risk_breakdown: null,
        metadata: {
          logo_url: 'http://insecure.example.com/blocked.png',
          avatar_url:
            'https://salt.tikicdn.com/cache/w220/ts/seller/avatar.webp',
        },
        updated_at: '2026-12-13T00:00:00Z',
      },
      {
        id: shopUnsafeId,
        platform: 'shopee',
        platform_shop_id: 'shop-unsafe',
        name: 'Unsafe Logo Shop',
        slug: 'unsafe-logo-shop',
        url: 'https://shopee.vn/unsafe',
        is_official: false,
        rating_star: 4.0,
        follower_count: 100,
        location: 'HCM',
        risk_score: 20,
        review_risk_score: 20,
        review_risk_breakdown: null,
        metadata: {
          logo_url: 'javascript:alert(1)',
          avatar_url: 'https://127.0.0.1/private.png',
        },
        updated_at: '2026-12-13T00:00:00Z',
      },
    ];

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      const table = url.pathname.replace('/rest/v1/', '');
      const decodedSearch = decodeURIComponent(url.search);
      const acceptHeader = new Headers(init?.headers).get('accept') ?? '';
      if (table === 'merchants') {
        recordedQueries.push(decodedSearch);
        if (decodedSearch.includes(`id=eq.${shopMetaAvatarId}`)) {
          const payload = acceptHeader.includes('vnd.pgrst.object+json')
            ? stubRows[2]
            : [stubRows[2]];
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: {
              'content-type': acceptHeader.includes('vnd.pgrst.object+json')
                ? 'application/vnd.pgrst.object+json'
                : 'application/json',
            },
          });
        }
        const offset = Number(url.searchParams.get('offset') ?? 0);
        return new Response(JSON.stringify(offset > 0 ? [] : stubRows), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const { getMerchantProfileBase, getMerchantsList } =
        await import('@/lib/rate-api');

      const merchants = await getMerchantsList({ limit: 50 });
      const byId = new Map(merchants.map((m) => [m.id, m]));
      assert.equal(
        byId.get(shopDirectId)?.logo_url,
        'https://cdn.rate.vn/logos/direct.webp'
      );
      assert.equal(
        byId.get(shopMetaLogoId)?.logo_url,
        'https://cdn.rate.vn/logos/meta-logo.webp'
      );
      assert.equal(
        byId.get(shopMetaAvatarId)?.logo_url,
        'https://salt.tikicdn.com/cache/w220/ts/seller/avatar.webp'
      );
      assert.equal(byId.get(shopUnsafeId)?.logo_url, null);

      const base = await getMerchantProfileBase(shopMetaAvatarId);
      assert.equal(
        base?.profile.logo_url,
        'https://salt.tikicdn.com/cache/w220/ts/seller/avatar.webp'
      );

      assert.ok(recordedQueries.length >= 2);
      for (const query of recordedQueries) {
        assert.match(query, /\bmetadata\b/);
        assert.doesNotMatch(
          query,
          /select=[^&]*\blogo_url\b/,
          'merchants SELECT must read metadata rather than an unmigrated logo_url column'
        );
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevKey === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
    }
  });

  test('MerchantAvatar renders real HTTPS logo + compact platform corner badge, and falls back to StoreLogoIcon when absent or invalid', () => {
    const withLogoHtml = renderToStaticMarkup(
      React.createElement(MerchantAvatar, {
        name: 'Anker Official\u0007 Store',
        platform: 'shopee',
        logoUrl: 'https://cdn.rate.vn/logos/anker.webp',
        size: 'lg',
      })
    );

    assert.match(withLogoHtml, /^<span\b[^>]*data-merchant-avatar="logo"/);
    assert.ok(
      !withLogoHtml.includes('<div'),
      'MerchantAvatar must use phrasing <span> elements so CSS > div selectors stay intact'
    );
    assert.match(
      withLogoHtml,
      /<img\b[^>]*src="https:\/\/cdn\.rate\.vn\/logos\/anker\.webp"/
    );
    assert.match(withLogoHtml, /\balt="Anker Official Store"/);
    assert.match(withLogoHtml, /\bloading="lazy"/);
    assert.match(withLogoHtml, /\bdecoding="async"/);
    assert.match(withLogoHtml, /\breferrerpolicy="no-referrer"/i);
    assert.match(withLogoHtml, /\bdata-rate-image=""/);
    assert.match(withLogoHtml, /\bbg-white\b/);
    assert.match(withLogoHtml, /\bobject-contain\b/);
    assert.doesNotMatch(withLogoHtml, /\bobject-cover\b/);
    assert.match(withLogoHtml, /data-merchant-avatar-badge=""/);
    assert.match(withLogoHtml, /h-\[16px\] w-\[16px\]/);
    assert.match(withLogoHtml, /data-store-brand="shopee"/);

    // Compact sm (20x20) omits the 16px corner badge so the real logo remains visible.
    const smLogoHtml = renderToStaticMarkup(
      React.createElement(MerchantAvatar, {
        name: 'Anker Official Store',
        platform: 'shopee',
        logoUrl: 'https://cdn.rate.vn/logos/anker.webp',
        size: 'sm',
        loading: 'eager',
      })
    );
    assert.match(smLogoHtml, /\bloading="eager"/);
    assert.equal(smLogoHtml.includes('data-merchant-avatar-badge'), false);

    // Fallback when absent or unsafe: renders bare StoreLogoIcon with zero <img>
    for (const badLogo of [
      null,
      undefined,
      'http://cdn.rate.vn/insecure.png',
      'javascript:alert(1)',
      'https://127.0.0.1/local.png',
    ]) {
      const fallbackHtml = renderToStaticMarkup(
        React.createElement(MerchantAvatar, {
          name: 'Fallback Shop',
          platform: 'lazada',
          logoUrl: badLogo,
          size: 'xl',
        })
      );
      assert.equal(fallbackHtml.includes('<img'), false);
      assert.equal(fallbackHtml.includes('data-merchant-avatar="logo"'), false);
      assert.match(fallbackHtml, /^<span\b[^>]*data-store-brand="lazada"/);
      assert.match(fallbackHtml, /h-\[72px\] w-\[72px\]/);
    }
  });

  test('MerchantDirectoryExplorer sanitizes logo_url and renders MerchantAvatar on cards while keeping StoreLogoIcon on platform filter pills', () => {
    const safeItem = sanitizeMerchantDirectoryItem(
      makeMerchantItem({
        logo_url: 'https://cdn.rate.vn/logos/anker.webp',
      })
    );
    assert.equal(safeItem?.logo_url, 'https://cdn.rate.vn/logos/anker.webp');

    const unsafeItem = sanitizeMerchantDirectoryItem(
      makeMerchantItem({
        id: 'unsafe-logo-shop',
        logo_url: 'http://evil.example.com/logo.png',
      })
    );
    assert.equal(unsafeItem?.logo_url, null);

    const batch = sanitizeMerchantDirectoryItems([
      makeMerchantItem({
        id: 'shop-with-logo',
        logo_url: 'https://cdn.rate.vn/logos/shop-a.webp',
      }),
      makeMerchantItem({
        id: 'shop-without-logo',
        logo_url: 'javascript:alert(1)',
      }),
    ]);
    assert.equal(batch[0]?.logo_url, 'https://cdn.rate.vn/logos/shop-a.webp');
    assert.equal(batch[1]?.logo_url, null);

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
              'merchants'
            ),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(MerchantDirectoryExplorer, {
            initialPage: {
              items: [
                makeMerchantItem({
                  id: 'shop-with-logo',
                  name: 'Anker Official',
                  platform: 'shopee',
                  logo_url: 'https://cdn.rate.vn/logos/anker.webp',
                }),
                makeMerchantItem({
                  id: 'shop-no-logo',
                  name: 'Tiki Trading',
                  platform: 'tiki',
                  logo_url: null,
                }),
              ],
              matched: 2,
              offset: 0,
            },
            summary: {
              total: 2,
              official: 2,
              safe: 2,
              avgTrust: 92,
              platformCounts: { shopee: 1, tiki: 1 },
            },
          })
        )
      )
    );

    assert.match(
      html,
      /data-merchant-avatar="logo"[\s\S]*?<img[^>]*src="https:\/\/cdn\.rate\.vn\/logos\/anker\.webp"/
    );
    assert.match(html, /data-merchant-avatar-badge=""/);
    // Exactly one merchant card renders a real <img>; the second falls back to StoreLogoIcon.
    const imgCount = (html.match(/<img\b/g) ?? []).length;
    assert.equal(imgCount, 1);
  });

  test('/merchants/[id] renders MerchantAvatar in hero and prefers validated merchant.logo_url in OnlineStore JSON-LD', async () => {
    let activeMerchant: Record<string, unknown> = {
      id: '11111111-1111-4111-8111-111111113788',
      platform: 'shopee',
      platform_shop_id: 'shop_3788',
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

      const renderDetail = async () => {
        const el = await MerchantProfilePage({
          params: Promise.resolve({
            locale: 'vi',
            id: String(activeMerchant.id),
          }),
        });
        return renderToStaticMarkup(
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
      };

      // 1. Valid HTTPS merchant.logo_url -> hero MerchantAvatar <img> (eager) + OnlineStore.logo
      const htmlWithLogo = await renderDetail();
      assert.match(
        htmlWithLogo,
        /data-merchant-avatar="logo"[\s\S]*?<img[^>]*src="https:\/\/cdn\.rate\.vn\/logos\/anker\.webp"/
      );
      assert.match(htmlWithLogo, /\bloading="eager"/);
      assert.match(htmlWithLogo, /data-merchant-avatar-badge=""/);
      const jsonLdMatch = htmlWithLogo.match(
        /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/
      );
      assert.ok(jsonLdMatch, 'expected JSON-LD script on merchant detail page');
      const graph = (
        JSON.parse(jsonLdMatch[1]!) as {
          '@graph': Array<Record<string, unknown>>;
        }
      )['@graph'];
      const storeNode = graph.find((n) => n['@type'] === 'OnlineStore');
      assert.ok(storeNode);
      assert.equal(storeNode.logo, 'https://cdn.rate.vn/logos/anker.webp');
      assert.equal(storeNode.image, 'https://cdn.rate.vn/logos/anker.webp');

      // 1b. Tokenized HTTPS logo URL within JSON-LD's 500-char bound reaches both hero & OnlineStore JSON-LD
      const tokenizedLogoUrl = `https://cdn.rate.vn/logos/anker.webp?token=${'t'.repeat(300)}`;
      activeMerchant = {
        ...activeMerchant,
        logo_url: tokenizedLogoUrl,
      };
      const htmlWithTokenLogo = await renderDetail();
      assert.ok(htmlWithTokenLogo.includes(`src="${tokenizedLogoUrl}"`));
      const tokenJsonLdMatch = htmlWithTokenLogo.match(
        /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/
      );
      assert.ok(tokenJsonLdMatch);
      const tokenGraph = (
        JSON.parse(tokenJsonLdMatch[1]!) as {
          '@graph': Array<Record<string, unknown>>;
        }
      )['@graph'];
      const tokenStoreNode = tokenGraph.find(
        (n) => n['@type'] === 'OnlineStore'
      );
      assert.ok(tokenStoreNode);
      assert.equal(tokenStoreNode.logo, tokenizedLogoUrl);
      assert.equal(tokenStoreNode.image, tokenizedLogoUrl);

      // 2. Absent / unsafe logo_url -> StoreLogoIcon fallback and no fabricated OnlineStore.logo
      activeMerchant = {
        ...activeMerchant,
        logo_url: 'http://insecure.example.com/logo.png',
      };
      const htmlWithoutLogo = await renderDetail();
      assert.equal(
        htmlWithoutLogo.includes('data-merchant-avatar="logo"'),
        false
      );
      assert.match(htmlWithoutLogo, /data-store-brand="shopee"/);
      const fallbackJsonLdMatch = htmlWithoutLogo.match(
        /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/
      );
      assert.ok(fallbackJsonLdMatch);
      const fallbackGraph = (
        JSON.parse(fallbackJsonLdMatch[1]!) as {
          '@graph': Array<Record<string, unknown>>;
        }
      )['@graph'];
      const fallbackStore = fallbackGraph.find(
        (n) => n['@type'] === 'OnlineStore'
      );
      assert.ok(fallbackStore);
      assert.equal('logo' in fallbackStore, false);
      assert.equal('image' in fallbackStore, false);
    } finally {
      (
        Module as unknown as {
          _load: (req: string, parent: unknown, isMain: boolean) => unknown;
        }
      )._load = origLoad;
    }
  });

  test('BusinessLogoImage and /businesses views render real HTTPS logos with BsBuilding fallback', () => {
    const validBusinessLogo = renderToStaticMarkup(
      React.createElement(BusinessLogoImage, {
        name: 'Anker Vietnam',
        logoUrl: 'https://cdn.rate.vn/businesses/anker.webp',
        size: 'lg',
      })
    );
    assert.match(validBusinessLogo, /data-business-logo="image"/);
    assert.match(
      validBusinessLogo,
      /<img[^>]*src="https:\/\/cdn\.rate\.vn\/businesses\/anker\.webp"/
    );
    assert.match(validBusinessLogo, /\bdata-rate-image=""/);
    assert.match(validBusinessLogo, /\bloading="lazy"/);
    assert.match(validBusinessLogo, /\bdecoding="async"/);
    assert.match(validBusinessLogo, /\breferrerpolicy="no-referrer"/i);
    assert.match(validBusinessLogo, /\bobject-contain\b/);

    for (const badLogo of [
      null,
      'http://insecure.example.com/logo.png',
      'javascript:alert(1)',
      'https://localhost/logo.png',
    ]) {
      const fallbackHtml = renderToStaticMarkup(
        React.createElement(BusinessLogoImage, {
          name: 'Anker Vietnam',
          logoUrl: badLogo,
          size: 'md',
        })
      );
      assert.match(fallbackHtml, /data-business-logo="fallback"/);
      assert.equal(fallbackHtml.includes('<img'), false);
      assert.match(fallbackHtml, /<svg\b[^>]*aria-hidden="true"/);
    }

    const dirHtml = renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        { locale: 'en', messages: {} },
        React.createElement(BusinessDirectoryView, {
          locale: 'en',
          initialBusinesses: [
            makeBusinessProfile({
              slug: 'anker-vietnam',
              name: 'Anker Vietnam',
              logo_url: 'https://cdn.rate.vn/businesses/anker.webp',
            }),
            makeBusinessProfile({
              id: '33333333-3333-4333-8333-333333333788',
              slug: 'no-logo-corp',
              name: 'No Logo Corp',
              logo_url: null,
            }),
          ],
          initialTotal: 2,
        })
      )
    );
    assert.match(
      dirHtml,
      /data-business-logo="image"[\s\S]*?<img[^>]*src="https:\/\/cdn\.rate\.vn\/businesses\/anker\.webp"/
    );
    assert.match(dirHtml, /data-business-logo="fallback"/);

    // /businesses/[slug]/page.tsx delegates logo rendering to BusinessLogoImage (no raw <img> fallback gaps)
    const bizDetailSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/businesses/[slug]/page.tsx'),
      'utf8'
    );
    assert.match(bizDetailSrc, /<BusinessLogoImage\b/);
    assert.equal(bizDetailSrc.includes('src={business.logo_url}'), false);
  });

  test('new logo modules satisfy source hygiene (no em/en-dashes, no /10, no object-cover, no hardcoded hex)', () => {
    const newFiles = [
      join(webSrcDir, 'lib/merchant-logo.ts'),
      join(webSrcDir, 'components/merchants/MerchantAvatar.tsx'),
      join(webSrcDir, 'components/business/BusinessLogoImage.tsx'),
    ];
    for (const filePath of newFiles) {
      const src = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${filePath} must contain zero em-dashes or en-dashes`
      );
      assert.equal(
        /\/10\b|thang 10/i.test(src),
        false,
        `${filePath} must contain zero /10 rating strings`
      );
      assert.equal(
        /object-cover/.test(src),
        false,
        `${filePath} must never use object-cover`
      );
      const codeOnly = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.doesNotMatch(
        codeOnly,
        /#[0-9a-f]{3,8}/i,
        `${filePath} must contain zero hardcoded hex colors`
      );
    }
  });
});
