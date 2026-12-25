import { appendItem, sanitizeLoneSurrogates } from './client-guards';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const FPTSHOP_THUMBOR_PATH_RE =
  /^\/unsafe\/(?:-?\d*x-?\d*\/)?(?:filters:[^/]*\/)?(.+)$/;
const FPTSHOP_THUMBOR_OPTION_RE =
  /^(?:(?:adaptive-|full-)?fit-in|smart|trim(?::[^/]*)?|meta|left|right|center|top|middle|bottom|-?\d*x-?\d*|\d+x\d+:\d+x\d+|filters:[^/]*)(?:\/|$)/;
const CELLPHONES_MEDIA_PATH_RE = /^\/(?:\d+x\d*\/|x\/)?(media\/(?!\/).+)$/;
const CELLPHONES_INSECURE_MEDIA_PATH_RE =
  /^\/insecure\/((?:[^/]+\/)*)plain\/https:\/\/(?:www\.)?cellphones\.com\.vn\/(media\/(?!\/)[^@]+)$/;
const CELLPHONES_IMGPROXY_SAFE_OPTION_RE = /^(?:enlarge:\d+|q:\d+|f:[^/]+)$/;
const UNSIGNED_INT_RE = /^\d+$/;

function isSafeCellphonesImgproxyResizeOption(segment: string): boolean {
  if (!segment.startsWith('rs:')) return false;
  const parts = segment.split(':');
  // imgproxy syntax: rs:<resizing_type>[:<width>[:<height>[:<enlarge>[:<extend>]]]]
  if (parts.length < 2 || parts.length > 6) return false;
  const resizingType = parts[1];
  if (
    resizingType !== 'fit' &&
    resizingType !== 'fill' &&
    resizingType !== 'fill-down' &&
    resizingType !== 'auto'
  ) {
    return false;
  }
  const widthToken = parts[2];
  const heightToken = parts[3];
  const enlargeToken = parts[4];
  const extendToken = parts[5];

  if (widthToken !== undefined && !UNSIGNED_INT_RE.test(widthToken)) {
    return false;
  }
  if (heightToken !== undefined && !UNSIGNED_INT_RE.test(heightToken)) {
    return false;
  }
  if (
    enlargeToken !== undefined &&
    enlargeToken !== '0' &&
    enlargeToken !== '1'
  ) {
    return false;
  }
  // Enabling `extend` pads the canvas and alters visible composition.
  if (extendToken !== undefined && extendToken !== '0') {
    return false;
  }

  if (resizingType === 'fit') {
    return true;
  }

  // For `fill`, `fill-down`, and `auto`, an explicit non-square WxH box
  // (W > 0 && H > 0 && W !== H) can crop the source image to a new aspect ratio.
  const width = widthToken !== undefined ? Number(widthToken) : 0;
  const height = heightToken !== undefined ? Number(heightToken) : 0;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) {
    return false;
  }
  if (width > 0 && height > 0 && width !== height) {
    return false;
  }
  return true;
}

function extractCellphonesInsecureMediaPath(pathname: string): string | null {
  const m = CELLPHONES_INSECURE_MEDIA_PATH_RE.exec(pathname);
  if (!m?.[2]) return null;
  const optionsPrefix = m[1] ?? '';
  if (optionsPrefix !== '') {
    const segments = optionsPrefix.slice(0, -1).split('/');
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      if (
        !CELLPHONES_IMGPROXY_SAFE_OPTION_RE.test(segment) &&
        !isSafeCellphonesImgproxyResizeOption(segment)
      ) {
        return null;
      }
    }
  }
  return m[2];
}
const WIDEN_CONTENT_PATH_RE =
  /^\/content\/([A-Za-z0-9_-]+)\/(?:png|jpe?g|webp)\/[^/]+\.(?:png|jpe?g|webp)$/i;
const SHOPEE_FILE_PATH_RE = /^\/file\/([A-Za-z0-9][A-Za-z0-9_-]*)$/;
const TIKI_PRODUCT_PATH_RE =
  /^\/(?:cache\/(?:\d+x\d+|w\d+)\/)?((?:ts\/product|media\/catalog\/product)\/(?!\/).+)$/;
