const LIKELY_LOGO_EXT_RE = /\.svg(?:[?#]|$)/i;
const LIKELY_LOGO_PATH_RE = /(?:^|\/)(?:img\/)?logos?(?:\/|$)/i;
const LIKELY_LOGO_NAME_RE =
  /(?:^|[/._-])(?:logo\d*|favicon|apple-touch-icon|apple-icon|touch-icon|app-icon)(?:[/._-]|$)/i;

/**
 * Guard against cropping official brand/chain wordmark logos (SVGs, logo
 * assets, app icons, or touch icons) when a place entity falls back to a chain
 * logo instead of a photo.
 *
 * Kept strictly free of domain imports so client image primitives such as
 * `ProductImage` never pull `rate-domain-shell` into public route bundles
 * (DOS/Rate#4881).
 */
export function isLikelyLogoImageUrl(url: string | null | undefined): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (LIKELY_LOGO_EXT_RE.test(trimmed)) return true;
  const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? '';
  if (LIKELY_LOGO_PATH_RE.test(pathOnly)) return true;
  const fileName = pathOnly.slice(pathOnly.lastIndexOf('/') + 1);
  return LIKELY_LOGO_NAME_RE.test(fileName);
}
