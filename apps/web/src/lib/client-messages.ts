import { getCategoryFilterSchema } from './category-filters';
import {
  appendItem,
  isPlainOrDelegatedRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from './client-guards';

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

const MAX_MESSAGE_DEPTH = 16;
const MAX_ARRAY_ITEMS = 1_000;
const MAX_CATEGORY_SLUG_LEN = 128;

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainOrDelegatedRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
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
  if (isPlainOrDelegatedRecord(value)) {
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
    if (!isPlainOrDelegatedRecord(current)) {
      const fresh: Messages = {};
      setOwnProperty(node, key, fresh);
      node = fresh;
    } else {
      node = current;
    }
  }
  const last = path[path.length - 1]!;
  const existing = ownProp(node, last);
  if (isPlainOrDelegatedRecord(existing) && isPlainOrDelegatedRecord(value)) {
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
    if (!key || UNSAFE_KEYS.has(key) || !isPlainOrDelegatedRecord(node)) {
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
  if (!isPlainOrDelegatedRecord(messages)) return {};
  const safeScope: ClientMessageScope =
    typeof scope === 'string' &&
    !UNSAFE_KEYS.has(scope) &&
    Object.hasOwn(CLIENT_MESSAGE_SCOPES, scope)
      ? (scope as ClientMessageScope)
      : 'shared';

  const rawCategorySlug = isPlainOrDelegatedRecord(options)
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
      if (!isPlainOrDelegatedRecord(parent)) continue;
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
      if (pick === 'productDetail' && isPlainOrDelegatedRecord(value)) {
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

// Verified server-only or unused keys in `deals` that are never read by any
// Client Component on `/deals` (`DealFinderWorkspace`, `DealFinderSsrFacade`,
// `deals-export.ts`, `LiveCouponsSection`, `LiveCouponsSsrFacade`)
// (DOS/Rate#4765, DOS/Rate#4804).
export const DEALS_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'metaTitle',
  'metaDescription',
  'pageEyebrow',
  'pageTitle',
  'pageSubtitle',
  'breadcrumbAriaLabel',
  'leaderboardBtn',
  'inspectBtn',
  'couponsJumpBtn',
  'filterBadge',
  'radarBannerBadge',
  'radarScannedSummary',
  'genuineDealsHeader',
  'medianPriceLabel',
  'medianPriceLabelCurrency',
  'fakeTrapsHeader',
  'claimedOrigLabel',
  'fakeMarkupBadge',
  'spreadLeadersHeader',
  'costPerStarSub',
]);

// Verified server-only or unused keys in `leaderboard` (`generateMetadata`,
// hero shell, and Server Component `ProductLeaderboardBadges.tsx`) that are
// never read by `LeaderboardExplorer`, `LeaderboardHubShell`, or
// `LeaderboardHubSsrFacade` (DOS/Rate#4765, DOS/Rate#4804).
export const LEADERBOARD_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'metaTitle',
  'metaDescription',
  'kicker',
  'title',
  'subtitle',
  'home',
  'breadcrumb',
  'breadcrumbAriaLabel',
  'compareCta',
  'inspectCta',
  'statProducts',
  'statCategories',
  'statCriteria',
  'statZeroBias',
  'standingLabel',
  'catSmartphones',
  'catTablets',
  'catLaptops',
  'catSmartwatches',
  'catEarbuds',
  'catTvs',
  'catAirConditioners',
  'catRefrigerators',
  'catWashingMachines',
  'catAirPurifiers',
  'catBankSavings',
  'catInternetTelecom',
  'catSupplements',
  'catCosmetics',
  'catMotherBaby',
  'catRestaurants',
  'catCafes',
  'catHotels',
  'catHomestays',
  'catDentalClinics',
  'catGymsFitness',
  'catSpasAesthetics',
  'catEnglishCenters',
  'catCreditCards',
  'catMonitors',
  'catCameras',
  'catVpsHosting',
  'catRealEstateProjects',
  'catRealEstateDevelopers',
  'catRealEstateContractors',
  'catPropertyManagement',
  'catChains',
  'catBanks',
  'catBankBranches',
  'catHostingProviders',
  'catTelecomProviders',
  'catHospitalsClinics',
  'catSchools',
  'badgeCombined',
  'badgeUser',
  'badgeExpert',
  'badgeScreen',
  'badgePerformance',
  'badgeCamera',
  'badgeBattery',
  'badgeValue',
  'shortDisplay',
  'shortPerf',
  'shortBattery',
  'shortValue',
  'shortCamera',
  'shortAnc',
  'expertUnrated',
  'userUnrated',
  'automatedBenchmarkUnrated',
]);

