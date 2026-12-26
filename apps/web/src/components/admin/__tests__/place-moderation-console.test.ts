import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import PlaceModerationConsole, {
  ModerationPlaceSummary,
  ModerationQueueLoadErrorCard,
  canApplyBusinessBatchAction,
  canApplyClaimBatchAction,
  canApplyListingBatchAction,
  canApplyPhotoBatchAction,
  filterModerationBusinessListings,
  filterModerationBusinesses,
  filterModerationClaims,
  filterModerationPhotos,
  formatModerationClaimLabel,
  formatModerationPhotoLabel,
  formatModerationPlaceDisplay,
  isModerationNotConfiguredResponse,
  normalizeModerationSearchText,
  parseAdminModerationMutationResponse,
  parseAdminModerationQueueResponse,
  pruneSelectionIds,
  removeSelectionIds,
  resolveModerationQueueViewState,
  runBatchModeration,
  selectAllVisibleIds,
  shouldUnlockFromQueueFetchResults,
  toggleSelectionId,
  tokenizeModerationQuery,
  type AdminPlaceClaim,
  type AdminPlacePhoto,
  type ModerationQueueScope,
} from '../PlaceModerationConsole';
import type {
  AdminBusinessListingRow,
  AdminBusinessRow,
} from '../../../lib/business-directory';
import {
  dynamic as moderationDynamic,
  generateMetadata as generateModerationMetadata,
} from '../../../app/[locale]/admin/moderation/page';

const testDir = dirname(fileURLToPath(import.meta.url));
const adminDir = join(testDir, '..');
const webSrcDir = join(adminDir, '..', '..');
const consolePath = join(adminDir, 'PlaceModerationConsole.tsx');
const pagePath = join(webSrcDir, 'app/[locale]/admin/moderation/page.tsx');
const tabsPath = join(webSrcDir, 'components/ui/tabs.tsx');
const robotsPath = join(webSrcDir, 'app/robots.ts');
const sitemapPath = join(webSrcDir, 'app/sitemap.ts');

