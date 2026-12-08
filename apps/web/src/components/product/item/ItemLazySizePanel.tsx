'use client';

import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { BsShieldCheck } from 'react-icons/bs';
import PriceHistorySection from '@/components/price-history/PriceHistorySection';
import ProductOffersExplorer from '@/components/leaderboard/ProductOffersExplorer';
import ProductShareAuditButton from '@/components/leaderboard/ProductShareAuditButton';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  PriceStrip,
  PriceStripActions,
  PriceStripHeader,
  PriceStripLabel,
  PriceStripRange,
  PriceStripRow,
  PriceStripValue,
} from '@/components/ui/card';
import PriceWatchButton from '@/components/watchlist/PriceWatchButton';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  itemSizePanelPath,
  type ItemSizePanelData,
  type ItemSizeStripContext,
} from '@/lib/item-size-panel';
import { useSelectedVariant } from './selected-variant';
import {
  formatListingPrice,
  formatNumber,
  hasListingUnitSuffix,
} from '@/lib/locale-format';
import { resolveListingPriceCurrency } from '@/lib/rate-domain';
import { toFormatLocale } from '@/lib/locale-format';
import type { SupportedRateLocale } from '@/lib/rate-i18n';

const MAX_SIZE_SLUGS = 500;
const MAX_SLUG_LEN = 200;
const MAX_VARIANT_KEY_LEN = 128;
const MAX_OFFERS_LEN = 500;
const MAX_NAME_LEN = 240;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const UNSAFE_SLUG_CHARS_RE = /[/?#\\:]/;

function isBlockedKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwn(obj: Record<string, unknown>, key: string): unknown {
  if (isBlockedKey(key)) return undefined;
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function sliceSurrogateSafe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function sanitizeInlineText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  const bounded = sliceSurrogateSafe(value, maxLen * 4);
  const cleaned = bounded
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleaned) return '';
  return sliceSurrogateSafe(cleaned, maxLen).trim();
}

function isSafeVariantKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!value || value.length > MAX_VARIANT_KEY_LEN || isBlockedKey(value)) {
    return false;
  }
  return !HAS_LONE_SURROGATE_RE.test(value) && !HAS_CONTROL_CHAR_RE.test(value);
}

/**
 * Validates a variant slug before URL construction, rejecting path traversal,
 * protocol injection, URL delimiters, control chars, and lone surrogates.
 */
