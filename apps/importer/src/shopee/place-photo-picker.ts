/**
 * Resolves legal, cacheable thumbnail photos for published places (DOS/Rate#4676).
 *
 * Only two free, cacheable sources are permitted, in strict priority order:
 *   1. Official place website (`place_details.website` / master `metadata.source_url`):
 *      extracts `og:image`, `twitter:image`, or JSON-LD `image` / `photo`, rejecting tiny icons,
 *      1x1 pixels, logos/favicons, placeholders, broken URLs, and all OTA/aggregator/social hosts.
 *   2. Wikimedia Commons (`commons.wikimedia.org` API):
 *      - Geosearch within <= 250 m (namespace 6, `File:`) + distinctive place-name token overlap;
 *      - Exact place name + city/province search fallback with strict token overlap;
 *      - Free-license verification (`CC-BY`, `CC-BY-SA`, `CC0`, `Public domain`) with attribution
 *        metadata recorded.
 *
 * Google Places photos, OTA photos, social media images, and unattributed search results are
 * never scraped or cached.
 *
 * This module is pure: all network I/O enters through `PlacePhotoDeps`, so priority order, host
 * blocking, image judging, and Wikimedia Commons matching are tested deterministically without
 * live network calls.
 */

import {
  isAggregatorHost,
  registrableHost,
  sniffImage,
  type FetchedImage,
  type ImageInfo,
} from './logo-picker.js';

export type PlacePhotoSource =
  | 'official_og_image'
  | 'official_twitter_image'
  | 'official_jsonld'
  | 'wikimedia_commons_geosearch'
  | 'wikimedia_commons_search';

export type PlacePhotoRejection =
  | 'blocked-host'
  | 'insecure'
  | 'fetch-failed'
  | 'too-large'
  | 'not-an-image'
  | 'not-a-photo'
  | 'placeholder'
  | 'logo-or-icon'
  | 'tiny-file'
  | 'too-small'
  | 'bad-aspect'
  | 'non-free-license'
  | 'attribution-required'
  | 'name-mismatch'
  | 'too-far';

export interface PlacePhotoCandidate {
  readonly url: string;
  readonly source: 'official_og_image' | 'official_twitter_image' | 'official_jsonld';
}

export interface WikimediaCommonsLicense {
  readonly shortName: string;
  readonly url: string | null;
  readonly author: string | null;
  readonly credit: string | null;
}

export interface PickedPlacePhoto {
  readonly url: string;
  readonly source: PlacePhotoSource;
  readonly format: 'jpeg' | 'png' | 'webp';
  readonly width: number;
  readonly height: number;
  readonly sameSite: boolean;
  /** Official website final URL when resolved from Source 1. */
  readonly pageUrl?: string;
  /** Wikimedia Commons metadata when resolved from Source 2. */
  readonly commons?: {
    readonly fileTitle: string;
    readonly pageUrl: string;
    readonly license: string;
    readonly licenseUrl: string | null;
    readonly author: string | null;
    readonly credit: string | null;
    readonly distanceMeters: number | null;
  };
}

export interface RejectedPlacePhoto {
  readonly url: string;
  readonly source: PlacePhotoSource;
  readonly reason: PlacePhotoRejection;
}

export interface PlacePhotoPickResult {
  readonly photo: PickedPlacePhoto | null;
  readonly rejected: readonly RejectedPlacePhoto[];
  readonly candidates: number;
}

export interface PlacePhotoInput {
  readonly name: string;
  readonly website: string | null;
  readonly geoLat: number | null;
  readonly geoLng: number | null;
  readonly cityOrProvince: string | null;
}

export interface WikimediaGeoHit {
  readonly pageId: number;
  readonly title: string;
  readonly distMeters: number;
}

export interface WikimediaImageInfo {
  readonly pageId: number;
  readonly title: string;
  readonly url: string;
  readonly thumbUrl: string | null;
  readonly width: number;
  readonly height: number;
  readonly mime: string;
  readonly licenseShortName: string | null;
  readonly licenseUrl: string | null;
  readonly nonFree: boolean;
  readonly artist: string | null;
  readonly credit: string | null;
  readonly objectName: string | null;
  readonly description: string | null;
}

export interface PlacePhotoDeps {
  readonly fetchPage: (
    url: string
  ) => Promise<{ readonly url: string; readonly html: string } | null>;
  readonly fetchImage: (url: string) => Promise<FetchedImage | null>;
  readonly searchCommonsGeo?: (
    lat: number,
    lng: number,
    radiusMeters: number
  ) => Promise<readonly WikimediaGeoHit[]>;
  readonly fetchCommonsImageInfo?: (
    pageIds: readonly number[]
  ) => Promise<readonly WikimediaImageInfo[]>;
  readonly searchCommonsText?: (query: string) => Promise<readonly WikimediaImageInfo[]>;
  /**
   * Whether CC-BY / CC-BY-SA Wikimedia Commons files (which require visible author + license
   * attribution in the UI) may be accepted. Defaults to `false` (CC0 / Public domain only)
   * until `apps/web` renders `metadata.image_source` attribution on place cards and pages.
   */
  readonly allowAttributionLicenses?: boolean;
}

export const MIN_PHOTO_SHORT_SIDE = 250;
export const MIN_PHOTO_LONG_SIDE = 400;
export const MAX_PHOTO_ASPECT = 3.2;
export const MIN_PHOTO_BYTES = 4_000;
export const MAX_PHOTO_BYTES = 5_000_000;
export const MAX_PHOTO_CANDIDATES = 12;
export const MAX_COMMONS_GEO_RADIUS_M = 250;

/**
 * Exact domains (and their subdomains) that are NEVER allowed as official websites or
 * Source 1 photo hosts: OTAs, hotel aggregators, map/review platforms, social networks,
 * shorteners, and CDNs belonging to them.
 */
const BLOCKED_EXACT_HOSTS: readonly string[] = [
  // OTAs & hotel/travel aggregators
  'booking.com',
  'bstatic.com',
  'agoda.com',
  'agoda.net',
  'tacdn.com',
  'traveloka.com',
  'trvl-media.com',
  'hotels.com',
  'muscache.com',
  'trip.com',
  'ctrip.com',
  'priceline.com',
  'orbitz.com',
  'vrbo.com',
  'hostelworld.com',
  'chudu24.com',
  'luxstay.com',
  'go2joy.vn',
  'vietnambooking.com',
  'bestprice.vn',
  // Google & maps
  'googleapis.com',
  'googleusercontent.com',
  'gstatic.com',
  'ggpht.com',
  'goo.gl',
  'g.page',
  'maps.app.goo.gl',
  // Social & messaging
  'fb.com',
  'fb.me',
  'fbsbx.com',
  'cdninstagram.com',
  'tiktokcdn.com',
  'tiktokv.com',
  'youtube.com',
  'youtu.be',
  'zalo.me',
  'zaloapp.com',
  'twitter.com',
  'x.com',
  'twimg.com',
  // Local/food/review aggregators & shorteners
  'foody.vn',
  'shopeefood.vn',
  'now.vn',
  'foursquare.com',
  'yelp.com',
  'bit.ly',
  'tinyurl.com',
  'linktr.ee',
  'wordpress.com',
  'blogspot.com',
  'business.site',
  'sites.google.com',
];

