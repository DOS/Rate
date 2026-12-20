import { getCategoryFilterSchema } from './category-filters';

/**
 * Which messages each route sends to Client Components (DOS/Rate#736).
 * Server Components read the full catalog through getTranslations; the
 * client only gets what its components call useTranslations() on, so a page
 * does not ship strings it never shows.
 *
 * A pick is a namespace ("deals"), a nested key ("rate.nav") or the keys of
 * a namespace that start with a prefix ("compare.tray*").
 */
const PRICE_WATCH_BUTTON_PICKS = [
  'watchlist.btn*',
  'watchlist.editorTitle',
  'watchlist.closeAria',
  'watchlist.currentBestPrice',
  'watchlist.preset*',
  'watchlist.targetInputLabel',
  'watchlist.unwatchBtn',
  'watchlist.viewWatchlistLink',
  'watchlist.saveTargetBtn',
] as const;

// The only `merchants` keys a Client Component reads on a merchant profile:
// MerchantShareAuditButton (labels, share buttons, Markdown audit lines).
// The rest of the namespace (meta, directory and section copy) is read by
// Server Components, so the profile page does not ship it (DOS/Rate#2838).
const MERCHANT_PROFILE_PICKS = [
  'merchants.md*',
  'merchants.share*',
  'merchants.officialMallLabel',
  'merchants.standardShopLabel',
  'merchants.riskReviewLabel',
  'merchants.reviewRiskNoDataShort',
] as const;

const PRODUCT_DETAIL_PICKS = [
  'productDetail',
  // Sale-state labels of a size loaded on demand (DOS/Rate#1285).
  'saleState',
  'reviews',
  'analyzerCopy',
  'priceVerdict',
  'socialSignals.submit*',
  'socialSignals.cancel',
  'socialSignals.signInCta',
  // Only PriceWatchButton keys; keep /watchlist combo optimizer strings off product HTML (#1883).
  ...PRICE_WATCH_BUTTON_PICKS,
] as const;

// SEO meta, OpenGraph, hero jump-nav, and server-rendered competitor headings
// in `productDetail` are read solely by Server Components; omitting them from the
// hydrated client JSON trims ~340+ compressed bytes from every product page HTML (#2157).
const PRODUCT_DETAIL_SERVER_ONLY_PREFIXES = [
  'meta',
  'og',
  'jumpNav',
  'competitors',
] as const;

export const CLIENT_MESSAGE_SCOPES = {
  // Navbar, error boundary, compare tray and the quick compare / watch / price
  // signal controls that appear on most pages.
  shared: [
    'rate.nav',
    'rate.assistant',
    'errors.global',
    'compare.tray*',
    'compare.quickToggle*',
    'watchlist.quickToggle*',
    'deals.radarBadge*',
    // StarRating, used by server and client components (DOS/Rate#1528).
    'starRating',
  ],
  home: ['heroSearch', 'priceVerdict'],
  contact: ['staticPages.quarantine*', 'heroSearch', 'priceVerdict'],
  catalog: ['catalog.sidebar', 'catalog.toolbar', 'catalog.schemas'],
  productDetail: [...PRODUCT_DETAIL_PICKS],
  // Include paginated branch directory & organization track-record strings only on org detail pages.
  chainDetail: [...PRODUCT_DETAIL_PICKS, 'chainBranches', 'bankDetail'],
  bankDetail: [...PRODUCT_DETAIL_PICKS, 'chainBranches', 'bankDetail'],
  compare: ['compare'],
  deals: ['deals'],
  leaderboard: ['leaderboard'],
  inspect: [
    'inspect',
    'priceVerdict',
    'analyzerCopy',
    ...PRICE_WATCH_BUTTON_PICKS,
    'productDetail.offersUnavailable*',
    'productDetail.offersDiscontinued*',
  ],
  merchants: ['merchants'],
  merchantProfile: [...MERCHANT_PROFILE_PICKS, 'analyzerCopy', 'baitReport'],
  watchlist: ['watchlist'],
  rewards: ['rewards'],
  developers: ['developers'],
  auth: ['authPortal'],
  emailPreferences: ['emailPreferences'],
  emailUnsubscribed: ['emailUnsubscribed'],
  requests: ['requests'],
  reviewers: ['reviewers'],
} as const satisfies Record<string, readonly string[]>;

