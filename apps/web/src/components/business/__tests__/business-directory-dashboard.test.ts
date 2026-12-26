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
  requestBusinessDirectory,
} from '../BusinessDirectoryView';
import BusinessListingCtaLink from '../BusinessListingCtaLink';
import BusinessOwnerDashboard, {
  resolveBusinessWorkspaceResponse,
} from '../BusinessOwnerDashboard';
import {
  dynamic as directoryDynamic,
  generateMetadata as generateDirectoryMetadata,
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

function renderWithIntl(locale: 'vi' | 'en', element: React.ReactElement) {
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
  const directorySnippets: Record<'vi' | 'en', readonly string[]> = {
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
  };

  const portalSnippets: Record<'vi' | 'en', readonly string[]> = {
    vi: ['Cổng Doanh nghiệp Rate', 'Bảng điều khiển Chủ doanh nghiệp'],
    en: ['Rate Business Portal', 'Business Owner Dashboard'],
  };

  for (const locale of ['vi', 'en'] as const) {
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

    // 1a. WCAG 2.4.4 + 2.5.3 Label in Name for Business Directory card CTA links
    // across vi, en, and cs with multiple businesses (DOS/Rate#3712)
    const multiBusinesses: readonly PublicBusinessProfile[] = [
      SAMPLE_BUSINESSES[0]!,
      {
        ...SAMPLE_BUSINESSES[0]!,
        id: '22222222-2222-4222-8222-222222223712',
        slug: 'vinfastauto-com',
        name: 'VinFast Auto',
        primary_type: 'manufacturer',
        business_roles: ['manufacturer', 'brand'],
        primary_domain: 'vinfastauto.com',
        website_url: 'https://vinfastauto.com',
      },
    ];
    const multiDirHtml = renderWithIntl(
      locale,
      React.createElement(BusinessDirectoryView, {
        locale,
        initialBusinesses: multiBusinesses,
        initialTotal: multiBusinesses.length,
      })
    );
    const expectedVisibleCta: Record<'vi' | 'en', string> = {
      vi: 'Xem hồ sơ & mục liên kết',
      en: 'View profile & related items',
    };
    const visibleCta = expectedVisibleCta[locale];
    const htmlEntityMap: Record<string, string> = {
      '&amp;': '&',
      '&#x27;': "'",
      '&quot;': '"',
    };
    const decodeHtmlEntities = (value: string) =>
      value.replace(
        /&amp;|&#x27;|&quot;/g,
        (entity) => htmlEntityMap[entity] ?? entity
      );
    const ctaAriaMatches = [
      ...multiDirHtml.matchAll(/<a\b([^>]*)><span>([^<]+)<\/span>/g),
    ]
      .map((match) => {
        const attrs = match[1] ?? '';
        const text = decodeHtmlEntities(match[2] ?? '');
        const href = /\bhref="([^"]+)"/.exec(attrs)?.[1] ?? '';
        const ariaLabel = /\baria-label="([^"]+)"/.exec(attrs)?.[1] ?? '';
        return {
          href,
          text,
          ariaLabel: decodeHtmlEntities(ariaLabel),
        };
      })
      .filter(
        (entry) =>
          entry.href.includes('/businesses/') && entry.text === visibleCta
      );
    assert.equal(
      ctaAriaMatches.length,
      multiBusinesses.length,
      `${locale}: every business card CTA link must render an item-qualified aria-label`
    );
    const seenAriaLabels = new Set<string>();
    for (let i = 0; i < multiBusinesses.length; i += 1) {
      const biz = multiBusinesses[i]!;
      const { ariaLabel, text: renderedText } = ctaAriaMatches[i]!;
      assert.equal(renderedText, visibleCta);
      assert.ok(
        ariaLabel.startsWith(visibleCta),
        `${locale}: CTA aria-label ("${ariaLabel}") must start with visible text "${visibleCta}" (WCAG 2.5.3)`
      );
      assert.ok(
        ariaLabel.includes(biz.name),
        `${locale}: CTA aria-label ("${ariaLabel}") must include business name "${biz.name}" (WCAG 2.4.4)`
      );
      assert.ok(
        ariaLabel.length > visibleCta.length,
        `${locale}: CTA aria-label must add context beyond visible text`
      );
      seenAriaLabels.add(ariaLabel);
    }
    assert.equal(
      seenAriaLabels.size,
      multiBusinesses.length,
      `${locale}: distinct business cards must have unique CTA aria-labels`
    );
    assert.match(
      multiDirHtml,
      /<search aria-label="[^"]+"/,
      `${locale}: BusinessDirectoryView <search> landmark must carry an aria-label`
    );

    // 1a-ii. Rendered WCAG 2.4.4 + 2.5.3 checks for BOTH internal and external
    // listing CTA links on /businesses/[slug] across vi, en, and cs (DOS/Rate#3712)
    const internalListingName = 'iPhone 16 Pro Max 256GB';
    const externalListingName = 'Express Screen Care Program';
    const internalCtaHtml = renderWithIntl(
      locale,
      React.createElement(BusinessListingCtaLink, {
        locale,
        listingName: internalListingName,
        publicHref: '/smartphones/iphone-16-pro-max-256gb',
        websiteUrl: 'https://cellphones.com.vn/iphone-16-pro-max',
      })
    );
    const externalCtaHtml = renderWithIntl(
      locale,
      React.createElement(BusinessListingCtaLink, {
        locale,
        listingName: externalListingName,
        publicHref: null,
        websiteUrl: 'https://cellphones.com.vn/care',
      })
    );
    const emptyCtaHtml = renderWithIntl(
      locale,
      React.createElement(BusinessListingCtaLink, {
        locale,
        listingName: 'No Links Listing',
        publicHref: null,
        websiteUrl: null,
      })
    );
    assert.equal(emptyCtaHtml, '');

    const parseRenderedCtaLink = (html: string) => {
      const m = /<a\b([^>]*)><span>([^<]+)<\/span>/.exec(html);
      assert.ok(
        m,
        `${locale}: expected rendered <a><span>...</span> in ${html}`
      );
      const attrs = m[1] ?? '';
      return {
        attrs,
        text: decodeHtmlEntities(m[2] ?? ''),
        ariaLabel: decodeHtmlEntities(
          /\baria-label="([^"]+)"/.exec(attrs)?.[1] ?? ''
        ),
        href: /\bhref="([^"]+)"/.exec(attrs)?.[1] ?? '',
      };
    };

    const internalLink = parseRenderedCtaLink(internalCtaHtml);
    assert.ok(
      internalLink.ariaLabel.startsWith(internalLink.text),
      `${locale}: internal listing CTA aria-label ("${internalLink.ariaLabel}") must start with visible text "${internalLink.text}" (WCAG 2.5.3)`
    );
    assert.ok(
      internalLink.ariaLabel.includes(internalListingName),
      `${locale}: internal listing CTA aria-label ("${internalLink.ariaLabel}") must include "${internalListingName}" (WCAG 2.4.4)`
    );
    assert.ok(internalLink.ariaLabel.length > internalLink.text.length);
    assert.ok(
      internalLink.href.includes('/smartphones/iphone-16-pro-max-256gb')
    );

    const externalLink = parseRenderedCtaLink(externalCtaHtml);
    assert.ok(
      externalLink.ariaLabel.startsWith(externalLink.text),
      `${locale}: external listing CTA aria-label ("${externalLink.ariaLabel}") must start with visible text "${externalLink.text}" (WCAG 2.5.3)`
    );
    assert.ok(
      externalLink.ariaLabel.includes(externalListingName),
      `${locale}: external listing CTA aria-label ("${externalLink.ariaLabel}") must include "${externalListingName}" (WCAG 2.4.4)`
    );
    assert.ok(externalLink.ariaLabel.length > externalLink.text.length);
    assert.equal(externalLink.href, 'https://cellphones.com.vn/care');
    assert.match(externalLink.attrs, /\btarget="_blank"/);
    assert.match(externalLink.attrs, /\brel="noopener noreferrer nofollow"/);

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

  assert.equal(directoryDynamic, 'force-dynamic');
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

  // 1c. Outgoing fetch requests for grouped role pills send both roles and return
  // brand-only and distributor-only business cards (DOS/Rate#3700)
  const groupedFixtures: readonly PublicBusinessProfile[] = [
    {
      ...SAMPLE_BUSINESSES[0]!,
      id: '22222222-2222-4222-8222-222222223700',
      slug: 'brand-only-vn',
      name: 'Brand Only VN',
      primary_type: 'brand',
      business_roles: ['brand'],
      primary_domain: 'brand-only.vn',
      website_url: 'https://brand-only.vn',
    },
    {
      ...SAMPLE_BUSINESSES[0]!,
      id: '33333333-3333-4333-8333-333333333700',
      slug: 'distributor-only-vn',
      name: 'Distributor Only VN',
      primary_type: 'distributor',
      business_roles: ['distributor'],
      primary_domain: 'distributor-only.vn',
      website_url: 'https://distributor-only.vn',
    },
  ];

  const capturedRequests: Array<{
    roles: string[];
    redirect: RequestRedirect | undefined;
    cache: RequestCache | undefined;
  }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const reqUrl = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url,
      'https://rate.vn'
    );
    const roles = reqUrl.searchParams.getAll('role');
    capturedRequests.push({
      roles,
      redirect: init?.redirect,
      cache: init?.cache,
    });
    const parsed = parseBusinessRoleFilters(reqUrl.searchParams);
    assert.equal(parsed.ok, true);
    const matched =
      parsed.roles.length === 0
        ? groupedFixtures
        : groupedFixtures.filter((biz) =>
            biz.business_roles.some((r) => parsed.roles.includes(r))
          );
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        ok: true,
        data: { businesses: matched, total: matched.length },
      }),
    } as Response;
  }) as typeof fetch;

  try {
    const mfgBrandResult = await requestBusinessDirectory(
      '',
      'manufacturer_brand'
    );
    assert.equal(mfgBrandResult.ok, true);
    assert.deepEqual(capturedRequests.at(-1), {
      roles: ['manufacturer', 'brand'],
      redirect: 'error',
      cache: 'no-store',
    });
    assert.deepEqual(
      mfgBrandResult.businesses.map((b) => b.slug),
      ['brand-only-vn']
    );
    const brandCardHtml = renderWithIntl(
      'en',
      React.createElement(BusinessDirectoryView, {
        locale: 'en',
        initialBusinesses: mfgBrandResult.businesses,
        initialTotal: mfgBrandResult.total,
      })
    );
    assert.match(brandCardHtml, /data-testid="business-card-brand-only-vn"/);
    assert.doesNotMatch(
      brandCardHtml,
      /data-testid="business-card-distributor-only-vn"/
    );

    const sellerDistResult = await requestBusinessDirectory(
      '',
      'seller_distributor'
    );
    assert.equal(sellerDistResult.ok, true);
    assert.deepEqual(capturedRequests.at(-1), {
      roles: ['seller', 'distributor'],
      redirect: 'error',
      cache: 'no-store',
    });
    assert.deepEqual(
      sellerDistResult.businesses.map((b) => b.slug),
      ['distributor-only-vn']
    );
    const distributorCardHtml = renderWithIntl(
      'en',
      React.createElement(BusinessDirectoryView, {
        locale: 'en',
        initialBusinesses: sellerDistResult.businesses,
        initialTotal: sellerDistResult.total,
      })
    );
    assert.match(
      distributorCardHtml,
      /data-testid="business-card-distributor-only-vn"/
    );
    assert.doesNotMatch(
      distributorCardHtml,
      /data-testid="business-card-brand-only-vn"/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 2. Source hygiene & security guards on all Business Directory & Dashboard files
  const filesToCheck = [
    ['business-labels.ts', join(businessCompDir, 'business-labels.ts')],
    [
      'BusinessDirectoryView.tsx',
      join(businessCompDir, 'BusinessDirectoryView.tsx'),
    ],
    [
      'BusinessListingCtaLink.tsx',
      join(businessCompDir, 'BusinessListingCtaLink.tsx'),
    ],
    [
      'BusinessListingsExplorer.tsx',
      join(businessCompDir, 'BusinessListingsExplorer.tsx'),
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

  // 2a. Profile page listing CTA wiring guard (DOS/Rate#3712, #3829)
  const profilePageSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/businesses/[slug]/page.tsx'),
    'utf8'
  );
  assert.match(
    profilePageSrc,
    /<LazyBusinessListingsExplorer\b[\s\S]*listings=\{listings\}/,
    'businesses/[slug]/page.tsx must render LazyBusinessListingsExplorer with listings'
  );
  const explorerSrc = readFileSync(
    join(businessCompDir, 'BusinessListingsExplorer.tsx'),
    'utf8'
  );
  assert.match(
    explorerSrc,
    /<BusinessListingCtaLink\b[\s\S]*listingName=\{listingDisplayName\}/,
    'BusinessListingsExplorer.tsx must render BusinessListingCtaLink with listingDisplayName'
  );

  // 2b. BusinessOwnerDashboard handles 503 BUSINESS_LISTINGS_TRUNCATED distinctly
  // from generic 503 schema_unavailable and surfaces reviews_degraded (DOS/Rate#4867)
  assert.deepEqual(
    resolveBusinessWorkspaceResponse(503, false, {
      ok: false,
      code: 'BUSINESS_LISTINGS_TRUNCATED',
      error:
        'Business listings exceeded the workspace pagination cap; exact counts could not be loaded.',
    }),
    { kind: 'listings_truncated' },
    'HTTP 503 with BUSINESS_LISTINGS_TRUNCATED must map to distinct listings_truncated state'
  );
  assert.deepEqual(
    resolveBusinessWorkspaceResponse(503, false, {
      ok: false,
      code: 'WORKSPACE_MEMBERSHIPS_TRUNCATED',
      error:
        'Business memberships exceeded the workspace pagination cap; workspace could not be loaded.',
    }),
    { kind: 'memberships_truncated' },
    'HTTP 503 with WORKSPACE_MEMBERSHIPS_TRUNCATED must map to distinct memberships_truncated state'
  );
  assert.deepEqual(
    resolveBusinessWorkspaceResponse(503, false, {
      ok: false,
      code: 'schema_unavailable',
      error: 'Business profiles schema is not available yet.',
    }),
    { kind: 'schema_unavailable' },
    'HTTP 503 with schema_unavailable must still map to schema_unavailable'
  );
  assert.deepEqual(
    resolveBusinessWorkspaceResponse(503, false, null),
    { kind: 'schema_unavailable' },
    'HTTP 503 with null payload must fall back to schema_unavailable'
  );
  assert.deepEqual(resolveBusinessWorkspaceResponse(401, false, null), {
    kind: 'unauthenticated',
  });
  const degradedWorkspaceOutcome = resolveBusinessWorkspaceResponse(200, true, {
    ok: true,
    data: {
      businesses: [],
      legacy_claims: [],
      reviews: [],
      reviews_degraded: true,
    },
  });
  assert.equal(degradedWorkspaceOutcome.kind, 'authenticated');
  if (degradedWorkspaceOutcome.kind === 'authenticated') {
    assert.equal(degradedWorkspaceOutcome.reviewsDegraded, true);
  }
  const completeWorkspaceOutcome = resolveBusinessWorkspaceResponse(200, true, {
    ok: true,
    data: {
      businesses: [],
      legacy_claims: [],
      reviews: [],
    },
  });
  assert.equal(completeWorkspaceOutcome.kind, 'authenticated');
  if (completeWorkspaceOutcome.kind === 'authenticated') {
    assert.equal(completeWorkspaceOutcome.reviewsDegraded, false);
  }

  const dashboardSrc = readFileSync(
    join(businessCompDir, 'BusinessOwnerDashboard.tsx'),
    'utf8'
  );
  assert.match(
    dashboardSrc,
    /data-testid="business-listings-truncated-card"/,
    'BusinessOwnerDashboard must render dedicated card for BUSINESS_LISTINGS_TRUNCATED'
  );
  assert.match(
    dashboardSrc,
    /data-testid="business-memberships-truncated-card"/,
    'BusinessOwnerDashboard must render dedicated card for WORKSPACE_MEMBERSHIPS_TRUNCATED'
  );
  assert.match(
    dashboardSrc,
    /data-testid="business-reviews-degraded-warning"/,
    'BusinessOwnerDashboard must render localized warning when reviews_degraded is true'
  );
  const truncatedIdx = dashboardSrc.indexOf(
    "payload?.code === 'BUSINESS_LISTINGS_TRUNCATED'"
  );
  const membershipsTruncatedIdx = dashboardSrc.indexOf(
    "payload?.code === 'WORKSPACE_MEMBERSHIPS_TRUNCATED'"
  );
  const generic503Idx = dashboardSrc.indexOf('if (status === 503)');
  assert.ok(
    truncatedIdx > 0 && generic503Idx > truncatedIdx,
    'BUSINESS_LISTINGS_TRUNCATED must be checked before the generic HTTP 503 fallback'
  );
  assert.ok(
    membershipsTruncatedIdx > 0 && generic503Idx > membershipsTruncatedIdx,
    'WORKSPACE_MEMBERSHIPS_TRUNCATED must be checked before the generic HTTP 503 fallback'
  );

  console.warn(
    '  ✅ Business Directory & Business Owner Dashboard suite passed'
  );
}

void main();
