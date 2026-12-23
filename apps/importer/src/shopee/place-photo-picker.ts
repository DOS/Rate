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
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (options.allowWikimediaUpload && host === 'upload.wikimedia.org') {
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

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
};

function codePoint(n: number): string {
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

function decodeEntities(value: string): string {
  return value
    .replace(
      /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,5}));/gi,
      (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
        if (hex !== undefined) return codePoint(parseInt(hex, 16));
        if (dec !== undefined) return codePoint(parseInt(dec, 10));
        return NAMED_ENTITIES[(name ?? '').toLowerCase()] ?? whole;
      }
    )
    .trim();
}

function parseAttrs(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m: RegExpExecArray | null;
  const body = tag.replace(/^<\s*[a-zA-Z0-9-]+/, '');
  while ((m = re.exec(body)) !== null) {
    const name = m[1]!.toLowerCase();
    if (!attrs.has(name)) attrs.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ''));
  }
  return attrs;
}

function resolveHttpsUrl(raw: string | undefined, base: string): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value || /^(?:data|javascript|blob|about|mailto|tel):/i.test(value)) return null;
  try {
    const u = new URL(value, base);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    u.protocol = 'https:';
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

function imagesFromJsonLd(node: unknown, out: string[], depth = 0): void {
  if (depth > 6 || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 50)) imagesFromJsonLd(item, out, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  const rec = node as Record<string, unknown>;
  const pushUrl = (v: unknown): void => {
    if (typeof v === 'string') {
      out.push(v);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      for (const key of ['url', 'contentUrl', '@id']) {
        if (typeof o[key] === 'string') {
          out.push(o[key] as string);
          return;
        }
      }
    } else if (Array.isArray(v)) {
      for (const x of v.slice(0, 8)) pushUrl(x);
    }
  };
  if (rec.image !== undefined) pushUrl(rec.image);
  if (rec.photo !== undefined) pushUrl(rec.photo);
  for (const key of ['@graph', 'mainEntity', 'about', 'itemReviewed']) {
    if (rec[key] !== undefined) imagesFromJsonLd(rec[key], out, depth + 1);
  }
}

/**
 * Extracts venue photo candidates from an official place website in priority order:
 *   1. `og:image` (`og:image`, `og:image:secure_url`, `og:image:url`)
 *   2. `twitter:image` (`twitter:image`, `twitter:image:src`)
 *   3. JSON-LD `image` / `photo`
 */
export function extractPlacePhotoCandidates(html: string, pageUrl: string): PlacePhotoCandidate[] {
  const out: PlacePhotoCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined, source: PlacePhotoCandidate['source']): void => {
    const url = resolveHttpsUrl(raw, pageUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push({ url, source });
  };

  const head = html.slice(0, 400_000);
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
  while ((so = scriptOpen.exec(head)) !== null && ldCount < 20) {
    const tagEnd = head.indexOf('>', so.index);
    if (tagEnd < 0) break;
    const openTag = head.slice(so.index, Math.min(tagEnd + 1, so.index + 600));
    scriptOpen.lastIndex = tagEnd + 1;
    if (!/\btype\s*=\s*["']?application\/ld\+json/i.test(openTag)) continue;
    scriptClose.lastIndex = tagEnd + 1;
    const close = scriptClose.exec(head);
    if (!close) break;
    ldCount += 1;
    scriptOpen.lastIndex = close.index;
    try {
      const urls: string[] = [];
      imagesFromJsonLd(JSON.parse(head.slice(tagEnd + 1, close.index).trim()), urls);
      for (const u of urls) add(u, 'official_jsonld');
    } catch {
      // Malformed JSON-LD block is skipped; other sources still apply.
    }
  }

  return out.slice(0, MAX_PHOTO_CANDIDATES);
}

/* ------------------------------------------------------------------------------------------ */
/* Photo judging                                                                              */
/* ------------------------------------------------------------------------------------------ */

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
  if (!image.url.startsWith('https://')) {
    return { ok: false, reason: 'insecure' };
  }
  let host = '';
  let pathTail = '';
  try {
    const parsed = new URL(image.url);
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
  if (image.bytes.length >= MAX_PHOTO_BYTES) {
    return { ok: false, reason: 'too-large' };
  }
  const info: ImageInfo | 'unsafe-svg' | null = sniffImage(image.bytes);
  if (!info || info === 'unsafe-svg') {
    return { ok: false, reason: 'not-an-image' };
  }
  if (info.format !== 'jpeg' && info.format !== 'png' && info.format !== 'webp') {
    return { ok: false, reason: 'not-a-photo' };
  }
  if (image.bytes.length < MIN_PHOTO_BYTES) {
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
  let normalizedUrl: string;
  let siteHost: string;
  try {
    const raw = websiteUrl.trim();
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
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

  const page = await deps.fetchPage(normalizedUrl);
  if (!page) {
    return { photo: null, rejected: [], candidates: 0 };
  }

  // If the official website redirected to a blocked OTA/social page, refuse it outright.
  try {
    const finalPageHost = new URL(page.url).hostname;
    if (isBlockedOfficialWebsiteHost(finalPageHost)) {
      return {
        photo: null,
        rejected: [{ url: page.url, source: 'official_og_image', reason: 'blocked-host' }],
        candidates: 0,
      };
    }
  } catch {
    return { photo: null, rejected: [], candidates: 0 };
  }

  const candidates = extractPlacePhotoCandidates(page.html, page.url);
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
    const fetched = await deps.fetchImage(candidate.url);
    if (!fetched) {
      rejected.push({ url: candidate.url, source: candidate.source, reason: 'fetch-failed' });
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
        pageUrl: page.url,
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

/** Fold Vietnamese accents and split into lowercase ASCII words. */
export function foldPlaceText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
}

function stripLocalityPhrases(foldedText: string): string {
  let cleaned = foldedText.replace(/[^a-z0-9]+/g, ' ').trim();
  for (const phrase of LOCALITY_PHRASES) {
    cleaned = cleaned.replace(new RegExp(`(?:^| )${phrase}(?= |$)`, 'g'), ' ');
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

/** Distinctive tokens of a place name used to verify Wikimedia Commons file matches. */
export function placeNameTokens(name: string): string[] {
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
  if (!raw) return null;
  const text = decodeEntities(raw.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  return text === '' ? null : text;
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
  if (nonFree) return 'rejected';
  const raw = (licenseShortName ?? '').trim();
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
  if (kind === 'attribution-required') return options.allowAttribution === true;
  return false;
}

const ALLOWED_COMMONS_MIME: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

function commonsPageUrl(fileTitle: string): string {
  const normalized = fileTitle.startsWith('File:') ? fileTitle : `File:${fileTitle}`;
  return `https://commons.wikimedia.org/wiki/${encodeURIComponent(normalized.replace(/ /g, '_')).replace(/%3A/g, ':')}`;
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
    if (distMeters !== null && distMeters > MAX_COMMONS_GEO_RADIUS_M) {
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
    // Match against file title and ObjectName only (never free-form description, which frequently
    // mentions surrounding streets/districts/cities).
    const candidateText = [
      info.title.replace(/^File:/i, ''),
      stripCommonsHtml(info.objectName) ?? '',
    ].join(' ');
    if (!matchesPlaceTokens(placeName, candidateText, mode)) {
      rejected.push({ url: candidateUrl, source, reason: 'name-mismatch' });
      continue;
    }
    if (!ALLOWED_COMMONS_MIME.has(info.mime.toLowerCase())) {
      rejected.push({ url: candidateUrl, source, reason: 'not-a-photo' });
      continue;
    }
    if (
      !candidateUrl.startsWith('https://upload.wikimedia.org/') ||
      isBlockedPlacePhotoHost(new URL(candidateUrl).hostname, { allowWikimediaUpload: true })
    ) {
      rejected.push({ url: candidateUrl, source, reason: 'blocked-host' });
      continue;
    }
    const fetched = await deps.fetchImage(candidateUrl);
    if (!fetched) {
      rejected.push({ url: candidateUrl, source, reason: 'fetch-failed' });
      continue;
    }
    const verdict = judgePlacePhoto(fetched, { allowWikimediaUpload: true });
    if (!verdict.ok) {
      rejected.push({ url: candidateUrl, source, reason: verdict.reason });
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
          licenseUrl:
            info.licenseUrl && /^https?:\/\//i.test(info.licenseUrl) ? info.licenseUrl : null,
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

  if (hasCoords && deps.searchCommonsGeo && deps.fetchCommonsImageInfo) {
    const geoHits = await deps.searchCommonsGeo(
      input.geoLat!,
      input.geoLng!,
      MAX_COMMONS_GEO_RADIUS_M
    );
    const nearHits = geoHits
      .filter(h => Number.isFinite(h.distMeters) && h.distMeters <= MAX_COMMONS_GEO_RADIUS_M)
      .sort((a, b) => a.distMeters - b.distMeters)
      .slice(0, MAX_PHOTO_CANDIDATES);

    if (nearHits.length > 0) {
      const distByPageId = new Map(nearHits.map(h => [h.pageId, h.distMeters]));
      const infos = await deps.fetchCommonsImageInfo(nearHits.map(h => h.pageId));
      const ordered = nearHits
        .map(h => infos.find(i => i.pageId === h.pageId))
        .filter((i): i is WikimediaImageInfo => i !== undefined)
        .map(info => ({ info, distMeters: distByPageId.get(info.pageId) ?? null }));

      const geoResult = await evaluateCommonsCandidates(
        input.name,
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

  // 2b. Exact place name + city/province search fallback.
  if (deps.searchCommonsText && placeNameTokens(input.name).length > 0) {
    const cleanName = input.name.replace(/"/g, ' ').trim();
    const city = (input.cityOrProvince ?? '').replace(/"/g, ' ').trim();
    const query = city ? `"${cleanName}" ${city}` : `"${cleanName}"`;
    const searchHits = (await deps.searchCommonsText(query)).slice(0, MAX_PHOTO_CANDIDATES);
    const searchResult = await evaluateCommonsCandidates(
      input.name,
      searchHits.map(info => ({ info, distMeters: null })),
      'wikimedia_commons_search',
      deps
    );
    totalCandidates += searchResult.candidates;
    rejected.push(...searchResult.rejected);
    if (searchResult.photo) {
      return { photo: searchResult.photo, rejected, candidates: totalCandidates };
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
  const rejected: RejectedPlacePhoto[] = [];
  let candidates = 0;

  // Source 1: Official place website
  if (input.website && input.website.trim() !== '') {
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