export function sanitizeSizePanelSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SLUG_LEN || isBlockedKey(trimmed)) {
    return null;
  }
  if (
    trimmed === '.' ||
    trimmed.includes('..') ||
    UNSAFE_SLUG_CHARS_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    HAS_CONTROL_CHAR_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Extracts a safe category slug from `context.categoryPath`, blocking path
 * traversal, protocol injection, lone surrogates, and control characters.
 */
export function sanitizeSizePanelCategorySlug(categoryPath: unknown): string {
  if (typeof categoryPath !== 'string') return '';
  const stripped = sanitizeInlineText(categoryPath, 128).replace(/^\/+/, '');
  if (
    !stripped ||
    stripped === '.' ||
    stripped.includes('..') ||
    UNSAFE_SLUG_CHARS_RE.test(stripped) ||
    isBlockedKey(stripped)
  ) {
    return '';
  }
  return stripped;
}

/**
 * Extracts bounded own variant-key -> slug mappings, blocking prototype keys,
 * revoked Proxies, throwing getters, and unsafe slugs.
 */
export function extractSafeSizeSlugs(slugs: unknown): {
  keys: string[];
  map: Map<string, string>;
} {
  const keys: string[] = [];
  const map = new Map<string, string>();
  if (!isPlainObject(slugs)) return { keys, map };

  let ownKeys: string[];
  try {
    ownKeys = Object.keys(slugs);
  } catch {
    return { keys, map };
  }

  for (let i = 0; i < ownKeys.length && keys.length < MAX_SIZE_SLUGS; i += 1) {
    const k = ownKeys[i]!;
    if (!isSafeVariantKey(k)) continue;
    const slug = sanitizeSizePanelSlug(readOwn(slugs, k));
    if (!slug) continue;
    keys.push(k);
    map.set(k, slug);
  }
  return { keys, map };
}

function safeFiniteNonNegative(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const normalized = Object.is(value, -0) ? 0 : value;
  return normalized > 0 ? normalized : 0;
}

/**
 * Validates the JSON response payload of `/api/v1/rate/item-size/[slug]` using
 * plain-object and bounded-array guards before returning `ItemSizePanelData`.
 */
export function parseSizePanelPayload(json: unknown): ItemSizePanelData | null {
  if (!isPlainObject(json) || readOwn(json, 'ok') !== true) return null;
  const data = readOwn(json, 'data');
  if (!isPlainObject(data)) return null;

  const product = readOwn(data, 'product');
  const stats = readOwn(data, 'stats');
  const offers = readOwn(data, 'offers');
  const priceHistory = readOwn(data, 'priceHistory');
  if (
    !isPlainObject(product) ||
    !isPlainObject(stats) ||
    !isPlainObject(priceHistory)
  ) {
    return null;
  }

  let isOffersArr = false;
  try {
    isOffersArr =
      Array.isArray(offers) &&
      Number.isSafeInteger(offers.length) &&
      offers.length <= MAX_OFFERS_LEN;
  } catch {
    return null;
  }
  if (!isOffersArr) return null;

  const slug = sanitizeSizePanelSlug(readOwn(product, 'slug'));
  const name = readOwn(product, 'name');
  if (!slug || typeof name !== 'string') return null;

  const minPrice = readOwn(stats, 'minPrice');
  const maxPrice = readOwn(stats, 'maxPrice');
  const sellerCount = readOwn(stats, 'sellerCount');
  if (
    typeof minPrice !== 'number' ||
    !Number.isFinite(minPrice) ||
    typeof maxPrice !== 'number' ||
    !Number.isFinite(maxPrice) ||
    typeof sellerCount !== 'number' ||
    !Number.isFinite(sellerCount)
  ) {
    return null;
  }

  return data as unknown as ItemSizePanelData;
}

export function resolveSizePanelName(
  product: ItemSizePanelData['product'],
  locale: string
): string {
  if (!isPlainObject(product)) return '';
  const displayName = sanitizeInlineText(
    readOwn(product, 'display_name'),
    MAX_NAME_LEN
  );
  if (displayName) return displayName;

  const safeLocale = toFormatLocale(
    typeof locale === 'string' ? sanitizeInlineText(locale, 64) : 'vi'
  );
  const displayNames = readOwn(product, 'display_names');
  if (isPlainObject(displayNames)) {
    const localized = sanitizeInlineText(
      readOwn(displayNames, safeLocale),
      MAX_NAME_LEN
    );
    if (localized) return localized;
  }

  return sanitizeInlineText(readOwn(product, 'name'), MAX_NAME_LEN);
}

export type ItemSizePanelKind = 'strip' | 'history' | 'offers';

// The request in flight per size and locale, shared by the size's three panels.
// It is dropped once settled, so a later pick reads fresh data (the route
// itself is cached for 5 minutes).
const inFlight = new Map<string, Promise<ItemSizePanelData>>();

/**
 * Loads one size's panel payload, sharing the in-flight request across the
 * three sibling panels (`strip`, `history`, `offers`) without canceling on
 * single-panel unmount.
 */
export function loadSize(
  slug: string,
  locale: string
): Promise<ItemSizePanelData> {
  const safeSlug = sanitizeSizePanelSlug(slug);
  if (!safeSlug) return Promise.reject('invalid slug');
  slug = safeSlug;
  locale = typeof locale === 'string' ? sanitizeInlineText(locale, 64) : 'vi';
  const key = `${slug}\0${toFormatLocale(locale)}`;
  let load = inFlight.get(key);
  if (!load) {
    let req: Promise<Response>;
    try {
      req = fetch(itemSizePanelPath(slug, locale), { redirect: 'error' });
    } catch (err) {
      return Promise.reject(err);
    }
    load = req
      .then((res) => {
        if (!res || typeof res !== 'object' || !res.ok) {
          if (res && typeof res === 'object') cancelUnreadResponseBody(res);
          return Promise.reject(
            res && typeof res === 'object' ? res.status : 'bad response'
          );
        }
        return res.json();
      })
      .then((json: unknown) => {
        const parsed = parseSizePanelPayload(json);
        return parsed ?? Promise.reject('no data');
      });
    const settle = () => inFlight.delete(key);
    load.then(settle, settle);
    inFlight.set(key, load);
  }
  return load;
}

function useSizePanel(
  slug: string | undefined,
  attempt: number,
  locale: string
): {
  data: ItemSizePanelData | null;
  failed: boolean;
} {
  const resolvedLocale: SupportedRateLocale = toFormatLocale(locale);
  const [state, setState] = useState<{
    slug?: string;
    locale?: SupportedRateLocale;
    data: ItemSizePanelData | null;
    failed: boolean;
  }>({ data: null, failed: false });
  useEffect(() => {
    if (!slug) return;
    let live = true;
    loadSize(slug, resolvedLocale).then(
      (data) =>
        live && setState({ slug, locale: resolvedLocale, data, failed: false }),
      () =>
        live &&
        setState({ slug, locale: resolvedLocale, data: null, failed: true })
    );
    return () => {
      live = false;
    };
  }, [slug, attempt, resolvedLocale]);
  return state.slug === slug && state.locale === resolvedLocale
    ? { data: state.data, failed: state.failed }
    : { data: null, failed: false };
}

/** The price strip of one size, as the server renders it on the variant page. */
export function ItemSizePriceStrip({
  data,
  context,
}: {
  data: ItemSizePanelData;
  context: ItemSizeStripContext;
}) {
  const t = useTranslations('productDetail');
  const tSale = useTranslations('saleState');
  const locale = useLocale();
  const { stats, priceHistory, product } = data;
  const minPrice = safeFiniteNonNegative(stats?.minPrice);
  const maxPrice = safeFiniteNonNegative(stats?.maxPrice);
  const sellerCount = Math.trunc(safeFiniteNonNegative(stats?.sellerCount));
  const lowestEverPrice = safeFiniteNonNegative(priceHistory?.lowestEverPrice);
  const categorySlug = sanitizeSizePanelCategorySlug(context?.categoryPath);
  const priceFormatOptions = {
    categorySlug,
    priceUnit: context?.priceUnit,
  };
  const effectiveCurrency = resolveListingPriceCurrency({
    categorySlug,
    offers: data.offers,
  });
  return (
    <PriceStrip>
      <PriceStripHeader>
        <PriceStripLabel>
          {t('priceReferenceLabel', { count: sellerCount })}
        </PriceStripLabel>
        <PriceStripRow>
          <PriceStripValue>
            {minPrice > 0 ? (
              formatListingPrice(
                minPrice,
                effectiveCurrency,
                locale,
                priceFormatOptions
              )
            ) : data.saleStateKey ? (
              <span data-sale-state={data.saleState}>
                {tSale(data.saleStateKey)}
              </span>
            ) : (
              t('priceNoneInStock')
            )}
          </PriceStripValue>
          {minPrice > 0 && minPrice !== maxPrice && maxPrice > 0 && (
            <PriceStripRange>
              ~{' '}
              {formatListingPrice(
                maxPrice,
                effectiveCurrency,
                locale,
                priceFormatOptions
              )}
            </PriceStripRange>
          )}
          {lowestEverPrice > 0 && (
            <Badge variant="success">
              {hasListingUnitSuffix(
                effectiveCurrency,
                categorySlug,
                context?.priceUnit
              )
                ? t('allTimeLowBadgeCurrency', {
                    price: formatListingPrice(
                      lowestEverPrice,
                      effectiveCurrency,
                      locale,
                      priceFormatOptions
                    ),
                  })
                : t('allTimeLowBadge', {
                    price: formatNumber(lowestEverPrice, locale),
                  })}
            </Badge>
          )}
        </PriceStripRow>
      </PriceStripHeader>
      <PriceStripActions>
        {minPrice > 0 && (
          <PriceWatchButton
            slug={product.slug}
            name={resolveSizePanelName(product, locale)}
            brand={product.brand}
            categoryPath={context.categoryPath}
            thumbnail={product.image}
            currentMinPrice={minPrice}
            currency={effectiveCurrency}
            priceUnit={context.priceUnit}
            size="sm"
          />
        )}
        <Button variant="outline" size="sm" asChild>
          <a href="#pdv-price-history">
            {t('auditPriceBtn', { count: data.offers.length })}
          </a>
        </Button>
        <ProductShareAuditButton
          slug={product.slug}
          name={resolveSizePanelName(product, locale)}
          brand={product.brand}
          modelKey={product.model_key}
          userScore5={context.userScore5}
          expertScore10={context.expertScore10}
          authenticReviews={context.authenticReviews}
          minPriceVnd={minPrice}
          currency={effectiveCurrency}
          categorySlug={categorySlug}
          offerCount={sellerCount}
          keySpecLine={context.keySpecLine}
          radarSignal={data.radarSignal}
        />
      </PriceStripActions>
    </PriceStrip>
  );
}

/** The offer table of one size, as the server renders it on the variant page. */
export function ItemSizeOffers({ data }: { data: ItemSizePanelData }) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
  const displayName = resolveSizePanelName(data.product, locale);
  return (
    <>
      <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
        <div>
          <span className="rate-eyebrow mb-[4px] text-fg-secondary!">
            {t('offersEyebrow')}
          </span>
          <h2 className="mt-[0px]! mb-[0px]! flex items-center gap-[8px] text-[22px]! leading-[1.35]! font-bold! text-fg-primary!">
            <BsShieldCheck aria-hidden="true" />{' '}
            {t('offersTitle', { count: data.offers.length })}
          </h2>
        </div>
        <Badge variant="secondary">{t('offersMedianBadge')}</Badge>
      </div>
      {data.offers.length === 0 ? (
        <p className="mb-[0px]! text-[14px]! leading-[1.5]! text-fg-secondary!">
          {t('noOffersYet')}
        </p>
      ) : (
        <ProductOffersExplorer
          productName={displayName}
          productSlug={data.product.slug}
          offers={data.offers}
          byOffer={data.priceHistory.byOffer}
          radarSignal={data.radarSignal}
        />
      )}
    </>
  );
}

