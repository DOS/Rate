import { isNonNewListingTitle } from '@repo/shared-data/rules';
import {
  CANONICAL_CATEGORY_SLUGS,
  type CheckoutPriceTrapWarning,
  type ExtensionLookupData,
  type ExtractedCartLineItem,
  type ExtractedPageProductSignal,
  type SupportedEcommercePlatform,
} from '../types.js';
import {
  DEFAULT_API_BASE_URL,
  MAX_VALID_EXTENSION_VND_PRICE,
  encodeSurrogateSafeUriComponent,
  normalizeAllowedApiBaseUrl,
  roundHalfUpDecimal,
  sliceCodePoints,
  stripLoneSurrogates,
} from '../security-guards.js';
import {
  cleanExtractedProductTitle,
  extractIdsFromUrl,
  parseVndPriceText,
  sanitizeProductUrl,
} from './ecommerce-detector.js';
import { resolveExtensionMasterDisplayName } from '../i18n.js';

export const MAX_CART_LINE_ITEMS = 5;
export const CHECKOUT_MIN_SAVINGS_VND = 200_000;
export const CHECKOUT_MIN_SAVINGS_PCT = 5;
export const CHECKOUT_MIN_MARKUP_PCT = 15;
export const DEFAULT_CHECKOUT_CACHE_TTL_MS = 5 * 60_000;
export const DEFAULT_CHECKOUT_MAX_CONCURRENCY = 3;

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_OBJECT_KEYS.has(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveObjectProp(obj: unknown, propName: string): unknown {
  if (!obj || typeof obj !== 'object' || UNSAFE_OBJECT_KEYS.has(propName)) {
    return undefined;
  }
  try {
    let current: object | null = obj as object;
    let depth = 0;
    while (current && current !== Object.prototype && depth < 16) {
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

function resolveObjectMethod(
  obj: unknown,
  methodName: string
): ((...args: unknown[]) => unknown) | null {
  const fn = resolveObjectProp(obj, methodName);
  if (typeof fn !== 'function') return null;
  try {
    return Function.prototype.bind.call(fn, obj) as (
      ...args: unknown[]
    ) => unknown;
  } catch {
    return null;
  }
}

function ownArrayElements(raw: unknown, maxItems = 200): unknown[] {
  if (!safeIsArray(raw) || maxItems <= 0) return [];
  let rawLen = 0;
  try {
    rawLen =
      Number.isSafeInteger(raw.length) && raw.length >= 0 ? raw.length : 0;
  } catch {
    return [];
  }
  const limit = Math.min(rawLen, maxItems);
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(raw, i)) {
        out.push(raw[i]);
      }
    } catch {
      continue;
    }
  }
  return out;
}

function isSupportedCheckoutPlatform(
  value: unknown
): value is SupportedEcommercePlatform {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(ALLOWED_CHECKOUT_STORE_HOSTS, value)
  );
}

/**
 * Exact hosts where `manifest.json` `content_scripts` execute cart/checkout
 * checks across the 22 supported Vietnamese stores.
 *
 * Privacy contract (#1601): on `www.tiktok.com` the content script matches ONLY
 * product detail paths (`/view/product/*`, `/@*\/product/*`, `/shop/*pdp/*`) and
 * never runs on general browsing, cart, or checkout routes; only `shop.tiktok.com`
 * (and the other 21 platforms) are eligible for cart/checkout URL detection.
 */
const ALLOWED_CHECKOUT_STORE_HOSTS: Readonly<
  Record<SupportedEcommercePlatform, readonly string[]>
> = {
  shopee: ['shopee.vn'],
  lazada: ['lazada.vn', '.lazada.vn'],
  tiki: ['tiki.vn'],
  tiktok: ['shop.tiktok.com'],
  cellphones: ['cellphones.com.vn'],
  tgdd: ['thegioididong.com', '.thegioididong.com'],
  dienmayxanh: ['dienmayxanh.com', '.dienmayxanh.com'],
  topzone: ['topzone.vn', '.topzone.vn'],
  fptshop: ['fptshop.com.vn'],
  hoangha: ['hoanghamobile.com'],
  didongviet: ['didongviet.vn'],
  phongvu: ['phongvu.vn'],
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

const MULTI_SELLER_MARKETPLACES: ReadonlySet<SupportedEcommercePlatform> =
  new Set<SupportedEcommercePlatform>(['shopee', 'lazada', 'tiki', 'tiktok']);

const CHECKOUT_OR_CART_SEGMENTS = new Set([
  'cart',
  'carts',
  'gio-hang',
  'giohang',
  'shopping-cart',
  'checkout',
  'checkouts',
  'onepagecheckout',
  'thanh-toan',
  'thanhtoan',
  'basket',
  'order',
  'send-order',
  'dat-hang',
]);

const CHECKOUT_SUBPATH_PREFIXES = new Set([
  'vi',
  'en',
  'vn',
  'shop',
  'view',
  'store',
]);

const CHECKOUT_STEP_SEGMENTS = new Set([
  'cart',
  'carts',
  'gio-hang',
  'checkout',
  'payment',
  'thanh-toan',
  'shipping',
  'giao-hang',
  'delivery',
  'review',
  'index',
  'step1',
  'step2',
  'step-1',
  'step-2',
]);

const NON_CHECKOUT_SEGMENTS = new Set([
  'login',
  'register',
  'account',
  'tai-khoan',
  'taikhoan',
  'user',
  'dang-nhap',
  'dang-ky',
  'logout',
  'dang-xuat',
  'auth',
  'captcha',
  'challenge',
  'history',
  'lich-su',
  'tracking',
  'tra-cuu',
  'tra-cuu-don-hang',
  'kiem-tra-don-hang',
  'don-hang-cua-toi',
  'success',
  'thank-you',
  'thankyou',
  'complete',
  'completed',
  'hoan-tat',
  'thanh-cong',
  'confirmation',
]);

const STATIC_ASSET_EXT_REGEX =
  /\.(?:js|mjs|cjs|json|css|xml|txt|pdf|zip|rar|7z|png|jpe?g|webp|avif|svg|gif|ico|woff2?|ttf|eot|map|mp[34]|webm)$/i;

export function foldCheckoutAscii(input: string): string {
  if (typeof input !== 'string') return '';
  return stripLoneSurrogates(input)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]+/g, '')
    .replace(/\u0111/gi, 'd')
    .toLowerCase();
}

function matchesAllowedStoreHost(
  platform: SupportedEcommercePlatform,
  host: string
): boolean {
  if (!isSupportedCheckoutPlatform(platform) || typeof host !== 'string') {
    return false;
  }
  const lower = host.toLowerCase();
  return ALLOWED_CHECKOUT_STORE_HOSTS[platform].some((allowed) => {
    if (!allowed.startsWith('.')) return lower === allowed;
    if (lower === allowed.slice(1)) return true;
    if (!lower.endsWith(allowed)) return false;
    const prefix = lower.slice(0, lower.length - allowed.length + 1);
    return /^(?:[a-z0-9-]+\.)+$/.test(prefix);
  });
}

