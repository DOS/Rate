/**
 * ExtensionObservation v1 (DOS/Rate#1606, milestone M2 of
 * Docs/Proposals/2026-10-28-extension-data-source.md): the minimal price,
 * stock and SKU observation an opted-in browser extension sends. It goes to
 * a quarantine table and never to public prices directly.
 *
 * The rules here are repeated by rate.submit_extension_observation in the
 * DOS-Me migration (Docs/Proposals/2026-11-04-dos-me-extension-observations.sql,
 * updated by 20261201130000 and 20261209100000);
 * a change to one needs the other. Plain functions only, no zod, so the
 * extension and client code can import it.
 */

export const EXTENSION_OBSERVATION_VERSION = 1;

/**
 * Marketplaces accepted by `rate.extension_observations` and
 * `rate.submit_extension_observation` in PostgreSQL (`20261201130000` in
 * `DOS-Me`, expanding `20261106160000` from 10 to all 22 retail platforms; see
 * `DOS/Rate#1762` and `DOS/Rate#1850`).
 */
const EXTENSION_MARKETPLACES = [
  'shopee',
  'lazada',
  'tiki',
  'tiktok',
  'cellphones',
  'tgdd',
  'fptshop',
  'hoangha',
  'didongviet',
  'phongvu',
  'dienmayxanh',
  'topzone',
  'gearvn',
  'nguyenkim',
  'shopdunk',
  'hacom',
  'clickbuy',
  'viettelstore',
  'pico',
  'mediamart',
  'memoryzone',
  'anphatpc',
] as const;

export type ExtensionMarketplace = (typeof EXTENSION_MARKETPLACES)[number];

const EXTENSION_STOCK_STATES = [
  'in_stock',
  'low_stock',
  'out_of_stock',
  'unknown',
] as const;

export type ExtensionStockState = (typeof EXTENSION_STOCK_STATES)[number];

const EXTENSION_EXTRACTOR_SOURCES = ['json_ld', 'dom', 'mixed'] as const;

/** The hosts each marketplace's listings live on; `.x` also allows subdomains. */
const EXTENSION_MARKETPLACE_HOSTS: Readonly<
  Record<ExtensionMarketplace, readonly string[]>
> = {
  shopee: ['shopee.vn'],
  lazada: ['lazada.vn', '.lazada.vn'],
  tiki: ['tiki.vn'],
  tiktok: ['www.tiktok.com', 'shop.tiktok.com'],
  cellphones: ['cellphones.com.vn'],
  tgdd: ['thegioididong.com', '.thegioididong.com'],
  fptshop: ['fptshop.com.vn'],
  hoangha: ['hoanghamobile.com'],
  didongviet: ['didongviet.vn'],
  phongvu: ['phongvu.vn'],
  dienmayxanh: ['dienmayxanh.com', '.dienmayxanh.com'],
  topzone: ['topzone.vn', '.topzone.vn'],
  gearvn: ['gearvn.com', '.gearvn.com'],
  nguyenkim: ['nguyenkim.com', '.nguyenkim.com'],
  shopdunk: ['shopdunk.com', '.shopdunk.com'],
  hacom: ['hacom.vn', '.hacom.vn'],
  clickbuy: ['clickbuy.com.vn', '.clickbuy.com.vn'],
  viettelstore: ['viettelstore.vn', '.viettelstore.vn'],
  pico: ['pico.vn', '.pico.vn'],
  mediamart: ['mediamart.vn', '.mediamart.vn'],
  memoryzone: ['memoryzone.com.vn', '.memoryzone.com.vn'],
  anphatpc: ['anphatpc.com.vn', '.anphatpc.com.vn'],
};

export const EXTENSION_OBSERVATION_LIMITS = {
  urlMax: 2048,
  itemIdMax: 128,
  idMax: 64,
  variantMax: 120,
  priceMin: 1_000,
  priceMax: 2_000_000_000,
  stockQtyMax: 1_000_000,
  extensionVersionMax: 20,
  /** observed_at may run ahead of the server clock by this much. */
  futureSkewMs: 10 * 60 * 1000,
  /** observed_at may be at most this old. */
  maxAgeMs: 24 * 60 * 60 * 1000,
} as const;

export interface ExtensionObservationV1 {
  schema_version: 1;
  marketplace: ExtensionMarketplace;
  listing_url: string;
  external_item_id: string;
  external_shop_id: string | null;
  sku_id: string | null;
  variant_label: string | null;
  price_vnd: number;
  list_price_vnd: number | null;
  stock_state: ExtensionStockState;
  stock_qty: number | null;
  observed_at: string;
  extractor: {
    source: (typeof EXTENSION_EXTRACTOR_SOURCES)[number];
    extension_version: string;
  };
}

