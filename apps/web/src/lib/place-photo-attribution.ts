/**
 * Place photo attribution resolver and schema.org ImageObject builder (DOS/Rate#4733).
 *
 * Reads `metadata.image_source` (`kind: 'free_place_photo'`) written by
 * `apps/importer/src/shopee/jobs/set-free-place-photos.ts` (DOS/Rate#4676)
 * so legal Wikimedia Commons CC-BY/CC-BY-SA/CC0/Public domain credits and
 * official-website photo provenance render visibly on detail pages and travel
 * inside schema.org `ImageObject` JSON-LD.
 */

import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  readSafeOwnProp,
  sanitizeInlineText,
  sanitizeLoneSurrogates,
  setOwnProperty,
  sliceUtf16Safe,
} from './client-guards';
import { deviceImageJsonLd } from './device-images';

const MAX_URL_LEN = 2_048;
const MAX_CREDIT_TEXT_LEN = 512;
const MAX_LICENSE_LEN = 128;

const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PRIVATE_172_HOST_RE = /^172\.(?:1[6-9]|2\d|3[01])\./;
const CGNAT_100_HOST_RE = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const MULTICAST_OR_RESERVED_IPV4_RE = /^(?:22[4-9]|2[34]\d|25[0-5])\./;
const TRAILING_DOTS_RE = /\.+$/;
const LEADING_WWW_RE = /^www\./;

const WIKIMEDIA_VIA_VALUES: ReadonlySet<string> = new Set([
  'wikimedia_commons',
  'wikimedia_commons_geosearch',
  'wikimedia_commons_search',
]);

const OFFICIAL_SITE_VIA_VALUES: ReadonlySet<string> = new Set([
  'official_og_image',
  'official_twitter_image',
  'official_jsonld',
]);

const ALLOWED_LICENSE_DOMAINS: readonly string[] = [
  'creativecommons.org',
  'wikimedia.org',
  'wikipedia.org',
];

export interface WikimediaCommonsPlacePhotoAttribution {
  readonly kind: 'wikimedia_commons';
  readonly author: string | null;
  readonly displayCredit: string | null;
  readonly license: string;
  readonly licenseUrl: string | null;
  readonly sourceUrl: string;
  readonly creditText: string;
}

export interface OfficialWebsitePlacePhotoAttribution {
  readonly kind: 'official_website';
  readonly sourceUrl: string;
  readonly host: string;
}

export type PlacePhotoAttribution =
  WikimediaCommonsPlacePhotoAttribution | OfficialWebsitePlacePhotoAttribution;

interface ParsedHttpsUrl {
  readonly url: string;
  readonly host: string;
}

function sanitizeBoundedText(value: string, maxLen: number): string {
  return sliceUtf16Safe(sanitizeLoneSurrogates(value), maxLen);
}

function parseSafeHttpsUrl(raw: unknown): ParsedHttpsUrl | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_URL_LEN) return null;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;

    const rawHost = parsed.hostname.toLowerCase();
    if (rawHost.endsWith('..')) return null;
    const host = rawHost.replace(TRAILING_DOTS_RE, '');
    if (
      !host ||
      host.startsWith('.') ||
      host.includes('..') ||
      host === 'localhost' ||
      host === 'localhost.localdomain' ||
      host.endsWith('.local') ||
      host.endsWith('.localdomain') ||
      host.endsWith('.internal') ||
      host.endsWith('.localhost') ||
      host.endsWith('.lan') ||
      host.endsWith('.home.arpa') ||
      host.startsWith('[') ||
      host.includes(':') ||
      !host.includes('.')
    ) {
      return null;
    }
    if (
      IPV4_HOST_RE.test(host) &&
      (host.startsWith('0.') ||
        host.startsWith('127.') ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        host.startsWith('169.254.') ||
        PRIVATE_172_HOST_RE.test(host) ||
        CGNAT_100_HOST_RE.test(host) ||
        MULTICAST_OR_RESERVED_IPV4_RE.test(host))
    ) {
      return null;
    }
    const normalized = parsed.toString();
    if (normalized.length > MAX_URL_LEN) return null;
    return { url: normalized, host };
  } catch {
    return null;
  }
}

function isAllowedHostOrSubdomain(
  host: string,
  allowedDomains: readonly string[]
): boolean {
  for (let i = 0; i < allowedDomains.length; i += 1) {
    const domain = allowedDomains[i]!;
    if (host === domain || host.endsWith(`.${domain}`)) {
      return true;
    }
  }
  return false;
}

function parseSafeLicenseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_URL_LEN) return null;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Upgrade http:// license URLs stored by Wikimedia extmetadata to https://.
  const normalizedInput = /^http:\/\//i.test(trimmed)
    ? `https://${trimmed.slice('http://'.length)}`
    : trimmed;
  const parsed = parseSafeHttpsUrl(normalizedInput);
  if (
    !parsed ||
    !isAllowedHostOrSubdomain(parsed.host, ALLOWED_LICENSE_DOMAINS)
  ) {
    return null;
  }
  return parsed.url;
}

/**
 * Resolves visible attribution metadata for a free place photo (`metadata.image_source`)
 * when trimmed `src` matches `metadata.image_source.url`.
 */