/**
 * Multi-TLD brand prefixes (matches `<prefix>*` as a registrable label, e.g. `tripadvisor.com.vn`,
 * `tripadvisor.co.uk`, `expedia.fr`, `google.co.jp`, `airbnb.com.vn`, `facebook.com`, `fbcdn.net`,
 * `instagram.com`, `tiktok.com`, `klook.com`, `mytour.vn`, `ivivu.com`, `vntrip.vn`).
 */
const BLOCKED_HOST_PREFIXES: readonly string[] = [
  'tripadvisor.',
  'expedia.',
  'airbnb.',
  'google.',
  'googleusercontent.',
  'facebook.',
  'fbcdn.',
  'instagram.',
  'tiktok.',
  'klook.',
  'mytour.',
  'ivivu.',
  'vntrip.',
  'trivago.',
  'kayak.',
  'skyscanner.',
];

const PLACEHOLDER_PATH_RE =
  /(?:^|[/_.-])(?:placeholder|no[-_]?image|noimage|default[-_]?(?:image|img|photo|avatar|thumb)|blank|spacer|pixel|transparent|1x1|dummy|lazy[-_]?load|loading|coming[-_]?soon|not[-_]?found)(?:[/_.-]|$)/i;

const LOGO_OR_ICON_PATH_RE =
  /(?:^|[/_.-])(?:logo|logos|favicon|apple[-_]?touch[-_]?icon|site[-_]?icon|brand[-_]?mark|wordmark|sprite|qr[-_]?code|qrcode|badge|seal|watermark|icon|icons|coat[-_]?of[-_]?arms|locator[-_]?map|flag[-_]?of)(?:[/_.-]|$)/i;

const MAX_HTML_SCAN_CHARS = 400_000;
const MAX_SCRIPT_OPEN_TAG_CHARS = 600;
const MAX_JSONLD_BLOCK_CHARS = 100_000;
const MAX_JSONLD_DEPTH = 6;
const MAX_JSONLD_URL_ARRAY_DEPTH = 4;
const MAX_JSONLD_URLS = 64;
const MAX_TAG_ATTRS = 64;
const MAX_PLACE_TEXT_CHARS = 2_048;
const MAX_COMMONS_HTML_CHARS = 16_384;
const MAX_LICENSE_NAME_CHARS = 256;
const MAX_LICENSE_URL_CHARS = 2_048;
const MAX_COMMONS_RAW_HITS = 500;

const CONTROL_CHAR_RE = /\p{Cc}/u;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasControlOrLoneSurrogate(value: string): boolean {
  return CONTROL_CHAR_RE.test(value) || hasLoneSurrogate(value);
}

function stripLoneSurrogates(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i]!;
    }
  }
  return out;
}

/** Slices `value` to at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
function safeSlice(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 0) return '';
  let end = maxChars;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    const next = value.charCodeAt(end);
    if (next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value) as unknown;
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  return /^(?:https?:)?\/\/[^/?#]*@/i.test(rawUrl);
}

/**
 * True when `hostname` belongs to an OTA, travel/review aggregator, social network, Google,
 * stock/image host, or logo aggregator.
 *
 * When `allowWikimediaUpload` is true (Source 2 verified via Wikimedia Commons API),
 * `upload.wikimedia.org` is permitted while all other blocked hosts remain refused.
 */
export function isBlockedPlacePhotoHost(
  hostname: string,
  options: { readonly allowWikimediaUpload?: boolean } = {}
): boolean {
  if (typeof hostname !== 'string') return true;
  const trimmed = hostname.trim();
  if (!trimmed || hasControlOrLoneSurrogate(trimmed) || /\s/.test(trimmed)) return true;
  if (trimmed.startsWith('.') || trimmed.includes('..')) return true;
  const host = trimmed.toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (options?.allowWikimediaUpload === true && host === 'upload.wikimedia.org') {
    return false;
  }
  if (isAggregatorHost(host)) return true;
  if (BLOCKED_EXACT_HOSTS.some(b => host === b || host.endsWith(`.${b}`))) return true;
  const labels = host.split('.');
  for (let i = 0; i < labels.length - 1; i += 1) {
    const suffix = labels.slice(i).join('.');
    if (BLOCKED_HOST_PREFIXES.some(prefix => suffix.startsWith(prefix))) {
      return true;
    }
  }
  return false;
}

/** True when a stored `place_details.website` points to a blocked OTA, social, or map host. */
export function isBlockedOfficialWebsiteHost(hostname: string): boolean {
  return isBlockedPlacePhotoHost(hostname, { allowWikimediaUpload: false });
}

/* ------------------------------------------------------------------------------------------ */
/* HTML parsing helpers (entity decode, attributes, JSON-LD)                                  */
/* ------------------------------------------------------------------------------------------ */

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    amp: '&',
    quot: '"',
    apos: "'",
    lt: '<',
    gt: '>',
  })
);

function codePoint(n: number, whitespaceControlsAsSpace = false): string {
  if (!Number.isInteger(n)) return '';
  if (whitespaceControlsAsSpace && (n === 0x09 || n === 0x0a || n === 0x0d)) {
    return ' ';
  }
  if (n < 0x20 || n > 0x10ffff) return '';
  if (n >= 0x7f && n <= 0x9f) return '';
  if (n >= 0xd800 && n <= 0xdfff) return '';
  return String.fromCodePoint(n);
}

function decodeEntities(
  value: string,
  options: { readonly whitespaceControlsAsSpace?: boolean } = {}
): string {
  const whitespaceControlsAsSpace = options.whitespaceControlsAsSpace === true;
  return value
    .replace(
      /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,5}));/gi,
      (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
        if (hex !== undefined) return codePoint(parseInt(hex, 16), whitespaceControlsAsSpace);
        if (dec !== undefined) return codePoint(parseInt(dec, 10), whitespaceControlsAsSpace);
        const lower = (name ?? '').toLowerCase();
        return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower]! : whole;
      }
    )
    .trim();
}

