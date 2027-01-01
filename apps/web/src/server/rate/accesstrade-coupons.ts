import 'server-only';
import {
  buildAffiliateOutboundLink,
  type AffiliateEnvConfig,
} from '@/lib/affiliate-outbound';
import {
  appendItem,
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sliceUtf16Safe,
  stripLoneSurrogates,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import type { LiveCouponItem } from '@/lib/live-coupons';

export type { LiveCouponItem };

const ACCESSTRADE_OFFERS_URLS: readonly string[] = [
  'https://api.accesstrade.vn/v1/offers_informations?limit=30',
  'https://api.accesstrade.vn/v1/offers_informations?domain=tiki.vn&limit=10',
];
const FETCH_TIMEOUT_MS = 4_000;
const MIN_FETCH_TIMEOUT_MS = 10;
const MAX_FETCH_TIMEOUT_MS = 10_000;
const REVALIDATE_SECONDS = 900;
const DEFAULT_COUPON_LIMIT = 18;
const MAX_COUPON_LIMIT = 40;
const MAX_CONTENT_TYPE_LENGTH = 512;
const MAX_END_DATE_LENGTH = 64;

export const MAX_ACCESSTRADE_RESPONSE_BYTES = 512 * 1024;
export const MAX_ACCESSTRADE_API_KEY_LENGTH = 512;
export const MAX_ACCESSTRADE_OFFER_ENTRIES = 200;
export const MAX_ACCESSTRADE_COUPONS_PER_OFFER = 50;
export const MAX_ACCESSTRADE_COUPON_URL_LENGTH = 2_048;

const WHITESPACE_RE = /\s/;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const HAS_BIDI_OR_CONTROL_RE =
  /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;
const IPV4_LITERAL_RE = /^\d+\.\d+\.\d+\.\d+$/;
const TRAILING_DOTS_RE = /\.+$/;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const FETCH_TIMED_OUT = Symbol('accesstrade_fetch_timed_out');

const DOMAIN_STORE_LABELS: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    'shopee.vn': 'Shopee',
    'tiki.vn': 'Tiki',
    'lazada.vn': 'Lazada',
    'cellphones.com.vn': 'CellphoneS',
    'fptshop.com.vn': 'FPT Shop',
    'concung.com': 'Con Cưng',
    'thegioididong.com': 'Thế Giới Di Động',
    'dienmayxanh.com': 'Điện Máy Xanh',
    'hasaki.vn': 'Hasaki',
    'acfc.com.vn': 'ACFC',
  })
);

type StrictOwnPropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

function noop(): void {}

function safeHasOwnProto(value: object): boolean {
  try {
    return Object.hasOwn(value, '__proto__');
  } catch {
    return true;
  }
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  return !safeHasOwnProto(value);
}

function isStrictPlainArray(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) return false;
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return false;
    }
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function isWriteOnlyDescriptor(descriptor: PropertyDescriptor): boolean {
  const hasOwnValue = Object.hasOwn(descriptor, 'value');
  const hasOwnGetter =
    Object.hasOwn(descriptor, 'get') && typeof descriptor.get === 'function';
  return !hasOwnValue && !hasOwnGetter;
}

function readStrictOwnProperty(
  target: Record<string, unknown>,
  key: string
): StrictOwnPropRead {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    if (isWriteOnlyDescriptor(desc)) {
      return { ok: false };
    }
    const value = Object.hasOwn(desc, 'value')
      ? desc.value
      : desc.get!.call(target);
    return { ok: true, present: true, value };
  } catch {
    return { ok: false };
  }
}

function readSafeArrayLength(arr: readonly unknown[]): number | null {
  try {
    const len = arr.length;
    if (
      typeof len !== 'number' ||
      Object.is(len, -0) ||
      !Number.isSafeInteger(len) ||
      len < 0
    ) {
      return null;
    }
    return len;
  } catch {
    return null;
  }
}

