import '@/app/style/scss/product.scss';
import { getMessages } from 'next-intl/server';
import {
  getRatingCriteria,
  getRatingCriteriaVersions,
  hasRatingCriteria,
} from '@repo/shared-data/rules';
import {
  pickClientMessages,
  type ClientMessageScope,
} from '@/lib/client-messages';
import {
  mapLegacyPointCriterionKey,
  normalizePointCriterionKey,
  pointCriterionMessageKey,
} from '@/lib/product-points-display';
import { BANK_SAVINGS_CATEGORY_SLUG } from '@/lib/savings-term';
import ProductDetailMessagesProvider from './ProductDetailMessagesProvider';
import {
  isPlainOrDelegatedRecord,
  safeIsArray,
  setOwnProperty,
} from '@/lib/client-guards';

type Messages = Record<string, unknown>;

export type ProductDetailMessageScope = Extract<
  ClientMessageScope,
  'productDetail' | 'chainDetail' | 'bankDetail'
>;

const MAX_DIFF_DEPTH = 16;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ALWAYS_PRODUCT_DETAIL_EXACT: ReadonlySet<string> = new Set([
  'exportMenu',
]);

const ALWAYS_PRODUCT_DETAIL_PREFIXES = ['shareAudit', 'specsToolbar'] as const;

const OFFERS_HISTORY_EXACT: ReadonlySet<string> = new Set([
  'oImp',
  'oShop',
  'oUnk',
  'oVat',
  'oVna',
  'oVnaBtn',
  'valueCalcNotAvailable',
]);

const OFFERS_HISTORY_PREFIXES = ['offers', 'priceHistory'] as const;

// Legacy priceHistory keys never read by any client component on PDP (DOS/Rate#4633).
const UNUSED_PRODUCT_DETAIL_CLIENT_KEYS: ReadonlySet<string> = new Set([
  'priceHistoryCurrentPriceLabel',
  'priceHistoryStrikethroughLabel',
  'priceHistoryMedianLabel',
  'priceHistoryMinLabel',
  'priceHistoryMaxLabel',
]);

// Legacy reviews keys never read by JReviewsSection or its client children
// (DOS/Rate#4633, DOS/Rate#4658).
const UNUSED_REVIEWS_CLIENT_KEYS: ReadonlySet<string> = new Set([
  'overallScoreTitle',
  'defaultExpertSummary',
  'updatingLabTestsTitle',
  'expertReviewsCountNote',
  'expertSourceRawLabel',
  'criteriaMatrixHeading',
  'normalizedByHelpfulnessBadge',
  'aiAuthenticityHeading',
  'tabIgnored',
  'starHistogramTotal',
  // Removed from JReviewsSection in Wave 86 (DOS/Rate#4652, pruned in DOS/Rate#4658).
  'authenticPctBadge',
  'suspiciousPctBadge',
  'fakePctBadge',
  'authenticityCompactHeading',
  'ratingWeightBadge',
  'ratingWeightTitle',
  'trustModelBadge',
  'weightWhySummary',
  'aiReasonPrefix',
  'weightExplanationShippingOnly',
  'weightExplanationFiller',
  'weightExplanationSabotage',
  'weightExplanationBombing',
  'weightExplanationSeeding',
  'weightExplanationStarsOnly',
  'weightExplanationPlatformLabel',
  'weightExplanationLowEffort',
]);

const VALUE_CALC_EXACT: ReadonlySet<string> = new Set([
  'cheaperByBadge',
  'oVna',
  'offersSpreadLowLabel',
]);

const VALUE_CALC_PREFIXES = ['valueCalc', 'eff'] as const;

const LAZY_SIZES_EXACT: ReadonlySet<string> = new Set([
  'allTimeLowBadge',
  'allTimeLowBadgeCurrency',
  'auditPriceBtn',
  'noOffersYet',
  'offersEyebrow',
  'offersMedianBadge',
  'offersTitle',
  'priceNoneInStock',
  'priceReferenceLabel',
  'sizePanelLoadFailed',
  'sizePanelLoading',
  'sizePanelRetry',
  'verifiedPriceInfo',
  'verifiedPriceInfoLabel',
]);

const REVERSE_RELATIONS_PREFIXES = [
  'relatedKpi',
  'relatedTrackRecord',
  'relatedReverse_',
] as const;

const WATCHLIST_SHARED_PREFIX = 'quickToggle';

const REVIEW_FORM_V2_PREFIX = 'v2';

// Shared with legacy v1 review submit/edit/delete error handling via
// SUBMIT_ERROR_KEYS['INVALID_REVIEW'] in review-display.ts.
const REVIEW_FORM_V2_SHARED_KEYS: ReadonlySet<string> = new Set([
  'v2ErrInvalid',
]);

