/**
 * Zero-domain canonical category route href builder (DOS/Rate#4966).
 *
 * Depends only on `canonical-category-slugs.ts` and `client-guards.ts` so
 * client stores stay decoupled from `rate-domain-shell.ts`. Re-exported with
 * strict reference identity from `rate-domain-shell.ts`.
 */
import { isCanonicalCategorySlug } from './canonical-category-slugs';
import { sanitizeLoneSurrogates } from './client-guards';

const CONTROL_CHARS_RE = /\p{Cc}+/gu;

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? sanitizeLoneSurrogates(value) : '';
}

export function getCategoryRouteHref(slug: string): string {
  const safeSlug = truncateUtf16Safe(
    safeString(slug).replace(CONTROL_CHARS_RE, '').trim().toLowerCase(),
    128
  );
  if (!safeSlug) {
    return '/smartphones';
  }
  if (isCanonicalCategorySlug(safeSlug)) {
    return `/${safeSlug}`;
  }
  return `/smartphones?category=${encodeURIComponent(safeSlug)}`;
}