export function detectCheckoutPlatform(
  rawUrl: string
): SupportedEcommercePlatform | null {
  if (typeof rawUrl !== 'string' || rawUrl.length > 4096) return null;
  const cleaned = stripLoneSurrogates(rawUrl)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned || cleaned.length > 2048 || /\s/.test(cleaned)) return null;

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (
    resolveObjectProp(parsed, 'protocol') !== 'https:' ||
    resolveObjectProp(parsed, 'username') ||
    resolveObjectProp(parsed, 'password') ||
    (resolveObjectProp(parsed, 'port') !== '' &&
      resolveObjectProp(parsed, 'port') !== '443')
  ) {
    return null;
  }

  const rawHostname = resolveObjectProp(parsed, 'hostname');
  const host = typeof rawHostname === 'string' ? rawHostname.toLowerCase() : '';
  if (
    !host ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..')
  ) {
    return null;
  }

  let matchedPlatform: SupportedEcommercePlatform | null = null;
  for (const platform of Object.keys(
    ALLOWED_CHECKOUT_STORE_HOSTS
  ) as SupportedEcommercePlatform[]) {
    if (matchesAllowedStoreHost(platform, host)) {
      matchedPlatform = platform;
      break;
    }
  }
  if (!matchedPlatform) return null;

  const rawOrigin = resolveObjectProp(parsed, 'origin');
  const rawPathname = resolveObjectProp(parsed, 'pathname');
  const canonicalUrl = `${typeof rawOrigin === 'string' ? rawOrigin : ''}${typeof rawPathname === 'string' ? rawPathname : ''}`;
  const rawSegments = (typeof rawPathname === 'string' ? rawPathname : '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  if (
    rawSegments.length > 0 &&
    STATIC_ASSET_EXT_REGEX.test(rawSegments[rawSegments.length - 1]!)
  ) {
    return null;
  }

  const normalizedSegments = rawSegments.map((seg) =>
    foldCheckoutAscii(seg.replace(/\.(?:html?|aspx|php)$/i, ''))
  );
  for (const seg of normalizedSegments) {
    if (NON_CHECKOUT_SEGMENTS.has(seg)) {
      return null;
    }
  }

  // Never classify a valid marketplace PDP URL as a cart/checkout route.
  if (
    MULTI_SELLER_MARKETPLACES.has(matchedPlatform) &&
    extractIdsFromUrl(matchedPlatform, canonicalUrl).externalItemId
  ) {
    return null;
  }

  if (
    matchedPlatform === 'lazada' &&
    (host === 'cart.lazada.vn' || host === 'checkout.lazada.vn')
  ) {
    return matchedPlatform;
  }

  if (normalizedSegments.length === 0 || normalizedSegments.length > 2) {
    return null;
  }

  const first = normalizedSegments[0]!;
  if (normalizedSegments.length === 1) {
    return CHECKOUT_OR_CART_SEGMENTS.has(first) ? matchedPlatform : null;
  }

  const second = normalizedSegments[1]!;
  if (
    CHECKOUT_SUBPATH_PREFIXES.has(first) &&
    CHECKOUT_OR_CART_SEGMENTS.has(second)
  ) {
    return matchedPlatform;
  }
  if (
    CHECKOUT_OR_CART_SEGMENTS.has(first) &&
    CHECKOUT_STEP_SEGMENTS.has(second)
  ) {
    return matchedPlatform;
  }

  return null;
}

/**
 * Recognizes cart and checkout URLs across the 22 supported Vietnamese stores
 * where content scripts execute (`shop.tiktok.com` + the other 21 stores;
 * `www.tiktok.com` only injects on PDP paths per DOS/Rate#1601 and always
 * returns `false` here).
 */
export function isCheckoutOrCartUrl(rawUrl: string): boolean {
  return detectCheckoutPlatform(rawUrl) !== null;
}

const FORBIDDEN_CHECKOUT_TAGS = new Set([
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'OPTGROUP',
  'FORM',
  'BUTTON',
  'FIELDSET',
  'DATALIST',
  'OUTPUT',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'SVG',
  'CANVAS',
  'TEMPLATE',
  'HEADER',
  'FOOTER',
  'NAV',
  'ASIDE',
  'DIALOG',
]);

const STRIKETHROUGH_PRICE_TAGS = new Set(['DEL', 'S', 'STRIKE']);

const FORBIDDEN_ARIA_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'spinbutton',
  'form',
  'dialog',
  'alertdialog',
]);

const FORBIDDEN_ATTR_TOKENS = new Set([
  'address',
  'addresses',
  'recipient',
  'consignee',
  'receiver',
  'customer',
  'buyer',
  'fullname',
  'email',
  'mail',
  'phone',
  'telephone',
  'tel',
  'sdt',
  'sodienthoai',
  'diachi',
  'nguoinhan',
  'hoten',
  'cccd',
  'cmnd',
  'passport',
  'coupon',
  'coupons',
  'voucher',
  'vouchers',
  'promocode',
  'giftcard',
  'magiam',
  'magiamgia',
  'payment',
  'payments',
  'creditcard',
  'debitcard',
  'cardnumber',
  'cvv',
  'cvc',
  'iban',
  'swift',
  'momo',
  'zalopay',
  'vnpay',
  'vietqr',
  'applepay',
  'googlepay',
  'subtotal',
  'grandtotal',
  'upsell',
  'crosssell',
  'recommend',
  'recommended',
  'related',
]);

const FORBIDDEN_ATTR_SUBSTRINGS = [
  'dia-chi',
  'nguoi-nhan',
  'ho-ten',
  'so-dien-thoai',
  'khach-hang',
  'ma-giam',
  'promo-code',
  'discount-code',
  'gift-card',
  'pay-method',
  'payment-method',
  'credit-card',
  'debit-card',
  'card-number',
  'bank-transfer',
  'tra-gop',
  'hoa-don',
  'shipping-address',
  'delivery-address',
  'billing-address',
  'shipping-info',
  'delivery-info',
  'shipping-fee',
  'phi-van-chuyen',
  'order-summary',
  'cart-summary',
  'checkout-summary',
  'summary-total',
  'grand-total',
  'tam-tinh',
  'tong-cong',
  'tong-tien',
  'mua-kem',
  'goi-y',
  'cross-sell',
] as const;

const PRICE_EXCLUDE_TOKENS = new Set([
  'old',
  'original',
  'del',
  'deleted',
  'regular',
  'strike',
  'strikethrough',
  'before',
  'total',
  'subtotal',
  'summary',
  'shipping',
  'discount',
  'save',
  'saving',
  'giacu',
  'giagoc',
]);

const PRICE_EXCLUDE_SUBSTRINGS = [
  'line-through',
  'gia-cu',
  'gia-goc',
  'gia-niem-yet',
  'list-price',
  'compare-price',
  'was-price',
] as const;

const PROMO_ARIA_SUBSTRINGS = new Set(['tra-gop', 'mua-kem']);

const FORBIDDEN_DESCENDANT_SELECTOR =
  'input, textarea, select, option, form, button, [contenteditable]:not([contenteditable="false"]), [autocomplete]';

const FORBIDDEN_CLOSEST_SELECTOR =
  'input, textarea, select, option, form, button, [hidden], [aria-hidden="true"], [contenteditable]:not([contenteditable="false"]), [autocomplete], header, footer, nav, aside';

const MAX_SAFE_ATTR_CHARS = 2048;

type DomLikeElement = {
  nodeType?: number;
  tagName?: string;
  nodeName?: string;
  id?: string;
  className?: unknown;
  hidden?: boolean;
  isContentEditable?: boolean;
  textContent?: string | null;
  nodeValue?: string | null;
  parentElement?: DomLikeElement | null;
  childNodes?: ArrayLike<DomLikeElement>;
  children?: ArrayLike<DomLikeElement>;
  hasAttribute?: (name: string) => boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
  querySelector?: (selector: string) => DomLikeElement | null;
  querySelectorAll?: (selector: string) => ArrayLike<DomLikeElement>;
};

function getSafeAttr(el: DomLikeElement, name: string): string {
  const getAttribute = resolveObjectMethod(el, 'getAttribute');
  if (getAttribute) {
    try {
      const val = getAttribute(name);
      if (typeof val === 'string') {
        return sliceCodePoints(val, MAX_SAFE_ATTR_CHARS);
      }
    } catch {
      return '';
    }
  }
  if (name === 'id') {
    const idVal = resolveObjectProp(el, 'id');
    if (typeof idVal === 'string') {
      return sliceCodePoints(idVal, MAX_SAFE_ATTR_CHARS);
    }
  }
  if (name === 'class') {
    const classVal = resolveObjectProp(el, 'className');
    if (typeof classVal === 'string') {
      return sliceCodePoints(classVal, MAX_SAFE_ATTR_CHARS);
    }
  }
  return '';
}

function hasSafeAttr(el: DomLikeElement, name: string): boolean {
  const hasAttribute = resolveObjectMethod(el, 'hasAttribute');
  if (hasAttribute) {
    try {
      return Boolean(hasAttribute(name));
    } catch {
      return false;
    }
  }
  const getAttribute = resolveObjectMethod(el, 'getAttribute');
  if (getAttribute) {
    try {
      return getAttribute(name) !== null;
    } catch {
      return false;
    }
  }
  return false;
}

function normalizeAttrForTokenScan(raw: string): string {
  if (!raw) return '';
  // Preserve device compound words (`smartPhone`, `headPhone`, `cellPhone`, etc.)
  // before O(N) fixed-window camelCase splitting (`[a-z]{2}[A-Z]` keeps `iPhone`/`iPad` intact).
  const deviceSafe = sliceCodePoints(raw, MAX_SAFE_ATTR_CHARS).replace(
    /(?:smart|cell|head|ear|micro|mobile)phones?/gi,
    'deviceunit'
  );
  const decamelized = deviceSafe.replace(/([a-z]{2})([A-Z])/g, '$1-$2');
  return foldCheckoutAscii(decamelized).replace(/[^a-z0-9]+/g, '-');
}