// Exact 11 `VerdictCopyKey` keys read by `discountVerdictCopy()` inside
// `HeroSearchInspector` / `HeroInspectPanel`. The remaining 25 `priceVerdict.o*`
// keys belong solely to EU Omnibus 30-day audit surfaces (PDP and `/inspect`)
// and stay off `/contact-us` RSC Flight payloads (DOS/Rate#4804).
export const HERO_PRICE_VERDICT_KEYS: ReadonlySet<string> = new Set([
  'labelFake',
  'labelSuspicious',
  'labelGenuine',
  'labelHistoricLow',
  'labelNormal',
  'explainFake',
  'explainSuspicious',
  'explainGenuine',
  'explainHistoricLow',
  'explainNormal',
  'explainNormalAboveMedian',
]);

// Verified server-only SEO metadata keys in `reviewers` read solely by
// `generateMetadata` in `app/[locale]/reviewers/[slug]/page.tsx` and never
// read by `ReviewerProfileClient` (DOS/Rate#4804).
export const REVIEWERS_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'metaFallbackTitle',
  'metaMemberTitle',
  'metaMemberDescription',
  'metaExpertTitle',
  'metaExpertDescription',
  'metaExpertDescriptionNoDomain',
  'metaAutomatedBenchmarkTitle',
  'metaAutomatedBenchmarkDescription',
]);

// Verified server-only or unused keys in `watchlist` that are never read by
// any Client Component anywhere in the app (DOS/Rate#4814).
export const WATCHLIST_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'metaTitle',
  'metaDescription',
  'noImg',
]);

// Keys in `watchlist` read solely by `PriceWatchButton` and `PriceWatchPopover`
// (mounted on PDP and `/inspect` via `PRICE_WATCH_BUTTON_PICKS`, never mounted
// on `/watchlist`). Note: `targetInputLabel` is intentionally kept because
// `WatchlistWorkspace.tsx` reads `t('targetInputLabel')` directly
// (DOS/Rate#4814).
export const WATCHLIST_POPOVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'btnTitle',
  'btnWatching',
  'btnWatchingCurrency',
  'btnWatch',
  'editorTitle',
  'closeAria',
  'currentBestPrice',
  'preset5Pct',
  'preset10Pct',
  'unwatchBtn',
  'viewWatchlistLink',
  'saveTargetBtn',
]);

// Combined omit set for the `/watchlist` route delta (`WatchlistWorkspace`,
// `WatchlistComboOptimizer`, `ShoppingIntentPanel`, `LazyWatchlistWorkspace`).
// Shared `quickToggle*` keys are already subtracted from the root provider
// (DOS/Rate#4814).
export const WATCHLIST_ROUTE_OMIT_KEYS: ReadonlySet<string> = new Set([
  ...WATCHLIST_SERVER_ONLY_KEYS,
  ...WATCHLIST_POPOVER_ONLY_KEYS,
]);

// Verified server-only SEO metadata keys in `rewards` read solely by
// `app/[locale]/rewards/page.tsx` and never read by `RewardsHubClient`.
// All dynamic template keys (`quests.items.*`, `quests.frequency.*`,
// `tiers.*`, `ledger.types.*`, `spend.items.*`) are preserved (DOS/Rate#4814).
export const REWARDS_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'metaTitle',
  'metaDescription',
]);

// Verified server-only SEO metadata keys in `requests` read solely by
// `app/[locale]/requests/page.tsx` and never read by `ReviewRequestsClient`
// (DOS/Rate#4814).
export const REQUESTS_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'metaTitle',
  'metaDescription',
]);

// Verified server-only SEO/Suspense fallback keys (read solely by auth route
// pages) and unused keys (`signInBtnLabel`, `signOutBtnLabel`) in `authPortal`
// never read by `RateAuthPortal` (DOS/Rate#4814).
export const AUTH_PORTAL_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'metaLoginTitle',
  'metaRegisterTitle',
  'metaForgotTitle',
  'metaOtpTitle',
  'loadingFallback',
  'signInBtnLabel',
  'signOutBtnLabel',
]);