function parseAttrs(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m: RegExpExecArray | null;
  const body = tag.replace(/^<\s*[a-zA-Z0-9-]+/, '');
  let count = 0;
  while ((m = re.exec(body)) !== null && count < MAX_TAG_ATTRS) {
    count += 1;
    const name = m[1]!.toLowerCase();
    if (!attrs.has(name)) attrs.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ''));
  }
  return attrs;
}

function resolveHttpsUrl(raw: string | undefined, base: string): string | null {
  if (typeof raw !== 'string' || typeof base !== 'string') return null;
  const value = raw.trim();
  if (
    !value ||
    hasControlOrLoneSurrogate(value) ||
    hasControlOrLoneSurrogate(base) ||
    hasAuthorityAtSign(value) ||
    /^(?:data|javascript|blob|about|mailto|tel):/i.test(value)
  ) {
    return null;
  }
  try {
    const u = new URL(value, base);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    u.protocol = 'https:';
    u.hash = '';
    const serialized = u.toString();
    return hasControlOrLoneSurrogate(serialized) ? null : serialized;
  } catch {
    return null;
  }
}

function imagesFromJsonLd(node: unknown, out: string[], depth = 0): void {
  if (
    depth > MAX_JSONLD_DEPTH ||
    out.length >= MAX_JSONLD_URLS ||
    node === null ||
    node === undefined
  ) {
    return;
  }
  if (Array.isArray(node)) {
    const limit = Math.min(node.length, 50);
    for (let i = 0; i < limit && out.length < MAX_JSONLD_URLS; i += 1) {
      imagesFromJsonLd(node[i], out, depth + 1);
    }
    return;
  }
  if (!isPlainRecord(node)) return;

  const pushUrl = (v: unknown, nestedDepth: number): void => {
    if (out.length >= MAX_JSONLD_URLS || nestedDepth > MAX_JSONLD_URL_ARRAY_DEPTH) return;
    if (typeof v === 'string') {
      out.push(v);
    } else if (isPlainRecord(v)) {
      for (const key of ['url', 'contentUrl', '@id']) {
        if (Object.hasOwn(v, key) && typeof v[key] === 'string') {
          out.push(v[key]);
          return;
        }
      }
    } else if (Array.isArray(v)) {
      const limit = Math.min(v.length, 8);
      for (let i = 0; i < limit && out.length < MAX_JSONLD_URLS; i += 1) {
        pushUrl(v[i], nestedDepth + 1);
      }
    }
  };

  if (Object.hasOwn(node, 'image') && node.image !== undefined) {
    pushUrl(node.image, 0);
  }
  if (out.length < MAX_JSONLD_URLS && Object.hasOwn(node, 'photo') && node.photo !== undefined) {
    pushUrl(node.photo, 0);
  }
  for (const key of ['@graph', 'mainEntity', 'about', 'itemReviewed']) {
    if (out.length >= MAX_JSONLD_URLS) break;
    if (Object.hasOwn(node, key) && node[key] !== undefined) {
      imagesFromJsonLd(node[key], out, depth + 1);
    }
  }
}

/**
 * Extracts venue photo candidates from an official place website in priority order:
 *   1. `og:image` (`og:image`, `og:image:secure_url`, `og:image:url`)
 *   2. `twitter:image` (`twitter:image`, `twitter:image:src`)
 *   3. JSON-LD `image` / `photo`
 */
