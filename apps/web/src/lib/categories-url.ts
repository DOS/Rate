import {
  CONTROL_CHARS_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import {
  LEADERBOARD_MACRO_GROUP_ORDER,
  type LeaderboardMacroGroupId,
} from '@/lib/leaderboard-hub';

export const CANONICAL_CATEGORIES_PATH = '/categories';
export const MAX_CATEGORIES_QUERY_LENGTH = 120;

const MAX_CATEGORIES_SEARCH_LENGTH = 16_384;
const MAX_CATEGORIES_URL_PART_LENGTH = 2_048;
const MAX_CATEGORIES_SEARCH_PARAMS = 128;
const MAX_MANAGED_GROUP_RAW_LENGTH = 128;
const MAX_MANAGED_QUERY_RAW_LENGTH = MAX_CATEGORIES_QUERY_LENGTH * 4;

const CANONICAL_CATEGORIES_PATH_RE = /^(?:\/(vi|en|cs))?\/categories\/?$/i;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\uFFFD]+/g;
const HAS_CONTROL_OR_BIDI_RE =
  /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;

const CANONICAL_MACRO_GROUP_BY_LOWER: ReadonlyMap<
  string,
  LeaderboardMacroGroupId
> = new Map(
  LEADERBOARD_MACRO_GROUP_ORDER.map((id) => [id.toLowerCase(), id] as const)
);

export type CategoryGroupFilter = LeaderboardMacroGroupId | 'all';

export interface CategoriesUrlState {
  readonly group: CategoryGroupFilter;
  readonly q: string;
}

export const DEFAULT_CATEGORIES_URL_STATE: CategoriesUrlState = Object.freeze({
  group: 'all',
  q: '',
});

export interface CategoriesLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash?: string;
  readonly origin?: string;
}

export interface CategoriesHistoryLike {
  readonly state: unknown;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

export interface CategoriesNavigationLike {
  addEventListener: (type: 'currententrychange', listener: () => void) => void;
  removeEventListener: (
    type: 'currententrychange',
    listener: () => void
  ) => void;
}

export interface CategoriesAnchorLike {
  getAttribute?: (name: string) => string | null;
}

export interface CategoriesClickEventLike {
  readonly target?: {
    closest?: (selector: string) => CategoriesAnchorLike | null;
  } | null;
}

export interface CategoriesDocumentLike {
  addEventListener: (
    type: 'click',
    listener: (event: CategoriesClickEventLike) => void
  ) => void;
  removeEventListener: (
    type: 'click',
    listener: (event: CategoriesClickEventLike) => void
  ) => void;
}

export interface CategoriesPopStateWindowLike {
  readonly location?: CategoriesLocationLike | null;
  readonly navigation?: CategoriesNavigationLike | null;
  readonly document?: CategoriesDocumentLike | null;
  addEventListener: (type: 'popstate', listener: () => void) => void;
  removeEventListener: (type: 'popstate', listener: () => void) => void;
}

export function sanitizeCategoryGroupParam(
  raw: unknown,
  allowedGroups?: ReadonlySet<string> | null
): CategoryGroupFilter {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > 64 ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    HAS_CONTROL_OR_BIDI_RE.test(raw)
  ) {
    return 'all';
  }
  const trimmed = raw.trim();
  if (!trimmed) return 'all';
  const lower = trimmed.toLowerCase();
  if (lower === 'all' || UNSAFE_OBJECT_KEYS.has(lower)) {
    return 'all';
  }
  const canonical = CANONICAL_MACRO_GROUP_BY_LOWER.get(lower);
  if (!canonical) {
    return 'all';
  }
  if (allowedGroups && !allowedGroups.has(canonical)) {
    return 'all';
  }
  return canonical;
}

export function sanitizeCategorySearchQuery(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const bounded = sliceUtf16Safe(raw, MAX_MANAGED_QUERY_RAW_LENGTH);
  // Strip lone UTF-16 surrogates BEFORE control/bidi chars so adjacent code
  // units separated by stripped characters cannot coalesce into a pair.
  const cleaned = stripLoneSurrogates(bounded)
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceUtf16Safe(cleaned, MAX_CATEGORIES_QUERY_LENGTH).trim();
}

export function isCategoriesPathname(rawPathname: unknown): boolean {
  if (
    typeof rawPathname !== 'string' ||
    rawPathname.length === 0 ||
    rawPathname.length > MAX_CATEGORIES_URL_PART_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawPathname) ||
    HAS_CONTROL_OR_BIDI_RE.test(rawPathname) ||
    rawPathname.includes('\\') ||
    rawPathname.includes('?') ||
    rawPathname.includes('#')
  ) {
    return false;
  }
  return CANONICAL_CATEGORIES_PATH_RE.test(rawPathname.trim());
}