function hasForbiddenPiiOrPaymentCue(
  rawAttrValue: string,
  options?: { allowPromoAriaCues?: boolean }
): boolean {
  if (!rawAttrValue) return false;
  const normalized = normalizeAttrForTokenScan(rawAttrValue);
  if (!normalized) return false;
  for (const sub of FORBIDDEN_ATTR_SUBSTRINGS) {
    if (options?.allowPromoAriaCues && PROMO_ARIA_SUBSTRINGS.has(sub)) {
      continue;
    }
    if (normalized.includes(sub)) return true;
  }
  const tokens = normalized.split('-').filter(Boolean);
  for (const tok of tokens) {
    if (FORBIDDEN_ATTR_TOKENS.has(tok)) return true;
  }
  return false;
}

function resolveUpperTag(el: DomLikeElement): string {
  const tagName = resolveObjectProp(el, 'tagName');
  const nodeName = resolveObjectProp(el, 'nodeName');
  const raw =
    typeof tagName === 'string'
      ? tagName
      : typeof nodeName === 'string'
        ? nodeName
        : '';
  return raw.trim().toUpperCase();
}

export function isForbiddenCheckoutNode(
  node: unknown,
  options?: { skipPriceExcludeTokens?: boolean }
): boolean {
  if (!node || typeof node !== 'object') return true;
  try {
    Object.getPrototypeOf(node);
  } catch {
    return true;
  }
  const safeOptions = isPlainRecord(options) ? options : null;
  const skipPriceExcludeTokens =
    safeOptions !== null &&
    ownProp(safeOptions, 'skipPriceExcludeTokens') === true;
  const el = node as DomLikeElement;
  const nodeType = resolveObjectProp(el, 'nodeType');
  const nodeName = resolveObjectProp(el, 'nodeName');
  if (nodeType === 3) return false;
  if (typeof nodeType === 'number' && nodeType !== 1) return true;
  if (
    typeof nodeName === 'string' &&
    nodeName.startsWith('#') &&
    nodeName !== '#text'
  ) {
    return true;
  }

  const tag = resolveUpperTag(el);
  if (tag && FORBIDDEN_CHECKOUT_TAGS.has(tag)) return true;
  if (skipPriceExcludeTokens && tag && STRIKETHROUGH_PRICE_TAGS.has(tag)) {
    return true;
  }

  if (resolveObjectProp(el, 'hidden') === true || hasSafeAttr(el, 'hidden')) {
    return true;
  }
  if (getSafeAttr(el, 'aria-hidden').trim().toLowerCase() === 'true') {
    return true;
  }

  if (resolveObjectProp(el, 'isContentEditable') === true) return true;
  if (hasSafeAttr(el, 'contenteditable')) {
    const ce = getSafeAttr(el, 'contenteditable').trim().toLowerCase();
    if (ce !== 'false') return true;
  }

  if (hasSafeAttr(el, 'autocomplete')) return true;

  const role = getSafeAttr(el, 'role').trim().toLowerCase();
  if (role) {
    for (const token of role.split(/\s+/)) {
      if (FORBIDDEN_ARIA_ROLES.has(token)) return true;
    }
  }

  for (const attrName of [
    'id',
    'class',
    'name',
    'data-testid',
    'data-section',
    'aria-label',
  ]) {
    const val = getSafeAttr(el, attrName);
    if (!val) continue;
    if (
      hasForbiddenPiiOrPaymentCue(val, {
        allowPromoAriaCues: attrName === 'aria-label',
      })
    ) {
      return true;
    }
    if (skipPriceExcludeTokens) {
      const normalized = normalizeAttrForTokenScan(val);
      if (PRICE_EXCLUDE_SUBSTRINGS.some((sub) => normalized.includes(sub))) {
        return true;
      }
      const tokens = normalized.split('-').filter(Boolean);
      if (tokens.some((tok) => PRICE_EXCLUDE_TOKENS.has(tok))) {
        return true;
      }
    }
  }

  return false;
}

function isForbiddenCheckoutSubtree(node: unknown): boolean {
  if (!node || typeof node !== 'object') return true;
  const el = node as DomLikeElement;
  if (isForbiddenCheckoutNode(el)) return true;
  const closest = resolveObjectMethod(el, 'closest');
  if (closest) {
    try {
      if (closest(FORBIDDEN_CLOSEST_SELECTOR)) return true;
    } catch {
      // Continue with explicit ancestor walk when mock closest does not parse full selector
    }
  }
  let ancestor = resolveObjectProp(el, 'parentElement') ?? null;
  let depth = 0;
  while (ancestor && typeof ancestor === 'object' && depth < 64) {
    if (isForbiddenCheckoutNode(ancestor)) return true;
    ancestor = resolveObjectProp(ancestor, 'parentElement') ?? null;
    depth += 1;
  }
  if (ancestor) return true;
  return false;
}

function toSafeElementList(
  rawList: unknown,
  maxItems = 1000
): DomLikeElement[] {
  if (!rawList || typeof rawList !== 'object' || maxItems <= 0) return [];
  if (safeIsArray(rawList)) {
    let rawLen = 0;
    try {
      rawLen =
        Number.isSafeInteger(rawList.length) && rawList.length >= 0
          ? rawList.length
          : 0;
    } catch {
      return [];
    }
    const limit = Math.min(rawLen, maxItems);
    const out: DomLikeElement[] = [];
    for (let i = 0; i < limit; i += 1) {
      let item: unknown;
      try {
        if (!Object.prototype.hasOwnProperty.call(rawList, i)) continue;
        item = rawList[i];
      } catch {
        continue;
      }
      if (item && typeof item === 'object') {
        out.push(item as DomLikeElement);
      }
    }
    return out;
  }
  const rawLen = resolveObjectProp(rawList, 'length');
  if (
    typeof rawLen !== 'number' ||
    !Number.isSafeInteger(rawLen) ||
    rawLen <= 0
  ) {
    return [];
  }
  const limit = Math.min(rawLen, maxItems);
  const itemMethod = resolveObjectMethod(rawList, 'item');
  const out: DomLikeElement[] = [];
  for (let i = 0; i < limit; i += 1) {
    let entry: unknown;
    try {
      if (Object.prototype.hasOwnProperty.call(rawList, i)) {
        entry = (rawList as ArrayLike<unknown>)[i];
      } else if (itemMethod) {
        entry = itemMethod(i);
      }
    } catch {
      entry = undefined;
    }
    if (entry && typeof entry === 'object') {
      out.push(entry as DomLikeElement);
    }
  }
  return out;
}