const THUMBOR_FILTERS_SEGMENT_RE = /\/filters:([^/]*)\//;
const THUMBOR_SAFE_FILTER_RE = /^(?:format|quality)\(/i;

function hasUnsafeThumborFilter(pathname: string): boolean {
  const filters = THUMBOR_FILTERS_SEGMENT_RE.exec(pathname)?.[1];
  if (!filters) return false;
  const filterParts = filters.split(':');
  for (let i = 0; i < filterParts.length; i += 1) {
    if (!THUMBOR_SAFE_FILTER_RE.test(filterParts[i]!)) {
      return true;
    }
  }
  return false;
}

const SHOPEE_THUMBNAIL_MAX_WIDTH = 360;
const TIKI_THUMBNAIL_MAX_WIDTH = 400;

/**
 * A store CDN image at about the width it is shown (DOS/Rate#1328, #4862).
 * Supported CDNs that resize by URL:
 * - FPT Shop (`cdn2.fptshop.com.vn`): Thumbor `/unsafe/{w}x0/filters:format(webp)/...`
 * - CellphoneS (`cdn2.cellphones.com.vn`): `/{w}x/media/...` (including imgproxy `/insecure/.../plain/https://cellphones.com.vn/media/...`)
 * - HP Widen (`hp.widen.net`): `/content/{id}/webp/{id}.webp?w={w}`
 * - Shopee (`down-vn.img.susercontent.com`): `/file/{id}_tn` for thumbnail widths (`w <= 360`)
 * - Tiki (`salt.tikicdn.com`): `/cache/{bucket}x{bucket}/...` (`200`, `280`, `400`) for product paths (`w <= 400`)
 *
 * Any other host or unrecognized path/transform is returned unchanged. `width`
 * is in image pixels (allow for the device pixel ratio), rounded and kept
 * within 32-1024.
 */
export function sizedStoreImageUrl(
  url: string | null | undefined,
  width: number
): string | null {
  if (typeof url !== 'string') return null;
  if (!url) return '';
  const cleanUrl = sanitizeLoneSurrogates(url);
  if (!cleanUrl) return '';
  const safeWidth =
    typeof width === 'number' && Number.isFinite(width) ? width : 0;
  const w = Math.min(1024, Math.max(32, Math.round(safeWidth)));
  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return cleanUrl;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.port !== '' && parsed.port !== '443')
  ) {
    return cleanUrl;
  }
  if (parsed.hostname === 'cdn2.fptshop.com.vn') {
    // Only the plain form `/unsafe/[WxH/][filters:.../]image` is rewritten.
    // Other Thumbor options (fit-in, smart, trim, crop, align, meta) or filters
    // that alter the picture (rotate, fill...) would be dropped, so leave them whole.
    if (hasUnsafeThumborFilter(parsed.pathname)) {
      return cleanUrl;
    }
    const m = FPTSHOP_THUMBOR_PATH_RE.exec(parsed.pathname);
    if (!m?.[1]) return cleanUrl;
    if (FPTSHOP_THUMBOR_OPTION_RE.test(m[1])) {
      return cleanUrl;
    }
    parsed.pathname = `/unsafe/${w}x0/filters:format(webp)/${m[1]}`;
    return parsed.toString();
  }
  if (parsed.hostname === 'cdn2.cellphones.com.vn') {
    // `/x/media/catalog/product/<f>` is the full-size path the CDN serves since it moved the files
    // (DOS/Rate#3163); `/x/media//<f>` (the og:image spelling) is dead and is never sized.
    // Composition-preserving imgproxy `/insecure/.../plain/https://cellphones.com.vn/media/...`
    // paths also map cleanly to `/{w}x/media/...`; crop-changing transforms (non-square
    // `rs:fill:W:H` / `rs:fill-down:W:H` / `rs:auto:W:H`, `rs:force:...`, `extend`, or explicit
    // crop/gravity options) are preserved untouched (DOS/Rate#4885).
    const mediaPath =
      CELLPHONES_MEDIA_PATH_RE.exec(parsed.pathname)?.[1] ??
      extractCellphonesInsecureMediaPath(parsed.pathname);
    if (!mediaPath) return cleanUrl;
    parsed.pathname = `/${w}x/${mediaPath}`;
    return parsed.toString();
  }
  if (parsed.hostname === 'hp.widen.net') {
    const m = WIDEN_CONTENT_PATH_RE.exec(parsed.pathname);
    if (!m?.[1]) return cleanUrl;
    // Leave URLs with custom Widen transform parameters (crop, h, color...) untouched.
    for (const key of parsed.searchParams.keys()) {
      if (key !== 'w') return cleanUrl;
    }
    parsed.pathname = `/content/${m[1]}/webp/${m[1]}.webp`;
    parsed.search = `?w=${w}`;
    return parsed.toString();
  }
  if (parsed.hostname === 'down-vn.img.susercontent.com') {
    // Shopee `_tn` is a single ~320 px thumbnail rendition; only emit it for
    // thumbnail slots and plain `/file/<id>` URLs (file extensions like `.jpg_tn` 404).
    if (
      w > SHOPEE_THUMBNAIL_MAX_WIDTH ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return cleanUrl;
    }
    const m = SHOPEE_FILE_PATH_RE.exec(parsed.pathname);
    if (!m?.[1] || m[1].toLowerCase().endsWith('_tn')) return cleanUrl;
    parsed.pathname = `/file/${m[1]}_tn`;
    return parsed.toString();
  }
  if (parsed.hostname === 'salt.tikicdn.com') {
    if (w > TIKI_THUMBNAIL_MAX_WIDTH) return cleanUrl;
    const m = TIKI_PRODUCT_PATH_RE.exec(parsed.pathname);
    if (!m?.[1]) return cleanUrl;
    const bucket = w <= 200 ? 200 : w <= 280 ? 280 : 400;
    parsed.pathname = `/cache/${bucket}x${bucket}/${m[1]}`;
    return parsed.toString();
  }
  return cleanUrl;
}

