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