function readStrictOwnArrayEntry(
  arr: readonly unknown[],
  index: number
): StrictOwnPropRead {
  try {
    const desc = Object.getOwnPropertyDescriptor(arr, String(index));
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    if (isWriteOnlyDescriptor(desc)) {
      return { ok: false };
    }
    const value = Object.hasOwn(desc, 'value')
      ? desc.value
      : desc.get!.call(arr);
    return { ok: true, present: true, value };
  } catch {
    return { ok: false };
  }
}

function isValidDateInstance(value: unknown): value is Date {
  try {
    return value instanceof Date && Number.isFinite(value.getTime());
  } catch {
    return false;
  }
}

function resolveLimit(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_COUPON_LIMIT;
  }
  return Math.max(
    1,
    Math.min(MAX_COUPON_LIMIT, Math.floor(normalizeZero(raw)))
  );
}

function resolveTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return FETCH_TIMEOUT_MS;
  }
  return Math.min(
    MAX_FETCH_TIMEOUT_MS,
    Math.max(MIN_FETCH_TIMEOUT_MS, Math.floor(raw))
  );
}

function normalizeValidApiKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_ACCESSTRADE_API_KEY_LENGTH ||
    WHITESPACE_RE.test(raw) ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  return raw;
}

function readProcessEnvApiKey(): unknown {
  try {
    const raw = process.env.ACCESSTRADE_API_KEY;
    return typeof raw === 'string' ? raw.trim() : raw;
  } catch {
    return undefined;
  }
}

function sanitizeAffiliateEnv(
  raw: unknown
):
  | { readonly ok: true; readonly value: AffiliateEnvConfig | undefined }
  | { readonly ok: false } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!isStrictPlainRecord(raw)) {
    return { ok: false };
  }
  const shopeeProp = readStrictOwnProperty(raw, 'shopeeAffiliateId');
  const lazadaProp = readStrictOwnProperty(raw, 'lazadaDirectPrefix');
  const pubProp = readStrictOwnProperty(raw, 'accesstradePubId');
  const extraProp = readStrictOwnProperty(raw, 'accesstradeExtraDomains');
  if (!shopeeProp.ok || !lazadaProp.ok || !pubProp.ok || !extraProp.ok) {
    return { ok: false };
  }

  const readOptStr = (
    prop: Extract<StrictOwnPropRead, { readonly ok: true }>
  ): string | null | undefined => {
    if (!prop.present || prop.value === undefined) return undefined;
    if (prop.value === null) return null;
    return typeof prop.value === 'string' ? prop.value : null;
  };

  return {
    ok: true,
    value: {
      shopeeAffiliateId: readOptStr(shopeeProp),
      lazadaDirectPrefix: readOptStr(lazadaProp),
      accesstradePubId: readOptStr(pubProp),
      accesstradeExtraDomains: readOptStr(extraProp),
    },
  };
}

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  if (!Number.isFinite(maxLen) || maxLen <= 0) return '';
  const limit = Math.floor(maxLen);
  if (limit <= 0) return '';
  const boundedRaw = sliceUtf16Safe(value, Math.max(limit * 8, 4_096));
  const cleaned = stripLoneSurrogates(boundedRaw)
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, limit).trim();
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd === -1) return false;
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#\\]/);
  const authority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  return authority.includes('@');
}

function sanitizeSafeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_ACCESSTRADE_COUPON_URL_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    HAS_BIDI_OR_CONTROL_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_ACCESSTRADE_COUPON_URL_LENGTH ||
    hasAuthorityAtSign(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    const rawHost = parsed.hostname.toLowerCase();
    if (rawHost.endsWith('..')) return null;
    const host = rawHost.replace(TRAILING_DOTS_RE, '');
    if (
      !host ||
      host.startsWith('.') ||
      host.includes('..') ||
      !host.includes('.') ||
      host === 'localhost' ||
      host === 'localhost.localdomain' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.localdomain') ||
      host.endsWith('.internal') ||
      host.endsWith('.lan') ||
      host.endsWith('.home.arpa') ||
      host.startsWith('[') ||
      host.includes(':') ||
      IPV4_LITERAL_RE.test(host)
    ) {
      return null;
    }
    const normalized = parsed.toString();
    if (
      normalized.length > MAX_ACCESSTRADE_COUPON_URL_LENGTH ||
      HAS_LONE_SURROGATE_RE.test(normalized)
    ) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

type ParsedEndDate =
  | { readonly kind: 'none' }
  | { readonly kind: 'date'; readonly date: Date }
  | { readonly kind: 'invalid' };

function parseEndDateUtc(raw: unknown): ParsedEndDate {
  if (raw === undefined || raw === null) {
    return { kind: 'none' };
  }
  if (typeof raw !== 'string') {
    return { kind: 'invalid' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { kind: 'none' };
  }
  if (
    trimmed.length > MAX_END_DATE_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    HAS_BIDI_OR_CONTROL_RE.test(trimmed)
  ) {
    return { kind: 'invalid' };
  }
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (ymd) {
    const y = Number(ymd[1]);
    const m = Number(ymd[2]);
    const d = Number(ymd[3]);
    if (m < 1 || m > 12 || d < 1 || d > 31) {
      return { kind: 'invalid' };
    }
    const dt = new Date(Date.UTC(y, m - 1, d, 23, 59, 59));
    if (
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() !== m - 1 ||
      dt.getUTCDate() !== d
    ) {
      return { kind: 'invalid' };
    }
    return { kind: 'date', date: dt };
  }
  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs)
    ? { kind: 'date', date: new Date(parsedMs) }
    : { kind: 'invalid' };
}

function formatDateDdMmYyyy(dt: Date): string {
  const day = String(dt.getUTCDate()).padStart(2, '0');
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const year = String(dt.getUTCFullYear());
  return `${day}/${month}/${year}`;
}

function resolveStoreName(domain: string): string {
  const clean = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  if (clean && Object.hasOwn(DOMAIN_STORE_LABELS, clean)) {
    const label = DOMAIN_STORE_LABELS[clean];
    if (typeof label === 'string') {
      return label;
    }
  }
  return clean || domain;
}

function resolveCouponOutboundUrl(
  domain: string,
  safeLink: string | null,
  safeAffLink: string | null,
  affiliateEnv?: AffiliateEnvConfig
): string | null {
  const cleanDomain = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');

  // Priority 1: For Shopee coupons, route clean Shopee URL through Tier 1 Shopee Direct Affiliate
  // and NEVER fall back to Accesstrade aff_link when clean link is absent.
  if (cleanDomain === 'shopee.vn' || cleanDomain.endsWith('.shopee.vn')) {
    if (!safeLink) return null;
    const direct = buildAffiliateOutboundLink(safeLink, {
      placement: 'deals_coupon',
      env: affiliateEnv,
    });
    return direct.href;
  }

  // Priority 2: For other stores, route through our 3-tier affiliate router first, else Accesstrade aff_link
  if (safeLink) {
    const routed = buildAffiliateOutboundLink(safeLink, {
      placement: 'deals_coupon',
      env: affiliateEnv,
    });
    if (routed.isAffiliate) return routed.href;
  }

  return safeAffLink ?? safeLink;
}

function parseAccesstradeCouponsWithExpiry(
  payload: unknown,
  options: {
    now?: Date;
    limit?: number;
    affiliateEnv?: AffiliateEnvConfig;
  } = {}
): {
  readonly valid: boolean;
  readonly coupons: LiveCouponItem[];
  readonly expiresAtMsById: Map<string, number>;
} {
  const emptyExpiry = new Map<string, number>();
  if (!isStrictPlainRecord(payload)) {
    return { valid: false, coupons: [], expiresAtMsById: emptyExpiry };
  }

  let now = new Date();
  let limit = DEFAULT_COUPON_LIMIT;
  let affiliateEnv: AffiliateEnvConfig | undefined;

  if (options !== undefined) {
    if (!isStrictPlainRecord(options)) {
      return { valid: false, coupons: [], expiresAtMsById: emptyExpiry };
    }
    const nowProp = readStrictOwnProperty(options, 'now');
    const limitProp = readStrictOwnProperty(options, 'limit');
    const envProp = readStrictOwnProperty(options, 'affiliateEnv');
    if (!nowProp.ok || !limitProp.ok || !envProp.ok) {
      return { valid: false, coupons: [], expiresAtMsById: emptyExpiry };
    }

    if (nowProp.present && nowProp.value !== undefined) {
      if (!isValidDateInstance(nowProp.value)) {
        return { valid: false, coupons: [], expiresAtMsById: emptyExpiry };
      }
      now = nowProp.value;
    }
    if (limitProp.present && limitProp.value !== undefined) {
      limit = resolveLimit(limitProp.value);
    }
    if (envProp.present && envProp.value !== undefined) {
      const sanitizedEnv = sanitizeAffiliateEnv(envProp.value);
      if (!sanitizedEnv.ok) {
        return { valid: false, coupons: [], expiresAtMsById: emptyExpiry };
      }
      affiliateEnv = sanitizedEnv.value;
    }
  }

  const dataProp = readStrictOwnProperty(payload, 'data');
  if (!dataProp.ok || !dataProp.present) {
    return { valid: false, coupons: [], expiresAtMsById: emptyExpiry };
  }
  const rawList = dataProp.value;
  if (!isStrictPlainArray(rawList)) {
    return { valid: false, coupons: [], expiresAtMsById: emptyExpiry };
  }

  const dataLen = readSafeArrayLength(rawList);
  if (dataLen === null) {
    return { valid: false, coupons: [], expiresAtMsById: emptyExpiry };
  }
  if (dataLen === 0) {
    return { valid: true, coupons: [], expiresAtMsById: emptyExpiry };
  }
  const offerScanLimit = Math.min(dataLen, MAX_ACCESSTRADE_OFFER_ENTRIES);

  const nowMs = now.getTime();
  const seen = new Set<string>();
  const results: LiveCouponItem[] = [];
  const expiresAtMsById = new Map<string, number>();

  for (let i = 0; i < offerScanLimit; i += 1) {
    if (results.length >= limit) break;
    const entryProp = readStrictOwnArrayEntry(rawList, i);
    if (!entryProp.ok || !entryProp.present) continue;
    const entry = entryProp.value;
    if (!isStrictPlainRecord(entry)) continue;

    const domainProp = readStrictOwnProperty(entry, 'domain');
    const endTimeProp = readStrictOwnProperty(entry, 'end_time');
    const linkProp = readStrictOwnProperty(entry, 'link');
    const affLinkProp = readStrictOwnProperty(entry, 'aff_link');
    const idProp = readStrictOwnProperty(entry, 'id');
    const contentProp = readStrictOwnProperty(entry, 'content');
    const couponsProp = readStrictOwnProperty(entry, 'coupons');
    if (
      !domainProp.ok ||
      !endTimeProp.ok ||
      !linkProp.ok ||
      !affLinkProp.ok ||
      !idProp.ok ||
      !contentProp.ok ||
      !couponsProp.ok
    ) {
      continue;
    }

    const domain = cleanText(domainProp.value, 128)
      .toLowerCase()
      .replace(/^www\./, '');
    if (!domain) continue;

    const parsedEnd = endTimeProp.present
      ? parseEndDateUtc(endTimeProp.value)
      : ({ kind: 'none' } as const);
    if (parsedEnd.kind === 'invalid') continue;
    const endDate = parsedEnd.kind === 'date' ? parsedEnd.date : null;
    if (endDate && endDate.getTime() < nowMs) continue;

    const safeLink = sanitizeSafeHttpUrl(linkProp.value);
    const safeAffLink = sanitizeSafeHttpUrl(affLinkProp.value);
    const outboundUrl = resolveCouponOutboundUrl(
      domain,
      safeLink,
      safeAffLink,
      affiliateEnv
    );
    if (!outboundUrl) continue;

    let offerId = '';
    if (idProp.present) {
      if (typeof idProp.value === 'number') {
        if (Number.isFinite(idProp.value)) {
          offerId = String(normalizeZero(idProp.value));
        }
      } else {
        offerId = cleanText(idProp.value, 128);
      }
    }
    const fallbackContent = cleanText(contentProp.value, 240);

    if (!couponsProp.present || !isStrictPlainArray(couponsProp.value)) {
      continue;
    }
    const rawCoupons = couponsProp.value;
    const couponsLen = readSafeArrayLength(rawCoupons);
    if (couponsLen === null || couponsLen === 0) continue;
    const couponScanLimit = Math.min(
      couponsLen,
      MAX_ACCESSTRADE_COUPONS_PER_OFFER
    );

    for (let j = 0; j < couponScanLimit; j += 1) {
      if (results.length >= limit) break;
      const rawCouponProp = readStrictOwnArrayEntry(rawCoupons, j);
      if (!rawCouponProp.ok || !rawCouponProp.present) continue;
      const rawCoupon = rawCouponProp.value;
      if (!isStrictPlainRecord(rawCoupon)) continue;

      const couponCodeProp = readStrictOwnProperty(rawCoupon, 'coupon_code');
      const altCodeProp = readStrictOwnProperty(rawCoupon, 'code');
      const couponDescProp = readStrictOwnProperty(rawCoupon, 'coupon_desc');
      const altDescProp = readStrictOwnProperty(rawCoupon, 'desc');
      if (
        !couponCodeProp.ok ||
        !altCodeProp.ok ||
        !couponDescProp.ok ||
        !altDescProp.ok
      ) {
        continue;
      }

      const rawCode =
        couponCodeProp.present &&
        couponCodeProp.value !== undefined &&
        couponCodeProp.value !== null
          ? couponCodeProp.value
          : altCodeProp.value;
      const code = sliceUtf16Safe(cleanText(rawCode, 48).toUpperCase(), 48);
      if (!code || code.length < 3) continue;

      const rawDesc =
        couponDescProp.present &&
        couponDescProp.value !== undefined &&
        couponDescProp.value !== null
          ? couponDescProp.value
          : altDescProp.value;
      const desc = cleanText(rawDesc, 220) || fallbackContent;
      if (!desc) continue;

      const dedupeKey = `${domain}|${code}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const couponId = `${offerId || domain}-${code}`;
      appendItem(results, {
        id: couponId,
        domain,
        storeName: resolveStoreName(domain),
        code,
        description: desc,
        outboundUrl,
        expiresDateLabel: endDate ? formatDateDdMmYyyy(endDate) : null,
      });
      if (endDate) {
        expiresAtMsById.set(couponId, endDate.getTime());
      }
    }
  }

  return { valid: true, coupons: results, expiresAtMsById };
}

export function parseAccesstradeCouponsPayload(
  payload: unknown,
  options: {
    now?: Date;
    limit?: number;
    affiliateEnv?: AffiliateEnvConfig;
  } = {}
): LiveCouponItem[] {
  return parseAccesstradeCouponsWithExpiry(payload, options).coupons;
}

function mergeInterleavedCoupons(
  buckets: ReadonlyArray<readonly LiveCouponItem[]>,
  limit: number
): LiveCouponItem[] {
  const maxItems = resolveLimit(limit);
  const seen = new Set<string>();
  const merged: LiveCouponItem[] = [];
  const cursors = buckets.map(() => 0);

  while (merged.length < maxItems) {
    let progressed = false;
    for (let i = 0; i < buckets.length && merged.length < maxItems; i += 1) {
      const list = buckets[i]!;
      while (cursors[i]! < list.length) {
        const item = list[cursors[i]!]!;
        cursors[i]! += 1;
        const key = `${item.domain}|${item.code}`;
        if (seen.has(key)) continue;
        seen.add(key);
        appendItem(merged, item);
        progressed = true;
        break;
      }
    }
    if (!progressed) break;
  }

  return merged;
}

function isSignalAbortedSafe(signal: AbortSignal): boolean {
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

function abortControllerBestEffort(controller: AbortController): void {
  try {
    if (typeof DOMException === 'function') {
      controller.abort(
        new DOMException('Accesstrade request timed out', 'TimeoutError')
      );
    } else {
      controller.abort();
    }
  } catch {
    try {
      controller.abort();
    } catch {
      // Ignore abort errors on custom or already-aborted controllers.
    }
  }
}

function safeIsResponse(value: unknown): value is Response {
  if (typeof Response !== 'function') return false;
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

function safeIsHeaders(value: unknown): value is Headers {
  if (typeof Headers !== 'function') return false;
  try {
    return value instanceof Headers;
  } catch {
    return false;
  }
}

function readResponseField(
  res: object,
  key: 'ok' | 'status' | 'headers'
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    if (Object.hasOwn(res, '__proto__')) {
      return { ok: false };
    }
    const ownDesc = Object.getOwnPropertyDescriptor(res, key);
    if (ownDesc !== undefined) {
      if (isWriteOnlyDescriptor(ownDesc)) {
        return { ok: false };
      }
      const value = Object.hasOwn(ownDesc, 'value')
        ? ownDesc.value
        : ownDesc.get!.call(res);
      return { ok: true, value };
    }
    if (!safeIsResponse(res)) {
      return { ok: false };
    }
    return {
      ok: true,
      value: res[key],
    };
  } catch {
    return { ok: false };
  }
}

function isValidCouponResponseStatus(status: unknown): status is number {
  return (
    typeof status === 'number' &&
    !Object.is(status, -0) &&
    Number.isSafeInteger(status) &&
    status >= 200 &&
    status <= 299 &&
    status !== 204 &&
    status !== 205
  );
}

function isAllowedJsonContentType(headers: unknown): boolean {
  if (
    headers === null ||
    headers === undefined ||
    typeof headers !== 'object'
  ) {
    return false;
  }
  let raw: unknown;
  try {
    if (Object.hasOwn(headers, '__proto__')) {
      return false;
    }
    const ownGetDesc = Object.getOwnPropertyDescriptor(headers, 'get');
    let getFn: unknown;
    if (ownGetDesc !== undefined) {
      if (isWriteOnlyDescriptor(ownGetDesc)) {
        return false;
      }
      getFn = Object.hasOwn(ownGetDesc, 'value')
        ? ownGetDesc.value
        : ownGetDesc.get!.call(headers);
    } else if (safeIsHeaders(headers)) {
      getFn = headers.get;
    } else {
      return false;
    }
    if (typeof getFn !== 'function') {
      return false;
    }
    raw = (getFn as (name: string) => unknown).call(headers, 'content-type');
  } catch {
    return false;
  }
  if (raw === null) {
    return true;
  }
  if (typeof raw !== 'string') {
    return false;
  }
  if (
    raw.length === 0 ||
    raw.length > MAX_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return JSON_MEDIA_TYPE_RE.test(mediaType);
}

export interface LiveCouponsResult {
  readonly coupons: LiveCouponItem[];
  readonly degraded: boolean;
  readonly expiresAtMsById?: ReadonlyMap<string, number>;
}

async function fetchSingleOffersUrl(
  url: string,
  config: {
    readonly apiKey: string;
    readonly limit: number;
    readonly fetchImpl: typeof fetch;
    readonly affiliateEnv: AffiliateEnvConfig | undefined;
    readonly timeoutMs: number;
  }
): Promise<LiveCouponsResult> {
  const controller = new AbortController();
  let timedOut = false;
  let resolveTimeout!: (value: typeof FETCH_TIMED_OUT) => void;
  const timeoutPromise = new Promise<typeof FETCH_TIMED_OUT>((resolve) => {
    resolveTimeout = resolve;
  });

  let timerId: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timerId = null;
    timedOut = true;
    abortControllerBestEffort(controller);
    resolveTimeout(FETCH_TIMED_OUT);
  }, config.timeoutMs);

  let response: Response | null = null;
  let handedToBodyReader = false;
  let fetchHandled = false;
  try {
    const fetchPromise = Promise.resolve().then(() =>
      config.fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Authorization: `Token ${config.apiKey}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
        next: { revalidate: REVALIDATE_SECONDS },
      } as RequestInit)
    );
    fetchPromise.then((lateRes) => {
      if (
        !fetchHandled &&
        timedOut &&
        lateRes !== null &&
        typeof lateRes === 'object' &&
        !safeIsArray(lateRes)
      ) {
        cancelUnreadResponseBody(lateRes as Response);
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, timeoutPromise]);
    if (raced !== FETCH_TIMED_OUT) {
      fetchHandled = true;
    }
    if (
      raced === FETCH_TIMED_OUT ||
      timedOut ||
      isSignalAbortedSafe(controller.signal)
    ) {
      if (
        raced !== FETCH_TIMED_OUT &&
        raced !== null &&
        typeof raced === 'object' &&
        !safeIsArray(raced)
      ) {
        cancelUnreadResponseBody(raced as Response);
      }
      return { coupons: [], degraded: true };
    }

    if (raced === null || typeof raced !== 'object' || safeIsArray(raced)) {
      return { coupons: [], degraded: true };
    }
    response = raced as Response;

    const okField = readResponseField(response, 'ok');
    const statusField = readResponseField(response, 'status');
    const headersField = readResponseField(response, 'headers');
    if (
      !okField.ok ||
      !statusField.ok ||
      !headersField.ok ||
      okField.value !== true ||
      !isValidCouponResponseStatus(statusField.value) ||
      !isAllowedJsonContentType(headersField.value)
    ) {
      cancelUnreadResponseBody(response);
      return { coupons: [], degraded: true };
    }

    if (timedOut || isSignalAbortedSafe(controller.signal)) {
      cancelUnreadResponseBody(response);
      return { coupons: [], degraded: true };
    }

    handedToBodyReader = true;
    const bodyRead = await readBoundedJsonResponse(
      response,
      MAX_ACCESSTRADE_RESPONSE_BYTES,
      controller.signal
    );
    if (!bodyRead.ok) {
      return { coupons: [], degraded: true };
    }
    const parsed = parseAccesstradeCouponsWithExpiry(bodyRead.value, {
      limit: config.limit,
      affiliateEnv: config.affiliateEnv,
    });
    if (!parsed.valid) {
      return { coupons: [], degraded: true };
    }
    return {
      coupons: parsed.coupons,
      degraded: false,
      expiresAtMsById: parsed.expiresAtMsById,
    };
  } catch {
    if (response !== null && !handedToBodyReader) {
      cancelUnreadResponseBody(response);
    }
    return { coupons: [], degraded: true };
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  }
}

