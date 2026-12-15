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
import { pickClientMessages } from '../../../../../lib/client-messages';
import csMessages from '../../../../../../locales/cs.json';
import enMessages from '../../../../../../locales/en.json';
import viMessages from '../../../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const pagePath = join(testDir, '..', 'page.tsx');

const LOCALES = ['vi', 'en', 'cs'] as const;
type Locale = (typeof LOCALES)[number];

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-merchant-profile-links',
};

function messagesForLocale(locale: Locale) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

/**
 * Strip JS/TS single-line and block comments while respecting single, double,
 * and template string literals so comment tokens inside strings cannot hide
 * JSX tags or create false matches.
 */
function stripCommentsPreservingStrings(source: string): string {
  let out = '';
  let i = 0;
  let quote: '"' | "'" | '`' | null = null;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (
        i + 1 < source.length &&
        !(source[i] === '*' && source[i + 1] === '/')
      ) {
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Extract every JSX opening tag for a given element name (e.g. `a` or
 * `IntentLink`) after stripping comments, tracking balanced `{...}` braces and
 * quoted strings so `>` inside JSX expressions does not truncate a tag.
 */
function extractJsxOpeningTags(source: string, tagName: string): string[] {
  const cleaned = stripCommentsPreservingStrings(source);
  const tags: string[] = [];
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<${escaped}(?=[\\s>])`, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) !== null) {
    const start = match.index;
    let i = start + tagName.length + 1;
    let braceDepth = 0;
    let quote: '"' | "'" | '`' | null = null;
    while (i < cleaned.length) {
      const ch = cleaned[i]!;
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '{') {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        i += 1;
        continue;
      }
      if (ch === '>' && braceDepth === 0) {
        tags.push(cleaned.slice(start, i + 1));
        break;
      }
      i += 1;
    }
  }
  return tags;
}

/** Extract the raw `rel=...` attribute expression/literal from a JSX tag. */
function extractRelAttribute(tag: string): string | null {
  const m = /\brel=/.exec(tag);
  if (!m) return null;
  let i = m.index + m[0].length;
  const first = tag[i];
  if (first === '"' || first === "'") {
    const end = tag.indexOf(first, i + 1);
    return end === -1 ? null : tag.slice(i, end + 1);
  }
  if (first === '{') {
    let depth = 0;
    let quote: '"' | "'" | '`' | null = null;
    const start = i;
    while (i < tag.length) {
      const ch = tag[i]!;
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return tag.slice(start, i + 1);
      }
      i += 1;
    }
  }
  return null;
}