function renderSize(
  kind: ItemSizePanelKind,
  data: ItemSizePanelData,
  context: ItemSizeStripContext
): ReactNode {
  if (kind === 'strip')
    return <ItemSizePriceStrip data={data} context={context} />;
  if (kind === 'offers') return <ItemSizeOffers data={data} />;
  return <ItemSizePriceHistory data={data} context={context} />;
}

function ItemSizePriceHistory({
  data,
  context,
}: {
  data: ItemSizePanelData;
  context: ItemSizeStripContext;
}) {
  const locale = useLocale();
  const categorySlug = sanitizeSizePanelCategorySlug(context?.categoryPath);
  const minPrice = safeFiniteNonNegative(data.stats?.minPrice);
  const effectiveCurrency = resolveListingPriceCurrency({
    categorySlug,
    offers: data.offers,
  });
  return (
    <PriceHistorySection
      productName={resolveSizePanelName(data.product, locale)}
      categorySlug={categorySlug}
      currency={effectiveCurrency}
      // Its "current lowest" is the size's "from" price (DOS/Rate#1141).
      history={{
        ...data.priceHistory,
        currentMinPrice: minPrice > 0 ? minPrice : null,
      }}
      radarSignal={data.radarSignal}
      offers={data.offers}
    />
  );
}