export function normalizeCategoriesPathname(rawPathname: unknown): string {
  if (!isCategoriesPathname(rawPathname)) {
    return CANONICAL_CATEGORIES_PATH;
  }
  const match = CANONICAL_CATEGORIES_PATH_RE.exec(
    (rawPathname as string).trim()
  );
  const locale = match?.[1]?.toLowerCase();
  return locale
    ? `/${locale}${CANONICAL_CATEGORIES_PATH}`
    : CANONICAL_CATEGORIES_PATH;
}

function toBoundedSearchParams(
  search: string | URLSearchParams | null | undefined,
  options?: { readonly includeUnsafeManaged?: boolean }
): URLSearchParams {
  if (!search) return new URLSearchParams();
  let source: URLSearchParams;
  if (search instanceof URLSearchParams) {
    source = search;
  } else if (typeof search === 'string') {
    const trimmed =
      search.length > MAX_CATEGORIES_SEARCH_LENGTH
        ? sliceUtf16Safe(search, MAX_CATEGORIES_SEARCH_LENGTH)
        : search;
    source = new URLSearchParams(
      trimmed.startsWith('?') ? trimmed.slice(1) : trimmed
    );
  } else {
    return new URLSearchParams();
  }
  const copy = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  for (const [k, v] of source.entries()) {
    if (count >= MAX_CATEGORIES_SEARCH_PARAMS) break;
    if (
      k.length === 0 ||
      k.length > 256 ||
      UNSAFE_OBJECT_KEYS.has(k.toLowerCase()) ||
      HAS_LONE_SURROGATE_RE.test(k)
    ) {
      continue;
    }
    const isManagedKey =
      options?.includeUnsafeManaged && (k === 'q' || k === 'group');
    if (
      !isManagedKey &&
      (v.length > MAX_CATEGORIES_URL_PART_LENGTH ||
        HAS_LONE_SURROGATE_RE.test(v))
    ) {
      continue;
    }
    let boundedValue = v;
    if (isManagedKey) {
      const maxManagedLen =
        k === 'q' ? MAX_MANAGED_QUERY_RAW_LENGTH : MAX_MANAGED_GROUP_RAW_LENGTH;
      if (v.length > maxManagedLen) {
        boundedValue = sliceUtf16Safe(v, maxManagedLen);
      }
    }
    if (
      totalChars + k.length + boundedValue.length + 2 >
      MAX_CATEGORIES_SEARCH_LENGTH
    ) {
      continue;
    }
    copy.append(k, boundedValue);
    count += 1;
    totalChars += k.length + boundedValue.length + 2;
  }
  return copy;
}

function sanitizeUrlHash(rawHash: unknown): string {
  if (
    typeof rawHash !== 'string' ||
    rawHash.length === 0 ||
    HAS_LONE_SURROGATE_RE.test(rawHash)
  ) {
    return '';
  }
  const cleaned = sliceUtf16Safe(
    rawHash
      .replace(BIDI_AND_FORMAT_RE, '')
      .replace(CONTROL_CHARS_RE, '')
      .trim(),
    MAX_CATEGORIES_URL_PART_LENGTH
  );
  return cleaned.startsWith('#') ? cleaned : '';
}

export function parseCategoriesUrlState(
  search: string | URLSearchParams | null | undefined,
  allowedGroups?: ReadonlySet<string> | null
): CategoriesUrlState {
  const params = toBoundedSearchParams(search, { includeUnsafeManaged: true });
  return {
    group: sanitizeCategoryGroupParam(params.get('group'), allowedGroups),
    q: sanitizeCategorySearchQuery(params.get('q')),
  };
}

export function readCategoriesUrlStateFromLocation(
  locationLike: CategoriesLocationLike | null | undefined,
  allowedGroups?: ReadonlySet<string> | null
): CategoriesUrlState | null {
  if (!locationLike) return null;
  try {
    const pathname = locationLike.pathname;
    const search = locationLike.search;
    if (!isCategoriesPathname(pathname) || typeof search !== 'string') {
      return null;
    }
    return parseCategoriesUrlState(search, allowedGroups);
  } catch {
    return null;
  }
}