function readSafeNodeText(
  root: DomLikeElement,
  options?: { skipPriceExcludeTokens?: boolean }
): string {
  if (isForbiddenCheckoutSubtree(root)) return '';
  if (
    options?.skipPriceExcludeTokens &&
    isForbiddenCheckoutNode(root, { skipPriceExcludeTokens: true })
  ) {
    return '';
  }

  let visited = 0;
  const maxVisited = 200;
  const chunks: string[] = [];

  const walk = (node: DomLikeElement, depth: number): void => {
    if (visited >= maxVisited || depth > 12) return;
    visited += 1;

    const nodeType = resolveObjectProp(node, 'nodeType');
    const nodeName = resolveObjectProp(node, 'nodeName');
    const tagName = resolveObjectProp(node, 'tagName');
    const nodeValue = resolveObjectProp(node, 'nodeValue');
    const textContent = resolveObjectProp(node, 'textContent');

    if (typeof nodeType === 'number' && nodeType !== 1 && nodeType !== 3) {
      return;
    }
    if (
      typeof nodeName === 'string' &&
      nodeName.startsWith('#') &&
      nodeName !== '#text'
    ) {
      return;
    }

    const isTextNode =
      nodeType === 3 ||
      (!tagName && !nodeName && typeof nodeValue === 'string');
    if (isTextNode) {
      const raw = nodeValue ?? textContent ?? '';
      if (typeof raw === 'string' && raw) chunks.push(raw);
      return;
    }

    if (isForbiddenCheckoutNode(node, options)) return;

    const childNodes = toSafeElementList(resolveObjectProp(node, 'childNodes'));
    if (childNodes.length > 0) {
      for (const child of childNodes) {
        walk(child, depth + 1);
      }
      return;
    }

    const children = toSafeElementList(resolveObjectProp(node, 'children'));
    if (children.length > 0) {
      for (const child of children) {
        walk(child, depth + 1);
      }
      return;
    }

    // Leaf element (or lightweight test mock without childNodes): guard against
    // any hidden/form/input descendants before reading textContent.
    const querySelector = resolveObjectMethod(node, 'querySelector');
    if (querySelector) {
      try {
        if (querySelector(FORBIDDEN_DESCENDANT_SELECTOR)) return;
      } catch {
        // Ignore selector errors on minimal test mocks
      }
    }
    if (typeof textContent === 'string' && textContent) {
      chunks.push(textContent);
    }
  };

  walk(root, 0);
  return stripLoneSurrogates(chunks.join(' '))
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Linear O(N) payment card / bank account detector:
 * - Flags contiguous digit runs of 14..19 digits (sparing 13-digit EAN-13 barcodes
 *   and <= 10-digit model/SKU codes), OR
 * - Flags 3..5 space/hyphen-separated digit groups of 3..6 digits each whose
 *   combined digit count is 13..19 (catches `4111 1111 1111 9999` and
 *   `3782-822463-10005` while sparing `Dell Inspiron 15 3520 71027003`).
 */
function hasCardLikeDigitSequence(text: string): boolean {
  let contiguousDigits = 0;
  const groups: number[] = [];
  let currentGroup = 0;
  let sepCount = 0;

  const checkWindow = (grpList: readonly number[]): boolean => {
    for (let start = 0; start < grpList.length; start += 1) {
      let sum = 0;
      for (let end = start; end < grpList.length && end - start < 5; end += 1) {
        sum += grpList[end]!;
        const count = end - start + 1;
        if (count >= 3 && sum >= 13 && sum <= 19) {
          return true;
        }
      }
    }
    return false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      contiguousDigits += 1;
      if (contiguousDigits >= 14 && contiguousDigits <= 19) {
        const nextCode = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
        if (nextCode < 48 || nextCode > 57) return true;
      }
      currentGroup += 1;
      sepCount = 0;
    } else if (
      currentGroup > 0 &&
      (code === 32 || code === 45) &&
      sepCount < 2
    ) {
      if (currentGroup >= 3 && currentGroup <= 6) {
        groups.push(currentGroup);
        if (checkWindow(groups)) return true;
      } else {
        groups.length = 0;
      }
      currentGroup = 0;
      contiguousDigits = 0;
      sepCount += 1;
    } else if (
      (code === 32 || code === 45) &&
      groups.length > 0 &&
      sepCount < 2
    ) {
      sepCount += 1;
      contiguousDigits = 0;
    } else {
      if (currentGroup >= 3 && currentGroup <= 6) {
        groups.push(currentGroup);
        if (checkWindow(groups)) return true;
      }
      groups.length = 0;
      currentGroup = 0;
      contiguousDigits = 0;
      sepCount = 0;
    }
  }

  if (currentGroup >= 3 && currentGroup <= 6) {
    groups.push(currentGroup);
    if (checkWindow(groups)) return true;
  }
  return false;
}

const VN_PHONE_IN_TEXT_REGEX =
  /(?:^|[^\p{L}\p{N}])(?:\(\s*\+84\s*\)[\s.-]{0,2}0?[235789]|\+84[\s.-]{0,2}0?[235789]|0[235789])[\s.-]{0,2}(?:\d[\s.-]{0,2}){7,8}\d(?![\p{L}\p{N}])/u;

const TRAILING_EMAIL_PUNCTUATION = new Set([
  '(',
  ')',
  '<',
  '>',
  '[',
  ']',
  '{',
  '}',
  '"',
  "'",
  ',',
  ';',
  ':',
  '.',
  '!',
  '?',
]);

