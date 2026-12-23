import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTranslator } from 'next-intl';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import {
  buildCatalogCsvRow,
  buildCatalogJsonProductEntry,
  buildCatalogMarkdown,
} from '../../components/leaderboard/CategoryCatalogToolbar';
import {
  CATALOG_TOOLBAR_ROW_FIELDS,
  toCatalogToolbarRow,
} from '../catalog-toolbar-row';
import {
  buildRadarIndex,
  getRadarSignal,
  slimRadarForSlugs,
} from '../deal-radar';
import type { ItemCatalogRow } from '../item-directory';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformDealRadarResponse,
  CrossPlatformPriceSpreadItem,
} from '../../server/rate/deals';

// DOS/Rate#3147: the category page sends the toolbar a slim copy of its rows
// and of the deal radar payload (about 200 KB raw of the HTML before). The
// exports must come out byte for byte the same as from the full inputs.
console.warn('🧪 category toolbar slim props suite (DOS/Rate#3147)');

function row(over: Record<string, unknown>): ItemCatalogRow {
  return {
    id: 'id-x',
    category_id: 'c28b70ea-3dd2-4932-a57f-57b5bc4411cd',
    brand: 'Apple',
    model: 'iPhone 16',
    variant_name: '128GB',
    model_key: 'apple:iphone-16:128gb',
    name: 'Apple iPhone 16',
    slug: 'apple-iphone-16-128gb',
    description: 'long text',
    ram_gb: 8,
    storage_gb: 128,
    screen_size_inch: 6.1,
    battery_mah: 3561,
    has_5g: true,
    specifications: { category_slug: 'smartphones' },
    key_specs: { chip: 'A18', camera: '48MP' },
    images: ['a.jpg', 'b.jpg', 'c.jpg'],
    thumbnail: 'a.jpg',
    colors: ['Black', 'White'],
    min_price: 21990000,
    max_price: 25990000,
    merchant_count: 8,
    total_reviews: 236,
    average_rating: 4.5,
    status: 'published',
    metadata: { category_slug: 'smartphones' },
    created_at: '',
    updated_at: '',
    entity_type: 'product',
    expert_rating: 8.6,
    expert_review_summary: null,
    expert_criteria_scores: { a: 1 },
    user_rating_weighted: 4.1,
    authentic_review_count: 34,
    spec_provenance: {},
    rating_score: 4.2,
    rating_weight_sum: 18.25,
    criteria_scores: { b: 2 },
    item_id: 'item-1',
    variant_key: '128gb',
    sort_order: null,
    expert_source_count: 3,
    expert_score_origin: 'external_expert',
    item_slug: 'apple-iphone-16',
    item_variants: [
      {
        id: 'id-x',
        variant_key: '128gb',
        variant_name: '128GB',
        storage_gb: 128,
        min_price: 21990000,
      },
    ],
    ...over,
  } as unknown as ItemCatalogRow;
}

const rows: ItemCatalogRow[] = [
  row({}),
  row({
    slug: 'samsung-galaxy-s25-256gb',
    item_slug: 'samsung-galaxy-s25',
    name: 'Samsung Galaxy S25',
    brand: 'Samsung',
    model: 'Galaxy S25',
    rating_score: null,
    user_rating_weighted: 3.9,
    expert_rating: null,
    min_price: 18990000,
  }),
  row({
    slug: 'xiaomi-redmi-a7-64gb',
    item_slug: undefined,
    name: 'Xiaomi Redmi A7',
    brand: 'Xiaomi',
    model: 'Redmi A7',
    rating_score: null,
    user_rating_weighted: null,
    total_reviews: 0,
    average_rating: 5,
    authentic_review_count: 0,
    metadata: {},
    specifications: {},
  }),
  row({
    slug: 'vinfast-vf3-eco',
    item_slug: 'vinfast-vf3',
    name: 'VinFast VF3',
    brand: 'VinFast',
    model: 'VF3',
    metadata: { currency: 'PCT' },
    min_price: 5,
    max_price: 9,
  }),
  row({ slug: 'no-signal-phone', item_slug: 'no-signal', name: 'No Signal' }),
];