export function extractPlacePhotoCandidates(html: string, pageUrl: string): PlacePhotoCandidate[] {
  if (
    typeof html !== 'string' ||
    typeof pageUrl !== 'string' ||
    hasControlOrLoneSurrogate(pageUrl)
  ) {
    return [];
  }
  const out: PlacePhotoCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined, source: PlacePhotoCandidate['source']): void => {
    if (out.length >= MAX_PHOTO_CANDIDATES) return;
    const url = resolveHttpsUrl(raw, pageUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push({ url, source });
  };

  const head = safeSlice(html, MAX_HTML_SCAN_CHARS);
  const ogUrls: string[] = [];
  const twitterUrls: string[] = [];

  const metaRe = /<meta\b[^>]{0,3000}>/gi;
  let tm: RegExpExecArray | null;
  let metaCount = 0;
  while ((tm = metaRe.exec(head)) !== null && metaCount < 2000) {
    metaCount += 1;
    const attrs = parseAttrs(tm[0]);
    const key = (attrs.get('property') ?? attrs.get('name') ?? '').toLowerCase();
    const content = attrs.get('content');
    if (!content) continue;
    if (key === 'og:image' || key === 'og:image:secure_url' || key === 'og:image:url') {
      ogUrls.push(content);
    } else if (key === 'twitter:image' || key === 'twitter:image:src') {
      twitterUrls.push(content);
    }
  }

  for (const u of ogUrls) add(u, 'official_og_image');
  for (const u of twitterUrls) add(u, 'official_twitter_image');

  const scriptOpen = /<script\b/gi;
  const scriptClose = /<\/script\b/gi;
  let so: RegExpExecArray | null;
  let ldCount = 0;
  while (
    (so = scriptOpen.exec(head)) !== null &&
    ldCount < 20 &&
    out.length < MAX_PHOTO_CANDIDATES
  ) {
    const tagEnd = head.indexOf('>', so.index);
    if (tagEnd < 0) break;
    const openTag = safeSlice(
      head.slice(so.index, Math.min(tagEnd + 1, so.index + MAX_SCRIPT_OPEN_TAG_CHARS + 1)),
      MAX_SCRIPT_OPEN_TAG_CHARS
    );
    scriptOpen.lastIndex = tagEnd + 1;
    if (!/\btype\s*=\s*["']?application\/ld\+json/i.test(openTag)) continue;
    scriptClose.lastIndex = tagEnd + 1;
    const close = scriptClose.exec(head);
    if (!close) break;
    ldCount += 1;
    scriptOpen.lastIndex = close.index;
    const blockLen = close.index - (tagEnd + 1);
    if (blockLen <= 0 || blockLen > MAX_JSONLD_BLOCK_CHARS) continue;
    const rawJson = head.slice(tagEnd + 1, close.index).trim();
    if (!rawJson) continue;
    try {
      const urls: string[] = [];
      imagesFromJsonLd(JSON.parse(rawJson), urls);
      for (const u of urls) add(u, 'official_jsonld');
    } catch {
      // Malformed JSON-LD block is skipped; other sources still apply.
    }
  }

  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Photo judging                                                                              */
/* ------------------------------------------------------------------------------------------ */

function snapshotFetchedImage(raw: unknown): FetchedImage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  try {
    const rec = raw as Record<string, unknown>;
    return {
      url: rec.url as string,
      contentType: typeof rec.contentType === 'string' ? rec.contentType : '',
      bytes: rec.bytes as Uint8Array,
    };
  } catch {
    return null;
  }
}

export function judgePlacePhoto(
  image: FetchedImage,
  options: { readonly allowWikimediaUpload?: boolean } = {}
):
  | {
      readonly ok: true;
      readonly info: {
        readonly format: 'jpeg' | 'png' | 'webp';
        readonly width: number;
        readonly height: number;
      };
    }
  | { readonly ok: false; readonly reason: PlacePhotoRejection } {
  if (typeof image !== 'object' || image === null) {
    return { ok: false, reason: 'not-an-image' };
  }
  let imageUrl: unknown;
  let imageBytes: unknown;
  try {
    imageUrl = image.url;
    imageBytes = image.bytes;
  } catch {
    return { ok: false, reason: 'not-an-image' };
  }
  if (
    typeof imageUrl !== 'string' ||
    imageUrl !== imageUrl.trim() ||
    !imageUrl.startsWith('https://') ||
    hasControlOrLoneSurrogate(imageUrl) ||
    hasAuthorityAtSign(imageUrl)
  ) {
    return { ok: false, reason: 'insecure' };
  }
  let host = '';
  let pathTail = '';
  try {
    const parsed = new URL(imageUrl);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return { ok: false, reason: 'insecure' };
    }
    host = parsed.hostname;
    pathTail = parsed.pathname.split('/').slice(-2).join('/');
  } catch {
    return { ok: false, reason: 'insecure' };
  }
  if (isBlockedPlacePhotoHost(host, options)) {
    return { ok: false, reason: 'blocked-host' };
  }
  if (PLACEHOLDER_PATH_RE.test(pathTail)) {
    return { ok: false, reason: 'placeholder' };
  }
  if (LOGO_OR_ICON_PATH_RE.test(pathTail)) {
    return { ok: false, reason: 'logo-or-icon' };
  }
  if (!(imageBytes instanceof Uint8Array)) {
    return { ok: false, reason: 'not-an-image' };
  }
  if (imageBytes.length >= MAX_PHOTO_BYTES) {
    return { ok: false, reason: 'too-large' };
  }
  const info: ImageInfo | 'unsafe-svg' | null = sniffImage(imageBytes);
  if (!info || info === 'unsafe-svg') {
    return { ok: false, reason: 'not-an-image' };
  }
  if (info.format !== 'jpeg' && info.format !== 'png' && info.format !== 'webp') {
    return { ok: false, reason: 'not-a-photo' };
  }
  if (imageBytes.length < MIN_PHOTO_BYTES) {
    return { ok: false, reason: 'tiny-file' };
  }
  if (info.width === null || info.height === null || info.width <= 1 || info.height <= 1) {
    return { ok: false, reason: 'placeholder' };
  }
  const shortSide = Math.min(info.width, info.height);
  const longSide = Math.max(info.width, info.height);
  if (shortSide < MIN_PHOTO_SHORT_SIDE || longSide < MIN_PHOTO_LONG_SIDE) {
    return { ok: false, reason: 'too-small' };
  }
  if (longSide / shortSide > MAX_PHOTO_ASPECT) {
    return { ok: false, reason: 'bad-aspect' };
  }
  return {
    ok: true,
    info: { format: info.format, width: info.width, height: info.height },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Source 1: Official place website                                                           */
/* ------------------------------------------------------------------------------------------ */

export async function pickOfficialWebsitePhoto(
  websiteUrl: string,
  deps: Pick<PlacePhotoDeps, 'fetchPage' | 'fetchImage'>
): Promise<PlacePhotoPickResult> {
  if (
    typeof websiteUrl !== 'string' ||
    typeof deps !== 'object' ||
    deps === null ||
    typeof deps.fetchPage !== 'function' ||
    typeof deps.fetchImage !== 'function'
  ) {
    return { photo: null, rejected: [], candidates: 0 };
  }
  let normalizedUrl: string;
  let siteHost: string;
  try {
    const raw = websiteUrl.trim();
    if (!raw || hasControlOrLoneSurrogate(raw)) {
      return { photo: null, rejected: [], candidates: 0 };
    }
    const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    if (hasAuthorityAtSign(candidate)) {
      return { photo: null, rejected: [], candidates: 0 };
    }
    const parsed = new URL(candidate);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password
    ) {
      return { photo: null, rejected: [], candidates: 0 };
    }
    if (isBlockedOfficialWebsiteHost(parsed.hostname)) {
      return {
        photo: null,
        rejected: [{ url: parsed.toString(), source: 'official_og_image', reason: 'blocked-host' }],
        candidates: 0,
      };
    }
    normalizedUrl = parsed.toString();
    siteHost = registrableHost(parsed.hostname);
  } catch {
    return { photo: null, rejected: [], candidates: 0 };
  }

  let rawPage: { readonly url: string; readonly html: string } | null = null;
  try {
    rawPage = await deps.fetchPage(normalizedUrl);
  } catch {
    return {
      photo: null,
      rejected: [{ url: normalizedUrl, source: 'official_og_image', reason: 'fetch-failed' }],
      candidates: 0,
    };
  }
  if (typeof rawPage !== 'object' || rawPage === null) {
    return { photo: null, rejected: [], candidates: 0 };
  }
  let pageUrl: string;
  let pageHtml: string;
  try {
    if (typeof rawPage.url !== 'string' || typeof rawPage.html !== 'string') {
      return { photo: null, rejected: [], candidates: 0 };
    }
    pageUrl = rawPage.url;
    pageHtml = rawPage.html;
  } catch {
    return { photo: null, rejected: [], candidates: 0 };
  }

  // If the official website redirected to a blocked OTA/social page, refuse it outright.
  if (hasControlOrLoneSurrogate(pageUrl) || hasAuthorityAtSign(pageUrl)) {
    return { photo: null, rejected: [], candidates: 0 };
  }
  try {
    const finalPageUrl = new URL(pageUrl);
    if (
      (finalPageUrl.protocol !== 'https:' && finalPageUrl.protocol !== 'http:') ||
      finalPageUrl.username !== '' ||
      finalPageUrl.password !== ''
    ) {
      return { photo: null, rejected: [], candidates: 0 };
    }
    if (isBlockedOfficialWebsiteHost(finalPageUrl.hostname)) {
      return {
        photo: null,
        rejected: [{ url: pageUrl, source: 'official_og_image', reason: 'blocked-host' }],
        candidates: 0,
      };
    }
  } catch {
    return { photo: null, rejected: [], candidates: 0 };
  }

  const candidates = extractPlacePhotoCandidates(pageHtml, pageUrl);
  const rejected: RejectedPlacePhoto[] = [];

  for (const candidate of candidates) {
    let candidateHost = '';
    try {
      candidateHost = new URL(candidate.url).hostname;
    } catch {
      continue;
    }
    if (isBlockedPlacePhotoHost(candidateHost)) {
      rejected.push({ url: candidate.url, source: candidate.source, reason: 'blocked-host' });
      continue;
    }
    let rawFetched: FetchedImage | null = null;
    try {
      rawFetched = await deps.fetchImage(candidate.url);
    } catch {
      rejected.push({ url: candidate.url, source: candidate.source, reason: 'fetch-failed' });
      continue;
    }
    if (!rawFetched) {
      rejected.push({ url: candidate.url, source: candidate.source, reason: 'fetch-failed' });
      continue;
    }
    const fetched = snapshotFetchedImage(rawFetched);
    if (!fetched) {
      rejected.push({ url: candidate.url, source: candidate.source, reason: 'not-an-image' });
      continue;
    }
    const verdict = judgePlacePhoto(fetched, { allowWikimediaUpload: false });
    if (!verdict.ok) {
      rejected.push({ url: candidate.url, source: candidate.source, reason: verdict.reason });
      continue;
    }
    let finalHost = candidateHost;
    try {
      finalHost = new URL(fetched.url).hostname;
    } catch {
      // keep candidateHost
    }
    return {
      photo: {
        url: fetched.url,
        source: candidate.source,
        format: verdict.info.format,
        width: verdict.info.width,
        height: verdict.info.height,
        sameSite: siteHost !== '' && registrableHost(finalHost) === siteHost,
        pageUrl,
      },
      rejected,
      candidates: candidates.length,
    };
  }

  return { photo: null, rejected, candidates: candidates.length };
}

/* ------------------------------------------------------------------------------------------ */
/* Source 2: Wikimedia Commons (geosearch + text search + free license verification)          */
/* ------------------------------------------------------------------------------------------ */

const PLACE_NAME_STOP_WORDS: ReadonlySet<string> = new Set([
  'hotel',
  'hotels',
  'khach',
  'san',
  'resort',
  'resorts',
  'spa',
  'villa',
  'villas',
  'homestay',
  'hostel',
  'motel',
  'inn',
  'suite',
  'suites',
  'residence',
  'residences',
  'apartment',
  'apartments',
  'serviced',
  'nha',
  'nghi',
  'hang',
  'quan',
  'cafe',
  'coffee',
  'restaurant',
  'bar',
  'bistro',
  'lounge',
  'club',
  'the',
  'and',
  'for',
  'from',
  'with',
  'vietnam',
  'viet',
  'nam',
  'city',
  'center',
  'centre',
  'central',
  'boutique',
  'luxury',
  'grand',
  'international',
  'branch',
  'chi',
  'nhanh',
  'saigon',
  'hanoi',
  'danang',
  'nhatrang',
  'dalat',
  'hoian',
  'phuquoc',
  'vungtau',
  'sapa',
  'hue',
]);

/** Multi-word Vietnamese locality phrases stripped before tokenizing so city syllables never falsely match place names. */
const LOCALITY_PHRASES: readonly string[] = [
  'ho chi minh city',
  'ho chi minh',
  'thanh pho ho chi minh',
  'tp ho chi minh',
  'ba ria vung tau',
  'thua thien hue',
  'buon ma thuot',
  'da nang',
  'ha noi',
  'sai gon',
  'nha trang',
  'hoi an',
  'da lat',
  'phu quoc',
  'vung tau',
  'sa pa',
  'ha long',
  'hai phong',
  'can tho',
  'phan thiet',
  'quy nhon',
  'ba ria',
  'quang nam',
  'quang ninh',
  'khanh hoa',
  'lam dong',
  'lao cai',
  'kien giang',
  'binh duong',
  'dong nai',
  'hung yen',
  'thanh hoa',
  'nghe an',
  'ninh binh',
  'ninh thuan',
  'binh thuan',
  'viet nam',
  'thanh pho',
];

const LOCALITY_PHRASE_RES: readonly RegExp[] = LOCALITY_PHRASES.map(
  phrase => new RegExp(`(?:^| )${phrase}(?= |$)`, 'g')
);

/** Fold Vietnamese accents and split into lowercase ASCII words. */
export function foldPlaceText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  const bounded = safeSlice(text, MAX_PLACE_TEXT_CHARS);
  return stripLoneSurrogates(bounded)
    .replace(/\p{Cc}+/gu, ' ')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
}

function stripLocalityPhrases(foldedText: string): string {
  let cleaned = foldedText.replace(/[^a-z0-9]+/g, ' ').trim();
  for (const re of LOCALITY_PHRASE_RES) {
    re.lastIndex = 0;
    cleaned = cleaned.replace(re, ' ');
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

/** Distinctive tokens of a place name used to verify Wikimedia Commons file matches. */
export function placeNameTokens(name: string): string[] {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > MAX_PLACE_TEXT_CHARS ||
    hasControlOrLoneSurrogate(name)
  ) {
    return [];
  }
  const words = stripLocalityPhrases(foldPlaceText(name))
    .split(/[^a-z0-9]+/)
    .filter(w => w.length >= 3 && !PLACE_NAME_STOP_WORDS.has(w));
  return [...new Set(words)];
}

/**
 * Checks whether a Wikimedia Commons candidate's title/objectName matches the place name.
 * Locality phrases ("Ho Chi Minh", "Da Nang", "Ha Noi", ...) are stripped from both strings
 * first so city syllables never trigger false positives.
 * - For 1-2 distinctive tokens: requires ALL distinctive tokens to match.
 * - For 3+ distinctive tokens: requires >= 60% (and at least 2) to match.
 */
export function matchesPlaceTokens(
  placeName: string,
  candidateText: string,
  _mode: 'geosearch' | 'search' = 'geosearch'
): boolean {
  if (typeof placeName !== 'string' || typeof candidateText !== 'string') return false;
  if (
    placeName.length > MAX_PLACE_TEXT_CHARS ||
    candidateText.length > MAX_PLACE_TEXT_CHARS ||
    hasControlOrLoneSurrogate(placeName) ||
    hasControlOrLoneSurrogate(candidateText)
  ) {
    return false;
  }
  const tokens = placeNameTokens(placeName);
  if (tokens.length === 0) return false;
  const hay = stripLocalityPhrases(foldPlaceText(candidateText));
  const hayWords = new Set(hay.split(/[^a-z0-9]+/).filter(Boolean));
  const compactHay = hay.replace(/[^a-z0-9]+/g, '');
  let hits = 0;
  for (const token of tokens) {
    if (hayWords.has(token) || (token.length >= 5 && compactHay.includes(token))) {
      hits += 1;
    }
  }
  const required = tokens.length <= 2 ? tokens.length : Math.max(2, Math.ceil(tokens.length * 0.6));
  return hits >= required;
}

/**
 * Strips simple HTML tags from Wikimedia Commons `extmetadata` fields (`Artist`, `Credit`,
 * `ImageDescription`) into clean plain text.
 */
export function stripCommonsHtml(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const bounded = safeSlice(raw, MAX_COMMONS_HTML_CHARS);
  const withoutTags = bounded.replace(/<[^>]*>/g, ' ').replace(/<[^>]*$/, ' ');
  const decoded = decodeEntities(withoutTags, { whitespaceControlsAsSpace: true });
  const cleaned = stripLoneSurrogates(decoded)
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned === '' ? null : cleaned;
}

const DISALLOWED_LICENSE_RE =
  /(?:\bnc\b|non[-_\s]?commercial|\bnd\b|no[-_\s]?deriv|fair[-_\s]?use|copyrighted|all[-_\s]?rights[-_\s]?reserved|non[-_\s]?free|restricted)/i;

const PUBLIC_DOMAIN_LICENSE_RE =
  /^(?:cc0(?:\b|[-_\s]|$)|public\s*domain(?:\b|$)|pd(?:[-_\s]+[a-z0-9]+)*$|no\s+restrictions$)/i;

const CC_BY_LICENSE_RE = /^cc[-_\s]?by(?:[-_\s]?sa)?(?:[-_\s]?\d(?:\.\d)?)?(?:\b|$)/i;

export type WikimediaLicenseClass = 'public-domain' | 'attribution-required' | 'rejected';

/**
 * Classifies a Wikimedia Commons license string:
 * - `'public-domain'`: CC0 / Public domain / PD-* / No restrictions (usable without UI attribution).
 * - `'attribution-required'`: CC-BY / CC-BY-SA (free license, requires UI attribution).
 * - `'rejected'`: NC, ND, fair use, copyrighted, non-free, or unknown.
 */
export function classifyWikimediaLicense(
  licenseShortName: string | null | undefined,
  nonFree = false
): WikimediaLicenseClass {
  if (nonFree !== false) return 'rejected';
  if (typeof licenseShortName !== 'string') return 'rejected';
  if (
    licenseShortName.length > MAX_LICENSE_NAME_CHARS ||
    hasControlOrLoneSurrogate(licenseShortName)
  ) {
    return 'rejected';
  }
  const raw = licenseShortName.trim();
  if (!raw) return 'rejected';
  if (DISALLOWED_LICENSE_RE.test(raw)) return 'rejected';
  if (PUBLIC_DOMAIN_LICENSE_RE.test(raw)) return 'public-domain';
  if (CC_BY_LICENSE_RE.test(raw)) return 'attribution-required';
  return 'rejected';
}

/**
 * True when a Wikimedia Commons license is legally cacheable under the active attribution mode.
 * When `allowAttribution` is false (default), only CC0 / Public domain licenses pass.
 * When `allowAttribution` is true, CC-BY and CC-BY-SA also pass.
 */
export function isFreeWikimediaLicense(
  licenseShortName: string | null | undefined,
  nonFree = false,
  options: { readonly allowAttribution?: boolean } = {}
): boolean {
  const kind = classifyWikimediaLicense(licenseShortName, nonFree);
  if (kind === 'public-domain') return true;
  if (kind === 'attribution-required') return options?.allowAttribution === true;
  return false;
}

const ALLOWED_COMMONS_MIME: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

function commonsPageUrl(fileTitle: string): string {
  const trimmed = fileTitle.trim();
  const normalized = trimmed.startsWith('File:') ? trimmed : `File:${trimmed}`;
  return `https://commons.wikimedia.org/wiki/${encodeURIComponent(normalized.replace(/ /g, '_')).replace(/%3A/g, ':')}`;
}

function isWikimediaUploadUrl(rawUrl: string): boolean {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl !== rawUrl.trim() ||
    hasControlOrLoneSurrogate(rawUrl) ||
    hasAuthorityAtSign(rawUrl)
  ) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'upload.wikimedia.org' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === '' &&
      !isBlockedPlacePhotoHost(parsed.hostname, { allowWikimediaUpload: true })
    );
  } catch {
    return false;
  }
}

function normalizeLicenseUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_LICENSE_URL_CHARS ||
    hasControlOrLoneSurrogate(trimmed) ||
    hasAuthorityAtSign(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return null;
    }
    const serialized = parsed.toString();
    return hasControlOrLoneSurrogate(serialized) ? null : serialized;
  } catch {
    return null;
  }
}

function sanitizeGeoHit(raw: unknown): WikimediaGeoHit | null {
  if (!isPlainRecord(raw)) return null;
  try {
    const pageId = Object.hasOwn(raw, 'pageId') ? raw.pageId : undefined;
    const title = Object.hasOwn(raw, 'title') ? raw.title : undefined;
    const distMeters = Object.hasOwn(raw, 'distMeters') ? raw.distMeters : undefined;
    if (
      typeof pageId !== 'number' ||
      !Number.isSafeInteger(pageId) ||
      pageId <= 0 ||
      typeof title !== 'string' ||
      typeof distMeters !== 'number' ||
      !Number.isFinite(distMeters) ||
      distMeters < 0
    ) {
      return null;
    }
    return { pageId, title, distMeters };
  } catch {
    return null;
  }
}

function sanitizeCommonsImageInfo(raw: unknown): WikimediaImageInfo | null {
  if (!isPlainRecord(raw)) return null;
  try {
    const read = (key: string): unknown => (Object.hasOwn(raw, key) ? raw[key] : undefined);
    const pageId = read('pageId');
    if (typeof pageId !== 'number' || !Number.isSafeInteger(pageId) || pageId <= 0) {
      return null;
    }
    const title = read('title');
    const url = read('url');
    const thumbUrl = read('thumbUrl');
    const width = read('width');
    const height = read('height');
    const mime = read('mime');
    const licenseShortName = read('licenseShortName');
    const licenseUrl = read('licenseUrl');
    const nonFree = read('nonFree');
    const artist = read('artist');
    const credit = read('credit');
    const objectName = read('objectName');
    const description = read('description');

    return {
      pageId,
      title: typeof title === 'string' ? title : '',
      url: typeof url === 'string' ? url : '',
      thumbUrl: typeof thumbUrl === 'string' && thumbUrl.trim() !== '' ? thumbUrl : null,
      width: typeof width === 'number' && Number.isFinite(width) && width >= 0 ? width : 0,
      height: typeof height === 'number' && Number.isFinite(height) && height >= 0 ? height : 0,
      mime: typeof mime === 'string' ? mime : '',
      licenseShortName: typeof licenseShortName === 'string' ? licenseShortName : null,
      licenseUrl: typeof licenseUrl === 'string' ? licenseUrl : null,
      nonFree: nonFree !== false,
      artist: typeof artist === 'string' ? artist : null,
      credit: typeof credit === 'string' ? credit : null,
      objectName: typeof objectName === 'string' ? objectName : null,
      description: typeof description === 'string' ? description : null,
    };
  } catch {
    return null;
  }
}