/** Linear O(n) helper trimming trailing email-wrapper punctuation without regex backtracking. */
export function trimTrailingEmailPunctuation(value: string): string {
  if (typeof value !== 'string') return '';
  let end = value.length;
  while (end > 0 && TRAILING_EMAIL_PUNCTUATION.has(value[end - 1]!)) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function looksLikePiiText(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const bounded = sliceCodePoints(stripLoneSurrogates(raw), 500);
  // Email address check: scan every '@' occurrence, strip surrounding punctuation,
  // and require an alphabetic TLD so CPU specs like `i5-1235U@4.4GHz` are spared.
  let atIdx = bounded.indexOf('@');
  while (atIdx !== -1) {
    if (atIdx > 0 && atIdx < bounded.length - 3) {
      const rawLeft = bounded.slice(0, atIdx).split(/\s+/).pop() ?? '';
      const left = rawLeft
        .replace(/^[()<>[\]{}"',;:]+/, '')
        .replace(/^(?:e-?mail|mail):/i, '');
      const rawRight = bounded.slice(atIdx + 1).split(/\s+/)[0] ?? '';
      const right = trimTrailingEmailPunctuation(rawRight);
      if (
        left.length >= 1 &&
        left.length <= 64 &&
        right.length >= 4 &&
        right.length <= 253 &&
        /^[a-z0-9._+-]+$/i.test(left) &&
        /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}$/i.test(right)
      ) {
        return true;
      }
    }
    atIdx = bounded.indexOf('@', atIdx + 1);
  }

  // Card/account digit run check (O(N), zero regex backtracking).
  if (hasCardLikeDigitSequence(bounded)) return true;

  // Vietnamese mobile/landline phone pattern (`0912 345 678`, `(+84) 912.345.678`).
  if (VN_PHONE_IN_TEXT_REGEX.test(bounded)) {
    return true;
  }
  return false;
}

const GENERIC_CART_LABELS = new Set([
  'cart',
  'shopping cart',
  'checkout',
  'gio hang',
  'thanh toan',
  'dat hang',
  'san pham',
  'don gia',
  'so luong',
  'thanh tien',
  'xoa',
  'remove',
  'delete',
]);

const CART_LINE_ITEM_SELECTORS = [
  '[data-rate-cart-item]',
  '[data-testid*="cart-item"]',
  '[data-testid*="checkout-item"]',
  '[data-sqe="item"]',
  '.cart-item',
  '.cart__item',
  '.cart-product-item',
  '.cart-item-row',
  '.checkout-item',
  '.checkout-product-item',
  '.order-item',
  '.basket-item',
  '.line-item',
  '.shop-cart-item',
  '.item-cart',
  '.product-cart-item',
  'tr.cart_item',
] as const;

const CART_ITEM_TITLE_SELECTORS = [
  '[data-rate-item-title]',
  '[data-testid*="item-name"]',
  '[data-testid*="product-name"]',
  '[data-testid*="item-title"]',
  '.cart-item-name',
  '.cart-item__name',
  '.cart-product-name',
  '.checkout-item-name',
  '.product-name',
  '.item-name',
  '.item-title',
  '.product-title',
  'h2',
  'h3',
  'h4',
] as const;

const CART_ITEM_PRICE_SELECTORS = [
  '[data-rate-unit-price]',
  '[data-testid*="unit-price"]',
  '[data-testid*="item-price"]',
  '[data-testid*="product-price"]',
  '.unit-price',
  '.cart-item-price',
  '.cart-item__price',
  '.checkout-item-price',
  '.item-price',
  '.product-price',
  '.current-price',
  '.sale-price',
  '.new-price',
  '.price',
] as const;

function querySafeSubElements(
  container: DomLikeElement,
  selector: string
): DomLikeElement[] {
  const querySelectorAll = resolveObjectMethod(container, 'querySelectorAll');
  if (querySelectorAll) {
    try {
      const list = querySelectorAll(selector);
      return toSafeElementList(list);
    } catch {
      return [];
    }
  }
  const querySelector = resolveObjectMethod(container, 'querySelector');
  if (querySelector) {
    try {
      const single = querySelector(selector);
      return single && typeof single === 'object'
        ? [single as DomLikeElement]
        : [];
    } catch {
      return [];
    }
  }
  return [];
}

function resolveCartItemProductLink(
  itemEl: DomLikeElement,
  pagePlatform: SupportedEcommercePlatform,
  pageOrigin: string
): { productUrl: string | null; anchorTitle: string } {
  const anchors = querySafeSubElements(itemEl, 'a[href]');
  let fallbackUrl: string | null = null;
  let fallbackTitle = '';

  for (const anchor of anchors.slice(0, 12)) {
    if (isForbiddenCheckoutSubtree(anchor)) continue;
    const rawHref = stripLoneSurrogates(getSafeAttr(anchor, 'href'))
      .replace(/\p{Cc}+/gu, '')
      .trim();
    if (!rawHref || rawHref.startsWith('#') || /^javascript:/i.test(rawHref)) {
      continue;
    }
    let resolvedHref: string;
    try {
      resolvedHref = new URL(rawHref, pageOrigin).href;
    } catch {
      continue;
    }
    const sanitized = sanitizeProductUrl(resolvedHref);
    if (!sanitized) continue;
    if (isCheckoutOrCartUrl(sanitized)) continue;

    let samePlatform = false;
    try {
      const host = new URL(sanitized).hostname.toLowerCase();
      samePlatform =
        matchesAllowedStoreHost(pagePlatform, host) ||
        (pagePlatform === 'tiktok' && host === 'www.tiktok.com');
    } catch {
      samePlatform = false;
    }
    if (!samePlatform) continue;

    const anchorText = cleanExtractedProductTitle(readSafeNodeText(anchor));
    const hasItemId = Boolean(
      extractIdsFromUrl(pagePlatform, sanitized).externalItemId
    );
    if (hasItemId) {
      return { productUrl: sanitized, anchorTitle: anchorText };
    }
    if (!fallbackUrl) {
      fallbackUrl = sanitized;
      fallbackTitle = anchorText;
    }
  }

  return { productUrl: fallbackUrl, anchorTitle: fallbackTitle };
}

function isAcceptableCartTitle(rawTitle: string): string | null {
  const cleaned = sliceCodePoints(cleanExtractedProductTitle(rawTitle), 300);
  if (!cleaned || cleaned.length < 4) return null;
  if (!/\p{L}/u.test(cleaned)) return null;
  if (looksLikePiiText(cleaned)) return null;
  const folded = foldCheckoutAscii(cleaned).replace(/\s+/g, ' ').trim();
  if (GENERIC_CART_LABELS.has(folded)) return null;
  return cleaned;
}

/**
 * Privacy-first read-only extraction of up to 5 distinct cart line items on
 * supported cart/checkout pages.
 *
 * Strictly skips `<input>`, `<textarea>`, `<select>`, `form`, `[contenteditable]`,
 * `[autocomplete]`, address, phone, email, coupon, and payment DOM subtrees,
 * never reads `.value`, and performs zero DOM mutations.
 */
export function extractCartLineItems(
  doc: Document,
  pageUrl: string
): ExtractedCartLineItem[] {
  if (!doc || typeof doc !== 'object' || typeof pageUrl !== 'string') return [];
  const pagePlatform = detectCheckoutPlatform(pageUrl);
  if (!pagePlatform) return [];

  let pageOrigin: string;
  try {
    const cleanedPageUrl = stripLoneSurrogates(pageUrl)
      .replace(/\p{Cc}+/gu, '')
      .trim();
    const parsedPage = new URL(cleanedPageUrl);
    const rawOrigin = resolveObjectProp(parsedPage, 'origin');
    if (typeof rawOrigin !== 'string' || !rawOrigin) return [];
    pageOrigin = rawOrigin;
  } catch {
    return [];
  }

  const docLike = doc as unknown as DomLikeElement;
  const candidateRows: DomLikeElement[] = [];
  const seenRowRefs = new Set<DomLikeElement>();

  for (const selector of CART_LINE_ITEM_SELECTORS) {
    const matched = querySafeSubElements(docLike, selector);
    for (const node of matched) {
      if (candidateRows.length >= 40) break;
      if (!node || seenRowRefs.has(node)) continue;
      if (isForbiddenCheckoutSubtree(node)) continue;
      seenRowRefs.add(node);
      candidateRows.push(node);
    }
    if (candidateRows.length >= 40) break;
  }

  if (candidateRows.length === 0) return [];

  // Prefer leaf cart rows when an outer wrapper and inner row both matched.
  const leafRows = candidateRows.filter((row) => {
    for (const other of candidateRows) {
      if (other === row) continue;
      let parent = resolveObjectProp(other, 'parentElement') ?? null;
      let depth = 0;
      while (parent && typeof parent === 'object' && depth < 16) {
        if (parent === row) return false;
        parent = resolveObjectProp(parent, 'parentElement') ?? null;
        depth += 1;
      }
    }
    return true;
  });

  const items: ExtractedCartLineItem[] = [];
  const seenItemKeys = new Set<string>();

  for (const row of leafRows) {
    if (items.length >= MAX_CART_LINE_ITEMS) break;
    if (isForbiddenCheckoutSubtree(row)) continue;

    const { productUrl, anchorTitle } = resolveCartItemProductLink(
      row,
      pagePlatform,
      pageOrigin
    );

    let resolvedTitle: string | null = isAcceptableCartTitle(anchorTitle);
    if (!resolvedTitle) {
      for (const titleSel of CART_ITEM_TITLE_SELECTORS) {
        const titleNodes = querySafeSubElements(row, titleSel);
        for (const titleNode of titleNodes.slice(0, 6)) {
          const candidate = isAcceptableCartTitle(readSafeNodeText(titleNode));
          if (candidate) {
            resolvedTitle = candidate;
            break;
          }
        }
        if (resolvedTitle) break;
      }
    }
    if (!resolvedTitle) continue;

    let resolvedPrice: number | null = null;
    for (const priceSel of CART_ITEM_PRICE_SELECTORS) {
      const priceNodes = querySafeSubElements(row, priceSel);
      for (const priceNode of priceNodes.slice(0, 8)) {
        const priceText = readSafeNodeText(priceNode, {
          skipPriceExcludeTokens: true,
        });
        const parsed = parseVndPriceText(priceText);
        if (
          parsed &&
          parsed >= 10_000 &&
          parsed <= MAX_VALID_EXTENSION_VND_PRICE
        ) {
          resolvedPrice = parsed;
          break;
        }
      }
      if (resolvedPrice !== null) break;
    }
    if (resolvedPrice === null) continue;

    const dedupeKey = productUrl
      ? `url:${productUrl.toLowerCase()}`
      : `title:${foldCheckoutAscii(resolvedTitle).replace(/\s+/g, ' ')}`;
    if (seenItemKeys.has(dedupeKey)) continue;
    seenItemKeys.add(dedupeKey);

    items.push({
      title: resolvedTitle,
      productUrl,
      unitPriceVnd: resolvedPrice,
    });
  }

  return items;
}

export function sanitizeCartLineItems(
  rawItems: unknown,
  pageUrl: string
): ExtractedCartLineItem[] {
  if (typeof pageUrl !== 'string') return [];
  const pagePlatform = detectCheckoutPlatform(pageUrl);
  if (!pagePlatform || !safeIsArray(rawItems)) return [];

  let rawLen = 0;
  try {
    rawLen =
      Number.isSafeInteger(rawItems.length) && rawItems.length >= 0
        ? rawItems.length
        : 0;
  } catch {
    return [];
  }

  const sanitized: ExtractedCartLineItem[] = [];
  const seenKeys = new Set<string>();
  const scanLimit = Math.min(rawLen, 500);

  for (let i = 0; i < scanLimit; i += 1) {
    if (sanitized.length >= MAX_CART_LINE_ITEMS) break;
    let raw: unknown;
    try {
      if (!Object.prototype.hasOwnProperty.call(rawItems, i)) continue;
      raw = rawItems[i];
    } catch {
      continue;
    }
    if (!isPlainRecord(raw)) continue;

    const rawTitle = ownProp(raw, 'title');
    if (typeof rawTitle !== 'string') continue;
    const cleanTitle = isAcceptableCartTitle(rawTitle);
    if (!cleanTitle) continue;

    const rawPrice = ownProp(raw, 'unitPriceVnd');
    if (
      typeof rawPrice !== 'number' ||
      !Number.isFinite(rawPrice) ||
      Math.round(rawPrice) < 10_000 ||
      Math.round(rawPrice) > MAX_VALID_EXTENSION_VND_PRICE
    ) {
      continue;
    }
    const unitPriceVnd = Math.round(rawPrice);

    let productUrl: string | null = null;
    const rawProductUrl = ownProp(raw, 'productUrl');
    if (typeof rawProductUrl === 'string' && rawProductUrl.trim()) {
      const cleanedUrl = sanitizeProductUrl(rawProductUrl);
      if (cleanedUrl && !isCheckoutOrCartUrl(cleanedUrl)) {
        try {
          const parsed = new URL(cleanedUrl);
          const rawHost = resolveObjectProp(parsed, 'hostname');
          const rawProto = resolveObjectProp(parsed, 'protocol');
          const host = typeof rawHost === 'string' ? rawHost.toLowerCase() : '';
          if (
            rawProto === 'https:' &&
            host &&
            (matchesAllowedStoreHost(pagePlatform, host) ||
              (pagePlatform === 'tiktok' && host === 'www.tiktok.com'))
          ) {
            productUrl = cleanedUrl;
          }
        } catch {
          productUrl = null;
        }
      }
    }

    const dedupeKey = productUrl
      ? `url:${productUrl.toLowerCase()}`
      : `title:${foldCheckoutAscii(cleanTitle).replace(/\s+/g, ' ')}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    sanitized.push({
      title: cleanTitle,
      productUrl,
      unitPriceVnd,
    });
  }

  return sanitized;
}

export function buildCartItemsSignature(
  pageUrl: string,
  items: readonly ExtractedCartLineItem[]
): string {
  const cleanPage =
    typeof pageUrl === 'string' ? (sanitizeProductUrl(pageUrl) ?? '') : '';
  const rows: Array<[string, string, number]> = [];
  if (safeIsArray(items)) {
    let rawLen = 0;
    try {
      rawLen =
        Number.isSafeInteger(items.length) && items.length >= 0
          ? items.length
          : 0;
    } catch {
      rawLen = 0;
    }
    const scanLimit = Math.min(rawLen, 100);
    for (let i = 0; i < scanLimit; i += 1) {
      if (rows.length >= MAX_CART_LINE_ITEMS) break;
      let raw: unknown;
      try {
        if (!Object.prototype.hasOwnProperty.call(items, i)) continue;
        raw = items[i];
      } catch {
        continue;
      }
      if (!isPlainRecord(raw)) continue;
      const rawUrl = ownProp(raw, 'productUrl');
      const rawTitle = ownProp(raw, 'title');
      const rawPrice = ownProp(raw, 'unitPriceVnd');
      if (
        typeof rawTitle !== 'string' ||
        typeof rawPrice !== 'number' ||
        !Number.isFinite(rawPrice) ||
        rawPrice < 0 ||
        rawPrice > MAX_VALID_EXTENSION_VND_PRICE
      ) {
        continue;
      }
      const normalizedPrice = rawPrice === 0 ? 0 : rawPrice;
      const cleanTitle = sliceCodePoints(
        stripLoneSurrogates(rawTitle)
          .replace(/\p{Cc}+/gu, ' ')
          .trim(),
        300
      );
      const cleanUrl =
        typeof rawUrl === 'string' && rawUrl
          ? (sanitizeProductUrl(rawUrl) ?? '')
          : '';
      rows.push([cleanUrl, cleanTitle, normalizedPrice]);
    }
  }
  return JSON.stringify([cleanPage, rows]);
}

/**
 * Strict URL guard for checkout warning comparison links rendered inside the
 * host store's Shadow DOM: permits ONLY `https://rate.vn` and `https://www.rate.vn`
 * (or the configured localhost dev origin when `allowConfiguredApiBase` is true).
 */
export function sanitizeRateComparisonUrl(
  rawUrl: unknown,
  options?: { apiBaseUrl?: string; strictProdHttpsOnly?: boolean }
): string {
  const fallback = 'https://rate.vn';
  const safeOptions = isPlainRecord(options) ? options : null;
  const strictProdHttpsOnly =
    safeOptions !== null &&
    ownProp(safeOptions, 'strictProdHttpsOnly') === true;
  const rawApiBaseUrl = safeOptions
    ? ownProp(safeOptions, 'apiBaseUrl')
    : undefined;
  const configuredBase = strictProdHttpsOnly
    ? fallback
    : normalizeAllowedApiBaseUrl(
        typeof rawApiBaseUrl === 'string' ? rawApiBaseUrl : DEFAULT_API_BASE_URL
      );

  if (typeof rawUrl !== 'string') return fallback;
  const trimmed = stripLoneSurrogates(rawUrl)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    /\s/.test(trimmed) ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\')
  ) {
    return fallback;
  }

  try {
    const parsed = trimmed.startsWith('/')
      ? new URL(trimmed, configuredBase)
      : new URL(trimmed);
    if (
      resolveObjectProp(parsed, 'username') ||
      resolveObjectProp(parsed, 'password')
    ) {
      return fallback;
    }
    const rawHost = resolveObjectProp(parsed, 'hostname');
    const host = typeof rawHost === 'string' ? rawHost.toLowerCase() : '';
    const proto = resolveObjectProp(parsed, 'protocol');
    const port = resolveObjectProp(parsed, 'port');
    const href = resolveObjectProp(parsed, 'href');
    const origin = resolveObjectProp(parsed, 'origin');
    const isRateProdHttps =
      proto === 'https:' &&
      port === '' &&
      (host === 'rate.vn' || host === 'www.rate.vn');
    if (isRateProdHttps && typeof href === 'string') {
      return href;
    }
    if (
      !strictProdHttpsOnly &&
      typeof origin === 'string' &&
      origin.toLowerCase() === configuredBase.toLowerCase() &&
      typeof href === 'string'
    ) {
      return href;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

const ALLOWED_COMPARISON_CATEGORIES = new Set<string>(CANONICAL_CATEGORY_SLUGS);

function resolveComparisonPageUrl(
  lookupRecord: Record<string, unknown>
): string {
  const rawCategory = ownProp(lookupRecord, 'categorySlug');
  const trimmedCategory =
    typeof rawCategory === 'string'
      ? stripLoneSurrogates(rawCategory).trim()
      : '';
  const category = ALLOWED_COMPARISON_CATEGORIES.has(trimmedCategory)
    ? trimmedCategory
    : 'smartphones';
  const rawMaster = ownProp(lookupRecord, 'masterProduct');
  const safeMaster = isPlainRecord(rawMaster) ? rawMaster : null;
  const rawSlug = safeMaster ? ownProp(safeMaster, 'slug') : undefined;
  const slug =
    typeof rawSlug === 'string'
      ? stripLoneSurrogates(rawSlug)
          .replace(/\p{Cc}+/gu, '')
          .trim()
      : '';
  const rawDetailUrl = ownProp(lookupRecord, 'productDetailUrl');
  const rawCompareUrl = ownProp(lookupRecord, 'compareUrl');
  const detailUrl = typeof rawDetailUrl === 'string' ? rawDetailUrl : '';
  const compareUrl = typeof rawCompareUrl === 'string' ? rawCompareUrl : '';
  const candidatePath =
    detailUrl ||
    (slug ? `/${category}/${encodeSurrogateSafeUriComponent(slug)}` : null) ||
    compareUrl ||
    '/';
  return sanitizeRateComparisonUrl(candidatePath, {
    strictProdHttpsOnly: true,
  });
}

function collectVerifiedOfficialOffers(
  lookupRecord: Record<string, unknown>
): Record<string, unknown>[] {
  const seen = new Set<string>();
  const combined = [
    ...ownArrayElements(ownProp(lookupRecord, 'allOffers')),
    ...ownArrayElements(ownProp(lookupRecord, 'topCheaperOffers')),
  ];
  const out: Record<string, unknown>[] = [];
  for (const off of combined) {
    if (!isPlainRecord(off)) continue;
    if (ownProp(off, 'availability') !== 'in_stock') continue;
    if (ownProp(off, 'implausiblyLow')) continue;
    if (
      ownProp(off, 'isNonNew') === true ||
      isNonNewListingTitle(ownProp(off, 'title'))
    ) {
      continue;
    }
    const rawMerchant = ownProp(off, 'merchant');
    if (
      !isPlainRecord(rawMerchant) ||
      ownProp(rawMerchant, 'is_official') !== true
    ) {
      continue;
    }
    const rawPrice = ownProp(off, 'price_current');
    if (
      typeof rawPrice !== 'number' ||
      !Number.isFinite(rawPrice) ||
      Math.round(rawPrice) < 10_000 ||
      Math.round(rawPrice) > MAX_VALID_EXTENSION_VND_PRICE
    ) {
      continue;
    }
    const rawId = ownProp(off, 'id');
    const rawPlatform = ownProp(off, 'platform');
    const rawUrl = ownProp(off, 'url');
    const idKey =
      typeof rawId === 'string' && rawId.trim()
        ? rawId.trim()
        : `${typeof rawPlatform === 'string' ? rawPlatform : ''}:${typeof rawUrl === 'string' ? rawUrl : ''}:${Math.round(rawPrice)}`;
    if (seen.has(idKey)) continue;
    seen.add(idKey);
    out.push(off);
  }
  return out.sort(
    (a, b) =>
      (ownProp(a, 'price_current') as number) -
      (ownProp(b, 'price_current') as number)
  );
}

/**
 * Evaluates a single cart item against a read-only `rate.vn` lookup response.
 * Emits a warning ONLY when:
 * 1. A verified `in_stock` official offer on `rate.vn` is cheaper by
 *    `>= 5%` AND `>= 200,000 VND`, OR
 * 2. The cart unit price exceeds the verified `rate.vn` reference/median price
 *    by `>= 15%`.
 */
export function evaluateCheckoutItemTrap(
  rawItem: ExtractedCartLineItem,
  rawLookup: ExtensionLookupData | null | undefined,
  options?: {
    currentPlatform?: SupportedEcommercePlatform | null;
    apiBaseUrl?: string;
  }
): CheckoutPriceTrapWarning | null {
  if (!isPlainRecord(rawItem) || !isPlainRecord(rawLookup)) return null;
  if (ownProp(rawLookup, 'isAccessoryOrPart')) return null;
  const matchStatus = ownProp(rawLookup, 'matchStatus');
  if (matchStatus !== 'exact_listing' && matchStatus !== 'canonical_model') {
    return null;
  }
  const rawAssessment = ownProp(rawLookup, 'priceAssessment');
  const safeAssessment = isPlainRecord(rawAssessment) ? rawAssessment : null;
  if (
    safeAssessment &&
    ownProp(safeAssessment, 'verdict') === 'accessory_skip'
  ) {
    return null;
  }

  const rawItemTitle = ownProp(rawItem, 'title');
  if (typeof rawItemTitle !== 'string') return null;
  const rawCartPrice = ownProp(rawItem, 'unitPriceVnd');
  if (typeof rawCartPrice !== 'number' || !Number.isFinite(rawCartPrice)) {
    return null;
  }
  const cartPrice = Math.round(rawCartPrice);
  if (cartPrice < 10_000 || cartPrice > MAX_VALID_EXTENSION_VND_PRICE) {
    return null;
  }

  const comparisonUrl = resolveComparisonPageUrl(rawLookup);
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawCurrentPlatform = safeOptions
    ? ownProp(safeOptions, 'currentPlatform')
    : undefined;
  const currentPlatform = isSupportedCheckoutPlatform(rawCurrentPlatform)
    ? rawCurrentPlatform
    : null;
  const rawItemUrl = ownProp(rawItem, 'productUrl');
  const itemCleanUrl =
    typeof rawItemUrl === 'string' && rawItemUrl
      ? (sanitizeProductUrl(rawItemUrl)?.toLowerCase() ?? null)
      : null;

  const officialOffers = collectVerifiedOfficialOffers(rawLookup);
  const cheaperOfficial = officialOffers.find((off) => {
    const rawOffPlatform = ownProp(off, 'platform');
    const offPlatform =
      typeof rawOffPlatform === 'string'
        ? rawOffPlatform.trim().toLowerCase()
        : '';
    if (
      currentPlatform &&
      !MULTI_SELLER_MARKETPLACES.has(currentPlatform) &&
      offPlatform === currentPlatform
    ) {
      return false;
    }
    const rawOffUrl = ownProp(off, 'url');
    if (itemCleanUrl && typeof rawOffUrl === 'string') {
      const offCleanUrl = sanitizeProductUrl(rawOffUrl)?.toLowerCase() ?? null;
      if (offCleanUrl && offCleanUrl === itemCleanUrl) {
        return false;
      }
    }
    const offerPrice = Math.round(ownProp(off, 'price_current') as number);
    const savingsVnd = cartPrice - offerPrice;
    return (
      savingsVnd >= CHECKOUT_MIN_SAVINGS_VND &&
      savingsVnd * 100 >= cartPrice * CHECKOUT_MIN_SAVINGS_PCT
    );
  });

  const rawMaster = ownProp(rawLookup, 'masterProduct');
  const safeMasterRecord = isPlainRecord(rawMaster) ? rawMaster : null;
  const rawMasterName = safeMasterRecord
    ? ownProp(safeMasterRecord, 'name')
    : undefined;
  const rawMasterDisplayName = safeMasterRecord
    ? ownProp(safeMasterRecord, 'display_name')
    : undefined;
  const lookup = {
    masterProduct: safeMasterRecord
      ? {
          name: typeof rawMasterName === 'string' ? rawMasterName : null,
          display_name:
            typeof rawMasterDisplayName === 'string'
              ? rawMasterDisplayName
              : null,
        }
      : null,
  };

  const safeFallbackTitle = sliceCodePoints(
    stripLoneSurrogates(rawItemTitle)
      .replace(/\p{Cc}+/gu, ' ')
      .trim(),
    200
  );
  const displayTitle =
    sliceCodePoints(
      stripLoneSurrogates(
        resolveExtensionMasterDisplayName(lookup.masterProduct) ||
          safeFallbackTitle
      )
        .replace(/\p{Cc}+/gu, ' ')
        .trim(),
      200
    ) || safeFallbackTitle;

  if (cheaperOfficial) {
    const offerPrice = Math.round(
      ownProp(cheaperOfficial, 'price_current') as number
    );
    const savingsVnd = cartPrice - offerPrice;
    const savingsPct = roundHalfUpDecimal((savingsVnd / cartPrice) * 100, 1);
    const rawMerchant = ownProp(cheaperOfficial, 'merchant');
    const rawMerchantName = isPlainRecord(rawMerchant)
      ? ownProp(rawMerchant, 'name')
      : undefined;
    const rawPlatform = ownProp(cheaperOfficial, 'platform');
    const merchantName = sliceCodePoints(
      stripLoneSurrogates(
        typeof rawMerchantName === 'string' ? rawMerchantName : ''
      ).trim(),
      120
    );
    const platformLabel = sliceCodePoints(
      stripLoneSurrogates(typeof rawPlatform === 'string' ? rawPlatform : '')
        .trim()
        .toUpperCase(),
      40
    );
    return {
      reason: 'cheaper_official',
      itemTitle: displayTitle,
      cartUnitPriceVnd: cartPrice,
      referencePriceVnd: offerPrice,
      savingsVnd,
      savingsPct,
      markupPct: 0,
      cheaperMerchantName: merchantName || platformLabel || 'Rate',
      cheaperPlatform: platformLabel || null,
      comparisonUrl,
    };
  }

  const rawMedian = safeAssessment
    ? ownProp(safeAssessment, 'marketMedianPrice')
    : undefined;
  if (
    typeof rawMedian === 'number' &&
    Number.isFinite(rawMedian) &&
    Math.round(rawMedian) >= 10_000 &&
    Math.round(rawMedian) <= MAX_VALID_EXTENSION_VND_PRICE
  ) {
    const medianPrice = Math.round(rawMedian);
    const excessVnd = cartPrice - medianPrice;
    if (
      excessVnd > 0 &&
      excessVnd * 100 >= medianPrice * CHECKOUT_MIN_MARKUP_PCT
    ) {
      const markupPct = roundHalfUpDecimal((excessVnd / medianPrice) * 100, 1);
      return {
        reason: 'markup_trap',
        itemTitle: displayTitle,
        cartUnitPriceVnd: cartPrice,
        referencePriceVnd: medianPrice,
        savingsVnd: excessVnd,
        savingsPct: 0,
        markupPct,
        cheaperMerchantName: null,
        cheaperPlatform: null,
        comparisonUrl,
      };
    }
  }

  return null;
}

export function buildCartItemLookupSignal(
  platform: SupportedEcommercePlatform,
  item: ExtractedCartLineItem
): ExtractedPageProductSignal {
  const validPlatform = isSupportedCheckoutPlatform(platform) ? platform : null;
  const safeItem = isPlainRecord(item) ? item : null;
  const rawUrl = safeItem ? ownProp(safeItem, 'productUrl') : undefined;
  const rawTitle = safeItem ? ownProp(safeItem, 'title') : undefined;
  const rawPrice = safeItem ? ownProp(safeItem, 'unitPriceVnd') : undefined;
  const canonicalUrl =
    typeof rawUrl === 'string' ? (sanitizeProductUrl(rawUrl) ?? '') : '';
  const ids =
    canonicalUrl && validPlatform
      ? extractIdsFromUrl(validPlatform, canonicalUrl)
      : { externalItemId: null, externalShopId: null };
  const safeTitle =
    typeof rawTitle === 'string'
      ? sliceCodePoints(
          stripLoneSurrogates(rawTitle)
            .replace(/\p{Cc}+/gu, ' ')
            .trim(),
          500
        )
      : '';
  const safePrice =
    typeof rawPrice === 'number' &&
    Number.isFinite(rawPrice) &&
    rawPrice > 0 &&
    rawPrice <= MAX_VALID_EXTENSION_VND_PRICE
      ? Math.round(rawPrice)
      : null;
  return {
    platform: validPlatform ?? 'shopee',
    canonicalUrl,
    externalItemId: ids.externalItemId,
    externalShopId: ids.externalShopId,
    title: safeTitle,
    selectedVariant: null,
    price: safePrice,
    originalPrice: null,
    ratingStar: null,
    ratingCount: null,
  };
}

export function buildCartLookupCacheKey(
  apiBaseUrl: string,
  platform: SupportedEcommercePlatform,
  item: ExtractedCartLineItem
): string {
  const safeBase = normalizeAllowedApiBaseUrl(
    typeof apiBaseUrl === 'string' ? apiBaseUrl : DEFAULT_API_BASE_URL
  ).toLowerCase();
  const validPlatform = isSupportedCheckoutPlatform(platform) ? platform : null;
  const safeItem = isPlainRecord(item) ? item : null;
  const rawUrl = safeItem ? ownProp(safeItem, 'productUrl') : undefined;
  const rawTitle = safeItem ? ownProp(safeItem, 'title') : undefined;
  const canonicalUrl =
    typeof rawUrl === 'string'
      ? (sanitizeProductUrl(rawUrl)?.toLowerCase() ?? '')
      : '';
  const ids =
    canonicalUrl && validPlatform
      ? extractIdsFromUrl(validPlatform, canonicalUrl)
      : { externalItemId: null, externalShopId: null };
  const normalizedTitle =
    typeof rawTitle === 'string'
      ? foldCheckoutAscii(
          sliceCodePoints(
            stripLoneSurrogates(rawTitle).replace(/\p{Cc}+/gu, ' '),
            500
          )
        )
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  return JSON.stringify([
    safeBase,
    validPlatform ?? '',
    ids.externalItemId ?? '',
    canonicalUrl,
    normalizedTitle,
  ]);
}

export interface CheckoutLookupCoordinatorOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxConcurrency?: number;
  now?: () => number;
}

/**
 * In-memory TTL cache + bounded concurrency semaphore (`<= 3` parallel lookups)
 * for cart/checkout read-only lookups in the MV3 service worker.
 */
export class CheckoutLookupCoordinator {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxConcurrency: number;
  private readonly now: () => number;
  private readonly cache = new Map<
    string,
    { expiresAt: number; data: ExtensionLookupData | null }
  >();
  private readonly inFlight = new Map<
    string,
    Promise<{ ok: boolean; data: ExtensionLookupData | null }>
  >();
  private activeCount = 0;
  private generation = 0;
  private readonly waitQueue: Array<() => void> = [];

  constructor(options: CheckoutLookupCoordinatorOptions = {}) {
    const safeOptions = isPlainRecord(options) ? options : null;
    const rawTtl = safeOptions ? ownProp(safeOptions, 'ttlMs') : undefined;
    const rawMaxEntries = safeOptions
      ? ownProp(safeOptions, 'maxEntries')
      : undefined;
    const rawMaxConcurrency = safeOptions
      ? ownProp(safeOptions, 'maxConcurrency')
      : undefined;
    const rawNow = safeOptions ? ownProp(safeOptions, 'now') : undefined;

    const validTtl =
      typeof rawTtl === 'number' &&
      Number.isFinite(rawTtl) &&
      Number.isSafeInteger(Math.trunc(rawTtl)) &&
      rawTtl > 0
        ? Math.trunc(rawTtl)
        : DEFAULT_CHECKOUT_CACHE_TTL_MS;
    const validMaxEntries =
      typeof rawMaxEntries === 'number' &&
      Number.isFinite(rawMaxEntries) &&
      Number.isSafeInteger(Math.trunc(rawMaxEntries)) &&
      rawMaxEntries > 0
        ? Math.trunc(rawMaxEntries)
        : 100;
    const validMaxConcurrency =
      typeof rawMaxConcurrency === 'number' &&
      Number.isFinite(rawMaxConcurrency) &&
      Number.isSafeInteger(Math.trunc(rawMaxConcurrency)) &&
      rawMaxConcurrency > 0
        ? Math.trunc(rawMaxConcurrency)
        : DEFAULT_CHECKOUT_MAX_CONCURRENCY;

    this.ttlMs = Math.max(1_000, validTtl);
    this.maxEntries = Math.max(10, validMaxEntries);
    this.maxConcurrency = Math.max(1, Math.min(5, validMaxConcurrency));
    this.now =
      typeof rawNow === 'function'
        ? (rawNow as () => number)
        : () => Date.now();
  }

  get size(): number {
    return this.cache.size;
  }

  clear(): void {
    this.generation += 1;
    this.cache.clear();
    this.inFlight.clear();
  }

  private safeNow(): number {
    try {
      const value = this.now();
      if (typeof value === 'number' && Number.isFinite(value)) {
        return value === 0 ? 0 : value;
      }
    } catch {
      // Fall back to Date.now() if custom clock throws
    }
    return Date.now();
  }

  private acquireSlot(): Promise<void> {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waitQueue.push(() => {
        this.activeCount += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) next();
  }

  private setCache(key: string, data: ExtensionLookupData | null): void {
    const nowMs = this.safeNow();
    for (const [k, entry] of this.cache) {
      if (entry.expiresAt <= nowMs) {
        this.cache.delete(k);
      }
    }
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    while (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, {
      expiresAt: nowMs + this.ttlMs,
      data,
    });
  }

  async lookupItem(
    key: string,
    fetcher: () => Promise<{ ok: boolean; data: ExtensionLookupData | null }>
  ): Promise<{
    ok: boolean;
    data: ExtensionLookupData | null;
    cached: boolean;
  }> {
    const normalizedKey =
      typeof key === 'string'
        ? sliceCodePoints(
            stripLoneSurrogates(key).replace(/\p{Cc}+/gu, ''),
            512
          )
        : '';
    if (typeof fetcher !== 'function') {
      return { ok: false, data: null, cached: false };
    }

    const nowMs = this.safeNow();
    const hit = this.cache.get(normalizedKey);
    if (hit) {
      if (hit.expiresAt > nowMs) {
        return { ok: true, data: hit.data, cached: true };
      }
      this.cache.delete(normalizedKey);
    }

    const pending = this.inFlight.get(normalizedKey);
    if (pending) {
      const res = await pending;
      return { ...res, cached: true };
    }

    const gen = this.generation;
    const selfRef: {
      promise: Promise<{
        ok: boolean;
        data: ExtensionLookupData | null;
      }> | null;
    } = { promise: null };
    const runPromise = (async () => {
      await this.acquireSlot();
      try {
        const rawOutcome = await fetcher();
        const ok =
          isPlainRecord(rawOutcome) && ownProp(rawOutcome, 'ok') === true;
        const rawData = isPlainRecord(rawOutcome)
          ? ownProp(rawOutcome, 'data')
          : undefined;
        const data =
          ok && isPlainRecord(rawData)
            ? (rawData as unknown as ExtensionLookupData)
            : null;
        if (ok && gen === this.generation) {
          this.setCache(normalizedKey, data);
        }
        return { ok, data };
      } finally {
        this.releaseSlot();
        if (this.inFlight.get(normalizedKey) === selfRef.promise) {
          this.inFlight.delete(normalizedKey);
        }
      }
    })();

    selfRef.promise = runPromise;
    this.inFlight.set(normalizedKey, runPromise);
    const res = await runPromise;
    return { ...res, cached: false };
  }
}
