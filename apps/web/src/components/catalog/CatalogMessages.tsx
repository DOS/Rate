import { pickClientMessages } from '@/lib/client-messages';
import CatalogMessagesProvider from './CatalogMessagesProvider';
import { isPlainRecord, setOwnProperty } from '@/lib/client-guards';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

// Legacy productCard keys no longer rendered by ProductCard after Wave 86
// decluttering (DOS/Rate#4339, DOS/Rate#4649, pruned in DOS/Rate#4658).
const UNUSED_PRODUCT_CARD_CLIENT_KEYS: ReadonlySet<string> = new Set([
  'sources',
  'noImage',
  'sizesLabel',
  'plansLabel',
  'optionsLabel',
  'fallbackProductBrandCat',
  'fallbackProductCat',
  'fallbackProductBrand',
  'fallbackPlaceBrandCat',
  'fallbackPlaceCat',
  'fallbackServiceBrandCat',
  'fallbackServiceCat',
  'fallbackOrgCat',
  'fallbackGeneric',
]);

/**
 * Picks ONLY the catalog-specific client message delta (`catalog.sidebar`,
 * `catalog.toolbar`, active `catalog.schemas.<slug>`, `productCard`, and
 * `saleState`). Shared keys (`rate.nav`, `rate.assistant`, `errors.global`,
 * `compare.*`, `deals.radarBadge*`, `watchlist.*`, `starRating`) stay on
 * LocaleLayout's root NextIntlClientProvider and are merged on the client
 * via CatalogMessagesProvider (DOS/Rate#4598).
 */
export function pickCatalogClientMessages(
  messages: Record<string, unknown>,
  categorySlug?: string
): Record<string, unknown> {
  if (!isPlainRecord(messages)) return {};
  const picked = pickClientMessages(messages, 'catalog', { categorySlug });
  const out: Record<string, unknown> = {};

  if (isPlainRecord(picked.catalog)) {
    out.catalog = picked.catalog;
  }
  if (isPlainRecord(messages.productCard)) {
    const filteredProductCard: Record<string, unknown> = {};
    for (const key of Object.keys(messages.productCard)) {
      if (
        UNSAFE_KEYS.has(key) ||
        UNUSED_PRODUCT_CARD_CLIENT_KEYS.has(key) ||
        !Object.hasOwn(messages.productCard, key)
      ) {
        continue;
      }
      setOwnProperty(filteredProductCard, key, messages.productCard[key]);
    }
    if (Object.keys(filteredProductCard).length > 0) {
      out.productCard = filteredProductCard;
    }
  }
  if (isPlainRecord(messages.saleState)) {
    out.saleState = messages.saleState;
  }

  return out;
}

/**
 * Scoped delta message provider for category directory pages. Avoids
 * duplicating LocaleLayout's ~7.6 KB shared message bundle in RSC Flight
 * while supplying `productCard`, `saleState`, and category-scoped `catalog`
 * messages to catalog client components (DOS/Rate#4598).
 */
export default function CatalogMessages({
  messages,
  categorySlug,
  children,
}: {
  readonly messages: Record<string, unknown>;
  readonly categorySlug?: string;
  readonly children?: React.ReactNode;
}) {
  return (
    <CatalogMessagesProvider
      messages={pickCatalogClientMessages(messages, categorySlug)}
    >
      {children}
    </CatalogMessagesProvider>
  );
}