/**
 * The widths a store CDN image's `srcSet` names, as the device renditions.
 * CellphoneS never enlarges: a 600 px original asked for at 800 comes back at
 * 600, which an `800w` entry would draw at 3/4 of its size, so its list stops
 * at 600, the size of its usual originals. FPT Shop's thumbor and HP Widen
 * support arbitrary widths up to 800.
 */
const STORE_IMAGE_SRCSET_WIDTHS = [200, 400, 600, 800] as const;
const CELLPHONES_SRCSET_WIDTHS = [200, 400, 600] as const;

/**
 * A `srcSet` of a store CDN image at the widths a product hero takes, resized
 * by the CDN itself as `sizedStoreImageUrl` does. React's preload hint for the
 * hero, which a prefetch of the page applies too, then fetches one of these
 * rather than the 600-800 px original (DOS/Rate#1417). Null for a URL the CDN
 * cannot resize across arbitrary hero widths (including Shopee `_tn` and Tiki
 * fixed cache buckets).
 */
export function storeImageSrcSet(
  url: string | null | undefined
): string | null {
  if (typeof url !== 'string' || !url || HAS_LONE_SURROGATE_RE.test(url)) {
    return null;
  }
  let host: string;
  let path: string;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      (parsed.port !== '' && parsed.port !== '443')
    ) {
      return null;
    }
    host = parsed.hostname;
    path = parsed.pathname;
  } catch {
    return null;
  }
  // Shopee only offers a single ~320 px `_tn` thumbnail and Tiki uses fixed
  // square cache buckets; neither should advertise arbitrary 200w-800w hero entries.
  if (host === 'down-vn.img.susercontent.com' || host === 'salt.tikicdn.com') {
    return null;
  }
  // A thumbor filter other than format or quality (rotate, crop, fill...)
  // changes the picture, and the resize drops it: keep such a URL whole.
  if (hasUnsafeThumborFilter(path)) {
    return null;
  }
  const widths =
    host === 'cdn2.cellphones.com.vn'
      ? CELLPHONES_SRCSET_WIDTHS
      : STORE_IMAGE_SRCSET_WIDTHS;
  const entries: string[] = [];
  let changed = false;
  for (let i = 0; i < widths.length; i += 1) {
    const w = widths[i]!;
    const sizedUrl: string = sizedStoreImageUrl(url, w) ?? url;
    if (sizedUrl !== url) changed = true;
    appendItem(entries, `${sizedUrl} ${w}w`);
  }
  // A URL the CDN cannot resize comes back unchanged at every width; one
  // already at one of these widths ("/200x/") changes at the others.
  if (!changed) return null;
  return entries.join(', ');
}
