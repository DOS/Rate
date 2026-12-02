export const REVERSE_RELATED_TAB_PARAM = 'tab';
export const DEFAULT_REVERSE_RELATED_TAB = 'all';

export interface ReverseRelatedLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface ReverseRelatedHistoryLike {
  readonly state: unknown;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

const UNSAFE_TAB_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function toSearchParams(search: string | URLSearchParams): URLSearchParams {
  return typeof search === 'string'
    ? new URLSearchParams(search)
    : new URLSearchParams(search.toString());
}

/**
 * Normalizes a `tab` query value into a safe lowercase category slug, returning
 * `null` for empty, `'all'`, or malformed/unsafe values.
 */
export function sanitizeReverseRelatedTab(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (/\p{Cc}/u.test(raw)) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === DEFAULT_REVERSE_RELATED_TAB) return null;
  if (UNSAFE_TAB_KEYS.has(cleaned)) return null;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Parses and validates `?tab=<category>` against the entity's available tab
 * category slugs, falling back to `null` (default `'all'`) when missing or invalid.
 */
export function parseReverseRelatedTabParam(
  search: string | URLSearchParams,
  availableCategorySlugs: readonly string[]
): string | null {
  const params = toSearchParams(search);
  const candidate = sanitizeReverseRelatedTab(
    params.get(REVERSE_RELATED_TAB_PARAM)
  );
  if (!candidate || !Array.isArray(availableCategorySlugs)) return null;
  const allowed = new Set(
    availableCategorySlugs
      .map((slug) => sanitizeReverseRelatedTab(slug))
      .filter((slug): slug is string => slug !== null)
  );
  return allowed.has(candidate) ? candidate : null;
}

export function hasReverseRelatedTabParam(
  search: string | URLSearchParams
): boolean {
  return toSearchParams(search).has(REVERSE_RELATED_TAB_PARAM);
}

/**
 * Merges the active reverse-relation category tab into existing query params,
 * omitting the default `'all'` state (`null`) while preserving unrelated params.
 */
export function mergeReverseRelatedTabSearchParams(
  currentSearch: string | URLSearchParams,
  activeTab: string | null
): URLSearchParams {
  const params = toSearchParams(currentSearch);
  const cleanTab = sanitizeReverseRelatedTab(activeTab);
  if (cleanTab) {
    params.set(REVERSE_RELATED_TAB_PARAM, cleanTab);
  } else {
    params.delete(REVERSE_RELATED_TAB_PARAM);
  }
  return params;
}

/**
 * Builds the next `history.replaceState` URL from a location-like object,
 * preserving pathname, unrelated query parameters, and URL hash.
 */
export function buildReverseRelatedTabHistoryUrl(
  locationLike: ReverseRelatedLocationLike,
  activeTab: string | null
): string {
  const nextParams = mergeReverseRelatedTabSearchParams(
    locationLike.search,
    activeTab
  );
  const qs = nextParams.toString();
  return `${locationLike.pathname}${qs ? `?${qs}` : ''}${locationLike.hash}`;
}

/**
 * Syncs the active product tab to browser history via `replaceState` only when
 * needed, preserving `history.state`, unrelated params, and hash.
 */
export function syncReverseRelatedTabHistory(
  locationLike: ReverseRelatedLocationLike,
  historyLike: ReverseRelatedHistoryLike,
  activeTab: string | null
): boolean {
  const cleanTab = sanitizeReverseRelatedTab(activeTab);
  if (!hasReverseRelatedTabParam(locationLike.search) && cleanTab === null) {
    return false;
  }
  const currentHref = `${locationLike.pathname}${locationLike.search}${locationLike.hash}`;
  const nextHref = buildReverseRelatedTabHistoryUrl(locationLike, cleanTab);
  if (nextHref === currentHref) {
    return false;
  }
  historyLike.replaceState(historyLike.state, '', nextHref);
  return true;
}
