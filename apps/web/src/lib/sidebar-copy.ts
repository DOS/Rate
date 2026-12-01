import type { CategoryFilterSchema } from './category-filters';

const COMPUTE_CHIPSET_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
]);

export type SidebarKeywordHeaderKey =
  'sidebar.keywordChipsetHeader' | 'sidebar.keywordHeader';

export type SidebarBrandHeaderKey =
  | 'sidebar.brandHeader'
  | 'sidebar.providerHeader'
  | 'sidebar.retailBrandHeader'
  | 'sidebar.placeBrandHeader'
  | 'sidebar.organizationHeader';

const SIDEBAR_BRAND_HEADER_BY_DIRECTORY: Record<
  CategoryFilterSchema['directorySlug'],
  SidebarBrandHeaderKey
> = {
  tech_electronics: 'sidebar.brandHeader',
  services: 'sidebar.providerHeader',
  retail: 'sidebar.retailBrandHeader',
  places: 'sidebar.placeBrandHeader',
  organizations: 'sidebar.organizationHeader',
};

/**
 * Compute and wearable categories expose chipset search copy in the sidebar,
 * while appliances, services, retail, and places use generic keyword copy.
 */
export function resolveSidebarKeywordHeaderKey(
  categorySlug: string | null | undefined
): SidebarKeywordHeaderKey {
  if (typeof categorySlug !== 'string') return 'sidebar.keywordHeader';
  const normalized = categorySlug
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  return COMPUTE_CHIPSET_CATEGORY_SLUGS.has(normalized)
    ? 'sidebar.keywordChipsetHeader'
    : 'sidebar.keywordHeader';
}

/**
 * Selects the directory-aware brand/provider/chain heading key for the sidebar
 * filter block based on `schema.directorySlug`.
 */
export function resolveSidebarBrandHeaderKey(
  directorySlug:
    CategoryFilterSchema['directorySlug'] | string | null | undefined
): SidebarBrandHeaderKey {
  if (
    typeof directorySlug === 'string' &&
    Object.hasOwn(SIDEBAR_BRAND_HEADER_BY_DIRECTORY, directorySlug)
  ) {
    return SIDEBAR_BRAND_HEADER_BY_DIRECTORY[
      directorySlug as CategoryFilterSchema['directorySlug']
    ];
  }
  return 'sidebar.brandHeader';
}

/**
 * Sanitizes comma-separated relation filter tokens (`?rel_<type>=slug,uuid`)
 * keeping slugs up to 120 characters to match `item-relations.ts` (#2082).
 */
export function sanitizeSidebarRelationValues(
  raw: string | null | undefined
): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const clean = part
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .slice(0, 120);
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * Toggles a sidebar relation facet (`?rel_<type>=...`) while preserving slugs
 * up to 120 characters and removing both slug and UUID forms case-insensitively
 * so URL-seeded `?rel_<type>=<uuid>` filters uncheck reliably (#2082).
 */
export function applySidebarRelationToggle(
  params: URLSearchParams,
  paramKey: string,
  targetSlug: string,
  targetItemId = ''
): void {
  const cleanSlug = targetSlug
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .slice(0, 120);
  const cleanItemId = targetItemId
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .slice(0, 120);
  if (!cleanSlug || cleanSlug.includes(',')) return;
  const existing = sanitizeSidebarRelationValues(params.get(paramKey));
  const slugLower = cleanSlug.toLowerCase();
  const idLower = cleanItemId.toLowerCase();
  const has = existing.some((x) => {
    const lx = x.toLowerCase();
    return lx === slugLower || (idLower !== '' && lx === idLower);
  });
  const next = has
    ? existing.filter((x) => {
        const lx = x.toLowerCase();
        return lx !== slugLower && (idLower === '' || lx !== idLower);
      })
    : [...existing, cleanSlug];
  if (next.length > 0) {
    params.set(paramKey, next.join(','));
  } else {
    params.delete(paramKey);
  }
}
