import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import {
  BUSINESS_INLINE_ICON_IDS,
  BusinessIcon,
  type BusinessIconName,
} from '../BusinessIcon';
import BusinessDirectoryView from '../BusinessDirectoryView';
import BusinessListingCtaLink from '../BusinessListingCtaLink';
import BusinessListingsExplorer, {
  type PublicBusinessListingWithMeta,
} from '../BusinessListingsExplorer';
import BusinessLogoImage from '../BusinessLogoImage';
import BusinessOwnerDashboard from '../BusinessOwnerDashboard';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const STAR_RATING_MESSAGES = {
  starRating: {
    empty: 'No reviews yet',
    expertLabel: 'Expert',
    aria: '{value} out of 5 stars',
    ariaWithCount: '{value} out of 5 stars, {countText} reviews',
  },
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function renderWithIntl(
  locale: 'vi' | 'en' | 'cs',
  element: React.ReactElement
): string {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, timeZone: 'UTC', messages: STAR_RATING_MESSAGES },
      element
    )
  );
}

function collectNonTestTsFiles(dirPath: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dirPath)) {
    if (entry === '__tests__') continue;
    const fullPath = join(dirPath, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...collectNonTestTsFiles(fullPath));
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

const SAMPLE_BUSINESS: PublicBusinessProfile = {
  id: '11111111-1111-4111-8111-111111113883',
  slug: 'cellphones-com-vn',
  name: 'CellphoneS Vietnam',
  legal_name: 'Dieu Phuc Technical Service Trading Co., Ltd.',
  primary_type: 'seller',
  business_roles: ['seller', 'distributor', 'service_provider'],
  country_code: 'VN',
  website_url: 'https://cellphones.com.vn',
  primary_domain: 'cellphones.com.vn',
  additional_domains: [],
  logo_url: null,
  description:
    'Authorized technology retailer and warranty service network across Vietnam.',
  verification_status: 'verified',
  domain_verified_at: '2026-12-01T00:00:00.000Z',
  verified_at: '2026-12-01T00:00:00.000Z',
  approved_listing_count: 12,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
};

const SAMPLE_LISTING: PublicBusinessListingWithMeta = {
  id: 'listing-cwv-1',
  business_id: SAMPLE_BUSINESS.id,
  item_id: 'item-cwv-1',
  master_product_id: null,
  merchant_id: null,
  listing_kind: 'product',
  relationship_role: 'authorized_seller',
  title: 'iPhone 16 Pro Max',
  category_slug: 'smartphones',
  summary: 'Flagship smartphone with titanium frame',
  website_url: 'https://cellphones.com.vn/iphone-16-pro-max',
  address: '123 Nguyen Trai',
  province: 'TP.HCM',
  price_vnd: 29_990_000,
  status: 'approved',
  item_slug: 'iphone-16-pro-max-256gb',
  item_name: 'iPhone 16 Pro Max 256GB',
  item_entity_type: 'product',
  item_category_slug: 'smartphones',
  item_thumbnail: null,
  average_rating: 4.6,
  user_rating_weighted: 4.7,
  authentic_review_count: 120,
  total_reviews: 125,
  min_price: 29_490_000,
  public_href: '/smartphones/iphone-16-pro-max-256gb',
  expert_score_10: 8.8,
  created_at: '2026-12-10T10:00:00.000Z',
  updated_at: '2026-12-10T10:00:00.000Z',
};

function testZeroReactIconsAndZeroEagerLink() {
  const dirsToGuard = [
    join(webSrcDir, 'components/business'),
    join(webSrcDir, 'app/[locale]/businesses'),
    join(webSrcDir, 'app/[locale]/business'),
  ];
  const files = dirsToGuard.flatMap(collectNonTestTsFiles);
  assert.ok(
    files.length >= 9,
    `Expected at least 9 business source files, found ${files.length}`
  );

  const REACT_ICONS_RE =
    /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s*\(\s*['"]react-icons(?:\/[^'"]+)?['"]\s*\)|\brequire\s*\(\s*['"]react-icons(?:\/[^'"]+)?['"]\s*\)/;
  const EAGER_LINK_IMPORT_RE =
    /\bimport\s*\{[^}]*\bLink\b[^}]*\}\s*from\s*['"](?:@\/lib\/navigation|next\/link)['"]|\bimport\s+Link\s+from\s+['"]next\/link['"]/;

  for (const filePath of files) {
    const rel = relative(webSrcDir, filePath);
    const src = readFileSync(filePath, 'utf8');

    assert.doesNotMatch(
      src,
      REACT_ICONS_RE,
      `${rel} must not import react-icons (DOS/Rate#3883)`
    );
    assert.doesNotMatch(
      src,
      EAGER_LINK_IMPORT_RE,
      `${rel} must not import eager Link (use IntentLink instead)`
    );
    assert.doesNotMatch(
      src,
      /<Link[\s>]/,
      `${rel} must not render eager <Link> JSX (use <IntentLink> instead)`
    );
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      `${rel} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
    assert.doesNotMatch(
      src,
      /\/10(?:\.0)?\b|\bout of 10\b|thang 10/i,
      `${rel} must enforce 5-star ratings only (zero /10 text)`
    );

    if (filePath.endsWith('.tsx')) {
      const codeOnly = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.doesNotMatch(
        codeOnly,
        /#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\b/i,
        `${rel} must contain zero hardcoded hex colors`
      );
      assert.doesNotMatch(
        src,
        /object-cover/,
        `${rel} must not use object-cover`
      );
    }
  }

  // Confirm internal navigation files actively use IntentLink and BusinessIcon.
  const intentLinkFiles = [
    'app/[locale]/businesses/[slug]/page.tsx',
    'components/business/BusinessDirectoryView.tsx',
    'components/business/BusinessListingsExplorer.tsx',
    'components/business/BusinessOwnerDashboard.tsx',
    'components/business/BusinessListingCtaLink.tsx',
  ] as const;

  for (const rel of intentLinkFiles) {
    const src = readFileSync(join(webSrcDir, rel), 'utf8');
    assert.match(
      src,
      /<IntentLink\b/,
      `${rel} must render <IntentLink> for internal links`
    );
    assert.match(
      src,
      /<BusinessIcon\b/,
      `${rel} must render <BusinessIcon> instead of react-icons/bs`
    );
  }

  const logoSrc = readFileSync(
    join(webSrcDir, 'components/business/BusinessLogoImage.tsx'),
    'utf8'
  );
  assert.match(
    logoSrc,
    /<BusinessIcon\b[^>]*name="building"/,
    'BusinessLogoImage.tsx must render BusinessIcon building fallback'
  );

  const iconHelperSrc = readFileSync(
    join(webSrcDir, 'components/business/BusinessIcon.tsx'),
    'utf8'
  );
  assert.match(
    iconHelperSrc,
    /Object\.hasOwn\s*\(\s*INLINE_BUSINESS_ICONS\s*,/,
    'BusinessIcon.tsx must use Object.hasOwn() for inline icon map lookup'
  );
  assert.doesNotMatch(
    iconHelperSrc,
    /['"]use client['"]/,
    'BusinessIcon.tsx must remain server-safe (no use client directive)'
  );
}

function testBusinessIconRendering() {
  // 1. All 15 inline icons render valid 16x16 SVGs with aria-hidden="true" and path data.
  for (const inlineName of BUSINESS_INLINE_ICON_IDS) {
    const html = renderToStaticMarkup(
      React.createElement(BusinessIcon, {
        name: inlineName,
        'aria-hidden': true,
      })
    );
    assert.match(
      html,
      /<svg\b[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"/,
      `BusinessIcon(${inlineName}) must render 16x16 inline SVG with aria-hidden="true"`
    );
    assert.match(
      html,
      /<path\b[^>]*\bd="[^"]+"/,
      `BusinessIcon(${inlineName}) must emit non-empty SVG path data`
    );
  }

  // 2. Shared sprite icons route to /img/icons.svg.
  for (const spriteName of [
    'arrowRight',
    'shieldCheck',
  ] as const satisfies readonly BusinessIconName[]) {
    const html = renderToStaticMarkup(
      React.createElement(BusinessIcon, {
        name: spriteName,
        'aria-hidden': true,
      })
    );
    assert.match(
      html,
      /<svg\b[^>]*aria-hidden="true"[^>]*><use href="\/img\/icons\.svg\?v=\d+#rate-icon-/,
      `BusinessIcon(${spriteName}) must reuse cached /img/icons.svg sprite`
    );
  }

  // 3. Home sprite icons route to /img/home-icons.svg.
  for (const homeSpriteName of [
    'building',
    'checkCircleFill',
    'exclamationTriangle',
    'link45Deg',
    'search',
  ] as const satisfies readonly BusinessIconName[]) {
    const html = renderToStaticMarkup(
      React.createElement(BusinessIcon, {
        name: homeSpriteName,
        'aria-hidden': true,
      })
    );
    assert.match(
      html,
      /<svg\b[^>]*aria-hidden="true"[^>]*><use href="\/img\/home-icons\.svg\?v=\d+#home-icon-/,
      `BusinessIcon(${homeSpriteName}) must reuse cached /img/home-icons.svg sprite`
    );
  }

  // 4. Size prop maps to width/height; labeled icons drop aria-hidden (inline & sprite).
  const sizedHtml = renderToStaticMarkup(
    React.createElement(BusinessIcon, {
      name: 'globe',
      size: 32,
      'aria-hidden': true,
    })
  );
  assert.match(sizedHtml, /\bwidth="32"/);
  assert.match(sizedHtml, /\bheight="32"/);

  const sizedSpriteHtml = renderToStaticMarkup(
    React.createElement(BusinessIcon, {
      name: 'arrowRight',
      size: 20,
      'aria-label': 'Go to business profile',
    })
  );
  assert.match(sizedSpriteHtml, /\bwidth="20"/);
  assert.match(sizedSpriteHtml, /\bheight="20"/);
  assert.match(sizedSpriteHtml, /\baria-label="Go to business profile"/);
  assert.doesNotMatch(sizedSpriteHtml, /\baria-hidden=/);

  const labeledHtml = renderToStaticMarkup(
    React.createElement(BusinessIcon, {
      name: 'patchCheck',
      'aria-label': 'Verified business',
    })
  );
  assert.match(labeledHtml, /\baria-label="Verified business"/);
  assert.doesNotMatch(labeledHtml, /\baria-hidden=/);

  // 5. Prototype keys and unknown names fail closed to empty render.
  for (const badName of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'nonexistentIcon',
  ]) {
    const html = renderToStaticMarkup(
      React.createElement(BusinessIcon, {
        name: badName as BusinessIconName,
      })
    );
    assert.equal(html, '', `BusinessIcon(${badName}) must fail closed to null`);
  }
}

function testBusinessComponentsSsrParity() {
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const dirHtml = renderWithIntl(
      locale,
      React.createElement(BusinessDirectoryView, {
        locale,
        initialBusinesses: [SAMPLE_BUSINESS],
        initialTotal: 1,
      })
    );
    assert.match(
      dirHtml,
      /<svg\b[^>]*aria-hidden="true"/,
      `${locale}: BusinessDirectoryView must render accessible SVG icons`
    );
    assert.match(
      dirHtml,
      /\/img\/home-icons\.svg\?v=\d+#home-icon-building/,
      `${locale}: BusinessDirectoryView must reuse building sprite`
    );
    assert.match(
      dirHtml,
      /\/img\/icons\.svg\?v=\d+#rate-icon-arrowRight/,
      `${locale}: BusinessDirectoryView must reuse arrowRight sprite`
    );
    assert.match(
      dirHtml,
      /href="[^"]*\/businesses\/cellphones-com-vn"/,
      `${locale}: BusinessDirectoryView card links must render business profile href`
    );
    assert.match(
      dirHtml,
      /<a\b[^>]*data-slot="button"[^>]*href="[^"]*\/business"|<a\b[^>]*href="[^"]*\/business"[^>]*data-slot="button"/,
      `${locale}: BusinessDirectoryView Button asChild + IntentLink must preserve data-slot="button"`
    );

    const explorerHtml = renderWithIntl(
      locale,
      React.createElement(BusinessListingsExplorer, {
        locale,
        businessSlug: SAMPLE_BUSINESS.slug,
        listings: [SAMPLE_LISTING],
      })
    );
    assert.match(
      explorerHtml,
      /<svg\b[^>]*aria-hidden="true"/,
      `${locale}: BusinessListingsExplorer must render accessible SVG icons`
    );
    // User rating (StarRating) must appear before Expert rating (ExpertStarRating).
    const userRatingIdx = explorerHtml.indexOf('rate-stars');
    const expertRatingIdx = explorerHtml.indexOf('rate-expert-stars');
    assert.ok(
      userRatingIdx !== -1 &&
        expertRatingIdx !== -1 &&
        userRatingIdx < expertRatingIdx,
      `${locale}: User rating must render before Expert rating in BusinessListingsExplorer`
    );
    assert.doesNotMatch(
      explorerHtml,
      /\/10(?:\.0)?\b|\bout of 10\b|thang 10/i,
      `${locale}: BusinessListingsExplorer must keep 5-star ratings only`
    );

    const ctaHtml = renderWithIntl(
      locale,
      React.createElement(BusinessListingCtaLink, {
        locale,
        listingName: SAMPLE_LISTING.item_name ?? SAMPLE_LISTING.title,
        publicHref: SAMPLE_LISTING.public_href,
        websiteUrl: SAMPLE_LISTING.website_url,
      })
    );
    assert.match(ctaHtml, /<svg\b[^>]*width="12"[^>]*height="12"/);

    const dashHtml = renderWithIntl(
      locale,
      React.createElement(BusinessOwnerDashboard, { locale })
    );
    assert.match(
      dashHtml,
      /\/img\/home-icons\.svg\?v=\d+#home-icon-building/,
      `${locale}: BusinessOwnerDashboard header badge must render building sprite`
    );
  }

  const fallbackLogoHtml = renderToStaticMarkup(
    React.createElement(BusinessLogoImage, {
      name: SAMPLE_BUSINESS.name,
      logoUrl: null,
      size: 'lg',
    })
  );
  assert.match(fallbackLogoHtml, /data-business-logo="fallback"/);
  assert.match(fallbackLogoHtml, /<svg\b[^>]*\bwidth="28"/);
  assert.match(fallbackLogoHtml, /<svg\b[^>]*\bheight="28"/);
  assert.match(
    fallbackLogoHtml,
    /<svg\b[^>]*aria-hidden="true"[^>]*><use href="\/img\/home-icons\.svg\?v=\d+#home-icon-building"/
  );
}

function main() {
  testZeroReactIconsAndZeroEagerLink();
  testBusinessIconRendering();
  testBusinessComponentsSsrParity();
  console.log('✅ business CWV payload suite passed');
}

main();
