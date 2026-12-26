import type {
  ExtractedPageProductSignal,
  ExtractedStockState,
  SupportedEcommercePlatform,
} from '../types.js';
import { sliceCodePoints, stripLoneSurrogates } from '../surrogate-safe.js';

const MAX_URL_LENGTH = 2048;
const MAX_RAW_URL_INPUT_LENGTH = 4096;
const MAX_PRICE_TEXT_LENGTH = 512;
const MAX_JSON_LD_SCRIPT_COUNT = 24;
const MAX_JSON_LD_TEXT_LENGTH = 262_144;
const MAX_JSON_LD_ENTITIES = 100;
const MAX_JSON_LD_OFFERS = 100;
const MAX_JSON_LD_DEPTH = 3;
const MAX_JSON_LD_TYPES = 32;
const MAX_JSON_LD_AVAILABILITY_ITEMS = 32;
const MAX_JSON_LD_PRICE_SPECS = 10;
const MAX_DOM_NODES_PER_SELECTOR = 64;
const MAX_VARIANT_LABELS = 16;
const MAX_VARIANT_INPUT_LENGTH = 256;
const MAX_VARIANT_TOKENS = 32;
const MAX_SKU_INPUT_LENGTH = 128;
const MAX_AVAILABILITY_LENGTH = 200;
const MAX_RATING_STRING_LENGTH = 64;
const MAX_PATH_SEGMENTS = 32;
const MAX_TITLE_PIPE_SEGMENTS = 64;
const MAX_PROTO_DEPTH = 16;
const MAX_TIKTOK_REHYDRATION_TEXT_LENGTH = 1_500_000;
const MAX_TIKTOK_REHYDRATION_DEPTH = 12;
const MAX_TIKTOK_REHYDRATION_NODES = 500;
const TIKTOK_REHYDRATION_SCRIPT_IDS = [
  '__UNIVERSAL_DATA_FOR_REHYDRATION__',
  '__MODERN_ROUTER_DATA__',
  'SIGI_STATE',
] as const;

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SUPPORTED_ECOMMERCE_PLATFORMS: ReadonlySet<SupportedEcommercePlatform> =
  new Set<SupportedEcommercePlatform>([
    'shopee',
    'lazada',
    'tiki',
    'tiktok',
    'cellphones',
    'tgdd',
    'dienmayxanh',
    'topzone',
    'fptshop',
    'hoangha',
    'didongviet',
    'phongvu',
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
  ]);

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_OBJECT_KEYS.has(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function safeArrayLength(raw: readonly unknown[]): number {
  try {
    const len = raw.length;
    return Number.isSafeInteger(len) && len >= 0 ? len : 0;
  } catch {
    return 0;
  }
}

function forEachOwnArrayItem(
  raw: unknown,
  maxItems: number,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(raw) || maxItems <= 0) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length && visited < maxItems; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length) continue;
    let hasOwn = false;
    try {
      hasOwn = Object.hasOwn(raw, key);
    } catch {
      continue;
    }
    if (!hasOwn) continue;
    let item: unknown;
    try {
      item = raw[index];
    } catch {
      continue;
    }
    visited += 1;
    if (visitor(item) === false) break;
  }
}

function safeReadProp(obj: unknown, propName: string): unknown {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    UNSAFE_OBJECT_KEYS.has(propName)
  ) {
    return undefined;
  }
  try {
    let current: object | null = obj;
    let depth = 0;
    while (current && current !== Object.prototype && depth < MAX_PROTO_DEPTH) {
      const desc = Object.getOwnPropertyDescriptor(current, propName);
      if (desc) {
        if ('value' in desc) return desc.value;
        if (typeof desc.get === 'function') return desc.get.call(obj);
        return undefined;
      }
      current = Object.getPrototypeOf(current) as object | null;
      depth += 1;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function safeCallMethod(
  obj: unknown,
  methodName: string,
  ...args: unknown[]
): unknown {
  const fn = safeReadProp(obj, methodName);
  if (typeof fn !== 'function') return undefined;
  try {
    return Function.prototype.apply.call(fn, obj, args);
  } catch {
    return undefined;
  }
}

function collectOwnNodes(raw: unknown, maxItems: number): unknown[] {
  if (raw === null || typeof raw !== 'object' || maxItems <= 0) return [];
  const out: unknown[] = [];
  if (safeIsArray(raw)) {
    forEachOwnArrayItem(raw, maxItems, (item) => {
      if (item !== null && typeof item === 'object') {
        out.push(item);
      }
    });
    return out;
  }

  let keys: string[] = [];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const rawLength = safeReadProp(raw, 'length');
  const validLen =
    typeof rawLength === 'number' &&
    Number.isSafeInteger(rawLength) &&
    rawLength >= 0
      ? rawLength
      : null;

  let sawNumericKey = false;
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0) continue;
    if (validLen !== null && index >= validLen) continue;
    sawNumericKey = true;
    let hasOwn = false;
    try {
      hasOwn = Object.hasOwn(raw, key);
    } catch {
      continue;
    }
    if (!hasOwn) continue;
    let item: unknown;
    try {
      item = (raw as Record<string, unknown>)[key];
    } catch {
      continue;
    }
    if (item !== null && typeof item === 'object') {
      out.push(item);
    }
  }
  if (sawNumericKey || validLen !== null) {
    return out;
  }

  const forEachFn = safeReadProp(raw, 'forEach');
  if (typeof forEachFn === 'function') {
    try {
      Function.prototype.call.call(forEachFn, raw, (item: unknown) => {
        if (
          out.length < maxItems &&
          item !== null &&
          typeof item === 'object'
        ) {
          out.push(item);
        }
      });
    } catch {
      return out;
    }
  }
  return out;
}

/**
 * Strip all tracking query strings (sp_atk, xptdk, utm_*, fbclid, etc.) and hashes.
 */
function isValidDetectorHostname(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    Boolean(lower) &&
    !lower.startsWith('.') &&
    !lower.endsWith('.') &&
    !lower.includes('..')
  );
}

export function sanitizeProductUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_RAW_URL_INPUT_LENGTH) {
    return null;
  }
  const cleaned = stripLoneSurrogates(rawUrl)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned || cleaned.length > MAX_URL_LENGTH || /\s/.test(cleaned)) {
    return null;
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    if (!isValidDetectorHostname(parsed.hostname)) {
      return null;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return null;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

function isDomainOrSubdomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function detectEcommercePlatform(
  url: string
): SupportedEcommercePlatform | null {
  if (typeof url !== 'string' || url.length > MAX_RAW_URL_INPUT_LENGTH) {
    return null;
  }
  const cleaned = stripLoneSurrogates(url)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned || cleaned.length > MAX_URL_LENGTH || /\s/.test(cleaned)) {
    return null;
  }
  let host: string;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    if (!isValidDetectorHostname(parsed.hostname)) {
      return null;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return null;
    }
    host = parsed.hostname.toLowerCase();
  } catch {
    return null;
  }

  if (isDomainOrSubdomain(host, 'shopee.vn')) return 'shopee';
  if (isDomainOrSubdomain(host, 'lazada.vn')) return 'lazada';
  if (isDomainOrSubdomain(host, 'tiki.vn')) return 'tiki';
  if (isDomainOrSubdomain(host, 'tiktok.com')) return 'tiktok';
  if (isDomainOrSubdomain(host, 'cellphones.com.vn')) return 'cellphones';
  if (isDomainOrSubdomain(host, 'thegioididong.com')) return 'tgdd';
  if (isDomainOrSubdomain(host, 'dienmayxanh.com')) return 'dienmayxanh';
  if (isDomainOrSubdomain(host, 'topzone.vn')) return 'topzone';
  if (isDomainOrSubdomain(host, 'fptshop.com.vn')) return 'fptshop';
  if (isDomainOrSubdomain(host, 'hoanghamobile.com')) return 'hoangha';
  if (isDomainOrSubdomain(host, 'didongviet.vn')) return 'didongviet';
  if (isDomainOrSubdomain(host, 'phongvu.vn')) return 'phongvu';
  if (isDomainOrSubdomain(host, 'gearvn.com')) return 'gearvn';
  if (isDomainOrSubdomain(host, 'nguyenkim.com')) return 'nguyenkim';
  if (isDomainOrSubdomain(host, 'shopdunk.com')) return 'shopdunk';
  if (isDomainOrSubdomain(host, 'hacom.vn')) return 'hacom';
  if (isDomainOrSubdomain(host, 'clickbuy.com.vn')) return 'clickbuy';
  if (isDomainOrSubdomain(host, 'viettelstore.vn')) return 'viettelstore';
  if (isDomainOrSubdomain(host, 'pico.vn')) return 'pico';
  if (isDomainOrSubdomain(host, 'mediamart.vn')) return 'mediamart';
  if (isDomainOrSubdomain(host, 'memoryzone.com.vn')) return 'memoryzone';
  if (isDomainOrSubdomain(host, 'anphatpc.com.vn')) return 'anphatpc';
  return null;
}

const RETAIL_NON_PRODUCT_FIRST_SEGMENTS = new Set([
  'tin-tuc',
  'tin-khuyen-mai',
  'cong-nghe',
  'sforum',
  'dchannel',
  'hoi-dap',
  'huong-dan',
  'khuyen-mai',
  'hot-deal',
  'tra-gop',
  'thu-cu-doi-moi',
  'bao-hanh',
  'tra-bao-hanh',
  'tra-cuu-bao-hanh',
  'chinh-sach',
  'lien-he',
  'gioi-thieu',
  've-chung-toi',
  'tuyen-dung',
  'so-sanh',
  'so-sanh-san-pham',
  'compare',
  'cua-hang',
  'showroom',
  'sieu-thi',
  'he-thong-cua-hang',
  'he-thong-sieu-thi',
  'he-thong-showroom',
  'he-thong-trung-tam',
  'trung-tam-bao-hanh',
  'catalogsearch',
  'tim-kiem',
  'ket-qua-tim-kiem',
  'tim',
  'search',
  'filter',
  'cart',
  'gio-hang',
  'checkout',
  'thanh-toan',
  'account',
  'tai-khoan',
  'taikhoan',
  'login',
  'dang-nhap',
  'register',
  'dang-ky',
  'logout',
  'dang-xuat',
  'auth',
  'captcha',
  'challenge',
  'blog',
  'blogs',
  'news',
  'event',
  'su-kien',
  'landing',
  'collection',
  'collections',
  'pages',
  'page',
  'policies',
  'tag',
  'tags',
  'brand',
  'thuong-hieu',
  'buildpc',
  'xay-dung-cau-hinh',
  'sua-chua',
  'dich-vu',
  'may-cu',
  'hang-cu',
  'may-cu-gia-re',
  'likenew',
  'like-new',
  'outlet',
  'xa-kho',
  'ajax',
  'api',
  'media',
  'static',
  'assets',
  'cdn-cgi',
  'c',
  'danh-muc',
]);

const RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX =
  /^(?:chinh-sach-|quy-che-|huong-dan-|dieu-khoan-|gioi-thieu(?:-|$)|ve-chung-toi(?:-|$)|tin-khuyen-mai(?:-|$)|tin-tuc-|khuyen-mai-|sua-chua(?:-|$)|dich-vu(?:-|$)|tra-bao-hanh(?:-|$)|tra-cuu-bao-hanh(?:-|$)|he-thong-(?:cua-hang|sieu-thi|showroom|trung-tam)(?:-|$)|ket-qua-tim-kiem$|so-sanh(?:-san-pham)?$|buildpc$|xay-dung-cau-hinh$)/i;

const RETAIL_AUTH_SEGMENT_REGEX =
  /^(?:login|register|account|tai-khoan|taikhoan|dang-nhap|dang-ky|logout|dang-xuat|auth|captcha|challenge)$/i;

const RETAIL_STATIC_ASSET_EXT_REGEX =
  /\.(?:js|mjs|cjs|json|css|xml|txt|pdf|zip|rar|7z|png|jpe?g|webp|avif|svg|gif|ico|woff2?|ttf|eot|map|mp[34]|webm|aspx|ashx|axd|php)$/i;

const ANPHAT_DESK_PHONE_SLUG_REGEX =
  /^(?:dien-thoai-(?:huu-tuyen|ip|ban|de-ban|khong-day|keo-dai|hoi-nghi)|tong-dai-ip)(?:-|$)/i;

const RETAIL_CATEGORY_ROOT_SLUGS = new Set([
  'dtdd',
  'mtb',
  'dien-thoai',
  'dien-thoai-di-dong',
  'dien-thoai-thong-minh',
  'mobile',
  'smartphones',
  'laptop',
  'laptops',
  'laptop-gaming',
  'laptop-gaming-do-hoa',
  'laptop-van-phong',
  'laptop-tablet-mobile',
  'may-tinh-xach-tay',
  'may-tinh-xach-tay-laptop',
  'may-tinh-bang',
  'may-tinh-bang-tablet',
  'tablet',
  'tablets',
  'dong-ho',
  'dong-ho-thong-minh',
  'smartwatch',
  'smartwatches',
  'tai-nghe',
  'tai-nghe-bluetooth',
  'tai-nghe-nhet-tai',
  'tai-nghe-chup-tai',
  'tai-nghe-gaming',
  'am-thanh',
  'thiet-bi-am-thanh',
  'loa',
  'earbuds',
  'phu-kien',
  'phu-kien-di-dong',
  'linh-kien',
  'linh-kien-may-tinh',
  'man-hinh',
  'man-hinh-may-tinh',
  'pc',
  'pc-gaming',
  'pc-van-phong-do-hoa',
  'may-tinh-de-ban',
  'gaming-gear',
  'tivi',
  'tu-lanh',
  'may-giat',
  'may-lanh',
  'gia-dung',
  'dien-gia-dung',
  'dien-may',
  'sim-so',
  'san-pham',
  'products',
  'product',
  'apple',
  'apple-iphone',
  'apple-ipad',
  'apple-watch',
  'iphone',
  'ipad',
  'macbook',
  'watch',
  'airpods',
]);

// A path ending in a bare brand lists that brand's products, as in
// cellphones.com.vn/mobile/apple.html or fptshop.com.vn/dien-thoai/samsung;
// no product slug is a brand alone (DOS/Rate#1246). Keep these rules in
// sync with parseEcommerceUrlOrQuery in apps/web/src/lib/rate-domain-core.ts.
const RETAIL_BRAND_LISTING_SLUGS = new Set([
  'apple',
  'samsung',
  'xiaomi',
  'redmi',
  'poco',
  'oppo',
  'vivo',
  'realme',
  'oneplus',
  'honor',
  'huawei',
  'nokia',
  'motorola',
  'sony',
  'google',
  'asus',
  'acer',
  'lenovo',
  'dell',
  'hp',
  'msi',
  'lg',
  'tecno',
  'infinix',
  'itel',
  'nubia',
  'zte',
  'masstel',
  'benco',
  'garmin',
  'amazfit',
  'jbl',
  'marshall',
  'anker',
  'baseus',
  'ugreen',
  'logitech',
  'razer',
  'corsair',
  'hyperx',
  'steelseries',
  'bose',
  'sennheiser',
  'gigabyte',
  'tcl',
  'mac',
]);

// "iphone-16-series" lists a series; a case or screen protector for it
// ("op-lung-iphone-16-series") is a product.
const ACCESSORY_SLUG_PREFIX =
  /^(?:op|bao|cuong-luc|kinh|mieng-dan|dan|sac|cu-sac|cap|day|tui|vo|ban-phim|chuot)-/;
const isSeriesListingSlug = (slug: string) =>
  /-series$/.test(slug) && !ACCESSORY_SLUG_PREFIX.test(slug);

const MEDIAMART_ALLOWED_CATEGORY_PREFIXES = new Set([
  'smartphones',
  'dien-thoai',
  'dien-thoai-di-dong',
  'laptop',
  'may-tinh-xach-tay',
  'macbook',
  'may-tinh-bang',
  'tablet',
  'ipad',
  'smartwatch',
  'dong-ho-thong-minh',
  'tai-nghe',
  'san-pham',
  'products',
]);