async function evaluateCommonsCandidates(
  placeName: string,
  candidates: ReadonlyArray<{
    readonly info: WikimediaImageInfo;
    readonly distMeters: number | null;
  }>,
  source: 'wikimedia_commons_geosearch' | 'wikimedia_commons_search',
  deps: Pick<PlacePhotoDeps, 'fetchImage' | 'allowAttributionLicenses'>
): Promise<PlacePhotoPickResult> {
  const rejected: RejectedPlacePhoto[] = [];
  const mode = source === 'wikimedia_commons_geosearch' ? 'geosearch' : 'search';
  const allowAttribution = deps.allowAttributionLicenses === true;

  for (const { info, distMeters } of candidates) {
    const candidateUrl = info.thumbUrl ?? info.url;
    if (
      distMeters !== null &&
      (typeof distMeters !== 'number' ||
        !Number.isFinite(distMeters) ||
        distMeters < 0 ||
        distMeters > MAX_COMMONS_GEO_RADIUS_M)
    ) {
      rejected.push({ url: candidateUrl, source, reason: 'too-far' });
      continue;
    }
    const licenseClass = classifyWikimediaLicense(info.licenseShortName, info.nonFree);
    if (licenseClass === 'rejected') {
      rejected.push({ url: candidateUrl, source, reason: 'non-free-license' });
      continue;
    }
    if (licenseClass === 'attribution-required' && !allowAttribution) {
      rejected.push({ url: candidateUrl, source, reason: 'attribution-required' });
      continue;
    }
    if (
      typeof info.title !== 'string' ||
      info.title.trim() === '' ||
      hasControlOrLoneSurrogate(info.title)
    ) {
      rejected.push({ url: candidateUrl, source, reason: 'name-mismatch' });
      continue;
    }
    // Match against file title and ObjectName only (never free-form description, which frequently
    // mentions surrounding streets/districts/cities).
    const candidateText = safeSlice(
      [info.title.replace(/^File:/i, ''), stripCommonsHtml(info.objectName) ?? ''].join(' '),
      MAX_PLACE_TEXT_CHARS
    );
    if (!matchesPlaceTokens(placeName, candidateText, mode)) {
      rejected.push({ url: candidateUrl, source, reason: 'name-mismatch' });
      continue;
    }
    const mime = typeof info.mime === 'string' ? info.mime.trim().toLowerCase() : '';
    if (!ALLOWED_COMMONS_MIME.has(mime)) {
      rejected.push({ url: candidateUrl, source, reason: 'not-a-photo' });
      continue;
    }
    if (hasControlOrLoneSurrogate(candidateUrl) || hasAuthorityAtSign(candidateUrl)) {
      rejected.push({ url: candidateUrl, source, reason: 'insecure' });
      continue;
    }
    if (!isWikimediaUploadUrl(candidateUrl)) {
      rejected.push({ url: candidateUrl, source, reason: 'blocked-host' });
      continue;
    }
    let rawFetched: FetchedImage | null = null;
    try {
      rawFetched = await deps.fetchImage(candidateUrl);
    } catch {
      rejected.push({ url: candidateUrl, source, reason: 'fetch-failed' });
      continue;
    }
    if (!rawFetched) {
      rejected.push({ url: candidateUrl, source, reason: 'fetch-failed' });
      continue;
    }
    const fetched = snapshotFetchedImage(rawFetched);
    if (!fetched) {
      rejected.push({ url: candidateUrl, source, reason: 'not-an-image' });
      continue;
    }
    const verdict = judgePlacePhoto(fetched, { allowWikimediaUpload: true });
    if (!verdict.ok) {
      rejected.push({ url: candidateUrl, source, reason: verdict.reason });
      continue;
    }
    // Enforce post-redirect Wikimedia Commons upload host verification on fetched.url.
    if (!isWikimediaUploadUrl(fetched.url)) {
      rejected.push({ url: candidateUrl, source, reason: 'blocked-host' });
      continue;
    }
    return {
      photo: {
        url: fetched.url,
        source,
        format: verdict.info.format,
        width: verdict.info.width,
        height: verdict.info.height,
        sameSite: false,
        commons: {
          fileTitle: info.title,
          pageUrl: commonsPageUrl(info.title),
          license: info.licenseShortName!.trim(),
          licenseUrl: normalizeLicenseUrl(info.licenseUrl),
          author: stripCommonsHtml(info.artist),
          credit: stripCommonsHtml(info.credit),
          distanceMeters: distMeters,
        },
      },
      rejected,
      candidates: candidates.length,
    };
  }

  return { photo: null, rejected, candidates: candidates.length };
}

