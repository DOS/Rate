import { DEVICE_IMAGE_RENDITIONS } from './device-image-renditions';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const DEVICE_SLUG_RE = /^\/img\/devices\/([a-z0-9-]+)\.jpg$/;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_SRC_LEN = 512;
const MAX_URL_LEN = 2_048;
const MAX_CREDIT_TEXT_LEN = 512;
const MAX_IMAGE_DIMENSION = 100_000;
const MAX_RENDITION_WIDTHS = 32;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

interface SafeRendition {
  readonly hash: string;
  readonly widths: readonly number[];
  readonly aspect: number;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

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

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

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

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sanitizeBoundedText(value: string, maxLen: number): string {
  return truncateUtf16Safe(sanitizeLoneSurrogates(value), maxLen);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function forEachOwnArrayItem(
  raw: unknown,
  visitor: (item: unknown) => boolean | void,
  maxItems = MAX_RENDITION_WIDTHS
): void {
  if (!safeIsArray(raw)) return;
  const length = safeArrayLength(raw);
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length && visited < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    visited += 1;
    let item: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      item = raw[Number(key)];
    } catch {
      continue;
    }
    if (visitor(item) === false) break;
  }
}

function readOwnProp(
  record: Record<string, unknown>,
  key: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (UNSAFE_KEYS.has(key)) return { ok: false };
  try {
    if (!Object.hasOwn(record, key)) return { ok: false };
    return { ok: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function extractDeviceSlug(src: unknown): string | null {
  if (typeof src !== 'string' || src.length === 0 || src.length > MAX_SRC_LEN) {
    return null;
  }
  const match = DEVICE_SLUG_RE.exec(src);
  if (!match) return null;
  const slug = Object.hasOwn(match, 1) ? match[1] : undefined;
  if (typeof slug !== 'string' || !slug || UNSAFE_KEYS.has(slug)) {
    return null;
  }
  return slug;
}

/**
 * A `srcSet` of the pre-sized WebP renditions for a local device photo
 * (`/img/devices/<slug>.jpg`), or null for any other image. Each candidate is
 * listed under the width it really has (scripts/device-images.mjs builds no
 * width larger than the photo). The JPEG stays the `src` fallback
 * (DOS/Rate#1332).
 */
function deviceRendition(
  src: string | null | undefined
): { readonly slug: string; readonly rendition: SafeRendition } | null {
  const slug = extractDeviceSlug(src);
  if (!slug) return null;
  if (
    !isPlainRecord(DEVICE_IMAGE_RENDITIONS) ||
    !Object.hasOwn(DEVICE_IMAGE_RENDITIONS, slug)
  ) {
    return null;
  }
  let rawRendition: unknown;
  try {
    rawRendition = DEVICE_IMAGE_RENDITIONS[slug];
  } catch {
    return null;
  }
  if (!isPlainRecord(rawRendition)) return null;

  const hashProp = readOwnProp(rawRendition, 'hash');
  const widthsProp = readOwnProp(rawRendition, 'widths');
  const aspectProp = readOwnProp(rawRendition, 'aspect');
  if (
    !hashProp.ok ||
    typeof hashProp.value !== 'string' ||
    !hashProp.value ||
    !widthsProp.ok ||
    !safeIsArray(widthsProp.value) ||
    !aspectProp.ok ||
    typeof aspectProp.value !== 'number' ||
    !Number.isFinite(aspectProp.value) ||
    aspectProp.value <= 0
  ) {
    return null;
  }

  const widths: number[] = [];
  forEachOwnArrayItem(
    widthsProp.value,
    (item) => {
      if (typeof item === 'number' && Number.isFinite(item) && item > 0) {
        const rounded = normalizeZero(Math.round(item));
        if (rounded >= 1 && rounded <= MAX_IMAGE_DIMENSION) {
          appendItem(widths, rounded);
        }
      }
    },
    MAX_RENDITION_WIDTHS
  );
  if (widths.length === 0) return null;

  const rendition = Object.create(null) as {
    hash: string;
    widths: number[];
    aspect: number;
  };
  setOwnProperty(rendition, 'hash', sanitizeLoneSurrogates(hashProp.value));
  setOwnProperty(rendition, 'widths', widths);
  setOwnProperty(rendition, 'aspect', normalizeZero(aspectProp.value));

  const found = Object.create(null) as {
    slug: string;
    rendition: SafeRendition;
  };
  setOwnProperty(found, 'slug', slug);
  setOwnProperty(found, 'rendition', rendition);
  return found;
}

export function deviceImageSrcSet(
  src: string | null | undefined
): string | null {
  const found = deviceRendition(src);
  if (!found) return null;
  const { slug, rendition } = found;
  // A photo narrower than every target has one rendition at its own width.
  // Listed as `1x` it keeps its natural size; as `160w` with sizes="176px"
  // the browser would stretch it to the card.
  if (rendition.widths.length === 1) {
    return `/img/devices/sized/${slug}-${rendition.widths[0]}.${rendition.hash}.webp 1x`;
  }
  const parts: string[] = [];
  for (let i = 0; i < rendition.widths.length; i += 1) {
    const w = rendition.widths[i]!;
    appendItem(
      parts,
      `/img/devices/sized/${slug}-${w}.${rendition.hash}.webp ${w}w`
    );
  }
  return parts.join(', ');
}

/**
 * The `sizes` of a device photo shown in a box capped in height (the product
 * hero: 350 px, 190 px on phones): the width the photo takes there, its
 * height cap times its width / height, so a landscape photo keeps its size
 * (DOS/Rate#1413). Undefined for any other image, or a single `1x`
 * rendition, which keeps its natural size anyway.
 */
export function deviceImageSizesForHeight(
  src: string | null | undefined,
  heights: { readonly phone: number; readonly other: number }
): string | undefined {
  if (!isPlainRecord(heights)) return undefined;
  const phoneProp = readOwnProp(heights, 'phone');
  const otherProp = readOwnProp(heights, 'other');
  if (
    !phoneProp.ok ||
    typeof phoneProp.value !== 'number' ||
    !Number.isFinite(phoneProp.value) ||
    phoneProp.value < 0 ||
    phoneProp.value > MAX_IMAGE_DIMENSION ||
    !otherProp.ok ||
    typeof otherProp.value !== 'number' ||
    !Number.isFinite(otherProp.value) ||
    otherProp.value < 0 ||
    otherProp.value > MAX_IMAGE_DIMENSION
  ) {
    return undefined;
  }

  const found = deviceRendition(src);
  if (!found || found.rendition.widths.length === 1) return undefined;

  const phoneWidth = normalizeZero(
    Math.round(normalizeZero(phoneProp.value) * found.rendition.aspect)
  );
  const otherWidth = normalizeZero(
    Math.round(normalizeZero(otherProp.value) * found.rendition.aspect)
  );
  if (!Number.isFinite(phoneWidth) || !Number.isFinite(otherWidth)) {
    return undefined;
  }
  return `(max-width: 767.98px) ${phoneWidth}px, ${otherWidth}px`;
}

/**
 * The licence notice of a device photo Rate did not take itself and may show
 * only with attribution (DOS/Rate#1756). Every photo in public/img/devices
 * that is under such a licence has an entry here, keyed by its file name, and
 * the product page prints it under the photo: the author, the source file
 * page, the licence and the changes Rate made. A photo with no entry is shown
 * without a notice, so a licensed photo is added together with its entry.
 */
export interface DeviceImageCredit {
  /** The author as the source page names them. */
  readonly author: string;
  /** The BCP 47 language of the author's name, so screen readers say it right. */
  readonly authorLang?: string;
  /** The source file page (Wikimedia Commons), which carries the licence. */
  readonly sourceUrl: string;
  readonly license: 'CC BY-SA 4.0';
  readonly licenseUrl: string;
}

// No credited photo yet: the iPhone 17e store photo was dropped in review
// (DOS/Rate#1756). Add a photo together with its entry here and its row in
// public/img/devices/CREDITS.md.
export const DEVICE_IMAGE_CREDITS: Readonly<Record<string, DeviceImageCredit>> =
  Object.freeze(Object.create(null) as Record<string, DeviceImageCredit>);

function isValidDeviceImageCredit(value: unknown): value is DeviceImageCredit {
  if (!isPlainRecord(value)) return false;
  const authorProp = readOwnProp(value, 'author');
  const sourceUrlProp = readOwnProp(value, 'sourceUrl');
  const licenseProp = readOwnProp(value, 'license');
  const licenseUrlProp = readOwnProp(value, 'licenseUrl');
  if (
    !authorProp.ok ||
    typeof authorProp.value !== 'string' ||
    !sourceUrlProp.ok ||
    typeof sourceUrlProp.value !== 'string' ||
    !licenseProp.ok ||
    typeof licenseProp.value !== 'string' ||
    !licenseUrlProp.ok ||
    typeof licenseUrlProp.value !== 'string'
  ) {
    return false;
  }
  let hasAuthorLang = false;
  try {
    hasAuthorLang = Object.hasOwn(value, 'authorLang');
  } catch {
    return false;
  }
  if (hasAuthorLang) {
    const authorLangProp = readOwnProp(value, 'authorLang');
    if (
      !authorLangProp.ok ||
      (authorLangProp.value !== undefined &&
        typeof authorLangProp.value !== 'string')
    ) {
      return false;
    }
  }
  return true;
}

/** The licence notice of a local device photo, or null when it needs none. */
export function deviceImageCredit(
  src: string | null | undefined,
  credits: Readonly<Record<string, DeviceImageCredit>> = DEVICE_IMAGE_CREDITS
): DeviceImageCredit | null {
  const slug = extractDeviceSlug(src);
  if (!slug || !isPlainRecord(credits)) return null;
  const entry = readOwnProp(credits, slug);
  if (!entry.ok) return null;
  return isValidDeviceImageCredit(entry.value) ? entry.value : null;
}

/**
 * A schema.org image for a product's JSON-LD: the absolute URL, or for a
 * credited photo an ImageObject with its creator, credit and licence, so the
 * notice travels with the image (DOS/Rate#1756).
 */
export function deviceImageJsonLd(
  src: string,
  absoluteSrc: string,
  credits: Readonly<Record<string, DeviceImageCredit>> = DEVICE_IMAGE_CREDITS
): string | Record<string, unknown> {
  const safeAbsoluteSrc =
    typeof absoluteSrc === 'string'
      ? sanitizeBoundedText(absoluteSrc, MAX_URL_LEN)
      : '';
  const credit = deviceImageCredit(src, credits);
  if (!credit || !isPlainRecord(credit)) return safeAbsoluteSrc;

  const authorProp = readOwnProp(credit, 'author');
  const licenseProp = readOwnProp(credit, 'license');
  const licenseUrlProp = readOwnProp(credit, 'licenseUrl');
  const sourceUrlProp = readOwnProp(credit, 'sourceUrl');
  if (
    !authorProp.ok ||
    typeof authorProp.value !== 'string' ||
    !licenseProp.ok ||
    typeof licenseProp.value !== 'string' ||
    !licenseUrlProp.ok ||
    typeof licenseUrlProp.value !== 'string' ||
    !sourceUrlProp.ok ||
    typeof sourceUrlProp.value !== 'string'
  ) {
    return safeAbsoluteSrc;
  }

  const safeAuthor = sanitizeBoundedText(authorProp.value, MAX_CREDIT_TEXT_LEN);
  const safeLicense = sanitizeBoundedText(
    licenseProp.value,
    MAX_CREDIT_TEXT_LEN
  );
  const safeLicenseUrl = sanitizeBoundedText(licenseUrlProp.value, MAX_URL_LEN);
  const safeSourceUrl = sanitizeBoundedText(sourceUrlProp.value, MAX_URL_LEN);

  const creator: Record<string, unknown> = {};
  setOwnProperty(creator, '@type', 'Person');
  setOwnProperty(creator, 'name', safeAuthor);

  const node: Record<string, unknown> = {};
  setOwnProperty(node, '@type', 'ImageObject');
  setOwnProperty(node, 'contentUrl', safeAbsoluteSrc);
  setOwnProperty(node, 'creator', creator);
  setOwnProperty(
    node,
    'creditText',
    `${safeAuthor}, Wikimedia Commons, ${safeLicense}`
  );
  setOwnProperty(node, 'license', safeLicenseUrl);
  setOwnProperty(node, 'acquireLicensePage', safeSourceUrl);
  return node;
}
