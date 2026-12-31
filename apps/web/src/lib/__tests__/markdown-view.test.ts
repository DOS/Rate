import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  type MasterProduct,
  type MerchantOffer,
  type MerchantProfileDetail,
  type RatePlatformStats,
} from '../rate-api';
import { ALL_CANONICAL_CATEGORY_SLUGS } from '../rate-domain';
import {
  MARKDOWN_COOKIE_LOCALE_HEADER,
  MARKDOWN_NEGOTIATED_HEADER,
  createMarkdownNegotiationProof,
  formatMarkdownStars5,
  isMarkdownNegotiablePath,
  normalizeMarkdownPath,
  prefersMarkdownAccept,
  resolvePreferredMarkdownLocale,
  renderAboutMarkdown,
  verifyMarkdownNegotiationProof,
  renderCategoryMarkdown,
  renderChainBranchesMarkdown,
  renderChainsDirectoryMarkdown,
  renderComboCartMarkdown,
  renderCompareHubMarkdown,
  renderContactUsMarkdown,
  renderDealsMarkdown,
  renderDevelopersMarkdown,
  renderFaqMarkdown,
  renderHomeMarkdown,
  renderInspectMarkdown,
  renderLeaderboardMarkdown,
  renderMerchantMarkdown,
  renderMerchantsDirectoryMarkdown,
  renderPrivacyPolicyMarkdown,
  renderProductMarkdown,
  renderRequestsMarkdown,
  renderReviewerProfileMarkdown,
  renderVersusMarkdown,
  safeMarkdownExternalUrl,
  safeRateCanonicalUrl,
} from '../markdown-view';
import { type ProductOriginProfile } from '../product-origin-profile';
import { scoreMasterProductForLeaderboard } from '../leaderboard-engine';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const FIXED_OBSERVED_AT = '2026-12-04T10:52:29.000Z';

function hasCanonicalRateUrl(
  markdown: string,
  expectedPath: string,
  expectedSearch?: string
): boolean {
  const matches = markdown.match(/https?:\/\/[^\s)>\]`]+/g) ?? [];
  return matches.some((raw) => {
    const cleaned = raw.replace(/[.,;:'"]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.origin !== 'https://rate.vn') return false;
      if (parsed.pathname !== expectedPath) return false;
      if (expectedSearch !== undefined && parsed.search !== expectedSearch) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  });
}

function makeProduct(
  overrides: Partial<MasterProduct> & { id: string; slug: string; name: string }
): MasterProduct {
  return {
    brand: 'Apple',
    model: overrides.name,
    model_key: overrides.slug,
    has_5g: true,
    specifications: {
      display: { refresh_rate_hz: 120, type: 'LTPO OLED' },
      hardware: { chipset: 'Apple A18 Pro', ram_gb: 8 },
    },
    key_specs: {
      chipset: 'Apple A18 Pro',
      ram_gb: 8,
      storage_gb: 256,
    },
    images: ['/img/devices/apple-iphone-16-pro-max-256gb.jpg'],
    colors: ['Natural Titanium'],
    min_price: 28_990_000,
    max_price: 32_990_000,
    merchant_count: 3,
    total_reviews: 42,
    average_rating: 4.8,
    rating_score: 4.82,
    user_rating_weighted: 4.82,
    expert_rating: 9.2,
    authentic_review_count: 40,
    criteria_scores: {
      screen: { score: 4.8, writers: 10 },
      performance: { score: 4.9, writers: 10 },
      camera: { score: 4.9, writers: 10 },
      battery: { score: 4.6, writers: 10 },
      value: { score: 4.3, writers: 10 },
    },
    status: 'published',
    metadata: { category_slug: 'smartphones' },
    updated_at: '2026-12-04T09:00:00.000Z',
    ...overrides,
  } as MasterProduct;
}

function makeOffer(
  overrides: Partial<MerchantOffer> & {
    id: string;
    platform: string;
    price_current: number;
  }
): MerchantOffer {
  return {
    title: 'Apple iPhone 16 Pro Max 256GB VN/A',
    price_original: 34_990_000,
    stock: 10,
    rating_star: 4.9,
    rating_count: 100,
    url: `https://${overrides.platform}.vn/item/${overrides.id}`,
    availability: 'in_stock',
    merchant: {
      id: `merchant-${overrides.platform}`,
      name: `${overrides.platform.toUpperCase()} Official`,
      platform: overrides.platform,
      is_official: true,
      rating_star: 4.9,
      follower_count: 50_000,
      location: 'Ho Chi Minh City',
      risk_score: 8,
      dosafe_risk_score: 5,
      review_risk_score: 7,
      review_risk_breakdown: { total_reviews: 20 },
    },
    ...overrides,
  };
}

function assertCleanMarkdown(md: string, label: string) {
  assert.ok(
    md.includes('Canonical URL: https://rate.vn'),
    `${label}: Canonical URL`
  );
  assert.ok(md.includes('Observed At: '), `${label}: Observed At`);
  assert.equal(
    /[\u2013\u2014]/.test(md),
    false,
    `${label}: must contain zero em-dashes or en-dashes`
  );
  assert.doesNotMatch(
    md,
    /(?:\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?\b|\bout of 10\b|\bthang (?:điểm )?10\b)/i,
    `${label}: must never display 10-point ratings`
  );
}

function assertCleanNotFoundMarkdown(md: string, label: string) {
  assert.ok(md.length > 20, `${label}: body length must exceed 20 chars`);
  assert.ok(md.includes('Requested Path: '), `${label}: Requested Path`);
  assert.ok(md.includes('Observed At: '), `${label}: Observed At`);
  assert.equal(
    /[\u2013\u2014]/.test(md),
    false,
    `${label}: must contain zero em-dashes or en-dashes`
  );
  assert.doesNotMatch(
    md,
    /(?:<!doctype|<html\b|<body\b)/i,
    `${label}: must not contain HTML markup`
  );
  assert.doesNotMatch(
    md,
    /(?:\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?\b|\bout of 10\b|\bthang (?:điểm )?10\b)/i,
    `${label}: must never display 10-point ratings`
  );
}