export function buildCategoriesHref(
  state: Partial<CategoriesUrlState> | null | undefined,
  options?: {
    readonly pathname?: string;
    readonly currentSearch?: string | URLSearchParams | null;
    readonly hash?: string;
    readonly allowedGroups?: ReadonlySet<string> | null;
  }
): string {
  const basePath =
    options?.pathname !== undefined
      ? normalizeCategoriesPathname(options.pathname)
      : CANONICAL_CATEGORIES_PATH;
  const params = toBoundedSearchParams(options?.currentSearch);
  params.delete('group');
  params.delete('q');

  const group = sanitizeCategoryGroupParam(
    state?.group,
    options?.allowedGroups
  );
  const q = sanitizeCategorySearchQuery(state?.q);

  if (group !== 'all') {
    params.set('group', group);
  }
  if (q.length > 0) {
    params.set('q', q);
  }

  const qs = params.toString();
  const hash = sanitizeUrlHash(options?.hash);
  return `${basePath}${qs ? `?${qs}` : ''}${hash}`;
}

export function getCategoriesLocationSearchKey(
  locationLike:
    Pick<CategoriesLocationLike, 'pathname' | 'search'> | null | undefined
): string {
  if (!locationLike) return '';
  try {
    const pathname =
      typeof locationLike.pathname === 'string' ? locationLike.pathname : '';
    const search =
      typeof locationLike.search === 'string' ? locationLike.search : '';
    return `${pathname}${search}`;
  } catch {
    return '';
  }
}

export function syncCategoriesHistory(
  locationLike: CategoriesLocationLike | null | undefined,
  historyLike: CategoriesHistoryLike | null | undefined,
  state: Partial<CategoriesUrlState> | null | undefined,
  options?: {
    readonly allowedGroups?: ReadonlySet<string> | null;
    readonly lastLocationKeyRef?: { current: string | null } | null;
  }
): boolean {
  if (!locationLike || !historyLike) return false;
  let prevTrackedKey: string | null = null;
  let updatedTracker = false;
  try {
    const pathname = locationLike.pathname;
    const search = locationLike.search;
    const rawHash =
      typeof locationLike.hash === 'string' ? locationLike.hash : '';
    if (
      typeof pathname !== 'string' ||
      typeof search !== 'string' ||
      !isCategoriesPathname(pathname) ||
      HAS_LONE_SURROGATE_RE.test(rawHash) ||
      typeof historyLike.replaceState !== 'function'
    ) {
      return false;
    }

    const cleanState: CategoriesUrlState = {
      group: sanitizeCategoryGroupParam(state?.group, options?.allowedGroups),
      q: sanitizeCategorySearchQuery(state?.q),
    };

    const normalizedPathname = normalizeCategoriesPathname(pathname);
    const currentParams = toBoundedSearchParams(search, {
      includeUnsafeManaged: true,
    });
    const hasManagedParams =
      currentParams.has('group') || currentParams.has('q');

    if (
      pathname === normalizedPathname &&
      !hasManagedParams &&
      cleanState.group === 'all' &&
      cleanState.q === ''
    ) {
      if (options?.lastLocationKeyRef) {
        options.lastLocationKeyRef.current = `${pathname}${search}`;
      }
      return false;
    }

    const currentHref = `${pathname}${search}${rawHash}`;
    const nextHref = buildCategoriesHref(cleanState, {
      pathname: normalizedPathname,
      currentSearch: search,
      hash: rawHash,
      allowedGroups: options?.allowedGroups,
    });

    const hashStart = nextHref.indexOf('#');
    const nextLocationKey =
      hashStart === -1 ? nextHref : nextHref.slice(0, hashStart);

    if (nextHref === currentHref) {
      if (options?.lastLocationKeyRef) {
        options.lastLocationKeyRef.current = nextLocationKey;
      }
      return false;
    }

    // Update tracker BEFORE replaceState so synchronous Navigation API
    // currententrychange listeners treat our own replaceState as a no-op.
    if (options?.lastLocationKeyRef) {
      prevTrackedKey = options.lastLocationKeyRef.current;
      options.lastLocationKeyRef.current = nextLocationKey;
      updatedTracker = true;
    }
    historyLike.replaceState(historyLike.state, '', nextHref);
    return true;
  } catch {
    if (updatedTracker && options?.lastLocationKeyRef) {
      options.lastLocationKeyRef.current = prevTrackedKey;
    }
    // Ignore History API errors (e.g., SecurityError in sandboxed contexts).
    return false;
  }
}

