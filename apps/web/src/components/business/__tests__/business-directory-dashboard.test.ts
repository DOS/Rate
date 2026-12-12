import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import BusinessDirectoryView, {
  ROLE_FILTER_GROUPS,
  buildBusinessDirectoryApiUrl,
} from '../BusinessDirectoryView';
import BusinessOwnerDashboard from '../BusinessOwnerDashboard';
import {
  generateMetadata as generateDirectoryMetadata,
  revalidate as directoryRevalidate,
} from '../../../app/[locale]/businesses/page';
import {
  dynamic as portalDynamic,
  generateMetadata as generatePortalMetadata,
} from '../../../app/[locale]/business/page';
import {
  parseBusinessRoleFilters,
  type PublicBusinessProfile,
} from '@/lib/business-directory';

const testDir = dirname(fileURLToPath(import.meta.url));
const businessCompDir = join(testDir, '..');
const webSrcDir = join(businessCompDir, '..', '..');

const SAMPLE_BUSINESSES: readonly PublicBusinessProfile[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'cellphones-com-vn',
    name: 'CellphoneS Vietnam',
    legal_name: 'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc',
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
    approved_listing_count: 14,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
];

const STAR_RATING_MESSAGES = {
  starRating: {
    empty: 'No reviews yet',
    ariaLabel: '{value} out of 5 stars',
    ariaLabelWithCount: '{value} out of 5 stars, {count} reviews',
  },
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function renderWithIntl(
  locale: 'vi' | 'en' | 'cs',
  element: React.ReactElement
) {
  return renderToStaticMarkup(
    React.createElement(
      IntlProvider,
      { locale, messages: STAR_RATING_MESSAGES },
      element
    )
  );
}

async function main() {
  console.warn(
    'Running Business Directory & Business Owner Dashboard suite (DOS/Rate#3683)...'
  );

  // 1. SSR render tests across vi, en, cs for BusinessDirectoryView & BusinessOwnerDashboard
  const directorySnippets: Record<'vi' | 'en' | 'cs', readonly string[]> = {
    vi: [
      'Danh bạ Doanh nghiệp',
      'cellphones.com.vn',
      'CellphoneS Vietnam',
      'Bạn là chủ doanh nghiệp',
    ],
    en: [
      'Verified Business Directory',
      'cellphones.com.vn',
      'CellphoneS Vietnam',
      'Are you a business owner',
    ],
    cs: [
      'Ověřený adresář firem',
      'cellphones.com.vn',
      'CellphoneS Vietnam',
      'Jste majitel firmy',
    ],
  };

  const portalSnippets: Record<'vi' | 'en' | 'cs', readonly string[]> = {
    vi: ['Cổng Doanh nghiệp Rate.vn', 'Bảng điều khiển Chủ doanh nghiệp'],
    en: ['Rate.vn Business Portal', 'Business Owner Dashboard'],
    cs: ['Firemní portál Rate.vn', 'Ovládací panel majitele firmy'],
  };

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const dirHtml = renderWithIntl(
      locale,
      React.createElement(BusinessDirectoryView, {
        locale,
        initialBusinesses: SAMPLE_BUSINESSES,
        initialTotal: 1,
      })
    );

    assert.ok(
      !dirHtml.includes('\uFFFD'),
      `${locale}: BusinessDirectoryView SSR must have zero mojibake`
    );
    assert.doesNotMatch(
      dirHtml,
      /<select[\s>]/,
      `${locale}: BusinessDirectoryView must not render raw <select>`
    );
    assert.doesNotMatch(
      dirHtml,
      /object-cover/,
      `${locale}: BusinessDirectoryView must never use object-cover`
    );
    for (const snippet of directorySnippets[locale]) {
      assert.ok(
        dirHtml.includes(snippet),
        `${locale}: BusinessDirectoryView SSR must contain "${snippet}"`
      );
    }

    const emptyDirHtml = renderWithIntl(
      locale,
      React.createElement(BusinessDirectoryView, {
        locale,
        initialBusinesses: [],
        initialTotal: 0,
      })
    );
    assert.match(emptyDirHtml, /data-testid="business-directory-empty"/);

    const dashHtml = renderWithIntl(
      locale,
      React.createElement(BusinessOwnerDashboard, { locale })
    );
    assert.ok(
      !dashHtml.includes('\uFFFD'),
      `${locale}: BusinessOwnerDashboard SSR must have zero mojibake`
    );
    assert.doesNotMatch(
      dashHtml,
      /\brole="dialog"|\baria-modal=/,
      `${locale}: BusinessOwnerDashboard must use native <dialog> without role="dialog" or aria-modal`
    );
    assert.doesNotMatch(
      dashHtml,
      /<select[\s>]/,
      `${locale}: BusinessOwnerDashboard must not render raw <select>`
    );
    for (const snippet of portalSnippets[locale]) {
      assert.ok(
        dashHtml.includes(snippet),
        `${locale}: BusinessOwnerDashboard SSR must contain "${snippet}"`
      );
    }

    const dirMeta = await generateDirectoryMetadata({
      params: Promise.resolve({ locale }),
    });
    assert.ok(typeof dirMeta.title === 'string' && dirMeta.title.length > 0);
    assert.ok(
      typeof dirMeta.description === 'string' && dirMeta.description.length > 0
    );

    const portalMeta = await generatePortalMetadata({
      params: Promise.resolve({ locale }),
    });
    assert.ok(
      typeof portalMeta.title === 'string' && portalMeta.title.length > 0
    );
    assert.deepEqual(
      portalMeta.robots,
      { index: false, follow: false },
      `${locale}: /business portal must enforce robots: { index: false, follow: false }`
    );
  }

  assert.equal(directoryRevalidate, 300);
  assert.equal(portalDynamic, 'force-dynamic');

  // 1b. Grouped role filter pill URL generation & API parser round-trip (DOS/Rate#3700)
  const allUrl = new URL(
    buildBusinessDirectoryApiUrl('', 'all'),
    'https://rate.vn'
  );
  assert.equal(allUrl.pathname, '/api/v1/rate/businesses');
  assert.deepEqual(allUrl.searchParams.getAll('role'), []);
  assert.equal(allUrl.searchParams.get('limit'), '36');

  const mfgBrandUrl = new URL(
    buildBusinessDirectoryApiUrl('', 'manufacturer_brand'),
    'https://rate.vn'
  );
  assert.deepEqual(mfgBrandUrl.searchParams.getAll('role'), [
    'manufacturer',
    'brand',
  ]);
  assert.equal(mfgBrandUrl.searchParams.get('role'), 'manufacturer');

  const sellerDistUrl = new URL(
    buildBusinessDirectoryApiUrl('  cellphones.com.vn  ', 'seller_distributor'),
    'https://rate.vn'
  );
  assert.equal(sellerDistUrl.searchParams.get('q'), 'cellphones.com.vn');
  assert.deepEqual(sellerDistUrl.searchParams.getAll('role'), [
    'seller',
    'distributor',
  ]);
  assert.equal(sellerDistUrl.searchParams.get('role'), 'seller');

  const serviceUrl = new URL(
    buildBusinessDirectoryApiUrl('', 'service_provider'),
    'https://rate.vn'
  );
  assert.deepEqual(serviceUrl.searchParams.getAll('role'), [
    'service_provider',
  ]);

  for (const group of ROLE_FILTER_GROUPS) {
    const built = new URL(
      buildBusinessDirectoryApiUrl('', group.key),
      'https://rate.vn'
    );
    const parsed = parseBusinessRoleFilters(built.searchParams);
    assert.deepEqual(
      parsed,
      { ok: true, roles: group.matches },
      `Group "${group.key}" URL must round-trip cleanly through parseBusinessRoleFilters`
    );
  }

  // 2. Source hygiene & security guards on all Business Directory & Dashboard files
  const filesToCheck = [
    ['business-labels.ts', join(businessCompDir, 'business-labels.ts')],
    [
      'BusinessDirectoryView.tsx',
      join(businessCompDir, 'BusinessDirectoryView.tsx'),
    ],
    [
      'BusinessOwnerDashboard.tsx',
      join(businessCompDir, 'BusinessOwnerDashboard.tsx'),
    ],
    [
      'businesses/page.tsx',
      join(webSrcDir, 'app/[locale]/businesses/page.tsx'),
    ],
    [
      'businesses/[slug]/page.tsx',
      join(webSrcDir, 'app/[locale]/businesses/[slug]/page.tsx'),
    ],
    ['business/page.tsx', join(webSrcDir, 'app/[locale]/business/page.tsx')],
    ['business-directory.ts', join(webSrcDir, 'lib/business-directory.ts')],
    ['businesses.ts', join(webSrcDir, 'server/rate/businesses.ts')],
  ] as const;

  for (const [label, filePath] of filesToCheck) {
    const src = readFileSync(filePath, 'utf8');

    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );

    assert.doesNotMatch(
      src,
      /\blocalStorage\b|\bsessionStorage\b/,
      `${label} must never touch localStorage or sessionStorage`
    );

    assert.doesNotMatch(
      src,
      /SUPABASE_SECRET_KEY/,
      `${label} must never reference SUPABASE_SECRET_KEY directly`
    );

    if (label.endsWith('.tsx')) {
      assert.doesNotMatch(
        src,
        /\bconsole\.(?:log|debug|info|warn|error)\b/,
        `${label} must not log to console`
      );
      assert.doesNotMatch(
        src,
        /role="dialog"|aria-modal="true"/,
        `${label} must use native <dialog>`
      );
      assert.doesNotMatch(
        src,
        /<select[\s>]/,
        `${label} must not use raw <select>`
      );
      assert.doesNotMatch(
        src,
        /object-cover/,
        `${label} must use object-contain instead of object-cover`
      );
      assert.doesNotMatch(
        src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''),
        /#[0-9a-f]{3,8}/i,
        `${label} must contain zero hardcoded hex colors`
      );

      // Every fetch() call in client TSX must include redirect: 'error' and cache: 'no-store'
      const fetchMatches = [...src.matchAll(/\bfetch\s*\(/g)];
      for (const match of fetchMatches) {
        const start = match.index ?? 0;
        const slice = src.slice(start, start + 420);
        assert.match(
          slice,
          /redirect:\s*'error'/,
          `${label}: fetch() at offset ${start} must include redirect: 'error'`
        );
        assert.match(
          slice,
          /cache:\s*'no-store'/,
          `${label}: fetch() at offset ${start} must include cache: 'no-store'`
        );
      }
    }
  }

  console.warn(
    '  ✅ Business Directory & Business Owner Dashboard suite passed'
  );
}

void main();
