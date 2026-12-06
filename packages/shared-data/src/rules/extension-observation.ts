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
const EXTENSION_MARKETPLACES = Object.freeze([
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
] as const);

export type ExtensionMarketplace = (typeof EXTENSION_MARKETPLACES)[number];

const EXTENSION_STOCK_STATES = Object.freeze([
  'in_stock',
  'low_stock',
  'out_of_stock',
  'unknown',
] as const);

export type ExtensionStockState = (typeof EXTENSION_STOCK_STATES)[number];

const EXTENSION_EXTRACTOR_SOURCES = Object.freeze([
  'json_ld',
  'dom',
  'mixed',
] as const);

/** The hosts each marketplace's listings live on; `.x` also allows subdomains. */
const EXTENSION_MARKETPLACE_HOSTS: Readonly<
  Record<ExtensionMarketplace, readonly string[]>
> = Object.freeze({
  shopee: Object.freeze(['shopee.vn']),
  lazada: Object.freeze(['lazada.vn', '.lazada.vn']),
  tiki: Object.freeze(['tiki.vn']),
  tiktok: Object.freeze(['www.tiktok.com', 'shop.tiktok.com']),
  cellphones: Object.freeze(['cellphones.com.vn']),
  tgdd: Object.freeze(['thegioididong.com', '.thegioididong.com']),
  fptshop: Object.freeze(['fptshop.com.vn']),
  hoangha: Object.freeze(['hoanghamobile.com']),
  didongviet: Object.freeze(['didongviet.vn']),
  phongvu: Object.freeze(['phongvu.vn']),
  dienmayxanh: Object.freeze(['dienmayxanh.com', '.dienmayxanh.com']),
  topzone: Object.freeze(['topzone.vn', '.topzone.vn']),
  gearvn: Object.freeze(['gearvn.com', '.gearvn.com']),
  nguyenkim: Object.freeze(['nguyenkim.com', '.nguyenkim.com']),
  shopdunk: Object.freeze(['shopdunk.com', '.shopdunk.com']),
  hacom: Object.freeze(['hacom.vn', '.hacom.vn']),
  clickbuy: Object.freeze(['clickbuy.com.vn', '.clickbuy.com.vn']),
  viettelstore: Object.freeze(['viettelstore.vn', '.viettelstore.vn']),
  pico: Object.freeze(['pico.vn', '.pico.vn']),
  mediamart: Object.freeze(['mediamart.vn', '.mediamart.vn']),
  memoryzone: Object.freeze(['memoryzone.com.vn', '.memoryzone.com.vn']),
  anphatpc: Object.freeze(['anphatpc.com.vn', '.anphatpc.com.vn']),
});

export const EXTENSION_OBSERVATION_LIMITS = Object.freeze({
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
} as const);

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

const ALLOWED_OBSERVATION_KEYS: ReadonlySet<string> = new Set<
  keyof ExtensionObservationV1
>([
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
]);

const ALLOWED_EXTRACTOR_KEYS: ReadonlySet<string> = new Set([
  'source',
  'extension_version',
]);

const EXTENSION_MARKETPLACE_SET: ReadonlySet<string> = new Set(
  EXTENSION_MARKETPLACES
);
const EXTENSION_STOCK_STATE_SET: ReadonlySet<string> = new Set(
  EXTENSION_STOCK_STATES
);
const EXTENSION_EXTRACTOR_SOURCE_SET: ReadonlySet<string> = new Set(
  EXTENSION_EXTRACTOR_SOURCES
);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ID_RE = /^[A-Za-z0-9_.-]+$/;
const VERSION_RE = /^[0-9A-Za-z.+-]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const HOST_MAX_LENGTH = 255;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function safeOwnKeys(record: Record<string, unknown>): string[] | null {
  try {
    return Object.keys(record);
  } catch {
    return null;
  }
}

function safeOwnProp(
  record: Record<string, unknown>,
  key: string
): { ok: true; value: unknown } | { ok: false } {
  if (UNSAFE_KEYS.has(key)) return { ok: true, value: undefined };
  try {
    if (!Object.hasOwn(record, key)) return { ok: true, value: undefined };
    return { ok: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function hasAllowedKeysOnly(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>
): boolean {
  const keys = safeOwnKeys(record);
  if (keys === null) return false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key) || !allowed.has(key)) return false;
  }
  return true;
}

