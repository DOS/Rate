import { pickClientMessages } from '@/lib/client-messages';
import CatalogMessagesProvider from './CatalogMessagesProvider';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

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
    out.productCard = messages.productCard;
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