// Legacy v1 criterion keys that may appear on older reviews (including page 2+
// loaded on demand via JReviewsSection pagination) and map onto category keys.
const LEGACY_REVIEW_CRITERION_KEYS = [
  'performance',
  'display',
  'screen',
  'camera',
  'battery',
  'value',
] as const;

export interface ProductDetailMessageOptions {
  /** Canonical route category slug for narrowing `reviews.pointCrit_*` labels. */
  readonly categorySlug?: string | null;
  /** Authoritative DB review category slug when it differs from `categorySlug`. */
  readonly reviewCategorySlug?: string | null;
  /** True when `ProductOffersExplorer` or `PriceHistorySection` can render. */
  readonly hasOffersOrHistory?: boolean;
  /** True when `ProductValueCalculator` can render. */
  readonly showValueCalculator?: boolean;
  /** True when `ItemLazySizePanel` is rendered for multi-size items. */
  readonly lazySizes?: boolean;
  /** True when `ReverseRelatedItemsSection` is rendered. */
  readonly hasReverseRelations?: boolean;
  /** True when `ChainBranchesSection` is rendered. */
  readonly showChainBranches?: boolean;
  /** True when `PriceWatchButton` is rendered on the page. */
  readonly showPriceWatch?: boolean;
  /** True when `SocialSignalsCard` (and its link submit form) is rendered. */
  readonly showSocialSignals?: boolean;
  /** True when `ReviewFormV2` can render on this page; omits `reviews.v2*` when false (DOS/Rate#3844). */
  readonly useReviewFormV2?: boolean;
  /** Extra criterion keys observed on stored points or reviews for this product. */
  readonly extraPointCriterionKeys?: readonly (string | null | undefined)[];
}

function safeOwnEntries(obj: Messages): Array<[string, unknown]> {
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    return [];
  }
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

function startsWithAny(key: string, prefixes: readonly string[]): boolean {
  for (let i = 0; i < prefixes.length; i += 1) {
    if (key.startsWith(prefixes[i]!)) return true;
  }
  return false;
}

function shouldKeepProductDetailKey(
  key: string,
  flags: {
    keepOffersOrHistory: boolean;
    showValueCalculator: boolean;
    lazySizes: boolean;
    hasReverseRelations: boolean;
  }
): boolean {
  if (UNUSED_PRODUCT_DETAIL_CLIENT_KEYS.has(key)) {
    return false;
  }
  if (
    ALWAYS_PRODUCT_DETAIL_EXACT.has(key) ||
    startsWithAny(key, ALWAYS_PRODUCT_DETAIL_PREFIXES)
  ) {
    return true;
  }
  if (
    flags.keepOffersOrHistory &&
    (OFFERS_HISTORY_EXACT.has(key) ||
      startsWithAny(key, OFFERS_HISTORY_PREFIXES))
  ) {
    return true;
  }
  if (
    flags.showValueCalculator &&
    (VALUE_CALC_EXACT.has(key) || startsWithAny(key, VALUE_CALC_PREFIXES))
  ) {
    return true;
  }
  if (flags.lazySizes && LAZY_SIZES_EXACT.has(key)) {
    return true;
  }
  if (
    flags.hasReverseRelations &&
    startsWithAny(key, REVERSE_RELATIONS_PREFIXES)
  ) {
    return true;
  }
  return false;
}