// Verified server-only SEO metadata keys in `emailPreferences` read solely by
// `app/[locale]/email/preferences/page.tsx` and never read by
// `EmailPreferencesCard`. All dynamic `feedback.key` and
// `resolveOnboardingStatusKey` keys are preserved (DOS/Rate#4814).
export const EMAIL_PREFERENCES_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'metaTitle',
  'metaDescription',
]);

// Verified server-only SEO metadata keys in `emailUnsubscribed` read solely by
// `app/[locale]/email/unsubscribed/page.tsx` and never read by
// `EmailUnsubscribeCard` (DOS/Rate#4814).
export const EMAIL_UNSUBSCRIBED_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set(
  ['metaTitle', 'metaDescription']
);

// Verified client allowlist for `developers` (read solely by ApiPlaygroundClient).
// All other ~150 keys in `developers` are read only by Server Components on
// `/developers` and stay off the hydrated RSC Flight payload (DOS/Rate#4785).
export const DEVELOPERS_CLIENT_KEYS: ReadonlySet<string> = new Set([
  'pgCodeLabel',
  'pgCopiedBtn',
  'pgCopyBtn',
  'pgCopyJsonBtn',
  'pgCopyJsonDone',
  'pgCopyMarkdownBtn',
  'pgCopyMarkdownDone',
  'pgCopyMdBtn',
  'pgCopyMdDone',
  'pgCopyShareLinkBtn',
  'pgCopyShareLinkDone',
  'pgDownloadJsonBtn',
  'pgDownloadMarkdownBtn',
  'pgEndpointPathAria',
  'pgErrConnect',
  'pgErrPathPrefix',
  'pgExportCsvBtn',
  'pgHeaderBadge',
  'pgHeaderTitle',
  'pgHttpMethodAria',
  'pgInitialResponseComment',
  'pgMdHeaderRow',
  'pgMdTitle',
  'pgPreset10Desc',
  'pgPreset10Title',
  'pgPreset11Desc',
  'pgPreset11Title',
  'pgPreset12Desc',
  'pgPreset12Title',
  'pgPreset13Desc',
  'pgPreset13Title',
  'pgPreset14Desc',
  'pgPreset14Title',
  'pgPreset15Desc',
  'pgPreset15Title',
  'pgPreset16Desc',
  'pgPreset16Title',
  'pgPreset17Desc',
  'pgPreset17Title',
  'pgPreset18Desc',
  'pgPreset18Title',
  'pgPreset19Desc',
  'pgPreset19Title',
  'pgPreset1Desc',
  'pgPreset1Title',
  'pgPreset20Desc',
  'pgPreset20Title',
  'pgPreset21Desc',
  'pgPreset21Title',
  'pgPreset22Desc',
  'pgPreset22Title',
  'pgPreset23Desc',
  'pgPreset23Title',
  'pgPreset24Desc',
  'pgPreset24Title',
  'pgPreset25Desc',
  'pgPreset25Title',
  'pgPreset26Desc',
  'pgPreset26Title',
  'pgPreset27Desc',
  'pgPreset27Title',
  'pgPreset28Desc',
  'pgPreset28Title',
  'pgPreset29Desc',
  'pgPreset29Title',
  'pgPreset2Desc',
  'pgPreset2Title',
  'pgPreset30Desc',
  'pgPreset30Title',
  'pgPreset3Desc',
  'pgPreset3Title',
  'pgPreset4Desc',
  'pgPreset4Title',
  'pgPreset5Desc',
  'pgPreset5Title',
  'pgPreset6Desc',
  'pgPreset6Title',
  'pgPreset7Desc',
  'pgPreset7Title',
  'pgPreset8Desc',
  'pgPreset8Title',
  'pgPreset9Desc',
  'pgPreset9Title',
  'pgRequestBodyLabel',
  'pgResponseMarkdownTitle',
  'pgResponseMediaBadgeJson',
  'pgResponseMediaBadgeMarkdown',
  'pgResponsePayloadTitle',
  'pgRunBtn',
  'pgRunLoading',
  'pgSelectPresetLabel',
]);

