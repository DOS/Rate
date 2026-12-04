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

export function resolveSizePanelName(
  product: ItemSizePanelData['product'],
  locale: string
): string {
  return (
    product.display_name?.trim() ||
    product.display_names?.[toFormatLocale(locale)]?.trim() ||
    product.name
  );
}

export type ItemSizePanelKind = 'strip' | 'history' | 'offers';

// The request in flight per size and locale, shared by the size's three panels.
// It is dropped once settled, so a later pick reads fresh data (the route
// itself is cached for 5 minutes).
const inFlight = new Map<string, Promise<ItemSizePanelData>>();

/**
 * Loads one size's panel payload, sharing the in-flight request across the
 * three sibling panels (`strip`, `history`, `offers`) without aborting on
 * single-panel unmount.
 */
export function loadSize(
  slug: string,
  locale: string
): Promise<ItemSizePanelData> {
  const key = `${slug}\0${toFormatLocale(locale)}`;
  let load = inFlight.get(key);
  if (!load) {
    load = fetch(itemSizePanelPath(slug, locale), { redirect: 'error' })
      .then((res) => {
        if (!res.ok) {
          cancelUnreadResponseBody(res);
          return Promise.reject(res.status);
        }
        return res.json();
      })
      .then((json: { ok?: boolean; data?: ItemSizePanelData }) =>
        json?.ok && json.data ? json.data : Promise.reject('no data')
      );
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
  const categorySlug = context.categoryPath.replace(/^\/+/, '');
  const priceFormatOptions = {
    categorySlug,
    priceUnit: context.priceUnit,
  };
  const effectiveCurrency = resolveListingPriceCurrency({
    categorySlug,
    offers: data.offers,
  });
  return (
    <PriceStrip>
      <PriceStripHeader>
        <PriceStripLabel>
          {t('priceReferenceLabel', { count: stats.sellerCount })}
        </PriceStripLabel>
        <PriceStripRow>
          <PriceStripValue>
            {stats.minPrice > 0 ? (
              formatListingPrice(
                stats.minPrice,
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
          {stats.minPrice > 0 && stats.minPrice !== stats.maxPrice && (
            <PriceStripRange>
              ~{' '}
              {formatListingPrice(
                stats.maxPrice,
                effectiveCurrency,
                locale,
                priceFormatOptions
              )}
            </PriceStripRange>
          )}
          {priceHistory.lowestEverPrice != null &&
            priceHistory.lowestEverPrice > 0 && (
              <Badge variant="success">
                {hasListingUnitSuffix(
                  effectiveCurrency,
                  categorySlug,
                  context.priceUnit
                )
                  ? t('allTimeLowBadgeCurrency', {
                      price: formatListingPrice(
                        priceHistory.lowestEverPrice,
                        effectiveCurrency,
                        locale,
                        priceFormatOptions
                      ),
                    })
                  : t('allTimeLowBadge', {
                      price: formatNumber(priceHistory.lowestEverPrice, locale),
                    })}
              </Badge>
            )}
        </PriceStripRow>
      </PriceStripHeader>
      <PriceStripActions>
        {stats.minPrice > 0 && (
          <PriceWatchButton
            slug={product.slug}
            name={resolveSizePanelName(product, locale)}
            brand={product.brand}
            categoryPath={context.categoryPath}
            thumbnail={product.image}
            currentMinPrice={stats.minPrice}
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
          minPriceVnd={stats.minPrice}
          currency={effectiveCurrency}
          categorySlug={categorySlug}
          offerCount={stats.sellerCount}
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
  const categorySlug = context.categoryPath.replace(/^\/+/, '');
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
        currentMinPrice: data.stats.minPrice > 0 ? data.stats.minPrice : null,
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
  const selected = useSelectedVariant(Object.keys(slugs), defaultKey);
  const lazy = selected !== defaultKey;
  const [attempt, setAttempt] = useState(0);
  const { data, failed } = useSizePanel(
    lazy ? slugs[selected] : undefined,
    attempt,
    locale
  );
  if (!lazy) return <Fragment key={defaultKey}>{defaultNode}</Fragment>;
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
