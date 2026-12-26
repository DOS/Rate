/**
 * Zero-domain product image URL validation and local device image fallback
 * helpers (DOS/Rate#4966).
 *
 * Extracted from `rate-domain-shell.ts` so client stores (`compare-tray.ts`,
 * `watchlist-store.ts`) stay decoupled from `rate-domain-shell` and
 * `merchant-pricing-risk`. Re-exported with strict reference identity from
 * `rate-domain-shell.ts`.
 */
import {
  appendItem,
  isPlainRecord,
  safeIsArray,
  sanitizeLoneSurrogates,
} from './client-guards';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const HAS_WHITESPACE_OR_CONTROL_RE = /[\s\p{Cc}]/u;

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function forEachDenseArrayItem(
  value: unknown,
  visitor: (item: unknown) => boolean | void
): void {
  if (!safeIsArray(value)) return;
  let length: number;
  try {
    length = value.length;
  } catch {
    return;
  }
  if (!Number.isSafeInteger(length) || length <= 0) return;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    let item: unknown;
    try {
      if (!Object.hasOwn(value, key)) continue;
      item = value[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? sanitizeLoneSurrogates(value) : '';
}

export const KNOWN_LOCAL_DEVICE_IMAGES = new Set<string>([
  'apple-airpods-pro-2-usb-c',
  'apple-airpods-pro-3-usb-c',
  'apple-ipad-pro-m4-11-inch-256gb',
  'apple-ipad-pro-m5-11-inch-256gb',
  'apple-iphone-15-128gb',
  'apple-iphone-16-128gb',
  'apple-iphone-16-plus-256gb',
  'apple-iphone-16-pro-256gb',
  'apple-iphone-16-pro-max-256gb',
  'apple-iphone-18-pro-256gb',
  'apple-iphone-18-pro-max-256gb',
  'apple-macbook-air-m3-13-inch-256gb',
  'apple-macbook-air-m4-13-inch-256gb',
  'apple-macbook-pro-m4-pro-14-inch-512gb',
  'apple-watch-series-10-42mm-gps-64gb',
  'apple-watch-series-11-46mm-gps-64gb',
  'apple-watch-ultra-2-64gb',
  'apple-watch-ultra-3-49mm-64gb',
  'asus-zenbook-s-14-1tb',
  'garmin-forerunner-265-8gb',
  'lenovo-thinkpad-x1-carbon-gen-12-512gb',
  'oppo-find-x8-256gb',
  'oppo-find-x9-pro-512gb',
  'samsung-galaxy-a55-256gb',
  'samsung-galaxy-buds3-pro',
  'samsung-galaxy-s24-ultra-256gb',
  'samsung-galaxy-s26-ultra-256gb',
  'samsung-galaxy-tab-s10-ultra-5g-256gb',
  'samsung-galaxy-watch-ultra-32gb',
  'sony-wf-1000xm5',
  'sony-wf-1000xm6',
  'xiaomi-14-ultra-512gb',
  'xiaomi-17-pro-max-512gb',
  'xiaomi-18-pro-max-512gb',
  'xiaomi-pad-6s-pro-256gb',
  'xiaomi-pad-7-pro-256gb',
]);

const SITE_RELATIVE_IMAGE_PATH_RE = /^\/(?!\/)\S+$/;
const ABSOLUTE_OR_PROTOCOL_REL_IMAGE_RE =
  /^(?:https?:)?\/\/[^\s/?#]+(?:[/?#]\S*)?$/i;

/**
 * Whether a stored image entry can be used as an `src`: an absolute
 * http(s) URL, a protocol-relative URL or a site path. Crawled rows can hold
 * other strings, such as "[object Object]" from a stringified image object
 * (DOS/Rate#810).
 */
export function isImageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || HAS_LONE_SURROGATE_RE.test(value)) {
    return false;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    HAS_WHITESPACE_OR_CONTROL_RE.test(trimmed)
  ) {
    return false;
  }
  if (SITE_RELATIVE_IMAGE_PATH_RE.test(trimmed)) {
    return !trimmed.includes('..') && !trimmed.includes('\\');
  }
  if (!ABSOLUTE_OR_PROTOCOL_REL_IMAGE_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(
      trimmed.startsWith('//') ? `https:${trimmed}` : trimmed
    );
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..')
    ) {
      return false;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The usable images of a stored `images` list, trimmed, in order. */
export function usableImageUrls(
  images: readonly unknown[] | null | undefined
): string[] {
  const out: string[] = [];
  forEachDenseArrayItem(images, (item) => {
    if (isImageUrl(item)) {
      appendItem(out, item.trim());
    }
  });
  return out;
}

/** The first usable image of a stored `images` list, or null. */
export function firstImageUrl(
  images: readonly unknown[] | null | undefined
): string | null {
  let found: string | null = null;
  forEachDenseArrayItem(images, (item) => {
    if (isImageUrl(item)) {
      found = item.trim();
      return false;
    }
  });
  return found;
}

/** A product's thumbnail if usable, else its first usable stored image. */
export function productImageUrl(product: {
  readonly thumbnail?: string | null;
  readonly images?: readonly unknown[] | null;
}): string | null {
  if (!isPlainRecord(product)) {
    return null;
  }
  const thumbnail = safeOwnProp(product, 'thumbnail');
  if (isImageUrl(thumbnail)) {
    return thumbnail.trim();
  }
  return firstImageUrl(
    safeOwnProp(product, 'images') as readonly unknown[] | null | undefined
  );
}

export function resolveProductImageUrl(
  slugOrProduct?:
    | string
    | {
        slug?: string | null;
        thumbnail?: string | null;
        images?: string[] | null;
        [key: string]: unknown;
      }
    | null,
  fallbackUrl?: string | null
): string | null {
  const safeFallback = isImageUrl(fallbackUrl) ? fallbackUrl.trim() : null;
  if (isPlainRecord(slugOrProduct)) {
    const slug = safeString(safeOwnProp(slugOrProduct, 'slug'))
      .replace(CONTROL_CHARS_RE, '')
      .trim()
      .toLowerCase();
    if (slug && KNOWN_LOCAL_DEVICE_IMAGES.has(slug)) {
      return `/img/devices/${slug}.jpg`;
    }
    // Stored thumbnails and listing images can be junk such as
    // "[object Object]" (DOS/Rate#810).
    const thumb = safeOwnProp(slugOrProduct, 'thumbnail');
    if (isImageUrl(thumb)) return thumb.trim();
    return (
      firstImageUrl(
        safeOwnProp(slugOrProduct, 'images') as
          readonly unknown[] | null | undefined
      ) || safeFallback
    );
  }
  const cleanStringSlug = safeString(slugOrProduct)
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase();
  if (cleanStringSlug && KNOWN_LOCAL_DEVICE_IMAGES.has(cleanStringSlug)) {
    return `/img/devices/${cleanStringSlug}.jpg`;
  }
  return safeFallback;
}