function collectAllowedPointCriterionMsgKeys(
  categorySlugs: readonly (string | null | undefined)[],
  extraKeys: unknown
): ReadonlySet<string> | null {
  const registeredCats: string[] = [];
  for (let i = 0; i < categorySlugs.length; i += 1) {
    const raw = categorySlugs[i];
    const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (clean && hasRatingCriteria(clean) && !registeredCats.includes(clean)) {
      registeredCats.push(clean);
    }
  }
  if (registeredCats.length === 0) {
    return null;
  }

  const allowed = new Set<string>();
  const addKeyForCat = (cat: string, rawKey: string | null | undefined) => {
    const normalized = normalizePointCriterionKey(rawKey, cat);
    if (normalized) {
      const msgKey = pointCriterionMessageKey(normalized);
      if (msgKey) allowed.add(msgKey);
      const legacyMapped = mapLegacyPointCriterionKey(cat, normalized);
      if (legacyMapped) {
        const mappedMsgKey = pointCriterionMessageKey(legacyMapped);
        if (mappedMsgKey) allowed.add(mappedMsgKey);
      }
    }
    const rawNormalized = normalizePointCriterionKey(rawKey);
    if (rawNormalized) {
      const rawMsgKey = pointCriterionMessageKey(rawNormalized);
      if (rawMsgKey) allowed.add(rawMsgKey);
      const rawLegacyMapped = mapLegacyPointCriterionKey(cat, rawNormalized);
      if (rawLegacyMapped) {
        const mappedMsgKey = pointCriterionMessageKey(rawLegacyMapped);
        if (mappedMsgKey) allowed.add(mappedMsgKey);
      }
    }
  };

  for (const cat of registeredCats) {
    for (const criterion of getRatingCriteria(cat)) {
      addKeyForCat(cat, criterion.key);
    }
    for (const version of getRatingCriteriaVersions(cat)) {
      for (const criterion of getRatingCriteria(cat, version)) {
        addKeyForCat(cat, criterion.key);
      }
    }
    for (const legacyKey of LEGACY_REVIEW_CRITERION_KEYS) {
      addKeyForCat(cat, legacyKey);
    }
  }

  if (safeIsArray(extraKeys)) {
    let length = 0;
    try {
      length = extraKeys.length;
    } catch {
      length = 0;
    }
    for (let i = 0; i < length; i += 1) {
      let item: unknown;
      try {
        if (!Object.hasOwn(extraKeys, i)) continue;
        item = extraKeys[i];
      } catch {
        continue;
      }
      if (typeof item !== 'string') continue;
      for (const cat of registeredCats) {
        addKeyForCat(cat, item);
      }
    }
  }

  return allowed;
}

/**
 * Prunes server-only `productDetail` strings, inactive conditional namespaces,
 * and cross-category `reviews.pointCrit_*` labels from an already-picked client
 * message bag (DOS/Rate#3740).
 */
