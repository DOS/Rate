/**
 * Which row a catalogue slug names (DOS/Rate#2402): a live Item slug beats a
 * variant (master) slug, which beats an Item's `metadata.previous_slugs`. The
 * stub is a small in-memory PostgREST that honours `eq`, `in`, `cs` (jsonb
 * contains), `order` and `limit`, so a lookup that forgets its `status` filter,
 * its ordering or its limit fails here instead of reading the wrong row.
 */
import assert from 'node:assert/strict';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

type Row = Record<string, unknown>;

const id = (n: number) =>
  `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const base = {
  item_key: 'k',
  name: 'Item',
  brand: 'B',
  model: 'M',
  category_id: null,
  default_variant_id: null,
  min_price: 1,
  max_price: 2,
  price_variant_count: 1,
  merchant_count: 1,
  listing_count: 1,
  unknown_variant_listing_count: 0,
  entity_type: 'product',
};
const item = (n: number, slug: string, extra: Row = {}): Row => ({
  ...base,
  id: id(n),
  item_key: `e2e:${slug}`,
  slug,
  status: 'published',
  metadata: {},
  updated_at: '2026-12-01T00:00:00Z',
  ...extra,
});
const variant = (
  n: number,
  itemN: number,
  slug: string,
  extra: Row = {}
): Row => ({
  id: id(n),
  item_id: id(itemN),
  slug,
  name: slug,
  variant_key: '128gb',
  variant_name: '128GB',
  sort_order: null,
  storage_gb: 128,
  min_price: 1,
  max_price: 2,
  merchant_count: 1,
  status: 'published',
  ...extra,
});

const A = 1; // live Item, slug `live-phone`, variant `live-phone-128gb`
const B = 2; // survivor of a merge: lists the old slugs
const C = 3; // a second Item that also lists `twice-claimed`, updated earlier
const D = 4; // archived duplicate, slug `archived-dup`
const E = 5; // published Item with no published variant, slug `no-variants`

const OLD_SLUGS = [
  'live-phone', // a live Item slug
  'live-phone-128gb', // a live variant slug
  'moved-phone', // only here
  'archived-dup', // an archived Item's slug
  'no-variants', // a published Item whose variants are all gone
  'twice-claimed',
];
const items: Row[] = [
  item(A, 'live-phone'),
  item(B, 'survivor', {
    metadata: { previous_slugs: OLD_SLUGS },
    updated_at: '2026-12-02T00:00:00Z',
  }),
  item(C, 'older-survivor', {
    metadata: { previous_slugs: ['twice-claimed'] },
    updated_at: '2026-11-01T00:00:00Z',
  }),
  item(D, 'archived-dup', { status: 'archived' }),
  item(E, 'no-variants'),
];
const masters: Row[] = [
  variant(11, A, 'live-phone-128gb'),
  variant(12, B, 'survivor-128gb'),
  variant(13, C, 'older-survivor-128gb'),
  variant(14, D, 'archived-dup', { status: 'archived' }),
];

let calls: string[] = [];

/** `eq.x` / `in.(a,b)` / `cs.{...}` filters of one PostgREST query, applied to rows. */
function filterRows(rows: Row[], params: URLSearchParams): Row[] {
  let out = rows;
  for (const [key, raw] of params) {
    if (['select', 'order', 'limit', 'offset'].includes(key)) continue;
    if (raw.startsWith('eq.')) {
      const want = raw.slice(3);
      out = out.filter((r) => String(r[key]) === want);
    } else if (raw.startsWith('in.(')) {
      const want = raw.slice(4, -1).split(',');
      out = out.filter((r) => want.includes(String(r[key])));
    } else if (raw.startsWith('cs.')) {
      const wanted = JSON.parse(raw.slice(3)) as Record<string, string[]>;
      out = out.filter((r) => {
        const meta = (r[key] ?? {}) as Record<string, string[]>;
        return Object.entries(wanted).every(([k, vals]) =>
          vals.every((v) => (meta[k] ?? []).includes(v))
        );
      });
    }
  }
  const order = params.get('order');
  if (order) {
    const [col, dir] = order.split('.');
    out = [...out].sort((x, y) =>
      String(x[col!]) < String(y[col!])
        ? -1
        : String(x[col!]) > String(y[col!])
          ? 1
          : 0
    );
    if (dir === 'desc') out.reverse();
  }
  const limit = params.get('limit');
  return limit ? out.slice(0, Number(limit)) : out;
}

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url
  );
  calls.push(`${url.pathname}?${decodeURIComponent(url.search)}`);
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-range': '0-0/*' },
    });
  if (Number(url.searchParams.get('offset') ?? 0) > 0) return json([]);
  switch (url.pathname) {
    case '/rest/v1/items':
      return json(filterRows(items, url.searchParams));
    case '/rest/v1/master_products':
      return json(filterRows(masters, url.searchParams));
    default:
      return json([]);
  }
}) as typeof fetch;

const readsPreviousSlugs = () =>
  calls.some((c) => c.includes('previous_slugs'));

async function main() {
  console.warn('🧪 Catalogue slug precedence (DOS/Rate#2402)');
  const { resolveCatalogSlug, getItemByPreviousSlug } =
    await import('../../../lib/rate-api');

  // 1. A live Item slug wins, though another Item lists it in previous_slugs,
  //    and previous_slugs is never read for it.
  calls = [];
  const live = await resolveCatalogSlug('live-phone');
  assert.equal(live?.kind, 'item');
  assert.equal(live?.item?.id, id(A), 'the live Item, not the survivor');
  assert.equal(live?.item?.slug, 'live-phone');
  assert.equal(
    readsPreviousSlugs(),
    false,
    'a live Item slug never reads previous_slugs'
  );

  // 2. A live variant (master) slug wins over previous_slugs: it resolves to
  //    its own Item and size, the survivor that lists it is ignored.
  calls = [];
  const sized = await resolveCatalogSlug('live-phone-128gb');
  assert.equal(sized?.kind, 'variant');
  assert.equal(sized?.item?.id, id(A));
  assert.equal(sized?.kind === 'variant' && sized.variant.variant_key, '128gb');
  assert.equal(
    readsPreviousSlugs(),
    false,
    'a live variant slug never reads previous_slugs'
  );

  // 3. A slug only previous_slugs knows resolves to the survivor, and is read
  //    last: Item slug, then master slug, then previous_slugs.
  calls = [];
  const moved = await resolveCatalogSlug('moved-phone');
  assert.equal(moved?.kind, 'item');
  assert.equal(moved?.item?.id, id(B));
  assert.equal(moved?.variant, null, 'an Item slug names no size');
  const at = (needle: string) => calls.findIndex((c) => c.includes(needle));
  assert.ok(at('slug=eq.moved-phone') >= 0);
  assert.ok(
    at('/rest/v1/items?') < at('/rest/v1/master_products?') &&
      at('/rest/v1/master_products?') < at('previous_slugs'),
    'read order: Item slug, master slug, previous_slugs'
  );
  const lookup = calls.find((c) => c.includes('previous_slugs'))!;
  assert.ok(
    lookup.includes('status=eq.published'),
    'only published Items answer for an old slug'
  );
  assert.ok(
    lookup.includes('order=updated_at.desc') && lookup.includes('limit=1')
  );

  // 4. An archived Item's own slug (its row and its archived variant keep it)
  //    is never served: the published survivor that lists it answers instead.
  const archived = await resolveCatalogSlug('archived-dup');
  assert.equal(
    archived?.item?.id,
    id(B),
    'the survivor, not the archived Item'
  );
  assert.equal(archived?.kind, 'item');

  // 5. A published Item whose variants are all gone renders as a 404 page, so
  //    its slug falls through to the survivor that lists it.
  const gone = await resolveCatalogSlug('no-variants');
  assert.equal(gone?.item?.id, id(B));

  // 6. Two published Items listing the same old slug: the most recently updated
  //    wins, so the slug never flips between them.
  const twice = await resolveCatalogSlug('twice-claimed');
  assert.equal(twice?.item?.id, id(B));
  const twiceItem = await getItemByPreviousSlug('twice-claimed');
  assert.equal(twiceItem?.id, id(B));

  // 7. An unknown or unsafe slug is null, and a survivor is never moved onto
  //    itself (an Item listing its own current slug).
  assert.equal(await resolveCatalogSlug('never-existed'), null);
  assert.equal(await resolveCatalogSlug('../etc'), null);
  items[1]!.metadata = {
    previous_slugs: [...OLD_SLUGS, 'survivor'],
  };
  const self = await resolveCatalogSlug('survivor');
  assert.equal(self?.item?.id, id(B), 'its own live slug resolves normally');
  assert.equal(
    await getItemByPreviousSlug('survivor'),
    null,
    'never moved onto itself'
  );

  console.warn('✅ catalogue slug precedence passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
