import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { MasterProduct } from '@repo/shared-data';
import {
  catalogRowSlug,
  countBrandsByItem,
  displayPlaceBrand,
  groupRowsByItem,
  hasDistinctVariantPrices,
  itemSizeChips,
  resolveVariantLabelKind,
  sumCountsByItemRow,
  sortItemRows,
  sitemapRowsByItem,
  type ItemLinkInput,
} from '../item-directory';
import {
  isCleanCategorySampleImageUrl,
  resolveCategoryRepresentativeThumbnail,
} from '../rate-api';

// One card, one leaderboard slot, one brand count and one sitemap URL per
// Item (DOS/Rate#1155).

const row = (
  id: string,
  slug: string,
  minPrice: number,
  maxPrice = minPrice,
  extra: Partial<MasterProduct> = {}
): MasterProduct =>
  ({
    id,
    slug,
    name: slug,
    brand: 'Apple',
    min_price: minPrice,
    max_price: maxPrice,
    merchant_count: 1,
    ...extra,
  }) as MasterProduct;

function main() {
  console.warn('🧪 item directory suite (DOS/Rate#1155)');

  const iphone: ItemLinkInput = {
    item: {
      id: 'item-15',
      slug: 'apple-iphone-15',
      name: 'Apple iPhone 15',
      merchant_count: 7,
    },
    variants: [
      {
        id: 'm-128',
        variant_key: '128gb',
        storage_gb: 128,
        min_price: 18_000_000,
      },
      {
        id: 'm-256',
        variant_key: '256gb',
        storage_gb: 256,
        min_price: 21_000_000,
      },
    ],
  };
  const links = new Map<string, ItemLinkInput>([
    ['m-128', iphone],
    ['m-256', iphone],
  ]);

  // Ranked order kept: the Item sits where its best variant ranked.
  const grouped = groupRowsByItem(
    [
      row('m-256', 'apple-iphone-15-256gb', 21_000_000, 23_000_000),
      row('m-other', 'samsung-galaxy-s24', 19_000_000),
      row('m-128', 'apple-iphone-15-128gb', 18_000_000, 19_500_000),
    ],
    links
  );
  assert.deepEqual(
    grouped.map((r) => r.id),
    ['m-128', 'm-other'],
    'one row per Item, where its best-ranked variant was, standing for its cheapest size'
  );
  const card = grouped[0]!;
  assert.equal(card.name, 'Apple iPhone 15');
  assert.equal(
    card.slug,
    'apple-iphone-15-128gb',
    'compare and watch keys are the cheapest variant, whose price the card shows'
  );
  assert.equal(card.item_slug, 'apple-iphone-15');
  assert.equal(card.min_price, 18_000_000, 'from price over its variants');
  assert.equal(card.max_price, 23_000_000);
  assert.equal(card.merchant_count, 7, 'Item merchants, all listings');
  assert.equal(catalogRowSlug(card), 'apple-iphone-15');
  assert.equal(catalogRowSlug(grouped[1]!), 'samsung-galaxy-s24');
  assert.equal(grouped[1]!.item_slug, undefined, 'no Item: row unchanged');

  // A variant with no price does not zero the Item's "from" price.
  const unpriced = groupRowsByItem(
    [row('m-128', 'a', 0), row('m-256', 'b', 21_000_000)],
    links
  );
  assert.equal(unpriced[0]!.min_price, 21_000_000);

  // No links (flag off or unlinked masters): rows as they were.
  const plain = [row('x', 'x', 1), row('y', 'y', 2)];
  assert.deepEqual(groupRowsByItem(plain, new Map()), plain);

  // Size chips: sized variants only, and only when there is a choice.
  assert.deepEqual(
    itemSizeChips(card, '/smartphones/apple-iphone-15', (gb) => `${gb}GB`),
    [
      { label: '128GB', href: '/smartphones/apple-iphone-15?v=128gb' },
      { label: '256GB', href: '/smartphones/apple-iphone-15?v=256gb' },
    ]
  );
  assert.deepEqual(
    itemSizeChips(
      { ...card, item_variants: [card.item_variants![0]!] },
      '/x',
      String
    ),
    []
  );
  assert.deepEqual(
    itemSizeChips(
      {
        ...card,
        item_variants: [
          { id: 'u', variant_key: 'unknown', storage_gb: null, min_price: 0 },
          { id: 's', variant_key: 'standard', storage_gb: null, min_price: 0 },
        ],
      },
      '/x',
      String
    ),
    [],
    'earbuds and other sizeless Items get no chips'
  );
  assert.deepEqual(itemSizeChips(grouped[1]!, '/x', String), []);
  // One chip per label: a later connectivity axis (Q3) reads the same.
  assert.deepEqual(
    itemSizeChips(
      {
        ...card,
        item_variants: [
          ...card.item_variants!,
          {
            id: 'm-256c',
            variant_key: '256gb-cellular',
            storage_gb: 256,
            min_price: 0,
          },
        ],
      },
      '/x',
      (gb) => `${gb}GB`
    ).map((c) => c.href),
    ['/x?v=128gb', '/x?v=256gb']
  );

  // A ?storage= filter keeps only the matching sizes' chips (#1290) and
  // narrows hasDistinctVariantPrices accordingly (DOS/Rate#2057).
  assert.deepEqual(
    itemSizeChips(card, '/x', (gb) => `${gb}GB`, [128]),
    [],
    'one matching size is no choice'
  );
  assert.equal(
    itemSizeChips(card, '/x', (gb) => `${gb}GB`, [128, 256]).length,
    2
  );
  assert.equal(hasDistinctVariantPrices(card), true);
  assert.equal(hasDistinctVariantPrices(card, [128]), false);
  assert.equal(hasDistinctVariantPrices(card, 128), false);
  assert.equal(hasDistinctVariantPrices(card, [128, 256]), true);
  assert.equal(hasDistinctVariantPrices(card, [128, 512]), false);
  assert.equal(hasDistinctVariantPrices(card, []), true);
  assert.equal(hasDistinctVariantPrices(card, null), true);

  // Reviews kept out of an Item's rating are all its sizes' (#1275).
  assert.deepEqual(
    sumCountsByItemRow(grouped, { 'm-128': 2, 'm-256': 3, 'm-other': 1 }),
    { 'm-128': 5, 'm-256': 3, 'm-other': 1 }
  );

  // Brand facets: one count per Item, not per variant.
  assert.deepEqual(
    countBrandsByItem([
      { brand: 'apple', key: 'item:15' },
      { brand: 'Apple', key: 'item:15' },
      { brand: 'Apple', key: 'item:16' },
      { brand: 'Samsung', key: 'master:s24' },
      { brand: ' ', key: 'master:blank' },
    ]),
    [
      { name: 'Apple', count: 2 },
      { name: 'Samsung', count: 1 },
    ]
  );

  // A place brand carrying a foreign branch label is no facet and is cleaned for display
  // (DOS/Rate#2200: a Thu Duc gym branded "Anytime Fitness Sec-7 Dwarka Delhi").
  const gymRows = [
    { brand: 'Anytime Fitness', key: 'item:vo-thi-sau' },
    { brand: 'Anytime Fitness Sec-7 Dwarka Delhi', key: 'item:thao-dien' },
  ];
  assert.deepEqual(countBrandsByItem(gymRows, { placeCategory: true }), [
    { name: 'Anytime Fitness', count: 1 },
  ]);
  // Not a place category: nothing is dropped, whatever the brand looks like.
  assert.deepEqual(
    countBrandsByItem([
      { brand: 'Samsung Sec 5 Store', key: 'item:a' },
      { brand: 'Samsung Sec 5 Store', key: 'item:b' },
    ]),
    [{ name: 'Samsung Sec 5 Store', count: 2 }]
  );
  // A real Indian-named venue stays a facet in a place category.
  assert.deepEqual(
    countBrandsByItem(
      [
        { brand: 'The Delhi Indian Restaurant', key: 'item:r1' },
        { brand: 'Taj Mumbai', key: 'item:r2' },
      ],
      { placeCategory: true }
    ),
    [
      { name: 'Taj Mumbai', count: 1 },
      { name: 'The Delhi Indian Restaurant', count: 1 },
    ]
  );
  assert.equal(
    displayPlaceBrand('Anytime Fitness Sec-7 Dwarka Delhi'),
    'Anytime Fitness'
  );
  assert.equal(displayPlaceBrand('Anytime Fitness'), 'Anytime Fitness');
  assert.equal(
    displayPlaceBrand('The Delhi Indian Restaurant'),
    'The Delhi Indian Restaurant'
  );
  assert.equal(displayPlaceBrand('Taj Mumbai'), 'Taj Mumbai');
  assert.equal(displayPlaceBrand(null), null);
  assert.equal(displayPlaceBrand(undefined), null);

  // Sitemap: one Item URL, dated by its newest variant.
  const slugs = new Map([
    ['apple-iphone-15-128gb', 'apple-iphone-15'],
    ['apple-iphone-15-256gb', 'apple-iphone-15'],
  ]);
  assert.deepEqual(
    sitemapRowsByItem(
      [
        { slug: 'apple-iphone-15-128gb', updated_at: '2026-10-01T00:00:00Z' },
        { slug: 'galaxy-s24', updated_at: '2026-10-02T00:00:00Z' },
        { slug: 'apple-iphone-15-256gb', updated_at: '2026-10-05T00:00:00Z' },
      ],
      slugs
    ),
    [
      { slug: 'apple-iphone-15', updated_at: '2026-10-05T00:00:00Z' },
      { slug: 'galaxy-s24', updated_at: '2026-10-02T00:00:00Z' },
    ]
  );

  // Price sorts follow the Item's "from" price, not its first variant: a
  // descending read meets an Item's dearest size first (Codex review).
  const desc = groupRowsByItem(
    [
      row('m-256', 'a-256', 30_000_000),
      row('m-other', 'b', 20_000_000),
      row('m-128', 'a-128', 5_000_000),
    ],
    links
  );
  assert.deepEqual(
    sortItemRows(desc, 'price_desc').map((r) => r.id),
    ['m-other', 'm-128']
  );
  assert.deepEqual(
    sortItemRows(
      [
        { ...row('few', 'few', 1), merchant_count: 2 },
        { ...card, merchant_count: 7 },
      ],
      'merchants_desc'
    ).map((r) => r.id),
    ['m-128', 'few'],
    'merchant sort by the count the card shows'
  );
  assert.deepEqual(
    sortItemRows(
      [row('z', 'z', 0), row('y', 'y', 2), row('x', 'x', 1)],
      'price_asc'
    ).map((r) => r.id),
    ['x', 'y', 'z'],
    'unpriced rows last'
  );
  assert.deepEqual(
    sortItemRows(desc, 'rating_desc').map((r) => r.id),
    desc.map((r) => r.id),
    'other sorts keep the read order'
  );

  // Non-storage multi-variant service Items (DOS/Rate#2057):
  // vps-hosting (5 plans -> 3 concise chips + "+2" overflow),
  // bank-savings (6 tenors -> 3 concise chips + "+3" overflow),
  // internet-telecom (3 plans -> all 3 chips without overflow).
  const hostvnLink: ItemLinkInput = {
    item: {
      id: 'item-hostvn',
      slug: 'hostvn-vps-hosting',
      name: 'HOSTVN',
      merchant_count: 1,
    },
    variants: [
      {
        id: 'hv-1',
        variant_key: 'cloud-1gb',
        variant_name: 'Cloud 1GB',
        storage_gb: null,
        min_price: 90_000,
      },
      {
        id: 'hv-2',
        variant_key: 'cloud-2gb',
        variant_name: 'Cloud 2GB',
        storage_gb: null,
        min_price: 180_000,
      },
      {
        id: 'hv-4',
        variant_key: 'cloud-4gb',
        variant_name: 'Cloud 4GB',
        storage_gb: null,
        min_price: 360_000,
      },
      {
        id: 'hv-8',
        variant_key: 'cloud-8gb',
        variant_name: 'Cloud 8GB',
        storage_gb: null,
        min_price: 720_000,
      },
      {
        id: 'hv-16',
        variant_key: 'cloud-16gb',
        variant_name: 'Cloud 16GB',
        storage_gb: null,
        min_price: 1_200_000,
      },
    ],
  };
  const hostvnGrouped = groupRowsByItem(
    [
      row('hv-16', 'hostvn-vps-hosting-cloud-16gb', 1_200_000, 1_200_000, {
        brand: 'HOSTVN',
      }),
      row('hv-1', 'hostvn-vps-hosting-cloud-1gb', 90_000, 90_000, {
        brand: 'HOSTVN',
      }),
    ],
    new Map([
      ['hv-16', hostvnLink],
      ['hv-1', hostvnLink],
    ])
  );
  assert.equal(hostvnGrouped.length, 1);
  const hostvnCard = hostvnGrouped[0]!;
  assert.equal(hostvnCard.name, 'HOSTVN');
  assert.equal(hostvnCard.min_price, 90_000);
  assert.equal(hostvnCard.max_price, 1_200_000);
  assert.equal(hostvnCard.item_variants?.[0]?.variant_name, 'Cloud 1GB');
  assert.equal(hasDistinctVariantPrices(hostvnCard), true);
  assert.deepEqual(
    itemSizeChips(
      hostvnCard,
      '/vps-hosting/hostvn-vps-hosting',
      (gb) => `${gb}GB`
    ),
    [
      {
        label: 'Cloud 1GB',
        href: '/vps-hosting/hostvn-vps-hosting?v=cloud-1gb',
      },
      {
        label: 'Cloud 2GB',
        href: '/vps-hosting/hostvn-vps-hosting?v=cloud-2gb',
      },
      {
        label: 'Cloud 4GB',
        href: '/vps-hosting/hostvn-vps-hosting?v=cloud-4gb',
      },
      {
        label: '+2',
        href: '/vps-hosting/hostvn-vps-hosting',
      },
    ]
  );

  // bank-savings with PCT rates: distinct positive rates trigger "From" and compact chips.
  const acbCard = {
    ...row('acb-1', 'acb-vnd-savings-1-thang', 3.5, 5.5, { brand: 'ACB' }),
    item_slug: 'acb-vnd-savings',
    item_variants: [
      {
        id: 'a1',
        variant_key: '1-thang',
        variant_name: '1 tháng',
        storage_gb: null,
        min_price: 3.5,
      },
      {
        id: 'a3',
        variant_key: '3-thang',
        variant_name: '3 tháng',
        storage_gb: null,
        min_price: 3.9,
      },
      {
        id: 'a6',
        variant_key: '6-thang',
        variant_name: '6 tháng',
        storage_gb: null,
        min_price: 4.7,
      },
      {
        id: 'a12',
        variant_key: '12-thang',
        variant_name: '12 tháng',
        storage_gb: null,
        min_price: 5.2,
      },
      {
        id: 'a24',
        variant_key: '24-thang',
        variant_name: '24 tháng',
        storage_gb: null,
        min_price: 5.5,
      },
    ],
  };
  assert.equal(hasDistinctVariantPrices(acbCard), true);
  assert.deepEqual(
    itemSizeChips(acbCard, '/bank-savings/acb-vnd-savings', String),
    [
      { label: '1 tháng', href: '/bank-savings/acb-vnd-savings?v=1-thang' },
      { label: '3 tháng', href: '/bank-savings/acb-vnd-savings?v=3-thang' },
      { label: '6 tháng', href: '/bank-savings/acb-vnd-savings?v=6-thang' },
      { label: '+2', href: '/bank-savings/acb-vnd-savings' },
    ]
  );

  // internet-telecom with 3 plans renders all 3 chips without overflow.
  const fptCard = {
    ...row('fpt-1', 'fpt-telecom-internet-giga', 180_000, 320_000, {
      brand: 'FPT Telecom',
    }),
    item_slug: 'fpt-telecom-internet',
    item_variants: [
      {
        id: 'f1',
        variant_key: 'giga',
        variant_name: 'Giga',
        storage_gb: null,
        min_price: 180_000,
      },
      {
        id: 'f2',
        variant_key: 'sky',
        variant_name: 'Sky',
        storage_gb: null,
        min_price: 225_000,
      },
      {
        id: 'f3',
        variant_key: 'meta',
        variant_name: 'Meta',
        storage_gb: null,
        min_price: 320_000,
      },
    ],
  };
  assert.deepEqual(
    itemSizeChips(fptCard, '/internet-telecom/fpt-telecom-internet', String),
    [
      { label: 'Giga', href: '/internet-telecom/fpt-telecom-internet?v=giga' },
      { label: 'Sky', href: '/internet-telecom/fpt-telecom-internet?v=sky' },
      { label: 'Meta', href: '/internet-telecom/fpt-telecom-internet?v=meta' },
    ]
  );

  // Malformed variant_key (underscore) and placeholder keys are skipped; overlong labels are truncated.
  const edgeNonStorage = {
    ...row('e1', 'svc-a', 100_000, 100_000),
    item_slug: 'svc',
    item_variants: [
      {
        id: 'b1',
        variant_key: 'bad_underscore',
        variant_name: 'Bad',
        storage_gb: null,
        min_price: 100_000,
      },
      {
        id: 'b2',
        variant_key: 'unknown',
        variant_name: 'Unknown',
        storage_gb: null,
        min_price: 100_000,
      },
      {
        id: 'g1',
        variant_key: 'starter',
        variant_name: 'Standard',
        storage_gb: null,
        min_price: 100_000,
      },
      {
        id: 'g2',
        variant_key: 'enterprise-ultra',
        variant_name: 'Gói Combo Super Internet 1000Mbps + TV',
        storage_gb: null,
        min_price: 100_000,
      },
    ],
  };
  assert.equal(
    hasDistinctVariantPrices(edgeNonStorage),
    false,
    'identical variant prices do not count as distinct'
  );
  const edgeChips = itemSizeChips(edgeNonStorage, '/vps-hosting/svc', String);
  assert.equal(edgeChips.length, 2);
  assert.equal(
    edgeChips[0]!.label,
    'starter',
    'placeholder variant_name falls back to variant_key'
  );
  assert.ok(edgeChips[1]!.label.endsWith('…'));
  assert.ok(edgeChips[1]!.label.length <= 22);

  // Dedupe nonStorageChips by cleanKey, never by truncated display label (DOS/Rate#2057).
  const sharedPrefixLongPlans = {
    ...row('lp1', 'isp-a', 200_000, 350_000),
    item_slug: 'isp',
    item_variants: [
      {
        id: 'lp-a',
        variant_key: 'combo-super-internet-a',
        variant_name: 'Gói Combo Super Internet 1000Mbps A',
        storage_gb: null,
        min_price: 200_000,
      },
      {
        id: 'lp-a-dup',
        variant_key: 'combo-super-internet-a',
        variant_name: 'Gói Combo Super Internet 1000Mbps A',
        storage_gb: null,
        min_price: 200_000,
      },
      {
        id: 'lp-b',
        variant_key: 'combo-super-internet-b',
        variant_name: 'Gói Combo Super Internet 1000Mbps B',
        storage_gb: null,
        min_price: 350_000,
      },
    ],
  };
  assert.deepEqual(
    itemSizeChips(sharedPrefixLongPlans, '/internet-telecom/isp', String).map(
      (c) => c.href
    ),
    [
      '/internet-telecom/isp?v=combo-super-internet-a',
      '/internet-telecom/isp?v=combo-super-internet-b',
    ],
    'distinct keys sharing a truncated prefix must not collapse'
  );

  // Category-aware variant aria-label classification (DOS/Rate#2057).
  for (const storageCat of [
    'smartphones',
    '/smartphones',
    'laptops',
    'tablets',
    'smartwatches',
    null,
    undefined,
  ]) {
    assert.equal(
      resolveVariantLabelKind(storageCat),
      'storage',
      String(storageCat)
    );
  }
  for (const serviceCat of [
    'vps-hosting',
    '/vps-hosting',
    'bank-savings',
    'internet-telecom',
    'credit-cards',
  ]) {
    assert.equal(resolveVariantLabelKind(serviceCat), 'plans', serviceCat);
  }
  for (const otherCat of [
    'cafes',
    '/cafes',
    'earbuds',
    'monitors',
    'tvs',
    'restaurants',
  ]) {
    assert.equal(resolveVariantLabelKind(otherCat), 'options', otherCat);
  }

  // Verify locale keys exist across vi/en/cs and stay non-empty.
  for (const locale of ['vi', 'en'] as const) {
    const msgs = JSON.parse(
      readFileSync(
        new URL(`../../../locales/${locale}.json`, import.meta.url),
        'utf8'
      )
    ) as {
      productDetail: Record<string, string>;
      productCard: Record<string, string>;
    };
    assert.ok(
      msgs.productDetail.itemVariantLabel?.trim(),
      `${locale}: itemVariantLabel`
    );
    assert.ok(
      msgs.productDetail.itemVariantLabelPlans?.trim(),
      `${locale}: itemVariantLabelPlans`
    );
    assert.ok(
      msgs.productDetail.itemVariantLabelOptions?.trim(),
      `${locale}: itemVariantLabelOptions`
    );
    assert.ok(msgs.productCard.sizesLabel?.trim(), `${locale}: sizesLabel`);
    assert.ok(msgs.productCard.plansLabel?.trim(), `${locale}: plansLabel`);
    assert.ok(msgs.productCard.optionsLabel?.trim(), `${locale}: optionsLabel`);
    for (const fallbackKey of [
      'fallbackProductBrandCat',
      'fallbackProductCat',
      'fallbackProductBrand',
      'fallbackPlaceBrandCat',
      'fallbackPlaceCat',
      'fallbackServiceBrandCat',
      'fallbackServiceCat',
      'fallbackOrgCat',
      'fallbackGeneric',
    ]) {
      assert.ok(
        msgs.productCard[fallbackKey]?.trim(),
        `${locale}: productCard.${fallbackKey}`
      );
    }
  }

  // DOS/Rate#4163: groupRowsByItem preserves canonical item.description over variant description,
  // and backfills non-empty variant description when a cheaper variant has null description.
  const sharedItem1Link: ItemLinkInput = {
    item: {
      id: 'item-1',
      slug: 'iphone-16-pro',
      name: 'iPhone 16 Pro',
      merchant_count: 3,
      description: 'Canonical rate.items short description.',
    },
    variants: [
      {
        id: 'mp-256',
        variant_key: '256gb',
        storage_gb: 256,
        min_price: 28_990_000,
      },
      {
        id: 'mp-128',
        variant_key: '128gb',
        storage_gb: 128,
        min_price: 24_990_000,
      },
    ],
  };
  const descLinks = new Map<string, ItemLinkInput>([
    ['mp-256', sharedItem1Link],
    ['mp-128', sharedItem1Link],
  ]);
  const groupedWithItemDesc = groupRowsByItem(
    [
      row('mp-256', 'iphone-16-pro-256gb', 28_990_000, 29_990_000, {
        description: 'Variant 256GB description',
      }),
      row('mp-128', 'iphone-16-pro-128gb', 24_990_000, 25_990_000, {
        description: 'Variant 128GB description',
      }),
    ],
    descLinks
  );
  assert.equal(
    groupedWithItemDesc[0]?.description,
    'Canonical rate.items short description.'
  );

  const sharedItem2Link: ItemLinkInput = {
    item: {
      id: 'item-2',
      slug: 'galaxy-s25',
      name: 'Galaxy S25',
      merchant_count: 2,
      description: null,
    },
    variants: [
      {
        id: 'mp-rich',
        variant_key: '512gb',
        storage_gb: 512,
        min_price: 26_990_000,
      },
      {
        id: 'mp-cheap',
        variant_key: '256gb',
        storage_gb: 256,
        min_price: 22_990_000,
      },
    ],
  };
  const nullItemDescLinks = new Map<string, ItemLinkInput>([
    ['mp-rich', sharedItem2Link],
    ['mp-cheap', sharedItem2Link],
  ]);
  const groupedBackfillDesc = groupRowsByItem(
    [
      row('mp-rich', 'galaxy-s25-512gb', 26_990_000, 27_990_000, {
        description: 'Backfilled from first variant with description.',
      }),
      row('mp-cheap', 'galaxy-s25-256gb', 22_990_000, 23_990_000, {
        description: null,
      }),
    ],
    nullItemDescLinks
  );
  assert.equal(
    groupedBackfillDesc[0]?.description,
    'Backfilled from first variant with description.'
  );

  // DOS/Rate#4163: category representative photo resolver prefers studio cutouts and rejects promo banners.
  assert.equal(
    resolveCategoryRepresentativeThumbnail(
      'smartphones',
      'https://cdn.example.com/noisy-promo-banner.jpg'
    ),
    '/img/devices/apple-iphone-16-pro-max-256gb.jpg'
  );
  assert.equal(
    isCleanCategorySampleImageUrl(
      'https://cdn.example.com/flash-sale-voucher-frame.jpg'
    ),
    false
  );
  assert.equal(
    isCleanCategorySampleImageUrl(
      'https://cdn.example.com/products/lg-oled-c4-front.webp'
    ),
    true
  );
  assert.equal(
    resolveCategoryRepresentativeThumbnail(
      'tvs',
      'https://cdn.example.com/flash-sale-banner.jpg'
    ),
    null
  );
  assert.equal(
    resolveCategoryRepresentativeThumbnail(
      'tvs',
      'https://cdn.example.com/products/lg-oled-c4-front.webp'
    ),
    'https://cdn.example.com/products/lg-oled-c4-front.webp'
  );

  // DOS/Rate#6277: case-insensitive unsafe-key folding and lone-surrogate stripping on copied keys.
  const dirtyKeys = [
    '__PROTO__',
    'Constructor',
    '__pro\uD800to__',
    '__PRO\uD800TO__',
    'con\uD800structor',
    '\uD800',
    '\uDC00',
  ];
  const dirtyRow = row('m-128', 'apple-iphone-15-128gb', 18_000_000);
  const dirtyRecord = dirtyRow as unknown as Record<string, unknown>;
  dirtyRecord.safeField = 'real';
  for (const key of dirtyKeys) {
    Object.defineProperty(dirtyRecord, key, {
      value: 'polluted',
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  Object.defineProperty(dirtyRecord, 'safe\uD800Field', {
    value: 'shadow',
    enumerable: true,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(dirtyRecord, 'clean\uD800Extra', {
    value: 'kept',
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const [sanitizedCard] = groupRowsByItem([dirtyRow], links) as Array<
    Record<string, unknown>
  >;
  assert.ok(sanitizedCard);
  for (const key of dirtyKeys) {
    assert.equal(
      Object.hasOwn(sanitizedCard, key),
      false,
      `groupRowsByItem must omit ${key}`
    );
  }
  assert.equal(Object.hasOwn(sanitizedCard, '__proto__'), false);
  assert.equal(Object.hasOwn(sanitizedCard, 'constructor'), false);
  assert.equal(Object.hasOwn(sanitizedCard, ''), false);
  assert.equal(sanitizedCard.safeField, 'real');
  assert.equal(Object.hasOwn(sanitizedCard, 'safe\uD800Field'), false);
  assert.equal(sanitizedCard.cleanExtra, 'kept');
  assert.equal(Object.hasOwn(sanitizedCard, 'clean\uD800Extra'), false);

  const dirtyCounts: Record<string, number> = { 'm-128': 3 };
  for (const key of dirtyKeys) {
    Object.defineProperty(dirtyCounts, key, {
      value: 99,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  Object.defineProperty(dirtyCounts, 'm-\uD800128', {
    value: 77,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(dirtyCounts, 'm-\uD800extra', {
    value: 5,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const sanitizedCounts = sumCountsByItemRow([], dirtyCounts);
  for (const key of dirtyKeys) {
    assert.equal(
      Object.hasOwn(sanitizedCounts, key),
      false,
      `sumCountsByItemRow must omit ${key}`
    );
  }
  assert.equal(Object.hasOwn(sanitizedCounts, '__proto__'), false);
  assert.equal(Object.hasOwn(sanitizedCounts, 'constructor'), false);
  assert.equal(Object.hasOwn(sanitizedCounts, ''), false);
  assert.equal(sanitizedCounts['m-128'], 3);
  assert.equal(Object.hasOwn(sanitizedCounts, 'm-\uD800128'), false);
  assert.equal(sanitizedCounts['m-extra'], 5);
  assert.equal(Object.hasOwn(sanitizedCounts, 'm-\uD800extra'), false);

  console.warn('  ✅ item directory suite passed');
}

main();