// Verified client allowlist for `merchants` directory (read solely by
// MerchantDirectoryExplorer on `/merchants`). Server-only directory copy and
// merchant profile keys stay off the `/merchants` RSC Flight payload (DOS/Rate#4785).
export const MERCHANTS_DIRECTORY_CLIENT_KEYS: ReadonlySet<string> = new Set([
  'allPlatforms',
  'authenticLabel',
  'cardRiskDetailsToggle',
  'dirMdColAuthenticReviews',
  'dirMdColFakeTraps',
  'dirMdColGenuineDeals',
  'dirMdColMerchant',
  'dirMdColOfficialMall',
  'dirMdColPlatform',
  'dirMdColReviewRisk',
  'dirMdColTrackedProducts',
  'dirMdColTrustScore',
  'dirMdHeading',
  'dirMdNo',
  'dirMdUnknownMerchant',
  'dirMdYes',
  'emptySubtitle',
  'emptyTitle',
  'filteredSpamCount',
  'followers',
  'inspectUrlCta',
  'layer2NoReviews',
  'lookupBrowseAllBtn',
  'lookupCollapsePreviewBtn',
  'lookupFiltersToggle',
  'lookupHighlightsSubtitle',
  'lookupHighlightsTitle',
  'lookupInspectPastedUrlCta',
  'lookupResultsTitle',
  'lookupRiskWatchlistBtn',
  'lookupUrlDetectedHint',
  'merchantsUnit',
  'noRating',
  'ofCount',
  'officialBadge',
  'officialMallOnly',
  'openStorefrontAria',
  'openStorefrontCta',
  'platformFilterAria',
  'platformRating',
  'priceRangeLabel',
  'productsUnit',
  'radarFakeBadge',
  'radarGenuineBadge',
  'radarZeroFakeBadge',
  'resetFilters',
  'reviewRiskNoDataShort',
  'riskAll',
  'riskFilterLabel',
  'riskModerate',
  'riskPricingLabel',
  'riskReviewLabel',
  'riskSafe',
  'riskScamLabel',
  'riskWarning',
  'scamStatusAlert',
  'scamStatusCaution',
  'scamStatusClean',
  'searchPlaceholder',
  'seedingAll',
  'seedingElevated',
  'seedingFilterAria',
  'seedingLow',
  'showMoreMerchants',
  'showingCount',
  'sortFollowers',
  'sortLabel',
  'sortProducts',
  'sortSeeding',
  'sortTrust',
  'trustBadge',
  'trustBadgeNoData',
  'trustNoData',
  'verifiedSafeBadge',
  'verifiedSafeFilterBtn',
  'verifiedSafeMorePagesHint',
  'verifiedSafeSignalDosafe',
  'verifiedSafeSignalFakeZero',
  'verifiedSafeSignalReview',
  'verifiedSafeSignalTrust',
  'verifiedSafeTooltip',
  'viewTrustProfileAria',
  'viewTrustProfileCta',
]);

function safeOwnEntries(obj: Messages): Array<[string, unknown]> {
  const keys = safeOwnKeys(obj);
  const entries: Array<[string, unknown]> = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(obj, key)) continue;
      entries.push([key, obj[key]]);
    } catch {
      continue;
    }
  }
  return entries;
}

function safeOwnProp(
  obj: Messages,
  key: string
): { has: boolean; value: unknown } {
  if (UNSAFE_KEYS.has(key)) return { has: false, value: undefined };
  try {
    if (!Object.hasOwn(obj, key)) return { has: false, value: undefined };
    return { has: true, value: obj[key] };
  } catch {
    return { has: false, value: undefined };
  }
}

