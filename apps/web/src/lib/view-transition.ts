import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';

const MAX_RAW_SLUG_LENGTH = 256;
const MAX_IDENT_SLUG_LENGTH = 96;
const DISALLOWED_CSS_CUSTOM_IDENTS = new Set([
  'none',
  'auto',
  'initial',
  'inherit',
  'unset',
  'revert',
  'revert-layer',
  'default',
]);

export const PRODUCT_MEDIA_VT_SHARE_CLASS = 'rate-vt-morph';
const PRODUCT_MEDIA_VT_PREFIX = 'rate-item-media-';

/**
 * Normalizes an item/product slug into a safe CSS `<custom-ident>` for
 * `view-transition-name` and React `<ViewTransition name={...}>` (DOS/Rate#4213).
 *
 * Returns `undefined` for non-strings, lone surrogates, control characters,
 * prototype-pollution keys, reserved CSS keywords, or empty slugs.
 */
export function buildProductMediaViewTransitionName(
  rawSlug: unknown
): string | undefined {
  if (typeof rawSlug !== 'string') return undefined;
  if (
    rawSlug.length === 0 ||
    rawSlug.length > MAX_RAW_SLUG_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(rawSlug) ||
    HAS_CONTROL_CHAR_RE.test(rawSlug)
  ) {
    return undefined;
  }
  const trimmed = rawSlug.trim().toLowerCase();
  if (!trimmed || UNSAFE_OBJECT_KEYS.has(trimmed)) {
    return undefined;
  }
  const slugIdent = trimmed
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_IDENT_SLUG_LENGTH)
    .replace(/-+$/g, '');

  if (
    !slugIdent ||
    UNSAFE_OBJECT_KEYS.has(slugIdent) ||
    DISALLOWED_CSS_CUSTOM_IDENTS.has(slugIdent)
  ) {
    return undefined;
  }
  return `${PRODUCT_MEDIA_VT_PREFIX}${slugIdent}`;
}