const deal = (
  slug: string,
  savings: number,
  verdict: string,
  price: number
): CrossPlatformDealRadarItem =>
  ({
    id: `deal-${slug}-${price}`,
    verdict,
    verdictBadgeVi: 'Giá tốt',
    productSlug: slug,
    productName: slug,
    brand: 'X',
    categorySlug: 'smartphones',
    productHref: `/smartphones/${slug}`,
    imageUrl: null,
    platform: 'shopee',
    merchantId: 'm1',
    merchantName: 'Shop A',
    isOfficialMall: true,
    merchantRiskScore: 3,
    offerUrl: `https://example.test/${slug}`,
    currency: 'VND',
    priceCurrent: price,
    priceOriginal: price * 2,
    marketMedianPrice: price * 1.5,
    marketMinPrice: price,
    marketMaxPrice: price * 2,
    savingsVsMedianVnd: 1,
    savingsVsMedianPct: savings,
    marketOfferCount: 5,
    claimedDiscountPct: 30,
    fakeMarkupPct: 12.5,
    jreviewsScore10: 8,
    explanationVi: 'giải thích dài '.repeat(10),
  }) as unknown as CrossPlatformDealRadarItem;

const spread = (slug: string, pct: number): CrossPlatformPriceSpreadItem =>
  ({
    id: `spread-${slug}-${pct}`,
    productSlug: slug,
    spreadPct: pct,
    currency: 'VND',
    minPrice: 1,
    maxPrice: 2,
  }) as unknown as CrossPlatformPriceSpreadItem;

const payload = {
  totalOffersAnalyzed: 999,
  genuineDeals: [
    // two deals for one slug: the stronger saving wins in the index
    deal('apple-iphone-16-128gb', 8.5, 'genuine_deal', 21_000_000),
    deal('apple-iphone-16-128gb', 14.2, 'genuine_all_time_low', 20_000_000),
    deal('samsung-galaxy-s25-256gb', 6, 'genuine_deal', 18_000_000),
    deal('not-on-this-page', 40, 'genuine_deal', 1_000_000),
  ],
  fakeSaleTraps: [
    deal('samsung-galaxy-s25-256gb', 0, 'fake_sale_trap', 17_000_000),
    deal('xiaomi-redmi-a7-64gb', 0, 'fake_sale_trap', 2_000_000),
  ],
  priceSpreadLeaders: [
    spread('apple-iphone-16-128gb', 22.4),
    spread('apple-iphone-16-128gb', 31.1),
    spread('vinfast-vf3-eco', 4),
    spread('not-on-this-page', 90),
  ],
} as unknown as CrossPlatformDealRadarResponse;

delete (rows[2] as { item_slug?: string }).item_slug;
delete (rows[2] as { expert_score_origin?: string }).expert_score_origin;
const slugs = rows.map((r) => r.slug);

function run(
  fullRows: ItemCatalogRow[],
  slimRows: ReturnType<typeof toCatalogToolbarRow>[],
  fullPayload: CrossPlatformDealRadarResponse,
  slimPayload: CrossPlatformDealRadarResponse | null,
  itemSlugBySlug: Record<string, string>
) {
  const fullIndex = buildRadarIndex(fullPayload);
  const slimIndex = buildRadarIndex(slimPayload);
  const out: Record<string, unknown> = {};
  for (const [name, list, index] of [
    ['full', fullRows, fullIndex],
    ['slim', slimRows, slimIndex],
  ] as const) {
    const radarFor = (slug: string) => getRadarSignal(index, slug);
    const csv = list.map((p, i) =>
      buildCatalogCsvRow(
        p as never,
        i + 1,
        'smartphones',
        radarFor(p.slug),
        itemSlugBySlug
      )
    );
    const json = list.map((p, i) =>
      buildCatalogJsonProductEntry(
        p as never,
        i + 1,
        radarFor(p.slug),
        itemSlugBySlug,
        'smartphones'
      )
    );
    const md: string[] = [];
    for (const [locale, messages] of [
      ['en', enMessages],
      ['vi', viMessages],
    ] as const) {
      const t = createTranslator({
        locale,
        messages: messages as never,
        namespace: 'catalog' as never,
      });
      md.push(
        buildCatalogMarkdown(
          list as never,
          'Smartphones',
          radarFor,
          locale,
          t as never,
          'smartphones'
        )
      );
    }
    out[name] = { csv, json, md };
  }
  return out as { full: unknown; slim: unknown };
}