export interface GetCachedLiveCouponsOptions {
  limit?: number;
  fetchFn?: typeof fetch;
  apiKey?: string;
  affiliateEnv?: AffiliateEnvConfig;
  timeoutMs?: number;
}

/**
 * Fetches live Accesstrade coupons along with a `degraded` flag distinguishing
 * transient upstream/timeout/parse failures from a legitimate empty coupon list
 * so ISR routes like `/deals` never cache an outage as empty for 600s
 * (DOS/Rate#7081).
 */
export async function getCachedLiveCouponsWithStatus(
  options: GetCachedLiveCouponsOptions = {}
): Promise<LiveCouponsResult> {
  if (options !== undefined && !isStrictPlainRecord(options)) {
    return { coupons: [], degraded: false };
  }

  let rawApiKey: unknown;
  let limit = DEFAULT_COUPON_LIMIT;
  let fetchImpl: typeof fetch | undefined;
  let affiliateEnv: AffiliateEnvConfig | undefined;
  let timeoutMs = FETCH_TIMEOUT_MS;

  if (options !== undefined) {
    const apiKeyProp = readStrictOwnProperty(options, 'apiKey');
    const limitProp = readStrictOwnProperty(options, 'limit');
    const fetchFnProp = readStrictOwnProperty(options, 'fetchFn');
    const affiliateEnvProp = readStrictOwnProperty(options, 'affiliateEnv');
    const timeoutMsProp = readStrictOwnProperty(options, 'timeoutMs');
    if (
      !apiKeyProp.ok ||
      !limitProp.ok ||
      !fetchFnProp.ok ||
      !affiliateEnvProp.ok ||
      !timeoutMsProp.ok
    ) {
      return { coupons: [], degraded: false };
    }

    rawApiKey =
      apiKeyProp.present && apiKeyProp.value !== undefined
        ? apiKeyProp.value
        : readProcessEnvApiKey();

    if (limitProp.present && limitProp.value !== undefined) {
      limit = resolveLimit(limitProp.value);
    }

    if (fetchFnProp.present && fetchFnProp.value !== undefined) {
      if (typeof fetchFnProp.value !== 'function') {
        return { coupons: [], degraded: false };
      }
      fetchImpl = fetchFnProp.value as typeof fetch;
    }

    if (affiliateEnvProp.present && affiliateEnvProp.value !== undefined) {
      const sanitizedEnv = sanitizeAffiliateEnv(affiliateEnvProp.value);
      if (!sanitizedEnv.ok) {
        return { coupons: [], degraded: false };
      }
      affiliateEnv = sanitizedEnv.value;
    }

    if (timeoutMsProp.present && timeoutMsProp.value !== undefined) {
      timeoutMs = resolveTimeoutMs(timeoutMsProp.value);
    }
  } else {
    rawApiKey = readProcessEnvApiKey();
  }

  const apiKey = normalizeValidApiKey(rawApiKey);
  if (!apiKey) return { coupons: [], degraded: false };

  const resolvedFetch =
    fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  if (!resolvedFetch) return { coupons: [], degraded: false };

  try {
    const settled = await Promise.allSettled(
      ACCESSTRADE_OFFERS_URLS.map((url) =>
        fetchSingleOffersUrl(url, {
          apiKey,
          limit,
          fetchImpl: resolvedFetch,
          affiliateEnv,
          timeoutMs,
        })
      )
    );

    let anyDegraded = false;
    let anyHealthy = false;
    const buckets: LiveCouponItem[][] = [];
    const mergedExpiry = new Map<string, number>();
    for (const res of settled) {
      if (res.status === 'rejected') {
        anyDegraded = true;
        continue;
      }
      if (res.value.degraded) {
        anyDegraded = true;
      } else {
        anyHealthy = true;
      }
      if (res.value.coupons.length > 0) {
        buckets.push(res.value.coupons);
        if (res.value.expiresAtMsById) {
          for (const [id, ms] of res.value.expiresAtMsById) {
            if (!mergedExpiry.has(id)) {
              mergedExpiry.set(id, ms);
            }
          }
        }
      }
    }

    const coupons = mergeInterleavedCoupons(buckets, limit);
    const expiresAtMsById = new Map<string, number>();
    for (const coupon of coupons) {
      const ms = mergedExpiry.get(coupon.id);
      if (ms !== undefined) {
        expiresAtMsById.set(coupon.id, ms);
      }
    }
    const degraded =
      (!anyHealthy && anyDegraded) || (anyDegraded && coupons.length === 0);
    return { coupons, degraded, expiresAtMsById };
  } catch {
    return { coupons: [], degraded: true };
  }
}

export async function getCachedLiveCoupons(
  options: GetCachedLiveCouponsOptions = {}
): Promise<LiveCouponItem[]> {
  const { coupons } = await getCachedLiveCouponsWithStatus(options);
  return coupons;
}