function isSameOriginCategoriesHref(
  rawHref: string,
  locationLike: CategoriesLocationLike | null | undefined
): boolean {
  if (
    !rawHref ||
    rawHref.length > MAX_CATEGORIES_URL_PART_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawHref) ||
    HAS_CONTROL_OR_BIDI_RE.test(rawHref)
  ) {
    return false;
  }
  try {
    const baseOrigin =
      typeof locationLike?.origin === 'string' &&
      /^https?:\/\/[^/\s]+$/i.test(locationLike.origin)
        ? locationLike.origin
        : 'https://rate.vn';
    const parsed = new URL(rawHref, baseOrigin);
    if (parsed.origin !== baseOrigin) return false;
    return isCategoriesPathname(parsed.pathname);
  } catch {
    return false;
  }
}

export function subscribeCategoriesPopState(options: {
  readonly win?: CategoriesPopStateWindowLike | null;
  readonly allowedGroups?: ReadonlySet<string> | null;
  readonly lastLocationKeyRef?: { current: string | null } | null;
  readonly onStateChange: (state: CategoriesUrlState) => void;
}): () => void {
  const target =
    'win' in options
      ? options.win
      : typeof window !== 'undefined'
        ? (window as unknown as CategoriesPopStateWindowLike)
        : null;
  if (
    !target ||
    typeof target.addEventListener !== 'function' ||
    typeof target.removeEventListener !== 'function'
  ) {
    return () => {};
  }

  const locationTracker = options.lastLocationKeyRef ?? { current: null };
  if (locationTracker.current === null) {
    locationTracker.current = getCategoriesLocationSearchKey(target.location);
  }

  const syncFromLocation = (): boolean => {
    try {
      const loc = target.location;
      if (!loc || !isCategoriesPathname(loc.pathname)) {
        return false;
      }
      const nextKey = getCategoriesLocationSearchKey(loc);
      if (locationTracker.current === nextKey) {
        return false;
      }
      locationTracker.current = nextKey;
      const parsed = parseCategoriesUrlState(loc.search, options.allowedGroups);
      options.onStateChange(parsed);
      return true;
    } catch {
      // Ignore restricted location access on popstate/navigation events.
      return false;
    }
  };

  try {
    target.addEventListener('popstate', syncFromLocation);
  } catch {
    return () => {};
  }

  // Subscribe to Navigation API currententrychange when supported so same-route
  // Next.js pushState navigations (e.g. navbar mega-menu /categories?group=...)
  // synchronize immediately without Next.js navigation hooks.
  let navTarget: CategoriesNavigationLike | null = null;
  try {
    const candidate = target.navigation;
    if (
      candidate &&
      typeof candidate.addEventListener === 'function' &&
      typeof candidate.removeEventListener === 'function'
    ) {
      candidate.addEventListener('currententrychange', syncFromLocation);
      navTarget = candidate;
    }
  } catch {
    navTarget = null;
  }

  // Cross-browser fallback (Safari/Firefox) for same-route anchor clicks into
  // /categories?group=... while already mounted on /categories.
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const clearPendingTimers = () => {
    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
  };
  let docTarget: CategoriesDocumentLike | null = null;
  const handleDocumentClick = (event: CategoriesClickEventLike) => {
    try {
      const anchor = event?.target?.closest?.('a[href]');
      const rawHref = anchor?.getAttribute?.('href');
      if (!rawHref || !isSameOriginCategoriesHref(rawHref, target.location)) {
        return;
      }
      clearPendingTimers();
      for (const delayMs of [0, 60]) {
        const timer = setTimeout(() => {
          pendingTimers.delete(timer);
          if (syncFromLocation()) {
            clearPendingTimers();
          }
        }, delayMs);
        pendingTimers.add(timer);
      }
    } catch {
      // Ignore restricted DOM/location access.
    }
  };

  try {
    const doc = target.document;
    if (
      doc &&
      typeof doc.addEventListener === 'function' &&
      typeof doc.removeEventListener === 'function'
    ) {
      doc.addEventListener('click', handleDocumentClick);
      docTarget = doc;
    }
  } catch {
    docTarget = null;
  }

  return () => {
    clearPendingTimers();
    try {
      target.removeEventListener('popstate', syncFromLocation);
    } catch {
      // Ignore cleanup errors in restricted contexts.
    }
    if (navTarget) {
      try {
        navTarget.removeEventListener('currententrychange', syncFromLocation);
      } catch {
        // Ignore cleanup errors in restricted contexts.
      }
    }
    if (docTarget) {
      try {
        docTarget.removeEventListener('click', handleDocumentClick);
      } catch {
        // Ignore cleanup errors in restricted contexts.
      }
    }
  };
}