function isExtensionMarketplace(v: unknown): v is ExtensionMarketplace {
  return (
    typeof v === 'string' &&
    !UNSAFE_KEYS.has(v) &&
    EXTENSION_MARKETPLACE_SET.has(v)
  );
}

function isExtensionStockState(v: unknown): v is ExtensionStockState {
  return typeof v === 'string' && EXTENSION_STOCK_STATE_SET.has(v);
}

function isExtensionExtractorSource(
  v: unknown
): v is (typeof EXTENSION_EXTRACTOR_SOURCES)[number] {
  return typeof v === 'string' && EXTENSION_EXTRACTOR_SOURCE_SET.has(v);
}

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
  Number.isFinite(v) &&
  Number.isInteger(v) &&
  v >= EXTENSION_OBSERVATION_LIMITS.priceMin &&
  v <= EXTENSION_OBSERVATION_LIMITS.priceMax;

function hasOwnExtensionMarketplace(
  marketplace: unknown
): marketplace is ExtensionMarketplace {
  return (
    typeof marketplace === 'string' &&
    !UNSAFE_KEYS.has(marketplace) &&
    Object.hasOwn(EXTENSION_MARKETPLACE_HOSTS, marketplace)
  );
}

/** True when `host` is one of the marketplace's listing hosts. */
export function isExtensionMarketplaceHost(
  marketplace: ExtensionMarketplace,
  host: string
): boolean {
  if (!hasOwnExtensionMarketplace(marketplace)) return false;
  if (
    typeof host !== 'string' ||
    host.length === 0 ||
    host.length > HOST_MAX_LENGTH ||
    LONE_SURROGATE_RE.test(host)
  ) {
    return false;
  }
  const h = host.toLowerCase();
  const allowedHosts = EXTENSION_MARKETPLACE_HOSTS[marketplace];
  for (let i = 0; i < allowedHosts.length; i += 1) {
    const allowed = allowedHosts[i]!;
    if (!allowed.startsWith('.')) {
      if (h === allowed) return true;
      continue;
    }
    // A subdomain: non-empty labels of [a-z0-9-] before the base domain,
    // as the RPC's ^([a-z0-9-]+\.)*base$ requires. No pattern is built
    // from data.
    if (h === allowed.slice(1)) return true;
    if (!h.endsWith(allowed)) continue;
    if (/^(?:[a-z0-9-]+\.)+$/.test(h.slice(0, h.length - allowed.length + 1))) {
      return true;
    }
  }
  return false;
}

