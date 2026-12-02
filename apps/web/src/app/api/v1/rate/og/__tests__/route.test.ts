import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import sharp from 'sharp';
import {
  OG_TRUTH_CARD_HEIGHT,
  OG_TRUTH_CARD_WIDTH,
  SOCIAL_TRUTH_CARD_HEIGHT,
  SOCIAL_TRUTH_CARD_WIDTH,
} from '@/lib/seo';
import {
  buildOgTruthCardElement,
  renderOgTruthCardPng,
  resolveOgEntityType,
  resolveOgOrganizationCategoryLabel,
  type ProductTruthCardData,
  type VersusTruthCardData,
} from '@/lib/og-truth-card';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

type StubRow = Record<string, unknown> & { id: string; slug: string };

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let stubMasters: StubRow[] = [];
let stubCategories: Array<{ id: string; slug: string }> = [];
const unexpectedExternalUrls: string[] = [];
let merchantOffersFetches = 0;

function jsonRes(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseSlugFilter(slugFilter: string | null): string[] | null {
  if (!slugFilter) return null;
  if (slugFilter.startsWith('eq.')) {
    return [slugFilter.slice(3)];
  }
  if (slugFilter.startsWith('in.(') && slugFilter.endsWith(')')) {
    return slugFilter
      .slice(4, -1)
      .split(',')
      .map((token) => token.replace(/^"|"$/g, ''));
  }
  return null;
}

const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const rawUrl =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  if (rawUrl.startsWith('data:')) {
    return originalFetch(input, init);
  }
  const parsed = new URL(rawUrl);
  if (parsed.origin !== 'https://stub.supabase.test') {
    unexpectedExternalUrls.push(rawUrl);
    throw new Error(`Unexpected external fetch during OG test: ${rawUrl}`);
  }
  if (parsed.pathname === '/rest/v1/master_products') {
    const wanted = parseSlugFilter(parsed.searchParams.get('slug'));
    return jsonRes(
      wanted
        ? stubMasters.filter((row) => wanted.includes(row.slug))
        : stubMasters
    );
  }
  if (parsed.pathname === '/rest/v1/categories') {
    return jsonRes(stubCategories);
  }
  if (
    parsed.pathname === '/rest/v1/v_products_with_merchant_trust' ||
    parsed.pathname === '/rest/v1/products'
  ) {
    merchantOffersFetches += 1;
  }
  return jsonRes([]);
}) as typeof fetch;

let seq = 0;
function makeMasterRow(
  overrides: Partial<StubRow> & {
    slug: string;
    name: string;
    brand: string;
  }
): StubRow {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    model: overrides.name,
    status: 'published',
    category_id: null,
    entity_type: 'product',
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    expert_rating: 8.8,
    total_reviews: 40,
    authentic_review_count: 36,
    min_price: 10_000_000,
    max_price: 12_000_000,
    merchant_count: 4,
    criteria_scores: {},
    expert_criteria_scores: {},
    metadata: { category_slug: 'smartphones' },
    specifications: {},
    key_specs: {},
    thumbnail: null,
    images: [],
    ...overrides,
  };
}

function assertHtmlExcludesAll(
  html: string,
  forbidden: readonly string[],
  context: string
) {
  const lower = html.toLowerCase();
  for (const token of forbidden) {
    assert.equal(
      lower.includes(token.toLowerCase()),
      false,
      `${context} must not contain "${token}", got: ${html}`
    );
  }
}

const FORBIDDEN_ORG_RETAIL_TOKENS = [
  '0/22',
  '22 chuỗi',
  '22 retail',
  '22 obchody',
  '22 obchodů',
  'nơi bán',
  'còn hàng',
  'out of stock',
  'vyprodáno',
  'bẫy nâng giá',
  'inflated list-price',
  'umělou původní cenou',
  '0/22 sàn',
  '0/22 stores',
  '/10',
];

