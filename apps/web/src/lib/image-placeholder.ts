/**
 * What a card or page shows when an entity has no usable image (DOS/Rate#2198, #2197).
 *
 * Most non-retail categories have no picture for any entry, and a store CDN can drop a
 * product image (the original answers 404 while the stored URL stays). Pure and client-safe:
 * which neutral tile to draw, and which stored image to try next. No text: a card must not
 * advertise missing data.
 */

export type ImagePlaceholderKind =
  | 'phone'
  | 'tablet'
  | 'laptop'
  | 'watch'
  | 'earbuds'
  | 'tv'
  | 'monitor'
  | 'camera'
  | 'air-conditioner'
  | 'air-purifier'
  | 'appliance'
  | 'cafe'
  | 'restaurant'
  | 'hotel'
  | 'homestay'
  | 'clinic'
  | 'spa'
  | 'gym'
  | 'education'
  | 'bank'
  | 'credit-card'
  | 'telecom'
  | 'hosting'
  | 'real-estate'
  | 'chain'
  | 'supplement'
  | 'cosmetics'
  | 'baby'
  | 'place'
  | 'organization'
  | 'service'
  | 'generic';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const LEADING_SLASHES_RE = /^\/+/;
const PATH_DELIM_RE = /[/?#]/;
const HTTP_URL_RE = /^https?:\/\/\S+$/i;
const ROOT_REL_URL_RE = /^\/(?!\/)\S+$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_CATEGORY_LEN = 512;
const MAX_URL_LEN = 2_048;
const MAX_IMAGE_CANDIDATES = 100;
const MAX_ARRAY_SCAN = 5_000;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const KIND_BY_CATEGORY_MAP: ReadonlyMap<string, ImagePlaceholderKind> = new Map(
  [
    ['smartphones', 'phone'],
    ['tablets', 'tablet'],
    ['laptops', 'laptop'],
    ['smartwatches', 'watch'],
    ['earbuds', 'earbuds'],
    ['tvs', 'tv'],
    ['monitors', 'monitor'],
    ['cameras', 'camera'],
    ['air-conditioners', 'air-conditioner'],
    ['air-purifiers', 'air-purifier'],
    ['refrigerators', 'appliance'],
    ['washing-machines', 'appliance'],
    ['supplements', 'supplement'],
    ['cosmetics', 'cosmetics'],
    ['mother-baby', 'baby'],
    ['cafes', 'cafe'],
    ['restaurants', 'restaurant'],
    ['hotels', 'hotel'],
    ['homestays', 'homestay'],
    ['dental-clinics', 'clinic'],
    ['gyms-fitness', 'gym'],
    ['spas-aesthetics', 'spa'],
    ['english-centers', 'education'],
    ['bank-savings', 'bank'],
    ['banks', 'bank'],
    ['bank-branches', 'bank'],
    ['credit-cards', 'credit-card'],
    ['internet-telecom', 'telecom'],
    ['telecom-providers', 'telecom'],
    ['vps-hosting', 'hosting'],
    ['hosting-providers', 'hosting'],
    ['real-estate-projects', 'real-estate'],
    ['real-estate-developers', 'real-estate'],
    ['real-estate-contractors', 'real-estate'],
    ['property-management', 'real-estate'],
    ['chains', 'chain'],
    ['hospitals-clinics', 'clinic'],
    ['schools', 'education'],
  ]
);

const KIND_BY_ENTITY_TYPE_MAP: ReadonlyMap<string, ImagePlaceholderKind> =
  new Map([
    ['place', 'place'],
    ['organization', 'organization'],
    ['service', 'service'],
  ]);

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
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
  maxItems = MAX_ARRAY_SCAN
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

/** The category slug of a slug, a catalogue path ("/cafes", "/cafes/slug") or a URL path. */
export function categoryKeyOf(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const stripped = truncateUtf16Safe(
    sanitizeLoneSurrogates(value),
    MAX_CATEGORY_LEN
  )
    .trim()
    .replace(LEADING_SLASHES_RE, '');
  if (!stripped) return '';
  const delimIndex = stripped.search(PATH_DELIM_RE);
  const segment = delimIndex === -1 ? stripped : stripped.slice(0, delimIndex);
  return segment.toLowerCase();
}

/**
 * The placeholder kind for a category (slug or catalogue path), falling back to the entity
 * type, then to a generic tile.
 */
export function imagePlaceholderKind(
  category: string | null | undefined,
  entityType?: string | null
): ImagePlaceholderKind {
  const key = categoryKeyOf(category);
  if (key && !UNSAFE_KEYS.has(key)) {
    const byCategory = KIND_BY_CATEGORY_MAP.get(key);
    if (byCategory) return byCategory;
  }
  const type =
    typeof entityType === 'string'
      ? truncateUtf16Safe(sanitizeLoneSurrogates(entityType), MAX_CATEGORY_LEN)
          .trim()
          .toLowerCase()
      : '';
  if (type && !UNSAFE_KEYS.has(type)) {
    const byType = KIND_BY_ENTITY_TYPE_MAP.get(type);
    if (byType) return byType;
  }
  return 'generic';
}

function considerImageCandidate(
  value: unknown,
  seen: Set<string>,
  out: string[]
): void {
  if (out.length >= MAX_IMAGE_CANDIDATES || typeof value !== 'string') return;
  if (value.length > MAX_URL_LEN * 2) return;
  const url = sanitizeLoneSurrogates(value).trim();
  if (
    url.length === 0 ||
    url.length > MAX_URL_LEN ||
    CONTROL_CHAR_RE.test(url)
  ) {
    return;
  }
  if (!HTTP_URL_RE.test(url) && !ROOT_REL_URL_RE.test(url)) return;
  if (!seen.has(url)) {
    seen.add(url);
    appendItem(out, url);
  }
}

/**
 * The stored images to try for one entity, best first and without repeats: the thumbnail,
 * then the rest of its `images`. A store CDN can drop one image and keep another.
 */
export function imageCandidates(
  thumbnail: string | null | undefined,
  images: readonly unknown[] | null | undefined
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  considerImageCandidate(thumbnail, seen, out);
  forEachOwnArrayItem(images, (image) => {
    considerImageCandidate(image, seen, out);
  });
  return out;
}

/** The first candidate that has not failed to load, or null when every one has. */
export function nextUnfailedImage(
  candidates: readonly string[],
  failed: readonly string[]
): string | null {
  const failedSet = new Set<string>();
  forEachOwnArrayItem(failed, (item) => {
    if (typeof item === 'string') {
      failedSet.add(sanitizeLoneSurrogates(item));
    }
  });
  let match: string | null = null;
  forEachOwnArrayItem(candidates, (item) => {
    if (typeof item !== 'string') return;
    const clean = sanitizeLoneSurrogates(item);
    if (!failedSet.has(clean)) {
      match = clean;
      return false;
    }
    return;
  });
  return match;
}