const HACOM_CATEGORY_BRAND_SLUG_REGEX =
  /^(?:laptop-(?:asus(?:-(?:vivobook|zenbook|tuf|rog|expertbook|proart))?|dell(?:-(?:inspiron|vostro|xps|latitude|alienware|precision))?|acer(?:-(?:aspire|nitro|swift|predator|travelmate))?|lenovo(?:-(?:thinkpad|thinkbook|ideapad|legion|loq|yoga))?|hp(?:-(?:pavilion|victus|omen|envy|probook|elitebook|omnibook))?|msi(?:-(?:modern|katana|cyborg|prestige|stealth|raider|thin|sword))?|apple(?:-(?:macbook|macbook-air|macbook-pro))?|lg(?:-gram)?|gigabyte(?:-(?:aorus|aero|gaming))?)|may-tinh-nguyen-bo-theo-hang|may-tinh-mini-da-dung)$/i;

const CLICKBUY_NON_PRODUCT_SLUG_REGEX =
  /^(?:dien-thoai-(?:iphone|samsung|xiaomi|oppo|vivo|realme|nokia|honor|asus|tcl|google|sony|tecno|infinix|masstel|itel)|(?:iphone|samsung|dien-thoai|ipad|macbook|apple-watch)-cu|thay-pin|ep-kinh|google-pixel|trang)$/i;

const VIETTELSTORE_PRODUCT_CATEGORY_SEGMENTS = new Set([
  'dien-thoai',
  'may-tinh-bang',
  'tablet',
  'laptop',
  'may-tinh-xach-tay',
  'dong-ho-thong-minh',
  'dong-ho',
  'apple-watch',
  'smartwatch',
  'tai-nghe',
  'am-thanh',
  'loa',
  'phu-kien',
  'man-hinh',
  'pc',
  'tivi',
  'san-pham',
  'products',
]);

const VIETTELSTORE_NON_PRODUCT_PREFIXES = new Set([
  'tra-gop',
  'so-sanh',
  'so-sanh-san-pham',
  'tin-tuc',
  'chuyen-muc-tin',
  'landing',
  'khuyen-mai',
  'site',
  'he-thong-sieu-thi',
  'sieu-thi',
  'ho-tro',
  'tuyen-dung',
  'account',
  'login',
  'dang-nhap',
  'register',
  'dang-ky',
  'auth',
  'captcha',
  'challenge',
  'cart',
  'gio-hang',
  'dtdd',
  'mtb',
  'tim-kiem',
  'ket-qua-tim-kiem',
]);

const VIETTELSTORE_CATEGORY_SLUG_REGEX =
  /^(?:dtdd(?:-|$)|mtb(?:-|$)|laptop-(?:apple|asus|acer|dell|hp|lenovo|msi|lg)$|phu-kien-o-to$|bao-da-op-lung$|tam-dan$)/i;

const ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS = new Set([
  'template',
  'templates',
  'includes',
  'user',
  'order',
  'don-hang',
  'rss',
  'sitemap',
  'robots.txt',
]);

const ANPHAT_INFO_SUFFIX_REGEX =
  /(?:^|-)(?:he-thong-showroom|tin-khuyen-mai|tin-tuc|khuyen-mai|bao-hanh|chinh-sach|huong-dan|lien-he|tuyen-dung|gioi-thieu|pc-an-phat)$/i;

const ANPHAT_ACTIVE_DEVICE_SLUG_CUE_REGEX =
  /(?:^|[-/_])(?:laptop|may-tinh-xach-tay|macbook|ipad|may-tinh-bang|tablet|galaxy-tab|redmi-pad|xiaomi-pad|matepad|lenovo-tab|apple-watch|galaxy-watch|dong-ho|smartwatch|garmin|amazfit|tai-nghe|airpods|earbuds|galaxy-buds|redmi-buds|headphone|headset)(?:[-/_]|$)/i;

const ANPHAT_SMARTPHONE_SLUG_REGEX =
  /(?:^(?:dien-thoai|iphone|smartphone)(?:-|_|$)|(?:^|[-/_])(?:iphone-\d+|galaxy-(?:s\d+|z-(?:fold|flip)|a\d+|m\d+)|redmi-(?:note|\d+)|poco-[xfmc]\d+|oppo-(?:reno|find)|vivo-[vxyt]\d+|realme-(?:c\d+|gt|\d+)|xiaomi-\d+|google-pixel-\d+)(?:[-/_]|$))/i;

function isExcludedAnPhatPhoneSlug(slugLower: string): boolean {
  if (ANPHAT_DESK_PHONE_SLUG_REGEX.test(slugLower)) return true;
  if (/^(?:dien-thoai|iphone|smartphone)(?:-|_|$)/i.test(slugLower)) {
    return true;
  }
  return (
    ANPHAT_SMARTPHONE_SLUG_REGEX.test(slugLower) &&
    !ANPHAT_ACTIVE_DEVICE_SLUG_CUE_REGEX.test(slugLower)
  );
}

function sha1Hex10(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 8) >>> 6) + 1) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i++) {
      const n = w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!;
      w[i] = ((n << 1) | (n >>> 31)) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp =
        ((((a << 5) | (a >>> 27)) >>> 0) + (f >>> 0) + e + k + w[i]!) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return (
    h0.toString(16).padStart(8, '0') + h1.toString(16).padStart(8, '0')
  ).slice(0, 10);
}

/** Linear O(n) helper trimming leading and trailing `/` without regex backtracking. */
export function trimOuterSlashes(value: string): string {
  if (typeof value !== 'string') return '';
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/** Linear O(n) helper trimming trailing `-` and `_` without regex backtracking. */
export function trimTrailingSlugSeparators(value: string): string {
  if (typeof value !== 'string') return '';
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code !== 45 && code !== 95) {
      break;
    }
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function sanitizeAnPhatItemId(rawKey: string): string {
  if (typeof rawKey !== 'string') return '';
  const outerTrimmed = trimOuterSlashes(
    stripLoneSurrogates(rawKey)
      .replace(/\p{Cc}+/gu, '')
      .trim()
  );
  if (!outerTrimmed) return '';
  const cleaned = sliceCodePoints(outerTrimmed, 1024);
  if (!cleaned) return '';
  const normalized = cleaned.toLowerCase().replace(/[^a-z0-9-]/g, (ch) => {
    const hex = ch.codePointAt(0)?.toString(16).padStart(2, '0') ?? '00';
    return `_${hex}`;
  });
  if (!normalized) return '';
  const maxSlugLen = 125;
  if (normalized.length <= maxSlugLen) {
    return `ap-${normalized}`;
  }
  const digest = sha1Hex10(normalized);
  const keepLen = Math.max(1, maxSlugLen - digest.length - 1);
  let trimmed = trimTrailingSlugSeparators(normalized.slice(0, keepLen));
  if (!trimmed) trimmed = normalized.slice(0, keepLen);
  return `ap-${trimmed}-${digest}`;
}

function extractValidRetailItemSlug(
  retailPlatform: SupportedEcommercePlatform,
  segments: readonly string[]
): string | null {
  if (segments.length === 0) return null;

  for (const seg of segments) {
    const strippedSeg = seg
      .toLowerCase()
      .replace(/\.(?:html|htm|aspx|ashx|axd|php)$/i, '');
    if (
      RETAIL_AUTH_SEGMENT_REGEX.test(strippedSeg) ||
      RETAIL_AUTH_SEGMENT_REGEX.test(seg)
    ) {
      return null;
    }
  }

  const firstRawLower = segments[0]!.toLowerCase();
  const firstSegLower = firstRawLower.replace(/\.html?$/i, '');
  const lastRaw = segments[segments.length - 1]!;
  if (RETAIL_STATIC_ASSET_EXT_REGEX.test(lastRaw)) {
    return null;
  }
  if (
    (retailPlatform === 'nguyenkim' || retailPlatform === 'pico') &&
    /\.(?:c|b)$/i.test(lastRaw)
  ) {
    return null;
  }

  const isCollectionProductPath =
    segments.length === 4 &&
    firstSegLower === 'collections' &&
    segments[2]!.toLowerCase() === 'products';

  if (retailPlatform === 'gearvn') {
    if (
      !(segments.length === 2 && firstSegLower === 'products') &&
      !isCollectionProductPath
    ) {
      return null;
    }
  } else if (retailPlatform === 'memoryzone') {
    if (
      segments.length !== 1 &&
      !(segments.length === 2 && firstSegLower === 'products') &&
      !isCollectionProductPath
    ) {
      return null;
    }
  } else if (retailPlatform === 'mediamart') {
    if (
      segments.length !== 2 ||
      !MEDIAMART_ALLOWED_CATEGORY_PREFIXES.has(firstSegLower)
    ) {
      return null;
    }
  } else if (
    retailPlatform === 'tgdd' ||
    retailPlatform === 'dienmayxanh' ||
    retailPlatform === 'topzone'
  ) {
    if (segments.length < 2) return null;
  } else if (retailPlatform === 'cellphones') {
    // CellphoneS product pages sit at the root ("/iphone-16-pro-max.html");
    // deeper paths are category listings (DOS/Rate#1246).
    if (segments.length > 1) return null;
  } else if (
    retailPlatform === 'nguyenkim' ||
    retailPlatform === 'shopdunk' ||
    retailPlatform === 'hacom' ||
    retailPlatform === 'clickbuy' ||
    retailPlatform === 'pico'
  ) {
    if (
      segments.length !== 1 &&
      !(
        segments.length === 2 &&
        (firstSegLower === 'products' || firstSegLower === 'san-pham')
      )
    ) {
      return null;
    }
  } else if (retailPlatform === 'viettelstore') {
    if (segments.length > 2) return null;
    if (segments.length === 2) {
      if (VIETTELSTORE_NON_PRODUCT_PREFIXES.has(firstSegLower)) return null;
      const leafLower = lastRaw.toLowerCase().replace(/\.html?$/i, '');
      const hasPid = /(?:^|-)pid[1-9]\d{1,14}$/i.test(leafLower);
      if (
        !VIETTELSTORE_PRODUCT_CATEGORY_SEGMENTS.has(firstSegLower) &&
        !hasPid
      ) {
        return null;
      }
    }
  } else if (retailPlatform === 'anphatpc') {
    const hasHtmlExt = /\.html?$/i.test(lastRaw);
    const isDirectRoutePrefix =
      segments.length === 2 &&
      (firstSegLower === 'products' || firstSegLower === 'san-pham');
    if (!hasHtmlExt && !isDirectRoutePrefix) return null;
    if (
      firstRawLower.startsWith('ajax') ||
      firstRawLower.endsWith('.php') ||
      ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS.has(firstRawLower) ||
      ANPHAT_EXTRA_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower) ||
      RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower)
    ) {
      return null;
    }
    if (segments.some((s) => /_dm\d+$/i.test(s.replace(/\.html?$/i, '')))) {
      return null;
    }
    if (segments.length > 1 && !isDirectRoutePrefix) {
      const lastClean = lastRaw.replace(/\.html?$/i, '');
      if (!lastClean) return null;
      const rawKey = [...segments.slice(0, -1), lastClean].join('/');
      const rawKeyLower = rawKey.toLowerCase();
      if (
        rawKey.length < 3 ||
        rawKey.length > 512 ||
        rawKeyLower.includes('..') ||
        isExcludedAnPhatPhoneSlug(rawKeyLower) ||
        RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX.test(rawKeyLower) ||
        ANPHAT_INFO_SUFFIX_REGEX.test(lastClean.toLowerCase())
      ) {
        return null;
      }
      return sanitizeAnPhatItemId(rawKey) || null;
    }
  }

  if (
    !isCollectionProductPath &&
    RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(firstSegLower)
  ) {
    return null;
  }

  const lastSeg = lastRaw.replace(/\.html?$/i, '') || null;
  const lastSegLower = (lastSeg || '').toLowerCase();
  const vtsHasPid =
    retailPlatform === 'viettelstore' &&
    /(?:^|-)pid[1-9]\d{1,14}$/i.test(lastSegLower);
  if (
    !lastSeg ||
    lastSeg.length < 2 ||
    lastSeg.length > 256 ||
    !/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/i.test(lastSegLower) ||
    lastSegLower.includes('..') ||
    /^(?:0+|null|undefined|nan|infinity|-infinity|true|false|default|index|home|trang-chu|404|page-not-found|error)$/i.test(
      lastSegLower
    ) ||
    RETAIL_NON_PRODUCT_FIRST_SEGMENTS.has(lastSegLower) ||
    RETAIL_CATEGORY_ROOT_SLUGS.has(lastSegLower) ||
    RETAIL_BRAND_LISTING_SLUGS.has(lastSegLower) ||
    RETAIL_AUTH_OR_NON_PRODUCT_SLUG_REGEX.test(lastSegLower) ||
    isSeriesListingSlug(lastSegLower) ||
    (retailPlatform === 'hacom' &&
      HACOM_CATEGORY_BRAND_SLUG_REGEX.test(lastSegLower)) ||
    (retailPlatform === 'clickbuy' &&
      CLICKBUY_NON_PRODUCT_SLUG_REGEX.test(lastSegLower)) ||
    (retailPlatform === 'viettelstore' &&
      !vtsHasPid &&
      (VIETTELSTORE_NON_PRODUCT_PREFIXES.has(lastSegLower) ||
        VIETTELSTORE_CATEGORY_SLUG_REGEX.test(lastSegLower))) ||
    (retailPlatform === 'anphatpc' &&
      (isExcludedAnPhatPhoneSlug(lastSegLower) ||
        ANPHAT_INFO_SUFFIX_REGEX.test(lastSegLower)))
  ) {
    return null;
  }

  if (retailPlatform === 'anphatpc' && lastSeg.length > 120) {
    return sanitizeAnPhatItemId(lastSeg) || null;
  }

  return lastSeg.length <= 120 ? lastSeg : null;
}

function buildExtractedIds(
  externalItemId: string | null,
  externalShopId: string | null
): { externalItemId: string | null; externalShopId: string | null } {
  const out = {} as {
    externalItemId: string | null;
    externalShopId: string | null;
  };
  setOwnProperty(out, 'externalItemId', externalItemId);
  setOwnProperty(out, 'externalShopId', externalShopId);
  return out;
}

export function extractIdsFromUrl(
  platform: SupportedEcommercePlatform,
  canonicalUrl: string
): { externalItemId: string | null; externalShopId: string | null } {
  if (
    typeof platform !== 'string' ||
    !SUPPORTED_ECOMMERCE_PLATFORMS.has(platform) ||
    typeof canonicalUrl !== 'string' ||
    canonicalUrl.length > MAX_RAW_URL_INPUT_LENGTH
  ) {
    return buildExtractedIds(null, null);
  }
  const cleanedUrl = stripLoneSurrogates(canonicalUrl)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleanedUrl || cleanedUrl.length > MAX_URL_LENGTH) {
    return buildExtractedIds(null, null);
  }
  if (/^(?:javascript|data|vbscript|file|blob):/i.test(cleanedUrl)) {
    return buildExtractedIds(null, null);
  }
  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(cleanedUrl);
  } catch {
    parsedUrl = null;
  }
  if (parsedUrl) {
    if (
      (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
      parsedUrl.username ||
      parsedUrl.password ||
      !isValidDetectorHostname(parsedUrl.hostname)
    ) {
      return buildExtractedIds(null, null);
    }
  }
  const isPositiveDigits = (s: string | undefined): s is string =>
    Boolean(s && s.length <= 24 && !/^0+$/.test(s));

  if (platform === 'shopee') {
    const m =
      cleanedUrl.match(/(?:a-)?i\.(\d+)\.(\d+)/i) ||
      cleanedUrl.match(/\/(?:product|opaanlp)\/(\d+)\/(\d+)/i);
    if (m && isPositiveDigits(m[1]) && isPositiveDigits(m[2])) {
      return buildExtractedIds(m[2], m[1]);
    }
    return buildExtractedIds(null, null);
  }

  if (platform === 'lazada') {
    const m = cleanedUrl.match(/-i(\d+)(?:-s(\d+))?\.html/i);
    if (m && isPositiveDigits(m[1])) {
      return buildExtractedIds(m[1], isPositiveDigits(m[2]) ? m[2] : null);
    }
    return buildExtractedIds(null, null);
  }

  if (platform === 'tiki') {
    const m = cleanedUrl.match(/-p(\d+)\.html/i);
    if (m && isPositiveDigits(m[1])) {
      return buildExtractedIds(m[1], null);
    }
    return buildExtractedIds(null, null);
  }

  if (platform === 'tiktok') {
    if (/\/video\/\d+/i.test(cleanedUrl)) {
      return buildExtractedIds(null, null);
    }
    const prodMatch =
      cleanedUrl.match(/\/product\/(\d+)/i) ||
      cleanedUrl.match(/\/view\/product\/(\d+)/i) ||
      // TikTok Shop's newer product pages (DOS/Rate#1245).
      cleanedUrl.match(/\/shop\/(?:[a-z]{2}\/)?pdp\/[^/]+\/(\d+)/i);
    const shopMatch = cleanedUrl.match(/\/@([a-zA-Z0-9_.-]+)/);
    const itemId = isPositiveDigits(prodMatch?.[1]) ? prodMatch![1]! : null;
    const rawShop = shopMatch?.[1] || '';
    const shopId =
      rawShop &&
      rawShop.length <= 64 &&
      /[a-zA-Z0-9]/.test(rawShop) &&
      !rawShop.startsWith('.') &&
      !rawShop.endsWith('.') &&
      !rawShop.includes('..')
        ? rawShop
        : null;
    return buildExtractedIds(itemId, shopId);
  }

  // Validate pathname segments across all 18 Vietnamese retail chains
  const pathname = parsedUrl ? parsedUrl.pathname : cleanedUrl;
  const rawSegments = pathname.split('/');
  const segments: string[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const trimmedSeg = rawSegments[i]!.trim();
    if (!trimmedSeg) continue;
    segments.push(trimmedSeg);
    if (segments.length > MAX_PATH_SEGMENTS) {
      return buildExtractedIds(null, null);
    }
  }
  return buildExtractedIds(
    extractValidRetailItemSlug(platform, segments),
    null
  );
}

