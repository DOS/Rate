import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getMessages } from 'next-intl/server';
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

type Messages = Record<string, unknown>;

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
]);

const REVERSE_RELATIONS_PREFIXES = [
  'relatedKpi',
  'relatedTrackRecord',
  'relatedReverse_',
] as const;

const WATCHLIST_SHARED_PREFIX = 'quickToggle';

export interface ProductDetailMessageOptions {
  /** Canonical category slug for narrowing `reviews.pointCrit_*` labels. */
  readonly categorySlug?: string | null;
  /** True when `ProductOffersExplorer` or `PriceHistorySection` can render. */
  readonly hasOffersOrHistory?: boolean;
  /** True when `DeferredValueCalculator` / `ProductValueCalculator` can render. */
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
  /** Extra criterion keys observed on stored points or reviews for this product. */
  readonly extraPointCriterionKeys?: readonly (string | null | undefined)[];
}

function isPlainRecord(value: unknown): value is Messages {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function startsWithAny(key: string, prefixes: readonly string[]): boolean {
  for (let i = 0; i < prefixes.length; i += 1) {
    if (key.startsWith(prefixes[i]!)) return true;
  }
  return false;
}

function shouldKeepProductDetailKey(
  key: string,
  options: ProductDetailMessageOptions
): boolean {
  if (
    ALWAYS_PRODUCT_DETAIL_EXACT.has(key) ||
    startsWithAny(key, ALWAYS_PRODUCT_DETAIL_PREFIXES)
  ) {
    return true;
  }
  if (
    options.hasOffersOrHistory &&
    (OFFERS_HISTORY_EXACT.has(key) ||
      startsWithAny(key, OFFERS_HISTORY_PREFIXES))
  ) {
    return true;
  }
  if (
    options.showValueCalculator &&
    (VALUE_CALC_EXACT.has(key) || startsWithAny(key, VALUE_CALC_PREFIXES))
  ) {
    return true;
  }
  if (options.lazySizes && LAZY_SIZES_EXACT.has(key)) {
    return true;
  }
  if (
    options.hasReverseRelations &&
    startsWithAny(key, REVERSE_RELATIONS_PREFIXES)
  ) {
    return true;
  }
  return false;
}

function collectAllowedPointCriterionMsgKeys(
  categorySlug: string | null | undefined,
  extraKeys: readonly (string | null | undefined)[] | undefined
): ReadonlySet<string> | null {
  const cleanCat =
    typeof categorySlug === 'string' ? categorySlug.trim().toLowerCase() : '';
  if (!cleanCat || !hasRatingCriteria(cleanCat)) {
    return null;
  }
  const allowed = new Set<string>();
  const addKey = (rawKey: string | null | undefined) => {
    const normalized = normalizePointCriterionKey(rawKey);
    if (!normalized) return;
    const msgKey = pointCriterionMessageKey(normalized);
    if (msgKey) allowed.add(msgKey);
    const legacyMapped = mapLegacyPointCriterionKey(normalized, cleanCat);
    if (legacyMapped) {
      const mappedMsgKey = pointCriterionMessageKey(legacyMapped);
      if (mappedMsgKey) allowed.add(mappedMsgKey);
    }
  };

  for (const criterion of getRatingCriteria(cleanCat)) {
    addKey(criterion.key);
  }
  for (const version of getRatingCriteriaVersions(cleanCat)) {
    for (const criterion of getRatingCriteria(cleanCat, version)) {
      addKey(criterion.key);
    }
  }
  if (extraKeys) {
    for (let i = 0; i < extraKeys.length; i += 1) {
      addKey(extraKeys[i]);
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
  options: ProductDetailMessageOptions = {}
): Messages {
  if (!isPlainRecord(picked)) return {};

  const out: Messages = {};
  for (const [ns, val] of Object.entries(picked)) {
    if (UNSAFE_KEYS.has(ns)) continue;

    if (ns === 'saleState' && !options.lazySizes) continue;
    if (ns === 'priceVerdict' && !options.hasOffersOrHistory) continue;
    if (ns === 'socialSignals' && !options.showSocialSignals) continue;
    if (ns === 'chainBranches' && !options.showChainBranches) continue;
    if (ns === 'bankDetail' && !options.hasReverseRelations) continue;

    if (ns === 'productDetail' && isPlainRecord(val)) {
      const filtered: Messages = {};
      for (const [key, msg] of Object.entries(val)) {
        if (UNSAFE_KEYS.has(key)) continue;
        if (shouldKeepProductDetailKey(key, options)) {
          filtered[key] = msg;
        }
      }
      out.productDetail = filtered;
      continue;
    }

    if (ns === 'watchlist' && !options.showPriceWatch && isPlainRecord(val)) {
      const filtered: Messages = {};
      for (const [key, msg] of Object.entries(val)) {
        if (UNSAFE_KEYS.has(key)) continue;
        if (key.startsWith(WATCHLIST_SHARED_PREFIX)) {
          filtered[key] = msg;
        }
      }
      if (Object.keys(filtered).length > 0) {
        out.watchlist = filtered;
      }
      continue;
    }

    if (ns === 'reviews' && isPlainRecord(val)) {
      const allowedPointKeys = collectAllowedPointCriterionMsgKeys(
        options.categorySlug,
        options.extraPointCriterionKeys
      );
      if (allowedPointKeys) {
        const filtered: Messages = {};
        for (const [key, msg] of Object.entries(val)) {
          if (UNSAFE_KEYS.has(key)) continue;
          if (key.startsWith('pointCrit_') && !allowedPointKeys.has(key)) {
            continue;
          }
          filtered[key] = msg;
        }
        out.reviews = filtered;
        continue;
      }
    }

    out[ns] = val;
  }

  return out;
}

/**
 * Product-detail scoped `NextIntlClientProvider` wrapper that trims server-only
 * `productDetail` strings, inactive feature namespaces, and irrelevant category
 * criterion labels from the serialized RSC flight payload (DOS/Rate#3740).
 */
export default async function ProductDetailClientMessages({
  scope,
  options,
  children,
}: {
  scope: Extract<
    ClientMessageScope,
    'productDetail' | 'chainDetail' | 'bankDetail'
  >;
  options?: ProductDetailMessageOptions;
  children: React.ReactNode;
}) {
  const [locale, messages] = await Promise.all([getLocale(), getMessages()]);
  const picked = pickClientMessages(messages as Record<string, unknown>, scope);
  const pruned = pruneProductDetailClientMessages(picked, options);
  return (
    <NextIntlClientProvider locale={locale} messages={pruned}>
      {children}
    </NextIntlClientProvider>
  );
}
