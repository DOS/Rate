import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import sharp from 'sharp';
import {
  buildBusinessOgTruthCardPath,
  buildOgTruthCardImage,
  OG_TRUTH_CARD_HEIGHT,
  OG_TRUTH_CARD_WIDTH,
  SHARE_IMAGE,
  SOCIAL_TRUTH_CARD_HEIGHT,
  SOCIAL_TRUTH_CARD_WIDTH,
} from '@/lib/seo';
import {
  buildOgTruthCardElement,
  isGenericOgBrandPlaceholder,
  parseOgTruthCardQuery,
  renderOgTruthCardPng,
  resolveOgBusinessTypeLabel,
  resolveOgEntityType,
  resolveOgOrganizationCategoryLabel,
  resolveOgPlaceOrServiceCategoryLabel,
  type BusinessTruthCardData,
  type ComboTruthCardData,
  type ProductTruthCardData,
  type VersusTruthCardData,
} from '@/lib/og-truth-card';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import {
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

type StubRow = Record<string, unknown> & { id: string; slug: string };

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let stubMasters: StubRow[] = [];
let stubItems: Array<Record<string, unknown>> = [];
let stubCategories: Array<{ id: string; slug: string }> = [];
let stubTrustOffers: Array<Record<string, unknown>> = [];
let stubProducts: Array<Record<string, unknown>> = [];
let stubMerchants: Array<Record<string, unknown>> = [];
let failOfferClusterId: string | null = null;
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
  if (parsed.pathname === '/rest/v1/items') {
    const wantedSlug = parseSlugFilter(parsed.searchParams.get('slug'));
    const wantedId = parseSlugFilter(parsed.searchParams.get('id'));
    return jsonRes(
      stubItems.filter((row) => {
        if (wantedSlug && !wantedSlug.includes(String(row.slug ?? ''))) {
          return false;
        }
        if (wantedId && !wantedId.includes(String(row.id ?? ''))) {
          return false;
        }
        return true;
      })
    );
  }
  if (parsed.pathname === '/rest/v1/master_products') {
    const offset = Number(parsed.searchParams.get('offset') ?? 0);
    if (offset > 0) return jsonRes([]);
    const wanted = parseSlugFilter(parsed.searchParams.get('slug'));
    const wantedItem = parseSlugFilter(parsed.searchParams.get('item_id'));
    return jsonRes(
      stubMasters.filter((row) => {
        if (wanted && !wanted.includes(row.slug)) return false;
        if (wantedItem && !wantedItem.includes(String(row.item_id ?? ''))) {
          return false;
        }
        return true;
      })
    );
  }
  if (parsed.pathname === '/rest/v1/categories') {
    return jsonRes(stubCategories);
  }
  if (parsed.pathname === '/rest/v1/v_products_with_merchant_trust') {
    merchantOffersFetches += 1;
    const offset = Number(parsed.searchParams.get('offset') ?? 0);
    if (offset > 0) return jsonRes([]);
    const wantedClusters = parseSlugFilter(
      parsed.searchParams.get('cluster_id')
    );
    if (failOfferClusterId && wantedClusters?.includes(failOfferClusterId)) {
      return new Response(JSON.stringify({ message: 'Transient failure' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const wantedMerchants = parseSlugFilter(
      parsed.searchParams.get('merchant_id')
    );
    return jsonRes(
      stubTrustOffers.filter((row) => {
        if (
          wantedClusters &&
          !wantedClusters.includes(String(row.cluster_id ?? ''))
        ) {
          return false;
        }
        if (
          wantedMerchants &&
          !wantedMerchants.includes(String(row.merchant_id ?? ''))
        ) {
          return false;
        }
        return true;
      })
    );
  }
  if (parsed.pathname === '/rest/v1/products') {
    merchantOffersFetches += 1;
    const offset = Number(parsed.searchParams.get('offset') ?? 0);
    if (offset > 0) return jsonRes([]);
    const wantedClusters = parseSlugFilter(
      parsed.searchParams.get('cluster_id')
    );
    if (failOfferClusterId && wantedClusters?.includes(failOfferClusterId)) {
      return new Response(JSON.stringify({ message: 'Transient failure' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const wantedMerchants = parseSlugFilter(
      parsed.searchParams.get('merchant_id')
    );
    return jsonRes(
      stubProducts.filter((row) => {
        if (
          wantedClusters &&
          !wantedClusters.includes(String(row.cluster_id ?? ''))
        ) {
          return false;
        }
        if (
          wantedMerchants &&
          !wantedMerchants.includes(String(row.merchant_id ?? ''))
        ) {
          return false;
        }
        return true;
      })
    );
  }
  if (parsed.pathname === '/rest/v1/merchants') {
    const wantedIds = parseSlugFilter(parsed.searchParams.get('id'));
    return jsonRes(
      wantedIds
        ? stubMerchants.filter((row) =>
            wantedIds.includes(String(row.id ?? ''))
          )
        : stubMerchants
    );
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
  card:
    | ProductTruthCardData
    | VersusTruthCardData
    | ComboTruthCardData
    | BusinessTruthCardData,
  label: string
) {
  for (const locale of ['vi', 'en'] as const) {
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

  const {
    GET,
    defaultResolveComboTruthCard,
    defaultResolveProductTruthCard,
    defaultResolveVersusTruthCard,
    handleOgTruthCardRequest,
  } = await import('../route');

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
  assert.equal(resolveOgEntityType(undefined, '/banks'), 'organization');
  assert.equal(resolveOgOrganizationCategoryLabel('/banks', 'vi'), 'Ngân hàng');
  assert.equal(resolveOgOrganizationCategoryLabel('/banks', 'en'), 'Bank');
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
    'vi'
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
    'vi'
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

  const FORBIDDEN_WORDED_STAR_RE = /\/\s*5\s+(?:stars?|sao|hvězd)/i;
  const STAR_PATH_SNIPPET = '<path d="M3.612 15.443';
  const expertPrefixByLocale = {
    vi: 'Chuyên gia',
    en: 'Expert',
  } as const;
  const starThenScore = (score: string) =>
    new RegExp(
      `${STAR_PATH_SNIPPET}[^>]*></path></svg><div[^>]*>${score.replace('.', '\\.')}<`
    );
  const expertStarThenScore = (locale: 'vi' | 'en', score: string) =>
    new RegExp(
      `<div[^>]*>${expertPrefixByLocale[locale]}</div><svg[^>]*>${STAR_PATH_SNIPPET}[^>]*></path></svg><div[^>]*>${score.replace('.', '\\.')}<`
    );

  for (const locale of ['vi', 'en'] as const) {
    for (const format of ['og', 'social'] as const) {
      const devHtml = renderToStaticMarkup(
        buildOgTruthCardElement(devProductCard, format, locale)
      );
      assertHtmlExcludesAll(
        devHtml,
        FORBIDDEN_ORG_RETAIL_TOKENS,
        `devProductCard(${locale}/${format})`
      );
      assert.doesNotMatch(
        devHtml,
        FORBIDDEN_WORDED_STAR_RE,
        `devProductCard(${locale}/${format}) must not write worded "/ 5 stars"`
      );
      const user44 = locale === 'en' ? '4.4' : '4,4';
      const expert43 = locale === 'en' ? '4.3' : '4,3';
      assert.match(
        devHtml,
        starThenScore(user44),
        `devProductCard(${locale}/${format}) must render star icon beside 5-star user score`
      );
      assert.ok(
        devHtml.includes('(Bayes)'),
        `devProductCard(${locale}/${format}) must keep (Bayes) note on rating pill`
      );
      assert.match(
        devHtml,
        expertStarThenScore(locale, expert43),
        `devProductCard(${locale}/${format}) must render Expert label + star icon beside halved expert score (8.6 -> 4.3)`
      );
      assert.ok(
        devHtml.includes('38'),
        `devProductCard(${locale}/${format}) must show authentic review count`
      );

      const contractorHtml = renderToStaticMarkup(
        buildOgTruthCardElement(expert5StarOrgCard, format, locale)
      );
      assertHtmlExcludesAll(
        contractorHtml.replace(/<svg[\s\S]*?<\/svg>/g, ''),
        [...FORBIDDEN_ORG_RETAIL_TOKENS, '6.2', '6,2'],
        `contractorOrgCard(${locale}/${format})`
      );
      assert.doesNotMatch(
        contractorHtml,
        FORBIDDEN_WORDED_STAR_RE,
        `contractorOrgCard(${locale}/${format}) must not write worded "/ 5 stars"`
      );
      const expert31 = locale === 'en' ? '3.1' : '3,1';
      assert.match(
        contractorHtml,
        expertStarThenScore(locale, expert31),
        `contractorOrgCard(${locale}/${format}) must halve expertScore10 6.2 -> Expert star 3.1`
      );

      const retailHtml = renderToStaticMarkup(
        buildOgTruthCardElement(retailProductCard, format, locale)
      );
      assert.doesNotMatch(
        retailHtml,
        FORBIDDEN_WORDED_STAR_RE,
        `retailProductCard(${locale}/${format}) must not write worded "/ 5 stars"`
      );
      assert.match(
        retailHtml,
        starThenScore(locale === 'en' ? '4.8' : '4,8'),
        `retailProductCard(${locale}/${format}) must render star icon beside user score`
      );
      assert.match(
        retailHtml,
        expertStarThenScore(locale, locale === 'en' ? '4.4' : '4,4'),
        `retailProductCard(${locale}/${format}) must render Expert label + star icon beside expert score`
      );
    }

    const devVersusHtml = renderToStaticMarkup(
      buildOgTruthCardElement(devVersus, 'og', locale)
    );
    assertHtmlExcludesAll(
      devVersusHtml,
      [...FORBIDDEN_ORG_RETAIL_TOKENS, 'DEVICE'],
      `devVersus(${locale})`
    );
    assert.doesNotMatch(
      devVersusHtml,
      FORBIDDEN_WORDED_STAR_RE,
      `devVersus(${locale}) must not write worded "/ 5 stars"`
    );
    const expectedSingleWin =
      locale === 'en' ? '1 criterion win' : 'Thắng 1 tiêu chí';
    const expectedFourWins =
      locale === 'en' ? '4 criterion wins' : 'Thắng 4 tiêu chí';
    assert.ok(
      devVersusHtml.includes(expectedSingleWin) &&
        devVersusHtml.includes(expectedFourWins),
      `devVersus(${locale}) must render localized criterion wins`
    );

    const monVersusHtml = renderToStaticMarkup(
      buildOgTruthCardElement(monVersus, 'og', locale)
    );
    const expectedFiveWins =
      locale === 'en' ? '5 criterion wins' : 'Thắng 5 tiêu chí';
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
      assert.doesNotMatch(
        html,
        FORBIDDEN_WORDED_STAR_RE,
        `${label}(${locale}) must not write worded "/ 5 stars"`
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

  // Brandless place and service OG cards must never show the raw English INDEPENDENT eyebrow (#3003).
  assert.equal(isGenericOgBrandPlaceholder('Independent'), true);
  assert.equal(isGenericOgBrandPlaceholder('  INDEPENDENT  '), true);
  assert.equal(isGenericOgBrandPlaceholder('Độc lập'), true);
  assert.equal(isGenericOgBrandPlaceholder('Nezávislé'), true);
  assert.equal(isGenericOgBrandPlaceholder(''), true);
  assert.equal(isGenericOgBrandPlaceholder(null), true);
  assert.equal(isGenericOgBrandPlaceholder('Highlands Coffee'), false);
  assert.equal(isGenericOgBrandPlaceholder('Vinhomes'), false);

  assert.equal(
    resolveOgPlaceOrServiceCategoryLabel('/cafes', 'vi'),
    'quán cà phê'
  );
  assert.equal(resolveOgPlaceOrServiceCategoryLabel('/cafes', 'en'), 'cafe');
  assert.equal(
    resolveOgPlaceOrServiceCategoryLabel('/vps-hosting', 'en'),
    'VPS & hosting'
  );
  assert.equal(resolveOgPlaceOrServiceCategoryLabel('constructor', 'en'), '');
  assert.equal(resolveOgPlaceOrServiceCategoryLabel('__proto__', 'vi'), '');
  assert.equal(resolveOgPlaceOrServiceCategoryLabel('/unknown-slug', 'en'), '');

  const expectedCafeEyebrow = {
    vi: 'QUÁN CÀ PHÊ',
    en: 'CAFE',
  } as const;
  const expectedVpsEyebrow = {
    vi: 'VPS &amp; HOSTING',
    en: 'VPS &amp; HOSTING',
  } as const;

  for (const placeholderBrand of [
    'Independent',
    'Độc lập',
    'Nezávislé',
    '',
    null as unknown as string,
  ]) {
    const brandlessCafeCard: ProductTruthCardData = {
      type: 'product',
      slug: 'lac-coffee-hcm-q7-cf5942be47ba',
      categoryPath: '/cafes',
      entityType: 'place',
      name: 'Lac Coffee',
      brand: placeholderBrand,
      minPriceVnd: 0,
      maxPriceVnd: 0,
      sellerCount: 0,
      userScore5: 4.6,
      expertScore10: null,
      authenticReviews: 24,
      filteredReviews: 2,
      radarKind: 'verified',
      savingsPct: 0,
      fakeMarkupPct: 0,
      hasFakeSaleTrap: false,
    };

    for (const locale of ['vi', 'en'] as const) {
      for (const format of ['og', 'social'] as const) {
        const cafeHtml = renderToStaticMarkup(
          buildOgTruthCardElement(brandlessCafeCard, format, locale)
        );
        assert.equal(
          cafeHtml.includes('>INDEPENDENT<'),
          false,
          `brandlessCafeCard(${String(placeholderBrand)}, ${locale}/${format}) must not render INDEPENDENT eyebrow`
        );
        assert.equal(
          cafeHtml.includes('>ĐỘC LẬP<'),
          false,
          `brandlessCafeCard(${String(placeholderBrand)}, ${locale}/${format}) must not render ĐỘC LẬP eyebrow`
        );
        assert.equal(
          cafeHtml.includes('>NEZÁVISLÉ<'),
          false,
          `brandlessCafeCard(${String(placeholderBrand)}, ${locale}/${format}) must not render NEZÁVISLÉ eyebrow`
        );
        if (locale !== 'en') {
          assert.equal(
            cafeHtml.toLowerCase().includes('independent'),
            false,
            `brandlessCafeCard(${String(placeholderBrand)}, ${locale}/${format}) must not contain raw English "independent"`
          );
        }
        assert.ok(
          cafeHtml.includes(`>${expectedCafeEyebrow[locale]}<`),
          `brandlessCafeCard(${String(placeholderBrand)}, ${locale}/${format}) must show localized category eyebrow "${expectedCafeEyebrow[locale]}"`
        );
      }
    }
  }

  // Unknown-category brandless place omits the eyebrow completely rather than printing INDEPENDENT.
  const unknownCategoryPlaceCard: ProductTruthCardData = {
    type: 'product',
    slug: 'place-vn-340d434662cd',
    categoryPath: '/custom-place',
    entityType: 'place',
    name: 'Local Spot',
    brand: 'Independent',
    minPriceVnd: 0,
    maxPriceVnd: 0,
    sellerCount: 0,
    userScore5: 4.4,
    expertScore10: null,
    authenticReviews: 12,
    filteredReviews: 0,
    radarKind: 'verified',
    savingsPct: 0,
    fakeMarkupPct: 0,
    hasFakeSaleTrap: false,
  };
  for (const locale of ['vi', 'en'] as const) {
    const unknownHtml = renderToStaticMarkup(
      buildOgTruthCardElement(unknownCategoryPlaceCard, 'og', locale)
    );
    assert.equal(
      unknownHtml.includes('>INDEPENDENT<'),
      false,
      `unknownCategoryPlaceCard(${locale}) must not render INDEPENDENT eyebrow`
    );
    assert.equal(
      unknownHtml.includes('color:#FF2E29'),
      false,
      `unknownCategoryPlaceCard(${locale}) must omit eyebrow when category label is unavailable`
    );
    if (locale !== 'en') {
      assert.equal(
        unknownHtml.toLowerCase().includes('independent'),
        false,
        `unknownCategoryPlaceCard(${locale}) must not contain raw English "independent"`
      );
    }
  }

  // Brandless service card uses localized service category eyebrow and never INDEPENDENT.
  const brandlessServiceCard: ProductTruthCardData = {
    type: 'product',
    slug: 'sample-vps-plan',
    categoryPath: '/vps-hosting',
    entityType: 'service',
    name: 'Cloud NVMe 4GB',
    brand: 'Independent',
    minPriceVnd: 0,
    maxPriceVnd: 0,
    sellerCount: 0,
    userScore5: 4.5,
    expertScore10: null,
    authenticReviews: 18,
    filteredReviews: 1,
    radarKind: 'verified',
    savingsPct: 0,
    fakeMarkupPct: 0,
    hasFakeSaleTrap: false,
  };
  for (const locale of ['vi', 'en'] as const) {
    const svcHtml = renderToStaticMarkup(
      buildOgTruthCardElement(brandlessServiceCard, 'og', locale)
    );
    assert.equal(
      svcHtml.includes('>INDEPENDENT<'),
      false,
      `brandlessServiceCard(${locale}) must not render INDEPENDENT eyebrow`
    );
    assert.ok(
      svcHtml.includes(`>${expectedVpsEyebrow[locale]}<`),
      `brandlessServiceCard(${locale}) must show localized service category eyebrow`
    );
  }

  // Brandless place versus card uses localized category eyebrow instead of INDEPENDENT.
  const brandlessCafeVersus: VersusTruthCardData = {
    type: 'versus',
    versusSlug: 'cafe-a-vs-cafe-b',
    itemA: {
      slug: 'cafe-a',
      categoryPath: '/cafes',
      entityType: 'place',
      name: 'Cafe A',
      brand: 'Independent',
      score5: 4.7,
      minPriceVnd: 0,
      sellerCount: 0,
      criterionWins: 3,
      authenticReviews: 20,
    },
    itemB: {
      slug: 'cafe-b',
      categoryPath: '/custom-place',
      entityType: 'place',
      name: 'Place B',
      brand: 'Independent',
      score5: 4.5,
      minPriceVnd: 0,
      sellerCount: 0,
      criterionWins: 1,
      authenticReviews: 15,
    },
    winnerSide: 'A',
    scoreDelta: '0.2',
  };
  for (const locale of ['vi', 'en'] as const) {
    const versusPlaceHtml = renderToStaticMarkup(
      buildOgTruthCardElement(brandlessCafeVersus, 'og', locale)
    );
    assert.equal(
      versusPlaceHtml.includes('>INDEPENDENT<'),
      false,
      `brandlessCafeVersus(${locale}) must not render INDEPENDENT side eyebrow`
    );
    assert.ok(
      versusPlaceHtml.includes(`>${expectedCafeEyebrow[locale]}<`),
      `brandlessCafeVersus(${locale}) must show localized cafe side eyebrow`
    );
    const fallbackPlace = locale === 'en' ? 'PLACE' : 'ĐỊA ĐIỂM';
    assert.ok(
      versusPlaceHtml.includes(`>${fallbackPlace}<`),
      `brandlessCafeVersus(${locale}) must fall back to localized place label when category is unknown`
    );
  }

  // Real PNG rendering across all locales and formats.
  await assertPngRendersCleanly(retailProductCard, 'retail-product');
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

  // Regression guard for DOS/Rate#3012: portrait (4:5, format=social) versus cards
  // must keep full-height non-overlapping product boxes instead of collapsing to ~60px,
  // while landscape (format=og) keeps its side-by-side flex:1 layout unchanged.
  for (const locale of ['vi', 'en'] as const) {
    const portraitHtml = renderToStaticMarkup(
      buildOgTruthCardElement(monVersus, 'social', locale)
    );
    const portraitBoxes = portraitHtml.match(
      /style="[^"]*background:#161a1e[^"]*"/g
    );
    assert.equal(
      portraitBoxes?.length,
      2,
      `monVersus(${locale}/social) must render 2 product boxes`
    );
    for (const boxStyle of portraitBoxes ?? []) {
      assert.ok(
        boxStyle.includes('min-height:340px'),
        `monVersus(${locale}/social) box must set min-height:340px, got ${boxStyle}`
      );
      assert.ok(
        boxStyle.includes('width:100%') && boxStyle.includes('flex-shrink:0'),
        `monVersus(${locale}/social) box must set width:100% and flex-shrink:0, got ${boxStyle}`
      );
      assert.equal(
        /(?:^|[";])flex:1(?:[;"]|$)/.test(boxStyle),
        false,
        `monVersus(${locale}/social) box must not set flex:1 inside column container, got ${boxStyle}`
      );
    }

    const landscapeHtml = renderToStaticMarkup(
      buildOgTruthCardElement(monVersus, 'og', locale)
    );
    const landscapeBoxes = landscapeHtml.match(
      /style="[^"]*background:#161a1e[^"]*"/g
    );
    assert.equal(
      landscapeBoxes?.length,
      2,
      `monVersus(${locale}/og) must render 2 product boxes`
    );
    for (const boxStyle of landscapeBoxes ?? []) {
      assert.ok(
        /(?:^|[";])flex:1(?:[;"]|$)/.test(boxStyle),
        `monVersus(${locale}/og) landscape box must keep flex:1, got ${boxStyle}`
      );
      assert.equal(
        boxStyle.includes('min-height:340px'),
        false,
        `monVersus(${locale}/og) landscape box must not add portrait min-height, got ${boxStyle}`
      );
    }

    // Verify rendered portrait PNG pixels: scan x=900 (inside both product boxes,
    // clear of the centered VS circle and left-aligned header badge) for the #161a1e
    // box fill and confirm two tall, vertically separated boxes (>= 300px each).
    const socialBytes: Buffer = Buffer.from(
      await renderOgTruthCardPng(monVersus, 'social', locale)
    );
    const rendered: {
      data: Buffer;
      info: { width: number; height: number; channels: number };
    } = await sharp(socialBytes)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { data: rawRgba, info } = rendered;
    assert.equal(info.width, SOCIAL_TRUTH_CARD_WIDTH);
    assert.equal(info.height, SOCIAL_TRUTH_CARD_HEIGHT);

    const sampleX = 900;
    const isBoxFill = (y: number) => {
      const idx = (y * info.width + sampleX) * info.channels;
      const r = rawRgba[idx] ?? 0;
      const g = rawRgba[idx + 1] ?? 0;
      const b = rawRgba[idx + 2] ?? 0;
      return (
        Math.abs(r - 0x16) <= 3 &&
        Math.abs(g - 0x1a) <= 3 &&
        Math.abs(b - 0x1e) <= 3
      );
    };

    const bands: Array<{ start: number; end: number }> = [];
    let bandStart = -1;
    let gapRun = 0;
    for (let y = 200; y < info.height - 140; y += 1) {
      if (isBoxFill(y)) {
        if (bandStart === -1) bandStart = y;
        gapRun = 0;
      } else if (bandStart !== -1) {
        gapRun += 1;
        // Allow small internal text/divider interruptions inside a box (< 40px),
        // split into separate boxes on the ~112px VS separator gap.
        if (gapRun >= 50) {
          bands.push({ start: bandStart, end: y - gapRun });
          bandStart = -1;
          gapRun = 0;
        }
      }
    }
    if (bandStart !== -1) {
      bands.push({ start: bandStart, end: info.height - 141 - gapRun });
    }

    assert.equal(
      bands.length,
      2,
      `monVersus(${locale}/social) PNG must show 2 distinct vertically separated product boxes, got ${JSON.stringify(bands)}`
    );
    const [topBox, bottomBox] = bands;
    assert.ok(topBox && bottomBox);
    const topHeight = topBox.end - topBox.start;
    const bottomHeight = bottomBox.end - bottomBox.start;
    const verticalGap = bottomBox.start - topBox.end;
    assert.ok(
      topHeight >= 300,
      `monVersus(${locale}/social) top product box must be >= 300px tall, got ${topHeight}px`
    );
    assert.ok(
      bottomHeight >= 300,
      `monVersus(${locale}/social) bottom product box must be >= 300px tall, got ${bottomHeight}px`
    );
    assert.ok(
      verticalGap >= 80,
      `monVersus(${locale}/social) product boxes must not overlap (gap >= 80px), got ${verticalGap}px`
    );
  }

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

  // Combo OG truth cards localize item display_name across vi, en, cs, and omitted locale (#2466).
  const comboMerchantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const comboMerchantB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  stubTrustOffers = [
    {
      id: 'combo-offer-1',
      cluster_id: tvA.id,
      merchant_id: comboMerchantA,
      platform: 'cellphones',
      platform_item_id: 'cp-tv-1',
      title: 'CellphoneS LG OLED C4 55 inch',
      price_current: 28_990_000,
      price_original: 32_990_000,
      stock: 5,
      historical_sold: 40,
      rating_star: 4.9,
      rating_count: 80,
      url: 'https://cellphones.com.vn/lg-oled-c4',
      merchant_name: 'CellphoneS',
      merchant_is_official: true,
      merchant_location: 'TP.HCM',
      threat_risk_score: 5,
      threat_source: 'dosafe',
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 25 },
      availability: 'in_stock',
    },
    {
      id: 'combo-offer-2',
      cluster_id: acA.id,
      merchant_id: comboMerchantA,
      platform: 'cellphones',
      platform_item_id: 'cp-ac-1',
      title: 'CellphoneS Daikin Inverter FTKZ25',
      price_current: 13_490_000,
      price_original: 15_490_000,
      stock: 5,
      historical_sold: 30,
      rating_star: 4.8,
      rating_count: 60,
      url: 'https://cellphones.com.vn/daikin-ftkz25',
      merchant_name: 'CellphoneS',
      merchant_is_official: true,
      merchant_location: 'TP.HCM',
      threat_risk_score: 5,
      threat_source: 'dosafe',
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 25 },
      availability: 'in_stock',
    },
    {
      id: 'combo-offer-3',
      cluster_id: tvA.id,
      merchant_id: comboMerchantB,
      platform: 'tiki',
      platform_item_id: 'tk-tv-1',
      title: 'Tiki Trading LG OLED C4 55 inch',
      price_current: 26_990_000,
      price_original: 32_990_000,
      stock: 5,
      historical_sold: 50,
      rating_star: 4.9,
      rating_count: 100,
      url: 'https://tiki.vn/lg-oled-c4',
      merchant_name: 'Tiki Trading',
      merchant_is_official: true,
      merchant_location: 'TP.HCM',
      threat_risk_score: 5,
      threat_source: 'dosafe',
      dosafe_risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 30 },
      availability: 'in_stock',
    },
  ];
  stubProducts = stubTrustOffers.map((row) => ({
    id: row.id,
    cluster_id: row.cluster_id,
    merchant_id: row.merchant_id,
    platform: row.platform,
    platform_item_id: row.platform_item_id,
    title: row.title,
    price_current: row.price_current,
    price_original: row.price_original,
    stock: row.stock,
    historical_sold: row.historical_sold,
    rating_star: row.rating_star,
    rating_count: row.rating_count,
    url: row.url,
    availability: row.availability,
  }));
  stubMerchants = [
    {
      id: comboMerchantA,
      platform: 'cellphones',
      platform_shop_id: 'shop-cp',
      name: 'CellphoneS',
      slug: null,
      url: 'https://cellphones.com.vn',
      is_official: true,
      rating_star: 4.9,
      follower_count: 100_000,
      location: 'TP.HCM',
      risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 25 },
      metadata: { dosafe_risk_score: 5 },
      metadata_dosafe_risk_score: 5,
    },
    {
      id: comboMerchantB,
      platform: 'tiki',
      platform_shop_id: 'shop-tk',
      name: 'Tiki Trading',
      slug: null,
      url: 'https://tiki.vn',
      is_official: true,
      rating_star: 4.9,
      follower_count: 100_000,
      location: 'TP.HCM',
      risk_score: 5,
      review_risk_score: 5,
      review_risk_breakdown: { total_reviews: 30 },
      metadata: { dosafe_risk_score: 5 },
      metadata_dosafe_risk_score: 5,
    },
  ];

  const expectedTvTitles = {
    vi: formatProductDisplayTitle(tvA, 'vi', { categorySlug: 'tvs' }),
    en: formatProductDisplayTitle(tvA, 'en', { categorySlug: 'tvs' }),
  };
  const expectedAcTitles = {
    vi: formatProductDisplayTitle(acA, 'vi', {
      categorySlug: 'air-conditioners',
    }),
    en: formatProductDisplayTitle(acA, 'en', {
      categorySlug: 'air-conditioners',
    }),
  };

  // Sanity check: test items have distinct localized titles that differ from raw master names.
  assert.notEqual(expectedTvTitles.vi, String(tvA.name));
  assert.notEqual(expectedTvTitles.en, String(tvA.name));
  assert.notEqual(expectedTvTitles.vi, expectedTvTitles.en);
  assert.notEqual(expectedAcTitles.vi, String(acA.name));
  assert.notEqual(expectedAcTitles.en, String(acA.name));
  assert.notEqual(expectedAcTitles.vi, expectedAcTitles.en);

  for (const locale of ['vi', 'en'] as const) {
    const comboCard = await defaultResolveComboTruthCard({
      type: 'combo',
      items: ['lg-c4-oled', 'daikin-ftkz25'],
      officialOnly: false,
      minTrust: 0,
      maxStores: 3,
      shippingVnd: 30_000,
      locale,
      format: 'og',
      download: false,
    });
    assert.ok(comboCard, `comboCard(${locale}) must resolve`);
    assert.equal(comboCard.type, 'combo');
    assert.deepEqual(
      comboCard.items.map((item) => item.name),
      [expectedTvTitles[locale], expectedAcTitles[locale]],
      `defaultResolveComboTruthCard(${locale}) must resolve canonical localized display_name`
    );
    assert.ok(comboCard.singleStoreBest);
    assert.ok(comboCard.multiStoreOptimal);
    assert.ok(comboCard.savingsVsSingleStoreVnd > 0);

    const comboHtml = renderToStaticMarkup(
      buildOgTruthCardElement(comboCard, 'og', locale)
    );
    const expectedItemsLine = `${expectedTvTitles[locale]} + ${expectedAcTitles[locale]}`;
    const rawItemsLine = `${String(tvA.name)} + ${String(acA.name)}`;
    assert.ok(
      comboHtml.includes(expectedItemsLine.replaceAll('"', '&quot;')),
      `comboCard(${locale}) rendered SVG/HTML must contain localized items line "${expectedItemsLine}"`
    );
    assert.equal(
      comboHtml.includes(rawItemsLine),
      false,
      `comboCard(${locale}) rendered SVG/HTML must not fall back to raw items line "${rawItemsLine}"`
    );

    await assertPngRendersCleanly(comboCard, `combo-${locale}`);

    // Regression guard for DOS/Rate#3044: portrait (4:5, format=social) combo cards
    // must keep full-height non-overlapping plan boxes instead of collapsing vertically,
    // while landscape (format=og) keeps its side-by-side flex:1 layout unchanged.
    const comboPortraitHtml = renderToStaticMarkup(
      buildOgTruthCardElement(comboCard, 'social', locale)
    );
    const comboPortraitBoxes = comboPortraitHtml.match(
      /style="[^"]*background:#161a1e[^"]*"/g
    );
    assert.equal(
      comboPortraitBoxes?.length,
      2,
      `comboCard(${locale}/social) must render 2 plan boxes`
    );
    for (const boxStyle of comboPortraitBoxes ?? []) {
      assert.ok(
        boxStyle.includes('min-height:300px'),
        `comboCard(${locale}/social) plan box must set min-height:300px, got ${boxStyle}`
      );
      assert.ok(
        boxStyle.includes('width:100%') && boxStyle.includes('flex-shrink:0'),
        `comboCard(${locale}/social) plan box must set width:100% and flex-shrink:0, got ${boxStyle}`
      );
      assert.equal(
        /(?:^|[";])flex:1(?:[;"]|$)/.test(boxStyle),
        false,
        `comboCard(${locale}/social) plan box must not set flex:1 inside column container, got ${boxStyle}`
      );
    }

    const comboLandscapeBoxes = comboHtml.match(
      /style="[^"]*background:#161a1e[^"]*"/g
    );
    assert.equal(
      comboLandscapeBoxes?.length,
      2,
      `comboCard(${locale}/og) must render 2 plan boxes`
    );
    for (const boxStyle of comboLandscapeBoxes ?? []) {
      assert.ok(
        /(?:^|[";])flex:1(?:[;"]|$)/.test(boxStyle),
        `comboCard(${locale}/og) landscape plan box must keep flex:1, got ${boxStyle}`
      );
      assert.equal(
        boxStyle.includes('min-height:300px'),
        false,
        `comboCard(${locale}/og) landscape plan box must not add portrait min-height, got ${boxStyle}`
      );
    }

    // Verify rendered portrait PNG pixels: scan x=1004 (inside the 30px right padding
    // of both plan boxes, clear of text and 20px border radius) for the #161a1e fill
    // and confirm two tall, vertically separated boxes (>= 280px each) that fit above footer.
    const comboSocialBytes: Buffer = Buffer.from(
      await renderOgTruthCardPng(comboCard, 'social', locale)
    );
    const comboRendered: {
      data: Buffer;
      info: { width: number; height: number; channels: number };
    } = await sharp(comboSocialBytes)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { data: comboRawRgba, info: comboInfo } = comboRendered;
    assert.equal(comboInfo.width, SOCIAL_TRUTH_CARD_WIDTH);
    assert.equal(comboInfo.height, SOCIAL_TRUTH_CARD_HEIGHT);

    const comboSampleX = 1004;
    const isComboBoxFill = (y: number) => {
      const idx = (y * comboInfo.width + comboSampleX) * comboInfo.channels;
      const r = comboRawRgba[idx] ?? 0;
      const g = comboRawRgba[idx + 1] ?? 0;
      const b = comboRawRgba[idx + 2] ?? 0;
      return (
        Math.abs(r - 0x16) <= 3 &&
        Math.abs(g - 0x1a) <= 3 &&
        Math.abs(b - 0x1e) <= 3
      );
    };

    const comboBands: Array<{ start: number; end: number }> = [];
    let comboBandStart = -1;
    let comboGapRun = 0;
    for (let y = 200; y < comboInfo.height - 120; y += 1) {
      if (isComboBoxFill(y)) {
        if (comboBandStart === -1) comboBandStart = y;
        comboGapRun = 0;
      } else if (comboBandStart !== -1) {
        comboGapRun += 1;
        if (comboGapRun >= 10) {
          comboBands.push({ start: comboBandStart, end: y - comboGapRun });
          comboBandStart = -1;
          comboGapRun = 0;
        }
      }
    }
    if (comboBandStart !== -1) {
      comboBands.push({
        start: comboBandStart,
        end: comboInfo.height - 121 - comboGapRun,
      });
    }

    assert.equal(
      comboBands.length,
      2,
      `comboCard(${locale}/social) PNG must show 2 distinct vertically separated plan boxes, got ${JSON.stringify(comboBands)}`
    );
    const [topPlanBox, bottomPlanBox] = comboBands;
    assert.ok(topPlanBox && bottomPlanBox);
    const topPlanHeight = topPlanBox.end - topPlanBox.start;
    const bottomPlanHeight = bottomPlanBox.end - bottomPlanBox.start;
    const planVerticalGap = bottomPlanBox.start - topPlanBox.end;
    assert.ok(
      topPlanHeight >= 280,
      `comboCard(${locale}/social) top plan box must be >= 280px tall, got ${topPlanHeight}px`
    );
    assert.ok(
      bottomPlanHeight >= 280,
      `comboCard(${locale}/social) bottom plan box must be >= 280px tall, got ${bottomPlanHeight}px`
    );
    assert.ok(
      planVerticalGap >= 12,
      `comboCard(${locale}/social) plan boxes must not overlap (gap >= 12px), got ${planVerticalGap}px`
    );
    assert.ok(
      bottomPlanBox.end <= comboInfo.height - 130,
      `comboCard(${locale}/social) bottom plan box must stay clear of footer, got end=${bottomPlanBox.end}px`
    );
  }

  const comboLimiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 60,
    maxBuckets: 100,
  });

  for (const [queryLocale, expectedLocale] of [
    ['vi', 'vi'],
    ['en', 'en'],
    ['vi', 'vi'],
    [null, 'vi'],
  ] as const) {
    let capturedComboCard: ComboTruthCardData | null = null;
    const url = new URL('https://rate.vn/api/v1/rate/og');
    url.searchParams.set('type', 'combo');
    url.searchParams.set('items', 'lg-c4-oled,daikin-ftkz25');
    url.searchParams.set('shippingVnd', '30000');
    if (queryLocale !== null) {
      url.searchParams.set('locale', queryLocale);
    }

    const res = await handleOgTruthCardRequest(
      new NextRequest(url.toString(), {
        headers: { 'x-forwarded-for': '203.0.113.220' },
      }),
      {
        resolveProduct: defaultResolveProductTruthCard,
        resolveVersus: defaultResolveVersusTruthCard,
        resolveDeals: async () => {
          throw new Error('Unexpected resolveDeals call in combo test');
        },
        resolveCombo: async (q) => {
          assert.equal(q.locale, expectedLocale);
          capturedComboCard = await defaultResolveComboTruthCard(q);
          return capturedComboCard;
        },
        rateLimiter: comboLimiter,
      }
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.ok(capturedComboCard);
    const resolvedCombo: ComboTruthCardData = capturedComboCard;
    assert.deepEqual(
      resolvedCombo.items.map((item) => item.name),
      [expectedTvTitles[expectedLocale], expectedAcTitles[expectedLocale]],
      `handleOgTruthCardRequest(locale=${String(queryLocale)}) must resolve ${expectedLocale} localized display_name`
    );
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.ok(bytes.subarray(0, 8).equals(PNG_MAGIC));
    const meta = await sharp(bytes).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.width, OG_TRUTH_CARD_WIDTH);
    assert.equal(meta.height, OG_TRUTH_CARD_HEIGHT);
  }

  for (const [idx, suffix] of ['&locale=en', '&locale=vi', ''].entries()) {
    const comboGetRes = await GET(
      new NextRequest(
        `https://rate.vn/api/v1/rate/og?type=combo&items=lg-c4-oled,daikin-ftkz25${suffix}`,
        { headers: { 'x-forwarded-for': `203.0.113.${230 + idx}` } }
      )
    );
    assert.equal(comboGetRes.status, 200);
    assert.equal(comboGetRes.headers.get('content-type'), 'image/png');
    const comboGetBytes = Buffer.from(await comboGetRes.arrayBuffer());
    assert.ok(comboGetBytes.subarray(0, 8).equals(PNG_MAGIC));
    const comboGetMeta = await sharp(comboGetBytes).metadata();
    assert.equal(comboGetMeta.width, OG_TRUTH_CARD_WIDTH);
    assert.equal(comboGetMeta.height, OG_TRUTH_CARD_HEIGHT);
  }

  // Verified Business Directory OG truth cards (DOS/Rate#3707).
  assert.equal(
    buildBusinessOgTruthCardPath('cellphones-com-vn', 'vi'),
    '/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=vi'
  );
  assert.equal(
    buildBusinessOgTruthCardPath('cellphones-com-vn', {
      locale: 'en',
      format: 'social',
      download: true,
    }),
    '/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en&format=social&download=1'
  );
  assert.equal(
    buildBusinessOgTruthCardPath('../bad-slug', 'vi'),
    SHARE_IMAGE.url
  );
  assert.equal(
    buildBusinessOgTruthCardPath('cellphones.com.vn', 'vi'),
    SHARE_IMAGE.url
  );
  const bizOgMeta = buildOgTruthCardImage({
    type: 'business',
    slug: 'cellphones-com-vn',
    locale: 'en',
    alt: 'CellphoneS Vietnam',
  });
  assert.equal(
    bizOgMeta.url,
    'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en'
  );
  assert.equal(bizOgMeta.width, OG_TRUTH_CARD_WIDTH);
  assert.equal(bizOgMeta.height, OG_TRUTH_CARD_HEIGHT);

  assert.deepEqual(
    parseOgTruthCardQuery(
      new URLSearchParams(
        'type=business&slug=cellphones-com-vn&locale=en&format=social&download=1'
      )
    ),
    {
      type: 'business',
      slug: 'cellphones-com-vn',
      locale: 'en',
      format: 'social',
      download: true,
    }
  );
  for (const badBusinessQuery of [
    'type=business',
    'type=business&slug=',
    'type=business&slug=../etc/passwd',
    'type=business&slug=CellphoneS',
    'type=business&slug=cellphones.com.vn',
    'type=business&slug=__proto__',
    'type=business&slug=constructor',
    'type=business&slug=cellphones-com-vn&title=Fake',
    'type=business&slug=cellphones-com-vn&variant=256gb',
    'type=business&slug=cellphones-com-vn&locale=fr',
    'type=business&slug=cellphones-com-vn&slug=other',
  ]) {
    assert.equal(
      parseOgTruthCardQuery(new URLSearchParams(badBusinessQuery)),
      null,
      `type=business must reject invalid query: ${badBusinessQuery}`
    );
  }

  const fakeBizId = '11111111-1111-4111-8111-111111111111';
  const fakeUnratedBizId = '22222222-2222-4222-8222-222222222222';
  const fakePendingBizId = '33333333-3333-4333-8333-333333333333';
  const fakeOrgItemId = '44444444-4444-4444-8444-444444444444';

  const stubBusinessRows: Array<Record<string, unknown>> = [
    {
      id: fakeBizId,
      slug: 'cellphones-com-vn',
      name: 'CellphoneS Vietnam',
      legal_name: 'Cong ty TNHH Thuong mai va Dich vu Ky thuat Dieu Phuc',
      primary_type: 'seller',
      business_roles: ['seller', 'distributor'],
      country_code: 'VN',
      website_url: 'https://cellphones.com.vn',
      primary_domain: 'cellphones.com.vn',
      additional_domains: [],
      logo_url: null,
      description: 'Authorized electronics retail chain in Vietnam.',
      verification_status: 'verified',
      domain_verified_at: '2026-12-01T00:00:00.000Z',
      verified_at: '2026-12-01T00:00:00.000Z',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-10T00:00:00.000Z',
    },
    {
      id: fakeUnratedBizId,
      slug: 'acme-studio-vn',
      name: 'Acme Studio',
      legal_name: null,
      primary_type: 'service_provider',
      business_roles: ['service_provider'],
      country_code: 'VN',
      website_url: 'https://acmestudio.vn',
      primary_domain: 'acmestudio.vn',
      additional_domains: [],
      logo_url: null,
      description: null,
      verification_status: 'verified',
      domain_verified_at: null,
      verified_at: '2026-12-02T00:00:00.000Z',
      created_at: '2026-12-02T00:00:00.000Z',
      updated_at: '2026-12-10T00:00:00.000Z',
    },
    {
      id: fakePendingBizId,
      slug: 'pending-biz',
      name: 'Pending Business',
      legal_name: null,
      primary_type: 'seller',
      business_roles: ['seller'],
      country_code: 'VN',
      website_url: 'https://pending.example.vn',
      primary_domain: 'pending.example.vn',
      additional_domains: [],
      logo_url: null,
      description: null,
      verification_status: 'pending',
      domain_verified_at: null,
      verified_at: null,
      created_at: '2026-12-02T00:00:00.000Z',
      updated_at: '2026-12-10T00:00:00.000Z',
    },
  ];

  const stubBusinessListings: Array<Record<string, unknown>> = [
    {
      id: '55555555-5555-4555-8555-555555555551',
      business_id: fakeBizId,
      item_id: fakeOrgItemId,
      master_product_id: null,
      merchant_id: null,
      listing_kind: 'organization',
      relationship_role: 'owner',
      title: 'CellphoneS Vietnam',
      category_slug: 'chains',
      summary: 'Official organization listing',
      website_url: 'https://cellphones.com.vn',
      address: null,
      province: null,
      price_vnd: null,
      status: 'approved',
      created_at: '2026-12-02T00:00:00.000Z',
      updated_at: '2026-12-10T00:00:00.000Z',
    },
    {
      id: '55555555-5555-4555-8555-555555555552',
      business_id: fakeBizId,
      item_id: null,
      master_product_id: null,
      merchant_id: null,
      listing_kind: 'product',
      relationship_role: 'authorized_seller',
      title: 'iPhone 17 Pro',
      category_slug: 'smartphones',
      summary: 'Authorized retail listing',
      website_url: 'https://cellphones.com.vn/iphone-17-pro',
      address: null,
      province: null,
      price_vnd: 29_990_000,
      status: 'approved',
      created_at: '2026-12-03T00:00:00.000Z',
      updated_at: '2026-12-10T00:00:00.000Z',
    },
  ];

  const stubBusinessItems: Array<Record<string, unknown>> = [
    {
      id: fakeOrgItemId,
      slug: 'cellphones-com-vn',
      name: 'CellphoneS Vietnam',
      entity_type: 'organization',
      category_id: null,
      thumbnail: null,
      average_rating: 4.5,
      user_rating_weighted: 4.6,
      authentic_review_count: 128,
      total_reviews: 140,
      min_price: null,
    },
  ];

  let exactListingCountOverride: number | null = null;
  let exactListingCountError = false;
  const fakeBusinessClient = {
    schema: () => ({
      from: (table: string) => {
        const filters: Array<(row: Record<string, unknown>) => boolean> = [];
        let headCountMode = false;
        const execute = () => {
          const source =
            table === 'businesses'
              ? stubBusinessRows
              : table === 'business_listings'
                ? stubBusinessListings
                : table === 'items'
                  ? stubBusinessItems
                  : [];
          return source.filter((row) => filters.every((fn) => fn(row)));
        };
        const resolveResult = () => {
          if (headCountMode) {
            if (exactListingCountError) {
              return { data: null, count: null, error: { message: 'boom' } };
            }
            const rows = execute();
            return {
              data: null,
              count:
                exactListingCountOverride !== null
                  ? exactListingCountOverride
                  : rows.length,
              error: null,
            };
          }
          return { data: execute(), error: null };
        };
        const builder = {
          select: (
            _columns?: string,
            opts?: { count?: string; head?: boolean }
          ) => {
            if (opts?.head && opts?.count === 'exact') {
              headCountMode = true;
            }
            return builder;
          },
          eq: (col: string, val: unknown) => {
            filters.push((row) => row[col] === val);
            return builder;
          },
          in: (col: string, vals: readonly unknown[]) => {
            filters.push((row) => vals.includes(row[col]));
            return builder;
          },
          order: () => builder,
          limit: (n: number) =>
            Promise.resolve({ data: execute().slice(0, n), error: null }),
          range: (from: number, to: number) =>
            Promise.resolve({
              data: execute().slice(from, to + 1),
              error: null,
            }),
          maybeSingle: () =>
            Promise.resolve({ data: execute()[0] ?? null, error: null }),
          then: <TResult1 = ReturnType<typeof resolveResult>>(
            onfulfilled?:
              | ((
                  value: ReturnType<typeof resolveResult>
                ) => TResult1 | PromiseLike<TResult1>)
              | null,
            onrejected?:
              ((reason: unknown) => TResult1 | PromiseLike<TResult1>) | null
          ) => Promise.resolve(resolveResult()).then(onfulfilled, onrejected),
        };
        return builder;
      },
    }),
  } as unknown as BusinessesClient;

  const ratedBusinessCard: BusinessTruthCardData = {
    type: 'business',
    slug: 'cellphones-com-vn',
    name: 'CellphoneS Vietnam',
    primaryDomain: 'cellphones.com.vn',
    primaryType: 'seller',
    countryCode: 'VN',
    isDomainVerified: true,
    approvedListingCount: 2,
    approvedListingCountCapped: false,
    ratingValue5: 4.6,
    reviewCount: 128,
  };

  const unratedBusinessCard: BusinessTruthCardData = {
    type: 'business',
    slug: 'acme-studio-vn',
    name: 'Acme Studio',
    primaryDomain: 'acmestudio.vn',
    primaryType: 'service_provider',
    countryCode: 'VN',
    isDomainVerified: false,
    approvedListingCount: 0,
    approvedListingCountCapped: false,
    ratingValue5: null,
    reviewCount: 0,
  };

  // Defense-in-depth: resolveOgBusinessTypeLabel handles unexpected runtime locales cleanly.
  assert.equal(
    resolveOgBusinessTypeLabel('seller', 'zz' as unknown as 'vi'),
    'Nhà bán lẻ'
  );

  try {
    setBusinessesTestOverrides({ readClient: fakeBusinessClient });

    // Render HTML & PNG for rated and unrated business cards across all 3 locales & 2 formats.
    for (const locale of ['vi', 'en'] as const) {
      const ratedHtml = renderToStaticMarkup(
        buildOgTruthCardElement(ratedBusinessCard, 'og', locale)
      );
      assert.ok(ratedHtml.includes('CellphoneS Vietnam'));
      assert.ok(ratedHtml.includes('cellphones.com.vn'));
      assert.ok(ratedHtml.includes('/businesses/cellphones-com-vn'));
      assert.ok(
        ratedHtml.includes('<svg'),
        `Rated business card (${locale}) must render inline 5-star SVG icon`
      );
      const expectedStarNumber = locale === 'en' ? '4.6' : '4,6';
      assert.ok(
        ratedHtml.includes(expectedStarNumber),
        `Rated business card (${locale}) must display ${expectedStarNumber}`
      );
      // Neutral review count wording (never claims all reviews are verified).
      assertHtmlExcludesAll(
        ratedHtml,
        [
          ...FORBIDDEN_ORG_RETAIL_TOKENS,
          'verified review',
          'đánh giá đã xác thực',
          'ověřených recenzí',
        ],
        `businessCard(${locale})`
      );

      const unratedHtml = renderToStaticMarkup(
        buildOgTruthCardElement(unratedBusinessCard, 'og', locale)
      );
      assert.ok(unratedHtml.includes('Acme Studio'));
      assert.ok(unratedHtml.includes('acmestudio.vn'));
      assert.equal(
        unratedHtml.includes('<svg'),
        false,
        `Unrated business card (${locale}) must not render star icon`
      );
      assertHtmlExcludesAll(
        unratedHtml,
        ['/10', '0/22'],
        `unratedBusinessCard(${locale})`
      );

      // Lower-bound indicator when listing count hits detail page cap without exact count.
      const cappedHtml = renderToStaticMarkup(
        buildOgTruthCardElement(
          {
            ...ratedBusinessCard,
            approvedListingCount: 100,
            approvedListingCountCapped: true,
          },
          'og',
          locale
        )
      );
      assert.ok(
        cappedHtml.includes('100+'),
        `Capped business card (${locale}) must display 100+ lower-bound count`
      );
    }

    // Defense-in-depth: out-of-range rating (> 5) must be ignored rather than rendered.
    const invalidScaleHtml = renderToStaticMarkup(
      buildOgTruthCardElement(
        {
          ...ratedBusinessCard,
          ratingValue5: 8.6,
        },
        'og',
        'en'
      )
    );
    assert.equal(invalidScaleHtml.includes('8.6'), false);
    assert.equal(invalidScaleHtml.includes('/10'), false);
    assert.equal(invalidScaleHtml.includes('<svg'), false);

    // Numeric business names (e.g. "365") are preserved while CJK names fall back to domain without duplication.
    const numericBizHtml = renderToStaticMarkup(
      buildOgTruthCardElement(
        {
          ...unratedBusinessCard,
          name: '365',
        },
        'og',
        'en'
      )
    );
    assert.ok(numericBizHtml.includes('>365<'));
    assert.ok(numericBizHtml.includes('acmestudio.vn'));

    for (const cjkName of ['株式会社テスト', 'ホテル 123']) {
      const cjkBizHtml = renderToStaticMarkup(
        buildOgTruthCardElement(
          {
            ...unratedBusinessCard,
            name: cjkName,
          },
          'og',
          'en'
        )
      );
      assert.equal(
        cjkBizHtml.split('acmestudio.vn').length - 1,
        1,
        `Fallback title for ${cjkName} must show domain once without duplicating subtitle`
      );
    }

    await assertPngRendersCleanly(ratedBusinessCard, 'business-rated');
    await assertPngRendersCleanly(unratedBusinessCard, 'business-unrated');

    // End-to-end HTTP route checks exercising defaultResolveBusinessTruthCard via default resolver.
    const bizLimiter = new BoundedSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 60,
      maxBuckets: 100,
    });
    const bizOkRes = await handleOgTruthCardRequest(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=vi',
        { headers: { 'x-forwarded-for': '203.0.113.240' } }
      ),
      {
        resolveProduct: defaultResolveProductTruthCard,
        resolveVersus: defaultResolveVersusTruthCard,
        resolveDeals: async () => {
          throw new Error('Unexpected resolveDeals call in business OG test');
        },
        rateLimiter: bizLimiter,
      }
    );
    assert.equal(bizOkRes.status, 200);
    assert.equal(bizOkRes.headers.get('content-type'), 'image/png');
    assert.equal(
      bizOkRes.headers.get('cache-control'),
      'public, s-maxage=3600, stale-while-revalidate=86400'
    );
    assert.ok(
      (bizOkRes.headers.get('content-disposition') ?? '').includes(
        'rate-truth-card-business-cellphones-com-vn.png'
      )
    );
    const bizOkBytes = Buffer.from(await bizOkRes.arrayBuffer());
    assert.ok(bizOkBytes.subarray(0, 8).equals(PNG_MAGIC));
    const bizOkMeta = await sharp(bizOkBytes).metadata();
    assert.equal(bizOkMeta.width, OG_TRUTH_CARD_WIDTH);
    assert.equal(bizOkMeta.height, OG_TRUTH_CARD_HEIGHT);

    // Unrated verified business renders cleanly via GET.
    const unratedRes = await GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=business&slug=acme-studio-vn&locale=en',
        { headers: { 'x-forwarded-for': '203.0.113.239' } }
      )
    );
    assert.equal(unratedRes.status, 200);
    assert.equal(unratedRes.headers.get('content-type'), 'image/png');

    // Detail page cap (>100 approved listings) queries exact count cleanly and also tolerates count query failure.
    const extraListings = Array.from({ length: 105 }, (_, i) => ({
      ...stubBusinessListings[1],
      id: `55555555-5555-4555-8555-${String(100000000000 + i)}`,
      title: `Product ${i}`,
    }));
    stubBusinessListings.push(...extraListings);
    exactListingCountOverride = 150;
    const largeBizRes = await GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en',
        { headers: { 'x-forwarded-for': '203.0.113.238' } }
      )
    );
    assert.equal(largeBizRes.status, 200);
    assert.equal(
      largeBizRes.headers.get('cache-control'),
      'public, s-maxage=3600, stale-while-revalidate=86400'
    );
    exactListingCountError = true;
    const largeBizFallbackRes = await GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en',
        { headers: { 'x-forwarded-for': '203.0.113.237' } }
      )
    );
    assert.equal(largeBizFallbackRes.status, 200);
    assert.equal(largeBizFallbackRes.headers.get('cache-control'), 'no-store');
    exactListingCountOverride = null;
    exactListingCountError = false;
    stubBusinessListings.splice(2);

    const bizSocialRes = await GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en&format=social&download=1',
        { headers: { 'x-forwarded-for': '203.0.113.241' } }
      )
    );
    assert.equal(bizSocialRes.status, 200);
    assert.equal(bizSocialRes.headers.get('content-type'), 'image/png');
    assert.equal(
      bizSocialRes.headers.get('content-disposition'),
      'attachment; filename="rate-truth-card-business-cellphones-com-vn-4x5.png"'
    );
    const bizSocialBytes = Buffer.from(await bizSocialRes.arrayBuffer());
    const bizSocialMeta = await sharp(bizSocialBytes).metadata();
    assert.equal(bizSocialMeta.width, SOCIAL_TRUTH_CARD_WIDTH);
    assert.equal(bizSocialMeta.height, SOCIAL_TRUTH_CARD_HEIGHT);

    // Unknown and unverified business slugs return clean 404 (never 500).
    for (const [idx, missingSlug] of [
      'unknown-business',
      'pending-biz',
    ].entries()) {
      const notFoundRes = await GET(
        new NextRequest(
          `https://rate.vn/api/v1/rate/og?type=business&slug=${missingSlug}&locale=vi`,
          { headers: { 'x-forwarded-for': `203.0.113.${242 + idx}` } }
        )
      );
      assert.equal(notFoundRes.status, 404);
      assert.equal(
        notFoundRes.headers.get('cache-control'),
        'public, max-age=0, s-maxage=60'
      );
    }

    // Invalid query params return clean 400 (never 500).
    const badBizRes = await GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=business&slug=../bad&locale=vi',
        { headers: { 'x-forwarded-for': '203.0.113.244' } }
      )
    );
    assert.equal(badBizRes.status, 400);
    assert.equal(badBizRes.headers.get('cache-control'), 'no-store');

    // Missing DB client / env returns 503 no-store instead of poisoning CDN with a false 404.
    setBusinessesTestOverrides({ readClient: null });
    const missingDbRes = await GET(
      new NextRequest(
        'https://rate.vn/api/v1/rate/og?type=business&slug=cellphones-com-vn&locale=en',
        { headers: { 'x-forwarded-for': '203.0.113.245' } }
      )
    );
    assert.equal(missingDbRes.status, 503);
    assert.equal(missingDbRes.headers.get('cache-control'), 'no-store');
    assert.equal(missingDbRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    const missingDbBody = (await missingDbRes.json()) as {
      error?: string;
    };
    assert.equal(
      missingDbBody.error,
      'Business directory is temporarily unavailable.'
    );
  } finally {
    resetBusinessesTestOverrides();
  }

  // DOS/Rate#7245: Bank-savings OG item picks the nearest fresh term when the
  // 12-month offer is older than 14 days, and falls back to stored-price pick
  // only when no fresh variant exists.
  {
    const { defaultResolveProductTruthCard } = await import('../route');
    const prevMasters = stubMasters;
    const prevItems = stubItems;
    const prevCategories = stubCategories;
    const prevTrustOffers = stubTrustOffers;
    const prevProducts = stubProducts;
    const catId = '00000000-0000-4000-8000-000000007245';
    const freshItemId = '00000000-0000-4000-8000-000000007246';
    const staleItemId = '00000000-0000-4000-8000-000000007247';
    const partialFailItemId = '00000000-0000-4000-8000-000000007252';
    const v12FreshTestId = '00000000-0000-4000-8000-000000007248';
    const v6FreshTestId = '00000000-0000-4000-8000-000000007249';
    const v12AllStaleId = '00000000-0000-4000-8000-000000007250';
    const v6AllStaleId = '00000000-0000-4000-8000-000000007251';
    const v12FailId = '00000000-0000-4000-8000-000000007253';
    const v6OkId = '00000000-0000-4000-8000-000000007254';
    const nowMs = Date.now();
    const staleIso = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString();
    const freshIso = new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString();

    stubCategories = [...prevCategories, { id: catId, slug: 'bank-savings' }];
    stubItems = [
      {
        id: freshItemId,
        item_key: 'og_7245_fresh_fallback_bank',
        slug: 'og-7245-fresh-fallback-bank',
        name: 'OG7245 Savings VND 12 tháng',
        brand: 'OGBank',
        category_id: catId,
        entity_type: 'service',
        status: 'published',
        default_variant_id: v12FreshTestId,
        price_variant_count: 2,
      },
      {
        id: staleItemId,
        item_key: 'og_7245_all_stale_bank',
        slug: 'og-7245-all-stale-bank',
        name: 'OG7245 All Stale Savings VND',
        brand: 'OGBank',
        category_id: catId,
        entity_type: 'service',
        status: 'published',
        default_variant_id: v12AllStaleId,
        price_variant_count: 2,
      },
      {
        id: partialFailItemId,
        item_key: 'og_bank_partial_fail',
        slug: 'og-7245-partial-fail-bank',
        name: 'OG7245 Partial Fail Savings VND 12 tháng',
        brand: 'OGBank',
        category_id: catId,
        entity_type: 'service',
        status: 'published',
        default_variant_id: v12FailId,
        price_variant_count: 2,
      },
    ];
    stubMasters = [
      ...prevMasters,
      makeMasterRow({
        id: v12FreshTestId,
        item_id: freshItemId,
        slug: 'og-7245-fresh-fallback-12m',
        name: 'OG7245 Savings 12 tháng',
        brand: 'OGBank',
        category_id: catId,
        entity_type: 'service',
        variant_key: '12-thang',
        variant_name: '12 tháng',
        min_price: 5.9,
        max_price: 6.1,
        merchant_count: 1,
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        specifications: {
          custom_fields: { tenor_months: 12, tenor_label: '12 tháng' },
        },
      }),
      makeMasterRow({
        id: v6FreshTestId,
        item_id: freshItemId,
        slug: 'og-7245-fresh-fallback-6m',
        name: 'OG7245 Savings 6 tháng',
        brand: 'OGBank',
        category_id: catId,
        entity_type: 'service',
        variant_key: '6-thang',
        variant_name: '6 tháng',
        min_price: 5.1,
        max_price: 5.3,
        merchant_count: 1,
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        specifications: {
          custom_fields: { tenor_months: 6, tenor_label: '6 tháng' },
        },
      }),
      makeMasterRow({
        id: v12AllStaleId,
        item_id: staleItemId,
        slug: 'og-7245-all-stale-12m',
        name: 'OG7245 All Stale Savings 12 tháng',
        brand: 'OGBank',
        category_id: catId,
        entity_type: 'service',
        variant_key: '12-thang',
        variant_name: '12 tháng',
        min_price: 5.8,
        max_price: 6.0,
        merchant_count: 1,
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        specifications: {
          custom_fields: { tenor_months: 12, tenor_label: '12 tháng' },
        },
      }),
      makeMasterRow({
        id: v6AllStaleId,
        item_id: staleItemId,
        slug: 'og-7245-all-stale-6m',
        name: 'OG7245 All Stale Savings 6 tháng',
        brand: 'OGBank',
        category_id: catId,
        entity_type: 'service',
        variant_key: '6-thang',
        variant_name: '6 tháng',
        min_price: 4.9,
        max_price: 5.1,
        merchant_count: 1,
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        specifications: {
          custom_fields: { tenor_months: 6, tenor_label: '6 tháng' },
        },
      }),
      makeMasterRow({
        id: v12FailId,
        item_id: partialFailItemId,
        slug: 'og-7245-partial-fail-12m',
        name: 'OG7245 Partial Fail Savings 12 tháng',
        brand: 'OGBank',
        category_id: catId,
        entity_type: 'service',
        variant_key: '12-thang',
        variant_name: '12 tháng',
        min_price: 5.9,
        max_price: 6.1,
        merchant_count: 1,
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        specifications: {
          custom_fields: { tenor_months: 12, tenor_label: '12 tháng' },
        },
      }),
      makeMasterRow({
        id: v6OkId,
        item_id: partialFailItemId,
        slug: 'og-7245-partial-fail-6m',
        name: 'OG7245 Partial Fail Savings 6 tháng',
        brand: 'OGBank',
        category_id: catId,
        entity_type: 'service',
        variant_key: '6-thang',
        variant_name: '6 tháng',
        min_price: 5.2,
        max_price: 5.4,
        merchant_count: 1,
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        specifications: {
          custom_fields: { tenor_months: 6, tenor_label: '6 tháng' },
        },
      }),
    ];
    const savingsOffers = [
      {
        id: 'offer-7245-12m-stale',
        cluster_id: v12FreshTestId,
        merchant_id: 'merchant-og-7245',
        platform: 'bank_direct',
        availability: 'in_stock',
        currency: 'PCT',
        price_current: 5.9,
        last_crawled_at: staleIso,
      },
      {
        id: 'offer-7245-6m-fresh',
        cluster_id: v6FreshTestId,
        merchant_id: 'merchant-og-7245',
        platform: 'bank_direct',
        availability: 'in_stock',
        currency: 'PCT',
        price_current: 5.1,
        last_crawled_at: freshIso,
      },
      {
        id: 'offer-7245-all-stale-12m',
        cluster_id: v12AllStaleId,
        merchant_id: 'merchant-og-7245',
        platform: 'bank_direct',
        availability: 'in_stock',
        currency: 'PCT',
        price_current: 5.8,
        last_crawled_at: staleIso,
      },
      {
        id: 'offer-7245-all-stale-6m',
        cluster_id: v6AllStaleId,
        merchant_id: 'merchant-og-7245',
        platform: 'bank_direct',
        availability: 'in_stock',
        currency: 'PCT',
        price_current: 4.9,
        last_crawled_at: staleIso,
      },
      {
        id: 'offer-7245-partial-fail-12m',
        cluster_id: v12FailId,
        merchant_id: 'merchant-og-7245',
        platform: 'bank_direct',
        availability: 'in_stock',
        currency: 'PCT',
        price_current: 5.9,
        last_crawled_at: freshIso,
      },
      {
        id: 'offer-7245-partial-fail-6m',
        cluster_id: v6OkId,
        merchant_id: 'merchant-og-7245',
        platform: 'bank_direct',
        availability: 'in_stock',
        currency: 'PCT',
        price_current: 5.2,
        last_crawled_at: freshIso,
      },
    ];
    stubTrustOffers = [...prevTrustOffers, ...savingsOffers];
    stubProducts = [...prevProducts, ...savingsOffers];

    try {
      const freshCard = await defaultResolveProductTruthCard(
        'og-7245-fresh-fallback-bank',
        null,
        'vi'
      );
      assert.ok(freshCard, 'fresh savings item OG card should resolve');
      assert.equal(freshCard.currency, 'PCT');
      assert.equal(
        freshCard.minPriceVnd,
        5.1,
        'stale 12-month offer (>14 days) should fall back to the fresh 6-month rate'
      );
      assert.equal(
        freshCard.name.includes('6 tháng'),
        true,
        `expected OG card name to match picked 6-month term, got: ${freshCard.name}`
      );
      assert.equal(
        freshCard.name.includes('12 tháng'),
        false,
        `stale 12-month term must not remain in OG card name, got: ${freshCard.name}`
      );

      const allStaleCard = await defaultResolveProductTruthCard(
        'og-7245-all-stale-bank',
        null,
        'vi'
      );
      assert.ok(allStaleCard, 'all-stale savings item OG card should resolve');
      assert.equal(
        allStaleCard.name.includes('12 tháng'),
        true,
        `when no fresh variant exists, fallback keeps stored-price 12-month pick, got: ${allStaleCard.name}`
      );

      // When reading one savings term throws transiently while another succeeds,
      // the OG route marks the response degraded (Cache-Control: no-store) so
      // social crawlers do not cache the fallback term.
      failOfferClusterId = v12FailId;
      const partialFailRes = await GET(
        new NextRequest(
          'https://rate.vn/api/v1/rate/og?type=product&slug=og-7245-partial-fail-bank&locale=vi',
          { headers: { 'x-forwarded-for': '203.0.113.249' } }
        )
      );
      assert.equal(partialFailRes.status, 200);
      assert.equal(
        partialFailRes.headers.get('cache-control'),
        'no-store',
        'partial savings term read failure must serve no-store'
      );
    } finally {
      failOfferClusterId = null;
      stubMasters = prevMasters;
      stubItems = prevItems;
      stubCategories = prevCategories;
      stubTrustOffers = prevTrustOffers;
      stubProducts = prevProducts;
    }
  }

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