/**
 * One panel slot of an Item with many sizes (DOS/Rate#1285): the default size
 * comes server-rendered; another size is loaded when it is picked and shown
 * with the same components. Keyed per size, so no panel state carries over.
 */
export default function ItemLazySizePanel({
  kind,
  defaultKey,
  defaultNode,
  slugs,
  context,
}: {
  kind: ItemSizePanelKind;
  defaultKey: string;
  defaultNode: ReactNode;
  /** variant_key to variant slug, every size of the Item. */
  slugs: Record<string, string>;
  context: ItemSizeStripContext;
}) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
  const safeDefault = isSafeVariantKey(defaultKey) ? defaultKey : '';
  const { keys: safeKeys, map: safeSlugMap } = extractSafeSizeSlugs(slugs);
  const selected = useSelectedVariant(safeKeys, safeDefault);
  const lazy = selected !== safeDefault;
  const [attempt, setAttempt] = useState(0);
  const { data, failed } = useSizePanel(
    lazy ? safeSlugMap.get(selected) : undefined,
    attempt,
    locale
  );
  if (!lazy) return <Fragment key={safeDefault}>{defaultNode}</Fragment>;
  if (data) {
    return (
      <Fragment key={selected}>{renderSize(kind, data, context)}</Fragment>
    );
  }
  return (
    <div
      key={selected}
      className={kind === 'strip' ? 'mb-[8px]' : 'py-[24px]'}
      aria-busy={!failed}
      role={failed ? 'alert' : undefined}
    >
      <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
        {failed ? t('sizePanelLoadFailed') : t('sizePanelLoading')}
        {failed && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-[8px]"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t('sizePanelRetry')}
          </Button>
        )}
      </p>
    </div>
  );
}
