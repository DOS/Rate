import 'server-only';
import type { MasterProduct } from '@repo/shared-data';
import type { CanonicalCategorySlug } from '@/lib/rate-domain';
import {
  HAS_LONE_SURROGATE_RE,
  CONTROL_CHARS_RE,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import type { ItemCatalogRow } from '@/lib/item-directory';

export const VALID_DEAL_ROW_CATEGORIES: ReadonlySet<CanonicalCategorySlug> =
  new Set<CanonicalCategorySlug>([
    'smartphones',
    'tablets',
    'laptops',
    'smartwatches',
    'earbuds',
    'tvs',
    'air-conditioners',
    'refrigerators',
    'washing-machines',
    'air-purifiers',
    'bank-savings',
    'internet-telecom',
    'credit-cards',
    'supplements',
    'cosmetics',
    'mother-baby',
    'monitors',
    'cameras',
    'vps-hosting',
  ]);

/**
 * Parses a category query value for `/api/deals-rows`, returning `null` for
 * missing, malformed, unsafe, or non-deal categories.
 */
export function parseDealsRowCategory(
  raw: string | null
): CanonicalCategorySlug | null {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const slug = raw.replace(CONTROL_CHARS_RE, '').trim().toLowerCase();
  if (!slug || UNSAFE_OBJECT_KEYS.has(slug)) return null;
  return VALID_DEAL_ROW_CATEGORIES.has(slug as CanonicalCategorySlug)
    ? (slug as CanonicalCategorySlug)
    : null;
}

/**
 * Restores each Item row's `max_price` to its standing (cheapest) variant's
 * own `max_price`. `DealFinderWorkspace` reports `max_price - min_price` as
 * cross-platform savings, so multi-capacity Item ranges from `groupRowsByItem`
 * would otherwise show storage-tier gaps as false discounts (DOS/Rate#7075).
 */
export function restoreStandingVariantMaxPrice(
  rows: readonly MasterProduct[],
  grouped: readonly ItemCatalogRow[]
): MasterProduct[] {
  if (grouped === rows) return rows as MasterProduct[];
  const variantById = new Map(rows.map((r) => [r.id, r]));
  return grouped.map((row) => {
    if (!row.item_slug || !row.id) return row;
    const standing = variantById.get(row.id);
    if (!standing) return row;
    const min = Number(row.min_price) || 0;
    const rawStandingMax = Number(standing.max_price);
    const standingMax =
      Number.isFinite(rawStandingMax) && rawStandingMax > 0
        ? Math.max(rawStandingMax, min)
        : min;
    return standingMax === row.max_price
      ? row
      : { ...row, max_price: standingMax };
  });
}