export type ClientMessageScope = keyof typeof CLIENT_MESSAGE_SCOPES;

type Messages = Record<string, unknown>;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const TRAILING_STAR_RE = /\*$/;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_MESSAGE_DEPTH = 16;
const MAX_ARRAY_ITEMS = 1_000;
const MAX_CATEGORY_SLUG_LEN = 128;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Messages {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) return true;
    return (
      Object.getPrototypeOf(proto) === Object.prototype &&
      !Object.hasOwn(proto, 'constructor')
    );
  } catch {
    return false;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnKeys(obj: Messages): string[] {
  try {
    return Object.keys(obj);
  } catch {
    return [];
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

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sanitizeMessageValue(
  value: unknown,
  depth = 0,
  seen: Set<object> = new Set()
): unknown {
  if (depth > MAX_MESSAGE_DEPTH) return undefined;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : undefined;
  }
  if (typeof value === 'boolean' || value === null) return value;
  if (safeIsArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const out: unknown[] = [];
    forEachOwnArrayItem(value, (item) => {
      const clean = sanitizeMessageValue(item, depth + 1, seen);
      if (clean !== undefined) {
        appendItem(out, clean);
        if (out.length >= MAX_ARRAY_ITEMS) return false;
      }
    });
    seen.delete(value);
    return out;
  }
  if (isPlainRecord(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const out: Messages = {};
    const keys = safeOwnKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (UNSAFE_KEYS.has(key)) continue;
      const prop = ownProp(value, key);
      if (prop === undefined) continue;
      const clean = sanitizeMessageValue(prop, depth + 1, seen);
      if (clean !== undefined) {
        setOwnProperty(out, key, clean);
      }
    }
    seen.delete(value);
    return out;
  }
  return undefined;
}

function mergePlainRecords(existing: Messages, incoming: Messages): Messages {
  const merged: Messages = {};
  const existingKeys = safeOwnKeys(existing);
  for (let i = 0; i < existingKeys.length; i += 1) {
    const key = existingKeys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    const val = ownProp(existing, key);
    if (val !== undefined) setOwnProperty(merged, key, val);
  }
  const incomingKeys = safeOwnKeys(incoming);
  for (let i = 0; i < incomingKeys.length; i += 1) {
    const key = incomingKeys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    const val = ownProp(incoming, key);
    if (val !== undefined) setOwnProperty(merged, key, val);
  }
  return merged;
}

function mergeInto(target: Messages, path: string[], value: unknown): void {
  if (path.length === 0) return;
  for (let i = 0; i < path.length; i += 1) {
    const seg = path[i];
    if (!seg || UNSAFE_KEYS.has(seg)) return;
  }
  let node = target;
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i]!;
    const current = ownProp(node, key);
    if (!isPlainRecord(current)) {
      const fresh: Messages = {};
      setOwnProperty(node, key, fresh);
      node = fresh;
    } else {
      node = current;
    }
  }
  const last = path[path.length - 1]!;
  const existing = ownProp(node, last);
  if (isPlainRecord(existing) && isPlainRecord(value)) {
    setOwnProperty(node, last, mergePlainRecords(existing, value));
  } else {
    setOwnProperty(node, last, value);
  }
}

function hasServerOnlyProductDetailPrefix(key: string): boolean {
  for (let i = 0; i < PRODUCT_DETAIL_SERVER_ONLY_PREFIXES.length; i += 1) {
    if (key.startsWith(PRODUCT_DETAIL_SERVER_ONLY_PREFIXES[i]!)) return true;
  }
  return false;
}

function resolvePath(root: Messages, path: string[]): unknown {
  let node: unknown = root;
  for (let i = 0; i < path.length; i += 1) {
    const key = path[i]!;
    if (!key || UNSAFE_KEYS.has(key) || !isPlainRecord(node)) {
      return undefined;
    }
    node = ownProp(node, key);
    if (node === undefined) return undefined;
  }
  return node;
}

/**
 * The category sidebar reads `catalog.schemas.<slug>` of the category it
 * shows, plus the shared directory names; the other categories' filter copy
 * (about 13 KB of Vietnamese) stays on the server (DOS/Rate#2838).
 */