async function main() {
  console.warn(
    'Running PlaceModerationConsole & /admin/moderation suite (DOS/Rate#3654, #3694)...'
  );

  // 1. SSR render tests across vi, en, cs: unlock card renders cleanly with full diacritics and zero mojibake.
  const localeExpectations: ReadonlyArray<{
    readonly locale: 'vi' | 'en';
    readonly expectedSnippets: readonly string[];
  }> = [
    {
      locale: 'vi',
      expectedSnippets: [
        'Kiểm duyệt nội bộ Rate',
        'Mở khóa phiên kiểm duyệt',
        'Mã bí mật kiểm duyệt',
        'không ghi vào trình duyệt',
        'Mở khóa bảng kiểm duyệt',
      ],
    },
    {
      locale: 'en',
      expectedSnippets: [
        'Rate Internal Moderation',
        'Unlock Moderation Session',
        'Moderation secret',
        'never written to browser storage',
        'Unlock Console',
      ],
    },
  ];

  for (const { locale, expectedSnippets } of localeExpectations) {
    const html = renderToStaticMarkup(
      React.createElement(PlaceModerationConsole, { locale })
    );

    assert.ok(
      !html.includes('\uFFFD'),
      `${locale}: SSR output must contain zero replacement characters (mojibake)`
    );
    assert.match(html, /data-testid="moderation-unlock-card"/);
    assert.match(html, /data-testid="moderation-secret-input"/);
    assert.match(html, /type="password"/);
    assert.match(html, /autoComplete="off"|autocomplete="off"/);
    assert.match(html, /data-testid="moderation-memory-hint"/);
    assert.doesNotMatch(
      html,
      /data-testid="moderation-remember-checkbox"/,
      `${locale}: must not persist moderation secret in browser storage`
    );
    assert.match(html, /data-testid="moderation-unlock-submit"/);
    assert.doesNotMatch(
      html,
      /\brole="dialog"|\baria-modal=/,
      `${locale}: SSR output must use native <dialog> without role="dialog" or aria-modal`
    );
    assert.doesNotMatch(
      html,
      /<select[\s>]/,
      `${locale}: SSR output must not render raw <select> elements`
    );

    for (const snippet of expectedSnippets) {
      assert.ok(
        html.includes(snippet),
        `${locale}: SSR output must include localized text "${snippet}"`
      );
    }

    const metadata = await generateModerationMetadata({
      params: Promise.resolve({ locale }),
    });
    assert.equal(
      typeof metadata.title === 'string' && metadata.title.length > 0,
      true,
      `${locale}: generateMetadata must return a non-empty title`
    );
    assert.equal(
      typeof metadata.description === 'string' &&
        metadata.description.length > 0,
      true,
      `${locale}: generateMetadata must return a non-empty description`
    );
    assert.deepEqual(
      metadata.robots,
      { index: false, follow: false },
      `${locale}: /admin/moderation must enforce robots: { index: false, follow: false }`
    );
  }

  assert.equal(
    moderationDynamic,
    'force-dynamic',
    '/admin/moderation page must export dynamic = "force-dynamic"'
  );

  // 2. Source hygiene & security guards on PlaceModerationConsole.tsx and page.tsx.
  const consoleSrc = readFileSync(consolePath, 'utf8');
  const pageSrc = readFileSync(pagePath, 'utf8');
  const tabsSrc = readFileSync(tabsPath, 'utf8');
  const robotsSrc = readFileSync(robotsPath, 'utf8');
  const sitemapSrc = readFileSync(sitemapPath, 'utf8');

  // Every fetch() call in PlaceModerationConsole.tsx must include redirect: 'error' and cache: 'no-store'.
  const fetchMatches = [...consoleSrc.matchAll(/\bfetch\s*\(/g)];
  assert.ok(
    fetchMatches.length >= 4,
    `Expected at least 4 fetch() calls in PlaceModerationConsole.tsx, found ${fetchMatches.length}`
  );
  for (const match of fetchMatches) {
    const start = match.index ?? 0;
    const windowSlice = consoleSrc.slice(start, start + 420);
    assert.match(
      windowSlice,
      /redirect:\s*'error'/,
      `fetch() at offset ${start} must include redirect: 'error'`
    );
    assert.match(
      windowSlice,
      /cache:\s*'no-store'/,
      `fetch() at offset ${start} must include cache: 'no-store'`
    );
  }

  assert.doesNotMatch(
    consoleSrc,
    /\blocalStorage\b|\bsessionStorage\b/,
    'PlaceModerationConsole.tsx must never touch localStorage or sessionStorage'
  );
  assert.ok(
    tabsSrc.includes('ref={ref}'),
    'tabs.tsx TabsTrigger must forward ref to the underlying button element'
  );
  assert.doesNotMatch(
    consoleSrc,
    /\bconsole\.(?:log|debug|info|warn|error)\b/,
    'PlaceModerationConsole.tsx must never log moderation secrets or responses to console'
  );
  assert.doesNotMatch(
    consoleSrc,
    /role="dialog"|aria-modal="true"/,
    'PlaceModerationConsole.tsx must never use role="dialog" or aria-modal="true"'
  );
  assert.doesNotMatch(
    consoleSrc,
    /<select[\s>]/,
    'PlaceModerationConsole.tsx must never use raw <select> elements'
  );
  assert.doesNotMatch(
    consoleSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''),
    /#[0-9a-f]{3,8}/i,
    'PlaceModerationConsole.tsx must contain zero hardcoded hex colors'
  );

  for (const requiredToken of [
    "'X-Rate-Moderation-Secret'",
    '/api/v1/rate/admin/place-photos',
    '/api/v1/rate/admin/place-claims',
    '/api/v1/rate/admin/businesses',
    'DNS_TXT_NOT_VERIFIED',
    'ALREADY_VERIFIED',
    'INVALID_STATE_TRANSITION',
    "from '@/components/ui/dialog'",
    "from '@/components/ui/tabs'",
    'moderation-search-input',
    'moderation-search-clear',
    'moderation-search-count',
    'moderation-batch-toolbar',
    'moderation-select-all-visible',
    'moderation-clear-selection',
    'moderation-batch-approve',
    'moderation-batch-reject',
    'moderation-batch-confirm-dialog',
    'moderation-batch-summary',
    'moderation-batch-failures',
    'sessionGenerationRef',
    'batchRunningRef',
    'fetchSeqRef',
    'queueLoadErrorByScope',
    'role="status"',
    'aria-live="polite"',
  ]) {
    assert.ok(
      consoleSrc.includes(requiredToken),
      `PlaceModerationConsole.tsx must include ${requiredToken}`
    );
  }
  assert.match(
    consoleSrc,
    /executeBusinessModerationRequest\(\s*activeSecret,\s*item,\s*nextStatus,\s*false\s*\)/,
    'PlaceModerationConsole.tsx bulk business approval must remain profile-only (verifyDomain = false)'
  );

  // 3. Keyword search normalization and client-side filtering across Photos, Claims, Businesses, and Listings (DOS/Rate#3694).
  assert.equal(
    normalizeModerationSearchText('  Cà Phê Điện Máy  '),
    'ca phe dien may',
    'normalizeModerationSearchText must fold Vietnamese diacritics and trim'
  );
  assert.deepEqual(
    tokenizeModerationQuery('  acme.vn   Đà Nẵng  '),
    ['acme.vn', 'da', 'nang'],
    'tokenizeModerationQuery must split multi-token queries cleanly'
  );

  const samplePhotos: readonly AdminPlacePhoto[] = [
    {
      id: '11111111-1111-4111-8111-111111111101',
      place_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01',
      place_title: 'Cà Phê Sài Gòn',
      place_slug: 'ca-phe-sai-gon',
      uploader_display_name: 'Nguyễn Văn An',
      source: 'owner',
      review_id: null,
      url: 'https://cdn.rate.vn/place-photos/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01/1.jpg',
      thumb_url:
        'https://cdn.rate.vn/place-photos/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01/1-thumb.jpg',
      width: 1200,
      height: 800,
      status: 'pending',
      is_primary: true,
      moderation_reason: null,
      report_count: 0,
      created_at: '2026-12-01T10:00:00Z',
    },
    {
      id: '22222222-2222-4222-8222-222222222202',
      place_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02',
      place_title: 'Phở Bò Hà Nội',
      place_slug: 'pho-bo-ha-noi',
      uploader_display_name: 'Trần Bình',
      source: 'review',
      review_id: '99999999-9999-4999-8999-999999999889',
      url: 'https://cdn.rate.vn/place-photos/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02/2.jpg',
      thumb_url:
        'https://cdn.rate.vn/place-photos/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02/2-thumb.jpg',
      width: 800,
      height: 600,
      status: 'approved',
      is_primary: false,
      moderation_reason: 'Blurry storefront sign',
      report_count: 2,
      created_at: '2026-12-02T10:00:00Z',
    },
    {
      id: '33333333-3333-4333-8333-333333333303',
      place_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03',
      place_title: null,
      place_slug: null,
      uploader_display_name: 'Le Minh',
      source: 'review',
      review_id: '99999999-9999-4999-8999-999999999901',
      url: 'https://cdn.rate.vn/place-photos/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03/3.jpg',
      thumb_url:
        'https://cdn.rate.vn/place-photos/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03/3-thumb.jpg',
      width: 1000,
      height: 750,
      status: 'rejected',
      is_primary: false,
      moderation_reason: 'Duplicate upload',
      report_count: 0,
      created_at: '2026-12-03T10:00:00Z',
    },
  ];

  assert.equal(
    filterModerationPhotos(samplePhotos, '').length,
    3,
    'Empty photo search returns all items'
  );
  assert.deepEqual(
    filterModerationPhotos(samplePhotos, 'nguyen van an').map((p) => p.id),
    ['11111111-1111-4111-8111-111111111101'],
    'Photo search matches diacritic-folded uploader name'
  );
  assert.deepEqual(
    filterModerationPhotos(samplePhotos, 'aaaaaaaaaa03 review').map(
      (p) => p.id
    ),
    ['33333333-3333-4333-8333-333333333303'],
    'Photo search supports multi-token matching across UUID place_id and source'
  );
  assert.deepEqual(
    filterModerationPhotos(samplePhotos, 'storefront').map((p) => p.id),
    ['22222222-2222-4222-8222-222222222202'],
    'Photo search matches moderation_reason'
  );
  assert.deepEqual(
    filterModerationPhotos(samplePhotos, 'ca phe sai gon').map((p) => p.id),
    ['11111111-1111-4111-8111-111111111101'],
    'Photo search matches diacritic-folded place_title (DOS/Rate#3699)'
  );
  assert.deepEqual(
    filterModerationPhotos(samplePhotos, 'pho-bo-ha-noi').map((p) => p.id),
    ['22222222-2222-4222-8222-222222222202'],
    'Photo search matches place_slug (DOS/Rate#3699)'
  );
  assert.deepEqual(
    filterModerationPhotos(samplePhotos, '/pho-bo-ha-noi').map((p) => p.id),
    ['22222222-2222-4222-8222-222222222202'],
    'Photo search matches displayed /place_slug copied from card (DOS/Rate#3699)'
  );
  assert.equal(
    filterModerationPhotos(samplePhotos, 'nonexistent-keyword').length,
    0,
    'Non-matching photo search returns empty list'
  );

  const sampleClaims: readonly AdminPlaceClaim[] = [
    {
      id: '44444444-4444-4444-8444-444444444401',
      item_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccc01',
      place_title: 'Tiệm Cà Phê Bình Minh',
      place_slug: 'tiem-ca-phe-binh-minh',
      merchant_id: null,
      claimant_user_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd01',
      business_email: 'owner@acme-coffee.vn',
      verification_method: 'dns_txt',
      status: 'pending',
      verified_at: null,
      revoked_at: null,
      reviewed_by: null,
      metadata: {
        dns_txt_host: 'acme-coffee.vn',
        evidence_note: 'Published TXT record for Acme Coffee Saigon',
        review_note: 'Awaiting propagation',
      },
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T10:00:00Z',
    },
    {
      id: '55555555-5555-4555-8555-555555555502',
      item_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccc02',
      place_title: null,
      place_slug: null,
      merchant_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02',
      claimant_user_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd02',
      business_email: 'admin@beta-store.com',
      verification_method: 'domain_email',
      status: 'verified',
      verified_at: '2026-12-02T11:00:00Z',
      revoked_at: null,
      reviewed_by: 'mod-1',
      metadata: {
        website_host: 'beta-store.com',
        evidence_note: 'Verified domain email for Beta Flagship Store',
      },
      created_at: '2026-12-02T10:00:00Z',
      updated_at: '2026-12-02T11:00:00Z',
    },
  ];

  assert.deepEqual(
    filterModerationClaims(sampleClaims, 'acme-coffee.vn').map((c) => c.id),
    ['44444444-4444-4444-8444-444444444401'],
    'Claim search matches domain / DNS host'
  );
  assert.deepEqual(
    filterModerationClaims(sampleClaims, 'acme coffee saigon').map((c) => c.id),
    ['44444444-4444-4444-8444-444444444401'],
    'Claim search matches metadata evidence_note'
  );
  assert.deepEqual(
    filterModerationClaims(sampleClaims, 'beta-store.com').map((c) => c.id),
    ['55555555-5555-4555-8555-555555555502'],
    'Claim search matches metadata website_host'
  );
  assert.deepEqual(
    filterModerationClaims(sampleClaims, 'dddddddddd02').map((c) => c.id),
    ['55555555-5555-4555-8555-555555555502'],
    'Claim search matches claimant_user_id'
  );
  assert.deepEqual(
    filterModerationClaims(sampleClaims, 'binh minh').map((c) => c.id),
    ['44444444-4444-4444-8444-444444444401'],
    'Claim search matches diacritic-folded place_title (DOS/Rate#3699)'
  );
  assert.deepEqual(
    filterModerationClaims(sampleClaims, 'tiem-ca-phe-binh-minh').map(
      (c) => c.id
    ),
    ['44444444-4444-4444-8444-444444444401'],
    'Claim search matches place_slug (DOS/Rate#3699)'
  );
  assert.deepEqual(
    filterModerationClaims(sampleClaims, '/tiem-ca-phe-binh-minh').map(
      (c) => c.id
    ),
    ['44444444-4444-4444-8444-444444444401'],
    'Claim search matches displayed /place_slug copied from card (DOS/Rate#3699)'
  );

  // Place title/slug display formatting and SSR rendering (DOS/Rate#3699)
  assert.deepEqual(
    formatModerationPlaceDisplay({
      place_title: '  Cà Phê Sài Gòn  ',
      place_slug: '  /ca-phe-sai-gon ',
    }),
    { title: 'Cà Phê Sài Gòn', slug: 'ca-phe-sai-gon' },
    'formatModerationPlaceDisplay trims valid title and strips leading slashes from slug'
  );
  assert.deepEqual(
    formatModerationPlaceDisplay({ place_title: '   ', place_slug: null }),
    { title: null, slug: null },
    'formatModerationPlaceDisplay treats whitespace-only title as null'
  );
  const firstPhoto = samplePhotos[0];
  const thirdPhoto = samplePhotos[2];
  const firstClaim = sampleClaims[0];
  const secondClaim = sampleClaims[1];
  assert.ok(firstPhoto && thirdPhoto && firstClaim && secondClaim);

  assert.equal(
    formatModerationPhotoLabel(firstPhoto),
    'Nguyễn Văn An (Cà Phê Sài Gòn /ca-phe-sai-gon)',
    'formatModerationPhotoLabel includes place_title and /place_slug to distinguish same-named branches'
  );
  assert.equal(
    formatModerationPhotoLabel({
      ...firstPhoto,
      place_slug: null,
    }),
    'Nguyễn Văn An (Cà Phê Sài Gòn - aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01)',
    'formatModerationPhotoLabel appends place_id when title is present without slug'
  );
  assert.notEqual(
    formatModerationPhotoLabel({
      ...firstPhoto,
      place_title: 'Cafe Yen',
      place_slug: 'cafe-yen-q1',
    }),
    formatModerationPhotoLabel({
      ...firstPhoto,
      place_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb99',
      place_title: 'Cafe Yen',
      place_slug: 'cafe-yen-q3',
    }),
    'formatModerationPhotoLabel keeps same-named branches distinct in batch confirmations'
  );
  assert.equal(
    formatModerationPhotoLabel(thirdPhoto),
    'Le Minh (aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03)',
    'formatModerationPhotoLabel falls back to place_id UUID when title and slug are null'
  );
  assert.equal(
    formatModerationClaimLabel(firstClaim),
    'Tiệm Cà Phê Bình Minh /tiem-ca-phe-binh-minh (owner@acme-coffee.vn)',
    'formatModerationClaimLabel combines place_title, /place_slug, and business_email'
  );
  assert.equal(
    formatModerationClaimLabel({
      ...firstClaim,
      place_slug: null,
      business_email: null,
    }),
    'Tiệm Cà Phê Bình Minh - cccccccc-cccc-4ccc-8ccc-cccccccccc01',
    'formatModerationClaimLabel appends item_id when slug and email are null so same-named branches stay distinct'
  );
  assert.equal(
    formatModerationClaimLabel(secondClaim),
    'admin@beta-store.com',
    'formatModerationClaimLabel falls back to business_email when place_title and place_slug are null'
  );
  assert.equal(
    formatModerationClaimLabel({
      ...secondClaim,
      business_email: null,
    }),
    'cccccccc-cccc-4ccc-8ccc-cccccccccc02',
    'formatModerationClaimLabel falls back to item_id when place fields and email are null'
  );

  const enrichedSummaryHtml = renderToStaticMarkup(
    React.createElement(ModerationPlaceSummary, {
      placeTitle: 'Cà Phê Sài Gòn',
      placeSlug: 'ca-phe-sai-gon',
      fallbackId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01',
      fallbackLabel: 'Place ID',
      testId: 'photo-place-summary-1',
    })
  );
  assert.ok(
    enrichedSummaryHtml.includes('Cà Phê Sài Gòn'),
    'ModerationPlaceSummary renders enriched place_title'
  );
  assert.ok(
    enrichedSummaryHtml.includes('/ca-phe-sai-gon'),
    'ModerationPlaceSummary renders enriched place_slug with leading slash'
  );
  assert.ok(
    !enrichedSummaryHtml.includes('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01'),
    'ModerationPlaceSummary omits fallback UUID in header when title or slug is present'
  );

  const slugOnlySummaryHtml = renderToStaticMarkup(
    React.createElement(ModerationPlaceSummary, {
      placeTitle: null,
      placeSlug: 'orphan-slug-only',
      fallbackId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02',
      fallbackLabel: 'Place ID',
    })
  );
  assert.ok(
    slugOnlySummaryHtml.includes('/orphan-slug-only'),
    'ModerationPlaceSummary renders slug cleanly even when title is null'
  );
  assert.ok(
    !slugOnlySummaryHtml.includes('<h3'),
    'ModerationPlaceSummary does not render an empty heading when title is null'
  );

  const fallbackSummaryHtml = renderToStaticMarkup(
    React.createElement(ModerationPlaceSummary, {
      placeTitle: null,
      placeSlug: null,
      fallbackId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03',
      fallbackLabel: 'Place ID',
      testId: 'photo-place-summary-3',
    })
  );
  assert.ok(
    fallbackSummaryHtml.includes('Place ID:') &&
      fallbackSummaryHtml.includes('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03'),
    'ModerationPlaceSummary falls back to labeled UUID when title and slug are null'
  );

  const sampleBusinesses: readonly AdminBusinessRow[] = [
    {
      id: 'biz-1',
      slug: 'dien-may-xanh',
      name: 'Điện Máy Xanh',
      legal_name: 'Công ty Cổ phần Điện Máy Xanh',
      primary_type: 'seller',
      business_roles: ['seller', 'distributor'],
      country_code: 'VN',
      website_url: 'https://dienmayxanh.com',
      primary_domain: 'dienmayxanh.com',
      contact_email: 'contact@dienmayxanh.com',
      contact_phone: '18001061',
      tax_id: '0303217354',
      description: 'Consumer electronics retailer',
      verification_status: 'pending',
      domain_verified_at: null,
      verified_at: null,
      verified_by: null,
      created_by: 'user-1',
      created_at: '2026-12-01T08:00:00Z',
      updated_at: '2026-12-01T08:00:00Z',
    },
    {
      id: 'biz-2',
      slug: 'pho-gia-truyen-hn',
      name: 'Phở Gia Truyền Hà Nội',
      legal_name: null,
      primary_type: 'place_operator',
      business_roles: ['place_operator'],
      country_code: 'VN',
      website_url: 'https://phogiatruyen.vn',
      primary_domain: 'phogiatruyen.vn',
      contact_email: 'hello@phogiatruyen.vn',
      contact_phone: null,
      tax_id: null,
      description: 'Traditional beef noodle restaurant',
      verification_status: 'verified',
      domain_verified_at: '2026-12-02T08:00:00Z',
      verified_at: '2026-12-02T08:00:00Z',
      verified_by: 'mod-1',
      created_by: 'user-2',
      created_at: '2026-12-02T08:00:00Z',
      updated_at: '2026-12-02T08:00:00Z',
    },
  ];

  assert.deepEqual(
    filterModerationBusinesses(sampleBusinesses, 'dien may xanh').map(
      (b) => b.id
    ),
    ['biz-1'],
    'Business search matches Vietnamese name without diacritics'
  );
  assert.deepEqual(
    filterModerationBusinesses(sampleBusinesses, 'phogiatruyen.vn').map(
      (b) => b.id
    ),
    ['biz-2'],
    'Business search matches primary_domain'
  );
  assert.deepEqual(
    filterModerationBusinesses(sampleBusinesses, 'pho-gia-truyen-hn').map(
      (b) => b.id
    ),
    ['biz-2'],
    'Business search matches slug'
  );
  assert.deepEqual(
    filterModerationBusinesses(sampleBusinesses, '0303217354').map((b) => b.id),
    ['biz-1'],
    'Business search matches tax_id'
  );

  const sampleListings: readonly AdminBusinessListingRow[] = [
    {
      id: 'listing-1',
      business_id: 'biz-1',
      business_name: 'Điện Máy Xanh',
      business_domain: 'dienmayxanh.com',
      item_id: 'item-tv-1',
      master_product_id: null,
      merchant_id: null,
      claim_id: null,
      listing_kind: 'product',
      relationship_role: 'authorized_seller',
      title: 'Sony Bravia OLED 65-inch',
      category_slug: 'dien-tu-tivi',
      summary: 'Official warranty TV listing',
      website_url: 'https://dienmayxanh.com/tivi/sony-oled',
      address: null,
      province: 'Ho Chi Minh',
      price_vnd: 35_000_000,
      status: 'pending_review',
      moderation_note: null,
      reviewed_by: null,
      reviewed_at: null,
      created_by: 'user-1',
      created_at: '2026-12-01T09:00:00Z',
      updated_at: '2026-12-01T09:00:00Z',
    },
    {
      id: 'listing-2',
      business_id: 'biz-2',
      business_name: 'Phở Gia Truyền Hà Nội',
      business_domain: 'phogiatruyen.vn',
      item_id: null,
      master_product_id: null,
      merchant_id: null,
      claim_id: null,
      listing_kind: 'place',
      relationship_role: 'owner',
      title: 'Chi nhánh Hoàn Kiếm',
      category_slug: 'am-thuc-nha-hang',
      summary: 'Old quarter flagship',
      website_url: null,
      address: '49 Bat Dan, Hoan Kiem',
      province: 'Ha Noi',
      price_vnd: null,
      status: 'approved',
      moderation_note: null,
      reviewed_by: 'mod-1',
      reviewed_at: '2026-12-02T09:00:00Z',
      created_by: 'user-2',
      created_at: '2026-12-02T09:00:00Z',
      updated_at: '2026-12-02T09:00:00Z',
    },
  ];

  assert.deepEqual(
    filterModerationBusinessListings(sampleListings, 'bravia dienmayxanh').map(
      (l) => l.id
    ),
    ['listing-1'],
    'Listing search matches title + business_domain'
  );
  assert.deepEqual(
    filterModerationBusinessListings(sampleListings, 'chi nhanh hoan kiem').map(
      (l) => l.id
    ),
    ['listing-2'],
    'Listing search matches diacritic-folded Vietnamese title'
  );
  assert.deepEqual(
    filterModerationBusinessListings(sampleListings, 'am-thuc-nha-hang').map(
      (l) => l.id
    ),
    ['listing-2'],
    'Listing search matches category_slug'
  );

  // 4. Multi-select state helpers and batch action eligibility guards.
  let selection: readonly string[] = [];
  selection = toggleSelectionId(selection, 'a');
  selection = toggleSelectionId(selection, 'b');
  assert.deepEqual(
    selection,
    ['a', 'b'],
    'toggleSelectionId adds IDs in order'
  );
  selection = toggleSelectionId(selection, 'a');
  assert.deepEqual(selection, ['b'], 'toggleSelectionId removes selected ID');

  selection = selectAllVisibleIds(selection, ['b', 'c', 'd']);
  assert.deepEqual(
    selection,
    ['b', 'c', 'd'],
    'selectAllVisibleIds merges visible IDs without duplicating'
  );

  selection = removeSelectionIds(selection, ['b', 'd']);
  assert.deepEqual(
    selection,
    ['c'],
    'removeSelectionIds removes succeeded items while preserving remaining selected items'
  );

  selection = pruneSelectionIds(
    ['c', 'gone-1', 'still-here'],
    ['still-here', 'c']
  );
  assert.deepEqual(
    selection,
    ['c', 'still-here'],
    'pruneSelectionIds drops stale IDs absent from refreshed queue'
  );

  assert.equal(canApplyPhotoBatchAction(samplePhotos[0]!, 'approve'), true);
  assert.equal(canApplyPhotoBatchAction(samplePhotos[0]!, 'reject'), true);
  assert.equal(canApplyPhotoBatchAction(samplePhotos[1]!, 'approve'), false);
  assert.equal(canApplyPhotoBatchAction(samplePhotos[1]!, 'reject'), true);
  assert.equal(canApplyPhotoBatchAction(samplePhotos[2]!, 'approve'), true);
  assert.equal(canApplyPhotoBatchAction(samplePhotos[2]!, 'reject'), false);

  assert.equal(canApplyClaimBatchAction(sampleClaims[0]!, 'approve'), true);
  assert.equal(canApplyClaimBatchAction(sampleClaims[0]!, 'reject'), true);
  assert.equal(canApplyClaimBatchAction(sampleClaims[1]!, 'approve'), false);
  assert.equal(canApplyClaimBatchAction(sampleClaims[1]!, 'reject'), false);

  assert.equal(
    canApplyBusinessBatchAction(sampleBusinesses[0]!, 'approve'),
    true
  );
  assert.equal(
    canApplyBusinessBatchAction(sampleBusinesses[0]!, 'reject'),
    true
  );
  assert.equal(
    canApplyBusinessBatchAction(sampleBusinesses[1]!, 'approve'),
    false
  );
  assert.equal(
    canApplyBusinessBatchAction(sampleBusinesses[1]!, 'reject'),
    true
  );

  assert.equal(canApplyListingBatchAction(sampleListings[0]!, 'approve'), true);
  assert.equal(canApplyListingBatchAction(sampleListings[0]!, 'reject'), true);
  assert.equal(
    canApplyListingBatchAction(sampleListings[1]!, 'approve'),
    false
  );
  assert.equal(canApplyListingBatchAction(sampleListings[1]!, 'reject'), true);

  // 5. Batch execution: all-success, partial-failure (preserving failed selection & untouched unselected items), and 401 auth abort.
  const progressLog: Array<readonly [number, number]> = [];
  const executionOrder: string[] = [];
  const allOkSummary = await runBatchModeration({
    scope: 'photos',
    action: 'approve',
    items: [samplePhotos[0]!, samplePhotos[2]!],
    getId: (item) => item.id,
    getLabel: (item) => item.uploader_display_name,
    executeItem: async (item) => {
      executionOrder.push(item.id);
      return { ok: true };
    },
    fallbackError: 'Generic error',
    onProgress: (completed, total) => progressLog.push([completed, total]),
  });

  assert.equal(allOkSummary.scope, 'photos');
  assert.equal(allOkSummary.action, 'approve');
  assert.equal(allOkSummary.total, 2);
  assert.deepEqual(allOkSummary.succeededIds, [
    '11111111-1111-4111-8111-111111111101',
    '33333333-3333-4333-8333-333333333303',
  ]);
  assert.deepEqual(allOkSummary.failed, []);
  assert.equal(allOkSummary.unattemptedCount, 0);
  assert.equal(allOkSummary.abortedByAuth, false);
  assert.equal(allOkSummary.abortedByCancel, false);
  assert.equal(allOkSummary.authErrorMessage, null);
  assert.deepEqual(executionOrder, [
    '11111111-1111-4111-8111-111111111101',
    '33333333-3333-4333-8333-333333333303',
  ]);
  assert.deepEqual(progressLog, [
    [1, 2],
    [2, 2],
  ]);

  // Partial failure test: 4 selected items (2 succeed, 1 returns 409 conflict, 1 throws network error),
  // while 1 unselected item ('item-unselected') is never touched.
  const batchItems = [
    { id: 'c1', label: 'ok-1@example.com' },
    { id: 'c2', label: 'dns-missing@example.com' },
    { id: 'c3', label: 'network-fail@example.com' },
    { id: 'c4', label: 'ok-2@example.com' },
  ] as const;
  const selectedBeforeBatch: readonly string[] = ['c1', 'c2', 'c3', 'c4'];
  const partialSummary = await runBatchModeration({
    scope: 'claims',
    action: 'reject',
    items: batchItems,
    getId: (item) => item.id,
    getLabel: (item) => item.label,
    executeItem: async (item) => {
      if (item.id === 'c2') {
        return {
          ok: false,
          status: 409,
          code: 'CLAIM_STATE_CONFLICT',
          error: 'Claim changed concurrently (409).',
        };
      }
      if (item.id === 'c3') {
        throw new Error('Network offline');
      }
      return { ok: true };
    },
    fallbackError: 'Request failed.',
  });

  assert.equal(partialSummary.total, 4);
  assert.deepEqual(partialSummary.succeededIds, ['c1', 'c4']);
  assert.equal(partialSummary.failed.length, 2);
  assert.deepEqual(partialSummary.failed[0], {
    id: 'c2',
    label: 'dns-missing@example.com',
    status: 409,
    code: 'CLAIM_STATE_CONFLICT',
    error: 'Claim changed concurrently (409).',
  });
  assert.deepEqual(partialSummary.failed[1], {
    id: 'c3',
    label: 'network-fail@example.com',
    status: null,
    code: 'NETWORK_ERROR',
    error: 'Request failed.',
  });
  assert.equal(partialSummary.unattemptedCount, 0);
  assert.equal(partialSummary.abortedByAuth, false);
  assert.equal(partialSummary.abortedByCancel, false);

  const selectedAfterPartial = removeSelectionIds(
    selectedBeforeBatch,
    partialSummary.succeededIds
  );
  assert.deepEqual(
    selectedAfterPartial,
    ['c2', 'c3'],
    'Failed items must remain selected while succeeded items are cleared and unselected items remain unselected'
  );

  // Auth lock abort test (401 stops immediately without calling remaining items).
  const attemptedAfterAuth: string[] = [];
  const authAbortSummary = await runBatchModeration({
    scope: 'businesses',
    action: 'approve',
    items: [
      { id: 'b1', label: 'Biz 1' },
      { id: 'b2', label: 'Biz 2' },
      { id: 'b3', label: 'Biz 3' },
    ],
    getId: (item) => item.id,
    getLabel: (item) => item.label,
    executeItem: async (item) => {
      attemptedAfterAuth.push(item.id);
      if (item.id === 'b2') {
        return {
          ok: false,
          authLocked: true,
          status: 401,
          code: 'UNAUTHORIZED',
          error: 'Invalid moderation secret (401).',
        };
      }
      return { ok: true };
    },
    fallbackError: 'Request failed.',
  });

  assert.equal(authAbortSummary.abortedByAuth, true);
  assert.equal(authAbortSummary.abortedByCancel, false);
  assert.equal(authAbortSummary.unattemptedCount, 2);
  assert.equal(
    authAbortSummary.authErrorMessage,
    'Invalid moderation secret (401).'
  );
  assert.deepEqual(authAbortSummary.succeededIds, ['b1']);
  assert.deepEqual(authAbortSummary.failed, []);
  assert.deepEqual(
    attemptedAfterAuth,
    ['b1', 'b2'],
    'Batch execution must stop immediately on 401/503 without sending remaining items'
  );

  // 503 service-not-configured auth abort test.
  const attemptedOn503: string[] = [];
  const serviceAbortSummary = await runBatchModeration({
    scope: 'listings',
    action: 'reject',
    items: [
      { id: 'l1', label: 'Listing 1' },
      { id: 'l2', label: 'Listing 2' },
    ],
    getId: (item) => item.id,
    getLabel: (item) => item.label,
    executeItem: async (item) => {
      attemptedOn503.push(item.id);
      return {
        ok: false,
        authLocked: true,
        status: 503,
        code: 'MODERATION_NOT_CONFIGURED',
        error: 'Moderation endpoint is not configured (503).',
      };
    },
    fallbackError: 'Request failed.',
  });

  assert.equal(serviceAbortSummary.abortedByAuth, true);
  assert.equal(serviceAbortSummary.abortedByCancel, false);
  assert.equal(serviceAbortSummary.unattemptedCount, 2);
  assert.deepEqual(serviceAbortSummary.succeededIds, []);
  assert.deepEqual(serviceAbortSummary.failed, []);
  assert.deepEqual(
    attemptedOn503,
    ['l1'],
    'Batch execution must stop immediately on 503 MODERATION_NOT_CONFIGURED'
  );

  // Mid-batch session lock / unmount cancellation via shouldContinue.
  const attemptedBeforeCancel: string[] = [];
  let sessionAlive = true;
  const cancelSummary = await runBatchModeration({
    scope: 'photos',
    action: 'approve',
    items: [
      { id: 'p1', label: 'Photo 1' },
      { id: 'p2', label: 'Photo 2' },
      { id: 'p3', label: 'Photo 3' },
    ],
    getId: (item) => item.id,
    getLabel: (item) => item.label,
    shouldContinue: () => sessionAlive,
    executeItem: async (item) => {
      attemptedBeforeCancel.push(item.id);
      if (item.id === 'p1') {
        sessionAlive = false;
      }
      return { ok: true };
    },
    fallbackError: 'Request failed.',
  });

  assert.equal(cancelSummary.abortedByCancel, true);
  assert.equal(cancelSummary.abortedByAuth, false);
  assert.deepEqual(cancelSummary.succeededIds, ['p1']);
  assert.deepEqual(cancelSummary.failed, []);
  assert.equal(cancelSummary.unattemptedCount, 2);
  assert.equal(
    attemptedBeforeCancel.length,
    1,
    'Batch execution must attempt only the first item before cancellation'
  );
  assert.deepEqual(
    attemptedBeforeCancel,
    ['p1'],
    'Batch execution must halt immediately when shouldContinue becomes false (session locked / unmounted)'
  );

  // 6. Transient 503 vs MODERATION_NOT_CONFIGURED handling across claims/photos GET, PATCH, batch PATCH, and unlock (DOS/Rate#5076).
  const parserMessages = {
    unauthorizedError: 'Invalid moderation secret (401).',
    notConfiguredError:
      'Moderation secret is not configured on the server (503).',
    genericError:
      'Could not complete the moderation request. Please try again.',
  } as const;

  assert.equal(
    isModerationNotConfiguredResponse(503, 'MODERATION_NOT_CONFIGURED'),
    true
  );
  assert.equal(isModerationNotConfiguredResponse(503, 'QUERY_FAILED'), false);
  assert.equal(
    isModerationNotConfiguredResponse(503, 'schema_unavailable'),
    false
  );
  assert.equal(isModerationNotConfiguredResponse(503, undefined), false);

  // Claims GET: 503 QUERY_FAILED returns retryable queue_error (no auth_locked).
  const claimsGetQueryFailed =
    await parseAdminModerationQueueResponse<AdminPlaceClaim>(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Failed to load place claims',
          code: 'QUERY_FAILED',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      'claims',
      parserMessages
    );
  assert.deepEqual(claimsGetQueryFailed, {
    kind: 'queue_error',
    error: 'Failed to load place claims',
  });

  // Claims GET: non-JSON proxy 503 falls back to queue_error without locking.
  const claimsGetProxy503 =
    await parseAdminModerationQueueResponse<AdminPlaceClaim>(
      new Response('<html>503 Service Unavailable</html>', {
        status: 503,
        headers: { 'Content-Type': 'text/html' },
      }),
      'claims',
      parserMessages
    );
  assert.deepEqual(claimsGetProxy503, {
    kind: 'queue_error',
    error: parserMessages.genericError,
  });

  // Claims GET: 503 MODERATION_NOT_CONFIGURED and 401 still lock the session.
  const claimsGetNotConfigured =
    await parseAdminModerationQueueResponse<AdminPlaceClaim>(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Moderation secret is not configured',
          code: 'MODERATION_NOT_CONFIGURED',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      'claims',
      parserMessages
    );
  assert.deepEqual(claimsGetNotConfigured, {
    kind: 'auth_locked',
    error: parserMessages.notConfiguredError,
  });

  const claimsGetUnauthorized =
    await parseAdminModerationQueueResponse<AdminPlaceClaim>(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Unauthorized moderation token',
          code: 'UNAUTHORIZED',
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      ),
      'claims',
      parserMessages
    );
  assert.deepEqual(claimsGetUnauthorized, {
    kind: 'auth_locked',
    error: parserMessages.unauthorizedError,
  });

  // Claims GET: 200 OK returns parsed items.
  const claimsGetOk = await parseAdminModerationQueueResponse<AdminPlaceClaim>(
    new Response(JSON.stringify({ ok: true, data: { claims: sampleClaims } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
    'claims',
    parserMessages
  );
  assert.equal(claimsGetOk.kind, 'ok');
  if (claimsGetOk.kind === 'ok') {
    assert.equal(claimsGetOk.items.length, sampleClaims.length);
  }

  // Photos GET: transient 503 returns queue_error while 503 MODERATION_NOT_CONFIGURED locks.
  const photosGetTransient503 =
    await parseAdminModerationQueueResponse<AdminPlacePhoto>(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Could not load moderation queue',
          code: 'QUERY_FAILED',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      'photos',
      parserMessages
    );
  assert.deepEqual(photosGetTransient503, {
    kind: 'queue_error',
    error: 'Could not load moderation queue',
  });

  const photosGetNotConfigured =
    await parseAdminModerationQueueResponse<AdminPlacePhoto>(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Moderation secret is not configured',
          code: 'MODERATION_NOT_CONFIGURED',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      'photos',
      parserMessages
    );
  assert.deepEqual(photosGetNotConfigured, {
    kind: 'auth_locked',
    error: parserMessages.notConfiguredError,
  });

  // Claims PATCH: 503 QUERY_FAILED and 503 schema_unavailable return retryable per-item errors without authLocked.
  const claimPatchQueryFailed = await parseAdminModerationMutationResponse(
    new Response(
      JSON.stringify({
        ok: false,
        error: 'Failed to review place claim',
        code: 'QUERY_FAILED',
      }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    ),
    parserMessages
  );
  assert.equal(claimPatchQueryFailed.authLocked, undefined);
  assert.deepEqual(claimPatchQueryFailed, {
    ok: false,
    status: 503,
    code: 'QUERY_FAILED',
    error: 'Failed to review place claim',
  });

  const claimPatchSchemaUnavailable =
    await parseAdminModerationMutationResponse(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Business claims service is not configured',
          code: 'schema_unavailable',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      parserMessages
    );
  assert.equal(claimPatchSchemaUnavailable.authLocked, undefined);
  assert.deepEqual(claimPatchSchemaUnavailable, {
    ok: false,
    status: 503,
    code: 'schema_unavailable',
    error: 'Business claims service is not configured',
  });

  // Claims PATCH: non-JSON proxy 503 preserves session and uses genericError.
  const claimPatchProxy503 = await parseAdminModerationMutationResponse(
    new Response('Service Temporarily Unavailable', {
      status: 503,
      headers: { 'Content-Type': 'text/plain' },
    }),
    parserMessages
  );
  assert.equal(claimPatchProxy503.authLocked, undefined);
  assert.deepEqual(claimPatchProxy503, {
    ok: false,
    status: 503,
    code: null,
    error: parserMessages.genericError,
  });

  // Claims PATCH: 503 MODERATION_NOT_CONFIGURED and 401 still return authLocked: true.
  const claimPatchNotConfigured = await parseAdminModerationMutationResponse(
    new Response(
      JSON.stringify({
        ok: false,
        error: 'Moderation secret is not configured',
        code: 'MODERATION_NOT_CONFIGURED',
      }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    ),
    parserMessages
  );
  assert.deepEqual(claimPatchNotConfigured, {
    ok: false,
    authLocked: true,
    status: 503,
    code: 'MODERATION_NOT_CONFIGURED',
    error: parserMessages.notConfiguredError,
  });

  const claimPatchUnauthorized = await parseAdminModerationMutationResponse(
    new Response(
      JSON.stringify({
        ok: false,
        error: 'Unauthorized moderation token',
        code: 'UNAUTHORIZED',
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } }
    ),
    parserMessages
  );
  assert.deepEqual(claimPatchUnauthorized, {
    ok: false,
    authLocked: true,
    status: 401,
    code: 'UNAUTHORIZED',
    error: parserMessages.unauthorizedError,
  });

  // Claims PATCH: custom 409 error mapper still runs for domain-specific conflicts.
  const claimPatchDnsConflict = await parseAdminModerationMutationResponse(
    new Response(
      JSON.stringify({
        ok: false,
        error: 'DNS TXT record not verified',
        code: 'DNS_TXT_NOT_VERIFIED',
      }),
      { status: 409, headers: { 'Content-Type': 'application/json' } }
    ),
    parserMessages,
    (status, payload) =>
      status === 409 && payload?.code === 'DNS_TXT_NOT_VERIFIED'
        ? 'Mapped DNS TXT error'
        : payload?.error || parserMessages.genericError
  );
  assert.deepEqual(claimPatchDnsConflict, {
    ok: false,
    status: 409,
    code: 'DNS_TXT_NOT_VERIFIED',
    error: 'Mapped DNS TXT error',
  });

  // Photos PATCH: 503 schema_unavailable returns retryable per-item error without locking.
  const photoPatchSchemaUnavailable =
    await parseAdminModerationMutationResponse(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Place photos schema is not available yet',
          code: 'schema_unavailable',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      parserMessages
    );
  assert.equal(photoPatchSchemaUnavailable.authLocked, undefined);
  assert.deepEqual(photoPatchSchemaUnavailable, {
    ok: false,
    status: 503,
    code: 'schema_unavailable',
    error: 'Place photos schema is not available yet',
  });

  // Batch claims PATCH: transient 503 QUERY_FAILED and 503 schema_unavailable record per-item failures and continue subsequent items.
  const batchClaimsAttempted: string[] = [];
  const batchClaimsTransient503 = await runBatchModeration({
    scope: 'claims',
    action: 'approve',
    items: [
      { id: 'claim-1', label: 'c1@example.com' },
      { id: 'claim-2', label: 'c2@example.com' },
      { id: 'claim-3', label: 'c3@example.com' },
    ],
    getId: (item) => item.id,
    getLabel: (item) => item.label,
    executeItem: async (item) => {
      batchClaimsAttempted.push(item.id);
      if (item.id === 'claim-1') {
        return parseAdminModerationMutationResponse(
          new Response(
            JSON.stringify({
              ok: false,
              error: 'PostgREST temporarily unavailable',
              code: 'QUERY_FAILED',
            }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          ),
          parserMessages
        );
      }
      if (item.id === 'claim-2') {
        return parseAdminModerationMutationResponse(
          new Response(
            JSON.stringify({
              ok: false,
              error: 'Business claims service is not configured',
              code: 'schema_unavailable',
            }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          ),
          parserMessages
        );
      }
      return parseAdminModerationMutationResponse(
        new Response(
          JSON.stringify({ ok: true, data: { claim: { id: item.id } } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        ),
        parserMessages
      );
    },
    fallbackError: parserMessages.genericError,
  });

  assert.deepEqual(
    batchClaimsAttempted,
    ['claim-1', 'claim-2', 'claim-3'],
    'Batch claims PATCH must not abort subsequent items on transient 503 QUERY_FAILED or schema_unavailable'
  );
  assert.equal(batchClaimsTransient503.abortedByAuth, false);
  assert.equal(batchClaimsTransient503.unattemptedCount, 0);
  assert.deepEqual(batchClaimsTransient503.succeededIds, ['claim-3']);
  assert.deepEqual(batchClaimsTransient503.failed, [
    {
      id: 'claim-1',
      label: 'c1@example.com',
      status: 503,
      code: 'QUERY_FAILED',
      error: 'PostgREST temporarily unavailable',
    },
    {
      id: 'claim-2',
      label: 'c2@example.com',
      status: 503,
      code: 'schema_unavailable',
      error: 'Business claims service is not configured',
    },
  ]);

  // Batch claims PATCH: 503 MODERATION_NOT_CONFIGURED still locks and aborts remaining items.
  const batchClaimsAuthAbortAttempted: string[] = [];
  const batchClaimsNotConfiguredAbort = await runBatchModeration({
    scope: 'claims',
    action: 'reject',
    items: [
      { id: 'claim-a', label: 'a@example.com' },
      { id: 'claim-b', label: 'b@example.com' },
      { id: 'claim-c', label: 'c@example.com' },
    ],
    getId: (item) => item.id,
    getLabel: (item) => item.label,
    executeItem: async (item) => {
      batchClaimsAuthAbortAttempted.push(item.id);
      if (item.id === 'claim-b') {
        return parseAdminModerationMutationResponse(
          new Response(
            JSON.stringify({
              ok: false,
              error: 'Moderation secret is not configured',
              code: 'MODERATION_NOT_CONFIGURED',
            }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          ),
          parserMessages
        );
      }
      return parseAdminModerationMutationResponse(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
        parserMessages
      );
    },
    fallbackError: parserMessages.genericError,
  });

  assert.deepEqual(batchClaimsAuthAbortAttempted, ['claim-a', 'claim-b']);
  assert.equal(batchClaimsNotConfiguredAbort.abortedByAuth, true);
  assert.equal(batchClaimsNotConfiguredAbort.unattemptedCount, 2);
  assert.deepEqual(batchClaimsNotConfiguredAbort.succeededIds, ['claim-a']);
  assert.equal(
    batchClaimsNotConfiguredAbort.authErrorMessage,
    parserMessages.notConfiguredError
  );

  // Unlock decision helper: unlock succeeds when claims fails transiently (503 QUERY_FAILED) while other queues authenticate,
  // but never unlocks if any queue returns auth_locked, stale, or if zero queues authenticated.
  assert.equal(
    shouldUnlockFromQueueFetchResults(['ok', 'ok', 'ok', 'ok']),
    true,
    'Unlock succeeds when all queues load'
  );
  assert.equal(
    shouldUnlockFromQueueFetchResults(['ok', 'queue_error', 'ok', 'ok']),
    true,
    'Unlock succeeds when claims fails transiently while other queues verify the secret'
  );
  assert.equal(
    shouldUnlockFromQueueFetchResults([
      'queue_error',
      'queue_error',
      'ok',
      'queue_error',
    ]),
    true,
    'Unlock succeeds when at least one queue verifies the secret and none are auth_locked'
  );
  assert.equal(
    shouldUnlockFromQueueFetchResults([
      'queue_error',
      'queue_error',
      'queue_error',
      'queue_error',
    ]),
    false,
    'Unlock must stay locked when zero queues verify the secret'
  );
  assert.equal(
    shouldUnlockFromQueueFetchResults(['ok', 'auth_locked', 'ok', 'ok']),
    false,
    'Unlock must stay locked when any queue returns auth_locked (401 or 503 MODERATION_NOT_CONFIGURED)'
  );
  assert.equal(
    shouldUnlockFromQueueFetchResults(['ok', 'stale', 'ok', 'ok']),
    false,
    'Unlock must not apply stale results after session generation changes'
  );

  // Source guards: no bare `res.status === 503` checks remain anywhere in PlaceModerationConsole.tsx.
  assert.doesNotMatch(
    consoleSrc,
    /\bif\s*\(\s*res\.status\s*===\s*503\s*\)/,
    'PlaceModerationConsole.tsx must never lock on bare res.status === 503 without checking MODERATION_NOT_CONFIGURED'
  );
  assert.ok(
    consoleSrc.includes('parseAdminModerationQueueResponse<AdminPlacePhoto>'),
    'fetchPhotosQueue must use parseAdminModerationQueueResponse'
  );
  assert.ok(
    consoleSrc.includes('parseAdminModerationQueueResponse<AdminPlaceClaim>'),
    'fetchClaimsQueue must use parseAdminModerationQueueResponse'
  );
  assert.ok(
    consoleSrc.includes('parseAdminModerationMutationResponse('),
    'PlaceModerationConsole.tsx must use parseAdminModerationMutationResponse for photos/claims PATCH'
  );
  assert.ok(
    consoleSrc.includes('shouldUnlockFromQueueFetchResults(results)'),
    'unlockWithSecret must evaluate all queue results via shouldUnlockFromQueueFetchResults'
  );

  // 7. Queue load-error rendering and 0-count badge suppression across all 4 scopes (DOS/Rate#5080).
  assert.equal(
    resolveModerationQueueViewState({
      loading: true,
      hasLoadError: true,
      totalCount: 0,
      filteredCount: 0,
    }),
    'loading'
  );
  assert.equal(
    resolveModerationQueueViewState({
      loading: false,
      hasLoadError: true,
      totalCount: 0,
      filteredCount: 0,
    }),
    'load_error',
    'Load error must take precedence over empty-queue state when totalCount is 0'
  );
  assert.equal(
    resolveModerationQueueViewState({
      loading: false,
      hasLoadError: true,
      totalCount: 4,
      filteredCount: 4,
    }),
    'load_error',
    'Load error must surface retry card even when stale cached rows exist'
  );
  assert.equal(
    resolveModerationQueueViewState({
      loading: false,
      hasLoadError: false,
      totalCount: 0,
      filteredCount: 0,
    }),
    'empty'
  );
  assert.equal(
    resolveModerationQueueViewState({
      loading: false,
      hasLoadError: false,
      totalCount: 4,
      filteredCount: 0,
    }),
    'search_empty'
  );
  assert.equal(
    resolveModerationQueueViewState({
      loading: false,
      hasLoadError: false,
      totalCount: 4,
      filteredCount: 2,
    }),
    'ready'
  );

  for (const scope of [
    'photos',
    'claims',
    'businesses',
    'listings',
  ] as const satisfies readonly ModerationQueueScope[]) {
    const errorCardHtml = renderToStaticMarkup(
      React.createElement(ModerationQueueLoadErrorCard, {
        scope,
        title: 'Could not load moderation queue',
        description: 'Upstream 503 error. Please retry.',
        retryLabel: 'Retry',
        onRetry: () => {},
      })
    );
    assert.match(errorCardHtml, /role="alert"/);
    assert.ok(
      errorCardHtml.includes(`data-testid="moderation-queue-error-${scope}"`),
      `ModerationQueueLoadErrorCard must render scope testid for ${scope}`
    );
    assert.ok(
      errorCardHtml.includes(`data-testid="moderation-queue-retry-${scope}"`),
      `ModerationQueueLoadErrorCard must render retry button testid for ${scope}`
    );
    assert.ok(errorCardHtml.includes('Could not load moderation queue'));
    assert.ok(errorCardHtml.includes('Upstream 503 error. Please retry.'));
    assert.ok(errorCardHtml.includes('Retry'));
  }

  // Verify queueLoadErrorByScope.<scope> appears BEFORE <queue>.length === 0 across all 4 queues,
  // and that 0-count badges are hidden whenever that scope has a load error.
  for (const [scope, emptyExpr] of [
    ['photos', 'photos.length === 0'],
    ['claims', 'claims.length === 0'],
    ['businesses', 'adminBusinesses.length === 0'],
    ['listings', 'adminBusinessListings.length === 0'],
  ] as const) {
    const errorBranchIdx = consoleSrc.indexOf(
      `: queueLoadErrorByScope.${scope} ? (`
    );
    const emptyBranchIdx = consoleSrc.indexOf(`: ${emptyExpr} ? (`);
    assert.ok(
      errorBranchIdx > 0,
      `PlaceModerationConsole.tsx must render a queueLoadErrorByScope.${scope} branch`
    );
    assert.ok(
      emptyBranchIdx > errorBranchIdx,
      `queueLoadErrorByScope.${scope} branch must precede ${emptyExpr}`
    );
    assert.ok(
      consoleSrc.includes(`!queueLoadErrorByScope.${scope}`),
      `PlaceModerationConsole.tsx must hide ${scope} count badge when queueLoadErrorByScope.${scope} is true`
    );
  }
  assert.ok(
    consoleSrc.includes('!queueLoadErrorByScope[activeScope]'),
    'PlaceModerationConsole.tsx must hide search count badge when active scope has a load error'
  );

  assert.ok(
    pageSrc.includes('robots: { index: false, follow: false }'),
    'admin/moderation/page.tsx must export robots: { index: false, follow: false }'
  );
  assert.ok(
    robotsSrc.includes("'/admin'"),
    'robots.ts must keep /admin in PRIVATE_DISALLOW_PATHS'
  );
  assert.equal(
    sitemapSrc.includes('/admin'),
    false,
    'sitemap.ts must not include /admin routes'
  );

  // Zero em-dashes, en-dashes, or HTML dash entities across all touched/new files.
  for (const [label, content] of [
    ['PlaceModerationConsole.tsx', consoleSrc],
    ['admin/moderation/page.tsx', pageSrc],
    ['tabs.tsx', tabsSrc],
    [
      'place-moderation-console.test.ts',
      readFileSync(fileURLToPath(import.meta.url), 'utf8'),
    ],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(content),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  console.warn('  ✅ PlaceModerationConsole & /admin/moderation suite passed');
}

void main();