export type ExtensionObservationField =
  | keyof ExtensionObservationV1
  | 'observation'
  | 'extractor.source'
  | 'extractor.extension_version';

export type ExtensionObservationResult =
  | { ok: true; value: ExtensionObservationV1 }
  | { ok: false; field: ExtensionObservationField };

const KEYS: readonly (keyof ExtensionObservationV1)[] = [
  'schema_version',
  'marketplace',
  'listing_url',
  'external_item_id',
  'external_shop_id',
  'sku_id',
  'variant_label',
  'price_vnd',
  'list_price_vnd',
  'stock_state',
  'stock_qty',
  'observed_at',
  'extractor',
];

const ID_RE = /^[A-Za-z0-9_.-]+$/;
const VERSION_RE = /^[0-9A-Za-z.+-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const ownProp = (obj: Record<string, unknown>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;

const has = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === 'string' && (list as readonly string[]).includes(v);

function idOk(
  v: unknown,
  maxLen: number = EXTENSION_OBSERVATION_LIMITS.idMax
): v is string {
  return (
    typeof v === 'string' &&
    v.length >= 1 &&
    v.length <= maxLen &&
    ID_RE.test(v)
  );
}

const nullableId = (v: unknown) => v === null || idOk(v);

const priceOk = (v: unknown): v is number =>
  typeof v === 'number' &&
  Number.isInteger(v) &&
  v >= EXTENSION_OBSERVATION_LIMITS.priceMin &&
  v <= EXTENSION_OBSERVATION_LIMITS.priceMax;

function hasOwnExtensionMarketplace(
  marketplace: unknown
): marketplace is ExtensionMarketplace {
  return (
    typeof marketplace === 'string' &&
    Object.hasOwn(EXTENSION_MARKETPLACE_HOSTS, marketplace)
  );
}

/** True when `host` is one of the marketplace's listing hosts. */
export function isExtensionMarketplaceHost(
  marketplace: ExtensionMarketplace,
  host: string
): boolean {
  if (!hasOwnExtensionMarketplace(marketplace)) return false;
  if (typeof host !== 'string') return false;
  const h = host.toLowerCase();
  return EXTENSION_MARKETPLACE_HOSTS[marketplace].some((allowed) => {
    if (!allowed.startsWith('.')) return h === allowed;
    // A subdomain: non-empty labels of [a-z0-9-] before the base domain,
    // as the RPC's ^([a-z0-9-]+\.)*base$ requires. No pattern is built
    // from data.
    if (h === allowed.slice(1)) return true;
    if (!h.endsWith(allowed)) return false;
    return /^(?:[a-z0-9-]+\.)+$/.test(
      h.slice(0, h.length - allowed.length + 1)
    );
  });
}

/** Code points, as the database's char_length counts them. */
const codePoints = (v: string) => Array.from(v).length;

/** An unpaired UTF-16 surrogate, which Postgres jsonb cannot store. */
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// The same checks as the RPC: no query, fragment, path parameters, space or
// control character anywhere; https; a lowercase host with no user or port.
// eslint-disable-next-line no-control-regex
const URL_FORBIDDEN_RE = /[?#;\s\u0000-\u001f\u007f-\u009f]/;

function listingUrlOk(v: unknown, marketplace: ExtensionMarketplace): boolean {
  if (
    typeof v !== 'string' ||
    codePoints(v) > EXTENSION_OBSERVATION_LIMITS.urlMax ||
    URL_FORBIDDEN_RE.test(v) ||
    LONE_SURROGATE_RE.test(v)
  ) {
    return false;
  }
  const host = /^https:\/\/([^/]*)/.exec(v)?.[1];
  return (
    typeof host === 'string' &&
    /^[a-z0-9.-]+$/.test(host) &&
    isExtensionMarketplaceHost(marketplace, host)
  );
}

/** ISO 8601 with a zone, as the RPC requires it. */
// Seconds stop at 59 and offsets at ±15:59, the range Postgres accepts.
const OBSERVED_AT_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:0\d|1[0-5])(?::?[0-5]\d)?)$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function observedAtMs(v: unknown): number {
  if (typeof v !== 'string') return Number.NaN;
  const match = OBSERVED_AT_RE.exec(v);
  if (!match) return Number.NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (
    month < 1 ||
    month > 12 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    day < 1 ||
    day > daysInMonth(year, month)
  ) {
    return Number.NaN;
  }
  // Date.parse wants the offset as ±hh:mm.
  const normalized = v
    .replace(/([+-]\d{2})$/, '$1:00')
    .replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  return Date.parse(normalized);
}

/**
 * Checks an observation against v1 at server time `nowMs`. It refuses what
 * the RPC refuses; the field it names is the first rule broken in this order,
 * which can differ from the RPC's when several rules break (an unknown key is
 * `observation` here and its own name there).
 */
export function parseExtensionObservationV1(
  raw: unknown,
  nowMs: number = Date.now()
): ExtensionObservationResult {
  const fail = (field: ExtensionObservationField) =>
    ({ ok: false, field }) as const;
  if (!isRecord(raw)) return fail('observation');
  for (const key of Object.keys(raw)) {
    if (!(KEYS as readonly string[]).includes(key)) return fail('observation');
  }
  if (ownProp(raw, 'schema_version') !== EXTENSION_OBSERVATION_VERSION) {
    return fail('schema_version');
  }
  const marketplace = ownProp(raw, 'marketplace');
  if (!has(EXTENSION_MARKETPLACES, marketplace)) return fail('marketplace');
  const listingUrl = ownProp(raw, 'listing_url');
  if (!listingUrlOk(listingUrl, marketplace)) return fail('listing_url');
  const externalItemId = ownProp(raw, 'external_item_id');
  if (!idOk(externalItemId, EXTENSION_OBSERVATION_LIMITS.itemIdMax)) {
    return fail('external_item_id');
  }
  const externalShopId = ownProp(raw, 'external_shop_id');
  if (!nullableId(externalShopId)) return fail('external_shop_id');
  const skuId = ownProp(raw, 'sku_id');
  if (!nullableId(skuId)) return fail('sku_id');
  const variant = ownProp(raw, 'variant_label');
  if (
    variant !== null &&
    (typeof variant !== 'string' ||
      codePoints(variant) < 1 ||
      LONE_SURROGATE_RE.test(variant) ||
      codePoints(variant) > EXTENSION_OBSERVATION_LIMITS.variantMax ||
      CONTROL_RE.test(variant))
  ) {
    return fail('variant_label');
  }
  const priceVnd = ownProp(raw, 'price_vnd');
  if (!priceOk(priceVnd)) return fail('price_vnd');
  const listPrice = ownProp(raw, 'list_price_vnd');
  if (listPrice !== null && (!priceOk(listPrice) || listPrice < priceVnd)) {
    return fail('list_price_vnd');
  }
  const stockState = ownProp(raw, 'stock_state');
  if (!has(EXTENSION_STOCK_STATES, stockState)) return fail('stock_state');
  const qty = ownProp(raw, 'stock_qty');
  if (
    qty !== null &&
    (typeof qty !== 'number' ||
      !Number.isInteger(qty) ||
      qty < 0 ||
      qty > EXTENSION_OBSERVATION_LIMITS.stockQtyMax)
  ) {
    return fail('stock_qty');
  }
  const observedAt = ownProp(raw, 'observed_at');
  const observedMs = observedAtMs(observedAt);
  if (
    !Number.isFinite(observedMs) ||
    observedMs > nowMs + EXTENSION_OBSERVATION_LIMITS.futureSkewMs ||
    observedMs < nowMs - EXTENSION_OBSERVATION_LIMITS.maxAgeMs
  ) {
    return fail('observed_at');
  }
  const extractor = ownProp(raw, 'extractor');
  if (!isRecord(extractor)) return fail('extractor');
  for (const key of Object.keys(extractor)) {
    if (key !== 'source' && key !== 'extension_version')
      return fail('extractor');
  }
  const extractorSource = ownProp(extractor, 'source');
  if (!has(EXTENSION_EXTRACTOR_SOURCES, extractorSource)) {
    return fail('extractor.source');
  }
  const version = ownProp(extractor, 'extension_version');
  if (
    typeof version !== 'string' ||
    version.length < 1 ||
    version.length > EXTENSION_OBSERVATION_LIMITS.extensionVersionMax ||
    !VERSION_RE.test(version)
  ) {
    return fail('extractor.extension_version');
  }
  return {
    ok: true,
    value: {
      schema_version: 1,
      marketplace,
      listing_url: listingUrl as string,
      external_item_id: externalItemId as string,
      external_shop_id: externalShopId as string | null,
      sku_id: skuId as string | null,
      variant_label: variant as string | null,
      price_vnd: priceVnd as number,
      list_price_vnd: listPrice as number | null,
      stock_state: stockState,
      stock_qty: qty as number | null,
      observed_at: observedAt as string,
      extractor: {
        source: extractorSource,
        extension_version: version,
      },
    },
  };
}

// Exported here: an `export const` holding strings would read as an import
// to the rules bundle check in shared-data.test.ts.
export {
  EXTENSION_MARKETPLACES,
  EXTENSION_STOCK_STATES,
  EXTENSION_EXTRACTOR_SOURCES,
  EXTENSION_MARKETPLACE_HOSTS,
};