function catalogSchemaPicks(categorySlug: string): string[] {
  const cleanSlug = sanitizeLoneSurrogates(
    categorySlug.length > MAX_CATEGORY_SLUG_LEN
      ? categorySlug.slice(0, MAX_CATEGORY_SLUG_LEN)
      : categorySlug
  )
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  const resolvedSlug = getCategoryFilterSchema(cleanSlug).categorySlug;
  const safeSlug =
    typeof resolvedSlug === 'string' && !UNSAFE_KEYS.has(resolvedSlug)
      ? resolvedSlug
      : 'smartphones';
  const picks: string[] = [];
  appendItem(picks, 'catalog.schemas.directory*');
  appendItem(picks, `catalog.schemas.${safeSlug}`);
  return picks;
}

/** The messages a scope needs on the client, always including `shared`. */
export function pickClientMessages(
  messages: Messages,
  scope: ClientMessageScope = 'shared',
  options: { categorySlug?: string } = {}
): Messages {
  if (!isPlainRecord(messages)) return {};
  const safeScope: ClientMessageScope =
    typeof scope === 'string' &&
    !UNSAFE_KEYS.has(scope) &&
    Object.hasOwn(CLIENT_MESSAGE_SCOPES, scope)
      ? (scope as ClientMessageScope)
      : 'shared';

  const rawCategorySlug = isPlainRecord(options)
    ? ownProp(options, 'categorySlug')
    : undefined;

  const picks = new Set<string>();
  const sharedPicks = CLIENT_MESSAGE_SCOPES.shared;
  for (let i = 0; i < sharedPicks.length; i += 1) {
    picks.add(sharedPicks[i]!);
  }
  const scopedPicks = CLIENT_MESSAGE_SCOPES[safeScope];
  if (safeScope === 'catalog' && typeof rawCategorySlug === 'string') {
    for (let i = 0; i < scopedPicks.length; i += 1) {
      const pick = scopedPicks[i]!;
      if (pick !== 'catalog.schemas') picks.add(pick);
    }
    const schemaPicks = catalogSchemaPicks(rawCategorySlug);
    for (let i = 0; i < schemaPicks.length; i += 1) {
      picks.add(schemaPicks[i]!);
    }
  } else {
    for (let i = 0; i < scopedPicks.length; i += 1) {
      picks.add(scopedPicks[i]!);
    }
  }

  const out: Messages = {};
  for (const pick of picks) {
    const path = pick.replace(TRAILING_STAR_RE, '').split('.');
    if (pick.endsWith('*')) {
      const prefix = path.pop() ?? '';
      const parent = resolvePath(messages, path);
      if (!isPlainRecord(parent)) continue;
      const subset: Messages = {};
      let count = 0;
      const keys = safeOwnKeys(parent);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!;
        if (UNSAFE_KEYS.has(key) || !key.startsWith(prefix)) continue;
        const prop = ownProp(parent, key);
        if (prop === undefined) continue;
        const clean = sanitizeMessageValue(prop);
        if (clean !== undefined) {
          setOwnProperty(subset, key, clean);
          count += 1;
        }
      }
      if (count > 0) mergeInto(out, path, subset);
    } else {
      const value = resolvePath(messages, path);
      if (value === undefined) continue;
      if (pick === 'productDetail' && isPlainRecord(value)) {
        const clientOnlyProductDetail: Messages = {};
        const keys = safeOwnKeys(value);
        for (let i = 0; i < keys.length; i += 1) {
          const key = keys[i]!;
          if (UNSAFE_KEYS.has(key) || hasServerOnlyProductDetailPrefix(key)) {
            continue;
          }
          const prop = ownProp(value, key);
          if (prop === undefined) continue;
          const clean = sanitizeMessageValue(prop);
          if (clean !== undefined) {
            setOwnProperty(clientOnlyProductDetail, key, clean);
          }
        }
        mergeInto(out, path, clientOnlyProductDetail);
      } else {
        const clean = sanitizeMessageValue(value);
        if (clean !== undefined) {
          mergeInto(out, path, clean);
        }
      }
    }
  }
  return out;
}
