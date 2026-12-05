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
  merchantProfile: [...MERCHANT_PROFILE_PICKS, 'analyzerCopy'],
  watchlist: ['watchlist'],
  developers: ['developers'],
  auth: ['authPortal'],
} as const satisfies Record<string, readonly string[]>;

export type ClientMessageScope = keyof typeof CLIENT_MESSAGE_SCOPES;

type Messages = Record<string, unknown>;

const UNSAFE_MESSAGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const isRecord = (value: unknown): value is Messages =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function mergeInto(target: Messages, path: string[], value: unknown) {
  if (path.length === 0 || path.some((k) => !k || UNSAFE_MESSAGE_KEYS.has(k))) {
    return;
  }
  let node = target;
  for (const key of path.slice(0, -1)) {
    if (!Object.hasOwn(node, key) || !isRecord(node[key])) node[key] = {};
    node = node[key] as Messages;
  }
  const last = path[path.length - 1]!;
  node[last] =
    Object.hasOwn(node, last) && isRecord(node[last]) && isRecord(value)
      ? { ...node[last], ...value }
      : value;
}

/**
 * The category sidebar reads `catalog.schemas.<slug>` of the category it
 * shows, plus the shared directory names; the other categories' filter copy
 * (about 13 KB of Vietnamese) stays on the server (DOS/Rate#2838).
 */
function catalogSchemaPicks(categorySlug: string): string[] {
  const slug = getCategoryFilterSchema(categorySlug).categorySlug;
  return ['catalog.schemas.directory*', `catalog.schemas.${slug}`];
}

/** The messages a scope needs on the client, always including `shared`. */
export function pickClientMessages(
  messages: Messages,
  scope: ClientMessageScope = 'shared',
  options: { categorySlug?: string } = {}
): Messages {
  if (!isRecord(messages)) return {};
  const safeScope: ClientMessageScope = Object.hasOwn(
    CLIENT_MESSAGE_SCOPES,
    scope
  )
    ? scope
    : 'shared';
  const scoped: string[] = [...CLIENT_MESSAGE_SCOPES[safeScope]];
  const picks = new Set<string>([
    ...CLIENT_MESSAGE_SCOPES.shared,
    ...(safeScope === 'catalog' && typeof options.categorySlug === 'string'
      ? scoped
          .filter((pick) => pick !== 'catalog.schemas')
          .concat(catalogSchemaPicks(options.categorySlug))
      : scoped),
  ]);
  const out: Messages = {};
  for (const pick of picks) {
    const path = pick.replace(/\*$/, '').split('.');
    if (pick.endsWith('*')) {
      const prefix = path.pop()!;
      const parent = path.reduce<unknown>(
        (node, key) =>
          isRecord(node) &&
          !UNSAFE_MESSAGE_KEYS.has(key) &&
          Object.hasOwn(node, key)
            ? node[key]
            : undefined,
        messages
      );
      if (!isRecord(parent)) continue;
      const subset = Object.fromEntries(
        Object.entries(parent).filter(
          ([key]) => !UNSAFE_MESSAGE_KEYS.has(key) && key.startsWith(prefix)
        )
      );
      if (Object.keys(subset).length > 0) mergeInto(out, path, subset);
    } else {
      const value = path.reduce<unknown>(
        (node, key) =>
          isRecord(node) &&
          !UNSAFE_MESSAGE_KEYS.has(key) &&
          Object.hasOwn(node, key)
            ? node[key]
            : undefined,
        messages
      );
      if (value !== undefined) {
        if (pick === 'productDetail' && isRecord(value)) {
          const clientOnlyProductDetail = Object.fromEntries(
            Object.entries(value).filter(
              ([key]) =>
                !UNSAFE_MESSAGE_KEYS.has(key) &&
                !PRODUCT_DETAIL_SERVER_ONLY_PREFIXES.some((prefix) =>
                  key.startsWith(prefix)
                )
            )
          );
          mergeInto(out, path, clientOnlyProductDetail);
        } else {
          mergeInto(out, path, value);
        }
      }
    }
  }
  return out;
}
