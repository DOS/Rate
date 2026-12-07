import type { CategoryFilterSchema } from './category-filters';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const SIDEBAR_ADMIN_CODE_RE = /^[a-z0-9_-]{1,64}$/;

const MAX_SLUG_RAW_LEN = 256;
const MAX_RELATION_RAW_LEN = 8_192;
const MAX_RELATION_TOKEN_LEN = 120;
const MAX_RELATION_VALUES = 20;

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

const SIDEBAR_BRAND_HEADER_BY_DIRECTORY: ReadonlyMap<
  string,
  SidebarBrandHeaderKey
> = new Map<string, SidebarBrandHeaderKey>([
  ['tech_electronics', 'sidebar.brandHeader'],
  ['services', 'sidebar.providerHeader'],
  ['retail', 'sidebar.retailBrandHeader'],
  ['places', 'sidebar.placeBrandHeader'],
  ['organizations', 'sidebar.organizationHeader'],
]);

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function cleanBoundedText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const bounded = raw.length > maxLen ? raw.slice(0, maxLen) : raw;
  const cleaned = sanitizeLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return sanitizeLoneSurrogates(cleaned.slice(0, maxLen));
}

function safeParamsGet(params: unknown, key: string): string | null {
  if (params === null || typeof params !== 'object') return null;
  try {
    const fn = (params as URLSearchParams).get;
    if (typeof fn !== 'function') return null;
    const val = fn.call(params, key);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function safeParamsSet(params: unknown, key: string, value: string): void {
  if (params === null || typeof params !== 'object') return;
  try {
    const fn = (params as URLSearchParams).set;
    if (typeof fn !== 'function') return;
    fn.call(params, key, value);
  } catch {
    // Ignore revoked Proxies or throwing custom URLSearchParams implementations.
  }
}

function safeParamsDelete(params: unknown, key: string): void {
  if (params === null || typeof params !== 'object') return;
  try {
    const fn = (params as URLSearchParams).delete;
    if (typeof fn !== 'function') return;
    fn.call(params, key);
  } catch {
    // Ignore revoked Proxies or throwing custom URLSearchParams implementations.
  }
}

/**
 * Compute and wearable categories expose chipset search copy in the sidebar,
 * while appliances, services, retail, and places use generic keyword copy.
 */
export function resolveSidebarKeywordHeaderKey(
  categorySlug: string | null | undefined
): SidebarKeywordHeaderKey {
  const normalized = cleanBoundedText(
    categorySlug,
    MAX_SLUG_RAW_LEN
  ).toLowerCase();
  if (!normalized || UNSAFE_KEYS.has(normalized)) {
    return 'sidebar.keywordHeader';
  }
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
  if (typeof directorySlug !== 'string') return 'sidebar.brandHeader';
  const cleaned = sanitizeLoneSurrogates(
    directorySlug.length > MAX_SLUG_RAW_LEN
      ? directorySlug.slice(0, MAX_SLUG_RAW_LEN)
      : directorySlug
  );
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) return 'sidebar.brandHeader';
  return (
    SIDEBAR_BRAND_HEADER_BY_DIRECTORY.get(cleaned) ?? 'sidebar.brandHeader'
  );
}

/**
 * Sanitizes comma-separated relation filter tokens (`?rel_<type>=slug,uuid`)
 * keeping slugs up to 120 characters to match `item-relations.ts` (#2082).
 */
export function sanitizeSidebarRelationValues(
  raw: string | null | undefined
): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  const boundedRaw =
    raw.length > MAX_RELATION_RAW_LEN
      ? raw.slice(0, MAX_RELATION_RAW_LEN)
      : raw;
  if (!boundedRaw.trim()) return [];
  const parts = boundedRaw.split(',');
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    const stripped = sanitizeLoneSurrogates(part)
      .replace(CONTROL_CHARS_GLOBAL_RE, '')
      .trim();
    const clean =
      stripped.length > MAX_RELATION_TOKEN_LEN
        ? sanitizeLoneSurrogates(stripped.slice(0, MAX_RELATION_TOKEN_LEN))
        : stripped;
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (UNSAFE_KEYS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    appendItem(out, clean);
    if (out.length >= MAX_RELATION_VALUES) break;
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
  const safeParamKey = cleanBoundedText(paramKey, MAX_SLUG_RAW_LEN);
  if (!safeParamKey || UNSAFE_KEYS.has(safeParamKey.toLowerCase())) return;
  const cleanSlug = cleanBoundedText(targetSlug, MAX_RELATION_TOKEN_LEN);
  const cleanItemId = cleanBoundedText(targetItemId, MAX_RELATION_TOKEN_LEN);
  if (
    !cleanSlug ||
    cleanSlug.includes(',') ||
    UNSAFE_KEYS.has(cleanSlug.toLowerCase())
  ) {
    return;
  }
  const existing = sanitizeSidebarRelationValues(
    safeParamsGet(params, safeParamKey)
  );
  const slugLower = cleanSlug.toLowerCase();
  const idLower = cleanItemId.toLowerCase();
  let has = false;
  for (let i = 0; i < existing.length; i += 1) {
    const lx = (existing[i] ?? '').toLowerCase();
    if (lx === slugLower || (idLower !== '' && lx === idLower)) {
      has = true;
      break;
    }
  }
  const next: string[] = [];
  if (has) {
    for (let i = 0; i < existing.length; i += 1) {
      const item = existing[i]!;
      const lx = item.toLowerCase();
      if (lx !== slugLower && (idLower === '' || lx !== idLower)) {
        appendItem(next, item);
      }
    }
  } else {
    for (let i = 0; i < existing.length; i += 1) {
      appendItem(next, existing[i]!);
    }
    if (next.length < MAX_RELATION_VALUES) {
      appendItem(next, cleanSlug);
    }
  }
  if (next.length > 0) {
    safeParamsSet(params, safeParamKey, next.join(','));
  } else {
    safeParamsDelete(params, safeParamKey);
  }
}

export function sanitizeSidebarAdminCode(
  raw: string | null | undefined
): string | null {
  const clean = cleanBoundedText(raw, MAX_SLUG_RAW_LEN).toLowerCase();
  if (!clean || UNSAFE_KEYS.has(clean) || !SIDEBAR_ADMIN_CODE_RE.test(clean)) {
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
  const current = sanitizeSidebarAdminCode(safeParamsGet(params, 'province'));
  safeParamsDelete(params, 'district');
  if (!clean || clean === current) {
    safeParamsDelete(params, 'province');
  } else {
    safeParamsSet(params, 'province', clean);
  }
}

/**
 * Selects or clears `?district=<code>` only when a province is currently active.
 */
export function applySidebarDistrictSelect(
  params: URLSearchParams,
  districtCode: string | null
): void {
  const currentProvince = sanitizeSidebarAdminCode(
    safeParamsGet(params, 'province')
  );
  if (!currentProvince) {
    safeParamsDelete(params, 'district');
    return;
  }
  const clean = sanitizeSidebarAdminCode(districtCode);
  const currentDistrict = sanitizeSidebarAdminCode(
    safeParamsGet(params, 'district')
  );
  if (!clean || clean === currentDistrict) {
    safeParamsDelete(params, 'district');
  } else {
    safeParamsSet(params, 'district', clean);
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
  const current = sanitizeSidebarAdminCode(safeParamsGet(params, 'sector'));
  if (!clean || clean === current) {
    safeParamsDelete(params, 'sector');
  } else {
    safeParamsSet(params, 'sector', clean);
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
  const current = sanitizeSidebarAdminCode(safeParamsGet(params, 'type'));
  if (!clean || clean === current) {
    safeParamsDelete(params, 'type');
  } else {
    safeParamsSet(params, 'type', clean);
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