function main() {
  const itemSlugBySlug = Object.fromEntries(
    rows.filter((r) => r.item_slug).map((r) => [r.slug, r.item_slug as string])
  );
  const slimRows = rows.map(toCatalogToolbarRow);
  const slimPayload = slimRadarForSlugs(payload, slugs);
  assert.ok(slimPayload, 'a slim payload for a payload');

  // 1. Exports (CSV rows, JSON entries, Markdown in two locales) unchanged.
  const result = run(rows, slimRows, payload, slimPayload, itemSlugBySlug);
  assert.deepEqual(result.slim, result.full, 'exports match the full inputs');
  const signal = (slug: string) =>
    getRadarSignal(buildRadarIndex(slimPayload), slug);
  assert.equal(signal('apple-iphone-16-128gb').verdict, 'genuine_deal');
  assert.equal(signal('apple-iphone-16-128gb').savingsPct, 14.2);
  assert.equal(signal('apple-iphone-16-128gb').spreadPct, 31.1);
  assert.equal(signal('samsung-galaxy-s25-256gb').fakeMarkupPct, 12.5);
  assert.equal(signal('no-signal-phone').verdict, 'none');
  assert.equal(signal('vinfast-vf3-eco').currency, 'VND', 'currency kept');
  assert.deepEqual(
    slimRows.map((r) => r.slug).map((s) => signal(s).currency),
    slugs.map((s) => getRadarSignal(buildRadarIndex(payload), s).currency),
    'the signal currency matches the full payload'
  );
  assert.match(
    JSON.stringify((result.slim as { md: string[] }).md),
    /Cross-platform low \(-14\.2%\)/,
    'the multi-platform floor label survives the slim payload'
  );

  // 2. The slim copies are small: no offer URL, merchant or explanation.
  const slimJson = JSON.stringify(slimPayload);
  assert.doesNotMatch(slimJson, /example\.test|Shop A|giải thích|offerUrl/);
  assert.ok(
    slimJson.length < JSON.stringify(payload).length / 4,
    'slim payload is a fraction of the full one'
  );
  assert.ok(
    !slimPayload.genuineDeals.some((d) => d.productSlug === 'not-on-this-page'),
    'a product not on the page is dropped'
  );
  const slimRowJson = JSON.stringify(slimRows[0]);
  assert.doesNotMatch(slimRowJson, /key_specs|images|colors|item_variants/);
  assert.deepEqual(
    Object.keys(slimRows[0] ?? {}).sort(),
    [...CATALOG_TOOLBAR_ROW_FIELDS].sort(),
    'a row keeps exactly the toolbar fields'
  );
  assert.ok(
    !('item_slug' in (slimRows[2] ?? {})) &&
      !('expert_score_origin' in (slimRows[2] ?? {})),
    'an absent field stays absent'
  );

  // 3. Edge cases keep their meaning.
  assert.equal(slimRadarForSlugs(null, slugs), null, 'no payload stays null');
  assert.equal(slimRadarForSlugs(undefined, slugs), null);
  const empty = slimRadarForSlugs(payload, []);
  assert.deepEqual(empty, {
    genuineDeals: [],
    fakeSaleTraps: [],
    priceSpreadLeaders: [],
  });
  const hostile = slimRadarForSlugs(payload, [
    '__proto__',
    'constructor',
    '',
    'apple-iphone-16-128gb',
    'apple-iphone-16-128gb',
  ]);
  assert.equal(hostile?.genuineDeals.length, 1, 'duplicates and bad slugs');

  // 4. Card links prefetch on intent. A plain Link in a card prefetched the
  // product page of every card in view and pulled its route chunks (about 109
  // KB of JS and 40 KB of RSC a card on /smartphones, DOS/Rate#3147).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const card = readFileSync(
    path.join(here, '../../components/product/ProductCard.tsx'),
    'utf8'
  );
  assert.doesNotMatch(card, /<Link[\s>]/, 'no plain Link in a product card');
  // 4 IntentLinks: media, title, viewDetails CTA, priceHistory CTA (variant pills removed in #4649).
  assert.equal((card.match(/<IntentLink[\s>]/g) ?? []).length, 4);

  console.warn('✅ category toolbar slim props suite passed (DOS/Rate#3147)');
}

main();
