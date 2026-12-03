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

const SIDEBAR_ADMIN_CODE_RE = /^[a-z0-9_-]{1,64}$/;
const UNSAFE_SIDEBAR_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function sanitizeSidebarAdminCode(
  raw: string | null | undefined
): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  if (
    !clean ||
    UNSAFE_SIDEBAR_KEYS.has(clean) ||
    !SIDEBAR_ADMIN_CODE_RE.test(clean)
  ) {
    return null;
  }
  return clean;
}

/**
 * Selects or clears `?province=<code>` and ALWAYS clears `?district` when
 * switching or clearing provinces so cross-province district slugs never collide.
 */
export function applySidebarProvinceSelect(
  params: URLSearchParams,
  provinceCode: string | null
): void {
  const clean = sanitizeSidebarAdminCode(provinceCode);
  const current = sanitizeSidebarAdminCode(params.get('province'));
  params.delete('district');
  if (!clean || clean === current) {
    params.delete('province');
  } else {
    params.set('province', clean);
  }
}

/**
 * Selects or clears `?district=<code>` only when a province is currently active.
 */
export function applySidebarDistrictSelect(
  params: URLSearchParams,
  districtCode: string | null
): void {
  const currentProvince = sanitizeSidebarAdminCode(params.get('province'));
  if (!currentProvince) {
    params.delete('district');
    return;
  }
  const clean = sanitizeSidebarAdminCode(districtCode);
  const currentDistrict = sanitizeSidebarAdminCode(params.get('district'));
  if (!clean || clean === currentDistrict) {
    params.delete('district');
  } else {
    params.set('district', clean);
  }
}

/**
 * Selects or clears `?sector=<place-category-slug>` on `/chains`.
 */
export function applySidebarSectorSelect(
  params: URLSearchParams,
  sectorSlug: string | null
): void {
  const clean = sanitizeSidebarAdminCode(sectorSlug);
  const current = sanitizeSidebarAdminCode(params.get('sector'));
  if (!clean || clean === current) {
    params.delete('sector');
  } else {
    params.set('sector', clean);
  }
}

/**
 * Selects or clears `?type=<provider_type>` on `/banks`, `/hosting-providers`,
 * or `/telecom-providers`.
 */
export function applySidebarProviderTypeSelect(
  params: URLSearchParams,
  providerType: string | null
): void {
  const clean = sanitizeSidebarAdminCode(providerType);
  const current = sanitizeSidebarAdminCode(params.get('type'));
  if (!clean || clean === current) {
    params.delete('type');
  } else {
    params.set('type', clean);
  }
}

/**
 * Selects or clears `?type=<bank_type>` on `/banks`.
 */
export function applySidebarBankTypeSelect(
  params: URLSearchParams,
  bankType: string | null
): void {
  applySidebarProviderTypeSelect(params, bankType);
}