export function parseVndPriceText(
  rawText?: string | number | null
): number | null {
  if (typeof rawText === 'number') {
    const normalized = normalizeZero(rawText);
    if (
      !Number.isFinite(normalized) ||
      normalized < 10_000 ||
      normalized > 500_000_000
    ) {
      return null;
    }
    return normalizeZero(Math.round(normalized));
  }
  if (
    typeof rawText !== 'string' ||
    !rawText ||
    rawText.length > MAX_PRICE_TEXT_LENGTH
  ) {
    return null;
  }
  const trimmed = stripLoneSurrogates(rawText)
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .replace(/^~\s*/, '');
  if (!trimmed) return null;
  // Reject leading negative voucher/discount strings (e.g. "-50.000d", "\u22122.000.000d")
  if (
    /^(?:(?:\u20ab|\u0111|vnd)\s*)?[-\u2212\u2013\u2014\ufe63\uff0d]/iu.test(
      trimmed
    )
  ) {
    return null;
  }
  // Extract first price when a range like "28.990.000₫ - 34.990.000₫" or "28.990.000₫ ~ 34.990.000₫" is displayed
  const firstSegment =
    trimmed.split(/[-\u2212\u2013\u2014\ufe63\uff0d~]/u)[0]?.trim() ?? '';
  const withoutCurrency = firstSegment.replace(/[^\d.,]/g, '');
  if (!withoutCurrency) return null;
  // Handle plain decimal string like "28990000.00" or thousand-separated decimal "28,990,000.00"
  const strippedFraction = withoutCurrency.replace(/[.,]\d{1,2}$/, '');
  const digits = strippedFraction.replace(/[^\d]/g, '');
  if (!digits || digits.length > 15) return null;
  const num = normalizeZero(Number(digits));
  if (!Number.isFinite(num) || num < 10_000 || num > 500_000_000) {
    return null;
  }
  return num;
}

const JSON_LD_PRODUCT_TYPES = new Set([
  'product',
  'productgroup',
  'individualproduct',
  'productmodel',
]);

function flattenJsonLdEntitiesInner(
  raw: unknown,
  depth: number,
  out: Record<string, unknown>[],
  visited: WeakSet<object>
): void {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !Number.isFinite(depth) ||
    depth < 0 ||
    depth > MAX_JSON_LD_DEPTH ||
    out.length >= MAX_JSON_LD_ENTITIES
  ) {
    return;
  }
  if (visited.has(raw)) return;
  visited.add(raw);

  if (safeIsArray(raw)) {
    forEachOwnArrayItem(raw, MAX_JSON_LD_ENTITIES, (entry) => {
      if (out.length >= MAX_JSON_LD_ENTITIES) return false;
      flattenJsonLdEntitiesInner(entry, depth + 1, out, visited);
    });
    return;
  }

  if (isPlainRecord(raw)) {
    out.push(raw);
    if (out.length >= MAX_JSON_LD_ENTITIES) return;
    const graph = safeGetOwn(raw, '@graph');
    if (safeIsArray(graph) || isPlainRecord(graph)) {
      flattenJsonLdEntitiesInner(graph, depth + 1, out, visited);
    }
  }
}

