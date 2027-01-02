/**
 * Item web data layer behind RATE_ITEM_MODEL (DOS/Rate#1153). rate.items does
 * not exist in prod yet (#1150), so the flag-on path runs against a stubbed
 * PostgREST built from the M1+M2 draft in PR #1242.
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import enMessages from '../../../../locales/en.json';
import { formatNumber } from '../../../lib/locale-format';
import { assertLinearTime } from '../../../lib/__tests__/timing';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const ITEM_ID = '11111111-1111-4111-8111-111111111153';
const LEGACY_ITEM_ID = '11111111-1111-4111-8111-111111111154';
const LEGACY_MASTER_ID = '22222222-2222-4222-8222-222222222999';
const V128 = '22222222-2222-4222-8222-222222222128';
const V256 = '22222222-2222-4222-8222-222222222256';
const UNKNOWN_LISTING = '33333333-3333-4333-8333-333333333333';
const MERCHANT = '44444444-4444-4444-8444-444444444444';

const itemRow = {
  id: ITEM_ID,
  item_key: 'apple:iphone-16',
  slug: 'apple-iphone-16',
  name: 'Apple iPhone 16',
  brand: 'Apple',
  model: 'iPhone 16',
  category_id: null,
  default_variant_id: V256,
  min_price: 21990000,
  max_price: 25990000,
  price_variant_count: 2,
  merchant_count: 3,
  listing_count: 4,
  unknown_variant_listing_count: 1,
  updated_at: '2026-10-29T00:00:00Z',
};
const variantRow = (id: string, gb: number, sort: number | null) => ({
  id,
  item_id: ITEM_ID,
  slug: `apple-iphone-16-${gb}gb`,
  name: `Apple iPhone 16 ${gb}GB`,
  variant_key: `${gb}gb`,
  variant_name: `${gb}GB`,
  sort_order: sort,
  storage_gb: gb,
  min_price: gb === 128 ? 21990000 : 24990000,
  max_price: gb === 128 ? 23990000 : 25990000,
  merchant_count: 2,
});

const CAT_PHONES = '55555555-5555-4555-8555-000000000001';
const CAT_TABLETS = '55555555-5555-4555-8555-000000000002';
const CAT_OTHER = '55555555-5555-4555-8555-000000000003';
const CAT_NEW = '55555555-5555-4555-8555-000000000004';
let calls: string[] = [];
// Answer as a database without M1+M2 (PostgREST schema-cache miss).
let schemaMissing = false;
// Answer as a database whose master_products lacks the M2 columns.
let variantColumnsMissing = false;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url
  );
  calls.push(`${url.pathname}?${decodeURIComponent(url.search)}`);
  const q = decodeURIComponent(url.search);
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-range': '0-0/*' },
    });
  const offset = Number(url.searchParams.get('offset') ?? 0);
  if (offset > 0) return json([]);
  if (schemaMissing && url.pathname === '/rest/v1/items') {
    return new Response(
      JSON.stringify({
        code: 'PGRST205',
        message: "Could not find the table 'rate.items' in the schema cache",
      }),
      { status: 404, headers: { 'content-type': 'application/json' } }
    );
  }
  if (variantColumnsMissing && url.pathname === '/rest/v1/master_products') {
    return new Response(
      JSON.stringify({
        code: '42703',
        message: 'column master_products.sort_order does not exist',
      }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
  }
  switch (url.pathname) {
    case '/rest/v1/categories':
      // A category the cached list does not know yet, read by id.
      if (q.includes(`id=eq.${CAT_NEW}`)) return json([{ slug: 'tablets' }]);
      return json([
        { id: CAT_PHONES, slug: 'smartphones' },
        { id: CAT_TABLETS, slug: 'tablets' },
        { id: CAT_OTHER, slug: 'printers' },
      ]);
    case '/rest/v1/items':
      // An Item's slug from before a re-key (DOS/Rate#2279).
      if (q.includes('"previous_slugs":["apple-iphone-15"]')) {
        return json([itemRow]);
      }
      // A previous slug whose Item has no published variant.
      if (q.includes('"previous_slugs":["legacy-old-slug"]')) {
        return json([
          {
            ...itemRow,
            id: LEGACY_ITEM_ID,
            slug: 'legacy-non-colon-phone',
            default_variant_id: LEGACY_MASTER_ID,
          },
        ]);
      }
      if (
        q.includes('slug=eq.apple-iphone-16&') ||
        q.endsWith('slug=eq.apple-iphone-16')
      )
        return json([itemRow]);
      if (q.includes(`id=eq.${ITEM_ID}`)) return json([itemRow]);
      if (
        q.includes('slug=eq.legacy-non-colon-phone') ||
        q.includes(`id=eq.${LEGACY_ITEM_ID}`)
      ) {
        return json([
          {
            ...itemRow,
            id: LEGACY_ITEM_ID,
            item_key: 'legacy_non_colon_phone',
            slug: 'legacy-non-colon-phone',
            name: 'Legacy Non Colon Phone',
            default_variant_id: LEGACY_MASTER_ID,
            price_variant_count: 1,
          },
        ]);
      }
      return json([]);
    case '/rest/v1/master_products':
      if (q.includes('slug=eq.apple-iphone-16-128gb'))
        return json([{ ...variantRow(V128, 128, null), status: 'published' }]);
      if (q.includes('slug=eq.apple-iphone-16-unknown'))
        return json([
          {
            ...variantRow(V128, 128, null),
            slug: 'apple-iphone-16-unknown',
            variant_key: 'unknown',
            storage_gb: null,
            status: 'archived',
          },
        ]);
      // A published master the backfill has not linked to an Item yet.
      if (q.includes('slug=eq.samsung-galaxy-s24-256gb'))
        return json([
          {
            ...variantRow(V128, 256, null),
            item_id: null,
            slug: 'samsung-galaxy-s24-256gb',
            status: 'published',
          },
        ]);
      // A published legacy non-colon master linked to a variant-less Item by M1+M2.
      if (q.includes('slug=eq.legacy-non-colon-phone'))
        return json([
          {
            ...variantRow(LEGACY_MASTER_ID, 256, null),
            item_id: LEGACY_ITEM_ID,
            slug: 'legacy-non-colon-phone',
            variant_key: null,
            variant_name: null,
            storage_gb: null,
            status: 'published',
          },
        ]);
      if (q.includes(`item_id=eq.${ITEM_ID}`))
        return json([variantRow(V256, 256, null), variantRow(V128, 128, null)]);
      if (q.includes(`item_id=eq.${LEGACY_ITEM_ID}`)) return json([]);
      return json([]);
    case '/rest/v1/products':
      if (
        q.includes(`item_id=eq.${ITEM_ID}`) &&
        q.includes('cluster_id=is.null')
      )
        return json([{ id: UNKNOWN_LISTING, availability: 'in_stock' }]);
      return json([]);
    case '/rest/v1/v_products_with_merchant_trust':
      if (q.includes(UNKNOWN_LISTING))
        return json([
          {
            id: UNKNOWN_LISTING,
            cluster_id: null,
            merchant_id: MERCHANT,
            platform: 'shopee',
            title: 'iPhone 16 chính hãng',
            price_current: 20990000,
            price_original: null,
            stock: 5,
            rating_star: 5,
            rating_count: 1,
            url: 'https://shopee.vn/product/1/2',
            merchant_name: 'Shop',
            merchant_is_official: false,
            merchant_trust_score: 90,
          },
        ]);
      return json([]);
    default:
      return json([]);
  }
}) as typeof fetch;

async function main() {
  console.warn('🧪 Item web data layer suite (DOS/Rate#1153)');
  const flag = await import('../item-model');
  const { planItemRoute, resolveWebItemModelMode, sanitizeVariantParam } = flag;

  // 1. Always-on Item Model: unset/off/unknown resolve to 'item', only nullable_variant opts in.
  assert.equal(resolveWebItemModelMode(undefined), 'item');
  assert.equal(resolveWebItemModelMode(''), 'item');
  assert.equal(resolveWebItemModelMode('off'), 'item');
  assert.equal(resolveWebItemModelMode('ITEM'), 'item');
  assert.equal(resolveWebItemModelMode('nullable-variant'), 'nullable_variant');
  assert.equal(resolveWebItemModelMode('on'), 'item');
  assert.equal(sanitizeVariantParam(['256GB']), '256gb');
  assert.equal(sanitizeVariantParam('../x'), null);

  // 2. Always-on when env is unset or 'off': routes and cache tags work unconditionally.
  delete process.env.RATE_ITEM_MODEL;
  const { resolveItemRoute } = await import('../item-route');
  const { resolveRevalidationTargets, productCacheTag } =
    await import('../cache-tags');
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'apple-iphone-16-128gb',
      categoryBasePath: '/smartphones',
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16?v=128gb' }
  );
  process.env.RATE_ITEM_MODEL = 'off';
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'apple-iphone-16-128gb',
      categoryBasePath: '/smartphones',
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16?v=128gb' }
  );
  delete process.env.RATE_ITEM_MODEL;
  assert.ok(
    resolveRevalidationTargets({
      slugs: ['apple-iphone-16-128gb'],
    }).tags.includes(productCacheTag('apple-iphone-16'))
  );

  // 3. Route plans (Q1).
  const { sortItemVariants } = await import('../../../lib/rate-api');
  const item = { ...itemRow } as never;
  const variants = sortItemVariants([
    variantRow(V256, 256, null),
    variantRow(V128, 128, null),
  ] as never);
  assert.deepEqual(
    variants.map((v) => v.variant_key),
    ['128gb', '256gb'],
    'sized variants by storage'
  );
  const base = { categoryBasePath: '/smartphones', variants };
  assert.deepEqual(
    planItemRoute({
      ...base,
      resolution: null,
      requestedSlug: 'x',
      requestedVariant: null,
    }),
    { kind: 'not_found' }
  );
  assert.deepEqual(
    planItemRoute({
      ...base,
      resolution: {
        kind: 'variant',
        item,
        variant: variants[0]!,
        retired: false,
      },
      requestedSlug: 'apple-iphone-16-128gb',
      requestedVariant: null,
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16?v=128gb' }
  );
  // A single-variant Item that shares its variant's slug renders, no loop.
  const shared = { ...variants[0]!, slug: 'apple-iphone-16' };
  assert.equal(
    planItemRoute({
      ...base,
      resolution: { kind: 'variant', item, variant: shared, retired: false },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: null,
    }).kind,
    'render'
  );
  // An Item slug with capitals on the product route: the old variant URL
  // 308s to the Item URL, which renders, so there is no loop (#1383).
  const capsItem = { ...itemRow, slug: 'Apple-iPhone-16' } as never;
  assert.deepEqual(
    planItemRoute({
      ...base,
      resolution: {
        kind: 'variant',
        item: capsItem,
        variant: variants[0]!,
        retired: false,
      },
      requestedSlug: 'apple-iphone-16-128gb',
      requestedVariant: null,
    }),
    { kind: 'redirect', to: '/smartphones/Apple-iPhone-16?v=128gb' }
  );
  assert.equal(
    planItemRoute({
      ...base,
      resolution: { kind: 'item', item: capsItem, variant: null },
      requestedSlug: 'Apple-iPhone-16',
      requestedVariant: null,
    }).kind,
    'render'
  );
  const render = (v: string | null, vs = variants) =>
    planItemRoute({
      ...base,
      variants: vs,
      resolution: { kind: 'item', item, variant: null },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: v,
    });
  assert.deepEqual(render('128gb'), {
    kind: 'render',
    variantSlug: 'apple-iphone-16-128gb',
    itemSlug: 'apple-iphone-16',
    variantKey: '128gb',
    item,
    variants,
  });
  assert.equal(
    (render(null) as { variantKey: string }).variantKey,
    '256gb',
    'default variant'
  );
  assert.equal(
    (render('1024gb') as { variantKey: string }).variantKey,
    '256gb',
    'an unknown ?v= falls back to the default'
  );
  assert.equal(render(null, []).kind, 'not_found');
  // A sold-out default size (256gb) gives way to the first priced one.
  assert.equal(
    (
      render(
        null,
        variants.map((v) => (v.id === V256 ? { ...v, min_price: 0 } : v))
      ) as { variantKey: string }
    ).variantKey,
    '128gb'
  );
  // A retired size redirects to the Item with no size preselected.
  assert.deepEqual(
    planItemRoute({
      ...base,
      resolution: {
        kind: 'variant',
        item,
        variant: {
          ...variants[0]!,
          slug: 'apple-iphone-16-unknown',
          variant_key: 'unknown',
        },
        retired: true,
      },
      requestedSlug: 'apple-iphone-16-unknown',
      requestedVariant: null,
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16' }
  );
  // The Item's own category wins over the requested one (DOS/Rate#1281).
  assert.deepEqual(
    planItemRoute({
      ...base,
      categoryBasePath: '/tablets',
      itemCategoryPath: '/smartphones',
      resolution: { kind: 'item', item, variant: null },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: null,
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16' },
    'a phone Item under /tablets 308s to /smartphones'
  );
  assert.deepEqual(
    planItemRoute({
      ...base,
      categoryBasePath: '/tablets',
      itemCategoryPath: '/smartphones',
      resolution: {
        kind: 'variant',
        item,
        variant: variants[0]!,
        retired: false,
      },
      requestedSlug: 'apple-iphone-16-128gb',
      requestedVariant: null,
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16?v=128gb' },
    'an old variant URL under another category 308s to the Item category'
  );
  assert.deepEqual(
    planItemRoute({
      ...base,
      categoryBasePath: '/tablets',
      itemCategoryPath: '/smartphones',
      resolution: { kind: 'variant', item, variant: shared, retired: false },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: null,
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16?v=128gb' },
    'a shared-slug Item under another category 308s too, no loop'
  );
  assert.equal(
    planItemRoute({
      ...base,
      itemCategoryPath: '/smartphones',
      resolution: { kind: 'item', item, variant: null },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: null,
    }).kind,
    'render',
    'the right category renders'
  );
  assert.deepEqual(
    planItemRoute({
      ...base,
      itemCategoryPath: false,
      resolution: { kind: 'item', item, variant: null },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: null,
    }),
    { kind: 'not_found' },
    'an Item in no catalogue category is not found'
  );
  assert.equal(
    flag.itemSlugFromVariantSlug('apple-iphone-16-1024gb'),
    'apple-iphone-16'
  );
  assert.equal(
    flag.itemSlugFromVariantSlug('sony-wf-1000xm5-unknown'),
    'sony-wf-1000xm5'
  );
  assert.equal(
    flag.itemSlugFromVariantSlug('garmin-forerunner-265'),
    'garmin-forerunner-265'
  );

  // 4. Flag on: the data layer against the M1+M2 shape.
  process.env.RATE_ITEM_MODEL = 'item';
  const api = await import('../../../lib/rate-api');
  calls = [];
  const byVariant = await api.resolveCatalogSlug('apple-iphone-16-128gb');
  assert.equal(byVariant?.kind, 'variant');
  assert.equal(byVariant?.item.slug, 'apple-iphone-16');
  assert.equal(byVariant?.variant?.variant_key, '128gb');
  assert.ok(
    calls.some(
      (c) =>
        c.startsWith('/rest/v1/items?') && c.includes('status=eq.published')
    )
  );
  const byItem = await api.resolveCatalogSlug('apple-iphone-16');
  assert.equal(byItem?.kind, 'item');
  assert.equal(await api.resolveCatalogSlug('no-such-slug'), null);
  const retired = await api.resolveCatalogSlug('apple-iphone-16-unknown');
  assert.equal(retired?.kind === 'variant' && retired.retired, true);
  assert.ok(
    calls.some((c) => c.includes('status=in.(published,archived)')),
    'old variant URLs include retired ones'
  );
  assert.equal(await api.resolveCatalogSlug('../etc'), null);

  const itemVariants = await api.getItemVariants(ITEM_ID);
  assert.deepEqual(
    itemVariants.map((v) => v.variant_key),
    ['128gb', '256gb']
  );
  const offers = await api.getItemOffers(ITEM_ID, itemVariants);
  assert.equal(offers.unknownVariant.length, 1);
  assert.equal(offers.unknownVariant[0]?.id, UNKNOWN_LISTING);
  assert.equal(offers.unknownVariant[0]?.availability, 'in_stock');
  assert.ok(
    calls.some(
      (c) =>
        c.startsWith('/rest/v1/products?') && c.includes('cluster_id=is.null')
    ),
    'the unknown group reads listings with no variant'
  );

  // 5. Flag on: an old variant URL plans a 308, and revalidating it busts the Item.
  const plan = await resolveItemRoute({
    slug: 'apple-iphone-16-128gb',
    categoryBasePath: '/smartphones',
  });
  assert.deepEqual(plan, {
    kind: 'redirect',
    to: '/smartphones/apple-iphone-16?v=128gb',
  });
  // An Item URL renders its default variant; ?v= is applied client-side.
  const itemPlan = await resolveItemRoute({
    slug: 'apple-iphone-16',
    categoryBasePath: '/smartphones',
  });
  assert.equal(itemPlan?.kind === 'render' && itemPlan.variantKey, '256gb');
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'apple-iphone-16-unknown',
      categoryBasePath: '/smartphones',
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16' }
  );
  // The Item's category_id is checked against the route (DOS/Rate#1281).
  (itemRow as { category_id: string | null }).category_id = CAT_PHONES;
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'apple-iphone-16',
      categoryBasePath: '/tablets',
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16' }
  );
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'apple-iphone-16-128gb',
      categoryBasePath: '/tablets',
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16?v=128gb' }
  );
  assert.equal(
    (
      await resolveItemRoute({
        slug: 'apple-iphone-16',
        categoryBasePath: '/smartphones',
      })
    )?.kind,
    'render'
  );
  (itemRow as { category_id: string | null }).category_id = CAT_NEW;
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'apple-iphone-16',
      categoryBasePath: '/smartphones',
    }),
    { kind: 'redirect', to: '/tablets/apple-iphone-16' },
    'a category missing from the cached map is read, not a 404'
  );
  (itemRow as { category_id: string | null }).category_id = CAT_OTHER;
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'apple-iphone-16',
      categoryBasePath: '/smartphones',
    }),
    { kind: 'not_found' }
  );
  (itemRow as { category_id: string | null }).category_id = null;

  // An Item's old slug after a re-key 308s to its current URL (DOS/Rate#2279).
  calls = [];
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'apple-iphone-15',
      categoryBasePath: '/smartphones',
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16' }
  );
  assert.ok(
    calls.some(
      (c) =>
        c.startsWith('/rest/v1/items?') &&
        c.includes('"previous_slugs":["apple-iphone-15"]') &&
        c.includes('status=eq.published')
    ),
    'the old slug is looked up in metadata.previous_slugs of published Items'
  );
  // Under another category's path it goes to the Item's own category.
  (itemRow as { category_id: string | null }).category_id = CAT_TABLETS;
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'apple-iphone-15',
      categoryBasePath: '/smartphones',
    }),
    { kind: 'redirect', to: '/tablets/apple-iphone-16' }
  );
  (itemRow as { category_id: string | null }).category_id = CAT_OTHER;
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'apple-iphone-15',
      categoryBasePath: '/smartphones',
    }),
    { kind: 'not_found' },
    'an Item outside the catalogue categories is not found, as for its own slug'
  );
  (itemRow as { category_id: string | null }).category_id = null;
  // No redirect to a page that would 404, and a live slug never reads the list.
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'legacy-old-slug',
      categoryBasePath: '/smartphones',
    }),
    { kind: 'not_found' }
  );
  assert.deepEqual(
    await resolveItemRoute({
      slug: 'never-existed',
      categoryBasePath: '/smartphones',
    }),
    { kind: 'not_found' }
  );
  calls = [];
  await resolveItemRoute({
    slug: 'apple-iphone-16-128gb',
    categoryBasePath: '/smartphones',
  });
  assert.ok(
    !calls.some((c) => c.includes('previous_slugs')),
    'a slug that resolves never reads previous_slugs'
  );
  assert.equal(await api.getItemByPreviousSlug('../etc'), null);
  assert.equal(await api.getItemByPreviousSlug('apple-iphone-16'), null);

  // The same lookup serves every caller of the catalogue resolution (DOS/Rate#2290): an old
  // slug resolves to the current Item, whose slug differs from the one asked for.
  const moved = await api.resolveCatalogSlug('apple-iphone-15');
  assert.equal(moved?.kind, 'item');
  assert.equal(moved?.item?.slug, 'apple-iphone-16');
  assert.equal(await api.resolveCatalogSlug('never-existed'), null);
  // A live slug resolves as before, and an Item is never moved onto itself.
  const live = await api.resolveCatalogSlug('apple-iphone-16');
  assert.equal(live?.kind === 'item' && live.item.slug, 'apple-iphone-16');
  // Route plan: an Item asked for by an old slug is a redirect, never a render.
  assert.deepEqual(
    flag.planItemRoute({
      resolution: moved,
      requestedSlug: 'apple-iphone-15',
      requestedVariant: null,
      categoryBasePath: '/smartphones',
      variants: [],
      itemCategoryPath: null,
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16' }
  );
  // Compare: an old slug in the basket compares the current Item.
  const itemCompare = await import('../item-compare');
  assert.deepEqual(
    await itemCompare.resolveCompareSlugs(['apple-iphone-15']),
    await itemCompare.resolveCompareSlugs(['apple-iphone-16']),
    'a previous slug compares the Item it moved to'
  );
  assert.ok(
    ((await itemCompare.resolveCompareSlugs(['apple-iphone-15'])) ?? [])
      .length > 0
  );
  // Versus: a pair with an old slug redirects to the current pair (one URL per pair).
  const versus = await itemCompare.resolveVersusPlan(
    'apple-iphone-15',
    'legacy-non-colon-phone'
  );
  assert.equal(versus?.kind, 'redirect');
  assert.equal(
    versus?.kind === 'redirect' && versus.to,
    '/compare/apple-iphone-16-vs-legacy-non-colon-phone'
  );
  const current = await itemCompare.resolveVersusPlan(
    'apple-iphone-16',
    'legacy-non-colon-phone'
  );
  assert.equal(current?.kind, 'render', 'the current pair renders');
  // The API's Item context answers with the current Item.
  const { resolveApiItemContext } = await import('../item-api');
  const apiContext = await resolveApiItemContext('apple-iphone-15');
  assert.equal(apiContext?.item.slug, 'apple-iphone-16');
  assert.equal(await resolveApiItemContext('never-existed'), null);

  // The unknown-size group carries its listings' history verdicts (#1281).
  const { loadItemPageContext } = await import('../item-page');
  calls = [];
  const pageContext = await loadItemPageContext(
    itemRow as never,
    await api.getItemVariants(ITEM_ID)
  );
  assert.equal(pageContext.unknownOffers.length, 1);
  assert.ok(
    UNKNOWN_LISTING in pageContext.unknownByOffer,
    'the unknown-size listing has a history verdict'
  );
  assert.ok(
    calls.some(
      (c) =>
        c.startsWith('/rest/v1/price_history?') && c.includes(UNKNOWN_LISTING)
    ),
    'its price history is read'
  );

  // Flag on without M1+M2: the page falls back to today's variant page.
  schemaMissing = true;
  await assert.rejects(
    () => api.resolveCatalogSlug('apple-iphone-16-256gb'),
    (err: unknown) => err instanceof api.ItemModelUnavailableError
  );
  assert.equal(
    await resolveItemRoute({
      slug: 'apple-iphone-16-256gb',
      categoryBasePath: '/smartphones',
    }),
    null
  );
  schemaMissing = false;
  // Variant columns missing behind a readable Item: same fallback.
  variantColumnsMissing = true;
  await assert.rejects(
    () => api.getItemVariants(ITEM_ID),
    (err: unknown) => err instanceof api.ItemModelUnavailableError
  );
  assert.equal(
    await resolveItemRoute({
      slug: 'apple-iphone-16',
      categoryBasePath: '/smartphones',
    }),
    null
  );
  variantColumnsMissing = false;
  // A master with no Item yet keeps its page instead of a 404.
  assert.deepEqual(await api.resolveCatalogSlug('samsung-galaxy-s24-256gb'), {
    kind: 'unlinked',
    item: null,
    variant: null,
  });
  assert.equal(
    await resolveItemRoute({
      slug: 'samsung-galaxy-s24-256gb',
      categoryBasePath: '/smartphones',
    }),
    null
  );
  // A legacy non-colon master linked to a variant-less Item stays unlinked.
  assert.deepEqual(await api.resolveCatalogSlug('legacy-non-colon-phone'), {
    kind: 'unlinked',
    item: null,
    variant: null,
  });
  assert.equal(
    await resolveItemRoute({
      slug: 'legacy-non-colon-phone',
      categoryBasePath: '/smartphones',
    }),
    null
  );
  assert.ok(
    resolveRevalidationTargets({
      slugs: ['apple-iphone-16-128gb'],
    }).tags.includes(productCacheTag('apple-iphone-16'))
  );
  // The size route answers one size's panel data while the flag is on.
  const sizeRouteMod =
    await import('../../../app/api/v1/rate/item-size/[slug]/route');
  const sizeGet = (slug: string) =>
    sizeRouteMod.GET(new Request('http://localhost/x'), {
      params: Promise.resolve({ slug }),
    });
  let sizeRes = await sizeGet('apple-iphone-16-128gb');
  assert.equal(sizeRes.status, 200);
  const sizeBody = (await sizeRes.json()) as {
    data: import('../../../lib/item-size-panel').ItemSizePanelData;
  };
  assert.equal(sizeBody.data.product.slug, 'apple-iphone-16-128gb');
  assert.ok(Array.isArray(sizeBody.data.offers));
  assert.ok(
    sizeBody.data.priceHistory && 'byOffer' in sizeBody.data.priceHistory
  );
  assert.equal(typeof sizeBody.data.saleState, 'string');
  assert.match(sizeRes.headers.get('cache-control') ?? '', /s-maxage=300/);
  assert.equal((await sizeGet('../etc')).status, 400);
  assert.equal((await sizeGet('no-such-product')).status, 404);
  // Only a published size of a published Item: not a retired size, not a
  // master with no Item yet.
  assert.equal((await sizeGet('apple-iphone-16-unknown')).status, 404);
  assert.equal((await sizeGet('samsung-galaxy-s24-256gb')).status, 404);
  delete process.env.RATE_ITEM_MODEL;
  sizeRes = await sizeGet('apple-iphone-16-128gb');
  assert.equal(
    sizeRes.status,
    200,
    'with RATE_ITEM_MODEL unset, the size route stays active'
  );

  // Product routes stay ISR whatever the flag: no request-time API (query
  // string, headers, cookies) and no dynamic opt-in. `?v=` is client-side.
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  const productRouteFiles = [
    'smartphones',
    'earbuds',
    'laptops',
    'smartwatches',
    'tablets',
  ].map((c) =>
    path.resolve(__dirname, `../../../app/[locale]/${c}/[slug]/page.tsx`)
  );
  // The Item page reads `?v=` in the browser (window.location), never through
  // useSearchParams, which would need a Suspense bailout (#1154).
  for (const file of [
    'selected-variant.ts',
    'ItemVariantPicker.tsx',
    'ItemVariantPanels.tsx',
    'ItemLazySizePanel.tsx',
  ].map((f) =>
    path.resolve(__dirname, `../../../components/product/item/${f}`)
  )) {
    assert.doesNotMatch(
      fs.readFileSync(file, 'utf8'),
      /useSearchParams|useRouter|searchParams:/,
      file
    );
  }
  for (const file of [
    ...productRouteFiles,
    path.resolve(__dirname, '../item-route.ts'),
    path.resolve(__dirname, '../item-page.ts'),
  ]) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /searchParams|\bheaders\(|\bcookies\(/, file);
    assert.doesNotMatch(src, /export const dynamic\b|force-dynamic/, file);
  }
  for (const file of productRouteFiles) {
    const src = fs.readFileSync(file, 'utf8');
    assert.match(src, /export const revalidate = 1800;/, file);
    assert.match(src, /export function generateStaticParams\(/, file);
  }
  // The size route reads only its path and caches via Data Cache + Cache-Control,
  // without generateStaticParams (which breaks OPTIONS preflight in Next 16 ISR; #1285, #1811).
  const sizeRoute = path.resolve(
    __dirname,
    '../../../app/api/v1/rate/item-size/[slug]/route.ts'
  );
  {
    const src = fs.readFileSync(sizeRoute, 'utf8');
    assert.match(src, /export async function OPTIONS\(/);
    assert.match(src, /public, s-maxage=300, stale-while-revalidate=600/);
    assert.doesNotMatch(src, /export function generateStaticParams\(/);
    // Bounded URLSearchParams parsing is used only for ?locale= (#2419, #5738);
    // the route still never opts into Next.js headers() or cookies().
    assert.doesNotMatch(src, /\bheaders\(|\bcookies\(/);
    assert.doesNotMatch(src, /export const dynamic\b|force-dynamic/);
    assert.doesNotMatch(src, /_request\.(url|nextUrl|headers)/);
  }

  // Lazy sizes (DOS/Rate#1285, #7074): above 1 size (all multi-size Items).
  const lazy = await import('../../../lib/item-size-panel');
  assert.equal(lazy.shouldLazyLoadSizes(4, 0), true);
  assert.equal(lazy.shouldLazyLoadSizes(5, 0), true);
  assert.equal(lazy.shouldLazyLoadSizes(2, 149_999), true);
  assert.equal(lazy.shouldLazyLoadSizes(2, 150_000), true);
  assert.equal(lazy.shouldLazyLoadSizes(1, 500_000), false);
  assert.equal(
    lazy.itemSizePanelPath('apple-iphone-16-256gb'),
    '/api/v1/rate/item-size/apple-iphone-16-256gb'
  );
  // The page renders a size that loaded: the planned one, else a priced one.
  const { pickRenderedSize } = await import('../item-page');
  const size = (slug: string, min_price: number) =>
    ({ variant: { slug }, product: { min_price } }) as unknown as Parameters<
      typeof pickRenderedSize
    >[0][number];
  const loaded = [size('a-128gb', 0), size('a-256gb', 24990000)];
  assert.equal(pickRenderedSize(loaded, 'a-128gb')?.variant.slug, 'a-128gb');
  assert.equal(pickRenderedSize(loaded, 'a-512gb')?.variant.slug, 'a-256gb');
  assert.equal(pickRenderedSize([], 'a-512gb'), null);
  // Item page helpers (#1154).
  const page = await import('../../../lib/item-page');
  assert.equal(
    page.itemVariantLabel({ variant_key: '256gb', storage_gb: 256 }),
    '256GB'
  );
  assert.equal(
    page.itemVariantLabel({ variant_key: '1024gb', storage_gb: 1024 }),
    '1TB'
  );
  assert.equal(page.itemVariantLabel({ variant_key: '1tb' }), '1TB');
  assert.equal(
    page.itemVariantLabel({
      variant_key: '256gb',
      variant_name: '256GB Titan',
    }),
    '256GB Titan'
  );
  assert.equal(page.itemVariantLabel({ variant_key: 'standard' }), 'standard');
  assert.equal(page.cleanVariantKey(' 256GB '), '256gb');
  assert.equal(page.cleanVariantKey('../x'), null);
  assert.equal(page.cleanVariantKey(['256gb']), null);
  assert.deepEqual(
    page
      .withoutItemSiblings(
        [
          { slug: 'apple-iphone-16-128gb' },
          { slug: 'samsung-galaxy-s24-256gb' },
        ],
        ['apple-iphone-16-128gb', 'apple-iphone-16-256gb']
      )
      .map((p) => p.slug),
    ['samsung-galaxy-s24-256gb'],
    'same-Item sizes are no competitors'
  );
  const group = page.buildItemProductGroupNode({
    itemKey: 'apple:iphone-16',
    name: 'Apple iPhone 16',
    brand: 'Apple',
    canonicalUrl: 'https://rate.vn/smartphones/apple-iphone-16',
    description: 'd',
    images: [],
    variants: [
      {
        variantKey: '128gb',
        label: '128GB',
        minPrice: 21990000,
        maxPrice: 23000000,
        sellerCount: 3,
      },
      {
        variantKey: '256gb',
        label: '256GB',
        minPrice: 0,
        maxPrice: 0,
        sellerCount: 0,
      },
    ],
    aggregateRating: {
      '@type': 'AggregateRating',
      ratingValue: 4.5,
      reviewCount: 10,
    },
  }) as {
    '@type': string;
    url: string;
    variesBy: string[];
    aggregateRating?: unknown;
    hasVariant: {
      sku: string;
      url: string;
      size: string;
      offers?: { lowPrice: number; offerCount: number };
    }[];
  };
  assert.equal(group['@type'], 'ProductGroup');
  assert.equal(group.url, 'https://rate.vn/smartphones/apple-iphone-16');
  assert.deepEqual(group.variesBy, ['https://schema.org/size']);
  assert.ok(group.aggregateRating, 'one Item-level rating');
  assert.equal('image' in group, false, 'empty image list is omitted');
  assert.equal(
    'image' in group.hasVariant[0]!,
    false,
    'empty variant image list is omitted'
  );
  assert.equal(group.hasVariant[0]!.sku, 'apple:iphone-16:128gb');
  assert.equal(
    group.hasVariant[0]!.url,
    'https://rate.vn/smartphones/apple-iphone-16?v=128gb'
  );
  assert.equal(group.hasVariant[0]!.offers?.lowPrice, 21990000);
  assert.equal(group.hasVariant.length, 1, 'a size with no price is left out');

  // DOS/Rate#1732: ProductGroup image / hasVariant omission & offerCount clamp.
  const clampedGroup = page.buildItemProductGroupNode({
    itemKey: 'apple:iphone-16',
    name: 'Apple iPhone 16',
    brand: 'Apple',
    canonicalUrl: 'https://rate.vn/smartphones/apple-iphone-16',
    description: 'd',
    images: ['  https://rate.vn/img/iphone-16.webp  ', '   '],
    variants: [
      {
        variantKey: '128gb',
        label: '128GB',
        minPrice: 21990000,
        maxPrice: 0,
        sellerCount: 0,
      },
      {
        variantKey: '256gb',
        label: '256GB',
        minPrice: 24990000,
        maxPrice: 26990000,
        sellerCount: 3.8,
      },
      {
        variantKey: '512gb',
        label: '512GB',
        minPrice: 28990000,
        maxPrice: Number.NaN,
        sellerCount: Number.NaN,
      },
      {
        variantKey: '1tb',
        label: '1TB',
        minPrice: 32990000,
        maxPrice: Number.POSITIVE_INFINITY,
        sellerCount: Number.POSITIVE_INFINITY,
      },
      {
        variantKey: 'nan',
        label: 'NaN',
        minPrice: Number.NaN,
        maxPrice: 0,
        sellerCount: 2,
      },
      {
        variantKey: 'inf',
        label: 'Inf',
        minPrice: Number.POSITIVE_INFINITY,
        maxPrice: 0,
        sellerCount: 2,
      },
    ],
  }) as {
    image?: string[];
    hasVariant: {
      image?: string[];
      offers: { lowPrice: number; highPrice: number; offerCount: number };
    }[];
  };
  assert.deepEqual(clampedGroup.image, ['https://rate.vn/img/iphone-16.webp']);
  assert.deepEqual(clampedGroup.hasVariant[0]!.image, [
    'https://rate.vn/img/iphone-16.webp',
  ]);
  assert.deepEqual(
    clampedGroup.hasVariant.map((v) => v.offers),
    [
      {
        '@type': 'AggregateOffer',
        priceCurrency: 'VND',
        lowPrice: 21990000,
        highPrice: 21990000,
        offerCount: 1,
        availability: 'https://schema.org/InStock',
      },
      {
        '@type': 'AggregateOffer',
        priceCurrency: 'VND',
        lowPrice: 24990000,
        highPrice: 26990000,
        offerCount: 3,
        availability: 'https://schema.org/InStock',
      },
      {
        '@type': 'AggregateOffer',
        priceCurrency: 'VND',
        lowPrice: 28990000,
        highPrice: 28990000,
        offerCount: 1,
        availability: 'https://schema.org/InStock',
      },
      {
        '@type': 'AggregateOffer',
        priceCurrency: 'VND',
        lowPrice: 32990000,
        highPrice: 32990000,
        offerCount: 1,
        availability: 'https://schema.org/InStock',
      },
    ]
  );
  const physicalGroup = page.buildItemProductGroupNode({
    itemKey: 'apple:iphone-16',
    name: 'Apple iPhone 16',
    brand: 'Apple',
    canonicalUrl: 'https://rate.vn/smartphones/apple-iphone-16',
    description: 'd',
    images: [],
    categorySlug: 'smartphones',
    variants: [
      {
        variantKey: '128gb',
        label: '128GB',
        minPrice: 21990000,
        maxPrice: 23000000,
        sellerCount: 3,
      },
    ],
  }) as {
    hasVariant: Array<{ offers: Record<string, unknown> }>;
  };
  assert.equal(
    physicalGroup.hasVariant[0]!.offers.availability,
    'https://schema.org/InStock'
  );
  assert.equal(
    physicalGroup.hasVariant[0]!.offers.itemCondition,
    'https://schema.org/NewCondition'
  );
  const serviceGroup = page.buildItemProductGroupNode({
    itemKey: 'provider:vps-basic',
    name: 'VPS Basic',
    brand: 'Provider',
    canonicalUrl: 'https://rate.vn/vps-hosting/vps-basic',
    description: 'd',
    images: [],
    categorySlug: 'vps-hosting',
    variants: [
      {
        variantKey: 'base',
        label: 'Base',
        minPrice: 150000,
        maxPrice: 250000,
        sellerCount: 1,
      },
    ],
  }) as {
    hasVariant: Array<{ offers: Record<string, unknown> }>;
  };
  assert.equal('itemCondition' in serviceGroup.hasVariant[0]!.offers, false);
  const unpricedGroup = page.buildItemProductGroupNode({
    itemKey: 'apple:iphone-16',
    name: 'Apple iPhone 16',
    brand: 'Apple',
    canonicalUrl: 'https://rate.vn/smartphones/apple-iphone-16',
    description: 'd',
    images: ['  '],
    variants: [
      {
        variantKey: '128gb',
        label: '128GB',
        minPrice: 0,
        maxPrice: 0,
        sellerCount: 0,
      },
    ],
  });
  assert.equal(unpricedGroup['@type'], 'Product');
  assert.equal('image' in unpricedGroup, false);
  assert.equal('hasVariant' in unpricedGroup, false);
  assert.equal('variesBy' in unpricedGroup, false);
  assert.equal('productGroupID' in unpricedGroup, false);
  assert.deepEqual(unpricedGroup.brand, { '@type': 'Brand', name: 'Apple' });
  assert.deepEqual(
    page.itemFromStats([
      { min_price: 24990000, max_price: 25990000, merchant_count: 2 },
      { min_price: 21990000, max_price: 23990000, merchant_count: 4 },
      { min_price: 0, max_price: 0, merchant_count: 0 },
    ]),
    { minPrice: 21990000, maxPrice: 25990000, sellerCount: 4 }
  );
  assert.deepEqual(page.itemFromStats([{ min_price: null }]), {
    minPrice: 0,
    maxPrice: 0,
    sellerCount: 0,
  });

  // DOS/Rate#1732: sold-out price strip, #pdv-price-history anchor, 0-review
  // scoreboard tag, Product JSON-LD image omission, and trophy aria-hidden.
  const IntlProvider = NextIntlClientProvider as React.ComponentType<{
    locale: string;
    messages: Record<string, unknown>;
    timeZone: string;
    children?: React.ReactNode;
  }>;
  const stripContext = {
    categoryPath: '/smartphones',
    userScore5: 0,
    expertScore10: 8.4,
    authenticReviews: 0,
    keySpecLine: '6.1" OLED',
  };
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
  const { ItemSizePriceStrip } =
    await import('../../../components/product/item/ItemLazySizePanel');
  const renderStrip = (
    minPrice: number,
    lowestEverPrice: number | null,
    contextOverrides: Partial<
      typeof stripContext & { priceUnit?: string | null }
    > = {}
  ) =>
    renderToStaticMarkup(
      React.createElement(
        IntlProvider,
        {
          locale: 'en',
          messages: enMessages as unknown as Record<string, unknown>,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(ItemSizePriceStrip, {
          data: {
            ...sizeBody.data,
            stats: {
              minPrice,
              maxPrice: minPrice > 0 ? minPrice + 1_000_000 : 0,
              sellerCount: minPrice > 0 ? 2 : 0,
            },
            priceHistory: { ...sizeBody.data.priceHistory, lowestEverPrice },
          },
          context: { ...stripContext, ...contextOverrides },
        })
      )
    );
  const soldOutStripHtml = renderStrip(0, 0);
  // DOS/Rate#3681: with no seller the "(0 sources)" reference label is not shown, the
  // empty-state text is.
  assert.equal(
    soldOutStripHtml.includes('Market reference price range'),
    false
  );
  assert.equal(
    soldOutStripHtml.includes(enMessages.productDetail.priceNoneInStock),
    true
  );
  assert.equal(soldOutStripHtml.includes(enMessages.watchlist.btnWatch), false);
  assert.equal(soldOutStripHtml.includes('All-time low:'), false);
  assert.equal(soldOutStripHtml.includes('data-slot="badge"'), false);
  assert.match(soldOutStripHtml, /href="#pdv-price-history"/);
  assert.doesNotMatch(soldOutStripHtml, /href="#price-history-section"/);
  const negLowStripHtml = renderStrip(0, -1);
  assert.equal(negLowStripHtml.includes('All-time low:'), false);
  assert.equal(negLowStripHtml.includes('data-slot="badge"'), false);
  const nanLowStripHtml = renderStrip(0, Number.NaN);
  assert.equal(nanLowStripHtml.includes('All-time low:'), false);
  assert.equal(nanLowStripHtml.includes('data-slot="badge"'), false);
  const soldOutWithHistoryHtml = renderStrip(0, 20_990_000);
  assert.equal(
    soldOutWithHistoryHtml.includes(enMessages.watchlist.btnWatch),
    false
  );
  assert.equal(
    soldOutWithHistoryHtml.includes(
      `All-time low: ${formatNumber(20_990_000, 'en')} ₫`
    ),
    true
  );
  const pricedStripHtml = renderStrip(21_990_000, 20_990_000);
  // DOS/Rate#6924: a lazy size keeps the AI deal hunt the phone dock dropped.
  assert.match(pricedStripHtml, /data-testid="pdv-ai-deal-hunt-btn"/);
  assert.equal(pricedStripHtml.includes('2 tracked sources'), true);
  assert.equal(pricedStripHtml.includes(enMessages.watchlist.btnWatch), true);
  assert.equal(
    pricedStripHtml.includes(
      `All-time low: ${formatNumber(20_990_000, 'en')} ₫`
    ),
    true
  );
  assert.match(pricedStripHtml, /href="#pdv-price-history"/);

  // DOS/Rate#1989: ItemSizePriceStrip propagates context.priceUnit into all price formatters.
  const unitStripHtml = renderStrip(500_000, 400_000, {
    priceUnit: 'vnd_per_person',
  });
  assert.equal(
    unitStripHtml.includes(`${formatNumber(500_000, 'en')} ₫/person`),
    true,
    'minPrice must include priceUnit suffix'
  );
  assert.equal(
    unitStripHtml.includes(`${formatNumber(1_500_000, 'en')} ₫/person`),
    true,
    'maxPrice must include priceUnit suffix'
  );
  assert.equal(
    unitStripHtml.includes(
      `All-time low: ${formatNumber(400_000, 'en')} ₫/person`
    ),
    true,
    'lowestEverPrice badge must include priceUnit suffix'
  );

  const pdvSrc = fs.readFileSync(productRouteFiles[0]!, 'utf8');
  assert.match(
    pdvSrc,
    // A credited photo is an ImageObject there (DOS/Rate#1756).
    /\.\.\.\(jsonLdProductImages\.length > 0\s*\?\s*\{ image: jsonLdProductImages \}\s*:\s*\{\}\)/
  );
  assert.doesNotMatch(pdvSrc, /image:\s*usableImageUrls\(/);
  assert.match(
    pdvSrc,
    /v\.priceHistory\.lowestEverPrice != null &&\s*v\.priceHistory\.lowestEverPrice > 0/
  );
  assert.match(
    pdvSrc,
    /\{isItemGroup && !isSavings && v\.stats\.minPrice > 0 && \(\s*<PriceWatchButton/
  );
  assert.match(
    pdvSrc,
    /\{!isOrganization &&\s+!isItemGroup &&\s+!isSavings &&\s+heroStats\.minPrice > 0 && \(\s*<PriceWatchButton/
  );
  assert.doesNotMatch(
    pdvSrc,
    /t\('authenticReviewsBadge',\s*\{\s*count:\s*authenticCount\s*\}\)/
  );
  assert.match(pdvSrc, /data-testid="pdv-bayesian-confidence"/);
  assert.doesNotMatch(pdvSrc, /href="#price-history-section"/);
  const badgesSrc = fs.readFileSync(
    path.resolve(
      __dirname,
      '../../../components/leaderboard/ProductLeaderboardBadges.tsx'
    ),
    'utf8'
  );
  for (const [iconTag] of badgesSrc.matchAll(
    /<Bs(?:Trophy|Award)Fill\b[^>]*>/g
  ))
    assert.match(iconTag, /\baria-hidden="true"/);

  // DOS/Rate#2584: planItemRoute trailing-slash normalization parity and
  // linear-time handling on 50,000-char adversarial category paths.
  assert.equal(
    planItemRoute({
      ...base,
      categoryBasePath: '/smartphones///',
      itemCategoryPath: '/smartphones/',
      resolution: { kind: 'item', item, variant: null },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: null,
    }).kind,
    'render',
    'equivalent trailing-slash category paths must render without redirect'
  );
  assert.deepEqual(
    planItemRoute({
      ...base,
      categoryBasePath: '/smartphones///',
      itemCategoryPath: '/tablets///',
      resolution: { kind: 'item', item, variant: null },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: null,
    }),
    { kind: 'redirect', to: '/tablets/apple-iphone-16' },
    'itemCategoryPath trailing slashes must be stripped cleanly'
  );
  assert.deepEqual(
    planItemRoute({
      ...base,
      categoryBasePath: '/smartphones///',
      itemCategoryPath: null,
      resolution: {
        kind: 'variant',
        item,
        variant: variants[0]!,
        retired: false,
      },
      requestedSlug: 'apple-iphone-16-128gb',
      requestedVariant: null,
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16?v=128gb' },
    'categoryBasePath trailing slashes must be stripped cleanly'
  );
  assert.deepEqual(
    planItemRoute({
      ...base,
      categoryBasePath: '///',
      itemCategoryPath: '/smartphones///',
      resolution: { kind: 'item', item, variant: null },
      requestedSlug: 'apple-iphone-16',
      requestedVariant: null,
    }),
    { kind: 'redirect', to: '/smartphones/apple-iphone-16' }
  );

  // Linear in the path length (DOS/Rate#3117: a growth ratio, not a wall-clock budget).
  const adversarialPaths: Array<[string, (count: number) => string]> = [
    ['slashes then a', (count) => `${'/'.repeat(count - 1)}a`],
    ['a then slashes', (count) => `a${'/'.repeat(count - 1)}`],
    [
      'category then slashes',
      (count) => `/smartphones${'/'.repeat(count - 12)}`,
    ],
    ['only slashes', (count) => '/'.repeat(count)],
  ];
  for (const [name, makePath] of adversarialPaths) {
    const plan = (adv: string) =>
      planItemRoute({
        ...base,
        categoryBasePath: adv,
        itemCategoryPath: adv,
        resolution: { kind: 'item', item, variant: null },
        requestedSlug: 'apple-iphone-16',
        requestedVariant: null,
      });
    assert.equal(plan(makePath(50_000)).kind, 'render');
    assertLinearTime(
      `planItemRoute ${name}`,
      (count) => {
        const adv = makePath(count);
        return () => plan(adv);
      },
      50_000
    );
  }

  console.warn('✅ Item web data layer suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