/** Code points, as the database's char_length counts them. */
function codePoints(v: string): number {
  let count = 0;
  for (let i = 0; i < v.length; i += 1) {
    const code = v.charCodeAt(i);
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < v.length &&
      v.charCodeAt(i + 1) >= 0xdc00 &&
      v.charCodeAt(i + 1) <= 0xdfff
    ) {
      i += 1;
    }
    count += 1;
  }
  return count;
}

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
    v.length > EXTENSION_OBSERVATION_LIMITS.urlMax * 2 ||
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
  if (typeof v !== 'string' || v.length > 64) return Number.NaN;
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
  if (!isPlainRecord(raw)) return fail('observation');
  if (!hasAllowedKeysOnly(raw, ALLOWED_OBSERVATION_KEYS)) {
    return fail('observation');
  }
  const schemaVersionProp = safeOwnProp(raw, 'schema_version');
  if (
    !schemaVersionProp.ok ||
    schemaVersionProp.value !== EXTENSION_OBSERVATION_VERSION
  ) {
    return fail('schema_version');
  }
  const marketplaceProp = safeOwnProp(raw, 'marketplace');
  if (!marketplaceProp.ok || !isExtensionMarketplace(marketplaceProp.value)) {
    return fail('marketplace');
  }
  const marketplace = marketplaceProp.value;
  const listingUrlProp = safeOwnProp(raw, 'listing_url');
  if (!listingUrlProp.ok || !listingUrlOk(listingUrlProp.value, marketplace)) {
    return fail('listing_url');
  }
  const listingUrl = listingUrlProp.value;
  const externalItemIdProp = safeOwnProp(raw, 'external_item_id');
  if (
    !externalItemIdProp.ok ||
    !idOk(externalItemIdProp.value, EXTENSION_OBSERVATION_LIMITS.itemIdMax)
  ) {
    return fail('external_item_id');
  }
  const externalItemId = externalItemIdProp.value;
  const externalShopIdProp = safeOwnProp(raw, 'external_shop_id');
  if (!externalShopIdProp.ok || !nullableId(externalShopIdProp.value)) {
    return fail('external_shop_id');
  }
  const externalShopId = externalShopIdProp.value;
  const skuIdProp = safeOwnProp(raw, 'sku_id');
  if (!skuIdProp.ok || !nullableId(skuIdProp.value)) {
    return fail('sku_id');
  }
  const skuId = skuIdProp.value;
  const variantProp = safeOwnProp(raw, 'variant_label');
  if (!variantProp.ok) return fail('variant_label');
  const variant = variantProp.value;
  if (
    variant !== null &&
    (typeof variant !== 'string' ||
      variant.length < 1 ||
      variant.length > EXTENSION_OBSERVATION_LIMITS.variantMax * 2 ||
      LONE_SURROGATE_RE.test(variant) ||
      codePoints(variant) > EXTENSION_OBSERVATION_LIMITS.variantMax ||
      CONTROL_RE.test(variant))
  ) {
    return fail('variant_label');
  }
  const priceVndProp = safeOwnProp(raw, 'price_vnd');
  if (!priceVndProp.ok || !priceOk(priceVndProp.value)) {
    return fail('price_vnd');
  }
  const priceVnd = priceVndProp.value;
  const listPriceProp = safeOwnProp(raw, 'list_price_vnd');
  if (!listPriceProp.ok) return fail('list_price_vnd');
  const listPrice = listPriceProp.value;
  if (listPrice !== null && (!priceOk(listPrice) || listPrice < priceVnd)) {
    return fail('list_price_vnd');
  }
  const stockStateProp = safeOwnProp(raw, 'stock_state');
  if (!stockStateProp.ok || !isExtensionStockState(stockStateProp.value)) {
    return fail('stock_state');
  }
  const stockState = stockStateProp.value;
  const qtyProp = safeOwnProp(raw, 'stock_qty');
  if (!qtyProp.ok) return fail('stock_qty');
  const qty = qtyProp.value;
  if (
    qty !== null &&
    (typeof qty !== 'number' ||
      !Number.isFinite(qty) ||
      !Number.isInteger(qty) ||
      qty < 0 ||
      qty > EXTENSION_OBSERVATION_LIMITS.stockQtyMax)
  ) {
    return fail('stock_qty');
  }
  const observedAtProp = safeOwnProp(raw, 'observed_at');
  if (!observedAtProp.ok) return fail('observed_at');
  const observedAt = observedAtProp.value;
  const observedMs = observedAtMs(observedAt);
  if (
    typeof nowMs !== 'number' ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(observedMs) ||
    observedMs > nowMs + EXTENSION_OBSERVATION_LIMITS.futureSkewMs ||
    observedMs < nowMs - EXTENSION_OBSERVATION_LIMITS.maxAgeMs
  ) {
    return fail('observed_at');
  }
  const extractorProp = safeOwnProp(raw, 'extractor');
  if (!extractorProp.ok || !isPlainRecord(extractorProp.value)) {
    return fail('extractor');
  }
  const extractor = extractorProp.value;
  if (!hasAllowedKeysOnly(extractor, ALLOWED_EXTRACTOR_KEYS)) {
    return fail('extractor');
  }
  const extractorSourceProp = safeOwnProp(extractor, 'source');
  if (
    !extractorSourceProp.ok ||
    !isExtensionExtractorSource(extractorSourceProp.value)
  ) {
    return fail('extractor.source');
  }
  const extractorSource = extractorSourceProp.value;
  const versionProp = safeOwnProp(extractor, 'extension_version');
  if (!versionProp.ok) return fail('extractor.extension_version');
  const version = versionProp.value;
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
      external_item_id: externalItemId,
      external_shop_id: externalShopId as string | null,
      sku_id: skuId as string | null,
      variant_label: variant,
      price_vnd: priceVnd,
      list_price_vnd: listPrice as number | null,
      stock_state: stockState,
      stock_qty: qty === null ? null : qty === 0 ? 0 : qty,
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