export function flattenJsonLdEntities(
  raw: unknown,
  depth = 0
): Record<string, unknown>[] {
  if (
    typeof depth !== 'number' ||
    !Number.isFinite(depth) ||
    depth < 0 ||
    depth > MAX_JSON_LD_DEPTH
  ) {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  flattenJsonLdEntitiesInner(
    raw,
    normalizeZero(depth),
    out,
    new WeakSet<object>()
  );
  return out;
}

function isJsonLdProductTypeString(candidate: unknown): boolean {
  if (typeof candidate !== 'string' || candidate.length > 256) return false;
  const normalized = stripLoneSurrogates(candidate)
    .trim()
    .replace(/^https?:\/\/schema\.org\//i, '')
    .toLowerCase();
  return JSON_LD_PRODUCT_TYPES.has(normalized);
}

export function isJsonLdProductEntity(item: Record<string, unknown>): boolean {
  if (!isPlainRecord(item)) return false;
  const rawType = safeGetOwn(item, '@type');
  if (safeIsArray(rawType)) {
    let matched = false;
    forEachOwnArrayItem(rawType, MAX_JSON_LD_TYPES, (entry) => {
      if (isJsonLdProductTypeString(entry)) {
        matched = true;
        return false;
      }
    });
    return matched;
  }
  return isJsonLdProductTypeString(rawType);
}

function buildJsonLdPriceResult(
  price: number | null,
  originalPrice: number | null
): { price: number | null; originalPrice: number | null } {
  const out = {} as { price: number | null; originalPrice: number | null };
  setOwnProperty(out, 'price', price);
  setOwnProperty(out, 'originalPrice', originalPrice);
  return out;
}

function collectJsonLdPriceOfferCandidates(
  entry: unknown,
  candidates: Record<string, unknown>[]
): void {
  if (!isPlainRecord(entry) || candidates.length >= MAX_JSON_LD_OFFERS) {
    return;
  }
  candidates.push(entry);
  const nestedOffers = safeGetOwn(entry, 'offers');
  if (safeIsArray(nestedOffers)) {
    forEachOwnArrayItem(nestedOffers, MAX_JSON_LD_OFFERS, (nested) => {
      if (candidates.length >= MAX_JSON_LD_OFFERS) return false;
      if (isPlainRecord(nested)) {
        candidates.push(nested);
      }
    });
  } else if (
    isPlainRecord(nestedOffers) &&
    candidates.length < MAX_JSON_LD_OFFERS
  ) {
    candidates.push(nestedOffers);
  }
}

export function extractPriceFromJsonLdOffers(offersRaw: unknown): {
  price: number | null;
  originalPrice: number | null;
} {
  if (!safeIsArray(offersRaw) && !isPlainRecord(offersRaw)) {
    return buildJsonLdPriceResult(null, null);
  }
  const candidates: Record<string, unknown>[] = [];

  if (safeIsArray(offersRaw)) {
    forEachOwnArrayItem(offersRaw, MAX_JSON_LD_OFFERS, (entry) => {
      if (candidates.length >= MAX_JSON_LD_OFFERS) return false;
      collectJsonLdPriceOfferCandidates(entry, candidates);
    });
  } else {
    collectJsonLdPriceOfferCandidates(offersRaw, candidates);
  }

  let resolvedPrice: number | null = null;
  let resolvedHighPrice: number | null = null;

  for (const offer of candidates) {
    if (resolvedPrice === null) {
      for (const rawCandidate of [
        safeGetOwn(offer, 'price'),
        safeGetOwn(offer, 'lowPrice'),
      ]) {
        if (
          typeof rawCandidate === 'string' ||
          typeof rawCandidate === 'number'
        ) {
          const parsed = parseVndPriceText(rawCandidate);
          if (parsed) {
            resolvedPrice = parsed;
            break;
          }
        }
      }
    }

    if (resolvedPrice === null) {
      const rawSpec = safeGetOwn(offer, 'priceSpecification');
      const specCandidates: Record<string, unknown>[] = [];
      if (safeIsArray(rawSpec)) {
        forEachOwnArrayItem(rawSpec, MAX_JSON_LD_PRICE_SPECS, (spec) => {
          if (isPlainRecord(spec)) {
            specCandidates.push(spec);
          }
        });
      } else if (isPlainRecord(rawSpec)) {
        specCandidates.push(rawSpec);
      }
      for (const spec of specCandidates) {
        const specPrice = safeGetOwn(spec, 'price');
        if (typeof specPrice === 'string' || typeof specPrice === 'number') {
          const parsed = parseVndPriceText(specPrice);
          if (parsed) {
            resolvedPrice = parsed;
            break;
          }
        }
      }
    }

    const rawHighCandidate = safeGetOwn(offer, 'highPrice') ?? null;
    if (
      resolvedHighPrice === null &&
      (typeof rawHighCandidate === 'string' ||
        typeof rawHighCandidate === 'number')
    ) {
      const parsedHigh = parseVndPriceText(rawHighCandidate);
      if (parsedHigh) {
        resolvedHighPrice = parsedHigh;
      }
    }
  }

  const validOriginal =
    resolvedHighPrice !== null &&
    (resolvedPrice === null || resolvedHighPrice > resolvedPrice)
      ? resolvedHighPrice
      : null;

  return buildJsonLdPriceResult(resolvedPrice, validOriginal);
}

/**
 * A schema.org availability (`https://schema.org/InStock`, `schema:InStock`,
 * `InStock`, or a page's own "in stock" text) as a stock state; null when it
 * says nothing (DOS/Rate#1606). Pre-orders and back-orders are unknown, not
 * in stock. An array gives its first string.
 */
export function stockStateFromAvailability(
  raw: unknown
): ExtractedStockState | null {
  let first: unknown = raw;
  if (safeIsArray(raw)) {
    first = undefined;
    forEachOwnArrayItem(raw, MAX_JSON_LD_AVAILABILITY_ITEMS, (entry) => {
      if (typeof entry === 'string') {
        first = entry;
        return false;
      }
    });
  }
  if (typeof first !== 'string' || first.length > MAX_AVAILABILITY_LENGTH) {
    return null;
  }
  const v = stripLoneSurrogates(first)
    .toLowerCase()
    .replace(/^(?:https?:\/\/(?:www\.)?schema\.org\/|schema:)/, '')
    .replace(/[\s_-]+/g, '');
  if (!v) return null;
  if (/^(?:instock|instoreonly|onlineonly|available)$/.test(v)) {
    return 'in_stock';
  }
  if (/^(?:limitedavailability|lowstock)$/.test(v)) return 'low_stock';
  if (/^(?:outofstock|soldout|discontinued|reserved|oos)$/.test(v)) {
    return 'out_of_stock';
  }
  if (
    /^(?:preorder|presale|backorder|madetoorder|availablefororder)$/.test(v)
  ) {
    return 'unknown';
  }
  return null;
}

function stockQtyOf(raw: unknown): number | null {
  const value = isPlainRecord(raw) ? safeGetOwn(raw, 'value') : raw;
  const n =
    typeof value === 'number'
      ? normalizeZero(value)
      : typeof value === 'string' &&
          value.length <= 32 &&
          /^\d{1,7}$/.test(value.trim())
        ? normalizeZero(Number(value.trim()))
        : Number.NaN;
  return Number.isInteger(n) && n >= 0 && n <= 1_000_000 ? n : null;
}

function pushJsonLdOfferEntry(
  entry: unknown,
  offers: Record<string, unknown>[]
): boolean | void {
  if (offers.length >= MAX_JSON_LD_OFFERS) return false;
  if (!isPlainRecord(entry)) return;
  const nested = safeGetOwn(entry, 'offers');
  if (safeIsArray(nested)) {
    forEachOwnArrayItem(nested, MAX_JSON_LD_OFFERS, (sub) => {
      if (offers.length >= MAX_JSON_LD_OFFERS) return false;
      if (isPlainRecord(sub)) offers.push(sub);
    });
    if (!safeGetOwn(entry, 'availability')) return;
  } else if (isPlainRecord(nested)) {
    if (offers.length < MAX_JSON_LD_OFFERS) offers.push(nested);
    if (!safeGetOwn(entry, 'availability')) return;
  }
  if (offers.length < MAX_JSON_LD_OFFERS) {
    offers.push(entry);
  }
}

/** The offers of a JSON-LD `offers` value, nested AggregateOffer ones too. */
export function jsonLdOfferList(offersRaw: unknown): Record<string, unknown>[] {
  const offers: Record<string, unknown>[] = [];
  if (safeIsArray(offersRaw)) {
    forEachOwnArrayItem(offersRaw, MAX_JSON_LD_OFFERS, (entry) =>
      pushJsonLdOfferEntry(entry, offers)
    );
  } else {
    pushJsonLdOfferEntry(offersRaw, offers);
  }
  return offers;
}

function buildStockResult(
  stockState: ExtractedStockState | null,
  stockQty: number | null
): { stockState: ExtractedStockState | null; stockQty: number | null } {
  const out = {} as {
    stockState: ExtractedStockState | null;
    stockQty: number | null;
  };
  setOwnProperty(out, 'stockState', stockState);
  setOwnProperty(out, 'stockQty', stockQty);
  return out;
}

/**
 * The stock of one offer. A quantity is kept only when it agrees with the
 * state: none for an unknown state, 0 for out of stock, and none for an
 * "in stock" offer that says 0.
 */
export function stockOfOffer(offer: Record<string, unknown> | null): {
  stockState: ExtractedStockState | null;
  stockQty: number | null;
} {
  const stockState = isPlainRecord(offer)
    ? stockStateFromAvailability(safeGetOwn(offer, 'availability'))
    : null;
  if (!stockState || stockState === 'unknown') {
    return buildStockResult(stockState, null);
  }
  if (stockState === 'out_of_stock') return buildStockResult(stockState, 0);
  const qty = stockQtyOf(
    isPlainRecord(offer) ? safeGetOwn(offer, 'inventoryLevel') : undefined
  );
  return buildStockResult(stockState, qty === 0 ? null : qty);
}

/** Stock state and quantity from JSON-LD offers: the first offer that says. */
export function extractStockFromJsonLdOffers(offersRaw: unknown): {
  stockState: ExtractedStockState | null;
  stockQty: number | null;
} {
  for (const offer of jsonLdOfferList(offersRaw)) {
    const stock = stockOfOffer(offer);
    if (stock.stockState) return stock;
  }
  const out = {} as {
    stockState: ExtractedStockState | null;
    stockQty: number | null;
  };
  setOwnProperty(out, 'stockState', null);
  setOwnProperty(out, 'stockQty', null);
  return out;
}

function tokenizeVariantText(raw: string): string[] {
  const bounded = sliceCodePoints(
    stripLoneSurrogates(raw),
    MAX_VARIANT_INPUT_LENGTH
  );
  return bounded
    .normalize('NFC')
    .toLowerCase()
    .replace(/(\d)\s+(gb|tb|mb|mm)\b/gu, '$1$2')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0)
    .slice(0, MAX_VARIANT_TOKENS);
}

function matchesVariantSku(rawSku: unknown, selectedVariant: string): boolean {
  if (typeof rawSku !== 'string' || rawSku.length > MAX_VARIANT_INPUT_LENGTH) {
    return false;
  }
  const sku = stripLoneSurrogates(rawSku).normalize('NFC').trim().toLowerCase();
  const wanted = stripLoneSurrogates(selectedVariant)
    .normalize('NFC')
    .trim()
    .toLowerCase();
  if (!sku || !wanted) return false;
  if (sku === wanted) return true;
  if (/^\d+$/.test(sku)) return false;
  const escaped = sku.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`,
    'u'
  ).test(wanted);
}

/**
 * The offer of the selected variant: the only offer, or the one whose sku or
 * name matches the selected variant by whole tokens; null when several offers
 * and none can be told apart, so stock and SKU are not read off another variant.
 */
export function pickVariantOffer(
  offers: readonly Record<string, unknown>[],
  selectedVariant: string | null
): Record<string, unknown> | null {
  if (!safeIsArray(offers)) return null;
  const safeOffers: Record<string, unknown>[] = [];
  forEachOwnArrayItem(offers, MAX_JSON_LD_OFFERS, (entry) => {
    if (isPlainRecord(entry)) {
      safeOffers.push(entry);
    }
  });
  if (safeOffers.length === 1) return safeOffers[0] ?? null;
  if (typeof selectedVariant !== 'string' || !selectedVariant) return null;
  const boundedSelected = sliceCodePoints(
    stripLoneSurrogates(selectedVariant),
    MAX_VARIANT_INPUT_LENGTH
  );
  const wantedTokens = tokenizeVariantText(boundedSelected);
  if (wantedTokens.length === 0) return null;
  const wantedSet = new Set(wantedTokens);
  const wantedLower = boundedSelected.normalize('NFC').trim().toLowerCase();

  const exactMatches: Record<string, unknown>[] = [];
  const subsetCandidates: Array<{
    offer: Record<string, unknown>;
    overlap: number;
  }> = [];

  for (const offer of safeOffers) {
    const rawSku = safeGetOwn(offer, 'sku');
    const rawName = safeGetOwn(offer, 'name');
    const safeSku =
      typeof rawSku === 'string' && rawSku.length <= MAX_VARIANT_INPUT_LENGTH
        ? stripLoneSurrogates(rawSku)
        : null;
    const isExactSku =
      safeSku !== null &&
      safeSku.trim().length > 0 &&
      safeSku.normalize('NFC').trim().toLowerCase() === wantedLower;
    const nameTokens =
      typeof rawName === 'string' ? tokenizeVariantText(rawName) : [];
    const nameSet = new Set(nameTokens);
    const isExactName =
      nameSet.size > 0 &&
      nameSet.size === wantedSet.size &&
      [...nameSet].every((tok) => wantedSet.has(tok));

    if (isExactSku || isExactName) {
      exactMatches.push(offer);
      continue;
    }

    const nameSubset =
      nameSet.size > 0 &&
      ([...nameSet].every((tok) => wantedSet.has(tok)) ||
        [...wantedSet].every((tok) => nameSet.has(tok)));
    const skuAllowed =
      matchesVariantSku(safeSku, boundedSelected) &&
      (nameSet.size === 0 || nameSubset);
    if (skuAllowed || nameSubset) {
      const candidateTokens = new Set<string>(nameSubset ? nameSet : []);
      if (skuAllowed && safeSku !== null) {
        for (const tok of tokenizeVariantText(safeSku)) {
          candidateTokens.add(tok);
        }
      }
      let matchedWanted = 0;
      for (const tok of wantedSet) {
        if (candidateTokens.has(tok)) matchedWanted += 1;
      }
      const overlap = Math.max(skuAllowed ? 1 : 0, matchedWanted);
      subsetCandidates.push({ offer, overlap });
    }
  }

  if (exactMatches.length > 0) {
    return exactMatches.length === 1 ? (exactMatches[0] ?? null) : null;
  }
  if (subsetCandidates.length === 0) return null;
  const bestOverlap = Math.max(...subsetCandidates.map((c) => c.overlap));
  const best = subsetCandidates.filter((c) => c.overlap === bestOverlap);
  return best.length === 1 ? (best[0]?.offer ?? null) : null;
}

const SKU_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/;

/**
 * The id of the selected variant: from the URL where the store puts it there
 * (Lazada `-s<id>.html`, Tiki `?spid=`), else the given structured-data sku
 * (DOS/Rate#1606). `rawUrl` is the page URL before cleaning, since Tiki keeps
 * it in the query.
 */
export function extractSkuId(
  platform: SupportedEcommercePlatform,
  rawUrl: string,
  jsonLdSku: unknown
): string | null {
  if (
    typeof platform === 'string' &&
    typeof rawUrl === 'string' &&
    rawUrl.length <= MAX_RAW_URL_INPUT_LENGTH
  ) {
    const cleanedUrl = stripLoneSurrogates(rawUrl)
      .replace(/\p{Cc}+/gu, '')
      .trim();
    if (cleanedUrl && cleanedUrl.length <= MAX_URL_LENGTH) {
      try {
        const url = new URL(cleanedUrl);
        if (
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          !url.username &&
          !url.password
        ) {
          if (platform === 'lazada') {
            const m = url.pathname.match(/-s(\d{1,20})\.html$/i);
            if (m?.[1]) return m[1];
          }
          if (platform === 'tiki') {
            const spid = url.searchParams.get('spid');
            if (spid && /^\d{1,20}$/.test(spid)) return spid;
          }
        }
      } catch {
        // Fall through to the structured data.
      }
    }
  }
  const sku =
    typeof jsonLdSku === 'number' &&
    Number.isSafeInteger(jsonLdSku) &&
    jsonLdSku >= 0
      ? String(normalizeZero(jsonLdSku))
      : typeof jsonLdSku === 'string' &&
          jsonLdSku.length <= MAX_SKU_INPUT_LENGTH
        ? stripLoneSurrogates(jsonLdSku).trim()
        : '';
  return SKU_ID_RE.test(sku) ? sku : null;
}

function buildRatingResult(
  ratingStar: number | null,
  ratingCount: number | null
): { ratingStar: number | null; ratingCount: number | null } {
  const out = {} as {
    ratingStar: number | null;
    ratingCount: number | null;
  };
  setOwnProperty(out, 'ratingStar', ratingStar);
  setOwnProperty(out, 'ratingCount', ratingCount);
  return out;
}

function parseJsonLdDecimal(v: unknown): number {
  if (typeof v === 'number') return normalizeZero(v);
  if (typeof v === 'string' && v.length <= MAX_RATING_STRING_LENGTH) {
    const cleaned = stripLoneSurrogates(v);
    if (/\p{Cc}/u.test(cleaned)) return NaN;
    const normalized = cleaned.trim().replace(',', '.');
    if (!normalized || /^[+-]?0[xbo]/i.test(normalized)) return NaN;
    return normalizeZero(Number(normalized));
  }
  return NaN;
}

export function extractRatingFromJsonLd(aggRaw: unknown): {
  ratingStar: number | null;
  ratingCount: number | null;
} {
  if (!isPlainRecord(aggRaw)) {
    return buildRatingResult(null, null);
  }
  const rawVal = safeGetOwn(aggRaw, 'ratingValue');
  const rawBest = safeGetOwn(aggRaw, 'bestRating');
  const rawCnt =
    safeGetOwn(aggRaw, 'reviewCount') ?? safeGetOwn(aggRaw, 'ratingCount');

  let ratingStar: number | null = null;
  const rVal = parseJsonLdDecimal(rawVal);
  const bestRating = parseJsonLdDecimal(rawBest);
  if (Number.isFinite(rVal) && rVal > 0) {
    let scaled = rVal;
    if (Number.isFinite(bestRating) && bestRating > 5 && rVal <= bestRating) {
      scaled = (rVal / bestRating) * 5;
    } else if (rVal > 5 && rVal <= 10) {
      scaled = rVal / 2;
    } else if (rVal > 10 && rVal <= 100) {
      scaled = rVal / 20;
    }
    if (Number.isFinite(scaled) && scaled > 0 && scaled <= 5) {
      ratingStar = normalizeZero(Number(scaled.toFixed(2)));
    }
  }

  let ratingCount: number | null = null;
  if (
    typeof rawCnt === 'number' &&
    Number.isFinite(rawCnt) &&
    rawCnt > 0 &&
    rawCnt <= 100_000_000
  ) {
    ratingCount = normalizeZero(Math.round(rawCnt));
  } else if (
    typeof rawCnt === 'string' &&
    rawCnt.length <= MAX_RATING_STRING_LENGTH
  ) {
    const cleanedCnt = stripLoneSurrogates(rawCnt).trim();
    if (
      cleanedCnt &&
      !/\p{Cc}/u.test(cleanedCnt) &&
      !/^[-\u2212\u2013\u2014\ufe63\uff0d]/u.test(cleanedCnt)
    ) {
      const strippedFraction = cleanedCnt.replace(/[.,]\d{1,2}$/, '');
      const digits = strippedFraction.replace(/[^\d]/g, '');
      const parsedCnt = digits && digits.length <= 12 ? Number(digits) : NaN;
      if (
        Number.isFinite(parsedCnt) &&
        parsedCnt > 0 &&
        parsedCnt <= 100_000_000
      ) {
        ratingCount = normalizeZero(Math.round(parsedCnt));
      }
    }
  }

  return buildRatingResult(ratingStar, ratingCount);
}

const TITLE_SPEC_SEGMENT_INPUT_MAX_CODE_POINTS = 128;
const TITLE_SPEC_SEGMENT_MAX_LENGTH = 48;
const MAX_KEPT_TITLE_SPEC_SEGMENTS = 5;

const TITLE_BOILERPLATE_SEGMENT_RE =
  /(?:^|[^\p{L}])(?:ch\u00ednh h\u00e3ng|gi\u00e1 r\u1ebb|gi\u00e1 t\u1ed1t|gi\u00e1 s\u1ed1c|tr\u1ea3 g\u00f3p|gi\u1ea3m gi\u00e1|\u01b0u \u0111\u00e3i|khuy\u1ebfn m\u00e3i|freeship|mi\u1ec5n ph\u00ed|giao nhanh|b\u1ea3o h\u00e0nh|mua ngay|\u0111\u1eb7t tr\u01b0\u1edbc|h\u00e0ng m\u1edbi|qu\u00e0 t\u1eb7ng|t\u1eb7ng k\u00e8m|nh\u1eadp kh\u1ea9u|nh\u00e0 thu\u1ed1c|c\u1eeda h\u00e0ng|official store|mall)(?:$|[^\p{L}])/iu;

const TITLE_SPEC_CASE_INSENSITIVE_PATTERNS: readonly RegExp[] = [
  // Storage and memory
  /(?:^|[^\p{L}\d])\d{1,6}(?:[.,]\d{1,2})? ?(?:GB|TB|MB)(?:$|[^\p{L}\d])/iu,
  // Display size (inch, numeric-prefixed "in", or quote mark) and refresh rate
  /(?:^|[^\p{L}\d])\d{1,4}(?:[.,]\d{1,2})? ?(?:inch|in)(?:$|[^\p{L}\d])/iu,
  /(?:^|[^\p{L}\d])\d{1,4}(?:[.,]\d{1,2})?"(?:$|[^\p{L}\d])/u,
  /(?:^|[^\p{L}\d])\d{1,4}(?:[.,]\d{1,2})? ?Hz(?:$|[^\p{L}\d])/iu,
  // Display resolution and panel keywords
  /(?:^|[^\p{L}\d])(?:[48]K|WQHD|QHD|FHD|UHD|Neo QLED|Mini LED|AMOLED|QLED|OLED|IPS)(?:$|[^\p{L}\d])/iu,
  // Home appliances (capacity, power, cooling, airflow)
  /(?:^|[^\p{L}\d])\d{1,6}(?:[.,]\d{1,3})? ?(?:HP|BTU|ng\u1ef1a|l[i\u00ed]t|L|kg|m[3\u00b3]\/h|W)(?:$|[^\p{L}\d])/iu,
  /(?:^|[^\p{L}\d])inverter(?:$|[^\p{L}\d])/iu,
  // Camera, cosmetics, and consumables
  /(?:^|[^\p{L}\d])\d{1,6}(?:[.,]\d{1,2})? ?(?:MP|mm|ml|mcg|mg|IU|g|vi\u00ean|g\u00f3i|mi\u1ebfng|t\u00e3)(?:$|[^\p{L}\d])/iu,
  /(?:^|[^\p{L}\d])SPF ?\d{1,3}\+?(?: PA\+{1,4})?(?:$|[^\p{L}\d])/iu,
];

// Keep "VA" case-sensitive so unaccented Vietnamese "va" ("and") is not matched.
const TITLE_SPEC_VA_PANEL_RE = /(?:^|[^\p{L}\d])VA(?:$|[^\p{L}\d])/u;

/**
 * Returns true if a post-pipe product title segment contains useful technical
 * or pack-size specifications rather than promotional, store, or price boilerplate.
 */
export function isUsefulTitleSpecSegment(segment: string): boolean {
  if (typeof segment !== 'string') return false;
  const bounded = sliceCodePoints(
    stripLoneSurrogates(segment),
    TITLE_SPEC_SEGMENT_INPUT_MAX_CODE_POINTS
  )
    .normalize('NFC')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  if (!bounded || bounded.length > TITLE_SPEC_SEGMENT_MAX_LENGTH) {
    return false;
  }

  // Reject price strings (currency symbols or trailing currency markers).
  if (
    bounded.includes('\u20ab') ||
    /(?:^|[^\p{L}])vn[d\u0111](?:$|[^\p{L}])/iu.test(bounded) ||
    /\d\s?\u0111(?:$|[^\p{L}])/iu.test(bounded)
  ) {
    return false;
  }

  // Reject promotional, store, shipping, and warranty boilerplate phrases.
  if (TITLE_BOILERPLATE_SEGMENT_RE.test(bounded)) {
    return false;
  }

  return (
    TITLE_SPEC_CASE_INSENSITIVE_PATTERNS.some((re) => re.test(bounded)) ||
    TITLE_SPEC_VA_PANEL_RE.test(bounded)
  );
}

export function cleanExtractedProductTitle(rawTitle: string): string {
  if (typeof rawTitle !== 'string') return '';
  // Bound code points and collapse whitespace first so suffix matching stays strictly O(N).
  const normalizedTitle = sliceCodePoints(stripLoneSurrogates(rawTitle), 2048)
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  if (!normalizedTitle) return '';
  const withoutPlatformSuffix = normalizedTitle
    .replace(
      / ?(?:\||[-\u2013\u2014]) ?(?:Shopee(?:\s*Việt\s*Nam|\s*VN)?|Lazada(?:\s*Việt\s*Nam|\s*VN)?|Tiki(?:\.vn)?|TikTok\s*Shop|CellphoneS(?:\.com\.vn)?|Thế\s*Giới\s*Di\s*Động|Thegioididong(?:\.com)?|TopZone(?:\.vn)?|Điện\s*Máy\s*Xanh|Dienmayxanh(?:\.com)?|FPT\s*Shop|Fptshop(?:\.com\.vn)?|Hoàng\s*Hà\s*Mobile|HoangHaMobile(?:\.com)?|Di\s*Động\s*Việt|Didongviet(?:\.vn)?|Phong\s*Vũ|Phongvu(?:\.vn)?|GearVN(?:\.com)?|Nguy\u1ec5n\s*Kim|Nguyenkim(?:\.com)?|ShopDunk(?:\.com)?|HACOM(?:\.vn)?|Hanoicomputer(?:\.vn)?|Clickbuy(?:\.com\.vn)?|Viettel\s*Store|Viettelstore(?:\.vn)?|Si\u00eau\s*th\u1ecb\s*\u0111i\u1ec7n\s*m\u00e1y\s*Pico|Pico(?:\.vn)?|Media\s*Mart|Mediamart(?:\.vn)?|MemoryZone(?:\.com\.vn)?|An\s*Ph\u00e1t(?:\s*Computer|\s*PC)?|Anphatpc(?:\.com\.vn)?)(?: ?(?:\||[-\u2013\u2014(:]).*)?$/i,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();

  if (!withoutPlatformSuffix.includes('|')) {
    return sliceCodePoints(withoutPlatformSuffix, 500);
  }

  const pipeSegments = withoutPlatformSuffix
    .split('|')
    .slice(0, MAX_TITLE_PIPE_SEGMENTS)
    .map((s) => s.trim())
    .filter(Boolean);
  if (pipeSegments.length === 0) return '';

  const keptSegments: string[] = [pipeSegments[0]!];
  let keptSpecCount = 0;
  for (let i = 1; i < pipeSegments.length; i++) {
    if (keptSpecCount >= MAX_KEPT_TITLE_SPEC_SEGMENTS) break;
    const seg = pipeSegments[i]!;
    if (isUsefulTitleSpecSegment(seg)) {
      keptSegments.push(seg);
      keptSpecCount += 1;
    }
  }

  return sliceCodePoints(
    keptSegments.join(' ').replace(/\s+/g, ' ').trim(),
    500
  );
}

const CONCRETE_WAI_ARIA_ROLES = new Set([
  'alert',
  'alertdialog',
  'application',
  'article',
  'banner',
  'blockquote',
  'button',
  'caption',
  'cell',
  'checkbox',
  'code',
  'columnheader',
  'combobox',
  'complementary',
  'contentinfo',
  'definition',
  'deletion',
  'dialog',
  'directory',
  'document',
  'emphasis',
  'feed',
  'figure',
  'form',
  'generic',
  'grid',
  'gridcell',
  'group',
  'heading',
  'img',
  'insertion',
  'link',
  'list',
  'listbox',
  'listitem',
  'log',
  'main',
  'mark',
  'marquee',
  'math',
  'menu',
  'menubar',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'meter',
  'navigation',
  'none',
  'note',
  'option',
  'paragraph',
  'presentation',
  'progressbar',
  'radio',
  'radiogroup',
  'region',
  'row',
  'rowgroup',
  'rowheader',
  'scrollbar',
  'search',
  'searchbox',
  'separator',
  'slider',
  'spinbutton',
  'status',
  'strong',
  'subscript',
  'suggestion',
  'superscript',
  'switch',
  'tab',
  'table',
  'tablist',
  'tabpanel',
  'term',
  'textbox',
  'time',
  'timer',
  'toolbar',
  'tooltip',
  'tree',
  'treegrid',
  'treeitem',
]);

/**
 * Extract active/selected storage variant from the host page DOM
 * so multi-variant listings (128GB / 256GB / 512GB / 1TB) are disambiguated.
 */
export function extractSelectedVariantFromDom(doc: Document): string | null {
  if (!doc || typeof doc !== 'object') return null;
  const selectors = [
    // Shopee active tier variation button
    'button.product-variation--selected',
    'button[aria-checked="true"]',
    // Lazada / Tiki active SKU option
    '.sku-variable-name-selected',
    '[data-view-id="pdp_main_select_configuration_item"].active',
    // TikTok Shop active SKU option
    '[data-e2e="pdp-sku-item"][aria-selected="true"]',
    '[data-e2e="pdp-sku-item"][aria-checked="true"]',
    // CellphoneS / TGDD / FPT Shop active capacity box
    '.box-linked .item.active',
    '.scrolling_inner .box03__item.act',
    '.st-select__item.active',
  ];

  const pickedLabels: string[] = [];
  const seenLower = new Set<string>();
  for (const sel of selectors) {
    if (pickedLabels.length >= MAX_VARIANT_LABELS) break;
    const rawNodes = safeCallMethod(doc, 'querySelectorAll', sel);
    const nodes = collectOwnNodes(rawNodes, MAX_DOM_NODES_PER_SELECTOR);
    for (const node of nodes) {
      if (pickedLabels.length >= MAX_VARIANT_LABELS) break;
      const attrRole = safeCallMethod(node, 'getAttribute', 'role');
      const propRole = safeReadProp(node, 'role');
      const rawRole =
        typeof attrRole === 'string'
          ? attrRole
          : typeof propRole === 'string'
            ? propRole
            : null;
      if (typeof rawRole === 'string' && rawRole.length <= 128) {
        const effectiveRole =
          rawRole
            .trim()
            .toLowerCase()
            .split(/\s+/)
            .find((token) => CONCRETE_WAI_ARIA_ROLES.has(token)) ?? null;
        if (effectiveRole === 'switch' || effectiveRole === 'checkbox') {
          continue;
        }
      }
      const rawText = safeReadProp(node, 'textContent');
      if (typeof rawText !== 'string' || !rawText) continue;
      const txt = sliceCodePoints(stripLoneSurrogates(rawText), 256)
        .replace(/\p{Cc}+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (txt && txt.length <= 60) {
        const key = txt.toLowerCase();
        if (!seenLower.has(key)) {
          seenLower.add(key);
          pickedLabels.push(txt);
        }
      }
    }
  }

  if (pickedLabels.length > 0) {
    return sliceCodePoints(pickedLabels.join(' - '), 200) || null;
  }
  return null;
}

const NON_PDP_PRICE_ANCESTOR_SELECTOR =
  '[hidden], [aria-hidden="true"], .hidden, .d-none, .related-products, .product-related, .similar-products, .viewed-products, .cross-sell, .upsell, .product-list, .product-grid, .product-item, .product-card, .product-box, .p-item, .item-product, .owl-item, .swiper-slide, header, footer, nav, aside';

function isExcludedDomPriceNode(el: unknown): boolean {
  if (!el || typeof el !== 'object') return true;
  if (safeCallMethod(el, 'hasAttribute', 'hidden') === true) {
    return true;
  }
  if (safeReadProp(el, 'hidden') === true) {
    return true;
  }
  if (safeCallMethod(el, 'closest', NON_PDP_PRICE_ANCESTOR_SELECTOR)) {
    return true;
  }
  let ancestor = safeReadProp(el, 'parentElement');
  let depth = 0;
  const seenAncestors = new WeakSet<object>();
  while (ancestor && typeof ancestor === 'object' && depth < 16) {
    if (seenAncestors.has(ancestor)) return true;
    seenAncestors.add(ancestor);
    if (
      safeReadProp(ancestor, 'hidden') === true ||
      safeCallMethod(ancestor, 'hasAttribute', 'hidden') === true
    ) {
      return true;
    }
    ancestor = safeReadProp(ancestor, 'parentElement');
    depth += 1;
  }
  return false;
}

function queryFirstActivePdpPriceNode(
  doc: Document,
  selector: string
): Element | null {
  const rawNodes = safeCallMethod(doc, 'querySelectorAll', selector);
  const nodes = collectOwnNodes(rawNodes, MAX_DOM_NODES_PER_SELECTOR);
  if (nodes.length > 0) {
    for (const node of nodes) {
      if (!isExcludedDomPriceNode(node)) {
        return node as Element;
      }
    }
    return null;
  }
  const single = safeCallMethod(doc, 'querySelector', selector);
  if (single && typeof single === 'object' && !isExcludedDomPriceNode(single)) {
    return single as Element;
  }
  return null;
}

/**
 * Safely parse a canonical URL pathname, returning null instead of throwing
 * an uncaught TypeError on malformed URL inputs.
 */
export function extractSafePathnameFromCanonicalUrl(
  canonicalUrl: string
): string | null {
  if (
    typeof canonicalUrl !== 'string' ||
    canonicalUrl.length > MAX_RAW_URL_INPUT_LENGTH
  ) {
    return null;
  }
  const cleaned = stripLoneSurrogates(canonicalUrl)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned || cleaned.length > MAX_URL_LENGTH || /\s/.test(cleaned)) {
    return null;
  }
  try {
    const parsed = new URL(cleaned);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      !isValidDetectorHostname(parsed.hostname)
    ) {
      return null;
    }
    return parsed.pathname;
  } catch {
    return null;
  }
}

export interface TiktokRehydrationProductData {
  title: string | null;
  price: number | null;
  originalPrice: number | null;
  externalShopId: string | null;
  ratingStar: number | null;
  ratingCount: number | null;
  stockState: ExtractedStockState | null;
  stockQty: number | null;
  skuId: string | null;
  selectedVariant: string | null;
  multiSkuMatched?: boolean;
  multiSkuConflict?: boolean;
  singleSkuVariantMatched?: boolean;
  /**
   * Set with `multiSkuMatched` when the matched SKU has no price of its own
   * (and no foreign currency): the SKUs a JSON-LD offer is attributed against.
   */
  unpricedSkuMatch?: {
    sku: Record<string, unknown>;
    skuRecords: readonly Record<string, unknown>[];
  };
}

export interface ExtractTiktokRehydrationOptions {
  expectedItemId?: string | null;
  selectedVariant?: string | null;
}

const TIKTOK_EXCLUDED_REHYDRATION_KEYS = new Set([
  'recommendations',
  'recommended_products',
  'recommend_products',
  'related_products',
  'similar_products',
  'more_from_shop',
  'shop_products',
  'guess_you_like',
  'also_viewed',
  'upsell',
  'cross_sell',
  'cart_items',
  'feeds',
  'feed_list',
]);

function collectTiktokProductContainers(
  root: Record<string, unknown>
): Record<string, unknown>[] {
  const containers: Record<string, unknown>[] = [];
  const seen = new WeakSet<object>();
  const add = (rec: unknown): void => {
    if (!isPlainRecord(rec) || seen.has(rec)) return;
    seen.add(rec);
    containers.push(rec);
  };
  const pdpChild = safeGetOwn(root, 'pdp');
  const productInfoChild =
    safeGetOwn(root, 'product_info') ??
    safeGetOwn(root, 'productInfo') ??
    (isPlainRecord(pdpChild)
      ? (safeGetOwn(pdpChild, 'product_info') ??
        safeGetOwn(pdpChild, 'productInfo'))
      : null);
  const productBaseChild =
    safeGetOwn(root, 'product_base') ??
    (isPlainRecord(productInfoChild)
      ? safeGetOwn(productInfoChild, 'product_base')
      : null) ??
    (isPlainRecord(pdpChild) ? safeGetOwn(pdpChild, 'product_base') : null);

  add(productBaseChild);
  add(productInfoChild);
  add(pdpChild);
  add(root);
  return containers;
}

function extractExplicitTiktokProductId(
  rec: Record<string, unknown>
): string | null {
  for (const idKey of ['product_id', 'item_id']) {
    const raw = safeGetOwn(rec, idKey);
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
      const s = String(normalizeZero(raw));
      if (s.length <= 24) return s;
    } else if (typeof raw === 'string' && raw.length <= 64) {
      const trimmed = stripLoneSurrogates(raw)
        .replace(/\p{Cc}+/gu, '')
        .trim();
      if (/^\d{1,24}$/.test(trimmed) && !/^0+$/.test(trimmed)) {
        return trimmed;
      }
    }
  }
  return null;
}

function extractTiktokContainersProductId(
  containers: readonly Record<string, unknown>[]
): string | null {
  for (const rec of containers) {
    for (const idKey of ['product_id', 'item_id', 'id']) {
      const raw = safeGetOwn(rec, idKey);
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
        const s = String(normalizeZero(raw));
        if (s.length <= 24) return s;
      } else if (typeof raw === 'string' && raw.length <= 64) {
        const trimmed = stripLoneSurrogates(raw)
          .replace(/\p{Cc}+/gu, '')
          .trim();
        if (/^\d{1,24}$/.test(trimmed) && !/^0+$/.test(trimmed)) {
          return trimmed;
        }
      }
    }
  }
  return null;
}

function matchTiktokSkuByVariant(
  skuRecords: readonly Record<string, unknown>[],
  selectedVariant: string
): Record<string, unknown> | null {
  const boundedSelected = sliceCodePoints(
    stripLoneSurrogates(selectedVariant),
    MAX_VARIANT_INPUT_LENGTH
  );
  const wantedTokens = tokenizeVariantText(boundedSelected);
  if (wantedTokens.length === 0) return null;
  const wantedSet = new Set(wantedTokens);
  const wantedLower = boundedSelected.normalize('NFC').trim().toLowerCase();

  const exactMatches: Record<string, unknown>[] = [];
  const subsetCandidates: Array<{
    sku: Record<string, unknown>;
    overlap: number;
  }> = [];

  for (const sku of skuRecords) {
    const rawSkuId = safeGetOwn(sku, 'sku_id') ?? safeGetOwn(sku, 'id');
    const safeSkuStr =
      typeof rawSkuId === 'string' &&
      rawSkuId.length <= MAX_VARIANT_INPUT_LENGTH
        ? stripLoneSurrogates(rawSkuId).trim().toLowerCase()
        : null;
    const isExactSkuId = safeSkuStr !== null && safeSkuStr === wantedLower;

    const variantLabel = extractTiktokVariantFromSku(sku);
    const labelTokens = variantLabel ? tokenizeVariantText(variantLabel) : [];
    const labelSet = new Set(labelTokens);
    const isExactLabel =
      labelSet.size > 0 &&
      labelSet.size === wantedSet.size &&
      [...labelSet].every((tok) => wantedSet.has(tok));

    if (isExactSkuId || isExactLabel) {
      exactMatches.push(sku);
      continue;
    }

    const labelSubset =
      labelSet.size > 0 &&
      ([...labelSet].every((tok) => wantedSet.has(tok)) ||
        [...wantedSet].every((tok) => labelSet.has(tok)));
    if (labelSubset) {
      let overlap = 0;
      for (const tok of wantedSet) {
        if (labelSet.has(tok)) overlap += 1;
      }
      subsetCandidates.push({ sku, overlap });
    }
  }

  if (exactMatches.length > 0) {
    return exactMatches.length === 1 ? (exactMatches[0] ?? null) : null;
  }
  if (subsetCandidates.length === 0) return null;
  const bestOverlap = Math.max(...subsetCandidates.map((c) => c.overlap));
  const best = subsetCandidates.filter((c) => c.overlap === bestOverlap);
  return best.length === 1 ? (best[0]?.sku ?? null) : null;
}

function tiktokSkuIdOf(sku: Record<string, unknown>): string | null {
  return extractSkuId(
    'tiktok',
    '',
    safeGetOwn(sku, 'sku_id') ?? safeGetOwn(sku, 'id')
  );
}

/** Variant words with "256G", "256GB" and "256" (or "1T" and "1TB") as one. */
function variantWords(text: string): string[] {
  return tokenizeVariantText(text).map((tok) =>
    tok.replace(/^(\d+)gb?$/, '$1').replace(/^(\d+)t$/, '$1tb')
  );
}

/**
 * Whether a JSON-LD offer label (sku or name) names, or may name, an SSR SKU
 * other than `sku`: by id, by best label match, or by a word such as "256GB"
 * that another SKU's label has and this one's lacks. Fails closed: a label too
 * long to read in full, or an id JSON.parse rounded, counts as another SKU,
 * and so does a shared everyday word. No price is better than a wrong one.
 * With `mayListVariants` (a product name), naming another SKU is fine when the
 * label also names what sets `sku` apart from it, as in "256GB/512GB".
 */
function labelNamesAnotherTiktokSku(
  rawLabel: unknown,
  sku: Record<string, unknown>,
  skuRecords: readonly Record<string, unknown>[],
  mayListVariants = false
): boolean {
  if (typeof rawLabel === 'number' && !Number.isSafeInteger(rawLabel)) {
    return true;
  }
  const label = typeof rawLabel === 'number' ? String(rawLabel) : rawLabel;
  if (typeof label !== 'string' || !label.trim()) return false;
  const labelWords = new Set(variantWords(label));
  if (
    label.length > MAX_VARIANT_INPUT_LENGTH ||
    tokenizeVariantText(label).length >= MAX_VARIANT_TOKENS
  ) {
    return true;
  }
  const others = skuRecords.filter((rec) => rec !== sku);
  const labelId = extractSkuId('tiktok', '', label);
  if (labelId !== null && others.some((o) => tiktokSkuIdOf(o) === labelId)) {
    return true;
  }
  const best = matchTiktokSkuByVariant(skuRecords, label);
  if (best !== null && best !== sku) return true;
  const ownWords = new Set(
    variantWords(extractTiktokVariantFromSku(sku) ?? '')
  );
  return others.some((o) => {
    const words = new Set(variantWords(extractTiktokVariantFromSku(o) ?? ''));
    if (![...words].some((w) => labelWords.has(w) && !ownWords.has(w))) {
      return false;
    }
    const apart = [...ownWords].filter((w) => !words.has(w));
    return !(
      mayListVariants &&
      apart.length > 0 &&
      apart.every((w) => labelWords.has(w))
    );
  });
}

/** Whether an offer, or a price specification in it, is in another currency. */
function hasForeignJsonLdCurrency(offer: Record<string, unknown>): boolean {
  const isForeign = (rec: unknown): boolean => {
    if (!isPlainRecord(rec)) return false;
    const raw = safeGetOwn(rec, 'priceCurrency');
    const code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    return code !== '' && !TIKTOK_ALLOWED_VND_CURRENCIES.has(code);
  };
  const rawSpec = safeGetOwn(offer, 'priceSpecification');
  let foreign = isForeign(offer);
  forEachOwnArrayItem(
    safeIsArray(rawSpec) ? rawSpec : [rawSpec],
    MAX_JSON_LD_PRICE_SPECS,
    (spec) => {
      if (isForeign(spec)) foreign = true;
    }
  );
  return foreign;
}

function isJsonLdAggregateOffer(offer: Record<string, unknown>): boolean {
  if (safeGetOwn(offer, 'lowPrice') !== undefined) return true;
  const rawType = safeGetOwn(offer, '@type');
  let aggregate = false;
  forEachOwnArrayItem(
    safeIsArray(rawType) ? rawType : [rawType],
    MAX_JSON_LD_TYPES,
    (entry) => {
      if (typeof entry === 'string' && /(?:^|[/:])AggregateOffer$/i.test(entry))
        aggregate = true;
    }
  );
  return aggregate;
}

/**
 * The JSON-LD price that can stand in for a matched TikTok SKU with no price
 * of its own (DOS/Rate#4949). Null when the offer belongs to another SKU, when
 * several offers cannot be told apart, and for an AggregateOffer, whose range
 * spans every variant.
 */
function jsonLdPriceForTiktokSku(
  offers: readonly Record<string, unknown>[],
  product: { sku: unknown; name: unknown },
  match: NonNullable<TiktokRehydrationProductData['unpricedSkuMatch']>,
  selectedVariant: string | null
): { price: number | null; originalPrice: number | null } {
  const none = buildJsonLdPriceResult(null, null);
  const variantOffers = offers.filter((o) => !isJsonLdAggregateOffer(o));
  const skuId = tiktokSkuIdOf(match.sku);
  const sameId =
    skuId === null
      ? []
      : variantOffers.filter(
          (o) => extractSkuId('tiktok', '', safeGetOwn(o, 'sku')) === skuId
        );
  const offer =
    sameId.length === 1
      ? (sameId[0] ?? null)
      : pickVariantOffer(variantOffers, selectedVariant);
  if (offer === null || hasForeignJsonLdCurrency(offer)) return none;
  if (sameId.length !== 1) {
    const lone = variantOffers.length <= 1;
    const offerName = safeGetOwn(offer, 'name') ?? null;
    const offerSku = safeGetOwn(offer, 'sku') ?? (lone ? product.sku : null);
    for (const label of [offerSku, offerName]) {
      if (labelNamesAnotherTiktokSku(label, match.sku, match.skuRecords)) {
        return none;
      }
    }
    if (
      lone &&
      offerName === null &&
      labelNamesAnotherTiktokSku(
        product.name,
        match.sku,
        match.skuRecords,
        true
      )
    ) {
      return none;
    }
  }
  return extractPriceFromJsonLdOffers(offer);
}

const TIKTOK_ALLOWED_VND_CURRENCIES = new Set([
  'VND',
  'VN\u0110',
  '\u0110',
  'D',
  '\u20ab',
]);

const TIKTOK_NON_VND_TEXT_RE =
  /(?:^|[^\p{L}])(?:USD|EUR|GBP|SGD|THB|MYR|IDR|PHP|JPY|KRW|CNY|AUD|CAD|HKD|TWD|RM|RP)(?:$|[^\p{L}])|[$€£¥₩฿₱]/iu;

function hasDisallowedTiktokCurrency(obj: Record<string, unknown>): boolean {
  for (const key of ['currency', 'currency_code', 'currency_name']) {
    const raw = safeGetOwn(obj, key);
    if (typeof raw !== 'string') continue;
    const norm = stripLoneSurrogates(raw)
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .toUpperCase();
    if (norm && !TIKTOK_ALLOWED_VND_CURRENCIES.has(norm)) {
      return true;
    }
  }
  return false;
}

function parseTiktokVndPriceCandidate(raw: unknown): number | null {
  if (typeof raw === 'string') {
    if (raw.length > MAX_PRICE_TEXT_LENGTH) return null;
    if (TIKTOK_NON_VND_TEXT_RE.test(stripLoneSurrogates(raw))) {
      return null;
    }
    return parseVndPriceText(raw);
  }
  if (typeof raw === 'number') {
    return parseVndPriceText(raw);
  }
  return null;
}

function parseTiktokPriceFromContainer(
  obj: Record<string, unknown>,
  parentCurrencyDisallowed: boolean
): { price: number | null; originalPrice: number | null } {
  if (parentCurrencyDisallowed || hasDisallowedTiktokCurrency(obj)) {
    return buildJsonLdPriceResult(null, null);
  }
  let price: number | null = null;
  let originalPrice: number | null = null;

  for (const key of [
    'minimum_amount',
    'real_price',
    'sale_price',
    'real_price_format',
    'sale_price_format',
    'format_price',
    'price_val',
    'amount',
    'price',
  ]) {
    const raw = safeGetOwn(obj, key);
    if (typeof raw === 'string' || typeof raw === 'number') {
      const parsed = parseTiktokVndPriceCandidate(raw);
      if (parsed !== null) {
        price = parsed;
        break;
      }
    }
  }

  for (const key of [
    'original_price',
    'original_price_format',
    'market_price',
    'market_price_format',
    'origin_price',
  ]) {
    const raw = safeGetOwn(obj, key);
    if (typeof raw === 'string' || typeof raw === 'number') {
      const parsed = parseTiktokVndPriceCandidate(raw);
      if (parsed !== null && (price === null || parsed > price)) {
        originalPrice = parsed;
        break;
      }
    }
  }

  return buildJsonLdPriceResult(price, originalPrice);
}

function sanitizeTiktokShopId(raw: unknown): string | null {
  let candidate = '';
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    candidate = String(normalizeZero(raw));
  } else if (typeof raw === 'string' && raw.length <= 128) {
    candidate = stripLoneSurrogates(raw)
      .replace(/\p{Cc}+/gu, '')
      .trim();
  }
  if (
    !candidate ||
    candidate.length > 64 ||
    !/^[A-Za-z0-9_.-]+$/.test(candidate) ||
    !/[A-Za-z0-9]/.test(candidate) ||
    /^0+$/.test(candidate) ||
    candidate.startsWith('.') ||
    candidate.endsWith('.') ||
    candidate.includes('..')
  ) {
    return null;
  }
  return candidate;
}

function parseTiktokStarRating(raw: unknown): number | null {
  const val = parseJsonLdDecimal(raw);
  if (!Number.isFinite(val) || val <= 0 || val > 5) {
    return null;
  }
  return normalizeZero(Number(val.toFixed(2)));
}

function parseTiktokRatingCount(raw: unknown): number | null {
  if (typeof raw === 'number') {
    const n = normalizeZero(raw);
    if (Number.isInteger(n) && n >= 0 && n <= 100_000_000) {
      return n;
    }
    return null;
  }
  if (typeof raw === 'string' && raw.length <= MAX_RATING_STRING_LENGTH) {
    const cleaned = stripLoneSurrogates(raw)
      .replace(/\p{Cc}+/gu, ' ')
      .trim();
    if (!cleaned || /^[-\u2212\u2013\u2014\ufe63\uff0d]/u.test(cleaned)) {
      return null;
    }
    const compactMatch = cleaned.match(/(\d+(?:[.,]\d+)?)\s*([kKmM])\b/);
    if (compactMatch?.[1] && compactMatch[2]) {
      const base = Number(compactMatch[1].replace(',', '.'));
      const mult = compactMatch[2].toLowerCase() === 'm' ? 1_000_000 : 1_000;
      const scaled = Math.round(base * mult);
      if (Number.isInteger(scaled) && scaled >= 0 && scaled <= 100_000_000) {
        return normalizeZero(scaled);
      }
      return null;
    }
    const digitsOnly = cleaned.replace(/[^\d]/g, '');
    if (!digitsOnly || digitsOnly.length > 10) return null;
    const n = normalizeZero(Number(digitsOnly));
    if (Number.isInteger(n) && n >= 0 && n <= 100_000_000) {
      return n;
    }
  }
  return null;
}

function extractTiktokVariantFromSku(
  sku: Record<string, unknown>
): string | null {
  const parts: string[] = [];
  const seen = new Set<string>();
  const rawProps =
    safeGetOwn(sku, 'sale_props') ?? safeGetOwn(sku, 'sku_sale_props');
  if (safeIsArray(rawProps)) {
    forEachOwnArrayItem(rawProps, MAX_VARIANT_LABELS, (prop) => {
      if (!isPlainRecord(prop)) return;
      const rawVal =
        safeGetOwn(prop, 'prop_value') ??
        safeGetOwn(prop, 'value_name') ??
        safeGetOwn(prop, 'sku_property_value_name') ??
        safeGetOwn(prop, 'name');
      if (typeof rawVal !== 'string') return;
      const clean = sliceCodePoints(stripLoneSurrogates(rawVal), 128)
        .replace(/\p{Cc}+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (clean && clean.length <= 60) {
        const key = clean.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          parts.push(clean);
        }
      }
    });
  }
  if (parts.length > 0) {
    return sliceCodePoints(parts.join(' - '), 200) || null;
  }
  for (const key of ['selected_variant', 'variant_name', 'spec_name']) {
    const raw = safeGetOwn(sku, key);
    if (typeof raw === 'string') {
      const clean = sliceCodePoints(stripLoneSurrogates(raw), 200)
        .replace(/\p{Cc}+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (clean) return clean;
    }
  }
  return null;
}

function extractTiktokStockFromRecord(obj: Record<string, unknown>): {
  stockState: ExtractedStockState | null;
  stockQty: number | null;
} {
  const soldOutFlag =
    safeGetOwn(obj, 'is_out_of_stock') === true ||
    safeGetOwn(obj, 'sold_out') === true ||
    safeGetOwn(obj, 'out_of_stock') === true;
  if (soldOutFlag) {
    return buildStockResult('out_of_stock', 0);
  }
  let qty: number | null = null;
  for (const key of [
    'stock',
    'stock_num',
    'available_stock',
    'quantity',
    'inventory',
  ]) {
    const candidate = stockQtyOf(safeGetOwn(obj, key));
    if (candidate !== null) {
      qty = candidate;
      break;
    }
  }
  if (qty !== null) {
    if (qty === 0) return buildStockResult('out_of_stock', 0);
    return buildStockResult(qty <= 5 ? 'low_stock' : 'in_stock', qty);
  }
  for (const key of ['stock_status', 'availability', 'stock_state']) {
    const state = stockStateFromAvailability(safeGetOwn(obj, key));
    if (state) {
      return buildStockResult(state, state === 'out_of_stock' ? 0 : null);
    }
  }
  return buildStockResult(null, null);
}

function buildEmptyTiktokRehydrationData(): TiktokRehydrationProductData {
  const out = {} as TiktokRehydrationProductData;
  setOwnProperty(out, 'title', null);
  setOwnProperty(out, 'price', null);
  setOwnProperty(out, 'originalPrice', null);
  setOwnProperty(out, 'externalShopId', null);
  setOwnProperty(out, 'ratingStar', null);
  setOwnProperty(out, 'ratingCount', null);
  setOwnProperty(out, 'stockState', null);
  setOwnProperty(out, 'stockQty', null);
  setOwnProperty(out, 'skuId', null);
  setOwnProperty(out, 'selectedVariant', null);
  return out;
}

/**
 * Security-hardened extractor for TikTok Shop SSR/rehydration JSON payloads
 * (`__UNIVERSAL_DATA_FOR_REHYDRATION__`, `__MODERN_ROUTER_DATA__`, `SIGI_STATE`).
 * Enforces max script size, safe JSON parsing, bounded DFS depth/node budgets,
 * prototype-pollution guards, product ID verification, single-product isolation,
 * selected-SKU precedence, and strict VND currency validation.
 */
export function extractTiktokRehydrationData(
  doc: Document,
  options?: ExtractTiktokRehydrationOptions
): TiktokRehydrationProductData {
  const out = buildEmptyTiktokRehydrationData();
  if (!doc || typeof doc !== 'object') return out;

  const safeOptions = isPlainRecord(options) ? options : null;
  const rawExpectedItemId = safeOptions
    ? safeGetOwn(safeOptions, 'expectedItemId')
    : undefined;
  const expectedItemId =
    typeof rawExpectedItemId === 'string' && rawExpectedItemId.trim().length > 0
      ? stripLoneSurrogates(rawExpectedItemId).trim()
      : null;
  const rawDomVariant = safeOptions
    ? safeGetOwn(safeOptions, 'selectedVariant')
    : undefined;
  const domSelectedVariant =
    typeof rawDomVariant === 'string' && rawDomVariant.trim().length > 0
      ? sliceCodePoints(stripLoneSurrogates(rawDomVariant), 200).trim()
      : null;

  const isLikelyTiktokProductNode = (obj: Record<string, unknown>): boolean => {
    return (
      safeGetOwn(obj, 'product_base') !== undefined ||
      safeGetOwn(obj, 'product_info') !== undefined ||
      safeGetOwn(obj, 'price_info') !== undefined ||
      safeGetOwn(obj, 'sales_price') !== undefined ||
      safeGetOwn(obj, 'skus') !== undefined ||
      safeGetOwn(obj, 'seller') !== undefined ||
      safeGetOwn(obj, 'product_rating') !== undefined ||
      safeGetOwn(obj, 'real_price') !== undefined ||
      safeGetOwn(obj, 'sale_price') !== undefined
    );
  };

  const absorbSingleProductRoot = (
    root: Record<string, unknown>,
    parentDisallowedCurrency: boolean
  ): boolean => {
    const containers = collectTiktokProductContainers(root);

    // Reject stale SSR product roots whose declared product ID does not match the current URL
    if (expectedItemId !== null) {
      const nodeProductId = extractTiktokContainersProductId(containers);
      if (nodeProductId !== null && nodeProductId !== expectedItemId) {
        return false;
      }
    }

    const currencyDisallowed =
      parentDisallowedCurrency || hasDisallowedTiktokCurrency(root);

    const anyContainerDisallowedCurrency =
      currencyDisallowed ||
      containers.some((c) => hasDisallowedTiktokCurrency(c));

    // 1. Title
    for (const c of containers) {
      if (out.title !== null) break;
      for (const key of ['title', 'product_name']) {
        const rawTitle = safeGetOwn(c, key);
        if (typeof rawTitle === 'string' && rawTitle.trim().length > 0) {
          const cleaned = cleanExtractedProductTitle(rawTitle);
          if (cleaned.length >= 3) {
            setOwnProperty(out, 'title', cleaned);
            break;
          }
        }
      }
    }

    // 2. Shop / Seller ID
    for (const c of containers) {
      if (out.externalShopId !== null) break;
      for (const key of ['seller_id', 'shop_id']) {
        const id = sanitizeTiktokShopId(safeGetOwn(c, key));
        if (id) {
          setOwnProperty(out, 'externalShopId', id);
          break;
        }
      }
      if (out.externalShopId === null) {
        for (const nestedKey of ['seller', 'shop', 'shop_info']) {
          const nested = safeGetOwn(c, nestedKey);
          if (!isPlainRecord(nested)) continue;
          const id =
            sanitizeTiktokShopId(safeGetOwn(nested, 'seller_id')) ??
            sanitizeTiktokShopId(safeGetOwn(nested, 'shop_id')) ??
            sanitizeTiktokShopId(safeGetOwn(nested, 'id'));
          if (id) {
            setOwnProperty(out, 'externalShopId', id);
            break;
          }
        }
      }
    }

    // 3. Rating star & count
    for (const c of containers) {
      if (out.ratingStar !== null && out.ratingCount !== null) break;
      const ratingContainers: Record<string, unknown>[] = [c];
      for (const nestedKey of ['product_review', 'review', 'rating_info']) {
        const nested = safeGetOwn(c, nestedKey);
        if (isPlainRecord(nested)) {
          ratingContainers.push(nested);
        }
      }
      for (const rc of ratingContainers) {
        if (out.ratingStar === null) {
          for (const key of [
            'product_rating',
            'rating_star',
            'average_rating',
            'review_rating',
            'rating',
          ]) {
            const star = parseTiktokStarRating(safeGetOwn(rc, key));
            if (star !== null) {
              setOwnProperty(out, 'ratingStar', star);
              break;
            }
          }
        }
        if (out.ratingCount === null) {
          for (const key of [
            'review_count',
            'rating_count',
            'total_review_count',
            'comment_count',
          ]) {
            const count = parseTiktokRatingCount(safeGetOwn(rc, key));
            if (count !== null) {
              setOwnProperty(out, 'ratingCount', count);
              break;
            }
          }
        }
      }
    }

    // 4. Resolve SKUs FIRST so selected SKU price & stock take precedence over product-level aggregates
    const skuRecords: Record<string, unknown>[] = [];
    for (const c of containers) {
      const rawSkus = safeGetOwn(c, 'skus');
      if (safeIsArray(rawSkus)) {
        forEachOwnArrayItem(rawSkus, MAX_JSON_LD_OFFERS, (item) => {
          if (isPlainRecord(item)) {
            skuRecords.push(item);
          }
        });
        if (skuRecords.length > 0) break;
      }
    }

    let selectedSku: Record<string, unknown> | null = null;
    let skuVariantConflict = false;
    let ambiguousMultiSku = false;

    if (skuRecords.length > 0) {
      if (domSelectedVariant !== null) {
        selectedSku = matchTiktokSkuByVariant(skuRecords, domSelectedVariant);
        if (selectedSku === null) {
          // Live DOM selected a variant that does not match any SKU in SSR JSON
          // (even when SSR contains only one SKU): withhold SSR/JSON-LD price & stock
          // so live DOM selectors take precedence.
          skuVariantConflict = true;
        }
      } else if (skuRecords.length === 1) {
        selectedSku = skuRecords[0] ?? null;
      } else {
        const explicitSkus = skuRecords.filter(
          (s) =>
            safeGetOwn(s, 'is_selected') === true ||
            safeGetOwn(s, 'selected') === true ||
            safeGetOwn(s, 'is_default') === true
        );
        if (explicitSkus.length === 1) {
          selectedSku = explicitSkus[0] ?? null;
        } else {
          ambiguousMultiSku = true;
        }
      }
    }

    if (selectedSku !== null && skuRecords.length > 1) {
      setOwnProperty(out, 'multiSkuMatched', true);
    } else if (
      selectedSku !== null &&
      skuRecords.length === 1 &&
      domSelectedVariant !== null
    ) {
      setOwnProperty(out, 'singleSkuVariantMatched', true);
    } else if (skuVariantConflict) {
      setOwnProperty(out, 'multiSkuConflict', true);
    }

    if (selectedSku !== null) {
      const skuCurrencyDisallowed =
        anyContainerDisallowedCurrency ||
        hasDisallowedTiktokCurrency(selectedSku);

      const rawSkuId =
        safeGetOwn(selectedSku, 'sku_id') ?? safeGetOwn(selectedSku, 'id');
      const parsedSku = extractSkuId('tiktok', '', rawSkuId);
      if (parsedSku) {
        setOwnProperty(out, 'skuId', parsedSku);
      }

      const variant = extractTiktokVariantFromSku(selectedSku);
      if (variant) {
        setOwnProperty(out, 'selectedVariant', variant);
      }

      const skuPriceObj =
        safeGetOwn(selectedSku, 'price') ??
        safeGetOwn(selectedSku, 'price_info') ??
        safeGetOwn(selectedSku, 'sales_price');
      const parsedSkuPrice = isPlainRecord(skuPriceObj)
        ? parseTiktokPriceFromContainer(skuPriceObj, skuCurrencyDisallowed)
        : parseTiktokPriceFromContainer(selectedSku, skuCurrencyDisallowed);
      if (parsedSkuPrice.price !== null) {
        setOwnProperty(out, 'price', parsedSkuPrice.price);
      } else if (
        skuRecords.length > 1 &&
        !skuCurrencyDisallowed &&
        !(
          isPlainRecord(skuPriceObj) && hasDisallowedTiktokCurrency(skuPriceObj)
        )
      ) {
        setOwnProperty(out, 'unpricedSkuMatch', {
          sku: selectedSku,
          skuRecords,
        });
      }
      if (
        parsedSkuPrice.originalPrice !== null &&
        (out.price === null || parsedSkuPrice.originalPrice > out.price)
      ) {
        setOwnProperty(out, 'originalPrice', parsedSkuPrice.originalPrice);
      }

      const skuStock = extractTiktokStockFromRecord(selectedSku);
      if (skuStock.stockState !== null) {
        setOwnProperty(out, 'stockState', skuStock.stockState);
        setOwnProperty(out, 'stockQty', skuStock.stockQty);
      }
    }

    // 5. Product-level price & originalPrice fallback (only for single/no-SKU listings;
    // multi-SKU listings must never mix aggregate prices across variants)
    const allowProductLevelPriceAndStock =
      skuRecords.length <= 1 && !skuVariantConflict && !ambiguousMultiSku;
    if (
      allowProductLevelPriceAndStock &&
      (out.price === null || out.originalPrice === null)
    ) {
      for (const c of containers) {
        if (out.price !== null && out.originalPrice !== null) break;
        const priceContainers: Record<string, unknown>[] = [];
        for (const nestedKey of ['price_info', 'sales_price', 'price']) {
          const nested = safeGetOwn(c, nestedKey);
          if (isPlainRecord(nested)) {
            priceContainers.push(nested);
          }
        }
        priceContainers.push(c);

        for (const container of priceContainers) {
          const parsed = parseTiktokPriceFromContainer(
            container,
            anyContainerDisallowedCurrency
          );
          if (out.price === null && parsed.price !== null) {
            setOwnProperty(out, 'price', parsed.price);
          }
          if (
            out.originalPrice === null &&
            parsed.originalPrice !== null &&
            (out.price === null || parsed.originalPrice > out.price)
          ) {
            setOwnProperty(out, 'originalPrice', parsed.originalPrice);
          }
        }
      }
    }

    // 6. Product-level stock fallback (only for single/no-SKU listings)
    if (allowProductLevelPriceAndStock && out.stockState === null) {
      for (const c of containers) {
        const stock = extractTiktokStockFromRecord(c);
        if (stock.stockState !== null) {
          setOwnProperty(out, 'stockState', stock.stockState);
          setOwnProperty(out, 'stockQty', stock.stockQty);
          break;
        }
      }
    }

    return (
      out.title !== null ||
      out.price !== null ||
      out.externalShopId !== null ||
      out.ratingStar !== null ||
      out.skuId !== null ||
      out.stockState !== null
    );
  };

  const hasMismatchedProductId = (rec: Record<string, unknown>): boolean => {
    if (expectedItemId === null) return false;
    const id = extractTiktokContainersProductId(
      collectTiktokProductContainers(rec)
    );
    return id !== null && id !== expectedItemId;
  };

  // Collect known TikTok PDP roots first so large app-context/i18n subtrees cannot exhaust the 500-node DFS budget
  const collectPriorityProductRoots = (
    parsedRoot: unknown,
    rootDisallowed: boolean
  ): Array<{ node: Record<string, unknown>; currencyDisallowed: boolean }> => {
    if (!isPlainRecord(parsedRoot)) return [];
    if (hasMismatchedProductId(parsedRoot)) return [];
    const roots: Array<{
      node: Record<string, unknown>;
      currencyDisallowed: boolean;
    }> = [];
    const defaultScope = safeGetOwn(parsedRoot, '__DEFAULT_SCOPE__');
    if (isPlainRecord(defaultScope) && !hasMismatchedProductId(defaultScope)) {
      const scopeDisallowed =
        rootDisallowed || hasDisallowedTiktokCurrency(defaultScope);
      for (const scopeKey of ['webapp.pdp', 'webapp.product-detail']) {
        const candidate = safeGetOwn(defaultScope, scopeKey);
        if (isPlainRecord(candidate) && !hasMismatchedProductId(candidate)) {
          roots.push({
            node: candidate,
            currencyDisallowed:
              scopeDisallowed || hasDisallowedTiktokCurrency(candidate),
          });
        }
      }
    }
    const loaderData = safeGetOwn(parsedRoot, 'loaderData');
    if (isPlainRecord(loaderData) && !hasMismatchedProductId(loaderData)) {
      const loaderDisallowed =
        rootDisallowed || hasDisallowedTiktokCurrency(loaderData);
      let loaderKeys: string[] = [];
      try {
        loaderKeys = Object.keys(loaderData);
      } catch {
        loaderKeys = [];
      }
      for (let i = 0; i < loaderKeys.length && i < 20; i += 1) {
        const lk = loaderKeys[i]!;
        if (UNSAFE_OBJECT_KEYS.has(lk)) continue;
        const entry = safeGetOwn(loaderData, lk);
        if (!isPlainRecord(entry) || hasMismatchedProductId(entry)) continue;
        const entryDisallowed =
          loaderDisallowed || hasDisallowedTiktokCurrency(entry);
        // Prioritize the complete enclosing loader entry when it carries product fields
        // (e.g. product_base alongside sibling seller/skus/price_info) so sibling fields are not lost
        if (isLikelyTiktokProductNode(entry)) {
          roots.push({ node: entry, currencyDisallowed: entryDisallowed });
        }
        for (const subKey of [
          'pdp',
          'product_info',
          'productInfo',
          'pageData',
        ]) {
          const sub = safeGetOwn(entry, subKey);
          if (isPlainRecord(sub) && !hasMismatchedProductId(sub)) {
            roots.push({
              node: sub,
              currencyDisallowed:
                entryDisallowed || hasDisallowedTiktokCurrency(sub),
            });
          }
        }
      }
    }
    if (isLikelyTiktokProductNode(parsedRoot)) {
      roots.push({ node: parsedRoot, currencyDisallowed: rootDisallowed });
    }
    for (const directKey of ['product_info', 'productInfo', 'pdp']) {
      const candidate = safeGetOwn(parsedRoot, directKey);
      if (isPlainRecord(candidate) && !hasMismatchedProductId(candidate)) {
        roots.push({
          node: candidate,
          currencyDisallowed:
            rootDisallowed || hasDisallowedTiktokCurrency(candidate),
        });
      }
    }
    return roots;
  };

  let matchedProduct = false;

  for (const scriptId of TIKTOK_REHYDRATION_SCRIPT_IDS) {
    if (matchedProduct) break;
    const scriptEl =
      safeCallMethod(doc, 'getElementById', scriptId) ??
      safeCallMethod(doc, 'querySelector', `script#${scriptId}`);
    if (!scriptEl || typeof scriptEl !== 'object') continue;
    const rawText = safeReadProp(scriptEl, 'textContent');
    if (
      typeof rawText !== 'string' ||
      rawText.length === 0 ||
      rawText.length > MAX_TIKTOK_REHYDRATION_TEXT_LENGTH
    ) {
      continue;
    }

    let parsedRoot: unknown;
    try {
      parsedRoot = JSON.parse(rawText);
    } catch {
      continue;
    }

    const rootCurrencyDisallowed =
      isPlainRecord(parsedRoot) && hasDisallowedTiktokCurrency(parsedRoot);

    // Phase 1: check known TikTok PDP paths directly
    for (const candidate of collectPriorityProductRoots(
      parsedRoot,
      rootCurrencyDisallowed
    )) {
      if (
        absorbSingleProductRoot(candidate.node, candidate.currencyDisallowed)
      ) {
        matchedProduct = true;
        break;
      }
    }
    if (matchedProduct) break;

    // Phase 2: bounded DFS fallback (max depth 12, max 500 visited nodes), stopping at the first matching product root
    let visitedNodes = 0;
    const seen = new WeakSet<object>();

    const walk = (
      node: unknown,
      depth: number,
      parentCurrencyDisallowed: boolean
    ): void => {
      if (
        !node ||
        typeof node !== 'object' ||
        depth > MAX_TIKTOK_REHYDRATION_DEPTH ||
        visitedNodes >= MAX_TIKTOK_REHYDRATION_NODES ||
        matchedProduct
      ) {
        return;
      }
      if (seen.has(node)) return;
      seen.add(node);
      visitedNodes += 1;

      if (safeIsArray(node)) {
        forEachOwnArrayItem(node, MAX_JSON_LD_OFFERS, (entry) => {
          if (visitedNodes >= MAX_TIKTOK_REHYDRATION_NODES || matchedProduct) {
            return false;
          }
          walk(entry, depth + 1, parentCurrencyDisallowed);
        });
        return;
      }

      if (!isPlainRecord(node)) return;

      if (expectedItemId !== null) {
        const explicitId = extractExplicitTiktokProductId(node);
        if (explicitId !== null && explicitId !== expectedItemId) {
          // Prune any wrapper subtree (e.g. loaderData entry with pdp/pageData) bearing a stale product_id/item_id
          return;
        }
      }

      const currencyDisallowed =
        parentCurrencyDisallowed || hasDisallowedTiktokCurrency(node);

      if (isLikelyTiktokProductNode(node)) {
        if (expectedItemId !== null) {
          const nodeProductId = extractTiktokContainersProductId(
            collectTiktokProductContainers(node)
          );
          if (nodeProductId !== null && nodeProductId !== expectedItemId) {
            // Prune entire mismatched product subtree so ID-less children (e.g. product_base) cannot leak
            return;
          }
        }
        if (absorbSingleProductRoot(node, currencyDisallowed)) {
          matchedProduct = true;
          return;
        }
      }

      if (matchedProduct || depth >= MAX_TIKTOK_REHYDRATION_DEPTH) return;

      let keys: string[];
      try {
        keys = Object.keys(node);
      } catch {
        return;
      }
      for (let i = 0; i < keys.length; i += 1) {
        if (visitedNodes >= MAX_TIKTOK_REHYDRATION_NODES || matchedProduct) {
          break;
        }
        const key = keys[i]!;
        if (
          UNSAFE_OBJECT_KEYS.has(key) ||
          TIKTOK_EXCLUDED_REHYDRATION_KEYS.has(key)
        ) {
          continue;
        }
        const val = safeGetOwn(node, key);
        if (val && typeof val === 'object') {
          walk(val, depth + 1, currencyDisallowed);
        }
      }
    };

    walk(parsedRoot, 0, false);
  }

  // Final consistency check: originalPrice must strictly exceed price
  if (
    out.originalPrice !== null &&
    out.price !== null &&
    out.originalPrice <= out.price
  ) {
    setOwnProperty(out, 'originalPrice', null);
  }

  return out;
}

