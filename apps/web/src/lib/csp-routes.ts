/**
 * Which pages are served from the cache (ISR or static) and which render per request
 * (DOS/Rate#1348).
 *
 * Next.js puts a CSP nonce on its scripts only while it renders a request. A cached page is
 * rendered once, so its HTML carries no nonce, while the proxy sends a fresh one in the header
 * of every response: under a nonce + `'strict-dynamic'` policy every script of a cached page is
 * a violation (56 to 79 report posts per view). Cached pages therefore get a policy their HTML
 * can satisfy (`buildContentSecurityPolicy` with `cached: true`) and keep ISR; pages that
 * render per request keep the strict nonce policy.
 *
 * The lists mirror `src/app/[locale]`: a page with `export const dynamic = 'force-dynamic'`
 * renders per request, every other page is cached (the locale layout sets `revalidate`). A test
 * reads the page files and fails when a route moves between the two without these lists
 * following. A path in neither list is treated as per request, the stricter side.
 */

/** Single-segment pages without `force-dynamic`: cached. The home page `/` is cached too. */
export const CACHED_STATIC_PAGE_SEGMENTS: readonly string[] = [
  'about-us',
  'contact-us',
  'developers',
  'faq',
  'forgot-password',
  'leaderboard',
  'login',
  'merchants',
  'privacy-policy',
  'register',
  'two-factor-auth',
  'watchlist',
];

/** Segments whose one-level detail page (`/<segment>/<slug>`) is cached. */
export const CACHED_DETAIL_PAGE_SEGMENTS: readonly string[] = [
  'air-conditioners',
  'air-purifiers',
  'bank-branches',
  'bank-savings',
  'banks',
  'cafes',
  'cameras',
  'chains',
  'compare',
  'cosmetics',
  'credit-cards',
  'dental-clinics',
  'earbuds',
  'english-centers',
  'gyms-fitness',
  'homestays',
  'hosting-providers',
  'hotels',
  'internet-telecom',
  'laptops',
  'merchants',
  'monitors',
  'mother-baby',
  'property-management',
  'real-estate-contractors',
  'real-estate-developers',
  'real-estate-projects',
  'refrigerators',
  'restaurants',
  'smartphones',
  'smartwatches',
  'spas-aesthetics',
  'supplements',
  'tablets',
  'telecom-providers',
  'tvs',
  'vps-hosting',
  'washing-machines',
];

const MAX_PATH_LENGTH = 512;
const LOCALE_PREFIX_RE = /^\/(?:vi|en|cs)(?=\/|$)/i;
const STATIC_SEGMENTS: ReadonlySet<string> = new Set(
  CACHED_STATIC_PAGE_SEGMENTS
);
const DETAIL_SEGMENTS: ReadonlySet<string> = new Set(
  CACHED_DETAIL_PAGE_SEGMENTS
);

/**
 * True when `pathname` is a page served from the cache, so its HTML has no nonce. Case and a
 * trailing slash do not matter, a locale prefix is ignored; anything unknown (an empty segment,
 * an overlong path, a route in neither list) is `false`, the strict side.
 */
export function isCachedPagePath(pathname: unknown): boolean {
  if (typeof pathname !== 'string' || pathname.length > MAX_PATH_LENGTH) {
    return false;
  }
  if (!pathname.startsWith('/') || pathname.includes('//')) return false;
  const path = pathname.replace(LOCALE_PREFIX_RE, '').toLowerCase();
  const trimmed = path.length > 1 ? path.replace(/\/$/, '') : path;
  if (trimmed === '' || trimmed === '/') return true;
  const segments = trimmed.slice(1).split('/');
  if (segments.length === 1) return STATIC_SEGMENTS.has(segments[0]!);
  if (segments.length === 2) {
    return DETAIL_SEGMENTS.has(segments[0]!) && segments[1]!.length > 0;
  }
  return false;
}
