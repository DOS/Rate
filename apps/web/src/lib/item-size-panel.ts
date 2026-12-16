/**
 * One size of an Item page as the browser loads it on demand (DOS/Rate#1285).
 * An Item with many sizes renders only its default size on the server; the
 * other sizes come from `/api/v1/rate/item-size/{variant slug}` when picked,
 * so the RSC payload does not grow with every size (#1281 measured about
 * 30 KB per size). Types and the trigger only: no server code.
 */
import type { ExpertScoreOrigin } from './expert-citations';
import type {
  MasterProductPriceHistorySummary,
  MerchantOffer,
} from './rate-api';
import type { RadarSignal } from './deal-radar';
import { toFormatLocale } from './locale-format';
import type { LocalizedDisplayNames } from './product-display-title';
import type { SaleState } from './sale-state';

export interface ItemSizePanelData {
  product: {
    id: string;
    slug: string;
    name: string;
    display_name?: string;
    display_names?: LocalizedDisplayNames;
    brand: string;
    model_key: string;
    image: string | null;
  };
  offers: MerchantOffer[];
  priceHistory: MasterProductPriceHistorySummary;
  radarSignal: RadarSignal;
  stats: { minPrice: number; maxPrice: number; sellerCount: number };
  saleState: SaleState;
  /** The `saleState` message key when the size is not on sale, else null. */
  saleStateKey: string | null;
}

/** Item-level facts every size's price strip shows the same. */
export interface ItemSizeStripContext {
  categoryPath: string;
  priceUnit?: string | null;
  userScore5: number;
  expertScore10: number | null;
  isAutomatedBenchmark?: boolean;
  expertScoreOrigin?: ExpertScoreOrigin | null;
  authenticReviews: number;
  keySpecLine: string;
}

/** More sizes than this load on demand. */
const LAZY_ITEM_SIZES_ABOVE = 4;
/** Or when the other sizes' panel data would add about this many bytes. */
const LAZY_ITEM_PANEL_BYTES = 150_000;

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function safeFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Whether an Item page loads its other sizes on demand: above 4 sizes, or
 * when the other sizes' offers and history would add about 150 KB.
 */
export function shouldLazyLoadSizes(
  sizeCount: number,
  otherSizesBytes: number
): boolean {
  const count = safeFiniteNumber(sizeCount);
  if (count === null || count <= 1) return false;
  if (count > LAZY_ITEM_SIZES_ABOVE) return true;
  const bytes = safeFiniteNumber(otherSizesBytes);
  return bytes !== null && bytes >= LAZY_ITEM_PANEL_BYTES;
}

const MAX_VARIANT_SLUG_LEN = 512;
const MAX_LOCALE_INPUT_LEN = 128;

/** The size panel route of a variant slug. */
export function itemSizePanelPath(
  variantSlug: string,
  locale?: string
): string {
  const boundedSlug =
    typeof variantSlug === 'string'
      ? variantSlug.length > MAX_VARIANT_SLUG_LEN
        ? variantSlug.slice(0, MAX_VARIANT_SLUG_LEN)
        : variantSlug
      : '';
  const safeSlug = sanitizeLoneSurrogates(boundedSlug);
  const base = `/api/v1/rate/item-size/${encodeURIComponent(safeSlug)}`;
  if (typeof locale !== 'string') return base;
  const boundedLocale =
    locale.length > MAX_LOCALE_INPUT_LEN
      ? locale.slice(0, MAX_LOCALE_INPUT_LEN)
      : locale;
  const cleanLocale = sanitizeLoneSurrogates(boundedLocale).trim();
  if (!cleanLocale) return base;
  return `${base}?locale=${encodeURIComponent(toFormatLocale(cleanLocale))}`;
}