function deepValuesEqual(
  a: unknown,
  b: unknown,
  depth = 0,
  seenA: Set<object> = new Set(),
  seenB: Set<object> = new Set()
): boolean {
  if (Object.is(a, b)) return true;
  if (depth >= MAX_MESSAGE_DEPTH) return false;
  if (safeIsArray(a) && safeIsArray(b)) {
    if (seenA.has(a) || seenB.has(b)) return false;
    const aLen = safeArrayLength(a);
    const bLen = safeArrayLength(b);
    if (aLen !== bLen) return false;
    seenA.add(a);
    seenB.add(b);
    try {
      for (let i = 0; i < aLen; i += 1) {
        let aHas = false;
        let bHas = false;
        let aItem: unknown;
        let bItem: unknown;
        try {
          aHas = Object.hasOwn(a, i);
          bHas = Object.hasOwn(b, i);
          if (aHas !== bHas) return false;
          if (!aHas) continue;
          aItem = a[i];
          bItem = b[i];
        } catch {
          return false;
        }
        if (!deepValuesEqual(aItem, bItem, depth + 1, seenA, seenB)) {
          return false;
        }
      }
      return true;
    } finally {
      seenA.delete(a);
      seenB.delete(b);
    }
  }
  if (isPlainOrDelegatedRecord(a) && isPlainOrDelegatedRecord(b)) {
    if (seenA.has(a) || seenB.has(b)) return false;
    const aEntries = safeOwnEntries(a);
    const bEntries = safeOwnEntries(b);
    if (aEntries.length !== bEntries.length) return false;
    seenA.add(a);
    seenB.add(b);
    try {
      for (let i = 0; i < aEntries.length; i += 1) {
        const [key, aVal] = aEntries[i]!;
        const bProp = safeOwnProp(b, key);
        if (
          !bProp.has ||
          !deepValuesEqual(aVal, bProp.value, depth + 1, seenA, seenB)
        ) {
          return false;
        }
      }
      return true;
    } finally {
      seenA.delete(a);
      seenB.delete(b);
    }
  }
  return false;
}

function subtractSharedMessages(
  source: Messages,
  shared?: Messages | null,
  depth = 0,
  seen: Set<object> = new Set()
): Messages {
  if (
    !isPlainOrDelegatedRecord(source) ||
    depth >= MAX_MESSAGE_DEPTH ||
    seen.has(source)
  ) {
    return {};
  }
  const hasShared = isPlainOrDelegatedRecord(shared);
  const out: Messages = {};
  seen.add(source);
  try {
    for (const [key, val] of safeOwnEntries(source)) {
      const inherited = hasShared
        ? safeOwnProp(shared, key)
        : { has: false, value: undefined };
      if (isPlainOrDelegatedRecord(val)) {
        if (seen.has(val) || depth + 1 >= MAX_MESSAGE_DEPTH) continue;
        if (inherited.has && isPlainOrDelegatedRecord(inherited.value)) {
          const nestedDelta = subtractSharedMessages(
            val,
            inherited.value,
            depth + 1,
            seen
          );
          if (safeOwnKeys(nestedDelta).length > 0) {
            setOwnProperty(out, key, nestedDelta);
          }
        } else {
          setOwnProperty(
            out,
            key,
            subtractSharedMessages(val, undefined, depth + 1, seen)
          );
        }
        continue;
      }
      if (inherited.has && deepValuesEqual(val, inherited.value, depth)) {
        continue;
      }
      setOwnProperty(out, key, val);
    }
  } finally {
    seen.delete(source);
  }
  return out;
}

function omitRecordKeys(
  record: Messages,
  omitKeys: ReadonlySet<string>
): Messages {
  const out: Messages = {};
  for (const [key, val] of safeOwnEntries(record)) {
    if (omitKeys.has(key)) continue;
    setOwnProperty(out, key, val);
  }
  return out;
}

function pickRecordKeys(
  record: Messages,
  allowKeys: ReadonlySet<string>
): Messages {
  const out: Messages = {};
  for (const [key, val] of safeOwnEntries(record)) {
    if (!allowKeys.has(key)) continue;
    setOwnProperty(out, key, val);
  }
  return out;
}

function omitDeltaNamespaceKeys(
  delta: Messages,
  namespace: string,
  omitKeys: ReadonlySet<string>
): void {
  if (UNSAFE_KEYS.has(namespace)) return;
  const ns = ownProp(delta, namespace);
  if (!isPlainOrDelegatedRecord(ns)) return;
  const pruned = omitRecordKeys(ns, omitKeys);
  if (safeOwnKeys(pruned).length > 0) {
    setOwnProperty(delta, namespace, pruned);
  } else {
    Reflect.deleteProperty(delta, namespace);
  }
}