async function assertPngRendersCleanly(
  card: ProductTruthCardData | VersusTruthCardData,
  label: string
) {
  for (const locale of ['vi', 'en', 'cs'] as const) {
    for (const format of ['og', 'social'] as const) {
      const expectedWidth =
        format === 'social' ? SOCIAL_TRUTH_CARD_WIDTH : OG_TRUTH_CARD_WIDTH;
      const expectedHeight =
        format === 'social' ? SOCIAL_TRUTH_CARD_HEIGHT : OG_TRUTH_CARD_HEIGHT;
      const bytes = Buffer.from(
        await renderOgTruthCardPng(card, format, locale)
      );
      assert.ok(
        bytes.subarray(0, 8).equals(PNG_MAGIC),
        `${label} (${locale}/${format}) must emit valid PNG bytes`
      );
      assert.ok(bytes.length > 5_000, `${label} PNG must be non-trivial`);
      const meta = await sharp(bytes).metadata();
      assert.equal(meta.format, 'png');
      assert.equal(meta.width, expectedWidth);
      assert.equal(meta.height, expectedHeight);
    }
  }
}

async function main() {
  console.warn('🧪 OG truth cards v7/v8 criteria & entity types suite');

  const { GET, defaultResolveProductTruthCard, defaultResolveVersusTruthCard } =
    await import('../route');

  // 1. resolveOgEntityType classifies explicit entityType & category fallback.
  assert.equal(
    resolveOgEntityType(undefined, '/real-estate-developers'),
    'organization'
  );
  assert.equal(
    resolveOgEntityType('product', '/real-estate-contractors'),
    'organization'
  );
  assert.equal(
    resolveOgEntityType('organization', '/custom-org'),
    'organization'
  );
  assert.equal(resolveOgEntityType(undefined, '/chains'), 'organization');
  assert.equal(
    resolveOgOrganizationCategoryLabel('/chains', 'vi'),
    'Chuỗi thương hiệu'
  );
  assert.equal(
    resolveOgOrganizationCategoryLabel('/chains', 'en'),
    'Chain brand'
  );
  assert.equal(
    resolveOgOrganizationCategoryLabel('/chains', 'cs'),
    'Značkový řetězec'
  );
  assert.equal(resolveOgEntityType(undefined, '/banks'), 'organization');
  assert.equal(resolveOgOrganizationCategoryLabel('/banks', 'vi'), 'Ngân hàng');
  assert.equal(resolveOgOrganizationCategoryLabel('/banks', 'en'), 'Bank');
  assert.equal(resolveOgOrganizationCategoryLabel('/banks', 'cs'), 'Banka');
  assert.equal(
    resolveOgEntityType(undefined, '/real-estate-projects'),
    'place'
  );
  assert.equal(resolveOgEntityType(undefined, '/restaurants'), 'place');
  assert.equal(resolveOgEntityType(undefined, '/bank-savings'), 'service');
  assert.equal(resolveOgEntityType(undefined, '/vps-hosting'), 'service');
  assert.equal(resolveOgEntityType(undefined, '/monitors'), 'product');

  // 2. Monitors (v7, 6 criteria) resolved via category_id -> categorySlugById.
  const monitorsCatId = 'cat-monitors-uuid';
  const monitorA = makeMasterRow({
    slug: 'lg-27gr95qe',
    name: 'LG UltraGear 27GR95QE',
    brand: 'LG',
    category_id: monitorsCatId,
    metadata: {},
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    min_price: 18_990_000,
    max_price: 20_990_000,
    merchant_count: 5,
    criteria_scores: {
      color: { score: 4.9, writers: 10 },
      response_time: { score: 4.2, writers: 10 },
      brightness: { score: 4.6, writers: 10 },
      design: { score: 4.7, writers: 10 },
      connectivity: { score: 4.5, writers: 10 },
      value: { score: 4.4, writers: 10 },
    },
  });
  const monitorB = makeMasterRow({
    slug: 'dell-u2723qe',
    name: 'Dell UltraSharp U2723QE',
    brand: 'Dell',
    category_id: monitorsCatId,
    metadata: {},
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    min_price: 12_990_000,
    max_price: 14_490_000,
    merchant_count: 6,
    criteria_scores: {
      color: { score: 4.5, writers: 10 },
      response_time: { score: 4.7, writers: 10 },
      brightness: { score: 4.2, writers: 10 },
      design: { score: 4.3, writers: 10 },
      connectivity: { score: 4.2, writers: 10 },
      value: { score: 4.1, writers: 10 },
    },
  });

  // 3. TVs (v7, 7 criteria: display, sound, gaming, software, design, connectivity, value).
  const tvA = makeMasterRow({
    slug: 'lg-c4-oled',
    name: 'LG OLED C4 55 inch',
    brand: 'LG',
    metadata: { category_slug: 'tvs' },
    rating_score: 4.8,
    user_rating_weighted: 4.8,
    criteria_scores: {
      display: { score: 4.9, writers: 8 },
      sound: { score: 4.1, writers: 8 },
      gaming: { score: 4.8, writers: 8 },
      software: { score: 4.6, writers: 8 },
      design: { score: 4.7, writers: 8 },
      connectivity: { score: 4.6, writers: 8 },
      value: { score: 4.2, writers: 8 },
    },
  });
  const tvB = makeMasterRow({
    slug: 'sony-bravia-8',
    name: 'Sony Bravia 8 55 inch',
    brand: 'Sony',
    metadata: { category_slug: 'tvs' },
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    criteria_scores: {
      display: { score: 4.7, writers: 8 },
      sound: { score: 4.7, writers: 8 },
      gaming: { score: 4.4, writers: 8 },
      software: { score: 4.5, writers: 8 },
      design: { score: 4.5, writers: 8 },
      connectivity: { score: 4.3, writers: 8 },
      value: { score: 4.4, writers: 8 },
    },
  });

  // 4. Air conditioners (v8 appliance, 6 criteria: cooling, energy_efficiency, noise, ease_of_use, features, value).
  const acA = makeMasterRow({
    slug: 'daikin-ftkz25',
    name: 'Daikin Inverter FTKZ25',
    brand: 'Daikin',
    metadata: { category_slug: 'air-conditioners' },
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    criteria_scores: {
      cooling: { score: 4.8, writers: 6 },
      energy_efficiency: { score: 4.7, writers: 6 },
      noise: { score: 4.6, writers: 6 },
      ease_of_use: { score: 4.5, writers: 6 },
      features: { score: 4.6, writers: 6 },
      value: { score: 4.1, writers: 6 },
    },
  });
  const acB = makeMasterRow({
    slug: 'panasonic-xu9zkh',
    name: 'Panasonic XU9ZKH',
    brand: 'Panasonic',
    metadata: { category_slug: 'air-conditioners' },
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    criteria_scores: {
      cooling: { score: 4.5, writers: 6 },
      energy_efficiency: { score: 4.4, writers: 6 },
      noise: { score: 4.6, writers: 6 },
      ease_of_use: { score: 4.8, writers: 6 },
      features: { score: 4.3, writers: 6 },
      value: { score: 4.5, writers: 6 },
    },
  });

  // 5. Real-estate developers (v8 organization, 5 criteria).
  const devA = makeMasterRow({
    slug: 'masterise-homes',
    name: 'Masterise Homes',
    brand: 'Masterise Homes',
    entity_type: 'organization',
    metadata: { category_slug: 'real-estate-developers' },
    rating_score: 4.4,
    user_rating_weighted: 4.4,
    expert_rating: 8.6,
    total_reviews: 45,
    authentic_review_count: 38,
    min_price: 999_000,
    max_price: 999_000,
    merchant_count: 2,
    criteria_scores: {
      legal_track_record: { score: 4.2, writers: 8 },
      delivery_timeliness: { score: 4.6, writers: 8 },
      handover_quality: { score: 4.5, writers: 8 },
      transparency: { score: 4.1, writers: 8 },
      after_sales: { score: 4.0, writers: 8 },
    },
  });
  const devB = makeMasterRow({
    slug: 'vinhomes-corp',
    name: 'Vinhomes',
    brand: 'Vinhomes',
    entity_type: 'organization',
    metadata: { category_slug: 'real-estate-developers' },
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    expert_rating: 9.0,
    total_reviews: 120,
    authentic_review_count: 105,
    min_price: 0,
    max_price: 0,
    merchant_count: 0,
    criteria_scores: {
      legal_track_record: { score: 4.8, writers: 12 },
      delivery_timeliness: { score: 4.5, writers: 12 },
      handover_quality: { score: 4.7, writers: 12 },
      transparency: { score: 4.4, writers: 12 },
      after_sales: { score: 4.5, writers: 12 },
    },
  });

  // 6. Real-estate projects (v8 place, unpriced, 6 criteria) & Bank savings (v8 service, PCT, 5 criteria).
  const projectA = makeMasterRow({
    slug: 'vinhomes-grand-park',
    name: 'Vinhomes Grand Park',
    brand: 'Vinhomes',
    entity_type: 'place',
    metadata: { category_slug: 'real-estate-projects' },
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    min_price: 0,
    max_price: 0,
    merchant_count: 0,
    criteria_scores: {
      build_quality: { score: 4.7, writers: 6 },
      location: { score: 4.6, writers: 6 },
      legal_progress: { score: 4.7, writers: 6 },
      amenities: { score: 4.6, writers: 6 },
      management_ops: { score: 4.5, writers: 6 },
      value: { score: 4.2, writers: 6 },
    },
  });
  const projectB = makeMasterRow({
    slug: 'the-global-city',
    name: 'The Global City',
    brand: 'Masterise Homes',
    entity_type: 'place',
    metadata: { category_slug: 'real-estate-projects' },
    rating_score: 4.4,
    user_rating_weighted: 4.4,
    min_price: 0,
    max_price: 0,
    merchant_count: 0,
    criteria_scores: {
      build_quality: { score: 4.4, writers: 6 },
      location: { score: 4.8, writers: 6 },
      legal_progress: { score: 4.4, writers: 6 },
      amenities: { score: 4.3, writers: 6 },
      management_ops: { score: 4.3, writers: 6 },
      value: { score: 4.2, writers: 6 },
    },
  });
  const bankA = makeMasterRow({
    slug: 'vietcombank-12m',
    name: 'Vietcombank Online 12M',
    brand: 'Vietcombank',
    entity_type: 'service',
    metadata: { category_slug: 'bank-savings', currency: 'PCT' },
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    min_price: 4.85,
    max_price: 5.4,
    merchant_count: 2,
    criteria_scores: {
      interest_rate: { score: 4.2, writers: 5 },
      price: { score: 4.7, writers: 5 },
      ease_of_use: { score: 4.8, writers: 5 },
      service_quality: { score: 4.9, writers: 5 },
      safety: { score: 4.9, writers: 5 },
    },
  });
  const bankB = makeMasterRow({
    slug: 'tpbank-12m',
    name: 'TPBank Savy 12M',
    brand: 'TPBank',
    entity_type: 'service',
    metadata: { category_slug: 'bank-savings', currency: 'PCT' },
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    min_price: 5.2,
    max_price: 5.6,
    merchant_count: 2,
    criteria_scores: {
      interest_rate: { score: 4.8, writers: 5 },
      price: { score: 4.5, writers: 5 },
      ease_of_use: { score: 4.9, writers: 5 },
      service_quality: { score: 4.4, writers: 5 },
      safety: { score: 4.6, writers: 5 },
    },
  });
  const vpsUnpriced = makeMasterRow({
    slug: 'vietnix-vps-pro',
    name: 'Vietnix VPS NVMe Pro',
    brand: 'Vietnix',
    entity_type: 'service',
    metadata: { category_slug: 'vps-hosting' },
    rating_score: 4.7,
    user_rating_weighted: 4.7,
    min_price: 0,
    max_price: 0,
    merchant_count: 0,
  });
  const chainA = makeMasterRow({
    slug: 'highlands-coffee',
    name: 'Highlands Coffee',
    brand: 'Highlands Coffee',
    entity_type: 'organization',
    metadata: { category_slug: 'chains' },
    rating_score: 4.3,
    user_rating_weighted: 4.3,
    expert_rating: 8.4,
    total_reviews: 95,
    authentic_review_count: 82,
    min_price: 0,
    max_price: 0,
    merchant_count: 0,
    criteria_scores: {
      consistency: { score: 4.4, writers: 10 },
      service_quality: { score: 4.3, writers: 10 },
      convenience: { score: 4.7, writers: 10 },
      value: { score: 4.1, writers: 10 },
    },
  });

  const bankOrgA = makeMasterRow({
    slug: 'vietcombank',
    name: 'Vietcombank',
    brand: 'Vietcombank',
    entity_type: 'organization',
    metadata: { category_slug: 'banks' },
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    expert_rating: 8.8,
    total_reviews: 120,
    authentic_review_count: 105,
    min_price: 0,
    max_price: 0,
    merchant_count: 0,
    criteria_scores: {
      safety: { score: 4.8, writers: 12 },
      digital_experience: { score: 4.5, writers: 12 },
      fees_transparency: { score: 4.2, writers: 12 },
      service_quality: { score: 4.3, writers: 12 },
      product_ecosystem: { score: 4.7, writers: 12 },
    },
  });

  const pricedRestaurant = makeMasterRow({
    slug: 'pho-thin-lo-duc',
    name: 'Pho Thin Lo Duc',
    brand: 'Pho Thin',
    entity_type: 'place',
    metadata: { category_slug: 'restaurants' },
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    min_price: 250_000,
    max_price: 500_000,
    merchant_count: 3,
  });

  stubCategories = [{ id: monitorsCatId, slug: 'monitors' }];
  stubMasters = [
    monitorA,
    monitorB,
    tvA,
    tvB,
    acA,
    acB,
    devA,
    devB,
    projectA,
    projectB,
    bankA,
    bankB,
    vpsUnpriced,
    chainA,
    bankOrgA,
    pricedRestaurant,
  ];

  // Canonical order: dell-u2723qe (A) vs lg-27gr95qe (B) -> Dell wins 1 (response_time), LG wins 5.
  const monVersus = await defaultResolveVersusTruthCard(
    ['lg-27gr95qe', 'dell-u2723qe'],
    'en'
  );
  assert.ok(monVersus);
  assert.equal(monVersus.itemA.slug, 'dell-u2723qe');
  assert.equal(monVersus.itemB.slug, 'lg-27gr95qe');
  assert.equal(monVersus.itemA.criterionWins, 1);
  assert.equal(monVersus.itemB.criterionWins, 5);
  assert.equal(monVersus.itemA.entityType, 'product');
  assert.equal(monVersus.winnerSide, 'B');

  // TVs: lg-c4-oled (A) vs sony-bravia-8 (B) -> LG wins 5 (display, gaming, software, design, connectivity), Sony wins 2 (sound, value).
  const tvVersus = await defaultResolveVersusTruthCard(
    ['lg-c4-oled', 'sony-bravia-8'],
    'vi'
  );
  assert.ok(tvVersus);
  assert.equal(tvVersus.itemA.criterionWins, 5);
  assert.equal(tvVersus.itemB.criterionWins, 2);

  // Air conditioners (v8): daikin-ftkz25 (A) vs panasonic-xu9zkh (B) -> Daikin wins 3, Panasonic wins 2 (noise tied at 4.6).
  const acVersus = await defaultResolveVersusTruthCard(
    ['daikin-ftkz25', 'panasonic-xu9zkh'],
    'vi'
  );
  assert.ok(acVersus);
  assert.equal(acVersus.itemA.criterionWins, 3);
  assert.equal(acVersus.itemB.criterionWins, 2);

  // Bank savings (v8 service, PCT): tpbank-12m (A) vs vietcombank-12m (B) -> TPBank wins 2, Vietcombank wins 3.
  const bankVersus = await defaultResolveVersusTruthCard(
    ['vietcombank-12m', 'tpbank-12m'],
    'en'
  );
  assert.ok(bankVersus);
  assert.equal(bankVersus.itemA.entityType, 'service');
  assert.equal(bankVersus.itemA.currency, 'PCT');
  assert.equal(bankVersus.itemA.criterionWins, 2);
  assert.equal(bankVersus.itemB.criterionWins, 3);

  // Real-estate projects (v8 place, unpriced): the-global-city (A) vs vinhomes-grand-park (B) -> A wins 1 (location), B wins 4 (value tied at 4.2).
  const projectVersus = await defaultResolveVersusTruthCard(
    ['vinhomes-grand-park', 'the-global-city'],
    'cs'
  );
  assert.ok(projectVersus);
  assert.equal(projectVersus.itemA.entityType, 'place');
  assert.equal(projectVersus.itemB.entityType, 'place');
  assert.equal(projectVersus.itemA.criterionWins, 1);
  assert.equal(projectVersus.itemB.criterionWins, 4);

  // Real-estate developers (v8 organization): masterise-homes (A) vs vinhomes-corp (B) -> A wins 1, B wins 4, retail prices suppressed.
  const devVersus = await defaultResolveVersusTruthCard(
    ['vinhomes-corp', 'masterise-homes'],
    'vi'
  );
  assert.ok(devVersus);
  assert.equal(devVersus.itemA.slug, 'masterise-homes');
  assert.equal(devVersus.itemB.slug, 'vinhomes-corp');
  assert.equal(devVersus.itemA.entityType, 'organization');
  assert.equal(devVersus.itemB.entityType, 'organization');
  assert.equal(devVersus.itemA.minPriceVnd, 0);
  assert.equal(devVersus.itemA.sellerCount, 0);
  assert.equal(devVersus.itemA.authenticReviews, 38);
  assert.equal(devVersus.itemB.authenticReviews, 105);
  assert.equal(devVersus.itemA.criterionWins, 1);
  assert.equal(devVersus.itemB.criterionWins, 4);

  // Product truth card resolution for organization & unpriced place/service.
  const devProductCard = await defaultResolveProductTruthCard(
    'masterise-homes',
    null,
    'vi'
  );
  assert.ok(devProductCard);
  assert.equal(devProductCard.entityType, 'organization');
  assert.equal(devProductCard.minPriceVnd, 0);
  assert.equal(devProductCard.maxPriceVnd, 0);
  assert.equal(devProductCard.sellerCount, 0);
  assert.equal(devProductCard.hasFakeSaleTrap, false);

  const projectProductCard = await defaultResolveProductTruthCard(
    'vinhomes-grand-park',
    null,
    'en'
  );
  assert.ok(projectProductCard);
  assert.equal(projectProductCard.entityType, 'place');
  assert.equal(projectProductCard.minPriceVnd, 0);

  const vpsProductCard = await defaultResolveProductTruthCard(
    'vietnix-vps-pro',
    null,
    'cs'
  );
  assert.ok(vpsProductCard);
  assert.equal(vpsProductCard.entityType, 'service');
  assert.equal(vpsProductCard.minPriceVnd, 0);

  const chainProductCard = await defaultResolveProductTruthCard(
    'highlands-coffee',
    null,
    'vi'
  );
  assert.ok(chainProductCard);
  assert.equal(chainProductCard.entityType, 'organization');
  assert.equal(chainProductCard.minPriceVnd, 0);
  assert.equal(chainProductCard.sellerCount, 0);

  const bankOrgProductCard = await defaultResolveProductTruthCard(
    'vietcombank',
    null,
    'vi'
  );
  assert.ok(bankOrgProductCard);
  assert.equal(bankOrgProductCard.entityType, 'organization');
  assert.equal(bankOrgProductCard.categoryPath, '/banks');
  assert.equal(bankOrgProductCard.minPriceVnd, 0);
  assert.equal(bankOrgProductCard.sellerCount, 0);

  // Non-retail org and place entities must skip merchant_offers queries and zero out retail fields (#2191).
  merchantOffersFetches = 0;
  const pricedPlaceCard = await defaultResolveProductTruthCard(
    'pho-thin-lo-duc',
    null,
    'vi'
  );
  assert.ok(pricedPlaceCard);
  assert.equal(pricedPlaceCard.entityType, 'place');
  assert.equal(pricedPlaceCard.minPriceVnd, 0);
  assert.equal(pricedPlaceCard.maxPriceVnd, 0);
  assert.equal(pricedPlaceCard.sellerCount, 0);
  assert.equal(pricedPlaceCard.radarKind, 'verified');
  assert.equal(pricedPlaceCard.savingsPct, 0);
  assert.equal(pricedPlaceCard.fakeMarkupPct, 0);
  assert.equal(pricedPlaceCard.hasFakeSaleTrap, false);
  assert.equal(
    merchantOffersFetches,
    0,
    'place OG truth card must skip merchant_offers query (#2191)'
  );

  merchantOffersFetches = 0;
  const orgSkipOffersCard = await defaultResolveProductTruthCard(
    'vinhomes-corp',
    null,
    'vi'
  );
  assert.ok(orgSkipOffersCard);
  assert.equal(orgSkipOffersCard.entityType, 'organization');
  assert.equal(orgSkipOffersCard.minPriceVnd, 0);
  assert.equal(orgSkipOffersCard.sellerCount, 0);
  assert.equal(orgSkipOffersCard.radarKind, 'verified');
  assert.equal(
    merchantOffersFetches,
    0,
    'organization OG truth card must skip merchant_offers query (#2191)'
  );

  merchantOffersFetches = 0;
  const retailProductCard = await defaultResolveProductTruthCard(
    'lg-27gr95qe',
    null,
    'en'
  );
  assert.ok(retailProductCard);
  assert.equal(retailProductCard.entityType, 'product');
  assert.ok(
    merchantOffersFetches > 0,
    'retail product OG truth card must still query merchant_offers (#2191)'
  );

  // Verify markup rendering across vi/en/cs for organization, unpriced place/service, and v7 monitors.
  const expert5StarOrgCard: ProductTruthCardData = {
    type: 'product',
    slug: 'coteccons',
    categoryPath: '/real-estate-contractors',
    entityType: 'organization',
    name: 'Coteccons',
    brand: 'Coteccons',
    minPriceVnd: 9_999_000,
    maxPriceVnd: 11_000_000,
    sellerCount: 5,
    userScore5: 0,
    expertScore10: 6.2,
    authenticReviews: 28,
    filteredReviews: 4,
    radarKind: 'verified',
    savingsPct: 0,
    fakeMarkupPct: 0,
    hasFakeSaleTrap: true,
  };

  for (const locale of ['vi', 'en', 'cs'] as const) {
    const devHtml = renderToStaticMarkup(
      buildOgTruthCardElement(devProductCard, 'og', locale)
    );
    assertHtmlExcludesAll(
      devHtml,
      FORBIDDEN_ORG_RETAIL_TOKENS,
      `devProductCard(${locale})`
    );
    assert.ok(
      devHtml.includes(locale === 'cs' ? '4,4 / 5' : '4.4 / 5'),
      `devProductCard(${locale}) must show 5-star user score`
    );
    assert.ok(
      devHtml.includes(locale === 'cs' ? '4,3 / 5' : '4.3 / 5'),
      `devProductCard(${locale}) must show halved 5-star expert score (8.6 -> 4.3 / 5)`
    );
    assert.ok(
      devHtml.includes('38'),
      `devProductCard(${locale}) must show authentic review count`
    );

    const contractorHtml = renderToStaticMarkup(
      buildOgTruthCardElement(expert5StarOrgCard, 'social', locale)
    );
    assertHtmlExcludesAll(
      contractorHtml,
      [...FORBIDDEN_ORG_RETAIL_TOKENS, '6.2', '6,2'],
      `contractorOrgCard(${locale})`
    );
    assert.ok(
      contractorHtml.includes(locale === 'cs' ? '3,1 / 5' : '3.1 / 5'),
      `contractorOrgCard(${locale}) must halve expertScore10 6.2 -> 3.1 / 5`
    );

    const devVersusHtml = renderToStaticMarkup(
      buildOgTruthCardElement(devVersus, 'og', locale)
    );
    assertHtmlExcludesAll(
      devVersusHtml,
      [...FORBIDDEN_ORG_RETAIL_TOKENS, 'DEVICE'],
      `devVersus(${locale})`
    );
    const expectedSingleWin =
      locale === 'en'
        ? '1 criterion win'
        : locale === 'cs'
          ? 'Výhra v 1 kritériu'
          : 'Thắng 1 tiêu chí';
    const expectedFourWins =
      locale === 'en'
        ? '4 criterion wins'
        : locale === 'cs'
          ? 'Výhra v 4 kritériích'
          : 'Thắng 4 tiêu chí';
    assert.ok(
      devVersusHtml.includes(expectedSingleWin) &&
        devVersusHtml.includes(expectedFourWins),
      `devVersus(${locale}) must render localized criterion wins`
    );

    const monVersusHtml = renderToStaticMarkup(
      buildOgTruthCardElement(monVersus, 'og', locale)
    );
    const expectedFiveWins =
      locale === 'en'
        ? '5 criterion wins'
        : locale === 'cs'
          ? 'Výhra v 5 kritériích'
          : 'Thắng 5 tiêu chí';
    assert.ok(
      monVersusHtml.includes(expectedFiveWins),
      `monVersus(${locale}) must render 5 criterion wins`
    );

    for (const [label, card] of [
      ['unpricedPlaceProduct', projectProductCard],
      ['unpricedServiceProduct', vpsProductCard],
      ['unpricedPlaceVersus', projectVersus],
    ] as const) {
      const html = renderToStaticMarkup(
        buildOgTruthCardElement(card, 'og', locale)
      );
      assertHtmlExcludesAll(
        html,
        FORBIDDEN_ORG_RETAIL_TOKENS,
        `${label}(${locale})`
      );
    }

    const chainHtml = renderToStaticMarkup(
      buildOgTruthCardElement(chainProductCard, 'og', locale)
    );
    assertHtmlExcludesAll(
      chainHtml,
      FORBIDDEN_ORG_RETAIL_TOKENS,
      `chainProductCard(${locale})`
    );
    assert.ok(
      chainHtml.includes(resolveOgOrganizationCategoryLabel('/chains', locale)),
      `chainProductCard(${locale}) must show localized chains organization label`
    );

    const bankOrgHtml = renderToStaticMarkup(
      buildOgTruthCardElement(bankOrgProductCard, 'og', locale)
    );
    assertHtmlExcludesAll(
      bankOrgHtml,
      FORBIDDEN_ORG_RETAIL_TOKENS,
      `bankOrgProductCard(${locale})`
    );
    assert.ok(
      bankOrgHtml.includes(
        resolveOgOrganizationCategoryLabel('/banks', locale)
      ),
      `bankOrgProductCard(${locale}) must show localized banks organization label`
    );
  }

  // Real PNG rendering across all locales and formats.
  await assertPngRendersCleanly(devProductCard, 'organization-product');
  await assertPngRendersCleanly(chainProductCard, 'organization-chains');
  await assertPngRendersCleanly(bankOrgProductCard, 'organization-banks');
  await assertPngRendersCleanly(expert5StarOrgCard, 'organization-expert-only');
  await assertPngRendersCleanly(devVersus, 'organization-versus');
  await assertPngRendersCleanly(monVersus, 'monitors-versus');
  await assertPngRendersCleanly(projectProductCard, 'unpriced-place-product');
  await assertPngRendersCleanly(vpsProductCard, 'unpriced-service-product');
  await assertPngRendersCleanly(projectVersus, 'unpriced-place-versus');
  await assertPngRendersCleanly(bankVersus, 'service-pct-versus');

  // End-to-end GET handler checks against stubbed Supabase fetch.
  const orgRes = await GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/og?type=product&slug=vinhomes-corp&locale=vi',
      { headers: { 'x-forwarded-for': '203.0.113.210' } }
    )
  );
  assert.equal(orgRes.status, 200);
  assert.equal(orgRes.headers.get('content-type'), 'image/png');
  const orgBytes = Buffer.from(await orgRes.arrayBuffer());
  assert.ok(orgBytes.subarray(0, 8).equals(PNG_MAGIC));
  const orgMeta = await sharp(orgBytes).metadata();
  assert.equal(orgMeta.width, OG_TRUTH_CARD_WIDTH);
  assert.equal(orgMeta.height, OG_TRUTH_CARD_HEIGHT);

  const monRes = await GET(
    new NextRequest(
      'https://rate.vn/api/v1/rate/og?type=versus&versus=lg-27gr95qe-vs-dell-u2723qe&locale=en',
      { headers: { 'x-forwarded-for': '203.0.113.211' } }
    )
  );
  assert.equal(monRes.status, 200);
  assert.equal(monRes.headers.get('content-type'), 'image/png');
  const monBytes = Buffer.from(await monRes.arrayBuffer());
  assert.ok(monBytes.subarray(0, 8).equals(PNG_MAGIC));
  const monMeta = await sharp(monBytes).metadata();
  assert.equal(monMeta.width, OG_TRUTH_CARD_WIDTH);
  assert.equal(monMeta.height, OG_TRUTH_CARD_HEIGHT);

  assert.deepEqual(
    unexpectedExternalUrls,
    [],
    'OG route tests must make zero unexpected external network requests'
  );

  console.warn('✅ OG truth cards v7/v8 criteria & entity types suite passed');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    globalThis.fetch = originalFetch;
  });