/**
 * Extract product signal from the current DOM + JSON-LD structured data without blocking the main thread.
 */
export function extractProductSignalFromDom(
  doc: Document,
  currentUrl: string
): ExtractedPageProductSignal | null {
  if (!doc || typeof doc !== 'object') return null;
  const canonicalUrl = sanitizeProductUrl(currentUrl);
  if (!canonicalUrl) return null;

  const platform = detectEcommercePlatform(canonicalUrl);
  if (!platform) return null;

  const extractedIds = extractIdsFromUrl(platform, canonicalUrl);
  const externalItemId = extractedIds.externalItemId;
  let externalShopId = extractedIds.externalShopId;

  // Skip homepage, category index, blog, or search pages that do not resolve to a product item ID
  const path = extractSafePathnameFromCanonicalUrl(canonicalUrl);
  if (!path || path === '/' || path.startsWith('/search') || !externalItemId) {
    return null;
  }

  let title = '';
  let price: number | null = null;
  let originalPrice: number | null = null;
  let ratingStar: number | null = null;
  let ratingCount: number | null = null;
  // The first JSON-LD product's offers and sku (DOS/Rate#1606).
  let productOffers: Record<string, unknown>[] | null = null;
  let productSku: unknown = null;
  let productName: unknown = null;
  let priceFromJsonLd = false;
  let originalFromDom = false;

  // 1. Try JSON-LD Product structured data first (cleanest & resilient across SPA updates)
  const rawLdScripts = safeCallMethod(
    doc,
    'querySelectorAll',
    'script[type="application/ld+json"]'
  );
  const ldScripts = collectOwnNodes(rawLdScripts, MAX_JSON_LD_SCRIPT_COUNT);
  for (const script of ldScripts) {
    try {
      const rawText = safeReadProp(script, 'textContent');
      if (
        typeof rawText !== 'string' ||
        rawText.length === 0 ||
        rawText.length > MAX_JSON_LD_TEXT_LENGTH
      ) {
        continue;
      }
      const raw: unknown = JSON.parse(rawText);
      const items = flattenJsonLdEntities(raw);
      for (const item of items) {
        if (isJsonLdProductEntity(item)) {
          const itemName = safeGetOwn(item, 'name');
          if (!title && typeof itemName === 'string') {
            title = cleanExtractedProductTitle(itemName);
          }
          const itemOffers = safeGetOwn(item, 'offers');
          if (productOffers === null) {
            productOffers = jsonLdOfferList(itemOffers);
            productSku = safeGetOwn(item, 'sku') ?? null;
            productName = itemName ?? null;
          }
          if (!price || !originalPrice) {
            const offerPrices = extractPriceFromJsonLdOffers(itemOffers);
            if (!price && offerPrices.price) {
              price = offerPrices.price;
              priceFromJsonLd = true;
            }
            if (
              !originalPrice &&
              offerPrices.originalPrice &&
              (!price || offerPrices.originalPrice > price)
            ) {
              originalPrice = offerPrices.originalPrice;
            }
          }
          const itemAggRating = safeGetOwn(item, 'aggregateRating');
          if (itemAggRating && (!ratingStar || !ratingCount)) {
            const parsedRating = extractRatingFromJsonLd(itemAggRating);
            if (!ratingStar && parsedRating.ratingStar) {
              ratingStar = parsedRating.ratingStar;
            }
            if (!ratingCount && parsedRating.ratingCount) {
              ratingCount = parsedRating.ratingCount;
            }
          }
        }
      }
    } catch {
      // Ignore malformed JSON-LD
    }
  }

  // The matched SKU's JSON-LD price, for when neither SSR nor the live DOM has one.
  let matchedSkuJsonLd: ReturnType<typeof jsonLdPriceForTiktokSku> | null =
    null;

  // 1b. For TikTok Shop, supplement missing fields from SSR rehydration JSON before DOM fallbacks
  const domSelectedVariant = extractSelectedVariantFromDom(doc);
  const tiktokRehydration =
    platform === 'tiktok'
      ? extractTiktokRehydrationData(doc, {
          expectedItemId: externalItemId,
          selectedVariant: domSelectedVariant,
        })
      : null;
  if (tiktokRehydration) {
    if (!title && tiktokRehydration.title) {
      title = tiktokRehydration.title;
    }
    if (!externalShopId && tiktokRehydration.externalShopId) {
      externalShopId = tiktokRehydration.externalShopId;
    }
    if (tiktokRehydration.multiSkuMatched === true) {
      // Selected SKU in a multi-SKU listing takes precedence as a single coherent unit over JSON-LD
      price = tiktokRehydration.price;
      priceFromJsonLd = false;
      originalPrice = tiktokRehydration.originalPrice;
      originalFromDom = originalPrice !== null;
      if (tiktokRehydration.unpricedSkuMatch) {
        matchedSkuJsonLd = jsonLdPriceForTiktokSku(
          productOffers ?? [],
          { sku: productSku, name: productName },
          tiktokRehydration.unpricedSkuMatch,
          domSelectedVariant ?? tiktokRehydration.selectedVariant
        );
      }
    } else if (tiktokRehydration.multiSkuConflict === true) {
      // Live DOM selected an unmatched variant: do not use a lone JSON-LD offer as that variant's price
      price = null;
      priceFromJsonLd = false;
      originalPrice = null;
      originalFromDom = false;
    } else if (tiktokRehydration.singleSkuVariantMatched === true) {
      // Single-SKU listing matched an explicit DOM variant: override JSON-LD only
      // when SSR actually carries price data so missing SSR fields preserve JSON-LD.
      if (tiktokRehydration.price !== null) {
        price = tiktokRehydration.price;
        priceFromJsonLd = false;
        originalPrice = tiktokRehydration.originalPrice;
        originalFromDom = originalPrice !== null;
      } else if (
        originalPrice === null &&
        tiktokRehydration.originalPrice !== null &&
        (price === null || tiktokRehydration.originalPrice > price)
      ) {
        originalPrice = tiktokRehydration.originalPrice;
        originalFromDom = true;
      }
    } else {
      if (price === null && tiktokRehydration.price !== null) {
        price = tiktokRehydration.price;
      }
      if (
        originalPrice === null &&
        tiktokRehydration.originalPrice !== null &&
        (price === null || tiktokRehydration.originalPrice > price)
      ) {
        originalPrice = tiktokRehydration.originalPrice;
        originalFromDom = true;
      }
    }
    if (ratingStar === null && tiktokRehydration.ratingStar !== null) {
      ratingStar = tiktokRehydration.ratingStar;
    }
    if (ratingCount === null && tiktokRehydration.ratingCount !== null) {
      ratingCount = tiktokRehydration.ratingCount;
    }
  }

  // 2. Fallback to TikTok PDP title selectors, then generic DOM H1 / document title
  if (!title && platform === 'tiktok') {
    for (const sel of ['[data-e2e="pdp-title"]', '[data-testid="pdp-title"]']) {
      const el = safeCallMethod(doc, 'querySelector', sel);
      const rawText = safeReadProp(el, 'textContent');
      if (typeof rawText === 'string' && rawText.trim()) {
        const cleaned = cleanExtractedProductTitle(rawText);
        if (cleaned.length >= 3) {
          title = cleaned;
          break;
        }
      }
    }
  }
  if (!title) {
    const h1 = safeCallMethod(doc, 'querySelector', 'h1');
    const h1Text = safeReadProp(h1, 'textContent');
    const docTitle = safeReadProp(doc, 'title');
    title = cleanExtractedProductTitle(
      typeof h1Text === 'string' && h1Text
        ? h1Text
        : typeof docTitle === 'string'
          ? docTitle
          : ''
    );
  }

  if (!title || title.length < 3) {
    return null;
  }

  // 3. Fallback / supplement current price & strikethrough originalPrice from DOM
  const priceSelectors = [
    ...(platform === 'tiktok'
      ? ['[data-e2e="pdp-price"]', '[data-testid="pdp-price"]']
      : []),
    '.pqTWkA',
    '.IZPeQz.B67UQ0',
    '[data-testid="pdp-product-price"]',
    '.pdp-price_type_normal',
    '.product-price__current-price',
    '.product-detail .product-price .pro-price',
    '.product-price .pro-price',
    '.product_info_price_value-final',
    '.overview .prices .actual-price',
    '.pdp-price-online',
    '.product-detail-price .price-sale',
    '.cb-pbox:not([hidden]) .cb-pbox__now:not([hidden])',
    '.cb-pbox__now:not([hidden])',
    '.wrap-price .new-price',
    '.special-price .price:not(.related-products *):not(.product-item *):not(.product-card *):not(.product-box *):not(header *):not(footer *)',
    '.tpt---sale-price',
    '.box-price-present',
  ];
  if (!price) {
    for (const sel of priceSelectors) {
      const el = queryFirstActivePdpPriceNode(doc, sel);
      const rawText = safeReadProp(el, 'textContent');
      const textVal = typeof rawText === 'string' ? rawText : null;
      const parsed =
        platform === 'tiktok'
          ? parseTiktokVndPriceCandidate(textVal)
          : parseVndPriceText(textVal);
      if (parsed) {
        price = parsed;
        break;
      }
    }
  }

  // The live DOM price describes the selected variant, so it goes first; an
  // offer that does not name another variant is still better than no price.
  if (!price && matchedSkuJsonLd?.price) {
    price = matchedSkuJsonLd.price;
    priceFromJsonLd = true;
    if (originalPrice === null) originalPrice = matchedSkuJsonLd.originalPrice;
  }
  // An SSR list price arrives here unchecked when its SKU had no price.
  if (
    tiktokRehydration?.unpricedSkuMatch &&
    price !== null &&
    originalPrice !== null &&
    originalPrice <= price
  ) {
    originalPrice = null;
    originalFromDom = false;
  }

  const originalPriceSelectors = [
    ...(platform === 'tiktok'
      ? ['[data-e2e="pdp-origin-price"]', '[data-testid="pdp-origin-price"]']
      : []),
    '.Y3DvsN',
    '.ZA5sW5',
    '.pdp-price_type_deleted',
    '.product-price__original-price',
    '.product-detail .product-price .pro-price-del',
    '.product-price .pro-price-del',
    '.product_info_price_value-real',
    '.overview .old-product-price',
    '.pdp-price-old',
    '.product-detail-price .price-old',
    '.cb-pbox:not([hidden]) .cb-pbox__old:not([hidden])',
    '.cb-pbox__old:not([hidden])',
    '.wrap-price .old-price',
    '.product-price-regular:not(.related-products *):not(.product-item *):not(.product-card *):not(.product-box *):not(header *):not(footer *)',
    '.old-price .price:not(.related-products *):not(.product-item *):not(.product-card *):not(.product-box *):not(header *):not(footer *)',
    '.tpt---price-through',
    '.box-price-old',
    'del',
  ];
  if (!originalPrice) {
    for (const sel of originalPriceSelectors) {
      const el = queryFirstActivePdpPriceNode(doc, sel);
      const rawText = safeReadProp(el, 'textContent');
      const textVal = typeof rawText === 'string' ? rawText : null;
      const parsed =
        platform === 'tiktok'
          ? parseTiktokVndPriceCandidate(textVal)
          : parseVndPriceText(textVal);
      if (parsed && (!price || parsed > price)) {
        originalPrice = parsed;
        originalFromDom = true;
        break;
      }
    }
  }

  if (platform === 'tiktok') {
    if (ratingStar === null) {
      const ratingEl = safeCallMethod(
        doc,
        'querySelector',
        '[data-e2e="pdp-review-rating"]'
      );
      const rawRatingText = safeReadProp(ratingEl, 'textContent');
      if (
        typeof rawRatingText === 'string' &&
        rawRatingText.length <= MAX_RATING_STRING_LENGTH
      ) {
        const cleanedRating = stripLoneSurrogates(rawRatingText).trim();
        if (!/^[-\u2212\u2013\u2014\ufe63\uff0d]/u.test(cleanedRating)) {
          const numMatch = cleanedRating.match(/(\d+(?:[.,]\d+)?)/);
          if (numMatch?.[1]) {
            const parsedStar = parseTiktokStarRating(numMatch[1]);
            if (parsedStar !== null) {
              ratingStar = parsedStar;
            }
          }
        }
      }
    }
    if (ratingCount === null) {
      const countEl = safeCallMethod(
        doc,
        'querySelector',
        '[data-e2e="pdp-review-count"]'
      );
      const rawCountText = safeReadProp(countEl, 'textContent');
      if (typeof rawCountText === 'string') {
        const parsedCount = parseTiktokRatingCount(rawCountText);
        if (parsedCount !== null) {
          ratingCount = parsedCount;
        }
      }
    }
  }

  const selectedVariant =
    domSelectedVariant ?? tiktokRehydration?.selectedVariant ?? null;

  // 4. Stock and SKU from the selected variant's offer only, so they never
  // describe another variant; then TikTok rehydration, then page product meta.
  const offers = productOffers ?? [];
  const offer = pickVariantOffer(offers, selectedVariant);
  let stockState: ExtractedStockState | null = null;
  let stockQty: number | null = null;
  let stockFromJsonLd = false;
  let resolvedSkuId: string | null = null;

  if (tiktokRehydration?.multiSkuMatched === true) {
    stockState = tiktokRehydration.stockState;
    stockQty = tiktokRehydration.stockQty;
    resolvedSkuId = tiktokRehydration.skuId;
  } else if (tiktokRehydration?.multiSkuConflict === true) {
    // Unmatched DOM variant on a multi-SKU listing: never attribute lone JSON-LD stock/SKU to it
    stockState = null;
    stockQty = null;
    resolvedSkuId = null;
  } else if (tiktokRehydration?.singleSkuVariantMatched === true) {
    if (tiktokRehydration.stockState !== null) {
      stockState = tiktokRehydration.stockState;
      stockQty = tiktokRehydration.stockQty;
      stockFromJsonLd = false;
    } else {
      ({ stockState, stockQty } = stockOfOffer(offer));
      stockFromJsonLd = stockState !== null;
      if (!stockState && offers.length <= 1) {
        const meta = safeCallMethod(
          doc,
          'querySelector',
          'meta[property="product:availability"], meta[property="og:availability"]'
        );
        const metaOffer = {} as Record<string, unknown>;
        setOwnProperty(
          metaOffer,
          'availability',
          safeCallMethod(meta, 'getAttribute', 'content')
        );
        ({ stockState, stockQty } = stockOfOffer(metaOffer));
      }
    }
    const offerSku = offer ? safeGetOwn(offer, 'sku') : undefined;
    const jsonLdSku =
      offerSku ?? (offers.length <= 1 ? productSku : null) ?? null;
    resolvedSkuId =
      tiktokRehydration.skuId ??
      extractSkuId(platform, currentUrl, jsonLdSku) ??
      null;
  } else {
    ({ stockState, stockQty } = stockOfOffer(offer));
    stockFromJsonLd = stockState !== null;
    // Product-level stock sums every variant, so with several offers it counts
    // only when SSR resolved the SKU (same rule as the page meta below).
    const ssrSkuResolved =
      tiktokRehydration !== null &&
      (tiktokRehydration.skuId !== null ||
        tiktokRehydration.selectedVariant !== null);
    if (
      !stockState &&
      tiktokRehydration?.stockState &&
      (offers.length <= 1 || ssrSkuResolved)
    ) {
      stockState = tiktokRehydration.stockState;
      stockQty = tiktokRehydration.stockQty;
    }
    if (!stockState && offers.length <= 1) {
      const meta = safeCallMethod(
        doc,
        'querySelector',
        'meta[property="product:availability"], meta[property="og:availability"]'
      );
      const metaOffer = {} as Record<string, unknown>;
      setOwnProperty(
        metaOffer,
        'availability',
        safeCallMethod(meta, 'getAttribute', 'content')
      );
      ({ stockState, stockQty } = stockOfOffer(metaOffer));
    }
    const offerSku = offer ? safeGetOwn(offer, 'sku') : undefined;
    const jsonLdSku =
      offerSku ?? (offers.length <= 1 ? productSku : null) ?? null;
    resolvedSkuId =
      extractSkuId(platform, currentUrl, jsonLdSku) ??
      tiktokRehydration?.skuId ??
      null;
  }

  // Where the fields v1 carries came from: price, list price and stock.
  const sources = [
    price !== null ? priceFromJsonLd : null,
    originalPrice !== null ? !originalFromDom : null,
    stockState !== null ? stockFromJsonLd : null,
  ].filter((v): v is boolean => v !== null);
  const result = {} as ExtractedPageProductSignal;
  setOwnProperty(result, 'platform', platform);
  setOwnProperty(result, 'canonicalUrl', canonicalUrl);
  setOwnProperty(result, 'externalItemId', externalItemId);
  setOwnProperty(result, 'externalShopId', externalShopId);
  setOwnProperty(result, 'title', title);
  setOwnProperty(result, 'selectedVariant', selectedVariant);
  setOwnProperty(result, 'price', price);
  setOwnProperty(result, 'originalPrice', originalPrice);
  setOwnProperty(result, 'ratingStar', ratingStar);
  setOwnProperty(result, 'ratingCount', ratingCount);
  setOwnProperty(result, 'skuId', resolvedSkuId);
  setOwnProperty(result, 'stockState', stockState ?? 'unknown');
  setOwnProperty(result, 'stockQty', stockState ? stockQty : null);
  setOwnProperty(
    result,
    'extractorSource',
    sources.length > 0 && sources.every(Boolean)
      ? 'json_ld'
      : sources.some(Boolean)
        ? 'mixed'
        : 'dom'
  );
  return result;
}