/**
 * Picks ONLY the route-specific delta messages by subtracting
 * `CLIENT_MESSAGE_SCOPES.shared` (already serialized once by `LocaleLayout`)
 * and pruning verified server-only, unused, or off-route keys across all
 * route scopes (`deals`, `leaderboard`, `developers`, `merchants`, `contact`,
 * `reviewers`, `watchlist`, `rewards`, `requests`, `auth`, `emailPreferences`,
 * and `emailUnsubscribed`) (DOS/Rate#4765, #4785, #4804, #4814).
 */
export function pickClientMessagesDelta(
  messages: Messages,
  scope: ClientMessageScope = 'shared',
  options: { categorySlug?: string } = {}
): Messages {
  if (!isPlainOrDelegatedRecord(messages)) return {};
  const safeScope: ClientMessageScope =
    typeof scope === 'string' &&
    !UNSAFE_KEYS.has(scope) &&
    Object.hasOwn(CLIENT_MESSAGE_SCOPES, scope)
      ? (scope as ClientMessageScope)
      : 'shared';

  if (safeScope === 'shared') return {};

  const picked = pickClientMessages(messages, safeScope, options);
  const shared = pickClientMessages(messages, 'shared');
  const delta = subtractSharedMessages(picked, shared);

  if (safeScope === 'deals') {
    omitDeltaNamespaceKeys(delta, 'deals', DEALS_SERVER_ONLY_KEYS);
  } else if (safeScope === 'leaderboard') {
    omitDeltaNamespaceKeys(delta, 'leaderboard', LEADERBOARD_SERVER_ONLY_KEYS);
  } else if (safeScope === 'developers') {
    const developersNs = ownProp(delta, 'developers');
    if (isPlainOrDelegatedRecord(developersNs)) {
      const pruned = pickRecordKeys(developersNs, DEVELOPERS_CLIENT_KEYS);
      if (safeOwnKeys(pruned).length > 0) {
        setOwnProperty(delta, 'developers', pruned);
      } else {
        delete delta.developers;
      }
    }
  } else if (safeScope === 'merchants') {
    const merchantsNs = ownProp(delta, 'merchants');
    if (isPlainOrDelegatedRecord(merchantsNs)) {
      const pruned = pickRecordKeys(
        merchantsNs,
        MERCHANTS_DIRECTORY_CLIENT_KEYS
      );
      if (safeOwnKeys(pruned).length > 0) {
        setOwnProperty(delta, 'merchants', pruned);
      } else {
        delete delta.merchants;
      }
    }
  } else if (safeScope === 'contact') {
    const priceVerdictNs = ownProp(delta, 'priceVerdict');
    if (isPlainOrDelegatedRecord(priceVerdictNs)) {
      const pruned = pickRecordKeys(priceVerdictNs, HERO_PRICE_VERDICT_KEYS);
      if (safeOwnKeys(pruned).length > 0) {
        setOwnProperty(delta, 'priceVerdict', pruned);
      } else {
        delete delta.priceVerdict;
      }
    }
  } else if (safeScope === 'reviewers') {
    omitDeltaNamespaceKeys(delta, 'reviewers', REVIEWERS_SERVER_ONLY_KEYS);
  } else if (safeScope === 'watchlist') {
    omitDeltaNamespaceKeys(delta, 'watchlist', WATCHLIST_ROUTE_OMIT_KEYS);
  } else if (safeScope === 'rewards') {
    omitDeltaNamespaceKeys(delta, 'rewards', REWARDS_SERVER_ONLY_KEYS);
  } else if (safeScope === 'requests') {
    omitDeltaNamespaceKeys(delta, 'requests', REQUESTS_SERVER_ONLY_KEYS);
  } else if (safeScope === 'auth') {
    omitDeltaNamespaceKeys(delta, 'authPortal', AUTH_PORTAL_SERVER_ONLY_KEYS);
  } else if (safeScope === 'emailPreferences') {
    omitDeltaNamespaceKeys(
      delta,
      'emailPreferences',
      EMAIL_PREFERENCES_SERVER_ONLY_KEYS
    );
  } else if (safeScope === 'emailUnsubscribed') {
    omitDeltaNamespaceKeys(
      delta,
      'emailUnsubscribed',
      EMAIL_UNSUBSCRIBED_SERVER_ONLY_KEYS
    );
  }

  return delta;
}