function extractMarkdownUrls(md: string): Set<string> {
  return new Set(Array.from(md.matchAll(/https:\/\/[^\s)>`]+/g), (m) => m[0]));
}

/** MCP discovery lines shared by the Markdown views (#6572). */
const MCP_SERVER_LINE =
  '- Rate MCP Server (Streamable HTTP): https://mcp.rate.vn (alias: https://rate.vn/api/mcp)';
const MCP_SERVER_CARD_LINE =
  '- MCP Server Card: https://rate.vn/.well-known/mcp/server-card.json (legacy descriptor: https://rate.vn/.well-known/mcp.json)';

async function runTests() {
  // 1. prefersMarkdownAccept RFC 9110 parser
  for (const [header, expected] of [
    ['text/markdown', true],
    ['TEXT/MARKDOWN', true],
    ['text/markdown; charset=utf-8', true],
    ['text/markdown;q=0.9, text/html;q=0.8', true],
    ['text/html;q=0.5, text/markdown;q=0.8', true],
    ['text/markdown, */*;q=0.8', true],
    ['text/markdown;q=0.5, text/html;q=0', true],
    ['text/markdown;q=0.8, application/json;q=0.9', true],
    ['text/markdown, text/html', false],
    ['text/markdown;q=0.9, text/html;q=0.9', false],
    ['text/markdown;q=0.7, text/html;q=0.9', false],
    ['text/markdown;q=0', false],
    ['text/markdown;q=bad', false],
    ['text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', false],
    ['text/plain; foo="a,text/markdown;q=1,b"', false],
    ['text/plain; foo="a\\",text/markdown;q=1,b"', false],
    ['text/plain; foo="bar\\\\", text/markdown;q=0.9', true],
    ['text/markdown; profile="a;q=0;b"', true],
    ['text/markdown; profile="a;q=0"; q=0.9', true],
    ['text/markdown; profile="a\\"b,text/html;q=1"; q=0.8', true],
    ['text/markdown; q=0.8, text/html; profile="a;q=0.1"; q=0.9', false],
    ['text/markdown; profile="a\\\\", text/html;q=1', false],
    ['text/markdown; profile="a\\\\\\"', false],
    ['text/markdown; profile="unterminated', false],
    ['text/markdown; profile="trailing\\', false],
    ['text/markdown; q=0.9, text/html; profile="unterminated', false],
    [`text/markdown; p=${'a'.repeat(2048 - 'text/markdown; p='.length)}`, true],
    [
      `text/markdown; p=${'a'.repeat(2049 - 'text/markdown; p='.length)}`,
      false,
    ],
    [`text/markdown, text/html; p=${'a'.repeat(2048)}`, false],
    ['*/*', false],
    ['text/*', false],
    ['application/json', false],
    ['', false],
    [null, false],
  ] as const) {
    assert.equal(
      prefersMarkdownAccept(header),
      expected,
      `prefersMarkdownAccept(${JSON.stringify(header)})`
    );
  }

  // 1b. resolvePreferredMarkdownLocale RFC 9110 Accept-Language q-weight parser
  for (const [acceptLang, expectedLocale] of [
    [null, 'vi'],
    ['', 'vi'],
    ['   ', 'vi'],
    ['en-US,en;q=0.9,vi;q=0.5', 'en'],
    ['cs-CZ,cs;q=0.9,en;q=0.8', 'en'],
    ['vi-VN,vi;q=0.9,en;q=0.8', 'vi'],
    ['fr-FR, de-DE;q=0.9', 'vi'],
    ['en;q=0, vi;q=0.5', 'vi'],
    ['en;q=0, cs;q=0.7', 'vi'],
    ['en;q=0.5, cs;q=0.9', 'en'],
    ['en;q=bad, cs;q=0.5', 'vi'],
    ['*, *;q=0.5', 'vi'],
    ['vi_VN', 'vi'],
    ['en_GB', 'en'],
    ['cs_CZ;q=1.0, en;q=0.8', 'en'],
  ] as const) {
    assert.equal(
      resolvePreferredMarkdownLocale(acceptLang),
      expectedLocale,
      `resolvePreferredMarkdownLocale(${JSON.stringify(acceptLang)})`
    );
  }

  // 1c. HMAC negotiation proof creation & verification
  const validProofHdr = createMarkdownNegotiationProof('/compare', 'en', false);
  const validProofCookie = createMarkdownNegotiationProof(
    '/compare',
    'en',
    true
  );
  assert.equal(
    verifyMarkdownNegotiationProof(validProofHdr, '/compare', 'en', false),
    true
  );
  assert.equal(
    verifyMarkdownNegotiationProof(validProofCookie, '/compare', 'en', true),
    true
  );
  assert.equal(verifyMarkdownNegotiationProof('1', '/compare', 'en'), false);
  assert.equal(verifyMarkdownNegotiationProof('', '/compare', 'en'), false);
  assert.equal(verifyMarkdownNegotiationProof(null, '/compare', 'en'), false);
  assert.equal(
    verifyMarkdownNegotiationProof(validProofHdr, '/deals', 'en', false),
    false,
    'proof bound to /compare must fail on /deals'
  );
  assert.equal(
    verifyMarkdownNegotiationProof(validProofHdr, '/compare', 'vi', false),
    false,
    'proof bound to en must fail on vi'
  );
  assert.equal(
    verifyMarkdownNegotiationProof(validProofHdr, '/compare', 'en', true),
    false,
    'cookieless proof must fail if cookie flag is spoofed'
  );

  // 2. isMarkdownNegotiablePath & normalizeMarkdownPath
  for (const validPath of [
    '/',
    '/deals',
    '/deals/',
    '/inspect',
    '/inspect/',
    '/leaderboard',
    '/merchants',
    '/compare',
    '/compare/',
    '/developers',
    '/developers/',
    '/faq',
    '/faq/',
    '/about-us',
    '/about-us/',
    '/privacy-policy',
    '/privacy-policy/',
    '/contact-us',
    '/contact-us/',
    '/merchants/anker.vn',
    '/merchants/viettel.store',
    '/compare/iphone-16-vs-galaxy-s25',
    '/compare/nokia-7.2-vs-nokia-8.1',
    '/compare/iphone-16@256gb-vs-galaxy-s25@256gb',
    ...ALL_CANONICAL_CATEGORY_SLUGS.map((c) => `/${c}`),
    '/smartphones/nokia-8.1',
    '/vps-hosting/nhanhoa-cloud-vps.ssd',
    '/monitors/lg-ultragear-27gr75q.b',
  ]) {
    assert.equal(
      isMarkdownNegotiablePath(validPath),
      true,
      `${validPath} must be negotiable`
    );
  }
  assert.equal(normalizeMarkdownPath('/deals/'), '/deals');
  assert.equal(normalizeMarkdownPath('/compare/'), '/compare');
  assert.equal(normalizeMarkdownPath('/inspect/'), '/inspect');
  assert.equal(normalizeMarkdownPath('/developers/'), '/developers');
  assert.equal(normalizeMarkdownPath('/faq/'), '/faq');
  assert.equal(normalizeMarkdownPath('/about-us/'), '/about-us');
  assert.equal(normalizeMarkdownPath('/privacy-policy/'), '/privacy-policy');
  assert.equal(normalizeMarkdownPath('/contact-us/'), '/contact-us');

  for (const invalidPath of [
    '',
    'deals',
    '/api/health',
    '/api/v1/rate/products',
    '/_next/static/chunks/main.js',
    '/login',
    '/watchlist',
    '/foo.png',
    '/ads.txt',
    '/llms.txt',
    '/llms-full.txt',
    '/robots.txt',
    '/sitemap.xml',
    '/smartphones.rsc',
    '/smartphones/nokia-8.1.rsc',
    '/merchants/anker.vn.rsc',
    '/smartphones.segments/_tree.segment.rsc',
    '/smartphones/photo.jpg',
    '/vi/smartphones',
    '/en/deals',
    '/compare/same-vs-same',
    '/compare/only-one',
    '/smartphones/../login',
    '/smartphones/foo..bar',
    '/smartphones/100%25.png',
    '/smartphones/a/extra',
    '/unknown-category',
    '/deals?foo=bar',
  ]) {
    assert.equal(
      isMarkdownNegotiablePath(invalidPath),
      false,
      `${invalidPath} must NOT be negotiable`
    );
  }

  // 3. Pure renderers: 5-star policy, escaping, unanalyzed risk, bait exclusion
  assert.equal(safeRateCanonicalUrl('https://rate.vn'), 'https://rate.vn');
  assert.equal(
    safeRateCanonicalUrl('https://rate.vn/smartphones/nokia-8.1'),
    'https://rate.vn/smartphones/nokia-8.1'
  );
  assert.equal(
    safeRateCanonicalUrl('/smartphones/nokia-8.1'),
    'https://rate.vn/smartphones/nokia-8.1'
  );
  for (const lookalikeUrl of [
    'https://rate.vn.evil.com/phish',
    'https://rate.vn@evil.com/phish',
    'http://rate.vn/deals',
    '//evil.com/phish',
    'javascript:alert(1)',
  ]) {
    assert.equal(
      safeRateCanonicalUrl(lookalikeUrl),
      'https://rate.vn/',
      `safeRateCanonicalUrl must reject ${lookalikeUrl}`
    );
  }

  assert.equal(formatMarkdownStars5(4.35, 'en'), '★ 4.4/5');
  assert.equal(formatMarkdownStars5(4.35, 'vi'), '★ 4,4/5');
  assert.equal(formatMarkdownStars5(null, 'en'), 'N/A');

  const iphone = makeProduct({
    id: '11111111-1111-4111-8111-000000000001',
    slug: 'apple-iphone-16-pro-max-256gb',
    name: 'Apple [iPhone] #16 Pro Max \u2014 256GB',
  });
  const galaxy = makeProduct({
    id: '11111111-1111-4111-8111-000000000002',
    slug: 'samsung-galaxy-s25-ultra-256gb',
    name: 'Samsung Galaxy S25 Ultra 256GB',
    brand: 'Samsung',
    min_price: 26_490_000,
    expert_rating: 9.0,
  });

  const productOffers: MerchantOffer[] = [
    makeOffer({
      id: 'bait-case',
      platform: 'shopee',
      title: 'Silicone Case iPhone 16',
      price_current: 99_000,
    }),
    makeOffer({
      id: 'sold-out',
      platform: 'tiki',
      price_current: 24_000_000,
      availability: 'out_of_stock',
    }),
    makeOffer({
      id: 'cps-official',
      platform: 'cellphones',
      price_current: 28_990_000,
    }),
    makeOffer({
      id: 'shopee-mall',
      platform: 'shopee',
      price_current: 29_490_000,
    }),
    makeOffer({
      id: 'tgdd',
      platform: 'tgdd',
      price_current: 30_990_000,
    }),
  ];

  const productMd = renderProductMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    canonicalPath: '/smartphones/apple-iphone-16-pro-max-256gb',
    product: iphone,
    categorySlug: 'smartphones',
    offers: productOffers,
    priceHistory: {
      points: [],
      byOffer: {},
      lowestEverPrice: 28_490_000,
      lowestEverDate: '2026-11-11T00:00:00.000Z',
      lowestEverMerchant: 'CELLPHONES Official',
      highestEverPrice: 33_990_000,
      currentMinPrice: 28_990_000,
      fakeDiscountCount: 0,
      genuineDealCount: 1,
    },
    reviewSummary: {
      total_analyzed: 48,
      authentic_pct: 88,
      suspicious_pct: 8,
      fake_pct: 4,
      pros: ['Great camera'],
      cons: ['30W wired charging'],
      ai_summary: 'Verified buyers praise camera.',
    },
    variants: [
      {
        slug: 'apple-iphone-16-pro-max-256gb',
        label: '256GB',
        minPrice: 28_990_000,
      },
    ],
  });
  assertCleanMarkdown(productMd, 'renderProductMarkdown');
  assert.ok(productMd.includes('★ 4.8/5'));
  assert.ok(productMd.includes('★ 4.6/5')); // 9.2 / 2 = 4.6
  assert.ok(productMd.includes('28,990,000 ₫'));
  assert.equal(productMd.includes('99,000 ₫'), false, 'bait excluded');
  assert.equal(productMd.includes('24,000,000 ₫'), false, 'sold-out excluded');
  assert.ok(
    productMd.includes('\\[iPhone\\] \\#16'),
    'headings escape markdown brackets and hashes'
  );

  // Hardened criteria_scores & key_specs guards (#2745)
  const arrayPayloadProduct = makeProduct({
    id: '11111111-1111-4111-8111-000000000098',
    slug: 'array-guard-phone',
    name: 'Array Guard Phone',
    criteria_scores: [
      { score: 4.5 },
      4.2,
    ] as unknown as MasterProduct['criteria_scores'],
    key_specs: ['a', 'b'] as unknown as MasterProduct['key_specs'],
  });
  const arrayGuardMd = renderProductMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    canonicalPath: '/smartphones/array-guard-phone',
    product: arrayPayloadProduct,
    categorySlug: 'smartphones',
    offers: [],
  });
  assertCleanMarkdown(arrayGuardMd, 'renderProductMarkdown array guards');
  assert.equal(
    arrayGuardMd.includes('## Key Specifications'),
    false,
    'array key_specs must be skipped'
  );
  assert.equal(
    arrayGuardMd.includes('`0`:'),
    false,
    'array key_specs must never render numeric index keys'
  );
  assert.equal(
    arrayGuardMd.includes('★ 4.5/5'),
    false,
    'array criteria_scores must be ignored'
  );
  assert.equal(
    arrayGuardMd.includes('★ 4.2/5'),
    false,
    'array criteria_scores numeric elements must be ignored'
  );

  const inheritedCriteria = Object.create({
    camera: 4.5,
    battery: { score: 4.2 },
  }) as Record<string, unknown>;
  inheritedCriteria.display = { score: '4.4' };
  inheritedCriteria.performance = { score: 6.5 };
  inheritedCriteria.value = -1;

  const prototypeGuardProduct = makeProduct({
    id: '11111111-1111-4111-8111-000000000099',
    slug: 'prototype-guard-phone',
    name: 'Prototype Guard Phone',
    criteria_scores:
      inheritedCriteria as unknown as MasterProduct['criteria_scores'],
    key_specs: {
      nested_obj: { nested: 1 },
      nested_arr: ['x'],
      blank_str: '   ',
      null_val: null,
      undef_val: undefined,
      nan_val: NaN,
      inf_val: Infinity,
      chipset: 'Snapdragon 8 Elite',
      ram_gb: 16,
      dual_sim: true,
    } as unknown as MasterProduct['key_specs'],
  });
  const hardenedProductMd = renderProductMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    canonicalPath: '/smartphones/prototype-guard-phone',
    product: prototypeGuardProduct,
    categorySlug: 'smartphones',
    offers: [],
  });
  assertCleanMarkdown(
    hardenedProductMd,
    'renderProductMarkdown prototype/spec guards'
  );
  assert.ok(
    hardenedProductMd.includes('- Display: ★ 4.4/5'),
    'valid own string score within (0, 5] renders stars'
  );
  assert.equal(
    hardenedProductMd.includes('Camera:'),
    false,
    'inherited camera criterion key must be ignored'
  );
  assert.equal(
    hardenedProductMd.includes('Battery and charging:'),
    false,
    'inherited battery criterion key must be ignored'
  );
  assert.equal(
    hardenedProductMd.includes('Performance:'),
    false,
    'out-of-range >5 criterion score must be ignored'
  );
  assert.equal(
    hardenedProductMd.includes('Value:'),
    false,
    'negative criterion score must be ignored'
  );
  assert.equal(
    hardenedProductMd.includes('[object Object]'),
    false,
    'nested object key_specs must never serialize as [object Object]'
  );
  for (const skippedKey of [
    'nested\\_obj',
    'nested\\_arr',
    'blank\\_str',
    'null\\_val',
    'undef\\_val',
    'nan\\_val',
    'inf\\_val',
  ]) {
    assert.equal(
      hardenedProductMd.includes(skippedKey),
      false,
      `non-primitive or blank key_spec ${skippedKey} must be skipped`
    );
  }
  assert.ok(
    hardenedProductMd.includes('- `chipset`: Snapdragon 8 Elite'),
    'valid string key_spec renders'
  );
  assert.ok(
    hardenedProductMd.includes('- `ram\\_gb`: 16'),
    'valid finite number key_spec renders'
  );
  assert.ok(
    hardenedProductMd.includes('- `dual\\_sim`: true'),
    'valid boolean key_spec renders'
  );

  const nanScoreProduct = makeProduct({
    id: '11111111-1111-4111-8111-000000000100',
    slug: 'nan-guard-phone',
    name: 'NaN Guard Phone',
    criteria_scores: {
      display: NaN,
      performance: { score: NaN },
      camera: null,
      battery: 0,
      value: 5,
    } as unknown as MasterProduct['criteria_scores'],
    key_specs: undefined,
  });
  const nanGuardMd = renderProductMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    canonicalPath: '/smartphones/nan-guard-phone',
    product: nanScoreProduct,
    categorySlug: 'smartphones',
    offers: [],
  });
  assertCleanMarkdown(nanGuardMd, 'renderProductMarkdown NaN criterion guard');
  assert.equal(
    nanGuardMd.includes('Display:'),
    false,
    'NaN number criterion score must be ignored'
  );
  assert.equal(
    nanGuardMd.includes('Performance:'),
    false,
    'NaN object criterion score must be ignored'
  );
  assert.equal(
    nanGuardMd.includes('Camera:'),
    false,
    'null criterion score must be ignored'
  );
  assert.equal(
    nanGuardMd.includes('Battery and charging:'),
    false,
    'zero criterion score must be ignored'
  );
  assert.ok(nanGuardMd.includes('★ 5.0/5'), 'boundary score 5 renders 5.0/5');

  const scoreA = scoreMasterProductForLeaderboard(iphone, 'combined', {});
  const scoreB = scoreMasterProductForLeaderboard(galaxy, 'combined', {});
  const versusMd = renderVersusMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    canonicalPath:
      '/compare/apple-iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb',
    categorySlug: 'smartphones',
    productA: iphone,
    productB: galaxy,
    scoreA,
    scoreB,
  });
  assertCleanMarkdown(versusMd, 'renderVersusMarkdown');
  assert.ok(versusMd.includes('★ 4.5/5')); // 9.0 / 2 = 4.5

  const categoryMd = renderCategoryMarkdown({
    locale: 'vi',
    observedAt: FIXED_OBSERVED_AT,
    categorySlug: 'smartphones',
    products: [iphone, galaxy],
    totalCount: 2,
  });
  assertCleanMarkdown(categoryMd, 'renderCategoryMarkdown');
  assert.ok(categoryMd.includes('★ 4,8/5'));

  const leaderboardMd = renderLeaderboardMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    category: 'smartphones',
    criterion: 'combined',
    items: [
      { ...scoreA, rank: 1 },
      { ...scoreB, rank: 2 },
    ],
  });
  assertCleanMarkdown(leaderboardMd, 'renderLeaderboardMarkdown');

  const dealsMd = renderDealsMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    radar: {
      generatedAt: FIXED_OBSERVED_AT,
      categoryFilter: 'all',
      platformFilter: 'all',
      totalClustersAnalyzed: 12,
      totalOffersAnalyzed: 40,
      totalMerchantsAnalyzed: 10,
      genuineDeals: [
        {
          id: 'deal-1',
          verdict: 'genuine_all_time_low',
          verdictBadgeVi: 'Giá Tốt Nhất',
          productSlug: iphone.slug,
          productName: 'Apple iPhone 16 Pro Max 256GB',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: `/smartphones/${iphone.slug}`,
          imageUrl: '/img/devices/apple-iphone-16-pro-max-256gb.jpg',
          platform: 'cellphones',
          merchantId: 'm1',
          merchantName: 'CellphoneS Official',
          isOfficialMall: true,
          merchantRiskScore: 5,
          offerUrl: 'https://cellphones.com.vn/iphone.html',
          priceCurrent: 28_990_000,
          priceOriginal: 34_990_000,
          marketMedianPrice: 31_000_000,
          marketMinPrice: 28_990_000,
          marketMaxPrice: 33_000_000,
          savingsVsMedianVnd: 2_010_000,
          savingsVsMedianPct: 6.5,
          marketOfferCount: 4,
          claimedDiscountPct: 17,
          fakeMarkupPct: 0,
          jreviewsScore10: 9.2,
          ratingSource: 'expert',
          explanationVi: 'Rẻ hơn trung vị.',
        },
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    },
  });
  assertCleanMarkdown(dealsMd, 'renderDealsMarkdown');
  assert.ok(dealsMd.includes('★ 4.6/5'));
  assert.ok(
    dealsMd.includes(
      '- OpenAPI 3.1 Specification: https://api.rate.vn/v1/openapi.json (alias: https://rate.vn/api/v1/rate/openapi.json)'
    )
  );
  const dealsUrls = extractMarkdownUrls(dealsMd);
  assert.ok(dealsUrls.has('https://api.rate.vn/v1/combo-cart'));
  assert.equal(
    dealsMd.includes('https://rate.vn/api/v1/rate/combo-cart'),
    false
  );
  assert.ok(
    dealsUrls.has('https://rate.vn/api/v1/rate/markdown?path=/combo-cart')
  );
  assert.ok(dealsUrls.has('https://api.rate.vn/v1/openapi.json'));
  assert.ok(dealsUrls.has('https://rate.vn/api/v1/rate/openapi.json'));

  const comboGuideMd = renderComboCartMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
  });
  assertCleanMarkdown(comboGuideMd, 'renderComboCartMarkdown');
  assert.ok(
    comboGuideMd.includes(
      '- OpenAPI 3.1 Specification: https://api.rate.vn/v1/openapi.json (alias: https://rate.vn/api/v1/rate/openapi.json)'
    )
  );
  const comboGuideUrls = extractMarkdownUrls(comboGuideMd);
  assert.ok(comboGuideUrls.has('https://api.rate.vn/v1/combo-cart'));
  assert.equal(
    comboGuideMd.includes('https://rate.vn/api/v1/rate/combo-cart'),
    false
  );
  assert.ok(comboGuideUrls.has('https://api.rate.vn/v1/openapi.json'));
  assert.ok(comboGuideUrls.has('https://rate.vn/api/v1/rate/openapi.json'));

  const unanalyzedMerchant: MerchantProfileDetail = {
    id: 'm-unanalyzed',
    platform: 'shopee',
    platform_shop_id: 'shop-1',
    name: 'Anker [Official]',
    slug: 'anker.vn',
    url: 'https://shopee.vn/anker.vn',
    is_official: true,
    rating_star: 4.9,
    follower_count: 12_000,
    location: 'Ho Chi Minh City',
    dosafe_risk_score: 0,
    dosafe_risk_known: false,
    review_risk_score: 12,
    review_risk_breakdown: {
      total_reviews: 0,
      authentic_count: 0,
      coin_spam_count: 0,
      seeding_fake_count: 0,
      sabotage_or_bombing_count: 0,
      suspicious_ratio_pct: 0,
    },
    risk_score: null,
    trust_score: null,
    product_count: 0,
    min_price: 0,
    max_price: 0,
    updated_at: FIXED_OBSERVED_AT,
    listings: [],
    recent_reviews: [],
  };
  const merchantMd = renderMerchantMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    canonicalPath: '/merchants/m-unanalyzed',
    profile: unanalyzedMerchant,
  });
  assertCleanMarkdown(merchantMd, 'renderMerchantMarkdown');
  assert.ok(merchantMd.includes('DOSafe Scam Risk: Unknown'));
  assert.ok(merchantMd.includes('AI Review Risk: Unanalyzed'));

  // DOS/Rate#2988: default canonical URL uses profile.id, active listings resolve itemSlugs,
  // category Markdown deduplicates grouped Item rows, and product Markdown emits ?v= links.
  const merchantDefaultCanonicalMd = renderMerchantMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    profile: {
      ...unanalyzedMerchant,
      id: 'merchant-uuid-9001',
      slug: 'anker.vn',
      listings: [
        {
          id: 'listing-1',
          platform: 'shopee',
          platform_item_id: 'shop-item-1',
          title: 'iPhone 16 Pro Max 256GB',
          price_current: 28_990_000,
          price_original: 34_990_000,
          stock: 5,
          historical_sold: 100,
          historical_sold_display: '100+',
          rating_star: 4.9,
          rating_count: 30,
          url: 'https://shopee.vn/item-1',
          image: null,
          availability: 'in_stock',
          discount_analysis: null,
          master_product: {
            id: iphone.id,
            slug: 'apple-iphone-16-pro-max-256gb',
            name: 'Apple iPhone 16 Pro Max 256GB',
            brand: 'Apple',
            category_slug: 'smartphones',
            market_min_price: 28_990_000,
            market_max_price: 32_990_000,
            merchant_count: 3,
          },
        },
      ],
    },
    itemSlugs: Object.assign(Object.create(null) as Record<string, string>, {
      'apple-iphone-16-pro-max-256gb': 'apple-iphone-16-pro-max',
      __proto__: 'evil-proto',
      toString: 'evil-tostring',
    }),
  });
  assertCleanMarkdown(
    merchantDefaultCanonicalMd,
    'renderMerchantMarkdown #2988 canonical id + itemSlugs'
  );
  assert.ok(
    merchantDefaultCanonicalMd
      .split('\n')
      .includes('Canonical URL: https://rate.vn/merchants/merchant-uuid-9001')
  );
  assert.equal(
    merchantDefaultCanonicalMd.includes('/merchants/anker.vn'),
    false,
    'merchant canonical URL must use profile.id instead of profile.slug'
  );
  assert.ok(
    extractMarkdownUrls(merchantDefaultCanonicalMd).has(
      'https://rate.vn/smartphones/apple-iphone-16-pro-max'
    ),
    'merchant active listing must resolve to canonical Item URL'
  );
  assert.equal(
    merchantDefaultCanonicalMd.includes('apple-iphone-16-pro-max-256gb'),
    false,
    'merchant active listing must not emit 308 variant slug'
  );

  const groupedCatMd = renderCategoryMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    categorySlug: 'smartphones',
    products: [
      {
        ...iphone,
        id: 'var-256',
        slug: 'apple-iphone-16-pro-max-256gb',
        name: 'Apple iPhone 16 Pro Max',
        item_slug: 'apple-iphone-16-pro-max',
      },
      {
        ...iphone,
        id: 'var-512',
        slug: 'apple-iphone-16-pro-max-512gb',
        name: 'Apple iPhone 16 Pro Max',
        item_slug: 'apple-iphone-16-pro-max',
      },
      galaxy,
    ],
  });
  assertCleanMarkdown(groupedCatMd, 'renderCategoryMarkdown #2988 grouped');
  assert.equal(
    groupedCatMd.match(
      /https:\/\/rate\.vn\/smartphones\/apple-iphone-16-pro-max\b/g
    )?.length,
    1,
    'grouped category Markdown must deduplicate multi-variant Item'
  );
  assert.equal(
    groupedCatMd.includes('apple-iphone-16-pro-max-256gb'),
    false,
    'grouped category Markdown must not emit 256gb variant slug'
  );
  assert.equal(
    groupedCatMd.includes('apple-iphone-16-pro-max-512gb'),
    false,
    'grouped category Markdown must not emit 512gb variant slug'
  );

  const inheritedSlugMap = Object.assign(
    Object.create({
      'samsung-galaxy-s25-ultra-256gb': 'inherited-should-ignore',
    }),
    {
      'apple-iphone-16-pro-max-256gb': 'apple-iphone-16-pro-max',
      'apple-iphone-16-pro-max-512gb': 'apple-iphone-16-pro-max',
      constructor: 'evil-constructor',
    }
  ) as Record<string, string>;
  const mappedCatMd = renderCategoryMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    categorySlug: 'smartphones',
    products: [
      iphone,
      {
        ...iphone,
        id: 'var-512-mapped',
        slug: 'apple-iphone-16-pro-max-512gb',
      },
      galaxy,
    ],
    itemSlugs: inheritedSlugMap,
  });
  assertCleanMarkdown(mappedCatMd, 'renderCategoryMarkdown #2988 itemSlugs');
  assert.equal(
    mappedCatMd.match(
      /https:\/\/rate\.vn\/smartphones\/apple-iphone-16-pro-max\b/g
    )?.length,
    1,
    'itemSlugs lookup must deduplicate multi-variant Item'
  );
  const mappedCatUrls = extractMarkdownUrls(mappedCatMd);
  assert.ok(
    mappedCatUrls.has(
      'https://rate.vn/smartphones/samsung-galaxy-s25-ultra-256gb'
    ),
    'inherited prototype entries on itemSlugs must be ignored'
  );
  assert.equal(mappedCatMd.includes('inherited-should-ignore'), false);

  const unsafeItemSlugCatMd = renderCategoryMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    categorySlug: 'smartphones',
    products: [
      {
        ...iphone,
        id: 'unsafe-item-slug-row',
        slug: 'apple-iphone-16-pro-max-256gb',
        item_slug: 'constructor',
      },
    ],
  });
  assertCleanMarkdown(
    unsafeItemSlugCatMd,
    'renderCategoryMarkdown #2988 unsafe item_slug fallback'
  );
  const unsafeItemSlugCatUrls = extractMarkdownUrls(unsafeItemSlugCatMd);
  assert.ok(
    unsafeItemSlugCatUrls.has(
      'https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
    ),
    'unsafe item_slug must fall back safely to product.slug'
  );
  assert.equal(
    unsafeItemSlugCatUrls.has('https://rate.vn/smartphones/constructor'),
    false
  );

  const multiVariantProductMd = renderProductMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    product: iphone,
    categorySlug: 'smartphones',
    itemSlug: 'apple-iphone-16-pro-max',
    variantKey: '512gb',
    offers: productOffers,
    variants: [
      {
        slug: 'apple-iphone-16-pro-max-256gb',
        variantKey: '256gb',
        label: '256GB',
        minPrice: 28_990_000,
      },
      {
        slug: 'apple-iphone-16-pro-max-512gb',
        variantKey: '512gb',
        label: '512GB',
        minPrice: 34_990_000,
      },
    ],
  });
  assertCleanMarkdown(
    multiVariantProductMd,
    'renderProductMarkdown #2988 multi-variant'
  );
  assert.ok(
    multiVariantProductMd
      .split('\n')
      .includes(
        'Canonical URL: https://rate.vn/smartphones/apple-iphone-16-pro-max?v=512gb'
      )
  );
  const multiVariantProductUrls = extractMarkdownUrls(multiVariantProductMd);
  assert.ok(
    multiVariantProductUrls.has(
      'https://rate.vn/smartphones/apple-iphone-16-pro-max?v=256gb'
    )
  );
  assert.ok(
    multiVariantProductUrls.has(
      'https://rate.vn/smartphones/apple-iphone-16-pro-max?v=512gb'
    )
  );
  assert.equal(
    multiVariantProductMd.includes(
      '/smartphones/apple-iphone-16-pro-max-256gb'
    ),
    false
  );
  assert.equal(
    multiVariantProductMd.includes(
      '/smartphones/apple-iphone-16-pro-max-512gb'
    ),
    false
  );

  const singleVariantProductMd = renderProductMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    product: makeProduct({
      id: 'single-var-1',
      slug: 'nokia-8.1-64gb',
      name: 'Nokia 8.1',
    }),
    categorySlug: 'smartphones',
    itemSlug: 'nokia-8.1',
    variantKey: 'constructor',
    offers: [],
    variants: [
      {
        slug: 'nokia-8.1-64gb',
        variantKey: '64gb',
        label: '64GB',
        minPrice: 4_990_000,
      },
    ],
  });
  assertCleanMarkdown(
    singleVariantProductMd,
    'renderProductMarkdown #2988 single-variant'
  );
  assert.ok(
    singleVariantProductMd
      .split('\n')
      .includes('Canonical URL: https://rate.vn/smartphones/nokia-8.1')
  );
  assert.equal(
    singleVariantProductMd.includes('?v='),
    false,
    'single-variant Item or unsafe variantKey must not emit ?v='
  );
  assert.equal(
    singleVariantProductMd.includes('nokia-8.1-64gb'),
    false,
    'single-variant Item link must use canonical Item slug'
  );

  const dirMd = renderMerchantsDirectoryMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    merchants: [unanalyzedMerchant],
  });
  assertCleanMarkdown(dirMd, 'renderMerchantsDirectoryMarkdown');
  assert.ok(
    extractMarkdownUrls(dirMd).has('https://rate.vn/merchants/m-unanalyzed'),
    'merchants directory links must use canonical merchant.id'
  );

  const stats: RatePlatformStats = {
    masterProductsCount: 120,
    listingsCount: 540,
    merchantsCount: 45,
    priceObservationsCount: 1200,
    totalReviewsCount: 3000,
    authenticReviewsCount: 2500,
    filteredSeedingCount: 500,
    authenticRatioPct: 83,
    categoriesWithCounts: [
      {
        id: 'c1',
        slug: 'smartphones',
        name: 'Smartphones',
        parent_id: null,
        icon: 'phone',
        display_order: 1,
        productCount: 30,
        routeHref: '/smartphones',
      },
    ],
    recentReviewsSample: [],
  };
  const homeMd = renderHomeMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    stats,
  });
  assertCleanMarkdown(homeMd, 'renderHomeMarkdown');
  assert.ok(homeMd.split('\n').includes(MCP_SERVER_LINE));
  assert.ok(homeMd.split('\n').includes(MCP_SERVER_CARD_LINE));

  // DOS/Rate#6906: Top Genuine Deals prefers single-rounded rawRating5 over jreviewsScore10
  const baseHomeDeal = {
    id: 'home-deal-base',
    verdict: 'genuine_all_time_low' as const,
    verdictBadgeVi: 'Gia Tot Nhat',
    productSlug: 'test-deal-phone',
    productName: 'Test Deal Phone',
    brand: 'TestBrand',
    categorySlug: 'smartphones' as const,
    productHref: '/smartphones/test-deal-phone',
    imageUrl: null,
    platform: 'shopee' as const,
    merchantId: 'm-1',
    merchantName: 'Official Store',
    isOfficialMall: true,
    merchantRiskScore: 5,
    offerUrl: 'https://shopee.vn/test-deal-phone',
    priceCurrent: 10_000_000,
    priceOriginal: 12_000_000,
    marketMedianPrice: 11_500_000,
    marketMinPrice: 10_000_000,
    marketMaxPrice: 13_000_000,
    savingsVsMedianVnd: 1_500_000,
    savingsVsMedianPct: 13,
    marketOfferCount: 4,
    claimedDiscountPct: 17,
    fakeMarkupPct: 0,
    jreviewsScore10: 8.5,
    ratingSource: 'expert' as 'expert' | 'buyer' | 'marketplace' | 'none',
    explanationVi: 'Re hon trung vi.',
  };
  const { ratingSource: _omittedHomeRatingSource, ...baseHomeDealNoSource } =
    baseHomeDeal;
  void _omittedHomeRatingSource;

  const homeDealsSingleRoundMd = renderHomeMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    stats,
    topDeals: [
      {
        ...baseHomeDeal,
        id: 'home-raw-424',
        productName: 'Phone Raw 424',
        rawRating5: 4.24,
      },
      {
        ...baseHomeDeal,
        id: 'home-raw-over5',
        productName: 'Phone Raw Over5',
        rawRating5: 5.4,
      },
      {
        ...baseHomeDeal,
        id: 'home-raw-auto',
        productName: 'Phone Raw Auto',
        rawRating5: 4.24,
        expertScoreOrigin: 'automated_benchmark',
      } as typeof baseHomeDeal,
      {
        ...baseHomeDeal,
        id: 'home-raw-null',
        productName: 'Phone Raw Null',
        rawRating5: null,
      },
      {
        ...baseHomeDeal,
        id: 'home-raw-zero',
        productName: 'Phone Raw Zero',
        rawRating5: 0,
      },
    ],
  });
  assertCleanMarkdown(homeDealsSingleRoundMd, 'renderHomeMarkdown rawRating5');
  assert.ok(homeDealsSingleRoundMd.includes('[Phone Raw 424]'));
  assert.ok(
    homeDealsSingleRoundMd.includes('Phone Raw 424') &&
      homeDealsSingleRoundMd
        .split('\n')
        .some(
          (l) => l.includes('Phone Raw 424') && l.includes('Expert: ★ 4.2/5')
        )
  );
  assert.ok(
    homeDealsSingleRoundMd
      .split('\n')
      .some(
        (l) => l.includes('Phone Raw Over5') && l.includes('Expert: ★ 5.0/5')
      )
  );
  assert.ok(
    homeDealsSingleRoundMd
      .split('\n')
      .some(
        (l) =>
          l.includes('Phone Raw Auto') &&
          l.includes('Automated benchmark score: ★ 4.2/5')
      )
  );
  assert.ok(
    homeDealsSingleRoundMd
      .split('\n')
      .some(
        (l) => l.includes('Phone Raw Null') && l.includes('Expert: ★ 4.3/5')
      )
  );
  assert.ok(
    homeDealsSingleRoundMd
      .split('\n')
      .some(
        (l) => l.includes('Phone Raw Zero') && l.includes('Expert: ★ 4.3/5')
      )
  );

  const homeDealsFallbackMd = renderHomeMarkdown({
    locale: 'vi',
    observedAt: FIXED_OBSERVED_AT,
    stats,
    topDeals: [
      {
        ...baseHomeDeal,
        id: 'home-raw-424-vi',
        productName: 'Phone Raw 424 VI',
        rawRating5: 4.24,
      },
      {
        ...baseHomeDeal,
        id: 'home-raw-omitted-vi',
        productName: 'Phone Raw Omitted VI',
      },
      {
        ...baseHomeDeal,
        id: 'home-raw-neg-vi',
        productName: 'Phone Raw Neg VI',
        rawRating5: -1,
      },
      {
        ...baseHomeDeal,
        id: 'home-raw-nan-vi',
        productName: 'Phone Raw NaN VI',
        rawRating5: Number.NaN,
      },
    ],
  });
  assertCleanMarkdown(homeDealsFallbackMd, 'renderHomeMarkdown rawRating5 vi');
  assert.ok(
    homeDealsFallbackMd
      .split('\n')
      .some(
        (l) => l.includes('Phone Raw 424 VI') && l.includes('Expert: ★ 4,2/5')
      )
  );
  for (const label of [
    'Phone Raw Omitted VI',
    'Phone Raw Neg VI',
    'Phone Raw NaN VI',
  ]) {
    assert.ok(
      homeDealsFallbackMd
        .split('\n')
        .some((l) => l.includes(label) && l.includes('Expert: ★ 4,3/5')),
      `expected fallback ★ 4,3/5 for ${label}`
    );
  }

  // DOS/Rate#6962: renderHomeMarkdown gates Top Genuine Deals score label on resolveDealRatingSource
  const homeDealsProvenanceMd = renderHomeMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    stats,
    topDeals: [
      {
        ...baseHomeDeal,
        id: 'home-src-buyer',
        productName: 'Home Deal Buyer',
        rawRating5: 4.8,
        jreviewsScore10: 9.6,
        ratingSource: 'buyer',
      },
      {
        ...baseHomeDeal,
        id: 'home-src-marketplace',
        productName: 'Home Deal Marketplace',
        rawRating5: 4.7,
        jreviewsScore10: 9.4,
        ratingSource: 'marketplace',
        expertScoreOrigin: 'automated_benchmark',
      } as typeof baseHomeDeal,
      {
        ...baseHomeDeal,
        id: 'home-src-none',
        productName: 'Home Deal None',
        rawRating5: 4.5,
        jreviewsScore10: 9.0,
        ratingSource: 'none',
        expertScoreOrigin: 'automated_benchmark',
      } as typeof baseHomeDeal,
      {
        ...baseHomeDealNoSource,
        id: 'home-src-omitted',
        productName: 'Home Deal Omitted',
        rawRating5: 4.6,
        jreviewsScore10: 9.2,
      },
      {
        ...baseHomeDeal,
        id: 'home-src-untrusted',
        productName: 'Home Deal Untrusted',
        rawRating5: 4.4,
        jreviewsScore10: 8.8,
        ratingSource: 'untrusted' as 'none',
      },
    ],
  });
  assertCleanMarkdown(
    homeDealsProvenanceMd,
    'renderHomeMarkdown ratingSource provenance'
  );
  const homeProvLines = homeDealsProvenanceMd.split('\n');
  const getHomeDealLine = (name: string): string => {
    const line = homeProvLines.find((l) => l.includes(`[${name}]`));
    assert.ok(line, `expected home deal line for ${name}`);
    return line;
  };
  assert.ok(
    getHomeDealLine('Home Deal Buyer').includes(
      '(Official Store, shopee, Buyer: ★ 4.8/5)'
    )
  );
  assert.equal(getHomeDealLine('Home Deal Buyer').includes('Expert:'), false);
  assert.ok(
    getHomeDealLine('Home Deal Marketplace').includes(
      '(Official Store, shopee, Marketplace: ★ 4.7/5)'
    )
  );
  assert.equal(
    getHomeDealLine('Home Deal Marketplace').includes('Expert:'),
    false
  );
  assert.equal(
    getHomeDealLine('Home Deal Marketplace').includes(
      'Automated benchmark score:'
    ),
    false
  );
  for (const unratedName of [
    'Home Deal None',
    'Home Deal Omitted',
    'Home Deal Untrusted',
  ]) {
    const line = getHomeDealLine(unratedName);
    assert.ok(
      line.endsWith('(Official Store, shopee)'),
      `expected omitted score segment for ${unratedName}, got: ${line}`
    );
    assert.equal(line.includes('Expert:'), false);
    assert.equal(line.includes('Automated benchmark score:'), false);
    assert.equal(line.includes('★'), false);
  }

  const homeDealsProvenanceViMd = renderHomeMarkdown({
    locale: 'vi',
    observedAt: FIXED_OBSERVED_AT,
    stats,
    topDeals: [
      {
        ...baseHomeDeal,
        id: 'home-src-buyer-vi',
        productName: 'Home Deal Buyer VI',
        rawRating5: 4.24,
        jreviewsScore10: 8.5,
        ratingSource: 'buyer',
      },
      {
        ...baseHomeDeal,
        id: 'home-src-expert-unscored-vi',
        productName: 'Home Deal Expert Unscored VI',
        rawRating5: null,
        jreviewsScore10: null,
        ratingSource: 'expert',
      },
    ],
  });
  assertCleanMarkdown(
    homeDealsProvenanceViMd,
    'renderHomeMarkdown ratingSource provenance vi'
  );
  assert.ok(
    homeDealsProvenanceViMd
      .split('\n')
      .some(
        (l) =>
          l.includes('Home Deal Buyer VI') &&
          l.includes('(Official Store, shopee, Buyer: ★ 4,2/5)')
      )
  );
  assert.ok(
    homeDealsProvenanceViMd
      .split('\n')
      .some(
        (l) =>
          l.includes('Home Deal Expert Unscored VI') &&
          l.endsWith('(Official Store, shopee)')
      )
  );

  // DOS/Rate#6908: renderDealsMarkdown enforces ratingSource provenance and single-rounded rawRating5
  const dealsRatingProvenanceMd = renderDealsMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    radar: {
      generatedAt: FIXED_OBSERVED_AT,
      categoryFilter: 'all',
      platformFilter: 'all',
      totalClustersAnalyzed: 10,
      totalOffersAnalyzed: 20,
      totalMerchantsAnalyzed: 5,
      genuineDeals: [
        {
          ...baseHomeDeal,
          id: 'deal-expert-424',
          productSlug: 'deal-expert-424',
          productName: 'Deal Expert 424',
          rawRating5: 4.24,
          jreviewsScore10: 8.5,
          ratingSource: 'expert',
        },
        {
          ...baseHomeDeal,
          id: 'deal-expert-over5',
          productSlug: 'deal-expert-over5',
          productName: 'Deal Expert Over5',
          rawRating5: 5.4,
          jreviewsScore10: 9.2,
          ratingSource: 'expert',
        },
        {
          ...baseHomeDeal,
          id: 'deal-expert-null-raw',
          productSlug: 'deal-expert-null-raw',
          productName: 'Deal Expert Null Raw',
          rawRating5: null,
          jreviewsScore10: 8.5,
          ratingSource: 'expert',
        },
        {
          ...baseHomeDeal,
          id: 'deal-expert-omitted-raw',
          productSlug: 'deal-expert-omitted-raw',
          productName: 'Deal Expert Omitted Raw',
          jreviewsScore10: 8.5,
          ratingSource: 'expert',
        },
        {
          ...baseHomeDeal,
          id: 'deal-expert-zero-raw',
          productSlug: 'deal-expert-zero-raw',
          productName: 'Deal Expert Zero Raw',
          rawRating5: 0,
          jreviewsScore10: 8.5,
          ratingSource: 'expert',
        },
        {
          ...baseHomeDeal,
          id: 'deal-expert-neg-raw',
          productSlug: 'deal-expert-neg-raw',
          productName: 'Deal Expert Neg Raw',
          rawRating5: -1,
          jreviewsScore10: 8.5,
          ratingSource: 'expert',
        },
        {
          ...baseHomeDeal,
          id: 'deal-expert-nan-raw',
          productSlug: 'deal-expert-nan-raw',
          productName: 'Deal Expert NaN Raw',
          rawRating5: Number.NaN,
          jreviewsScore10: 8.5,
          ratingSource: 'expert',
        },
        {
          ...baseHomeDeal,
          id: 'deal-buyer-fallback',
          productSlug: 'deal-buyer-fallback',
          productName: 'Deal Buyer Fallback',
          rawRating5: 4.8,
          jreviewsScore10: 9.6,
          ratingSource: 'buyer',
        },
        {
          ...baseHomeDeal,
          id: 'deal-marketplace-fallback',
          productSlug: 'deal-marketplace-fallback',
          productName: 'Deal Marketplace Fallback',
          rawRating5: 4.7,
          jreviewsScore10: 9.4,
          ratingSource: 'marketplace',
          expertScoreOrigin: 'automated_benchmark',
        } as typeof baseHomeDeal,
        {
          ...baseHomeDeal,
          id: 'deal-none-source',
          productSlug: 'deal-none-source',
          productName: 'Deal None Source',
          rawRating5: 4.5,
          jreviewsScore10: 9.0,
          ratingSource: 'none',
        },
        {
          ...baseHomeDealNoSource,
          id: 'deal-omitted-source',
          productSlug: 'deal-omitted-source',
          productName: 'Deal Omitted Source',
          rawRating5: 4.6,
          jreviewsScore10: 9.2,
        },
        {
          ...baseHomeDeal,
          id: 'deal-unknown-source',
          productSlug: 'deal-unknown-source',
          productName: 'Deal Unknown Source',
          rawRating5: 4.4,
          jreviewsScore10: 8.8,
          ratingSource: 'untrusted' as 'none',
        },
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    },
  });
  assertCleanMarkdown(
    dealsRatingProvenanceMd,
    'renderDealsMarkdown ratingSource provenance & rawRating5'
  );
  assert.ok(
    dealsRatingProvenanceMd.includes(
      '| Product | Verdict | Platform | Seller | Current Price | Market Median | Savings | User Rating | Expert Rating |'
    ),
    'non-expert automated_benchmark marker must not alter Expert Rating header'
  );
  const dealsProvLines = dealsRatingProvenanceMd.split('\n');
  const getDealRow = (name: string): string => {
    const row = dealsProvLines.find((l) => l.includes(`[${name}]`));
    assert.ok(row, `expected row for ${name}`);
    return row;
  };
  assert.ok(getDealRow('Deal Expert 424').endsWith('| N/A | ★ 4.2/5 |'));
  assert.ok(getDealRow('Deal Expert Over5').endsWith('| N/A | ★ 5.0/5 |'));
  for (const fallbackName of [
    'Deal Expert Null Raw',
    'Deal Expert Omitted Raw',
    'Deal Expert Zero Raw',
    'Deal Expert Neg Raw',
    'Deal Expert NaN Raw',
  ]) {
    assert.ok(
      getDealRow(fallbackName).endsWith('| N/A | ★ 4.3/5 |'),
      `expected fallback ★ 4.3/5 for ${fallbackName}`
    );
  }
  for (const nonExpertName of [
    'Deal Buyer Fallback',
    'Deal Marketplace Fallback',
    'Deal None Source',
    'Deal Omitted Source',
    'Deal Unknown Source',
  ]) {
    assert.ok(
      getDealRow(nonExpertName).endsWith('| N/A | N/A |'),
      `expected N/A in Expert Rating column for ${nonExpertName}`
    );
  }

  // VI locale single-rounding + rawRating5-only automated benchmark header detection
  const dealsViAutoMd = renderDealsMarkdown({
    locale: 'vi',
    observedAt: FIXED_OBSERVED_AT,
    radar: {
      generatedAt: FIXED_OBSERVED_AT,
      categoryFilter: 'all',
      platformFilter: 'all',
      totalClustersAnalyzed: 2,
      totalOffersAnalyzed: 4,
      totalMerchantsAnalyzed: 2,
      genuineDeals: [
        {
          ...baseHomeDeal,
          id: 'deal-vi-raw-only-auto',
          productSlug: 'deal-vi-raw-only-auto',
          productName: 'Deal VI Raw Only Auto',
          rawRating5: 4.24,
          jreviewsScore10: null,
          ratingSource: 'expert',
          expertScoreOrigin: 'automated_benchmark',
        } as Omit<typeof baseHomeDeal, 'jreviewsScore10'> & {
          jreviewsScore10: null;
        },
        {
          ...baseHomeDeal,
          id: 'deal-vi-buyer-ignored',
          productSlug: 'deal-vi-buyer-ignored',
          productName: 'Deal VI Buyer Ignored',
          rawRating5: 4.9,
          jreviewsScore10: 9.8,
          ratingSource: 'buyer',
        },
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    },
  });
  assertCleanMarkdown(dealsViAutoMd, 'renderDealsMarkdown vi raw-only auto');
  assert.ok(
    dealsViAutoMd.includes('| User Rating | Điểm benchmark tự động |'),
    'expert deal with rawRating5 only and automated_benchmark origin must set benchmark header'
  );
  assert.ok(
    dealsViAutoMd
      .split('\n')
      .find((l) => l.includes('[Deal VI Raw Only Auto]'))
      ?.endsWith('| N/A | ★ 4,2/5 |')
  );
  assert.ok(
    dealsViAutoMd
      .split('\n')
      .find((l) => l.includes('[Deal VI Buyer Ignored]'))
      ?.endsWith('| N/A | N/A |')
  );

  // Mixed expert + automated_benchmark rows label only the automated row
  const dealsMixedExpertMd = renderDealsMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    radar: {
      generatedAt: FIXED_OBSERVED_AT,
      categoryFilter: 'all',
      platformFilter: 'all',
      totalClustersAnalyzed: 2,
      totalOffersAnalyzed: 4,
      totalMerchantsAnalyzed: 2,
      genuineDeals: [
        {
          ...baseHomeDeal,
          id: 'deal-mixed-human',
          productSlug: 'deal-mixed-human',
          productName: 'Deal Mixed Human',
          rawRating5: 4.24,
          jreviewsScore10: 8.5,
          ratingSource: 'expert',
        },
        {
          ...baseHomeDeal,
          id: 'deal-mixed-auto',
          productSlug: 'deal-mixed-auto',
          productName: 'Deal Mixed Auto',
          rawRating5: 4.14,
          jreviewsScore10: 8.3,
          ratingSource: 'expert',
          expertScoreOrigin: 'automated_benchmark',
        } as typeof baseHomeDeal,
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    },
  });
  assertCleanMarkdown(dealsMixedExpertMd, 'renderDealsMarkdown mixed expert');
  assert.ok(
    dealsMixedExpertMd.includes('| User Rating | Expert / Benchmark Rating |')
  );
  assert.ok(
    dealsMixedExpertMd
      .split('\n')
      .find((l) => l.includes('[Deal Mixed Human]'))
      ?.endsWith('| N/A | ★ 4.2/5 |')
  );
  assert.ok(
    dealsMixedExpertMd
      .split('\n')
      .find((l) => l.includes('[Deal Mixed Auto]'))
      ?.endsWith('| N/A | ★ 4.1/5 (Automated benchmark score) |')
  );

  const devMd = renderDevelopersMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    title: 'Developer portal - REST API v1',
    subtitle:
      'Open access to category-scoped standardized specs, price history and filtered reviews.',
  });
  assertCleanMarkdown(devMd, 'renderDevelopersMarkdown');
  assert.ok(
    devMd.split('\n').includes('Canonical URL: https://rate.vn/developers')
  );
  assert.ok(devMd.includes('/compare'));
  assert.ok(devMd.includes('/inspect'));
  assert.ok(devMd.includes('/privacy-policy'));
  assert.ok(devMd.includes('/contact-us'));
  const devLines = devMd.split('\n');
  assert.ok(devLines.includes(MCP_SERVER_LINE));
  assert.ok(devLines.includes(MCP_SERVER_CARD_LINE));
  const devRoutesLine = devLines.find((line) =>
    line.includes('Negotiable public routes')
  );
  assert.ok(devRoutesLine?.includes('`/requests`'));
  assert.ok(devRoutesLine?.includes('`/reviewers/{slug}`'));
  const devUrls = extractMarkdownUrls(devMd);
  for (const url of [
    'https://api.rate.vn/v1/openapi.json',
    'https://rate.vn/api/v1/rate/openapi.json',
    'https://rate.vn/.well-known/api-catalog',
    'https://rate.vn/api/mcp',
    'https://rate.vn/.well-known/mcp.json',
    'https://rate.vn/llms.txt',
    'https://rate.vn/llms-full.txt',
  ]) {
    assert.ok(devUrls.has(url), `renderDevelopersMarkdown URL ${url}`);
  }
  assert.ok(
    devMd.includes(
      '- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: https://rate.vn/api/v1/rate/openapi.json)'
    )
  );

  const compareHubMd = renderCompareHubMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    title: 'Rating and spec comparison',
    subtitle:
      'Compare up to 4 products in the same category by review scores and standardized specs.',
  });
  assertCleanMarkdown(compareHubMd, 'renderCompareHubMarkdown');
  assert.ok(
    compareHubMd.split('\n').includes('Canonical URL: https://rate.vn/compare')
  );
  assert.ok(compareHubMd.includes('Locale: en'));
  assert.ok(compareHubMd.includes('compare_devices_by_use_case'));
  assert.ok(
    compareHubMd
      .split('\n')
      .includes(
        '- MCP Tool (`compare_devices_by_use_case`): POST https://mcp.rate.vn (alias: https://rate.vn/api/mcp)'
      )
  );
  assert.ok(compareHubMd.split('\n').includes(MCP_SERVER_CARD_LINE));
  assert.ok(
    compareHubMd.includes('/api/v1/rate/compare?slugs=<slug1>,<slug2>')
  );
  assert.ok(compareHubMd.includes('/api/v1/rate/versus?a=<slug1>&b=<slug2>'));
  assert.ok(compareHubMd.includes('1-5'));
  assert.ok(compareHubMd.includes('★ X.X/5'));
  const compareHubUrls = extractMarkdownUrls(compareHubMd);
  for (const url of [
    'https://rate.vn/api/v1/rate/compare?slugs=<slug1',
    'https://rate.vn/api/v1/rate/versus?a=<slug1',
    'https://rate.vn/compare/{slug-a}-vs-{slug-b}',
    'https://rate.vn/api/mcp',
    'https://rate.vn/.well-known/mcp.json',
    'https://api.rate.vn/v1/openapi.json',
    'https://rate.vn/api/v1/rate/openapi.json',
    'https://rate.vn/.well-known/api-catalog',
    'https://rate.vn/llms.txt',
    'https://rate.vn/llms-full.txt',
    'https://rate.vn/developers',
    'https://rate.vn/leaderboard',
    'https://rate.vn/deals',
  ]) {
    assert.ok(compareHubUrls.has(url), `renderCompareHubMarkdown URL ${url}`);
  }
  assert.ok(
    compareHubMd.includes(
      '- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: https://rate.vn/api/v1/rate/openapi.json)'
    )
  );

  const inspectMd = renderInspectMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    title: 'Check a product link and spot inflated list prices',
    subtitle:
      "Paste a Shopee, Lazada, Tiki or TikTok Shop link, or a product name, to compare it with real price history and see the seller's risk scores and fake-review share.",
  });
  assertCleanMarkdown(inspectMd, 'renderInspectMarkdown');
  assert.ok(
    inspectMd.split('\n').includes('Canonical URL: https://rate.vn/inspect')
  );
  assert.ok(inspectMd.includes('Locale: en'));
  assert.ok(inspectMd.includes('audit_listing_url'));
  assert.ok(
    inspectMd.includes('/api/v1/rate/inspect?url=<encoded_listing_url>')
  );
  assert.ok(inspectMd.includes('★ X.X/5'));
  const inspectUrls = extractMarkdownUrls(inspectMd);
  for (const url of [
    'https://rate.vn/api/v1/rate/inspect?url=<encoded_listing_url',
    'https://rate.vn/api/mcp',
    'https://rate.vn/.well-known/mcp.json',
    'https://api.rate.vn/v1/openapi.json',
    'https://rate.vn/api/v1/rate/openapi.json',
    'https://rate.vn/.well-known/api-catalog',
    'https://rate.vn/llms.txt',
    'https://rate.vn/llms-full.txt',
    'https://rate.vn/developers',
    'https://rate.vn/deals',
  ]) {
    assert.ok(inspectUrls.has(url), `renderInspectMarkdown URL ${url}`);
  }
  assert.ok(
    inspectMd.includes(
      '- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: https://rate.vn/api/v1/rate/openapi.json)'
    )
  );

  const faqMd = renderFaqMarkdown({
    locale: 'vi',
    observedAt: FIXED_OBSERVED_AT,
    title: 'Câu hỏi thường gặp (FAQ)',
    subtitle: 'Minh bạch thuật toán & dữ liệu.',
    items: [
      {
        question: 'Thông số chuẩn hóa khác gì thông số trên sàn?',
        answer: 'Chuẩn hóa theo danh mục và kiểm tra theo một khuôn chung.',
      },
      {
        question: 'Làm sao phát hiện giảm giá ảo?',
        answer: 'So sánh giá bán thực tế với trung vị lịch sử giá.',
      },
    ],
  });
  assertCleanMarkdown(faqMd, 'renderFaqMarkdown');
  assert.ok(faqMd.split('\n').includes('Canonical URL: https://rate.vn/faq'));
  assert.ok(faqMd.includes('## Q1:'));
  assert.ok(faqMd.includes('## Q2:'));

  const aboutMd = renderAboutMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    title: 'About Rate',
    subtitle: 'Transparent architecture for comparing prices and reviews.',
    bullets: [
      {
        title: '1. Standardized specifications',
        desc: 'Groups offers for the same product into one record.',
      },
      {
        title: '2. Fake discount protection',
        desc: 'Compares current prices against the historical median.',
      },
    ],
  });
  assertCleanMarkdown(aboutMd, 'renderAboutMarkdown');
  assert.ok(
    aboutMd.split('\n').includes('Canonical URL: https://rate.vn/about-us')
  );
  assert.ok(aboutMd.includes('### 1. Standardized specifications'));

  const privacyMd = renderPrivacyPolicyMarkdown({
    locale: 'en',
    observedAt: FIXED_OBSERVED_AT,
    title: 'Privacy policy and data protection',
    subtitle:
      'Look up specs, check product links, and inspect price history without personal details.',
    sections: [
      {
        title: '1. No account needed to browse',
        desc: 'You need no account and Rate sets no third-party ad-tracking cookies.',
      },
    ],
    notes: [
      {
        title: 'Check the open code',
        desc: 'Data access rules are public on GitHub.',
      },
    ],
  });
  assertCleanMarkdown(privacyMd, 'renderPrivacyPolicyMarkdown');
  assert.ok(
    privacyMd
      .split('\n')
      .includes('Canonical URL: https://rate.vn/privacy-policy')
  );
  assert.ok(privacyMd.includes('## 1. No account needed to browse'));
  assert.ok(privacyMd.includes('## Check the open code'));
  const privacyUrls = extractMarkdownUrls(privacyMd);
  for (const url of [
    'https://rate.vn/developers',
    'https://rate.vn/contact-us',
    'https://rate.vn/about-us',
  ]) {
    assert.ok(privacyUrls.has(url), `renderPrivacyPolicyMarkdown URL ${url}`);
  }

  const contactMd = renderContactUsMarkdown({
    locale: 'vi',
    observedAt: FIXED_OBSERVED_AT,
    title: 'Kiểm tra nhanh & Báo cáo gian hàng có dấu hiệu bất thường',
    subtitle: 'Dán link sản phẩm hoặc cửa hàng từ 22 sàn hỗ trợ.',
    channels: [
      {
        title: '1. Báo cáo giảm giá ảo & đánh giá seeding',
        desc: 'Dán link vào công cụ kiểm tra trên trang này.',
      },
    ],
    officialContactTitle: 'Kênh liên hệ chính thức của hệ sinh thái DOS / Rate',
    officialContactDesc:
      'Email tiếp nhận báo cáo bảo mật: security@rate.vn hoặc github.com/DOS/Rate.',
  });
  assertCleanMarkdown(contactMd, 'renderContactUsMarkdown');
  assert.ok(
    contactMd.split('\n').includes('Canonical URL: https://rate.vn/contact-us')
  );
  assert.ok(contactMd.includes('security@rate.vn'));
  const contactUrls = extractMarkdownUrls(contactMd);
  for (const url of [
    'https://rate.vn/faq',
    'https://rate.vn/developers',
    'https://rate.vn/privacy-policy',
    'https://rate.vn/merchants',
  ]) {
    assert.ok(contactUrls.has(url), `renderContactUsMarkdown URL ${url}`);
  }

  const macbook = makeProduct({
    id: '11111111-1111-4111-8111-000000000003',
    slug: 'apple-macbook-air-m4-13',
    name: 'Apple MacBook Air M4 13',
    brand: 'Apple',
    min_price: 27_990_000,
    expert_rating: 9.0,
    rating_score: 4.9,
    average_rating: 4.9,
    user_rating_weighted: 4.9,
    metadata: { category_slug: 'laptops' },
    category_id: 'cat-laptops',
  } as Partial<MasterProduct> & { id: string; slug: string; name: string });

  // 4. Route handler GET /api/v1/rate/markdown & OPTIONS
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(urlStr);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const isSingle = headers.accept?.includes(
      'application/vnd.pgrst.object+json'
    );
    if (url.pathname === '/rest/v1/categories') {
      const slugFilter = url.searchParams.get('slug');
      const cat =
        slugFilter === 'eq.laptops'
          ? { id: 'cat-laptops', slug: 'laptops', name: 'Laptops' }
          : { id: 'cat-1', slug: 'smartphones', name: 'Smartphones' };
      return new Response(JSON.stringify(isSingle ? cat : [cat]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/rest/v1/merchants') {
      const orFilter = url.searchParams.get('or') ?? '';
      const idFilter = url.searchParams.get('id') ?? '';
      if (
        orFilter.toLowerCase().includes('anker.vn') ||
        idFilter === `eq.${unanalyzedMerchant.id}`
      ) {
        return new Response(
          JSON.stringify({
            ...unanalyzedMerchant,
            created_at: FIXED_OBSERVED_AT,
            updated_at: FIXED_OBSERVED_AT,
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(JSON.stringify(isSingle ? null : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/rest/v1/master_products') {
      const slugFilter = url.searchParams.get('slug');
      const catIdFilter = url.searchParams.get('category_id');
      if (slugFilter === 'eq.apple-iphone-16-pro-max-256gb') {
        return new Response(JSON.stringify(iphone), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (slugFilter?.startsWith('in.(')) {
        return new Response(JSON.stringify([galaxy, iphone]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (catIdFilter === 'eq.cat-laptops') {
        return new Response(JSON.stringify(isSingle ? macbook : [macbook]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(isSingle ? null : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/rest/v1/rpc/search_master_products') {
      const rpcBody =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as { p_category_id?: string })
          : {};
      if (rpcBody.p_category_id === 'cat-laptops') {
        return new Response(JSON.stringify([macbook]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname.startsWith('/rest/v1/')) {
      return new Response(JSON.stringify(isSingle ? null : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const { GET: getMarkdownRoute, OPTIONS: optionsMarkdownRoute } =
      await import('../../app/api/v1/rate/markdown/route');

    const optRes = await optionsMarkdownRoute();
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    for (const badPath of [
      '',
      '/login',
      '/api/health',
      '/foo.png',
      '/smartphones.rsc',
    ]) {
      const badRes = await getMarkdownRoute(
        new NextRequest(
          `https://rate.vn/api/v1/rate/markdown?path=${encodeURIComponent(badPath)}`
        )
      );
      assert.equal(badRes.status, 400, `bad path ${badPath} returns 400`);
      assert.equal(badRes.headers.get('cache-control'), 'no-store');
      assert.equal(badRes.headers.get('x-robots-tag'), 'noindex');
      assert.equal(badRes.headers.get('vary'), 'Accept');
    }

    const notFoundMerchantRes = await getMarkdownRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/merchants/nonexistent.vn&locale=en'
      )
    );
    assert.equal(notFoundMerchantRes.status, 404);
    assert.equal(notFoundMerchantRes.headers.get('cache-control'), 'no-store');

    const notFoundProdRes = await getMarkdownRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/smartphones/nonexistent-phone&locale=en'
      )
    );
    assert.equal(notFoundProdRes.status, 404);
    assert.equal(notFoundProdRes.headers.get('cache-control'), 'no-store');

    for (const okPath of [
      '/',
      '/deals',
      '/leaderboard',
      '/merchants',
      '/smartphones',
    ]) {
      const okRes = await getMarkdownRoute(
        new NextRequest(
          `https://rate.vn/api/v1/rate/markdown?path=${encodeURIComponent(okPath)}&locale=en`
        )
      );
      assert.equal(okRes.status, 200, `${okPath} returns 200`);
      assert.equal(
        okRes.headers.get('content-type'),
        'text/markdown; charset=utf-8'
      );
      assert.equal(okRes.headers.get('x-robots-tag'), 'noindex');
      assert.equal(
        okRes.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes'
      );
      assert.equal(okRes.headers.get('vary'), 'Accept, Accept-Language');
      assert.equal(
        okRes.headers.get('cache-control'),
        'public, s-maxage=300, stale-while-revalidate=3600'
      );
      const body = await okRes.text();
      assert.equal(
        okRes.headers.get('x-markdown-tokens'),
        String(Math.max(1, Math.ceil(body.length / 4)))
      );
      assertCleanMarkdown(body, `GET /api/v1/rate/markdown?path=${okPath}`);
    }

    // Static informational pages (/developers, /faq, /about-us) render cleanly
    // from locale catalogs without any DB/fetch calls and carry 1h CDN caching.
    for (const [
      staticPath,
      staticLocale,
      expectedCanonical,
      expectedUrls,
      expectedTokens,
    ] of [
      [
        '/developers',
        'en',
        'Canonical URL: https://rate.vn/developers',
        [
          'https://rate.vn/api/v1/rate',
          'https://api.rate.vn/v1/openapi.json',
          'https://rate.vn/api/v1/rate/openapi.json',
          'https://rate.vn/.well-known/api-catalog',
          'https://rate.vn/api/mcp',
          'https://rate.vn/.well-known/mcp.json',
          'https://rate.vn/llms.txt',
          'https://rate.vn/llms-full.txt',
        ],
        [
          '# Developer portal - REST API v1',
          'Accept: text/markdown',
          '?locale=vi|en',
        ],
      ],
      [
        '/compare',
        'vi',
        'Canonical URL: https://rate.vn/compare',
        [
          'https://rate.vn/api/v1/rate/compare?slugs=<slug1',
          'https://rate.vn/api/v1/rate/versus?a=<slug1',
          'https://rate.vn/compare/{slug-a}-vs-{slug-b}',
          'https://rate.vn/api/mcp',
          'https://rate.vn/.well-known/mcp.json',
          'https://api.rate.vn/v1/openapi.json',
          'https://rate.vn/api/v1/rate/openapi.json',
          'https://rate.vn/.well-known/api-catalog',
          'https://rate.vn/llms.txt',
          'https://rate.vn/llms-full.txt',
          'https://rate.vn/developers',
        ],
        [
          'Locale: vi',
          'So sánh điểm đánh giá và thông số',
          '/api/v1/rate/compare?slugs=<slug1>,<slug2>',
          '/api/v1/rate/versus?a=<slug1>&b=<slug2>',
          'compare_devices_by_use_case',
          '★ X.X/5',
        ],
      ],
      [
        '/compare',
        'en',
        'Canonical URL: https://rate.vn/compare',
        [
          'https://rate.vn/api/v1/rate/compare?slugs=<slug1',
          'https://rate.vn/api/v1/rate/versus?a=<slug1',
          'https://rate.vn/compare/{slug-a}-vs-{slug-b}',
          'https://rate.vn/api/mcp',
          'https://rate.vn/.well-known/mcp.json',
          'https://api.rate.vn/v1/openapi.json',
          'https://rate.vn/api/v1/rate/openapi.json',
          'https://rate.vn/.well-known/api-catalog',
          'https://rate.vn/llms.txt',
          'https://rate.vn/llms-full.txt',
          'https://rate.vn/developers',
        ],
        [
          'Locale: en',
          'Rating and spec comparison',
          '/api/v1/rate/compare?slugs=<slug1>,<slug2>',
          '/api/v1/rate/versus?a=<slug1>&b=<slug2>',
          'compare_devices_by_use_case',
          '★ X.X/5',
        ],
      ],
      [
        '/inspect',
        'vi',
        'Canonical URL: https://rate.vn/inspect',
        [
          'https://rate.vn/api/v1/rate/inspect?url=<encoded_listing_url',
          'https://rate.vn/api/mcp',
          'https://rate.vn/.well-known/mcp.json',
          'https://api.rate.vn/v1/openapi.json',
          'https://rate.vn/api/v1/rate/openapi.json',
          'https://rate.vn/.well-known/api-catalog',
          'https://rate.vn/llms.txt',
          'https://rate.vn/llms-full.txt',
        ],
        [
          'Locale: vi',
          'Kiểm tra link sản phẩm và phát hiện giá gốc bị nâng khống',
          '/api/v1/rate/inspect?url=<encoded_listing_url>',
          'audit_listing_url',
        ],
      ],
      [
        '/inspect',
        'en',
        'Canonical URL: https://rate.vn/inspect',
        [
          'https://rate.vn/api/v1/rate/inspect?url=<encoded_listing_url',
          'https://rate.vn/api/mcp',
          'https://rate.vn/.well-known/mcp.json',
          'https://api.rate.vn/v1/openapi.json',
          'https://rate.vn/api/v1/rate/openapi.json',
          'https://rate.vn/.well-known/api-catalog',
          'https://rate.vn/llms.txt',
          'https://rate.vn/llms-full.txt',
        ],
        [
          'Locale: en',
          'Check a product link and spot inflated list prices',
          '/api/v1/rate/inspect?url=<encoded_listing_url>',
          'audit_listing_url',
        ],
      ],
      [
        '/faq',
        'vi',
        'Canonical URL: https://rate.vn/faq',
        [],
        ['Locale: vi', '## Q1:', '## Q7:'],
      ],
      [
        '/about-us',
        'en',
        'Canonical URL: https://rate.vn/about-us',
        [],
        [
          'Locale: en',
          '## Mission & Overview',
          '## Methodology & Open-Core Principles',
        ],
      ],
      [
        '/privacy-policy',
        'vi',
        'Canonical URL: https://rate.vn/privacy-policy',
        [
          'https://rate.vn/developers',
          'https://rate.vn/contact-us',
          'https://rate.vn/about-us',
        ],
        [
          'Locale: vi',
          'Chính sách bảo mật và quyền riêng tư',
          '1. Không cần tài khoản để tra cứu',
          '5. Tiện ích trình duyệt Rate',
          '6. Phân tích lượt truy cập \\(Google Analytics 4\\)',
          '7. Trợ lý mua sắm Hỏi Rate AI \\(Ask Rate AI\\)',
          'DOS.AI',
          'rate\\_ai\\_anon',
          'rate\\_ai\\_sid',
        ],
      ],
      [
        '/privacy-policy',
        'en',
        'Canonical URL: https://rate.vn/privacy-policy',
        ['https://rate.vn/developers', 'https://rate.vn/contact-us'],
        [
          'Locale: en',
          'Privacy policy and data protection',
          '1. No account needed to browse',
          '5. The Rate browser extension',
          '6. Website analytics \\(Google Analytics 4\\)',
          '7. Ask Rate AI shopping assistant',
          'DOS.AI',
          'rate\\_ai\\_anon',
          'rate\\_ai\\_sid',
        ],
      ],
      [
        '/terms',
        'vi',
        'Canonical URL: https://rate.vn/terms',
        [
          'https://rate.vn/privacy-policy',
          'https://rate.vn/contact-us',
          'https://rate.vn/about-us',
          'https://rate.vn/developers',
        ],
        [
          'Locale: vi',
          'Điều khoản sử dụng',
          '1. Phạm vi thông tin và mục đích sử dụng',
          '5. Cập nhật điều khoản và liên hệ',
          'Chính sách bảo mật',
        ],
      ],
      [
        '/terms',
        'en',
        'Canonical URL: https://rate.vn/terms',
        ['https://rate.vn/privacy-policy', 'https://rate.vn/contact-us'],
        [
          'Locale: en',
          'Terms of service',
          '1. Informational scope',
          '5. Updates and contact',
          'Privacy policy',
        ],
      ],
      [
        '/contact-us',
        'vi',
        'Canonical URL: https://rate.vn/contact-us',
        [
          'https://rate.vn/faq',
          'https://rate.vn/developers',
          'https://rate.vn/privacy-policy',
          'https://rate.vn/merchants',
        ],
        ['Locale: vi', 'security@rate.vn', 'github.com/DOS/Rate'],
      ],
      [
        '/contact-us',
        'en',
        'Canonical URL: https://rate.vn/contact-us',
        ['https://rate.vn/faq', 'https://rate.vn/privacy-policy'],
        [
          'Locale: en',
          '1. Report fake discounts and fake reviews',
          'security@rate.vn',
        ],
      ],
    ] as const) {
      const savedFetch = globalThis.fetch;
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error(
          `Unexpected DB/fetch call for static path ${staticPath}`
        );
      }) as typeof fetch;
      try {
        const staticRes = await getMarkdownRoute(
          new NextRequest(
            `https://rate.vn/api/v1/rate/markdown?path=${encodeURIComponent(staticPath)}&locale=${staticLocale}`
          )
        );
        assert.equal(fetchCalls, 0, `${staticPath} must not hit DB/fetch`);
        assert.equal(staticRes.status, 200, `${staticPath} returns 200`);
        assert.equal(
          staticRes.headers.get('content-type'),
          'text/markdown; charset=utf-8'
        );
        assert.equal(staticRes.headers.get('x-robots-tag'), 'noindex');
        assert.equal(staticRes.headers.get('vary'), 'Accept, Accept-Language');
        assert.equal(
          staticRes.headers.get('cache-control'),
          'public, s-maxage=3600, stale-while-revalidate=86400'
        );
        const body = await staticRes.text();
        assertCleanMarkdown(
          body,
          `GET /api/v1/rate/markdown?path=${staticPath}&locale=${staticLocale}`
        );
        assert.ok(
          body.split('\n').includes(expectedCanonical),
          `${staticPath} canonical`
        );
        const bodyUrls = extractMarkdownUrls(body);
        for (const expectedUrl of expectedUrls) {
          assert.ok(
            bodyUrls.has(expectedUrl),
            `${staticPath} (${staticLocale}) URL ${expectedUrl}`
          );
        }
        for (const token of expectedTokens) {
          assert.ok(
            body.includes(token),
            `${staticPath} (${staticLocale}) includes ${token}`
          );
        }
      } finally {
        globalThis.fetch = savedFetch;
      }
    }

    // Canonical URL normalization for mixed-case / reversed compare / merchant paths
    const prodRes = await getMarkdownRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/smartphones/Apple-iPhone-16-Pro-Max-256GB&locale=en'
      )
    );
    assert.equal(prodRes.status, 200);
    const prodBody = await prodRes.text();
    assertCleanMarkdown(prodBody, 'canonical product path');
    assert.ok(
      prodBody.includes(
        'Canonical URL: https://rate.vn/smartphones/apple-iphone-16-pro-max-256gb'
      )
    );

    const merchRes = await getMarkdownRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/merchants/ANKER.VN&locale=en'
      )
    );
    assert.equal(merchRes.status, 200);
    const merchBody = await merchRes.text();
    assertCleanMarkdown(merchBody, 'canonical merchant path');
    assert.ok(
      merchBody
        .split('\n')
        .includes('Canonical URL: https://rate.vn/merchants/m-unanalyzed')
    );

    const vsRes = await getMarkdownRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/compare/samsung-galaxy-s25-ultra-256gb-vs-apple-iphone-16-pro-max-256gb&locale=en'
      )
    );
    assert.equal(vsRes.status, 200);
    const vsBody = await vsRes.text();
    assertCleanMarkdown(vsBody, 'canonical versus path');
    assert.ok(
      vsBody.includes(
        'Canonical URL: https://rate.vn/compare/apple-iphone-16-pro-max-256gb-vs-samsung-galaxy-s25-ultra-256gb'
      )
    );

    // DOS/Rate#2987: Negotiated Markdown with valid HMAC proof omits
    // X-Robots-Tag: noindex on 200, emits Content-Signal + X-Markdown-Tokens,
    // keeps noindex on 404 and forged proofs, isolates cookie-locale cache,
    // and supports /leaderboard ?cat=&criterion= with strict 5-star ratings.
    const { localeProxy } = await import('../../proxy');
    for (const negPath of [
      '/compare',
      '/smartphones/apple-iphone-16-pro-max-256gb',
      '/leaderboard',
    ]) {
      const proxyNegRes = localeProxy(
        new NextRequest(`https://rate.vn${negPath}`, {
          headers: {
            host: 'rate.vn',
            'x-forwarded-proto': 'https',
            accept: 'text/markdown',
            'accept-language': 'en-US,en;q=0.9',
          },
        })
      );
      assert.equal(proxyNegRes.headers.get('vary'), 'Accept, Accept-Language');
      const proofHeader = proxyNegRes.headers.get(
        `x-middleware-request-${MARKDOWN_NEGOTIATED_HEADER}`
      );
      assert.ok(proofHeader, `${negPath} proxy rewrite provides HMAC proof`);

      const negRes = await getMarkdownRoute(
        new NextRequest(
          `https://rate.vn/api/v1/rate/markdown?path=${encodeURIComponent(negPath)}&locale=en`,
          {
            headers: {
              [MARKDOWN_NEGOTIATED_HEADER]: proofHeader,
            },
          }
        )
      );
      assert.equal(negRes.status, 200, `negotiated ${negPath} returns 200`);
      assert.equal(
        negRes.headers.get('x-robots-tag'),
        null,
        `negotiated ${negPath} must omit X-Robots-Tag: noindex`
      );
      assert.equal(
        negRes.headers.get('content-signal'),
        'ai-train=yes, search=yes, ai-input=yes'
      );
      assert.equal(negRes.headers.get('vary'), 'Accept, Accept-Language');
      const negBody = await negRes.text();
      assert.equal(
        negRes.headers.get('x-markdown-tokens'),
        String(Math.max(1, Math.ceil(negBody.length / 4)))
      );
      assertCleanMarkdown(negBody, `negotiated ${negPath}`);
    }

    // Cookie-customized Markdown responses must emit Cache-Control: private, no-store
    // to prevent poisoning shared CDN caches for cookieless agents.
    const cookieProxyRes = localeProxy(
      new NextRequest('https://rate.vn/compare', {
        headers: {
          host: 'rate.vn',
          'x-forwarded-proto': 'https',
          accept: 'text/markdown',
          cookie: 'NEXT_LOCALE=en',
        },
      })
    );
    const cookieNegRes = await getMarkdownRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=%2Fcompare&locale=en',
        {
          headers: {
            [MARKDOWN_NEGOTIATED_HEADER]:
              cookieProxyRes.headers.get(
                `x-middleware-request-${MARKDOWN_NEGOTIATED_HEADER}`
              ) ?? '',
            [MARKDOWN_COOKIE_LOCALE_HEADER]:
              cookieProxyRes.headers.get(
                `x-middleware-request-${MARKDOWN_COOKIE_LOCALE_HEADER}`
              ) ?? '',
          },
        }
      )
    );
    assert.equal(cookieNegRes.status, 200);
    assert.equal(cookieNegRes.headers.get('x-robots-tag'), null);
    assert.equal(
      cookieNegRes.headers.get('cache-control'),
      'private, no-store'
    );

    // Negotiated 404 still keeps X-Robots-Tag: noindex.
    const negNotFoundRes = await getMarkdownRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/smartphones/nonexistent-phone&locale=en',
        {
          headers: {
            [MARKDOWN_NEGOTIATED_HEADER]: createMarkdownNegotiationProof(
              '/smartphones/nonexistent-phone',
              'en',
              false
            ),
          },
        }
      )
    );
    assert.equal(negNotFoundRes.status, 404);
    assert.equal(
      negNotFoundRes.headers.get('content-type'),
      'text/markdown; charset=utf-8'
    );
    assert.equal(negNotFoundRes.headers.get('vary'), 'Accept, Accept-Language');
    assert.equal(negNotFoundRes.headers.get('x-robots-tag'), 'noindex');
    assert.equal(negNotFoundRes.headers.get('cache-control'), 'no-store');
    const negNotFoundBody = await negNotFoundRes.text();
    assertCleanNotFoundMarkdown(negNotFoundBody, 'Negotiated 404 Markdown');
    assert.ok(negNotFoundBody.length > 20);
    const negNotFoundUrls = extractMarkdownUrls(negNotFoundBody);
    assert.ok(negNotFoundUrls.has('https://rate.vn/llms.txt'));
    assert.ok(negNotFoundUrls.has('https://rate.vn/sitemap.xml'));
    assert.ok(negNotFoundUrls.has('https://rate.vn/developers'));
    assert.ok(negNotFoundUrls.has('https://api.rate.vn/v1/openapi.json'));
    assert.ok(negNotFoundUrls.has('https://rate.vn/api/v1/rate/openapi.json'));
    assert.ok(
      negNotFoundBody.includes(
        '- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: https://rate.vn/api/v1/rate/openapi.json)'
      )
    );
    assert.ok(negNotFoundUrls.has('https://rate.vn/.well-known/mcp.json'));
    assert.ok(negNotFoundBody.split('\n').includes(MCP_SERVER_LINE));
    assert.ok(negNotFoundBody.split('\n').includes(MCP_SERVER_CARD_LINE));

    // Direct /api/v1/rate/markdown with spoofed '1', wrong-path, or wrong-locale
    // tokens MUST be rejected and still emit X-Robots-Tag: noindex.
    for (const [label, forgedProof, extraHeaders] of [
      ['static "1"', '1', {}],
      ['wrong path', createMarkdownNegotiationProof('/deals', 'en', false), {}],
      [
        'wrong locale',
        createMarkdownNegotiationProof('/compare', 'vi', false),
        {},
      ],
      [
        'mismatched cookie flag',
        createMarkdownNegotiationProof('/compare', 'en', false),
        { [MARKDOWN_COOKIE_LOCALE_HEADER]: '1' },
      ],
    ] as const) {
      const spoofedDirectRes = await getMarkdownRoute(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=%2Fcompare&locale=en',
          {
            headers: {
              [MARKDOWN_NEGOTIATED_HEADER]: forgedProof,
              ...extraHeaders,
            },
          }
        )
      );
      assert.equal(spoofedDirectRes.status, 200);
      assert.equal(
        spoofedDirectRes.headers.get('x-robots-tag'),
        'noindex',
        `forged direct token (${label}) must keep X-Robots-Tag: noindex`
      );
    }

    // /leaderboard?cat=laptops&criterion=camera renders laptops leaderboard Markdown
    // with strict 5-star ratings and falls back safely on invalid cat.
    const lbLaptopRes = await getMarkdownRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/leaderboard&locale=en&cat=laptops&criterion=camera',
        {
          headers: {
            [MARKDOWN_NEGOTIATED_HEADER]: createMarkdownNegotiationProof(
              '/leaderboard',
              'en',
              false
            ),
          },
        }
      )
    );
    assert.equal(lbLaptopRes.status, 200);
    assert.equal(lbLaptopRes.headers.get('x-robots-tag'), null);
    const lbLaptopBody = await lbLaptopRes.text();
    assertCleanMarkdown(
      lbLaptopBody,
      '/leaderboard?cat=laptops&criterion=camera'
    );
    assert.ok(lbLaptopBody.includes('Category: laptops'));
    assert.ok(lbLaptopBody.includes('Criterion: camera'));
    assert.ok(lbLaptopBody.includes('Apple MacBook Air M4 13'));
    assert.ok(lbLaptopBody.includes('★ 4.5/5'));

    const lbInvalidCatRes = await getMarkdownRoute(
      new NextRequest(
        'https://rate.vn/api/v1/rate/markdown?path=/leaderboard&locale=en&cat=__proto__&criterion=invalid'
      )
    );
    assert.equal(lbInvalidCatRes.status, 200);
    const lbInvalidCatBody = await lbInvalidCatRes.text();
    assertCleanMarkdown(lbInvalidCatBody, '/leaderboard invalid cat fallback');
    assert.ok(lbInvalidCatBody.includes('Category: smartphones'));
    assert.ok(lbInvalidCatBody.includes('Criterion: combined'));

    // DOS/Rate#2988 route tests with active Item model + merchant active listings
    const itemIdIphone = '22222222-2222-4222-8222-000000000010';
    const itemIdNokia = '22222222-2222-4222-8222-000000000020';
    const var256Id = '33333333-3333-4333-8333-000000000256';
    const var512Id = '33333333-3333-4333-8333-000000000512';
    const varNokiaId = '33333333-3333-4333-8333-000000000064';
    const merchantWithListingsId = '44444444-4444-4444-8444-000000000001';

    const iphone256 = makeProduct({
      id: var256Id,
      slug: 'apple-iphone-16-256gb',
      name: 'Apple iPhone 16 256GB',
      min_price: 21_990_000,
    });
    const iphone512 = makeProduct({
      id: var512Id,
      slug: 'apple-iphone-16-512gb',
      name: 'Apple iPhone 16 512GB',
      min_price: 27_990_000,
    });
    const nokiaSole = makeProduct({
      id: varNokiaId,
      slug: 'nokia-item-only-64gb',
      name: 'Nokia Item Only',
      brand: 'Nokia',
      min_price: 4_990_000,
    });

    const itemRowIphone = {
      id: itemIdIphone,
      item_key: 'apple:iphone-16',
      slug: 'apple-iphone-16',
      name: 'Apple iPhone 16',
      brand: 'Apple',
      model: 'iPhone 16',
      category_id: 'cat-1',
      default_variant_id: var256Id,
      min_price: 21_990_000,
      max_price: 27_990_000,
      price_variant_count: 2,
      merchant_count: 4,
      listing_count: 8,
      unknown_variant_listing_count: 0,
      updated_at: FIXED_OBSERVED_AT,
    };
    const itemRowNokia = {
      id: itemIdNokia,
      item_key: 'nokia:item-only',
      slug: 'nokia-item-only',
      name: 'Nokia Item Only',
      brand: 'Nokia',
      model: 'Item Only',
      category_id: 'cat-1',
      default_variant_id: varNokiaId,
      min_price: 4_990_000,
      max_price: 4_990_000,
      price_variant_count: 1,
      merchant_count: 2,
      listing_count: 2,
      unknown_variant_listing_count: 0,
      updated_at: FIXED_OBSERVED_AT,
    };

    const variantRow256 = {
      id: var256Id,
      item_id: itemIdIphone,
      slug: 'apple-iphone-16-256gb',
      name: 'Apple iPhone 16 256GB',
      variant_key: '256gb',
      variant_name: '256GB',
      sort_order: 1,
      storage_gb: 256,
      min_price: 21_990_000,
      max_price: 23_990_000,
      merchant_count: 4,
      status: 'published',
    };
    const variantRow512 = {
      id: var512Id,
      item_id: itemIdIphone,
      slug: 'apple-iphone-16-512gb',
      name: 'Apple iPhone 16 512GB',
      variant_key: '512gb',
      variant_name: '512GB',
      sort_order: 2,
      storage_gb: 512,
      min_price: 27_990_000,
      max_price: 29_990_000,
      merchant_count: 3,
      status: 'published',
    };
    const variantRowNokia = {
      id: varNokiaId,
      item_id: itemIdNokia,
      slug: 'nokia-item-only-64gb',
      name: 'Nokia Item Only',
      variant_key: '64gb',
      variant_name: '64GB',
      sort_order: 1,
      storage_gb: 64,
      min_price: 4_990_000,
      max_price: 4_990_000,
      merchant_count: 2,
      status: 'published',
    };

    const outerMockFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const url = new URL(urlStr);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const isSingle = headers.accept?.includes(
        'application/vnd.pgrst.object+json'
      );

      const paginatedJsonResponse = (
        urlObj: URL,
        allRows: readonly unknown[]
      ) => {
        const offset = Number(urlObj.searchParams.get('offset') ?? '0');
        const limitParam = urlObj.searchParams.get('limit');
        const limit = limitParam ? Number(limitParam) : allRows.length;
        const sliced =
          Number.isFinite(offset) && offset > 0
            ? allRows.slice(offset, offset + limit)
            : allRows.slice(0, limit);
        return new Response(JSON.stringify(sliced), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      if (url.pathname === '/rest/v1/categories') {
        const cat = { id: 'cat-1', slug: 'smartphones', name: 'Smartphones' };
        return new Response(JSON.stringify(isSingle ? cat : [cat]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.pathname === '/rest/v1/rpc/search_master_products') {
        return new Response(JSON.stringify([iphone256, iphone512, galaxy]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.pathname === '/rest/v1/items') {
        const slugFilter = url.searchParams.get('slug');
        const idFilter = url.searchParams.get('id');
        const allItems = [itemRowIphone, itemRowNokia];
        if (slugFilter?.startsWith('eq.')) {
          const target = slugFilter.slice(3);
          const match = allItems.find((i) => i.slug === target) ?? null;
          return new Response(
            JSON.stringify(isSingle ? match : match ? [match] : []),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        if (idFilter?.startsWith('eq.')) {
          const target = idFilter.slice(3);
          const match = allItems.find((i) => i.id === target) ?? null;
          return new Response(
            JSON.stringify(isSingle ? match : match ? [match] : []),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
        return paginatedJsonResponse(url, allItems);
      }

      if (url.pathname === '/rest/v1/master_products') {
        const selectParam = url.searchParams.get('select') ?? '';
        const slugFilter = url.searchParams.get('slug');
        const idFilter = url.searchParams.get('id');
        const itemIdFilter = url.searchParams.get('item_id');

        if (selectParam === 'id,item_id') {
          return paginatedJsonResponse(url, [
            { id: var256Id, item_id: itemIdIphone },
            { id: var512Id, item_id: itemIdIphone },
          ]);
        }
        if (selectParam === 'slug,item_id,variant_key') {
          return paginatedJsonResponse(url, [
            variantRow256,
            variantRow512,
            variantRowNokia,
          ]);
        }
        if (itemIdFilter?.startsWith('eq.')) {
          const target = itemIdFilter.slice(3);
          const rows = [variantRow256, variantRow512, variantRowNokia].filter(
            (v) => v.item_id === target
          );
          return paginatedJsonResponse(url, rows);
        }
        if (itemIdFilter?.startsWith('in.(')) {
          return paginatedJsonResponse(url, [
            variantRow256,
            variantRow512,
            variantRowNokia,
          ]);
        }
        if (idFilter?.startsWith('in.(')) {
          return paginatedJsonResponse(url, [iphone256, iphone512]);
        }
        if (slugFilter?.startsWith('eq.')) {
          const target = slugFilter.slice(3);
          const allMasters = [iphone256, iphone512, nokiaSole];
          const allVariants = [variantRow256, variantRow512, variantRowNokia];
          const match = selectParam.includes('variant_key')
            ? (allVariants.find((v) => v.slug === target) ?? null)
            : (allMasters.find((m) => m.slug === target) ?? null);
          return new Response(
            JSON.stringify(isSingle ? match : match ? [match] : []),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
      }

      if (url.pathname === '/rest/v1/merchants') {
        const orFilter = url.searchParams.get('or') ?? '';
        const idFilter = url.searchParams.get('id') ?? '';
        if (
          orFilter.toLowerCase().includes('slug-only.vn') ||
          idFilter === `eq.${merchantWithListingsId}`
        ) {
          return new Response(
            JSON.stringify({
              id: merchantWithListingsId,
              platform: 'shopee',
              platform_shop_id: 'shop-900',
              name: 'Slug Only Official',
              slug: 'slug-only.vn',
              url: 'https://shopee.vn/slug-only.vn',
              is_official: true,
              rating_star: 4.9,
              follower_count: 25_000,
              location: 'Ho Chi Minh City',
              risk_score: 5,
              review_risk_score: 6,
              review_risk_breakdown: { total_reviews: 20 },
              created_at: FIXED_OBSERVED_AT,
              updated_at: FIXED_OBSERVED_AT,
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        }
      }

      if (url.pathname === '/rest/v1/products') {
        const merchantFilter = url.searchParams.get('merchant_id');
        if (merchantFilter === `eq.${merchantWithListingsId}`) {
          return paginatedJsonResponse(url, [
            {
              id: 'prod-listing-1',
              merchant_id: merchantWithListingsId,
              platform: 'shopee',
              platform_item_id: 'sp-1',
              title: 'Apple iPhone 16 256GB',
              price_current: 21_990_000,
              price_original: 24_990_000,
              currency: 'VND',
              stock: 10,
              historical_sold: 50,
              historical_sold_display: '50+',
              rating_star: 4.9,
              rating_count: 15,
              images: [],
              url: 'https://shopee.vn/sp-1',
              cluster_id: var256Id,
              availability: 'in_stock',
            },
          ]);
        }
      }

      return outerMockFetch(input, init);
    }) as typeof fetch;

    try {
      // 1) Grouped category Markdown deduplicates variants and uses Item slug
      const catItemRes = await getMarkdownRoute(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/smartphones&locale=en'
        )
      );
      assert.equal(catItemRes.status, 200);
      const catItemBody = await catItemRes.text();
      assertCleanMarkdown(catItemBody, 'grouped /smartphones route');
      assert.equal(
        catItemBody.match(/https:\/\/rate\.vn\/smartphones\/apple-iphone-16\b/g)
          ?.length,
        1,
        'route /smartphones must emit deduplicated Item link once'
      );
      assert.equal(
        catItemBody.includes('apple-iphone-16-256gb'),
        false,
        'route /smartphones must not emit 256gb variant slug'
      );
      assert.equal(
        catItemBody.includes('apple-iphone-16-512gb'),
        false,
        'route /smartphones must not emit 512gb variant slug'
      );

      // 2a) Product detail Markdown via Item slug (default unpinned view)
      const itemDefaultRes = await getMarkdownRoute(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/smartphones/apple-iphone-16&locale=en'
        )
      );
      assert.equal(itemDefaultRes.status, 200);
      const itemDefaultBody = await itemDefaultRes.text();
      assertCleanMarkdown(itemDefaultBody, 'Item default route');
      assert.ok(
        itemDefaultBody
          .split('\n')
          .includes(
            'Canonical URL: https://rate.vn/smartphones/apple-iphone-16'
          )
      );
      const itemDefaultUrls = extractMarkdownUrls(itemDefaultBody);
      assert.ok(
        itemDefaultUrls.has(
          'https://rate.vn/smartphones/apple-iphone-16?v=256gb'
        )
      );
      assert.ok(
        itemDefaultUrls.has(
          'https://rate.vn/smartphones/apple-iphone-16?v=512gb'
        )
      );
      assert.equal(
        itemDefaultBody.includes('/smartphones/apple-iphone-16-256gb'),
        false
      );
      assert.equal(
        itemDefaultBody.includes('/smartphones/apple-iphone-16-512gb'),
        false
      );

      // 2b) Product detail Markdown via variant slug AND ?v=512gb (pins ?v=512gb canonical)
      for (const variantQueryUrl of [
        'https://rate.vn/api/v1/rate/markdown?path=/smartphones/apple-iphone-16-512gb&locale=en',
        'https://rate.vn/api/v1/rate/markdown?path=/smartphones/apple-iphone-16&v=512gb&locale=en',
      ]) {
        const variantSlugRes = await getMarkdownRoute(
          new NextRequest(variantQueryUrl)
        );
        assert.equal(variantSlugRes.status, 200);
        const variantSlugBody = await variantSlugRes.text();
        assertCleanMarkdown(
          variantSlugBody,
          `Variant route ${variantQueryUrl}`
        );
        assert.ok(
          variantSlugBody
            .split('\n')
            .includes(
              'Canonical URL: https://rate.vn/smartphones/apple-iphone-16?v=512gb'
            )
        );
        assert.equal(
          variantSlugBody.includes('/smartphones/apple-iphone-16-512gb'),
          false
        );
      }

      // 2c) Single-variant Item omits ?v=
      const singleItemRes = await getMarkdownRoute(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/smartphones/nokia-item-only&locale=en'
        )
      );
      assert.equal(singleItemRes.status, 200);
      const singleItemBody = await singleItemRes.text();
      assertCleanMarkdown(singleItemBody, 'Single-variant Item route');
      assert.ok(
        singleItemBody
          .split('\n')
          .includes(
            'Canonical URL: https://rate.vn/smartphones/nokia-item-only'
          )
      );
      assert.equal(singleItemBody.includes('?v='), false);

      // 3) Merchant detail Markdown canonicalizes to profile.id & resolves item_slug for listings
      const merchantItemRes = await getMarkdownRoute(
        new NextRequest(
          'https://rate.vn/api/v1/rate/markdown?path=/merchants/slug-only.vn&locale=en'
        )
      );
      assert.equal(merchantItemRes.status, 200);
      const merchantItemBody = await merchantItemRes.text();
      assertCleanMarkdown(merchantItemBody, 'Merchant Item slug route');
      assert.ok(
        merchantItemBody
          .split('\n')
          .includes(
            `Canonical URL: https://rate.vn/merchants/${merchantWithListingsId}`
          )
      );
      assert.equal(
        merchantItemBody.includes('/merchants/slug-only.vn'),
        false,
        'merchant route must canonicalize to profile.id'
      );
      assert.ok(
        extractMarkdownUrls(merchantItemBody).has(
          'https://rate.vn/smartphones/apple-iphone-16'
        ),
        'merchant route active listing must resolve canonical Item slug'
      );
      assert.equal(
        merchantItemBody.includes('apple-iphone-16-256gb'),
        false,
        'merchant route active listing must not emit variant slug'
      );

      // 4) DOS/Rate#3729: Business directory & profile Markdown Truth Cards
      const {
        renderBusinessDetailMarkdown,
        renderBusinessesDirectoryMarkdown,
        renderNotFoundMarkdown,
      } = await import('@/lib/markdown-view');

      assert.equal(normalizeMarkdownPath('/businesses'), '/businesses');
      assert.equal(normalizeMarkdownPath('/Businesses'), '/businesses');
      assert.equal(
        normalizeMarkdownPath('/businesses/cellphones-com-vn'),
        '/businesses/cellphones-com-vn'
      );
      assert.equal(
        normalizeMarkdownPath('/Businesses/Cellphones-Com-Vn'),
        '/businesses/cellphones-com-vn'
      );
      assert.equal(normalizeMarkdownPath('/businesses/INVALID..SLUG'), null);

      const sampleBusiness = {
        id: '55555555-5555-4555-8555-000000000001',
        slug: 'cellphones-com-vn',
        name: 'CellphoneS Vietnam',
        legal_name: 'CellphoneS Trading JSC',
        primary_type: 'seller' as const,
        business_roles: ['seller' as const, 'distributor' as const],
        country_code: 'VN',
        website_url: 'https://cellphones.com.vn',
        primary_domain: 'cellphones.com.vn',
        additional_domains: [],
        logo_url: null,
        description: 'Authorized electronics retailer in Vietnam.',
        verification_status: 'verified' as const,
        domain_verified_at: FIXED_OBSERVED_AT,
        verified_at: FIXED_OBSERVED_AT,
        approved_listing_count: 2,
        created_at: FIXED_OBSERVED_AT,
        updated_at: FIXED_OBSERVED_AT,
        // Extra private keys must never leak into Markdown output
        contact_email: 'private-secret@cellphones.com.vn',
        contact_phone: '+84-999-888-777',
        tax_id: 'TAX-SECRET-012345',
        moderation_note: 'INTERNAL MODERATION SECRET',
      };

      const bizDirMd = renderBusinessesDirectoryMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        businesses: [sampleBusiness],
        total: 1,
      });
      assertCleanMarkdown(bizDirMd, 'Businesses directory Markdown');
      const bizDirUrls = extractMarkdownUrls(bizDirMd);
      assert.ok(bizDirUrls.has('https://rate.vn/businesses'));
      assert.ok(bizDirUrls.has('https://rate.vn/businesses/cellphones-com-vn'));
      assert.ok(bizDirUrls.has('https://api.rate.vn/v1/openapi.json'));
      assert.ok(bizDirUrls.has('https://rate.vn/api/v1/rate/openapi.json'));
      assert.ok(
        bizDirMd.includes(
          '- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: https://rate.vn/api/v1/rate/openapi.json)'
        )
      );
      assert.ok(bizDirMd.includes('CellphoneS Vietnam'));
      assert.equal(
        bizDirMd.includes('private-secret@cellphones.com.vn'),
        false
      );
      assert.equal(bizDirMd.includes('TAX-SECRET-012345'), false);
      assert.equal(bizDirMd.includes('INTERNAL MODERATION SECRET'), false);

      const bizDetailMd = renderBusinessDetailMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        detail: {
          business: sampleBusiness,
          listings: [
            {
              id: '66666666-6666-4666-8666-000000000001',
              business_id: sampleBusiness.id,
              item_id: itemIdIphone,
              master_product_id: var256Id,
              merchant_id: null,
              listing_kind: 'product',
              relationship_role: 'authorized_seller',
              title: 'Apple iPhone 16',
              category_slug: 'smartphones',
              summary: 'Official VN/A stock',
              website_url: 'https://cellphones.com.vn/iphone-16',
              address: null,
              province: null,
              price_vnd: 21_990_000,
              status: 'approved',
              item_slug: 'apple-iphone-16',
              item_name: 'Apple iPhone 16',
              item_entity_type: 'product',
              item_category_slug: 'smartphones',
              item_thumbnail: null,
              average_rating: 4.6,
              user_rating_weighted: 4.6,
              authentic_review_count: 18,
              total_reviews: 20,
              min_price: 21_990_000,
              public_href: '/smartphones/apple-iphone-16',
              created_at: FIXED_OBSERVED_AT,
              updated_at: FIXED_OBSERVED_AT,
            },
            {
              id: '66666666-6666-4666-8666-000000000002',
              business_id: sampleBusiness.id,
              item_id: null,
              master_product_id: null,
              merchant_id: null,
              listing_kind: 'product',
              relationship_role: 'seller',
              title: 'Unreviewed Accessory',
              category_slug: 'earbuds',
              summary: null,
              website_url: null,
              address: null,
              province: null,
              price_vnd: 490_000,
              status: 'approved',
              item_slug: null,
              item_name: null,
              item_entity_type: null,
              item_category_slug: null,
              item_thumbnail: null,
              average_rating: 5.0,
              user_rating_weighted: 5.0,
              authentic_review_count: 0,
              total_reviews: 0,
              min_price: null,
              public_href: null,
              created_at: FIXED_OBSERVED_AT,
              updated_at: FIXED_OBSERVED_AT,
            },
          ],
        },
      });
      assertCleanMarkdown(bizDetailMd, 'Business detail Markdown');
      assert.ok(bizDetailMd.includes('★ 4.6/5'));
      assert.ok(
        bizDetailMd.includes(
          '| Unreviewed Accessory | earbuds | seller | N/A | 0 |'
        ),
        'Zero-review listing must display N/A instead of unbacked stars'
      );
      assert.equal(
        bizDetailMd.includes('private-secret@cellphones.com.vn'),
        false
      );
      assert.equal(bizDetailMd.includes('+84-999-888-777'), false);
      assert.equal(bizDetailMd.includes('TAX-SECRET-012345'), false);
      assert.equal(bizDetailMd.includes('INTERNAL MODERATION SECRET'), false);

      const standalone404Md = renderNotFoundMarkdown({
        path: '/__nonexistent-agent-probe` https://evil.example \uD800',
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
      });
      assertCleanNotFoundMarkdown(standalone404Md, 'Standalone 404 Markdown');
      assert.ok(standalone404Md.includes('# 404 - Page Not Found'));
      assert.ok(
        standalone404Md.includes(
          'Requested Path: `/__nonexistent-agent-probe https://evil.example`'
        ),
        '404 path must strip backticks and lone surrogates inside inline code span'
      );
      const standalone404Urls = extractMarkdownUrls(standalone404Md);
      assert.ok(standalone404Urls.has('https://api.rate.vn/v1/openapi.json'));
      assert.ok(
        standalone404Urls.has('https://rate.vn/api/v1/rate/openapi.json')
      );
      assert.ok(
        standalone404Md.includes(
          '- OpenAPI 3.1.0 Specification: https://api.rate.vn/v1/openapi.json (alias: https://rate.vn/api/v1/rate/openapi.json)'
        )
      );
      assert.ok(standalone404Urls.has('https://rate.vn/.well-known/mcp.json'));
      assert.ok(standalone404Md.split('\n').includes(MCP_SERVER_LINE));
      assert.ok(standalone404Md.split('\n').includes(MCP_SERVER_CARD_LINE));

      // Complete filesystem coverage guard: every App Router page under
      // apps/web/src/app/[locale] must be recognized by either
      // isMarkdownNegotiablePath or isKnownHtmlOnlyPagePath so Accept: text/markdown
      // never returns a false 404 for a real HTML route.
      const { isKnownHtmlOnlyPagePath } = await import('@/lib/markdown-view');
      const fs = await import('node:fs');
      const pathMod = await import('node:path');
      const urlMod = await import('node:url');
      const effectiveLocaleDir = pathMod.resolve(
        pathMod.dirname(urlMod.fileURLToPath(import.meta.url)),
        '../../app/[locale]'
      );
      const walkPages = (dir: string, relPrefix = ''): string[] => {
        const out: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            out.push(
              ...walkPages(
                pathMod.join(dir, entry.name),
                `${relPrefix}/${entry.name}`
              )
            );
          } else if (entry.name === 'page.tsx') {
            out.push(relPrefix || '/');
          }
        }
        return out;
      };
      const discoveredPages = walkPages(effectiveLocaleDir);
      assert.ok(
        discoveredPages.length >= 20,
        'Expected to discover App Router pages under src/app/[locale]'
      );
      const { isMcpAliasPath } = await import('../../proxy');
      for (const routePattern of discoveredPages) {
        const samplePath = routePattern
          .replace('[versus]', 'apple-iphone-16-vs-samsung-galaxy-s25')
          .replace('[slug]', 'sample-slug')
          .replace('[id]', 'sample-id');
        assert.ok(
          isMarkdownNegotiablePath(samplePath) ||
            isKnownHtmlOnlyPagePath(samplePath) ||
            isMcpAliasPath(samplePath),
          `App Router page ${routePattern} (sample ${samplePath}) must not be misclassified as 404 Markdown`
        );
      }
      assert.equal(isMarkdownNegotiablePath('/terms'), true);
      assert.equal(isKnownHtmlOnlyPagePath('/terms'), false);
      assert.equal(isKnownHtmlOnlyPagePath('/terms-of-service'), true);
      assert.equal(isKnownHtmlOnlyPagePath('/terms-of-services'), true);
      const { renderTermsMarkdown } = await import('@/lib/markdown-view');
      const hostileTermsSections: Array<{ title: string; desc: string }> = [];
      hostileTermsSections[0] = {
        title: '1. Safe Term',
        desc: 'All scores are 5-star only.',
      };
      Object.defineProperty(hostileTermsSections, 1, {
        enumerable: true,
        get() {
          throw new Error('boom-term');
        },
      });
      const renderedTermsMd = renderTermsMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        title: 'Terms of Service',
        subtitle: 'Usage rules.',
        sections: hostileTermsSections,
      });
      assert.ok(
        renderedTermsMd.includes('Canonical URL: https://rate.vn/terms')
      );
      assert.ok(renderedTermsMd.includes('## 1. Safe Term'));
      assert.equal(renderedTermsMd.includes('/10'), false);
      const throwingTermsOptions = Object.create({
        title: 'Inherited Title',
        sections: [{ title: 'Inherited', desc: 'Must not leak' }],
      }) as Record<string, unknown>;
      Object.defineProperty(throwingTermsOptions, 'subtitle', {
        enumerable: true,
        get() {
          throw new Error('boom-subtitle');
        },
      });
      const fallbackTermsMd = renderTermsMarkdown(
        throwingTermsOptions as never
      );
      assert.ok(fallbackTermsMd.includes('# Terms of Service'));
      assert.equal(fallbackTermsMd.includes('Inherited Title'), false);
      assert.equal(fallbackTermsMd.includes('Must not leak'), false);
      assert.equal(isKnownHtmlOnlyPagePath('/chains'), false);
      assert.equal(isKnownHtmlOnlyPagePath('/chains/fpt-shop'), false);
      assert.equal(isMarkdownNegotiablePath('/chains'), true);
      assert.equal(isMarkdownNegotiablePath('/chains/fpt-shop'), true);
      assert.equal(isMarkdownNegotiablePath('/requests'), true);
      assert.equal(isKnownHtmlOnlyPagePath('/requests'), false);
      assert.equal(isMarkdownNegotiablePath('/reviewers/tech-reviewer'), true);
      assert.equal(
        normalizeMarkdownPath('/reviewers/Tech-Reviewer'),
        '/reviewers/tech-reviewer'
      );
      assert.equal(isKnownHtmlOnlyPagePath('/reviewers/tech-reviewer'), false);
      assert.equal(
        isMarkdownNegotiablePath('/reviewers/tech%20reviewer'),
        false
      );
      assert.equal(
        isKnownHtmlOnlyPagePath('/reviewers/tech%20reviewer'),
        false
      );
      assert.equal(isMarkdownNegotiablePath('/reviewers/bad_slug'), false);
      assert.equal(isKnownHtmlOnlyPagePath('/reviewers/bad_slug'), false);
      assert.equal(isMarkdownNegotiablePath('/reviewers/constructor'), false);
      assert.equal(
        isKnownHtmlOnlyPagePath('/__nonexistent-agent-probe'),
        false
      );

      // DOS/Rate#3803: /chains directory & /chains/[slug] Markdown parity
      const chainHighlands = makeProduct({
        id: 'chain-highlands-id',
        slug: 'highlands-coffee',
        name: 'Highlands Coffee',
        brand: 'Highlands Coffee',
        category_id: 'cat-chains',
        rating_score: 4.54,
        user_rating_weighted: 4.54,
        average_rating: 4.5,
        total_reviews: 420,
        authentic_review_count: 390,
        expert_rating: 8.4,
        metadata: {
          category_slug: 'chains',
          sector: 'fnb',
          item_id: 'item-chain-highlands',
        },
        specifications: { category_slug: 'chains' },
      });
      const chainBranchesFixture = {
        total: 2,
        provinces: [
          { code: 'ho-chi-minh', label: 'TP. Ho Chi Minh', count: 2 },
        ],
        districts: [{ code: 'quan-1', label: 'Quan 1', count: 2 }],
        branches: [
          {
            id: 'branch-1',
            slug: 'highlands-coffee-dong-khoi',
            name: 'Highlands Coffee Dong Khoi',
            category_slug: 'cafes',
            province_code: 'ho-chi-minh',
            district_code: 'quan-1',
            address: '123 Dong Khoi, Quan 1',
            average_rating: 4.6,
            rating_score: 4.62,
            total_reviews: 88,
            authentic_review_count: 80,
            expert_rating: 4.6,
            href: '/cafes/highlands-coffee-dong-khoi',
          },
          {
            id: 'branch-2',
            slug: 'highlands-coffee-nguyen-hue',
            name: 'Highlands Coffee Nguyen Hue',
            category_slug: 'cafes',
            province_code: 'ho-chi-minh',
            district_code: 'quan-1',
            address: '45 Nguyen Hue, Quan 1',
            average_rating: 4.4,
            rating_score: 4.44,
            total_reviews: 51,
            authentic_review_count: 48,
            expert_rating: 8.4,
            href: '/cafes/highlands-coffee-nguyen-hue',
          },
        ],
      };

      const chainsDirMd = renderChainsDirectoryMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        chains: [chainHighlands],
        totalCount: 1,
        sectors: [
          {
            sector_slug: 'fnb',
            sector_name: 'F&B',
            chain_count: 1,
            branch_count: 2,
          },
        ],
        branchCountsBySlug: { 'highlands-coffee': 2 },
      });
      assert.ok(chainsDirMd.includes('# Rate - Brand Chains Directory'));
      assert.ok(hasCanonicalRateUrl(chainsDirMd, '/chains'));
      assert.ok(hasCanonicalRateUrl(chainsDirMd, '/categories'));
      assert.ok(chainsDirMd.includes('Highlands Coffee'));
      assert.ok(hasCanonicalRateUrl(chainsDirMd, '/chains/highlands-coffee'));
      assert.ok(hasCanonicalRateUrl(chainsDirMd, '/chains', '?sector=fnb'));
      assert.ok(
        chainsDirMd.includes(
          '[Chain Branches API Template](https://api.rate.vn/v1/chains/{slug}/branches)'
        )
      );
      assert.equal(chainsDirMd.includes('rate.vn/api/v1/rate/chains/'), false);
      assert.ok(chainsDirMd.includes('2'));
      assert.ok(chainsDirMd.includes('★ 4.5/5'));
      assert.equal(/(?:\/\s?10(?:\.0)?\b|out of 10)/i.test(chainsDirMd), false);
      assert.equal(/[\u2013\u2014]/.test(chainsDirMd), false);

      const chainBranchesMd = renderChainBranchesMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        chain: {
          slug: 'highlands-coffee',
          name: 'Highlands Coffee',
          categorySlug: 'chains',
        },
        payload: chainBranchesFixture as never,
      });
      assert.ok(
        chainBranchesMd.includes('# Highlands Coffee - Branches Directory')
      );
      assert.ok(
        hasCanonicalRateUrl(chainBranchesMd, '/chains/highlands-coffee')
      );
      assert.ok(
        hasCanonicalRateUrl(
          chainBranchesMd,
          '/cafes/highlands-coffee-dong-khoi'
        )
      );
      assert.ok(
        chainBranchesMd.includes(
          'Branches JSON API: https://api.rate.vn/v1/chains/highlands-coffee/branches'
        )
      );
      assert.equal(
        chainBranchesMd.includes('rate.vn/api/v1/rate/chains/'),
        false
      );
      assert.ok(chainBranchesMd.includes('★ 4.6/5'));
      assert.ok(chainBranchesMd.includes('★ 4.2/5'));
      assert.equal(chainBranchesMd.includes('★ 2.3/5'), false);
      assert.equal(
        /(?:\/\s?10(?:\.0)?\b|out of 10)/i.test(chainBranchesMd),
        false
      );
      assert.equal(/[\u2013\u2014]/.test(chainBranchesMd), false);

      // Adversarial check on renderCategoryMarkdown: throwing getters & crafted merchant_count
      const hostileCategoryProd = makeProduct({
        id: 'hostile-cat-prod',
        slug: 'hostile-phone',
        name: 'Hostile Phone',
        brand: 'Acme',
        merchant_count:
          '5 | [injected](https://evil.example)' as unknown as number,
      });
      Object.defineProperty(hostileCategoryProd, 'poison_getter', {
        enumerable: true,
        get() {
          throw new Error('must not throw during renderCategoryMarkdown');
        },
      });
      const hostileCatMd = renderCategoryMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        categorySlug: 'smartphones',
        products: [hostileCategoryProd],
        totalCount: Number.NaN,
      });
      assert.ok(hostileCatMd.includes('Hostile Phone'));
      assert.equal(hostileCatMd.includes('evil.example'), false);
      assert.equal(hostileCatMd.includes('NaN'), false);

      // Adversarial check on renderChainsDirectoryMarkdown: throwing rating getter must not crash
      const hostileChain = makeProduct({
        id: 'hostile-chain-id',
        slug: 'hostile-chain',
        name: 'Hostile Chain',
        brand: 'Hostile',
      });
      Object.defineProperty(hostileChain, 'user_rating_weighted', {
        enumerable: true,
        get() {
          throw new Error(
            'must not throw during renderChainsDirectoryMarkdown'
          );
        },
      });
      const hostileChainsMd = renderChainsDirectoryMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        chains: [hostileChain],
        totalCount: 1,
        sectors: [],
        branchCountsBySlug: { 'hostile-chain': 3 },
      });
      assert.ok(hostileChainsMd.includes('Hostile Chain'));
      assert.ok(hasCanonicalRateUrl(hostileChainsMd, '/chains/hostile-chain'));

      const noTotalChainsMd = renderChainsDirectoryMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        chains: [chainHighlands],
        sectors: [],
      });
      assert.equal(noTotalChainsMd.includes('Published Chains:'), false);

      // Non-chain product passed chainBranches must not emit chain branches section
      const nonChainWithBranchesMd = renderProductMarkdown({
        product: makeProduct({
          id: 'phone-no-branches',
          slug: 'iphone-16-pro',
          name: 'iPhone 16 Pro',
        }),
        categorySlug: 'smartphones',
        offers: [],
        priceHistory: null,
        reviewSummary: null,
        chainBranches: chainBranchesFixture as never,
        observedAt: FIXED_OBSERVED_AT,
        locale: 'en',
      });
      assert.equal(
        nonChainWithBranchesMd.includes('## Published Branches & Coverage'),
        false
      );

      const chainDetailMd = renderProductMarkdown({
        product: chainHighlands,
        categorySlug: 'chains',
        offers: [],
        priceHistory: null,
        reviewSummary: null,
        chainBranches: chainBranchesFixture as never,
        observedAt: FIXED_OBSERVED_AT,
        locale: 'en',
      });
      assert.ok(chainDetailMd.includes('## Published Branches & Coverage'));
      assert.equal(
        chainDetailMd.includes('## Price Truth & Verified Offers'),
        false
      );
      assert.ok(
        hasCanonicalRateUrl(chainDetailMd, '/cafes/highlands-coffee-dong-khoi')
      );
      assert.ok(
        chainDetailMd.includes(
          '- Branches JSON API: https://api.rate.vn/v1/chains/highlands-coffee/branches'
        )
      );
      assert.equal(
        chainDetailMd.includes('rate.vn/api/v1/rate/chains/'),
        false
      );
      assert.ok(chainDetailMd.includes('★ 4.5/5'));
      assert.equal(
        /(?:\/\s?10(?:\.0)?\b|out of 10)/i.test(chainDetailMd),
        false
      );
      assert.equal(/[\u2013\u2014]/.test(chainDetailMd), false);

      // Route-level test for GET /api/v1/rate/markdown?path=/chains
      const prevChainsFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const urlStr =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (urlStr.includes('/rest/v1/categories')) {
          return new Response(
            JSON.stringify([
              { id: 'cat-chains', slug: 'chains', name: 'Chains' },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (
          urlStr.includes('/rest/v1/rpc/search_master_products') ||
          urlStr.includes('/rest/v1/master_products')
        ) {
          return new Response(JSON.stringify([chainHighlands]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;
      try {
        const chainsRouteRes = await getMarkdownRoute(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/chains&locale=en',
            { headers: { 'x-forwarded-for': '198.51.100.83' } }
          )
        );
        assert.equal(chainsRouteRes.status, 200);
        assert.equal(
          chainsRouteRes.headers.get('content-type'),
          'text/markdown; charset=utf-8'
        );
        const chainsRouteBody = await chainsRouteRes.text();
        assert.ok(chainsRouteBody.includes('Brand Chains'));
        assert.ok(hasCanonicalRateUrl(chainsRouteBody, '/chains'));
        assert.equal(
          /(?:\/\s?10(?:\.0)?\b|out of 10)/i.test(chainsRouteBody),
          false
        );
        assert.equal(/[\u2013\u2014]/.test(chainsRouteBody), false);

        // Sector-filtered /chains?sector=empty-sector returns empty chains when sector RPC matches no items
        const filteredChainsRes = await getMarkdownRoute(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/chains&sector=cafes&locale=en',
            { headers: { 'x-forwarded-for': '198.51.100.84' } }
          )
        );
        assert.equal(filteredChainsRes.status, 200);
        const filteredChainsBody = await filteredChainsRes.text();
        assert.ok(
          filteredChainsBody.includes('No published brand chains yet.')
        );
        assert.equal(filteredChainsBody.includes('Highlands Coffee'), false);
      } finally {
        globalThis.fetch = prevChainsFetch;
      }

      // DOS/Rate#3859: /requests & /reviewers/{slug} Markdown negotiation, proxy forwarding & fail-closed guards
      const requestsProxyRes = await localeProxy(
        new NextRequest(
          'https://rate.vn/requests?sort=bounty&category=smartphones&utm_source=agent&bogus=1',
          {
            headers: {
              host: 'rate.vn',
              'x-forwarded-proto': 'https',
              accept: 'text/markdown, text/html;q=0.5',
              'accept-language': 'en-US,en;q=0.9',
            },
          }
        )
      );
      const requestsRewrite = requestsProxyRes.headers.get(
        'x-middleware-rewrite'
      );
      assert.ok(requestsRewrite, '/requests must rewrite to markdown API');
      const requestsRewriteUrl = new URL(requestsRewrite);
      assert.equal(requestsRewriteUrl.pathname, '/api/v1/rate/markdown');
      assert.equal(requestsRewriteUrl.searchParams.get('path'), '/requests');
      assert.equal(requestsRewriteUrl.searchParams.get('sort'), 'bounty');
      assert.equal(
        requestsRewriteUrl.searchParams.get('category'),
        'smartphones'
      );
      assert.equal(requestsRewriteUrl.searchParams.get('utm_source'), null);
      assert.equal(requestsRewriteUrl.searchParams.get('bogus'), null);

      const reviewerProxyRes = await localeProxy(
        new NextRequest(
          'https://rate.vn/reviewers/tech-reviewer?v=256gb&utm_source=agent',
          {
            headers: {
              host: 'rate.vn',
              'x-forwarded-proto': 'https',
              accept: 'text/markdown, text/html;q=0.5',
              'accept-language': 'en-US,en;q=0.9',
            },
          }
        )
      );
      const reviewerRewrite = reviewerProxyRes.headers.get(
        'x-middleware-rewrite'
      );
      assert.ok(
        reviewerRewrite,
        '/reviewers/{slug} must rewrite to markdown API'
      );
      const reviewerRewriteUrl = new URL(reviewerRewrite);
      assert.equal(
        reviewerRewriteUrl.searchParams.get('path'),
        '/reviewers/tech-reviewer'
      );
      assert.equal(
        reviewerRewriteUrl.searchParams.get('v'),
        null,
        '/reviewers/{slug} must not forward product variant ?v='
      );

      const malformedReviewerProxyRes = await localeProxy(
        new NextRequest('https://rate.vn/reviewers/tech%20reviewer', {
          headers: {
            host: 'rate.vn',
            'x-forwarded-proto': 'https',
            accept: 'text/markdown, text/html;q=0.5',
            'accept-language': 'en-US,en;q=0.9',
          },
        })
      );
      assert.equal(
        malformedReviewerProxyRes.status,
        404,
        'malformed /reviewers/tech%20reviewer must fail closed with 404 Markdown'
      );
      assert.equal(
        malformedReviewerProxyRes.headers.get('content-type'),
        'text/markdown; charset=utf-8'
      );

      // renderRequestsMarkdown happy path + 5-star scale + hostile input hardening
      const requestsMd = renderRequestsMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        sort: 'answered',
        category: 'smartphones',
        totalOpenCount: 12,
        schemaReady: true,
        requests: [
          {
            id: 'req-1',
            requester_profile_id: 'prof-1',
            item_id: null,
            requested_title: 'Sony Xperia 1 VI Camera Test',
            source_url: 'https://cellphones.com.vn/sony-xperia-1-vi.html',
            source_hostname: 'cellphones.com.vn',
            category_slug: 'smartphones',
            question_note: 'How is low-light telephoto sharpness?',
            bounty_rate: 150,
            watcher_count: 18,
            status: 'fulfilled',
            fulfilled_review_id: 'rev-1',
            fulfilled_rating_5: 4.5,
            created_at: FIXED_OBSERVED_AT,
            requester: {
              id: 'prof-1',
              slug: 'minh-tech',
              display_name: 'Minh Tech',
              rank_tier: 'gold',
              level: 4,
              identity_level: 'vneid',
            },
          },
          {
            id: 'req-2',
            requester_profile_id: null,
            item_id: null,
            requested_title: 'Evil <script> Link',
            source_url: 'javascript:alert(1)',
            source_hostname: null,
            category_slug: 'smartphones',
            question_note: null,
            bounty_rate: 0,
            watcher_count: 3,
            status: 'open',
            fulfilled_review_id: null,
            fulfilled_rating_5: null,
            created_at: FIXED_OBSERVED_AT,
            requester: null,
          },
        ],
        topRespondents: [
          {
            id: 'prof-1',
            slug: 'minh-tech',
            display_name: 'Minh Tech',
            rank_tier: 'gold',
            level: 4,
            identity_level: 'vneid',
          },
        ],
      });
      assert.ok(
        requestsMd.includes(
          'Canonical URL: https://rate.vn/requests?sort=answered&category=smartphones'
        )
      );
      assert.ok(requestsMd.includes('Sony Xperia 1 VI Camera Test'));
      assert.ok(requestsMd.includes('★ 4.5/5'));
      assert.match(
        requestsMd,
        /\| \[Minh Tech\]\(https:\/\/rate\.vn\/reviewers\/minh-tech\) \|/
      );
      assert.equal(requestsMd.includes('javascript:alert'), false);
      assert.equal(
        /(?:\/\s?10(?:\.0)?\b|out of 10|thang 10)/i.test(requestsMd),
        false
      );
      assert.equal(/[\u2013\u2014]/.test(requestsMd), false);

      // renderRequestsMarkdown primary-read outage vs healthy empty feed (DOS/Rate#4897)
      const outageRequestsMd = renderRequestsMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        sort: 'hot',
        totalOpenCount: 0,
        schemaReady: true,
        degraded: true,
        primaryReadFailed: true,
        requests: [],
        topRespondents: [],
      });
      assert.ok(
        outageRequestsMd.includes(
          'Review requests feed is currently unavailable. Please check back shortly.'
        )
      );
      assert.equal(
        outageRequestsMd.includes(
          'No matching community review requests found.'
        ),
        false
      );

      const healthyEmptyRequestsMd = renderRequestsMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        sort: 'hot',
        totalOpenCount: 0,
        schemaReady: true,
        degraded: false,
        primaryReadFailed: false,
        requests: [],
        topRespondents: [],
      });
      assert.ok(
        healthyEmptyRequestsMd.includes(
          'No matching community review requests found.'
        )
      );
      assert.equal(
        healthyEmptyRequestsMd.includes(
          'Review requests feed is currently unavailable'
        ),
        false
      );

      // renderReviewerProfileMarkdown happy path (expert + member reviews strictly 5-star)
      const reviewerMd = renderReviewerProfileMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        canonicalPath: '/reviewers/dxomark-lab',
        profile: {
          id: 'rev-prof-1',
          slug: 'dxomark-lab',
          displayName: 'DXOMARK Lab',
          avatarUrl: null,
          bio: 'Independent camera and audio lab evaluations.',
          profileKind: 'verified_expert',
          identityLevel: 3,
          identityLevelKey: 'vneid',
          trustXp: 4200,
          level: 7,
          rankTier: 'diamond',
          rankProgress: {
            tier: 'diamond',
            nextTier: null,
            level: 7,
            nextLevel: null,
            trustXp: 4200,
            currentThreshold: 3000,
            nextThreshold: null,
            xpToNext: 0,
            percentage: 100,
          },
          reviewWeightVerified: 2.5,
          reviewWeightStandard: 1.5,
          createdAt: '2026-01-10T00:00:00.000Z',
          memberStats: {
            realReviews: 24,
            verifiedOrders: 18,
            helpfulVotes: 310,
            extensionPrices: 15,
          },
          xpBreakdown: {
            verifiedReviews: 2400,
            extensionPrices: 300,
            helpfulVotes: 1500,
            spamReports: 0,
          },
          achievements: [
            {
              code: 'top-lab',
              title: 'Verified Lab',
              icon: 'shield',
              xpBonus: 500,
              unlocked: true,
              unlockedAt: '2026-05-01T00:00:00.000Z',
              unlockHint: null,
            },
            {
              code: 'locked-badge',
              title: 'Secret Locked Badge',
              icon: 'lock',
              xpBonus: 100,
              unlocked: false,
              unlockedAt: null,
              unlockHint: 'Keep going',
            },
          ],
          recentReviews: [
            {
              id: 'mrev-1',
              targetTitle: 'iPhone 16 Pro Max 256GB',
              targetHref: '/smartphones/apple-iphone-16-pro-max-256gb',
              rating5: 4.8,
              body: 'Excellent sustained video stabilization and battery life.',
              pros: ['Great camera'],
              cons: ['Heavy'],
              verifiedPurchase: true,
              verifiedLabel: 'Shopee Verified',
              weightMultiplier: 2.5,
              helpfulCount: 42,
              superUpvoteCount: 5,
              createdAt: '2026-11-12T00:00:00.000Z',
            },
          ],
          expertSource: {
            id: 'src-1',
            slug: 'dxomark-lab',
            name: 'DXOMARK Lab',
            domain: 'dxomark.com',
            sourceKind: 'lab_benchmark',
            citationCount: 85,
            labWeightMultiplier: 1.5,
            categoryCount: 4,
          },
          recentExpertScores: [
            {
              id: 'es-1',
              targetTitle: 'iPhone 16 Pro Max 256GB',
              targetHref: '/smartphones/apple-iphone-16-pro-max-256gb',
              sourceUrl:
                'https://www.dxomark.com/apple-iphone-16-pro-max-camera-test/',
              sourceDomain: 'dxomark.com',
              score10: 8.6,
              testedVariantNote: 'Global 256GB firmware 18.1',
              publishedAt: '2026-10-02T00:00:00.000Z',
            },
          ],
        },
      });
      assert.ok(
        reviewerMd.includes(
          'Canonical URL: https://rate.vn/reviewers/dxomark-lab'
        )
      );
      assert.ok(reviewerMd.includes('Verified Expert'));
      assert.ok(reviewerMd.includes('Verified Lab'));
      assert.equal(reviewerMd.includes('Secret Locked Badge'), false);
      assert.ok(reviewerMd.includes('★ 4.8/5'));
      assert.ok(
        reviewerMd.includes('★ 4.3/5'),
        'expert score 8.6 must render strictly on 5-star scale as ★ 4.3/5'
      );
      assert.equal(reviewerMd.includes('8.6'), false);
      assert.equal(
        /(?:\/\s?10(?:\.0)?\b|out of 10|thang 10)/i.test(reviewerMd),
        false
      );
      assert.equal(/[\u2013\u2014]/.test(reviewerMd), false);

      // Route-level test for GET /api/v1/rate/markdown?path=/requests and /reviewers/{slug}
      const prevRequestsFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const urlStr =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (urlStr.includes('/rest/v1/review_requests')) {
          return new Response(
            JSON.stringify([
              {
                id: '11111111-1111-4111-8111-111111111111',
                requester_profile_id: null,
                item_id: null,
                requested_title: 'Xiaomi 15 Ultra Thermal Test',
                source_url: 'https://cellphones.com.vn/xiaomi-15-ultra.html',
                category_slug: 'smartphones',
                question_note: 'Does it throttle outdoors?',
                bounty_rate: 200,
                watcher_count: 14,
                status: 'open',
                fulfilled_review_id: null,
                created_at: FIXED_OBSERVED_AT,
              },
            ]),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'content-range': '0-0/1',
              },
            }
          );
        }
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;
      try {
        const reqRouteRes = await getMarkdownRoute(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/requests&sort=bounty&category=smartphones&locale=en',
            { headers: { 'x-forwarded-for': '198.51.100.85' } }
          )
        );
        assert.equal(reqRouteRes.status, 200);
        assert.equal(
          reqRouteRes.headers.get('content-type'),
          'text/markdown; charset=utf-8'
        );
        const reqRouteBody = await reqRouteRes.text();
        assert.ok(reqRouteBody.includes('Xiaomi 15 Ultra Thermal Test'));
        assert.ok(reqRouteBody.includes('Active Sort: bounty'));
        assert.ok(reqRouteBody.includes('Category Filter: smartphones'));

        const missingReviewerRouteRes = await getMarkdownRoute(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/reviewers/nonexistent-reviewer&locale=en',
            { headers: { 'x-forwarded-for': '198.51.100.86' } }
          )
        );
        assert.equal(missingReviewerRouteRes.status, 404);
        assert.equal(
          missingReviewerRouteRes.headers.get('content-type'),
          'text/markdown; charset=utf-8'
        );

        // Disallowed token ?category=null must be ignored consistently by proxy and route
        const nullCatProxyRes = await localeProxy(
          new NextRequest('https://rate.vn/requests?category=null&sort=hot', {
            headers: {
              host: 'rate.vn',
              'x-forwarded-proto': 'https',
              accept: 'text/markdown',
            },
          })
        );
        const nullCatRewrite = new URL(
          nullCatProxyRes.headers.get('x-middleware-rewrite')!
        );
        assert.equal(nullCatRewrite.searchParams.get('category'), null);
        const nullCatRouteRes = await getMarkdownRoute(
          new NextRequest(
            'https://rate.vn/api/v1/rate/markdown?path=/requests&category=null&locale=en',
            { headers: { 'x-forwarded-for': '198.51.100.87' } }
          )
        );
        assert.equal(nullCatRouteRes.status, 200);
        const nullCatRouteBody = await nullCatRouteRes.text();
        assert.ok(
          nullCatRouteBody.includes('Xiaomi 15 Ultra Thermal Test'),
          'disallowed category=null must not empty the /requests feed'
        );
        assert.equal(nullCatRouteBody.includes('Category Filter:'), false);
      } finally {
        globalThis.fetch = prevRequestsFetch;
      }

      // Hostile-input hardening for renderReviewerProfileMarkdown (table/link injection, javascript: URL, throwing getters)
      const hostileExpertScores: unknown[] = [];
      hostileExpertScores[0] = {
        id: 'es-hostile',
        targetTitle: 'Flagship Phone',
        targetHref: '/smartphones/x|injected|cell',
        sourceUrl: 'javascript:alert(1)',
        sourceDomain: 'evil.test',
        score10: 9.0,
        testedVariantNote: 'Normal note',
        publishedAt: '2026-10-01 | [phish](https://evil.test)',
      };
      Object.defineProperty(hostileExpertScores, 1, {
        enumerable: true,
        get() {
          throw new Error('boom-expert-score');
        },
      });
      const hostileReviewerMd = renderReviewerProfileMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        profile: {
          id: 'rev-hostile',
          slug: 'hostile-lab',
          displayName: 'Hostile Lab',
          avatarUrl: null,
          bio: null,
          profileKind: 'external_expert',
          identityLevel: 0,
          identityLevelKey: 'unverified',
          trustXp: 100,
          level: 1,
          rankTier: 'bronze',
          rankProgress: {
            tier: 'bronze',
            nextTier: 'silver',
            level: 1,
            nextLevel: 2,
            trustXp: 100,
            currentThreshold: 0,
            nextThreshold: 200,
            xpToNext: 100,
            percentage: 50,
          },
          reviewWeightVerified: 1,
          reviewWeightStandard: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          memberStats: {
            realReviews: 0,
            verifiedOrders: 0,
            helpfulVotes: 0,
            extensionPrices: 0,
          },
          xpBreakdown: {
            verifiedReviews: 0,
            extensionPrices: 0,
            helpfulVotes: 0,
            spamReports: 0,
          },
          achievements: [],
          recentReviews: [],
          expertSource: null,
          recentExpertScores: hostileExpertScores as never,
        },
      });
      assert.ok(hostileReviewerMd.includes('★ 4.5/5'));
      assert.equal(hostileReviewerMd.includes('x|injected|cell'), false);
      assert.equal(hostileReviewerMd.includes('javascript:alert'), false);
      assert.equal(
        hostileReviewerMd.includes('| [phish](https://evil.test) |'),
        false,
        'unescaped pipe/link in publishedAt must be escaped'
      );
    } finally {
      globalThis.fetch = outerMockFetch;
    }
  } finally {
    globalThis.fetch = prevFetch;
  }

  // Issue #6388: preserve valid 501-1000 char officialLookupUrl on product Markdown view
  // while keeping the 500-char default for other safeMarkdownExternalUrl callers.
  {
    const baseLookup = 'https://registry.example.gov.vn/certs?q=';
    const makeUrlOfLength = (len: number): string =>
      `${baseLookup}${'a'.repeat(len - baseLookup.length)}`;
    const url500 = makeUrlOfLength(500);
    const url501 = makeUrlOfLength(501);
    const url750 = makeUrlOfLength(750);
    const url1000 = makeUrlOfLength(1000);
    const url1001 = makeUrlOfLength(1001);

    assert.equal(safeMarkdownExternalUrl(url500), url500);
    assert.equal(
      safeMarkdownExternalUrl(url501),
      null,
      'default safeMarkdownExternalUrl maxLen must stay 500'
    );

    const makeCertOriginProfile = (
      officialLookupUrl: string | null
    ): ProductOriginProfile => ({
      identifiers: [],
      certifications: [
        {
          id: 'cert-6388',
          masterProductId: 'prod-6388',
          itemId: null,
          certType: 'vn_cr_ict',
          certNumber: 'CR-6388-2026',
          issuingAuthority: 'MIC Vietnam',
          holderName: null,
          holderBusinessId: null,
          issuedAt: null,
          expiresAt: null,
          vietnameseSubLabelRequired: false,
          officialLookupUrl,
          verificationStatus: 'authority_matched',
          provenance: 'regulatory_registry',
          notes: null,
        },
      ],
      originProfile: null,
      attestation: null,
      schemaReady: true,
    });

    const renderCertMd = (officialLookupUrl: string | null): string =>
      renderProductMarkdown({
        locale: 'en',
        observedAt: FIXED_OBSERVED_AT,
        canonicalPath: '/smartphones/lookup-url-test-phone',
        product: makeProduct({
          id: 'prod-6388',
          slug: 'lookup-url-test-phone',
          name: 'Lookup URL Test Phone',
        }),
        categorySlug: 'smartphones',
        offers: [],
        originProfile: makeCertOriginProfile(officialLookupUrl),
      });

    for (const validUrl of [url750, url1000]) {
      const md = renderCertMd(validUrl);
      assertCleanMarkdown(
        md,
        `renderProductMarkdown cert URL len=${validUrl.length}`
      );
      assert.ok(
        md.includes(`[Official Lookup](${validUrl})`),
        `expected intact [Official Lookup] for len=${validUrl.length}`
      );
    }

    const droppedLookupUrls = [
      url1001,
      'http://127.0.0.1/certs/lookup',
      'https://10.0.0.1/certs/lookup',
      'https://192.168.1.10/certs/lookup',
      'https://172.16.0.5/certs/lookup',
      'https://user:pass@registry.example.gov.vn/certs/lookup',
      'https://registry.example.gov.vn/certs/lookup?a=1)[x](https://evil.test',
      'https://registry.example.gov.vn/certs/lookup~~strike',
      'javascript:alert(1)',
    ];
    for (const badUrl of droppedLookupUrls) {
      const md = renderCertMd(badUrl);
      assertCleanMarkdown(md, `renderProductMarkdown dropped cert URL`);
      assert.equal(
        md.includes('[Official Lookup]('),
        false,
        `expected [Official Lookup] to be dropped for ${badUrl.slice(0, 48)}`
      );
    }
  }

  console.warn(
    '  ✅ markdown-view & /api/v1/rate/markdown suite passed (#2688)'
  );
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