describe('Merchant profile internal and external link guards (DOS/Rate#3818)', () => {
  it('replaces every raw internal anchor tag in merchants/[id]/page.tsx with IntentLink while keeping external links hardened', () => {
    const pageSrc = readFileSync(pagePath, 'utf8');
    const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(pageSrc),
      false,
      'merchants/[id]/page.tsx must contain zero em-dashes or en-dashes'
    );
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(selfSrc),
      false,
      'merchant-profile-links.test.ts must contain zero em-dashes or en-dashes'
    );

    const anchorTags = extractJsxOpeningTags(pageSrc, 'a');
    assert.ok(
      anchorTags.length > 0,
      'expected in-page hash anchors and external outbound anchors to remain'
    );

    let inPageHashCount = 0;
    let externalOutboundCount = 0;

    for (const tag of anchorTags) {
      assert.doesNotMatch(
        tag,
        /\bhref=(?:["']\/|\{`\/)/,
        `Raw internal route anchor found in merchants/[id]/page.tsx: ${tag}`
      );
      if (/\bhref=["']#[a-zA-Z0-9_-]+["']/.test(tag)) {
        inPageHashCount += 1;
        continue;
      }
      assert.match(
        tag,
        /\btarget="_blank"/,
        `Non-fragment raw <a> tag must be an external target="_blank" link: ${tag}`
      );
      const relAttr = extractRelAttribute(tag);
      assert.ok(
        relAttr,
        `External <a> tag must explicitly declare rel: ${tag}`
      );
      const relLiterals = [...relAttr.matchAll(/["']([^"']*)["']/g)].map(
        (m) => m[1] ?? ''
      );
      assert.ok(
        relLiterals.length > 0,
        `External <a> tag rel attribute must contain literal tokens: ${relAttr}`
      );
      for (const literal of relLiterals) {
        const tokens = literal.split(/\s+/).filter(Boolean);
        assert.ok(
          tokens.includes('noopener') && tokens.includes('noreferrer'),
          `Every branch of external rel attribute must include noopener and noreferrer, got "${literal}" in ${relAttr}`
        );
      }
      externalOutboundCount += 1;
    }

    assert.equal(
      inPageHashCount,
      3,
      'expected exactly 3 same-page fragment jump anchors (#mer-reviews, #mer-info, #mer-products)'
    );
    assert.equal(
      externalOutboundCount,
      3,
      'expected exactly 3 hardened external outbound anchors (listing source, sidebar CTA, sidebar store host)'
    );

    // Every internal navigation target must use an active (uncommented) IntentLink.
    const intentLinkTags = extractJsxOpeningTags(pageSrc, 'IntentLink');
    assert.equal(
      intentLinkTags.length,
      13,
      'expected all 13 internal route links in merchants/[id]/page.tsx to use IntentLink'
    );
    for (const expectedSnippet of [
      'href="/"',
      'href="/merchants"',
      'href={revProductHref}',
      'href="/deals"',
      'href={dealProductHref}',
      'href={trapProductHref}',
      'href={masterProductHref}',
      'href={masterReviewsHref}',
      'href={linkedBusinessHref}',
      'href="/contact-us"',
      'href={simHref}',
      'href={deal.href}',
    ]) {
      assert.ok(
        intentLinkTags.some((tag) => tag.includes(expectedSnippet)),
        `Expected active <IntentLink> with ${expectedSnippet} in merchants/[id]/page.tsx`
      );
    }

    // Must not import plain Link from @/lib/navigation directly (IntentLink keeps prefetch=false until intent).
    assert.equal(
      pageSrc.includes("from '@/lib/navigation'"),
      false,
      'merchants/[id]/page.tsx must use IntentLink rather than direct Link from @/lib/navigation'
    );
  });

  it('validates internal route/outbound href helpers and renders canonical links across vi, en, and cs', async () => {
    const merchantId = '11111111-1111-4111-8111-111111111111';
    const peerId = '66666666-6666-4666-8666-666666666666';
    let activeLocale: Locale = 'vi';
    let activeClaimStatus: {
      claimed: boolean;
      tier: string | null;
      updatedAt: string | null;
    } | null = null;
    let activeStoreUrl: string | null = 'https://shopee.vn/apple_flagship';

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
          getLocale: async () => activeLocale,
          getTranslations: async ({
            locale,
            namespace,
          }: {
            locale: string;
            namespace: string;
          }) =>
            createTranslator({
              locale,
              messages: messagesForLocale(
                locale as Locale
              ) as unknown as Record<string, unknown>,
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
          getCachedMerchantProfileById: async () => ({
            id: merchantId,
            platform: 'shopee',
            platform_shop_id: 'shop_1',
            name: 'Apple Flagship Store',
            slug: 'apple-flagship-store',
            url: activeStoreUrl,
            is_official: true,
            trust_score: 92,
            dosafe_risk_score: 4,
            dosafe_risk_known: true,
            review_risk_score: 8,
            rating_star: 4.9,
            follower_count: 150_000,
            product_count: 3,
            location: 'Ho Chi Minh City',
            review_risk_breakdown: {
              total_reviews: 12,
              authentic_count: 11,
              coin_spam_count: 1,
              seeding_fake_count: 0,
              sabotage_or_bombing_count: 0,
              suspicious_ratio_pct: 8,
            },
            recent_reviews: [
              {
                id: 'rev-1',
                author_name: 'Minh',
                rating_star: 5,
                comment: 'Genuine sealed box.',
                include_in_rating: true,
                flag_category: 'authentic',
                helpfulness_weight: 1.0,
                reason: 'verified',
                product_title: 'iPhone 16 Pro Max 256GB',
                master_slug: 'iphone-16-pro-max-256gb',
                master_category_slug: 'smartphones',
              },
            ],
            listings: [
              {
                id: 'list-1',
                platform: 'shopee',
                platform_item_id: 'item_1',
                title: 'iPhone 16 Pro Max 256GB VN/A',
                price_current: 28_990_000,
                price_original: 34_990_000,
                currency: 'VND',
                stock: 10,
                availability: 'in_stock',
                rating_star: 4.9,
                rating_count: 250,
                historical_sold: 1200,
                historical_sold_display: null,
                image: null,
                url: 'https://shopee.vn/item-1',
                master_product: {
                  slug: 'iphone-16-pro-max-256gb',
                  name: 'iPhone 16 Pro Max 256GB',
                  category_slug: 'smartphones',
                  market_min_price: 28_990_000,
                  display_names: null,
                },
                discount_analysis: null,
              },
              {
                id: 'list-2-bad-url',
                platform: 'shopee',
                platform_item_id: 'item_2',
                title: 'Unsafe Outbound Listing',
                price_current: 15_000_000,
                price_original: null,
                currency: 'VND',
                stock: 3,
                availability: 'in_stock',
                rating_star: 4.5,
                rating_count: 10,
                historical_sold: 10,
                historical_sold_display: null,
                image: null,
                url: 'javascript:alert(1)',
                master_product: null,
                discount_analysis: null,
              },
              {
                id: 'list-3-surrogate-cred',
                platform: 'shopee',
                platform_item_id: 'item_3',
                title: 'Hostile Affiliate Input Listing',
                price_current: 12_000_000,
                price_original: null,
                currency: 'VND',
                stock: 2,
                availability: 'in_stock',
                rating_star: 4.4,
                rating_count: 5,
                historical_sold: 5,
                historical_sold_display: null,
                image: null,
                url: 'https://user:pass@shopee.vn/item-3',
                master_product: null,
                discount_analysis: null,
              },
            ],
          }),
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
          getCrossPlatformDealRadar: async () => ({
            totalOffersAnalyzed: 20,
            genuineDeals: [
              {
                id: 'deal-1',
                merchantId,
                merchantName: 'Apple Flagship Store',
                platform: 'shopee',
                productName: 'iPhone 16 Pro Max 256GB',
                productSlug: 'iphone-16-pro-max-256gb',
                categorySlug: 'smartphones',
                productHref: '/smartphones/iphone-16-pro-max?v=256gb',
                itemSlug: 'iphone-16-pro-max',
                variantKey: '256gb',
                priceCurrent: 28_990_000,
                priceOriginal: 34_990_000,
                marketMinPrice: 28_990_000,
                marketMedianPrice: 31_490_000,
                savingsVsMedianPct: 8,
                offerUrl: 'https://shopee.vn/item-1',
              },
            ],
            fakeSaleTraps: [
              {
                id: 'trap-1',
                merchantId,
                merchantName: 'Apple Flagship Store',
                platform: 'shopee',
                productName: 'iPhone 16 Case',
                productSlug: 'iphone-16-case',
                categorySlug: 'smartphones',
                productHref: '/smartphones/iphone-16-case',
                priceCurrent: 590_000,
                priceOriginal: 1_200_000,
                fakeMarkupPct: 45,
                offerUrl: 'https://shopee.vn/trap-1',
              },
            ],
            spreads: [],
          }),
        };
      }
      if (req === '@/server/rate/item-directory') {
        return { getItemSlugsFor: async () => ({}) };
      }
      if (req === '@/server/rate/business-claim') {
        return {
          getMerchantBusinessClaimStatus: async () => activeClaimStatus,
        };
      }
      if (req === './merchant-v5-data') {
        const actual = origLoad.call(this, req, parent, isMain) as Record<
          string,
          unknown
        >;
        return {
          ...actual,
          getLinkedVerifiedBusinessForMerchant: async () => ({
            id: '55555555-5555-4555-8555-555555555555',
            slug: 'verified-flagship-vn',
            name: 'Verified Flagship Vietnam',
            primaryDomain: 'flagship.vn',
          }),
          getSellerRepliesForReviewIds: async () => ({}),
          getSimilarMerchantsForProfile: async () => [
            {
              id: peerId,
              name: 'Peer Store Alpha',
              platform: 'shopee',
              isOfficial: true,
              ratingStar: 4.8,
              reviewCount: 20,
              trustScore: 90,
              productCount: 12,
            },
            {
              id: 'javascript:alert(1)',
              name: 'Malicious Peer',
              platform: 'shopee',
              isOfficial: false,
              ratingStar: 4.0,
              reviewCount: 5,
              trustScore: 70,
              productCount: 1,
            },
          ],
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    const prevShopeeAffiliateId = process.env.NEXT_PUBLIC_SHOPEE_AFFILIATE_ID;
    try {
      const {
        default: MerchantProfilePage,
        resolveMerchantBusinessHref,
        resolveSafeMerchantInternalHref,
        resolveSafeOutboundHref,
        resolveSimilarMerchantHref,
      } = await import('../page');

      // Safe internal routes pass through unchanged
      assert.equal(resolveSafeMerchantInternalHref('/deals'), '/deals');
      assert.equal(
        resolveSafeMerchantInternalHref('/contact-us'),
        '/contact-us'
      );
      assert.equal(
        resolveSafeMerchantInternalHref(
          '/smartphones/iphone-16-pro-max?v=256gb#jreviews-section'
        ),
        '/smartphones/iphone-16-pro-max?v=256gb#jreviews-section'
      );
      assert.equal(
        resolveSafeMerchantInternalHref('/businesses/verified-retail-vn'),
        '/businesses/verified-retail-vn'
      );
      assert.equal(
        resolveSafeMerchantInternalHref(
          '/merchants/11111111-1111-4111-8111-111111111111'
        ),
        '/merchants/11111111-1111-4111-8111-111111111111'
      );

      // Adversarial internal hrefs are rejected (open redirects, traversal, encoded slashes, CRLF, locale prefixes)
      for (const unsafe of [
        null,
        undefined,
        '',
        '   ',
        '//evil.com/phish',
        '/\\evil.com/phish',
        '/%2fevil.com',
        '/%2f%2fevil.com',
        'https://evil.com/deals',
        'http://rate.vn/deals',
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        '/smartphones/../admin',
        '/smartphones/.%2e/admin',
        '/smartphones/%2e./admin',
        '/smartphones/%2e%2e/admin',
        '/smartphones/%252e%252e/admin',
        '/smartphones/%5cevil',
        '/deals%0d%0aSet-Cookie:a=1',
        '/deals%7f',
        '/deals\nSet-Cookie: a=1',
        '/deals with spaces',
        `/deals/${'a'.repeat(2100)}`,
        '/deals/\uD800',
        '/vi',
        '/vi/deals',
        '/en/merchants',
        '/cs/smartphones/foo',
        'deals',
        '#mer-reviews',
      ]) {
        assert.equal(
          resolveSafeMerchantInternalHref(unsafe),
          null,
          `Expected unsafe internal href to be rejected: ${String(unsafe)}`
        );
      }

      // Business slug href builder
      assert.equal(
        resolveMerchantBusinessHref('  Verified-Retail-VN  '),
        '/businesses/verified-retail-vn'
      );
      for (const badSlug of [
        null,
        undefined,
        '',
        '../admin',
        '//evil.com',
        'bad/slug',
        'slug?x=1',
        'slug#hash',
        'bad\u0007slug',
        'constructor',
        'prototype',
        '__proto__',
        'toString',
      ]) {
        assert.equal(
          resolveMerchantBusinessHref(badSlug),
          null,
          `Expected bad business slug to be rejected: ${String(badSlug)}`
        );
      }

      // Similar merchant UUID href builder
      assert.equal(
        resolveSimilarMerchantHref('66666666-6666-4666-8666-66666666666A'),
        '/merchants/66666666-6666-4666-8666-66666666666a'
      );
      for (const badId of [
        null,
        undefined,
        '',
        'not-a-uuid',
        '../admin',
        '//evil.com',
        '66666666-6666-4666-8666-666666666666?x=1',
        '66666666-6666-4666-8666-666666666666\n',
      ]) {
        assert.equal(
          resolveSimilarMerchantHref(badId),
          null,
          `Expected bad merchant id to be rejected: ${String(badId)}`
        );
      }

      // External outbound href validator
      assert.equal(
        resolveSafeOutboundHref('https://shopee.vn/item-1'),
        'https://shopee.vn/item-1'
      );
      assert.equal(
        resolveSafeOutboundHref('http://example.com/shop'),
        'http://example.com/shop'
      );
      for (const badOutbound of [
        null,
        undefined,
        '',
        'javascript:alert(1)',
        'JAVASCRIPT:alert(1)',
        'data:text/html,<h1>xss</h1>',
        'vbscript:msgbox(1)',
        'https:evil.com',
        'https://@shopee.vn/item',
        'https://:@shopee.vn/item',
        'https://user:pass@shopee.vn/item-1',
        'https://shopee.vn\\@evil.com/item',
        'https://shopee.vn/a b',
        'http://localhost/admin',
        'http://127.0.0.1/admin',
        'http://169.254.169.254/latest/meta-data/',
        'http://[::1]/admin',
        'https://intranet/admin',
        'https://shopee.vn./item',
        'https://shopee.vn:8080/item',
        'https://foo.local/item',
        'https://foo.internal/item',
        '/deals',
        '//evil.com',
        'https://shopee.vn/\u0000bad',
        'https://shopee.vn/\uD800',
      ]) {
        assert.equal(
          resolveSafeOutboundHref(badOutbound),
          null,
          `Expected unsafe outbound href to be rejected: ${String(badOutbound)}`
        );
      }

      for (const locale of LOCALES) {
        activeLocale = locale;
        activeClaimStatus = null;
        activeStoreUrl = 'https://shopee.vn/apple_flagship';
        const el = await MerchantProfilePage({
          params: Promise.resolve({ locale, id: merchantId }),
        });
        const html = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            React.createElement(
              IntlProvider,
              {
                locale,
                messages: pickClientMessages(
                  messagesForLocale(locale) as unknown as Record<
                    string,
                    unknown
                  >,
                  'shared'
                ),
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              el
            )
          )
        );

        // Canonical cookie-only internal hrefs without /vi, /en, /cs prefixes (including ?v= query and #hash)
        for (const expectedHref of [
          'href="/"',
          'href="/merchants"',
          'href="/deals"',
          'href="/contact-us"',
          'href="/businesses/verified-flagship-vn"',
          `href="/merchants/${peerId}"`,
          'href="/smartphones/iphone-16-pro-max-256gb"',
          'href="/smartphones/iphone-16-pro-max-256gb#jreviews-section"',
          'href="/smartphones/iphone-16-pro-max?v=256gb"',
          'href="/smartphones/iphone-16-case"',
          'href="#mer-reviews"',
          'href="#mer-info"',
          'href="#mer-products"',
        ]) {
          assert.ok(
            html.includes(expectedHref),
            `${locale}: expected rendered HTML to include ${expectedHref}`
          );
        }

        // Audit EVERY rendered <a> tag in HTML to guarantee zero unhardened or unsafe hrefs slip through
        const renderedAnchors = [...html.matchAll(/<a\b[^>]*>/g)].map(
          (m) => m[0]
        );
        assert.ok(
          renderedAnchors.length >= 16,
          `${locale}: expected at least 16 rendered <a> tags`
        );
        let externalCount = 0;
        for (const tag of renderedAnchors) {
          const hrefMatch = /\bhref="([^"]*)"/.exec(tag);
          assert.ok(hrefMatch, `${locale}: <a> tag missing href: ${tag}`);
          const href = hrefMatch[1]!;
          if (href.startsWith('#')) {
            assert.match(href, /^#[a-zA-Z0-9_-]+$/);
            continue;
          }
          if (href.startsWith('/')) {
            assert.equal(
              href.startsWith('//'),
              false,
              `${locale}: protocol-relative href forbidden: ${tag}`
            );
            assert.doesNotMatch(
              href,
              /^\/(?:vi|en|cs)(?:\/|$)/i,
              `${locale}: locale-prefixed internal href forbidden: ${tag}`
            );
            continue;
          }
          assert.match(
            href,
            /^https?:\/\//,
            `${locale}: non-internal href must be http(s)://, got ${tag}`
          );
          assert.match(tag, /\btarget="_blank"/);
          assert.match(tag, /\brel="[^"]*noopener noreferrer[^"]*"/);
          externalCount += 1;
        }
        assert.equal(
          externalCount,
          3,
          `${locale}: expected 3 external outbound anchors (1 valid listing + 2 store links; unsafe listings omitted)`
        );

        // Verify SSR JSON-LD @graph emits linked #listings ItemList (#4126)
        const jsonLdMatch =
          /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/i.exec(
            html
          );
        assert.ok(jsonLdMatch, `${locale}: expected JSON-LD script in HTML`);
        const jsonLdDoc = JSON.parse(jsonLdMatch[1]!) as {
          '@graph': Array<Record<string, unknown>>;
        };
        assert.equal(jsonLdDoc['@graph'].length, 4);
        const jsonLdItemList = jsonLdDoc['@graph'][3]!;
        assert.equal(jsonLdItemList['@type'], 'ItemList');
        assert.equal(
          jsonLdItemList['@id'],
          `https://rate.vn/merchants/${merchantId}#listings`
        );
        assert.deepEqual(jsonLdItemList.about, {
          '@id': `https://rate.vn/merchants/${merchantId}#store`,
        });
        assert.deepEqual(jsonLdItemList.isPartOf, {
          '@id': `https://rate.vn/merchants/${merchantId}#webpage`,
        });
        assert.deepEqual(jsonLdItemList.itemListElement, [
          {
            '@type': 'ListItem',
            position: 1,
            name: 'iPhone 16 Pro Max 256GB',
            url: 'https://rate.vn/smartphones/iphone-16-pro-max-256gb',
          },
        ]);
      }

      // Claimed business state renders /contact-us anchor with data-v="o"
      activeLocale = 'en';
      activeClaimStatus = { claimed: true, tier: 'pro', updatedAt: null };
      activeStoreUrl = 'https://shopee.vn/apple_flagship';
      const claimedEl = await MerchantProfilePage({
        params: Promise.resolve({ locale: 'en', id: merchantId }),
      });
      const claimedHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale: 'en',
              messages: pickClientMessages(
                enMessages as unknown as Record<string, unknown>,
                'shared'
              ),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            claimedEl
          )
        )
      );
      const contactAnchorMatch = /<a\b[^>]*href="\/contact-us"[^>]*>/.exec(
        claimedHtml
      );
      assert.ok(
        contactAnchorMatch,
        'claimed state must render /contact-us link'
      );
      assert.match(
        contactAnchorMatch[0],
        /\bdata-v="o"/,
        'claimed state /contact-us link must carry data-v="o"'
      );

      // Validate-before-wrap defense: lone surrogate and credentialed store/listing URLs must not
      // throw URIError or leak inside Shopee affiliate universal-link wrappers when affiliate ID is set
      process.env.NEXT_PUBLIC_SHOPEE_AFFILIATE_ID = '1734567890';
      activeLocale = 'vi';
      activeClaimStatus = null;
      activeStoreUrl = 'https://shopee.vn/\uD800';
      const affiliateSafeEl = await MerchantProfilePage({
        params: Promise.resolve({ locale: 'vi', id: merchantId }),
      });
      const affiliateSafeHtml = renderToStaticMarkup(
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
            affiliateSafeEl
          )
        )
      );
      assert.equal(
        affiliateSafeHtml.includes('user%3Apass'),
        false,
        'credentialed listing URL must be rejected before affiliate wrapping'
      );
      assert.equal(
        affiliateSafeHtml.includes('user:pass'),
        false,
        'credentialed listing URL must never render in HTML'
      );
      assert.ok(
        affiliateSafeHtml.includes('https://shopee.vn/universal-link?url='),
        'valid shopee listing URL still wraps with Shopee affiliate link'
      );
    } finally {
      if (prevShopeeAffiliateId === undefined) {
        delete process.env.NEXT_PUBLIC_SHOPEE_AFFILIATE_ID;
      } else {
        process.env.NEXT_PUBLIC_SHOPEE_AFFILIATE_ID = prevShopeeAffiliateId;
      }
      (
        Module as unknown as {
          _load: (req: string, parent: unknown, isMain: boolean) => unknown;
        }
      )._load = origLoad;
    }
  });
});