export async function pickWikimediaCommonsPhoto(
  input: PlacePhotoInput,
  deps: Pick<
    PlacePhotoDeps,
    | 'fetchImage'
    | 'searchCommonsGeo'
    | 'fetchCommonsImageInfo'
    | 'searchCommonsText'
    | 'allowAttributionLicenses'
  >
): Promise<PlacePhotoPickResult> {
  if (
    typeof input !== 'object' ||
    input === null ||
    typeof deps !== 'object' ||
    deps === null ||
    typeof deps.fetchImage !== 'function'
  ) {
    return { photo: null, rejected: [], candidates: 0 };
  }
  const placeName = typeof input.name === 'string' ? input.name : '';
  const rejected: RejectedPlacePhoto[] = [];
  let totalCandidates = 0;

  // 2a. Geosearch within <= 250 m when valid coordinates are available.
  const hasCoords =
    typeof input.geoLat === 'number' &&
    typeof input.geoLng === 'number' &&
    Number.isFinite(input.geoLat) &&
    Number.isFinite(input.geoLng) &&
    Math.abs(input.geoLat) <= 90 &&
    Math.abs(input.geoLng) <= 180;

  if (
    hasCoords &&
    typeof deps.searchCommonsGeo === 'function' &&
    typeof deps.fetchCommonsImageInfo === 'function'
  ) {
    let rawGeoHits: unknown = null;
    try {
      rawGeoHits = await deps.searchCommonsGeo(
        input.geoLat!,
        input.geoLng!,
        MAX_COMMONS_GEO_RADIUS_M
      );
    } catch {
      rawGeoHits = null;
    }

    if (Array.isArray(rawGeoHits)) {
      const bestByPageId = new Map<number, WikimediaGeoHit>();
      let geoLen = 0;
      try {
        geoLen = Math.min(rawGeoHits.length, MAX_COMMONS_RAW_HITS);
      } catch {
        geoLen = 0;
      }
      for (let i = 0; i < geoLen; i += 1) {
        let rawHit: unknown;
        try {
          rawHit = rawGeoHits[i];
        } catch {
          continue;
        }
        const hit = sanitizeGeoHit(rawHit);
        if (!hit || hit.distMeters > MAX_COMMONS_GEO_RADIUS_M) continue;
        const existing = bestByPageId.get(hit.pageId);
        if (!existing || hit.distMeters < existing.distMeters) {
          bestByPageId.set(hit.pageId, hit);
        }
      }

      const nearHits = [...bestByPageId.values()]
        .sort((a, b) => a.distMeters - b.distMeters)
        .slice(0, MAX_PHOTO_CANDIDATES);

      if (nearHits.length > 0) {
        let rawInfos: unknown = null;
        try {
          rawInfos = await deps.fetchCommonsImageInfo(nearHits.map(h => h.pageId));
        } catch {
          rawInfos = null;
        }

        if (Array.isArray(rawInfos)) {
          const infoByPageId = new Map<number, WikimediaImageInfo>();
          let infoLen = 0;
          try {
            infoLen = Math.min(rawInfos.length, MAX_COMMONS_RAW_HITS);
          } catch {
            infoLen = 0;
          }
          for (let i = 0; i < infoLen; i += 1) {
            let rawInfo: unknown;
            try {
              rawInfo = rawInfos[i];
            } catch {
              continue;
            }
            const info = sanitizeCommonsImageInfo(rawInfo);
            if (info && !infoByPageId.has(info.pageId)) {
              infoByPageId.set(info.pageId, info);
            }
          }

          const ordered: Array<{
            readonly info: WikimediaImageInfo;
            readonly distMeters: number;
          }> = [];
          for (const hit of nearHits) {
            const info = infoByPageId.get(hit.pageId);
            if (info !== undefined) {
              ordered.push({ info, distMeters: hit.distMeters });
            }
          }

          const geoResult = await evaluateCommonsCandidates(
            placeName,
            ordered,
            'wikimedia_commons_geosearch',
            deps
          );
          totalCandidates += geoResult.candidates;
          rejected.push(...geoResult.rejected);
          if (geoResult.photo) {
            return { photo: geoResult.photo, rejected, candidates: totalCandidates };
          }
        }
      }
    }
  }

  // 2b. Exact place name + city/province search fallback.
  if (typeof deps.searchCommonsText === 'function' && placeNameTokens(placeName).length > 0) {
    const cleanName = placeName.replace(/"/g, ' ').trim();
    const rawCity =
      typeof input.cityOrProvince === 'string' &&
      input.cityOrProvince.length <= MAX_PLACE_TEXT_CHARS &&
      !hasControlOrLoneSurrogate(input.cityOrProvince)
        ? input.cityOrProvince
        : '';
    const city = rawCity.replace(/"/g, ' ').trim();
    const query = city ? `"${cleanName}" ${city}` : `"${cleanName}"`;
    let rawSearchHits: unknown = null;
    try {
      rawSearchHits = await deps.searchCommonsText(query);
    } catch {
      rawSearchHits = null;
    }

    if (Array.isArray(rawSearchHits)) {
      const searchHits: Array<{ readonly info: WikimediaImageInfo; readonly distMeters: null }> =
        [];
      let searchLen = 0;
      try {
        searchLen = Math.min(rawSearchHits.length, MAX_COMMONS_RAW_HITS);
      } catch {
        searchLen = 0;
      }
      for (let i = 0; i < searchLen && searchHits.length < MAX_PHOTO_CANDIDATES; i += 1) {
        let rawHit: unknown;
        try {
          rawHit = rawSearchHits[i];
        } catch {
          continue;
        }
        const info = sanitizeCommonsImageInfo(rawHit);
        if (info) {
          searchHits.push({ info, distMeters: null });
        }
      }

      const searchResult = await evaluateCommonsCandidates(
        placeName,
        searchHits,
        'wikimedia_commons_search',
        deps
      );
      totalCandidates += searchResult.candidates;
      rejected.push(...searchResult.rejected);
      if (searchResult.photo) {
        return { photo: searchResult.photo, rejected, candidates: totalCandidates };
      }
    }
  }

  return { photo: null, rejected, candidates: totalCandidates };
}

/* ------------------------------------------------------------------------------------------ */
/* Combined resolver: strict Source 1 -> Source 2 priority                                    */
/* ------------------------------------------------------------------------------------------ */

export async function resolvePlacePhoto(
  input: PlacePhotoInput,
  deps: PlacePhotoDeps
): Promise<PlacePhotoPickResult> {
  if (typeof input !== 'object' || input === null || typeof deps !== 'object' || deps === null) {
    return { photo: null, rejected: [], candidates: 0 };
  }
  const rejected: RejectedPlacePhoto[] = [];
  let candidates = 0;

  // Source 1: Official place website
  if (typeof input.website === 'string' && input.website.trim() !== '') {
    const siteResult = await pickOfficialWebsitePhoto(input.website, deps);
    candidates += siteResult.candidates;
    rejected.push(...siteResult.rejected);
    if (siteResult.photo) {
      return { photo: siteResult.photo, rejected, candidates };
    }
  }

  // Source 2: Wikimedia Commons
  const commonsResult = await pickWikimediaCommonsPhoto(input, deps);
  candidates += commonsResult.candidates;
  rejected.push(...commonsResult.rejected);
  if (commonsResult.photo) {
    return { photo: commonsResult.photo, rejected, candidates };
  }

  return { photo: null, rejected, candidates };
}