export function resolvePlacePhotoAttribution(
  src: string | null | undefined,
  metadata: unknown
): PlacePhotoAttribution | null {
  if (typeof src !== 'string' || !isPlainRecord(metadata)) return null;
  if (src.length === 0 || src.length > MAX_URL_LEN) return null;
  if (HAS_LONE_SURROGATE_RE.test(src) || HAS_CONTROL_CHAR_RE.test(src)) {
    return null;
  }
  const trimmedSrc = src.trim();
  if (!trimmedSrc) return null;

  const imageSource = readSafeOwnProp(metadata, 'image_source');
  if (!isPlainRecord(imageSource)) return null;

  const kind = readSafeOwnProp(imageSource, 'kind');
  if (kind !== 'free_place_photo') return null;

  const rawSourceUrl = readSafeOwnProp(imageSource, 'url');
  if (typeof rawSourceUrl !== 'string') return null;
  if (
    rawSourceUrl.length === 0 ||
    rawSourceUrl.length > MAX_URL_LEN ||
    HAS_LONE_SURROGATE_RE.test(rawSourceUrl) ||
    HAS_CONTROL_CHAR_RE.test(rawSourceUrl)
  ) {
    return null;
  }
  const trimmedSourceUrl = rawSourceUrl.trim();
  if (!trimmedSourceUrl || trimmedSrc !== trimmedSourceUrl) return null;

  // Validate that the matched photo URL itself is a strict https: URL.
  if (!parseSafeHttpsUrl(trimmedSrc)) return null;

  const via = readSafeOwnProp(imageSource, 'via');
  if (typeof via !== 'string') return null;

  if (WIKIMEDIA_VIA_VALUES.has(via)) {
    const parsedCommonsPage = parseSafeHttpsUrl(
      readSafeOwnProp(imageSource, 'commons_page')
    );
    if (
      !parsedCommonsPage ||
      parsedCommonsPage.host !== 'commons.wikimedia.org'
    ) {
      return null;
    }

    const license = sanitizeInlineText(
      readSafeOwnProp(imageSource, 'license'),
      MAX_LICENSE_LEN,
      true
    );
    if (!license) return null;

    const licenseUrl = parseSafeLicenseUrl(
      readSafeOwnProp(imageSource, 'license_url')
    );

    const rawAuthor = sanitizeInlineText(
      readSafeOwnProp(imageSource, 'author'),
      MAX_CREDIT_TEXT_LEN,
      true
    );
    const rawCredit = sanitizeInlineText(
      readSafeOwnProp(imageSource, 'credit'),
      MAX_CREDIT_TEXT_LEN,
      true
    );
    // Keep `author` strictly from Wikimedia Artist metadata; never promote
    // source descriptions like "Own work" into schema.org Person `creator`.
    // Expose a sanitized `displayCredit` separately when `author` is missing
    // so visible captions preserve meaningful credit without polluting JSON-LD.
    const author = rawAuthor || null;
    const creditFallback =
      rawCredit && rawCredit.toLowerCase() !== 'own work' ? rawCredit : null;
    const displayCredit = author ? null : creditFallback;
    const creditSubject = author ?? creditFallback;
    const creditText = creditSubject
      ? `${creditSubject}, Wikimedia Commons, ${license}`
      : `Wikimedia Commons, ${license}`;

    const result = Object.create(null) as {
      kind: 'wikimedia_commons';
      author: string | null;
      displayCredit: string | null;
      license: string;
      licenseUrl: string | null;
      sourceUrl: string;
      creditText: string;
    };
    setOwnProperty(result, 'kind', 'wikimedia_commons');
    setOwnProperty(result, 'author', author);
    setOwnProperty(result, 'displayCredit', displayCredit);
    setOwnProperty(result, 'license', license);
    setOwnProperty(result, 'licenseUrl', licenseUrl);
    setOwnProperty(result, 'sourceUrl', parsedCommonsPage.url);
    setOwnProperty(result, 'creditText', creditText);
    return result;
  }

  if (OFFICIAL_SITE_VIA_VALUES.has(via)) {
    const parsedPage = parseSafeHttpsUrl(readSafeOwnProp(imageSource, 'page'));
    if (!parsedPage) return null;
    const displayHost =
      parsedPage.host.replace(LEADING_WWW_RE, '') || parsedPage.host;

    const result = Object.create(null) as {
      kind: 'official_website';
      sourceUrl: string;
      host: string;
    };
    setOwnProperty(result, 'kind', 'official_website');
    setOwnProperty(result, 'sourceUrl', parsedPage.url);
    setOwnProperty(result, 'host', displayHost);
    return result;
  }

  return null;
}

/**
 * Builds a schema.org `ImageObject` node for Wikimedia Commons place photos
 * (mirroring `deviceImageJsonLd`), falling back to `deviceImageJsonLd` for
 * local credited device photos and `absoluteSrc` otherwise.
 */
export function buildPlacePhotoImageJsonLd(
  src: string,
  absoluteSrc: string,
  metadata: unknown
): string | Record<string, unknown> {
  const attribution = resolvePlacePhotoAttribution(src, metadata);
  if (attribution?.kind === 'wikimedia_commons') {
    const safeAbsoluteSrc =
      typeof absoluteSrc === 'string'
        ? sanitizeBoundedText(absoluteSrc, MAX_URL_LEN)
        : '';

    const node: Record<string, unknown> = {};
    setOwnProperty(node, '@type', 'ImageObject');
    setOwnProperty(node, 'contentUrl', safeAbsoluteSrc);
    if (attribution.author) {
      const creator: Record<string, unknown> = {};
      setOwnProperty(creator, '@type', 'Person');
      setOwnProperty(creator, 'name', attribution.author);
      setOwnProperty(node, 'creator', creator);
    }
    setOwnProperty(node, 'creditText', attribution.creditText);
    if (attribution.licenseUrl) {
      setOwnProperty(node, 'license', attribution.licenseUrl);
    }
    setOwnProperty(node, 'acquireLicensePage', attribution.sourceUrl);
    return node;
  }

  return deviceImageJsonLd(src, absoluteSrc);
}