export function pruneProductDetailClientMessages(
  picked: Messages,
  options?: ProductDetailMessageOptions | null
): Messages {
  if (!isPlainOrDelegatedRecord(picked)) return {};
  const safeOptions: ProductDetailMessageOptions = isPlainOrDelegatedRecord(
    options
  )
    ? (options as ProductDetailMessageOptions)
    : {};

  // A lazily loaded size panel can dynamically mount ProductOffersExplorer,
  // PriceHistorySection, and PriceWatchButton when a user switches sizes.
  const lazySizes = Boolean(safeOptions.lazySizes);
  const keepOffersOrHistory = Boolean(
    safeOptions.hasOffersOrHistory || lazySizes
  );
  const keepPriceWatch = Boolean(safeOptions.showPriceWatch || lazySizes);
  const showValueCalculator = Boolean(safeOptions.showValueCalculator);
  const hasReverseRelations = Boolean(safeOptions.hasReverseRelations);
  const showChainBranches = Boolean(safeOptions.showChainBranches);
  const showSocialSignals = Boolean(safeOptions.showSocialSignals);
  const keepReviewFormV2 = Boolean(safeOptions.useReviewFormV2);

  const out: Messages = {};
  for (const [ns, val] of safeOwnEntries(picked)) {
    if (ns === 'saleState' && !lazySizes) continue;
    if (ns === 'priceVerdict' && !keepOffersOrHistory) continue;
    if (ns === 'socialSignals' && !showSocialSignals) continue;
    if (ns === 'chainBranches' && !showChainBranches) continue;
    if (ns === 'bankDetail' && !hasReverseRelations) continue;

    if (ns === 'productDetail' && isPlainOrDelegatedRecord(val)) {
      const filtered: Messages = {};
      for (const [key, msg] of safeOwnEntries(val)) {
        if (
          shouldKeepProductDetailKey(key, {
            keepOffersOrHistory,
            showValueCalculator,
            lazySizes,
            hasReverseRelations,
          })
        ) {
          filtered[key] = msg;
        }
      }
      out.productDetail = filtered;
      continue;
    }

    if (
      ns === 'watchlist' &&
      !keepPriceWatch &&
      isPlainOrDelegatedRecord(val)
    ) {
      const filtered: Messages = {};
      for (const [key, msg] of safeOwnEntries(val)) {
        if (key.startsWith(WATCHLIST_SHARED_PREFIX)) {
          filtered[key] = msg;
        }
      }
      if (Object.keys(filtered).length > 0) {
        out.watchlist = filtered;
      }
      continue;
    }

    if (ns === 'reviews' && isPlainOrDelegatedRecord(val)) {
      const allowedPointKeys = collectAllowedPointCriterionMsgKeys(
        [safeOptions.reviewCategorySlug, safeOptions.categorySlug],
        safeOptions.extraPointCriterionKeys
      );
      const filtered: Messages = {};
      for (const [key, msg] of safeOwnEntries(val)) {
        if (UNUSED_REVIEWS_CLIENT_KEYS.has(key)) {
          continue;
        }
        if (
          allowedPointKeys &&
          key.startsWith('pointCrit_') &&
          !allowedPointKeys.has(key)
        ) {
          continue;
        }
        if (
          !keepReviewFormV2 &&
          key.startsWith(REVIEW_FORM_V2_PREFIX) &&
          !REVIEW_FORM_V2_SHARED_KEYS.has(key)
        ) {
          continue;
        }
        setOwnProperty(filtered, key, msg);
      }
      out.reviews = filtered;
      continue;
    }

    out[ns] = val;
  }

  return out;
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
  if (depth >= MAX_DIFF_DEPTH) return false;
  if (safeIsArray(a) && safeIsArray(b)) {
    if (seenA.has(a) || seenB.has(b)) return false;
    let aLen = 0;
    let bLen = 0;
    try {
      aLen = a.length;
      bLen = b.length;
    } catch {
      return false;
    }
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

/**
 * A deposit has an interest rate, not a price: on savings pages the kept
 * `productDetail` messages take their `savingsDetail` copy (DOS/Rate#7223).
 */
export function withSavingsDetailCopy(
  pruned: Messages,
  messages: unknown,
  categorySlug?: string | null
): Messages {
  if (categorySlug !== BANK_SAVINGS_CATEGORY_SLUG) return pruned;
  const detail = safeOwnProp(pruned, 'productDetail').value;
  const copy = isPlainOrDelegatedRecord(messages)
    ? safeOwnProp(messages, 'savingsDetail').value
    : undefined;
  if (!isPlainOrDelegatedRecord(detail) || !isPlainOrDelegatedRecord(copy)) {
    return pruned;
  }
  const productDetail: Messages = {};
  for (const [key, msg] of safeOwnEntries(detail)) {
    const own = safeOwnProp(copy, key);
    productDetail[key] = own.has ? own.value : msg;
  }
  return { ...pruned, productDetail };
}

/**
 * Removes keys from `source` that are already identically present in `shared`
 * (inherited from LocaleLayout's `NextIntlClientProvider`), recursing through
 * partially overlapping namespaces such as `watchlist` so no product-specific
 * key is dropped (DOS/Rate#3827).
 */
export function subtractSharedClientMessages(
  source: Messages,
  shared?: Messages | null,
  depth = 0,
  seen: Set<object> = new Set()
): Messages {
  if (
    !isPlainOrDelegatedRecord(source) ||
    depth >= MAX_DIFF_DEPTH ||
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
        if (seen.has(val) || depth + 1 >= MAX_DIFF_DEPTH) continue;
        if (inherited.has && isPlainOrDelegatedRecord(inherited.value)) {
          const nestedDelta = subtractSharedClientMessages(
            val,
            inherited.value,
            depth + 1,
            seen
          );
          if (Object.keys(nestedDelta).length > 0) {
            setOwnProperty(out, key, nestedDelta);
          }
        } else {
          setOwnProperty(
            out,
            key,
            subtractSharedClientMessages(val, undefined, depth + 1, seen)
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

/**
 * Picks, prunes, and delta-diffs the product-detail client messages against
 * `CLIENT_MESSAGE_SCOPES.shared` so ProductDetailMessagesProvider only
 * serializes product-specific keys not already provided by LocaleLayout
 * (DOS/Rate#3740, DOS/Rate#3827).
 */
export function pickProductDetailClientMessages(
  messages: Messages,
  scope: ProductDetailMessageScope,
  options?: ProductDetailMessageOptions | null
): Messages {
  if (!isPlainOrDelegatedRecord(messages)) return {};
  const picked = pickClientMessages(messages, scope);
  const shared = pickClientMessages(messages, 'shared');
  const pruned = withSavingsDetailCopy(
    pruneProductDetailClientMessages(picked, options),
    messages,
    options?.categorySlug
  );
  return subtractSharedClientMessages(pruned, shared);
}

/**
 * Product-detail scoped message provider that trims server-only `productDetail`
 * strings, inactive feature namespaces, irrelevant category criterion labels,
 * and `CLIENT_MESSAGE_SCOPES.shared` keys already serialized by LocaleLayout,
 * then deep-merges the delta on the client via ProductDetailMessagesProvider
 * (DOS/Rate#3740, DOS/Rate#3827).
 */
export default async function ProductDetailClientMessages({
  scope,
  options,
  children,
}: {
  scope: ProductDetailMessageScope;
  options?: ProductDetailMessageOptions;
  children: React.ReactNode;
}) {
  const messages = (await getMessages()) as Record<string, unknown>;
  const delta = pickProductDetailClientMessages(messages, scope, options);
  return (
    <ProductDetailMessagesProvider messages={delta}>
      {children}
    </ProductDetailMessagesProvider>
  );
}
