import { collapseRun } from './locale-format';
import { resolveReviewWrittenAt } from './review-display';
import { isAutomatedBenchmarkSource } from './expert-citations';
import { displayedScore5, expertScore10ToStars5 } from './rating-display';
import {
  MAX_VALID_VND_PRICE,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isRealEstateCategorySlug,
  isServiceCategorySlug,
} from './rate-domain-shell';
import {
  isOfferNonNew,
  isOfferStale,
  isOfferUnavailable,
  type OfferAvailability,
} from './product-market-stats';
import {
  MCP_CLAUDE_DIRECTORY_URL,
  MCP_GLAMA_CONNECTOR_URL,
  MCP_OPENAPI_URL,
  MCP_REPOSITORY_URL,
} from './mcp-registry-constants';
import {
  OG_TRUTH_CARD_HEIGHT,
  OG_TRUTH_CARD_WIDTH,
  SHARE_IMAGE,
  SOCIAL_TRUTH_CARD_HEIGHT,
  SOCIAL_TRUTH_CARD_WIDTH,
  buildOgTruthCardPath,
  normalizeOgLocale,
  type OgTruthCardLocale,
  type OgTruthCardTarget,
} from './og-truth-card-path';
import {
  appendItem,
  isPlainOrDelegatedRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from './client-guards';

export {
  OG_COMBO_SHIPPING_PRESETS,
  OG_TRUTH_CARD_HEIGHT,
  OG_TRUTH_CARD_WIDTH,
  SHARE_IMAGE,
  SOCIAL_TRUTH_CARD_HEIGHT,
  SOCIAL_TRUTH_CARD_WIDTH,
  buildBusinessOgTruthCardPath,
  buildOgTruthCardPath,
  isOgComboMaxStores,
  isOgComboMinTrust,
  isOgComboShippingPreset,
  isValidOgSlug,
  isValidOgVariantKey,
  normalizeOgLocale,
  parseOgVersusPair,
  type BusinessOgTruthCardPathOptions,
  type OgComboShippingPreset,
  type OgTruthCardFormat,
  type OgTruthCardLocale,
  type OgTruthCardTarget,
} from './og-truth-card-path';

export const SITE_URL = 'https://rate.vn';

/** The longest title a search result shows uncut (DOS/Rate#765). */
export const MAX_TITLE_LENGTH = 65;

/** The longest meta description a search result shows uncut (DOS/Rate#793). */
export const MAX_DESCRIPTION_LENGTH = 160;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const WHITESPACE_GLOBAL_RE = /\s+/g;
const HAS_WHITESPACE_RE = /\s/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const DANGLING_JOINER_RE = /(?<!\s)\s+(vs|và|-|\+|\||:)$/u;
const INCH_WORD_RE = /^(?:inch|in)$/iu;
const LEADING_SLASHES_RE = /^\/+/;
const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//i;
const DOT_DOT_SEGMENT_RE = /(?:^|\/)(?:\.|%2e){2}(?:\/|$)/i;
const IPV4_HOST_RE = /^\d+(?:\.\d+){3}$/;
const LOCAL_HOST_SUFFIX_RE = /\.(?:local|internal|localhost)$/i;
const ALL_ZEROS_RE = /^0+$/;
const PRIVATE_172_HOST_RE = /^172\.(1[6-9]|2\d|3[01])\./;
const TRAILING_DOTS_RE = /\.+$/;
const MULTIPLE_SLASHES_RE = /\/{2,}/g;
const TRAILING_SLASHES_RE = /\/+$/;
const LOCALE_URL_PREFIX_RE = /^(?:\/(?:vi|en|cs))+(?=\/|$)/i;
const ANY_SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const JSON_LD_ESCAPE_RE = /[<>&\u2028\u2029]/g;

export const SUPPORTED_SEO_LOCALES = ['vi', 'en'] as const;
export type SupportedSeoLocale = (typeof SUPPORTED_SEO_LOCALES)[number];

/**
 * Default Google Search & AI Overview rich snippet directives for indexable pages.
 */
export const DEFAULT_RICH_SNIPPET_DIRECTIVES = {
  'max-snippet': -1,
  'max-image-preview': 'large',
  'max-video-preview': -1,
} as const;

export interface RobotsMetadataOptions {
  readonly index?: boolean;
  readonly noIndex?: boolean;
  readonly follow?: boolean;
}

export interface RobotsMetadata {
  readonly index: boolean;
  readonly follow: boolean;
  readonly 'max-snippet'?: -1;
  readonly 'max-image-preview'?: 'large';
  readonly 'max-video-preview'?: -1;
  readonly googleBot?: {
    readonly index: boolean;
    readonly follow: boolean;
    readonly 'max-snippet': -1;
    readonly 'max-image-preview': 'large';
    readonly 'max-video-preview': -1;
  };
}

/**
 * Build Next.js `Metadata['robots']` directives with rich snippet defaults
 * (`max-snippet: -1`, `max-image-preview: 'large'`, `max-video-preview: -1`)
 * for indexable pages, while preserving `noindex, nofollow` when `noIndex` or
 * `index: false` is requested.
 */
export function buildRobotsMetadata(
  options?: RobotsMetadataOptions
): RobotsMetadata {
  const record = isPlainOrDelegatedRecord(options) ? options : null;
  const rawIndex = record ? ownProp(record, 'index') : undefined;
  const rawNoIndex = record ? ownProp(record, 'noIndex') : undefined;
  const rawFollow = record ? ownProp(record, 'follow') : undefined;
  const isNoIndex = rawNoIndex === true || rawIndex === false;
  if (isNoIndex) {
    return {
      index: false,
      follow: rawFollow === true,
    };
  }
  const follow = rawFollow !== false;
  return {
    index: true,
    follow,
    ...DEFAULT_RICH_SNIPPET_DIRECTIVES,
    googleBot: {
      index: true,
      follow,
      ...DEFAULT_RICH_SNIPPET_DIRECTIVES,
    },
  };
}

function escapeJsonLdChar(ch: string): string {
  switch (ch) {
    case '<':
      return '\\u003c';
    case '>':
      return '\\u003e';
    case '&':
      return '\\u0026';
    case '\u2028':
      return '\\u2028';
    case '\u2029':
      return '\\u2029';
    default:
      return ch;
  }
}

/**
 * Safely serialize a JSON-LD payload for inline `<script type="application/ld+json">`
 * embedding. Escapes `<`, `>`, `&`, U+2028, and U+2029 to prevent `</script>`
 * XSS breakout, and returns `'{}'` on unserializable or hostile inputs.
 */
export function serializeJsonLd(data: unknown): string {
  let raw: string | undefined;
  try {
    raw = JSON.stringify(data);
  } catch {
    return '{}';
  }
  if (typeof raw !== 'string') {
    return '{}';
  }
  return raw.replace(JSON_LD_ESCAPE_RE, escapeJsonLdChar);
}

export interface HreflangAlternates {
  readonly canonical: string;
  readonly languages?: undefined;
}

export function normalizeCanonicalSiteUrl(pathOrUrl: unknown): string {
  if (typeof pathOrUrl !== 'string') return SITE_URL;
  const cleaned = sanitizeLoneSurrogates(pathOrUrl)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (
    !cleaned ||
    cleaned.length > 2048 ||
    HAS_WHITESPACE_RE.test(cleaned) ||
    cleaned.startsWith('//') ||
    cleaned.startsWith('/\\') ||
    cleaned.startsWith('\\') ||
    cleaned.includes('\\') ||
    DOT_DOT_SEGMENT_RE.test(cleaned)
  ) {
    return SITE_URL;
  }
  const isAbsolute = HTTP_SCHEME_PREFIX_RE.test(cleaned);
  if (!isAbsolute && ANY_SCHEME_PREFIX_RE.test(cleaned)) {
    return SITE_URL;
  }
  try {
    const parsed = isAbsolute
      ? new URL(cleaned)
      : new URL(cleaned.startsWith('/') ? cleaned : `/${cleaned}`, SITE_URL);
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== SITE_URL ||
      parsed.username ||
      parsed.password ||
      Boolean(parsed.port)
    ) {
      return SITE_URL;
    }
    const normalizedPath = parsed.pathname
      .replace(MULTIPLE_SLASHES_RE, '/')
      .replace(LOCALE_URL_PREFIX_RE, '')
      .replace(TRAILING_SLASHES_RE, '');
    return normalizedPath ? `${SITE_URL}${normalizedPath}` : SITE_URL;
  } catch {
    return SITE_URL;
  }
}

/**
 * Build canonical-only `alternates` metadata on `https://rate.vn`, normalizing
 * duplicate slashes, stripping locale prefixes, and removing lone surrogates
 * and control characters.
 *
 * Because `rate.vn` serves `vi` and `en` from a single cookie-negotiated
 * URL, `languages` is intentionally omitted so Next.js emits one canonical link
 * with zero duplicate same-URL `<link rel="alternate" hreflang="...">` tags
 * (DOS/Rate#765).
 */
export function buildHreflangAlternates(
  pathOrUrl?: string
): HreflangAlternates {
  return {
    canonical: normalizeCanonicalSiteUrl(pathOrUrl),
  };
}

export interface AggregateRatingJsonLdNode {
  readonly '@type': 'AggregateRating';
  readonly ratingValue: number;
  readonly reviewCount: number;
  readonly bestRating: 5;
  readonly worstRating: 1;
}

/**
 * Build a Schema.org `AggregateRating` node strictly on the 5-star scale
 * (`bestRating: 5`, `worstRating: 1`). Returns `undefined` when rating or
 * review count is missing, non-finite, or out of range.
 */
export function buildAggregateRatingJsonLd(
  ratingValue: unknown,
  reviewCount: unknown
): AggregateRatingJsonLdNode | undefined {
  if (
    typeof ratingValue !== 'number' ||
    !Number.isFinite(ratingValue) ||
    ratingValue < 1 ||
    ratingValue > 5 ||
    typeof reviewCount !== 'number' ||
    !Number.isSafeInteger(reviewCount) ||
    reviewCount <= 0
  ) {
    return undefined;
  }
  return {
    '@type': 'AggregateRating',
    ratingValue: normalizeZero(Number(ratingValue.toFixed(2))),
    reviewCount: normalizeZero(reviewCount),
    bestRating: 5,
    worstRating: 1,
  };
}

function convertExpertScore10ToStrictStar5(
  expertRating10: unknown
): number | null {
  if (
    typeof expertRating10 !== 'number' ||
    !Number.isFinite(expertRating10) ||
    expertRating10 <= 0 ||
    expertRating10 > 10
  ) {
    return null;
  }
  const stars5 = expertScore10ToStars5(expertRating10);
  if (stars5 === null || !Number.isFinite(stars5) || stars5 <= 0) {
    return null;
  }
  const clamped = Math.max(1, Math.min(5, stars5));
  return normalizeZero(Number(clamped.toFixed(1)));
}

/**
 * Build a Schema.org `AggregateRating` node strictly on the 5-star scale
 * (`bestRating: 5`, `worstRating: 1`) from a stored expert score in `(0, 10]`
 * and a positive integer expert review count (`>= 1`). Returns `undefined`
 * for unreviewed items or out-of-range scores (DOS/Rate#3870).
 */
export function buildExpertAggregateRatingJsonLd(
  expertRating10: unknown,
  expertReviewCount: unknown
): AggregateRatingJsonLdNode | undefined {
  const ratingValue = convertExpertScore10ToStrictStar5(expertRating10);
  if (ratingValue === null) return undefined;
  return buildAggregateRatingJsonLd(ratingValue, expertReviewCount);
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainOrDelegatedRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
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
  visitor: (item: unknown) => boolean | void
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
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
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

function readOwnArrayItems(raw: unknown, maxItems?: number): unknown[] {
  const out: unknown[] = [];
  const cap =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.floor(maxItems)
      : Number.POSITIVE_INFINITY;
  forEachOwnArrayItem(raw, (item) => {
    appendItem(out, item);
    if (out.length >= cap) return false;
  });
  return out;
}

/**
 * The first candidate that fits a search result, longest first. When none
 * does, the last one is cut at a word boundary with an ellipsis
 * (DOS/Rate#777).
 */
export function fitTitle(
  candidates: readonly string[],
  max: number = MAX_TITLE_LENGTH,
  locale?: string | null
): string {
  if (!safeIsArray(candidates)) return '';
  const rawMax =
    typeof max === 'number' && Number.isFinite(max)
      ? normalizeZero(max)
      : Number.NaN;
  const limit = Number.isFinite(rawMax)
    ? Math.max(1, Math.min(1000, Math.floor(rawMax)))
    : MAX_TITLE_LENGTH;
  const safeLocale = typeof locale === 'string' ? locale : undefined;
  const cleanedCandidates: string[] = [];
  let scanned = 0;
  forEachOwnArrayItem(candidates, (c) => {
    scanned += 1;
    if (typeof c === 'string') {
      const cleaned = sanitizeLoneSurrogates(c.slice(0, 2000))
        .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
        .replace(WHITESPACE_GLOBAL_RE, (run) => collapseRun(run, safeLocale))
        .trim();
      if (cleaned) appendItem(cleanedCandidates, cleaned);
    }
    if (scanned >= 50) return false;
  });
  for (let i = 0; i < cleanedCandidates.length; i += 1) {
    const candidate = cleanedCandidates[i]!;
    if (candidate.length <= limit) return candidate;
  }
  const last = cleanedCandidates[cleanedCandidates.length - 1];
  if (!last) return '';
  const suffixless = last.endsWith(' | Rate')
    ? last.slice(0, -7).trimEnd()
    : last.endsWith(' | Rate.vn')
      ? last.slice(0, -10).trimEnd()
      : last;
  if (suffixless && suffixless.length <= limit) {
    return suffixless;
  }
  if (
    suffixless &&
    limit >= MIN_HEAD_WITH_TAIL + 4 &&
    !/\svs\s/iu.test(suffixless) &&
    hasTrailingPackOrVariantToken(suffixless)
  ) {
    const shortened = shortenName(suffixless, limit, safeLocale);
    if (shortened && shortened.length <= limit) {
      return shortened;
    }
  }
  // Whole code points, so an emoji is never split, within the same UTF-16
  // length the candidates are measured in.
  let cut = '';
  for (const ch of last) {
    if (cut.length + ch.length > limit - 1) break;
    cut += ch;
  }
  const space = cut.lastIndexOf(' ');
  const kept = sanitizeLoneSurrogates(
    space > limit / 2 ? cut.slice(0, space) : cut
  )
    // No dangling joiner such as "vs" before the ellipsis.
    .replace(DANGLING_JOINER_RE, '')
    .trimEnd();
  return `${kept}…`;
}

function hasTrailingPackOrVariantToken(text: string): boolean {
  const tokens = text.split(' ');
  if (tokens.length <= 2) return false;
  const last = tokens[tokens.length - 1]!;
  if (VARIANT_UNIT_TOKEN_RE.test(last)) return true;
  if (
    PACK_WORD_RE.test(last) &&
    BARE_NUMBER_RE.test(tokens[tokens.length - 2] ?? '')
  ) {
    return true;
  }
  return false;
}

// A category word a display title puts before the brand ("Laptop Apple MacBook ...", "Đồng hồ
// thông minh Apple Watch ..."): the first thing a long name can lose without losing the product.
const GENERIC_NAME_PREFIX_RE =
  /^(?:đồng hồ thông minh|smart ?watch|tai nghe(?: không dây)?|laptop|máy tính bảng|tablet|điện thoại(?: thông minh)?|smartphone|màn hình|smart ?tivi|tivi|tủ lạnh|máy giặt|điều hòa|máy lọc không khí|máy ảnh|thẻ tín dụng)\s+/iu;
// A trailing token that tells two variants apart: a size, a storage or a refresh rate.
// A pack word that sizes the number before it ("1 gói" against "3 gói", "50 tờ" against "100 tờ"):
// the count is what tells two pack sizes of one product apart (DOS/Rate#3636).
const PACK_WORD_RE =
  /^(?:gói|viên|hộp|chai|lọ|tuýp|ống|miếng|tờ|túi|cuộn|combo|pack|pcs)$/iu;
// The credit-card phrase right after the brand ("OCB Thẻ tín dụng Mastercard World"): when two versus
// names still do not fit, it is the first thing a long name can lose. A debit card keeps its own
// phrase, so a credit and a debit sibling never read alike (DOS/Rate#3636).
const INNER_GENERIC_PHRASE_RE = /^(\S+)\s+thẻ tín dụng\s+(?=\S)/iu;
const VARIANT_UNIT_TOKEN_RE =
  /^(?:\d+(?:[.,]\d+)?(?:gb|tb|mm|cm|hz|w|l|kg|ml|"|″)|\d{2,}(?:[.,]\d+)?g|\d+(?:gb|tb)(?:\/\d+(?:gb|tb))+|inch|in)$/iu;
// Lineup or tier tokens that tell sibling models apart when a long name is cut.
const VARIANT_TIER_TOKEN_RE =
  /^(?:max|pro|plus|ultra|air|mini|lite|neo|se|fe|gt|ti|super|studio|fold|flip|oled|qled|amoled)$/iu;
const VARIANT_CHIP_PREFIX_RE = /^(?:[a-z]\d+[a-z]?|core|series|gen)$/iu;
const VARIANT_VERSION_NUM_RE = /^\d{1,2}$/u;
const GPU_CORE_COUNT_RE = / \d+-core gpu(?= |$)/giu;
const SCREEN_SIZE_TOKEN_RE = /\b\d+(?:[.,]\d+)?\s*(?:inch|in|"|″)\b/iu;
const TRAILING_STORAGE_UNIT_RE =
  /^\d+(?:[.,]\d+)?(?:gb|tb)(?:\/\d+(?:[.,]\d+)?(?:gb|tb))*$/iu;
const MIN_HEAD_WITH_TAIL = 14;
const BARE_NUMBER_RE = /^\d+(?:[.,]\d+)?$/u;

function normalizeTitleText(value: string, locale?: string | null): string {
  if (typeof value !== 'string') return '';
  const safeLocale = typeof locale === 'string' ? locale : undefined;
  const bounded = value.length > 4000 ? value.slice(0, 4000) : value;
  return sanitizeLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(WHITESPACE_GLOBAL_RE, (run) => collapseRun(run, safeLocale))
    .trim();
}

function stripGenericNamePrefix(clean: string): string {
  const stripped = clean.replace(GENERIC_NAME_PREFIX_RE, '');
  return stripped.includes(' ') ? stripped : clean;
}

function tryMiddleElideVariant(
  tokens: readonly string[],
  greedyCount: number,
  tailText: string,
  limit: number
): string | null {
  if (greedyCount < 1 || greedyCount >= tokens.length || tokens.length < 4) {
    return null;
  }
  const scanEnd = Math.min(tokens.length - 1, greedyCount + 4);
  let vIdx = -1;
  for (let i = greedyCount; i <= scanEnd; i++) {
    if (VARIANT_TIER_TOKEN_RE.test(tokens[i]!)) {
      vIdx = i;
      break;
    }
  }
  if (vIdx < 0) return null;

  let vStart = vIdx;
  if (vStart - 1 >= 1 && VARIANT_CHIP_PREFIX_RE.test(tokens[vStart - 1]!)) {
    vStart -= 1;
  }
  if (vStart <= 1) return null;

  let vEnd = vIdx;
  if (
    vEnd + 1 < tokens.length &&
    VARIANT_VERSION_NUM_RE.test(tokens[vEnd + 1]!)
  ) {
    vEnd += 1;
  }

  const variantPart = tokens.slice(vStart, vEnd + 1).join(' ');
  const hasTrailingDrop = vEnd < tokens.length - 1;
  const suffix = `${hasTrailingDrop ? '…' : ''}${tailText ? ` ${tailText}` : ''}`;
  const leftBudget = limit - suffix.length - variantPart.length - 2;
  if (leftBudget < tokens[0]!.length) return null;

  let leftPrefix = '';
  for (let i = 0; i < vStart - 1; i++) {
    const token = tokens[i]!;
    const next = leftPrefix ? `${leftPrefix} ${token}` : token;
    if (next.length > leftBudget) break;
    leftPrefix = next;
  }
  if (!leftPrefix) return null;

  const candidate = `${leftPrefix}… ${variantPart}${suffix}`;
  return candidate.length <= limit ? candidate : null;
}

/**
 * A product or place name cut to `max` characters for a title (DOS/Rate#2252): a leading
 * category word goes first; if it is still too long, the head is cut at a word boundary with an
 * ellipsis and the trailing size or storage ("14 inch", "64GB 49mm") is kept, so two variants
 * never end up with the same title. When a variant-tier token ("Max", "Pro", "Ultra") sits just
 * past the cut, the middle of a long prefix gives way so the variant stays visible (DOS/Rate#2976).
 */
export function shortenName(
  name: string,
  max: number,
  locale?: string | null
): string {
  const clean = normalizeTitleText(name, locale);
  const rawMax =
    typeof max === 'number' && Number.isFinite(max)
      ? normalizeZero(max)
      : Number.NaN;
  const limit = Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : 0;
  if (clean.length <= limit) return clean;
  const base = stripGenericNamePrefix(clean);
  if (base.length <= limit) return base;

  const tokens = base.split(' ');
  let tokenCount = tokens.length;
  let tailCount = 0;
  while (tokenCount > 2 && tailCount < 3) {
    const last = tokens[tokenCount - 1]!;
    const firstTail = tailCount > 0 ? tokens[tokenCount] : undefined;
    // A bare number counts only as the size of the unit word after it ("14" before "inch").
    const sizeOfUnit =
      BARE_NUMBER_RE.test(last) &&
      firstTail !== undefined &&
      (INCH_WORD_RE.test(firstTail) || PACK_WORD_RE.test(firstTail));
    const packWord =
      tailCount === 0 &&
      PACK_WORD_RE.test(last) &&
      BARE_NUMBER_RE.test(tokens[tokenCount - 2] ?? '');
    if (!VARIANT_UNIT_TOKEN_RE.test(last) && !sizeOfUnit && !packWord) break;
    tokenCount -= 1;
    tailCount += 1;
  }
  let tailText =
    tailCount > 0
      ? tokens.slice(tokenCount, tokenCount + tailCount).join(' ')
      : '';
  let headBudget = limit - (tailText ? tailText.length + 2 : 1);
  // A tail that leaves the head too little room loses its last tokens (the storage after the
  // screen size), so "14 inch" still tells "… 14 inch 36GB/2TB" from "… 16 inch 36GB/2TB".
  while (tailCount > 1 && headBudget < MIN_HEAD_WITH_TAIL) {
    tailCount -= 1;
    tailText = tokens.slice(tokenCount, tokenCount + tailCount).join(' ');
    headBudget = limit - (tailText.length + 2);
  }
  if (headBudget < 8) {
    // No room for both: the head, the name, wins.
    tokenCount += tailCount;
    tailCount = 0;
    tailText = '';
    headBudget = limit - 1;
  }
  const headTokens = tokens.slice(0, tokenCount);
  let head = '';
  let greedyCount = 0;
  for (let i = 0; i < headTokens.length; i += 1) {
    const token = headTokens[i]!;
    const next = head ? `${head} ${token}` : token;
    if (next.length > headBudget) break;
    head = next;
    greedyCount += 1;
  }
  const middleElided = tryMiddleElideVariant(
    headTokens,
    greedyCount,
    tailText,
    limit
  );
  if (middleElided) return middleElided;

  if (!head) {
    // One long word: whole code points, as fitTitle cuts.
    for (const ch of headTokens[0] ?? '') {
      if (head.length + ch.length > headBudget) break;
      head += ch;
    }
  }
  return `${head.trimEnd()}…${tailText ? ` ${tailText}` : ''}`;
}

function allocateAndShortenNames(
  items: readonly string[],
  max: number,
  separator: string,
  locale?: string | null
): string[] {
  let remaining = Math.max(
    items.length,
    max - separator.length * (items.length - 1)
  );
  const allowed: number[] = [];
  let pending: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    appendItem(allowed, 0);
    appendItem(pending, i);
  }
  while (pending.length > 0) {
    const share = Math.floor(remaining / pending.length);
    const small: number[] = [];
    const smallSet = new Set<number>();
    for (let idx = 0; idx < pending.length; idx += 1) {
      const i = pending[idx]!;
      if (items[i]!.length <= share) {
        appendItem(small, i);
        smallSet.add(i);
      }
    }
    if (small.length === 0) {
      let extra = remaining - share * pending.length;
      for (let idx = 0; idx < pending.length; idx += 1) {
        const i = pending[idx]!;
        setOwnProperty(allowed, i, share + (extra > 0 ? 1 : 0));
        if (extra > 0) extra -= 1;
      }
      break;
    }
    for (let idx = 0; idx < small.length; idx += 1) {
      const i = small[idx]!;
      setOwnProperty(allowed, i, items[i]!.length);
      remaining -= items[i]!.length;
    }
    const nextPending: number[] = [];
    for (let idx = 0; idx < pending.length; idx += 1) {
      const i = pending[idx]!;
      if (!smallSet.has(i)) appendItem(nextPending, i);
    }
    pending = nextPending;
  }
  const shortened: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    appendItem(shortened, shortenName(items[i]!, allowed[i]!, locale));
  }
  return shortened;
}

function distinctSideCount(
  items: readonly string[],
  brand0: string,
  brandStripped: readonly boolean[]
): number {
  const keys = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const full = brandStripped[i] ? `${brand0} ${items[i]!}` : items[i]!;
    keys.add(full.toLowerCase());
  }
  return keys.size;
}

function stripTrailingStorageAfterSize(name: string): string {
  const tokens = name.split(' ');
  if (tokens.length < 3) return name;
  const last = tokens[tokens.length - 1]!;
  if (!TRAILING_STORAGE_UNIT_RE.test(last)) return name;
  const head = tokens.slice(0, -1).join(' ');
  return SCREEN_SIZE_TOKEN_RE.test(head) ? head : name;
}

function countSharedPrefixTokens(
  tokensA: readonly string[],
  tokensB: readonly string[]
): number {
  const maxLen = Math.min(tokensA.length, tokensB.length);
  let common = 0;
  while (
    common < maxLen &&
    tokensA[common]!.toLowerCase() === tokensB[common]!.toLowerCase()
  ) {
    common += 1;
  }
  // Keep trailing size/unit tokens and attached tier/chip pairs ("Ultra 7", "M5 Pro")
  // visible on the second side too.
  while (
    common > 0 &&
    (VARIANT_UNIT_TOKEN_RE.test(tokensB[common - 1]!) ||
      BARE_NUMBER_RE.test(tokensB[common - 1]!) ||
      (common < tokensB.length &&
        BARE_NUMBER_RE.test(tokensB[common]!) &&
        !INCH_WORD_RE.test(tokensB[common + 1] ?? '') &&
        VARIANT_TIER_TOKEN_RE.test(tokensB[common - 1]!)) ||
      (common < tokensB.length &&
        VARIANT_TIER_TOKEN_RE.test(tokensB[common]!) &&
        VARIANT_CHIP_PREFIX_RE.test(tokensB[common - 1]!)))
  ) {
    common -= 1;
  }
  return common;
}

/**
 * Names joined with " vs " that fit `max` together: each name keeps a share of the room, a short
 * name gives what it does not use to the long one, shared leading brands and redundant GPU/storage
 * specs yield when needed so sibling variants stay distinct, and every name is cut with
 * `shortenName`, so no side of a versus title disappears (DOS/Rate#2252, DOS/Rate#2976).
 */
export function fitNamesTitle(
  names: readonly string[],
  max: number = MAX_TITLE_LENGTH,
  locale?: string | null
): string {
  if (!safeIsArray(names)) return '';
  const separator = ' vs ';
  const limit =
    typeof max === 'number' && Number.isFinite(max)
      ? Math.max(1, Math.floor(normalizeZero(max)))
      : MAX_TITLE_LENGTH;
  const clean: string[] = [];
  let scanned = 0;
  forEachOwnArrayItem(names, (raw) => {
    scanned += 1;
    if (typeof raw === 'string') {
      const shortened = shortenName(raw, 1000, locale);
      if (shortened) appendItem(clean, shortened);
    }
    if (scanned >= 8) return false;
  });
  if (clean.length === 0) return '';
  if (clean.join(separator).length <= limit) return clean.join(separator);

  const working: string[] = [];
  const brandStripped: boolean[] = [];
  for (let i = 0; i < clean.length; i += 1) {
    appendItem(working, stripGenericNamePrefix(clean[i]!));
    appendItem(brandStripped, false);
  }
  if (working.join(separator).length <= limit) return working.join(separator);

  const withoutPhrase = working.map((name) =>
    name.replace(INNER_GENERIC_PHRASE_RE, '$1 ')
  );
  // Only when the sides stay distinct, as the GPU and storage stages below.
  if (
    new Set(withoutPhrase.map((n) => n.toLowerCase())).size >=
    new Set(working.map((n) => n.toLowerCase())).size
  ) {
    for (let i = 0; i < working.length; i += 1) {
      if (withoutPhrase[i] !== working[i]) {
        setOwnProperty(working, i, withoutPhrase[i]!);
      }
    }
  }
  if (working.join(separator).length <= limit) return working.join(separator);

  const brand0 = working[0]!.split(' ')[0] ?? '';
  if (brand0) {
    const brand0Lower = brand0.toLowerCase();
    for (let i = 1; i < working.length; i += 1) {
      const parts = working[i]!.split(' ');
      if (parts.length >= 3 && parts[0]!.toLowerCase() === brand0Lower) {
        setOwnProperty(working, i, parts.slice(1).join(' '));
        setOwnProperty(brandStripped, i, true);
      }
    }
  }
  if (working.join(separator).length <= limit) return working.join(separator);

  const baseDistinct = distinctSideCount(working, brand0, brandStripped);
  const withoutGpu: string[] = [];
  for (let i = 0; i < working.length; i += 1) {
    appendItem(
      withoutGpu,
      working[i]!.replace(GPU_CORE_COUNT_RE, '')
        .replace(WHITESPACE_GLOBAL_RE, ' ')
        .trim()
    );
  }
  if (distinctSideCount(withoutGpu, brand0, brandStripped) === baseDistinct) {
    for (let i = 0; i < working.length; i += 1) {
      setOwnProperty(working, i, withoutGpu[i]!);
    }
  }
  if (working.join(separator).length <= limit) return working.join(separator);

  const withoutTrailingStorage: string[] = [];
  for (let i = 0; i < working.length; i += 1) {
    appendItem(
      withoutTrailingStorage,
      stripTrailingStorageAfterSize(working[i]!)
    );
  }
  if (
    distinctSideCount(withoutTrailingStorage, brand0, brandStripped) ===
    baseDistinct
  ) {
    for (let i = 0; i < working.length; i += 1) {
      setOwnProperty(working, i, withoutTrailingStorage[i]!);
    }
  }
  if (working.join(separator).length <= limit) return working.join(separator);

  const direct = allocateAndShortenNames(working, limit, separator, locale);
  if (working.length < 2) return direct.join(separator);

  const collapsed: string[] = [];
  for (let i = 0; i < working.length; i += 1) {
    appendItem(collapsed, working[i]!);
  }
  const keptTailTokens = new Map<number, readonly string[]>();
  const tokens0All = working[0]!.split(' ');
  for (let i = 1; i < working.length; i += 1) {
    const tokens0 = brandStripped[i] ? tokens0All.slice(1) : tokens0All;
    const tokensI = working[i]!.split(' ');
    const common = countSharedPrefixTokens(tokens0, tokensI);
    if (
      common >= 2 &&
      tokensI.slice(0, common).join(' ').length >= 8 &&
      tokensI.length - common >= 2
    ) {
      const tailSlice = tokensI.slice(common);
      setOwnProperty(collapsed, i, `… ${tailSlice.join(' ')}`);
      keptTailTokens.set(i, tailSlice);
    }
  }
  if (keptTailTokens.size === 0) return direct.join(separator);

  const withPrefixCollapsed = allocateAndShortenNames(
    collapsed,
    limit,
    separator,
    locale
  );
  let collapsedClean = true;
  for (const idx of keptTailTokens.keys()) {
    if (withPrefixCollapsed[idx]!.startsWith('……')) {
      collapsedClean = false;
      break;
    }
  }
  let directLostDistinction = false;
  if (collapsedClean) {
    if (distinctSideCount(direct, brand0, brandStripped) < baseDistinct) {
      directLostDistinction = true;
    } else {
      for (const [idx, tailSlice] of keptTailTokens.entries()) {
        const dTokens = new Set(direct[idx]!.toLowerCase().split(' '));
        const cTokens = new Set(
          withPrefixCollapsed[idx]!.toLowerCase().split(' ')
        );
        for (let tIdx = 0; tIdx < tailSlice.length; tIdx += 1) {
          const lower = tailSlice[tIdx]!.toLowerCase();
          if (cTokens.has(lower) && !dTokens.has(lower)) {
            directLostDistinction = true;
            break;
          }
        }
        if (directLostDistinction) break;
      }
    }
  }

  return (directLostDistinction ? withPrefixCollapsed : direct).join(separator);
}

/**
 * A meta description built from names that fits a search result: cut at a
 * word boundary with an ellipsis when long names push it past the limit
 * (DOS/Rate#793).
 */
export function fitDescription(text: string, locale?: string | null): string {
  return fitTitle([text], MAX_DESCRIPTION_LENGTH, locale);
}

export interface EntityMetadataTitleInput {
  readonly categorySlug: string;
  readonly name: string;
  readonly locale?: string | null;
  readonly placeTitle?: string | null;
  readonly hasPrice?: boolean;
  readonly priceCandidates?: readonly string[];
  readonly chainTitleFull?: string;
  readonly chainTitleShort?: string;
  readonly productOgTitle: string;
}

export interface EntityMetadataTitles {
  readonly title: string;
  readonly openGraphTitle: string;
  readonly twitterTitle?: string;
}

/**
 * Resolve `<title>`, `og:title`, and `twitter:title` for detail pages served by
 * `generateCategoryProductMetadata` (DOS/Rate#3001).
 *
 * Brand-chain pages (`/chains/<slug>`) share one fitted chain title (<= 65
 * chars) across `<title>`, `og:title`, and `twitter:title` so crawlers never
 * receive retail product wording ("Specs", "price history", "khuyến mãi").
 */
export function resolveEntityMetadataTitles(
  input: EntityMetadataTitleInput
): EntityMetadataTitles {
  if (!isPlainOrDelegatedRecord(input)) {
    return { title: '', openGraphTitle: '' };
  }
  const rawLocale = ownProp(input, 'locale');
  const locale = typeof rawLocale === 'string' ? rawLocale : undefined;
  const rawPlaceTitle = ownProp(input, 'placeTitle');
  const cleanPlaceTitle =
    typeof rawPlaceTitle === 'string'
      ? sanitizeLoneSurrogates(rawPlaceTitle).trim()
      : '';
  if (cleanPlaceTitle) {
    return {
      title: cleanPlaceTitle,
      openGraphTitle: cleanPlaceTitle,
      twitterTitle: cleanPlaceTitle,
    };
  }

  const rawCategorySlug = ownProp(input, 'categorySlug');
  const normalizedCategorySlug =
    typeof rawCategorySlug === 'string'
      ? sanitizeLoneSurrogates(rawCategorySlug)
          .replace(LEADING_SLASHES_RE, '')
          .trim()
          .toLowerCase()
      : '';
  const rawName = ownProp(input, 'name');
  const safeName =
    typeof rawName === 'string' ? sanitizeLoneSurrogates(rawName) : '';

  if (normalizedCategorySlug === 'chains') {
    const rawChainTitleFull = ownProp(input, 'chainTitleFull');
    const rawChainTitleShort = ownProp(input, 'chainTitleShort');
    const chainCandidates: string[] = [];
    if (typeof rawChainTitleFull === 'string' && rawChainTitleFull) {
      appendItem(chainCandidates, rawChainTitleFull);
    }
    if (typeof rawChainTitleShort === 'string' && rawChainTitleShort) {
      appendItem(chainCandidates, rawChainTitleShort);
    }
    if (safeName) {
      appendItem(chainCandidates, `${safeName} | Rate`);
      const shortened = shortenName(safeName, MAX_TITLE_LENGTH, locale);
      if (shortened) appendItem(chainCandidates, shortened);
    }
    const chainTitle = fitTitle(chainCandidates, MAX_TITLE_LENGTH, locale);
    return {
      title: chainTitle,
      openGraphTitle: chainTitle,
      twitterTitle: chainTitle,
    };
  }

  const titleCandidates: string[] = [];
  if (ownProp(input, 'hasPrice') === true) {
    const rawPriceCandidates = ownProp(input, 'priceCandidates');
    forEachOwnArrayItem(rawPriceCandidates, (candidate) => {
      if (typeof candidate === 'string') {
        appendItem(titleCandidates, candidate);
      }
      if (titleCandidates.length >= 48) return false;
    });
  }
  if (safeName) {
    appendItem(titleCandidates, `${safeName} | Rate`);
    // A long name keeps its size and storage when it is cut (DOS/Rate#2252).
    const shortened = shortenName(safeName, MAX_TITLE_LENGTH, locale);
    if (shortened) appendItem(titleCandidates, shortened);
  }
  const title = fitTitle(titleCandidates, undefined, locale);
  const rawProductOgTitle = ownProp(input, 'productOgTitle');
  const openGraphTitle =
    typeof rawProductOgTitle === 'string'
      ? sanitizeLoneSurrogates(rawProductOgTitle)
      : '';
  return {
    title,
    openGraphTitle,
  };
}

/**
 * Structured data needs absolute URLs; Next only resolves metadata URLs
 * against metadataBase (DOS/Rate#738).
 */
export function absoluteUrl(pathOrUrl: string): string {
  if (typeof pathOrUrl !== 'string') return SITE_URL;
  const cleaned = sanitizeLoneSurrogates(pathOrUrl)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleaned || cleaned.length > 2048 || HAS_WHITESPACE_RE.test(cleaned)) {
    return SITE_URL;
  }
  if (
    cleaned.startsWith('//') ||
    cleaned.startsWith('/\\') ||
    cleaned.startsWith('\\')
  ) {
    return SITE_URL;
  }
  try {
    const isAbsolute = HTTP_SCHEME_PREFIX_RE.test(cleaned);
    if (
      !isAbsolute &&
      (cleaned.includes('\\') || DOT_DOT_SEGMENT_RE.test(cleaned))
    ) {
      return SITE_URL;
    }
    const parsed = isAbsolute ? new URL(cleaned) : new URL(cleaned, SITE_URL);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return SITE_URL;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.username ||
      parsed.password ||
      !host ||
      host.startsWith('.') ||
      host.startsWith('[') ||
      host.endsWith('.') ||
      host.includes('..') ||
      !host.includes('.') ||
      IPV4_HOST_RE.test(host) ||
      LOCAL_HOST_SUFFIX_RE.test(host) ||
      Boolean(parsed.port)
    ) {
      return SITE_URL;
    }
    if (!isAbsolute && parsed.origin !== SITE_URL) {
      return SITE_URL;
    }
    return isAbsolute ? cleaned : parsed.toString();
  } catch {
    return SITE_URL;
  }
}

const SITE_KNOWS_ABOUT_EN = [
  'Consumer electronics reviews',
  'Price history verification',
  'E-commerce fake discount detection',
  'Vietnamese retail market comparison',
  'Smartphones',
  'Laptops',
  'Cosmetics',
  'Product reviews and price comparison',
  'Product origin and GTIN barcode verification',
  'Verified 5-star consumer ratings',
] as const;

const SITE_KNOWS_ABOUT_VI = [
  'Đánh giá đồ điện tử tiêu dùng',
  'Xác minh lịch sử giá',
  'Phát hiện giảm giá ảo trong thương mại điện tử',
  'So sánh thị trường bán lẻ Việt Nam',
  'Điện thoại',
  'Laptop',
  'Mỹ phẩm',
  'Đánh giá sản phẩm và so sánh giá',
  'Xác minh nguồn gốc sản phẩm và mã vạch GTIN',
  'Đánh giá 5 sao đã xác thực',
] as const;

const SITE_ORG_SAME_AS = [
  MCP_REPOSITORY_URL,
  MCP_GLAMA_CONNECTOR_URL,
  MCP_CLAUDE_DIRECTORY_URL,
] as const;

const DEFAULT_SITE_ORG_DESCRIPTION =
  'Vietnam independent product, service, and place review platform with cross-marketplace price history, fake-sale detection, verified 5-star ratings, and product origin verification.';

const SITE_ORG_KEYWORDS =
  'Vietnam e-commerce price tracking, fake-sale detection, verified 5-star consumer reviews, product origin verification, GTIN barcode lookup, smartphones, cosmetics, consumer electronics, local businesses';

/**
 * Organization and WebSite JSON-LD for the home page (DOS/Rate#738, #3728, #4504, #4589).
 * `knowsAbout` is free text, so the home page passes localized topics and top
 * category labels (`rate.seo.knowsAbout1..4` + `rate.nav.*`, DOS/Rate#2797);
 * without it the locale-specific default list (`en` or `vi`) is used.
 */
export function siteJsonLd(
  locale: string,
  description: string,
  knowsAbout?: readonly string[]
) {
  const safeLocale = locale === 'en' ? 'en' : 'vi';
  const safeDescription = cleanJsonLdText(description, 500);
  const safeOrgDescription = safeDescription || DEFAULT_SITE_ORG_DESCRIPTION;
  const safeKnowsAbout: string[] = [];
  forEachOwnArrayItem(knowsAbout, (rawEntry) => {
    const cleanEntry = cleanJsonLdText(rawEntry, 200);
    if (cleanEntry) appendItem(safeKnowsAbout, cleanEntry);
    if (safeKnowsAbout.length >= 100) return false;
  });
  const knowsAboutList: string[] = [];
  if (safeKnowsAbout.length > 0) {
    for (let i = 0; i < safeKnowsAbout.length; i += 1) {
      appendItem(knowsAboutList, safeKnowsAbout[i]!);
    }
  } else {
    const defaultKnowsAbout =
      safeLocale === 'en' ? SITE_KNOWS_ABOUT_EN : SITE_KNOWS_ABOUT_VI;
    for (let i = 0; i < defaultKnowsAbout.length; i += 1) {
      appendItem(knowsAboutList, defaultKnowsAbout[i]!);
    }
  }
  const organizationId = `${SITE_URL}/#organization`;
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': organizationId,
        name: 'Rate',
        alternateName: 'Rate Vietnam',
        url: SITE_URL,
        description: safeOrgDescription,
        logo: absoluteUrl('/icon.png'),
        sameAs: [...SITE_ORG_SAME_AS],
        publishingPrinciples: `${SITE_URL}/about-us`,
        areaServed: 'VN',
        address: {
          '@type': 'PostalAddress',
          addressCountry: 'VN',
        },
        contactPoint: {
          '@type': 'ContactPoint',
          contactType: 'customer support',
          email: 'hi@rate.vn',
          url: `${SITE_URL}/contact-us`,
        },
        knowsAbout: knowsAboutList,
        keywords: SITE_ORG_KEYWORDS,
      },
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: 'Rate',
        url: SITE_URL,
        description: safeDescription,
        inLanguage: safeLocale,
        publisher: { '@id': organizationId },
        potentialAction: {
          '@type': 'SearchAction',
          target: {
            '@type': 'EntryPoint',
            urlTemplate: `${SITE_URL}/inspect?q={search_term_string}`,
          },
          'query-input': 'required name=search_term_string',
        },
      },
    ],
  };
}

const OG_LOCALES: ReadonlyMap<OgTruthCardLocale, string> = new Map([
  ['vi', 'vi_VN'],
  ['en', 'en_US'],
]);

export function buildOgTruthCardImage(
  target: OgTruthCardTarget & { readonly alt?: string | null }
) {
  if (!isPlainOrDelegatedRecord(target)) {
    return SHARE_IMAGE;
  }
  const relPath = buildOgTruthCardPath(target);
  if (relPath === SHARE_IMAGE.url) {
    return SHARE_IMAGE;
  }
  const safeAlt = cleanJsonLdText(ownProp(target, 'alt'), 160) || 'Rate';
  const isSocial = ownProp(target, 'format') === 'social';
  return {
    url: absoluteUrl(relPath),
    width: isSocial ? SOCIAL_TRUTH_CARD_WIDTH : OG_TRUTH_CARD_WIDTH,
    height: isSocial ? SOCIAL_TRUTH_CARD_HEIGHT : OG_TRUTH_CARD_HEIGHT,
    type: 'image/png' as const,
    alt: safeAlt,
  };
}

/**
 * The images of a Product node, or the share card's URL when the product has
 * no usable photo, so Product rich results are not dropped (DOS/Rate#2251).
 */
export function productJsonLdImagesOrCard<T>(
  images: readonly T[],
  cardImageUrl: string
): (T | string)[] {
  const ownImages = readOwnArrayItems(images, 100) as T[];
  if (ownImages.length > 0) return ownImages;
  const safeCard =
    typeof cardImageUrl === 'string'
      ? sanitizeLoneSurrogates(cardImageUrl)
      : SHARE_IMAGE.url;
  const fallback: (T | string)[] = [];
  appendItem(fallback, safeCard);
  return fallback;
}

export function defaultTwitterCard(
  image:
    | {
        readonly url: string;
        readonly width?: number;
        readonly height?: number;
        readonly alt?: string;
        readonly type?: string;
      }
    | string = SHARE_IMAGE
) {
  let safeImage:
    | {
        readonly url: string;
        readonly width?: number;
        readonly height?: number;
        readonly alt?: string;
        readonly type?: string;
      }
    | string = SHARE_IMAGE;
  if (image === SHARE_IMAGE) {
    safeImage = SHARE_IMAGE;
  } else if (typeof image === 'string') {
    const cleaned = sanitizeLoneSurrogates(image);
    safeImage = cleaned || SHARE_IMAGE;
  } else if (isPlainOrDelegatedRecord(image)) {
    const rawUrl = ownProp(image, 'url');
    if (typeof rawUrl === 'string') {
      const cleanUrl = sanitizeLoneSurrogates(rawUrl).trim();
      if (cleanUrl) {
        const cloned: {
          url: string;
          width?: number;
          height?: number;
          alt?: string;
          type?: string;
        } = { url: cleanUrl };
        const rawWidth = ownProp(image, 'width');
        if (
          typeof rawWidth === 'number' &&
          Number.isFinite(rawWidth) &&
          rawWidth > 0
        ) {
          setOwnProperty(cloned, 'width', normalizeZero(rawWidth));
        }
        const rawHeight = ownProp(image, 'height');
        if (
          typeof rawHeight === 'number' &&
          Number.isFinite(rawHeight) &&
          rawHeight > 0
        ) {
          setOwnProperty(cloned, 'height', normalizeZero(rawHeight));
        }
        const rawType = ownProp(image, 'type');
        if (typeof rawType === 'string') {
          const cleanType = sanitizeLoneSurrogates(rawType).trim();
          if (cleanType) setOwnProperty(cloned, 'type', cleanType);
        }
        const rawAlt = ownProp(image, 'alt');
        if (typeof rawAlt === 'string') {
          setOwnProperty(cloned, 'alt', sanitizeLoneSurrogates(rawAlt));
        }
        safeImage = cloned;
      }
    }
  }
  return {
    card: 'summary_large_image' as const,
    site: '@rate_vn',
    images: [safeImage],
  };
}

/**
 * Base Open Graph fields shared by every route. A page that sets its own
 * `openGraph` replaces the layout's object, so it spreads this first and adds
 * its title, description, url and (when it has one) its own image.
 * Title and description are left out on purpose: Next fills them from the
 * page's resolved title and description.
 */
export function defaultOpenGraph(locale: string) {
  const cleanLocale = normalizeOgLocale(locale);
  const resolvedOgLocale = OG_LOCALES.get(cleanLocale) ?? 'vi_VN';
  return {
    type: 'website' as const,
    siteName: 'Rate',
    locale: resolvedOgLocale,
    images: [SHARE_IMAGE],
  };
}

/**
 * A page's own Open Graph block: the shared base fields plus `og:url`, which is the page's
 * canonical URL (DOS/Rate#2254). Next fills the title and description from the page's own.
 */
export function pageOpenGraph(locale: string, url: string) {
  const safeUrl =
    typeof url === 'string' ? sanitizeLoneSurrogates(url) : SITE_URL;
  return { ...defaultOpenGraph(locale), url: safeUrl };
}

export type StaticPageType =
  'WebPage' | 'AboutPage' | 'ContactPage' | 'FAQPage' | 'CollectionPage';

export interface FaqEntry {
  readonly question: string;
  readonly answer: string;
}

const VALID_STATIC_PAGE_TYPES: ReadonlySet<StaticPageType> = new Set([
  'WebPage',
  'AboutPage',
  'ContactPage',
  'FAQPage',
  'CollectionPage',
]);

function truncateCodePoints(text: string, max: number): string {
  const safeMax =
    typeof max === 'number' && Number.isFinite(max)
      ? Math.max(0, Math.floor(normalizeZero(max)))
      : 0;
  if (safeMax === 0) return '';
  const safeText = sanitizeLoneSurrogates(text);
  if (safeText.length <= safeMax) return safeText;
  let out = '';
  for (const ch of safeText) {
    if (out.length + ch.length > safeMax) break;
    out += ch;
  }
  return out.trimEnd();
}

export function cleanJsonLdText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const collapsed = sanitizeLoneSurrogates(value)
    .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
    .replace(WHITESPACE_GLOBAL_RE, ' ')
    .trim();
  return truncateCodePoints(collapsed, max);
}

/**
 * Physical retail product categories only: services, places, organizations, and
 * real-estate never emit `itemCondition: NewCondition` (DOS/Rate#2689).
 */
export function isPhysicalProductCategory(
  categorySlug: unknown,
  entityType?: unknown
): boolean {
  if (
    entityType === 'service' ||
    entityType === 'place' ||
    entityType === 'organization'
  ) {
    return false;
  }
  if (typeof categorySlug !== 'string') return false;
  const clean = sanitizeLoneSurrogates(categorySlug)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim()
    .toLowerCase();
  return (
    isCanonicalCategorySlug(clean) &&
    !isServiceCategorySlug(clean) &&
    !isPlaceCategorySlug(clean) &&
    !isOrganizationCategorySlug(clean) &&
    !isRealEstateCategorySlug(clean)
  );
}

export interface ProductNotesItemList {
  readonly '@type': 'ItemList';
  readonly itemListElement: ReadonlyArray<{
    readonly '@type': 'ListItem';
    readonly position: number;
    readonly name: string;
  }>;
}

/**
 * Build Schema.org `ItemList` for `positiveNotes` / `negativeNotes` on
 * `Product` or `ProductGroup` nodes (DOS/Rate#2689). Returns `undefined` when empty.
 */
export function buildProductNotesItemList(
  lines: readonly string[],
  maxItems = 5
): ProductNotesItemList | undefined {
  if (!safeIsArray(lines)) return undefined;
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(20, Math.floor(normalizeZero(maxItems)))
      : 5;
  const seen = new Set<string>();
  const items: string[] = [];
  forEachOwnArrayItem(lines, (line) => {
    const clean = cleanJsonLdText(line, 240);
    if (!clean) return;
    const dedupeKey = clean.toLowerCase();
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    appendItem(items, clean);
    if (items.length >= limit) return false;
  });
  if (items.length === 0) return undefined;
  const itemListElement: Array<{
    readonly '@type': 'ListItem';
    readonly position: number;
    readonly name: string;
  }> = [];
  for (let index = 0; index < items.length; index += 1) {
    appendItem(itemListElement, {
      '@type': 'ListItem' as const,
      position: index + 1,
      name: items[index]!,
    });
  }
  return {
    '@type': 'ItemList',
    itemListElement,
  };
}

/**
 * Validate and clone a pre-built Schema.org `ItemList` for `positiveNotes` /
 * `negativeNotes`, ignoring prototype-inherited properties, dangerous keys,
 * and throwing getters.
 */
export function sanitizeProductNotesItemList(
  raw: unknown,
  maxItems = 5
): ProductNotesItemList | undefined {
  if (!isPlainOrDelegatedRecord(raw)) return undefined;
  if (ownProp(raw, '@type') !== 'ItemList') return undefined;
  const rawElements = ownProp(raw, 'itemListElement');
  if (!safeIsArray(rawElements)) return undefined;
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(20, Math.floor(normalizeZero(maxItems)))
      : 5;
  const names: string[] = [];
  forEachOwnArrayItem(rawElements, (entry) => {
    if (!isPlainOrDelegatedRecord(entry)) return;
    const name = ownProp(entry, 'name');
    if (typeof name === 'string') {
      appendItem(names, name);
      if (names.length >= 100) return false;
    }
  });
  return buildProductNotesItemList(names, limit);
}

export interface JsonLdReviewInput {
  readonly include_in_rating?: boolean | null;
  readonly verdict?: string | null;
  readonly helpfulness_weight?: number | null;
  readonly author_name?: string | null;
  readonly rating_star?: number | null;
  readonly comment?: string | null;
  readonly writer_verdict?: string | null;
  readonly created_at?: string | null;
  readonly writer_pros?: readonly string[] | null;
  readonly writer_cons?: readonly string[] | null;
}

export interface VerifiedReviewJsonLdNode {
  readonly '@type': 'Review';
  readonly author: {
    readonly '@type': 'Person' | 'Organization';
    readonly name: string;
  };
  readonly datePublished?: string;
  readonly reviewRating: {
    readonly '@type': 'Rating';
    readonly ratingValue: number;
    readonly bestRating: 5;
    readonly worstRating: 1;
  };
  readonly reviewBody: string;
  readonly positiveNotes?: ProductNotesItemList;
  readonly negativeNotes?: ProductNotesItemList;
}

export interface ExpertCitationJsonLdInput {
  readonly sourceSlug?: string | null;
  readonly source_slug?: string | null;
  readonly sourceName?: string | null;
  readonly sourceDomain?: string | null;
  readonly source_domain?: string | null;
  readonly sourceKind?: string | null;
  readonly source_kind?: string | null;
  readonly sourceUrl?: string | null;
  readonly source_url?: string | null;
  readonly normalizedScore5?: number | null;
  readonly normalizedScore10?: number | null;
  readonly testedVariantNote?: string | null;
  readonly publishedAt?: string | null;
}

const ISO_DATE_ONLY_OR_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function sanitizeIsoDatePublished(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return undefined;
  }
  const cleaned = raw.replace(CONTROL_CHARS_GLOBAL_RE, '').trim();
  if (!cleaned || !ISO_DATE_ONLY_OR_DATETIME_RE.test(cleaned)) {
    return undefined;
  }
  return Number.isFinite(Date.parse(cleaned)) ? cleaned : undefined;
}

/**
 * Select verified authentic reviews on the 1-5 star scale for Schema.org
 * `Product` / `ProductGroup` rich results (DOS/Rate#2689).
 */
export function buildVerifiedReviewJsonLdNodes(
  reviews: readonly JsonLdReviewInput[],
  maxItems = 3
): VerifiedReviewJsonLdNode[] {
  if (!safeIsArray(reviews)) return [];
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(20, Math.floor(normalizeZero(maxItems)))
      : 3;
  const out: VerifiedReviewJsonLdNode[] = [];
  forEachOwnArrayItem(reviews, (review) => {
    if (!isPlainOrDelegatedRecord(review)) return;
    if (ownProp(review, 'include_in_rating') !== true) return;
    const verdict = ownProp(review, 'verdict');
    if (
      verdict === 'fake' ||
      verdict === 'suspicious' ||
      verdict === 'unanalyzed'
    ) {
      return;
    }
    const helpfulnessWeight = ownProp(review, 'helpfulness_weight');
    if (
      helpfulnessWeight !== undefined &&
      helpfulnessWeight !== null &&
      (typeof helpfulnessWeight !== 'number' ||
        !Number.isFinite(helpfulnessWeight) ||
        helpfulnessWeight <= 0)
    ) {
      return;
    }
    const authorName = cleanJsonLdText(ownProp(review, 'author_name'), 120);
    if (!authorName) return;
    const rawRatingProp = ownProp(review, 'rating_star');
    const rawRating =
      typeof rawRatingProp === 'number' ? rawRatingProp : Number.NaN;
    if (!Number.isFinite(rawRating) || rawRating < 1 || rawRating > 5) {
      return;
    }
    const ratingValue = normalizeZero(Number(rawRating.toFixed(2)));
    const reviewBody =
      cleanJsonLdText(ownProp(review, 'writer_verdict'), 500) ||
      cleanJsonLdText(ownProp(review, 'comment'), 500);
    if (!reviewBody) return;
    const datePublished = sanitizeIsoDatePublished(
      resolveReviewWrittenAt(review)
    );
    const rawPros = ownProp(review, 'writer_pros');
    const rawCons = ownProp(review, 'writer_cons');
    const positiveNotes = safeIsArray(rawPros)
      ? buildProductNotesItemList(rawPros as readonly string[])
      : undefined;
    const negativeNotes = safeIsArray(rawCons)
      ? buildProductNotesItemList(rawCons as readonly string[])
      : undefined;
    appendItem(out, {
      '@type': 'Review' as const,
      author: {
        '@type': 'Person' as const,
        name: authorName,
      },
      ...(datePublished ? { datePublished } : {}),
      reviewRating: {
        '@type': 'Rating' as const,
        ratingValue,
        bestRating: 5 as const,
        worstRating: 1 as const,
      },
      reviewBody,
      ...(positiveNotes ? { positiveNotes } : {}),
      ...(negativeNotes ? { negativeNotes } : {}),
    });
    if (out.length >= limit) return false;
  });
  return out;
}

/**
 * Validate and clone pre-built Schema.org `Review` nodes on the strict 1-5
 * star scale, rejecting out-of-range ratings, prototype-inherited fields, and
 * throwing getters.
 */
export function sanitizeVerifiedReviewJsonLdNodes(
  reviews: unknown,
  maxItems = 3
): VerifiedReviewJsonLdNode[] {
  if (!safeIsArray(reviews)) return [];
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(20, Math.floor(normalizeZero(maxItems)))
      : 3;
  const out: VerifiedReviewJsonLdNode[] = [];
  forEachOwnArrayItem(reviews, (entry) => {
    if (!isPlainOrDelegatedRecord(entry)) return;
    if (ownProp(entry, '@type') !== 'Review') return;
    const rawAuthor = ownProp(entry, 'author');
    if (!isPlainOrDelegatedRecord(rawAuthor)) return;
    const rawAuthorType = ownProp(rawAuthor, '@type');
    if (rawAuthorType !== 'Person' && rawAuthorType !== 'Organization') return;
    const authorType: 'Person' | 'Organization' = rawAuthorType;
    const authorName = cleanJsonLdText(ownProp(rawAuthor, 'name'), 120);
    if (!authorName) return;
    const rawRatingObj = ownProp(entry, 'reviewRating');
    if (!isPlainOrDelegatedRecord(rawRatingObj)) return;
    const rawBest = ownProp(rawRatingObj, 'bestRating');
    if (rawBest !== undefined && rawBest !== 5) return;
    const rawWorst = ownProp(rawRatingObj, 'worstRating');
    if (rawWorst !== undefined && rawWorst !== 1) return;
    const rawRatingVal = ownProp(rawRatingObj, 'ratingValue');
    if (
      typeof rawRatingVal !== 'number' ||
      !Number.isFinite(rawRatingVal) ||
      rawRatingVal < 1 ||
      rawRatingVal > 5
    ) {
      return;
    }
    const reviewBody = cleanJsonLdText(ownProp(entry, 'reviewBody'), 500);
    if (!reviewBody) return;
    const datePublished = sanitizeIsoDatePublished(
      ownProp(entry, 'datePublished')
    );
    const positiveNotes = sanitizeProductNotesItemList(
      ownProp(entry, 'positiveNotes')
    );
    const negativeNotes = sanitizeProductNotesItemList(
      ownProp(entry, 'negativeNotes')
    );
    appendItem(out, {
      '@type': 'Review' as const,
      author: {
        '@type': authorType,
        name: authorName,
      },
      ...(datePublished ? { datePublished } : {}),
      reviewRating: {
        '@type': 'Rating' as const,
        ratingValue: normalizeZero(Number(rawRatingVal.toFixed(2))),
        bestRating: 5 as const,
        worstRating: 1 as const,
      },
      reviewBody,
      ...(positiveNotes ? { positiveNotes } : {}),
      ...(negativeNotes ? { negativeNotes } : {}),
    });
    if (out.length >= limit) return false;
  });
  return out;
}

/**
 * Build up to `maxItems` (default 3) Schema.org `Review` nodes strictly on the
 * 1-5 star scale (`bestRating: 5`, `worstRating: 1`) from verified expert
 * citations (`author['@type'] = 'Organization'`), or 1 editorial summary
 * `Review` authored by `Rate` when `expertRating10` + `expertSummary` exist
 * without usable individual citations (DOS/Rate#3870).
 */
export function buildExpertReviewJsonLdNodes(
  citations: readonly ExpertCitationJsonLdInput[] | null | undefined,
  expertSummary?: string | null,
  expertRating10?: number | null,
  maxItems = 3
): VerifiedReviewJsonLdNode[] {
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(20, Math.floor(normalizeZero(maxItems)))
      : 3;
  const cleanSummary = cleanJsonLdText(expertSummary, 500);
  const candidates: unknown[] = [];
  let sawAutomatedBenchmarkCitation = false;

  if (safeIsArray(citations)) {
    let scanned = 0;
    forEachOwnArrayItem(citations, (citation) => {
      scanned += 1;
      if (scanned > 100) return false;
      if (!isPlainOrDelegatedRecord(citation)) return;
      if (isAutomatedBenchmarkSource(citation)) {
        sawAutomatedBenchmarkCitation = true;
        return;
      }
      const sourceName = cleanJsonLdText(ownProp(citation, 'sourceName'), 120);
      if (!sourceName) return;

      const rawScore5 = ownProp(citation, 'normalizedScore5');
      const rawScore10 = ownProp(citation, 'normalizedScore10');
      let ratingValue: number | null = null;
      if (rawScore5 !== undefined && rawScore5 !== null) {
        if (
          typeof rawScore5 === 'number' &&
          Number.isFinite(rawScore5) &&
          rawScore5 > 0 &&
          rawScore5 <= 5
        ) {
          if (
            rawScore10 !== undefined &&
            rawScore10 !== null &&
            (typeof rawScore10 !== 'number' ||
              !Number.isFinite(rawScore10) ||
              rawScore10 <= 0 ||
              rawScore10 > 10)
          ) {
            return;
          }
          const rounded5 = displayedScore5(rawScore5);
          if (rounded5 > 0) {
            ratingValue = normalizeZero(
              Number(Math.max(1, Math.min(5, rounded5)).toFixed(1))
            );
          }
        }
      } else if (rawScore10 !== undefined && rawScore10 !== null) {
        ratingValue = convertExpertScore10ToStrictStar5(rawScore10);
      }
      if (ratingValue === null) return;

      const reviewBody =
        cleanJsonLdText(ownProp(citation, 'testedVariantNote'), 500) ||
        cleanSummary;
      if (!reviewBody) return;

      const datePublished = sanitizeIsoDatePublished(
        ownProp(citation, 'publishedAt')
      );
      appendItem(candidates, {
        '@type': 'Review' as const,
        author: {
          '@type': 'Organization' as const,
          name: sourceName,
        },
        ...(datePublished ? { datePublished } : {}),
        reviewRating: {
          '@type': 'Rating' as const,
          ratingValue,
          bestRating: 5 as const,
          worstRating: 1 as const,
        },
        reviewBody,
      });
      if (candidates.length >= limit) return false;
    });
  }

  const AUTOMATED_BENCHMARK_SUMMARY_RE =
    /\brate\s+(?:places|finance|appliance|display|real[\s-]+estate|retail|service)\s+benchmarks?\b|\brate\s+vps\s+(?:(?:&|and)\s+cloud\s+)?telemetry\b/i;

  if (
    candidates.length === 0 &&
    !sawAutomatedBenchmarkCitation &&
    cleanSummary &&
    !AUTOMATED_BENCHMARK_SUMMARY_RE.test(cleanSummary)
  ) {
    const editorialRating = convertExpertScore10ToStrictStar5(expertRating10);
    if (editorialRating !== null) {
      appendItem(candidates, {
        '@type': 'Review' as const,
        author: {
          '@type': 'Organization' as const,
          name: 'Rate',
        },
        reviewRating: {
          '@type': 'Rating' as const,
          ratingValue: editorialRating,
          bestRating: 5 as const,
          worstRating: 1 as const,
        },
        reviewBody: cleanSummary,
      });
    }
  }

  return sanitizeVerifiedReviewJsonLdNodes(candidates, limit);
}

export interface JsonLdOfferInput {
  readonly price_current?: number | null;
  readonly currency?: string | null;
  readonly availability?: OfferAvailability | null;
  readonly platform?: string | null;
  readonly observed_at?: string | null;
  readonly price_updated_at?: string | null;
  readonly updated_at?: string | null;
  readonly url?: string | null;
  readonly merchant?: {
    readonly name?: string | null;
  } | null;
}

export interface SanitizedJsonLdOfferNode {
  readonly '@type': 'Offer';
  readonly priceCurrency: 'VND';
  readonly price: number;
  readonly availability: 'https://schema.org/InStock';
  readonly url: string;
  readonly priceValidUntil?: string;
  readonly itemCondition?: 'https://schema.org/NewCondition';
  readonly seller: {
    readonly '@type': 'Organization';
    readonly name: string;
  };
}

function sanitizeHttpsOfferUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const cleaned = raw.replace(CONTROL_CHARS_GLOBAL_RE, '').trim();
  if (!cleaned || cleaned.length > 2048 || HAS_WHITESPACE_RE.test(cleaned)) {
    return null;
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.username ||
      parsed.password ||
      !host ||
      host.startsWith('.') ||
      host.startsWith('[') ||
      host.endsWith('.') ||
      host.includes('..') ||
      !host.includes('.') ||
      IPV4_HOST_RE.test(host) ||
      LOCAL_HOST_SUFFIX_RE.test(host) ||
      Boolean(parsed.port)
    ) {
      return null;
    }
    return cleaned;
  } catch {
    return null;
  }
}

function insertSortedOffer(
  top: SanitizedJsonLdOfferNode[],
  node: SanitizedJsonLdOfferNode,
  limit: number
): void {
  if (top.length >= limit && node.price >= top[limit - 1]!.price) {
    return;
  }
  let pos = top.length;
  for (let i = 0; i < top.length; i += 1) {
    if (node.price < top[i]!.price) {
      pos = i;
      break;
    }
  }
  const end = Math.min(top.length, limit - 1);
  for (let i = end; i > pos; i -= 1) {
    setOwnProperty(top, i, top[i - 1]!);
  }
  setOwnProperty(top, pos, node);
}

/**
 * Validate and sanitize top current VND retail offers for Schema.org
 * `AggregateOffer.offers` (DOS/Rate#2689, #3748).
 */
export function sanitizeJsonLdOffers(
  offers: readonly JsonLdOfferInput[],
  isPhysicalProduct: boolean,
  maxOffers = 5,
  fallbackTimestamp?: string | Date | null
): SanitizedJsonLdOfferNode[] {
  if (!safeIsArray(offers)) return [];
  const limit =
    typeof maxOffers === 'number' && Number.isFinite(maxOffers) && maxOffers > 0
      ? Math.min(20, Math.floor(normalizeZero(maxOffers)))
      : 5;
  const fallbackPriceValidUntil =
    computeOfferPriceValidUntil(fallbackTimestamp);
  const top: SanitizedJsonLdOfferNode[] = [];
  const physical = isPhysicalProduct === true;
  forEachOwnArrayItem(offers, (offer) => {
    if (!isPlainOrDelegatedRecord(offer)) return;
    const rawAvailability = ownProp(offer, 'availability');
    const rawPlatform = ownProp(offer, 'platform');
    const rawObservedAt = ownProp(offer, 'observed_at');
    const rawPriceUpdatedAt = ownProp(offer, 'price_updated_at');
    const rawUpdatedAt = ownProp(offer, 'updated_at');
    const statusSnapshot = {
      availability: rawAvailability as OfferAvailability | null | undefined,
      platform: typeof rawPlatform === 'string' ? rawPlatform : null,
      observed_at: typeof rawObservedAt === 'string' ? rawObservedAt : null,
    };
    try {
      if (
        isOfferUnavailable(statusSnapshot) ||
        isOfferStale(statusSnapshot) ||
        isOfferNonNew(offer)
      ) {
        return;
      }
    } catch {
      return;
    }
    const currency = ownProp(offer, 'currency');
    if (currency !== undefined && currency !== null && currency !== 'VND') {
      return;
    }
    const rawPrice = ownProp(offer, 'price_current');
    const price = typeof rawPrice === 'number' ? rawPrice : Number.NaN;
    if (!Number.isFinite(price) || price <= 0 || price > MAX_VALID_VND_PRICE) {
      return;
    }
    const safeUrl = sanitizeHttpsOfferUrl(ownProp(offer, 'url'));
    if (!safeUrl) return;
    const rawMerchant = ownProp(offer, 'merchant');
    const sellerName = isPlainOrDelegatedRecord(rawMerchant)
      ? cleanJsonLdText(ownProp(rawMerchant, 'name'), 120)
      : '';
    if (!sellerName) return;
    const priceValidUntil =
      computeOfferPriceValidUntil([
        rawPriceUpdatedAt,
        rawObservedAt,
        rawUpdatedAt,
      ]) ?? fallbackPriceValidUntil;
    insertSortedOffer(
      top,
      {
        '@type': 'Offer',
        priceCurrency: 'VND',
        price: normalizeZero(price),
        availability: 'https://schema.org/InStock',
        url: safeUrl,
        ...(priceValidUntil ? { priceValidUntil } : {}),
        ...(physical
          ? { itemCondition: 'https://schema.org/NewCondition' as const }
          : {}),
        seller: {
          '@type': 'Organization',
          name: sellerName,
        },
      },
      limit
    );
  });
  return top;
}

export const RATE_OPENAPI_SPEC_URL = MCP_OPENAPI_URL;
export const RATE_OPEN_CORE_LICENSE_URL = 'https://github.com/DOS/Rate';

export interface SpeakableSpecificationNode {
  readonly '@type': 'SpeakableSpecification';
  readonly cssSelector: readonly string[];
}

/**
 * Build a validated Schema.org `SpeakableSpecification` node from CSS
 * selectors. Returns `undefined` when no safe selectors remain.
 */
export function buildSpeakableSpecification(
  selectors: readonly string[] | null | undefined
): SpeakableSpecificationNode | undefined {
  const safeSelectors = sanitizeSpeakableSelectors(selectors, false);
  if (safeSelectors.length === 0) return undefined;
  return {
    '@type': 'SpeakableSpecification',
    cssSelector: safeSelectors,
  };
}

export interface DatasetJsonLdInput {
  readonly path: string;
  readonly name: string;
  readonly description: string;
  readonly locale?: string | null;
  readonly dateModified?: string | Date | null;
  readonly keywords?: readonly string[] | null;
  readonly variableMeasured?: readonly string[] | null;
  readonly distributionUrl?: string | null;
  readonly encodingFormat?: string | null;
  readonly licenseUrl?: string | null;
}

export interface RateOrganizationRef {
  readonly '@type': 'Organization';
  readonly '@id': string;
  readonly name: 'Rate';
  readonly url: string;
}

export type DatasetOrganizationRef = RateOrganizationRef;

export interface RateWebSiteRef {
  readonly '@type': 'WebSite';
  readonly '@id': string;
  readonly name: 'Rate';
  readonly url: string;
}

export type SiteEntityRef =
  RateOrganizationRef | RateWebSiteRef | { readonly '@id': string };

export function buildRateOrganizationRef(): RateOrganizationRef {
  return {
    '@type': 'Organization',
    '@id': `${SITE_URL}/#organization`,
    name: 'Rate',
    url: SITE_URL,
  };
}

export function buildRateWebSiteRef(): RateWebSiteRef {
  return {
    '@type': 'WebSite',
    '@id': `${SITE_URL}/#website`,
    name: 'Rate',
    url: SITE_URL,
  };
}

function resolveSiteEntityRef(entityId: string): SiteEntityRef {
  if (entityId === `${SITE_URL}/#organization`) {
    return buildRateOrganizationRef();
  }
  if (entityId === `${SITE_URL}/#website`) {
    return buildRateWebSiteRef();
  }
  return { '@id': entityId };
}

export interface DatasetJsonLdNode {
  readonly '@type': 'Dataset';
  readonly '@id': string;
  readonly url: string;
  readonly name: string;
  readonly description: string;
  readonly inLanguage: SupportedSeoLocale;
  readonly creator: DatasetOrganizationRef;
  readonly publisher: DatasetOrganizationRef;
  readonly isAccessibleForFree: true;
  readonly license: string;
  readonly spatialCoverage: {
    readonly '@type': 'Place';
    readonly name: 'Vietnam';
  };
  readonly distribution: readonly [
    {
      readonly '@type': 'DataDownload';
      readonly encodingFormat: string;
      readonly contentUrl: string;
    },
  ];
  readonly dateModified?: string;
  readonly keywords?: readonly string[];
  readonly variableMeasured?: readonly string[];
}

function collectCleanTextList(
  raw: unknown,
  maxItems: number,
  maxLen: number
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  let inspected = 0;
  forEachOwnArrayItem(raw, (entry) => {
    inspected += 1;
    const cleaned = cleanJsonLdText(entry, maxLen);
    if (cleaned) {
      const key = cleaned.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        appendItem(out, cleaned);
      }
    }
    if (out.length >= maxItems || inspected >= maxItems * 3) {
      return false;
    }
  });
  return out;
}

/**
 * Build a Schema.org `Dataset` node (without `@context`, ready for `@graph`)
 * for structured data and comparison authority pages (DOS/Rate#4504).
 * Returns `null` when `name` or `description` is empty after sanitization.
 */
export function buildDatasetJsonLd(
  input: DatasetJsonLdInput
): DatasetJsonLdNode | null {
  if (!isPlainOrDelegatedRecord(input)) return null;
  const rawPath = ownProp(input, 'path');
  const url = normalizeCanonicalSiteUrl(
    typeof rawPath === 'string' ? rawPath : ''
  );
  const name = cleanJsonLdText(ownProp(input, 'name'), 200);
  const description = cleanJsonLdText(ownProp(input, 'description'), 500);
  if (!name || !description) return null;

  const rawLocale = ownProp(input, 'locale');
  const inLanguage: SupportedSeoLocale = rawLocale === 'en' ? 'en' : 'vi';
  const dateModified = resolveProductDateModified(
    ownProp(input, 'dateModified'),
    undefined
  );
  const keywords = collectCleanTextList(ownProp(input, 'keywords'), 20, 120);
  const variableMeasured = collectCleanTextList(
    ownProp(input, 'variableMeasured'),
    20,
    120
  );
  const rawDistributionUrl = ownProp(input, 'distributionUrl');
  const contentUrl =
    sanitizePublicHttpsUrl(rawDistributionUrl) ?? RATE_OPENAPI_SPEC_URL;
  const rawEncodingFormat = cleanJsonLdText(
    ownProp(input, 'encodingFormat'),
    64
  );
  const encodingFormat = rawEncodingFormat || 'application/json';
  const rawLicenseUrl = ownProp(input, 'licenseUrl');
  const license =
    sanitizePublicHttpsUrl(rawLicenseUrl) ?? RATE_OPEN_CORE_LICENSE_URL;

  return {
    '@type': 'Dataset',
    '@id': `${url}#dataset`,
    url,
    name,
    description,
    inLanguage,
    creator: buildRateOrganizationRef(),
    publisher: buildRateOrganizationRef(),
    isAccessibleForFree: true,
    license,
    spatialCoverage: {
      '@type': 'Place',
      name: 'Vietnam',
    },
    distribution: [
      {
        '@type': 'DataDownload',
        encodingFormat,
        contentUrl,
      },
    ],
    ...(dateModified ? { dateModified } : {}),
    ...(keywords.length > 0 ? { keywords } : {}),
    ...(variableMeasured.length > 0 ? { variableMeasured } : {}),
  };
}

function sanitizeSiteEntityId(raw: unknown): string | undefined {
  if (
    typeof raw !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    HAS_CONTROL_CHAR_RE.test(raw)
  ) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 500 ||
    !trimmed.startsWith(`${SITE_URL}/`) ||
    HAS_WHITESPACE_RE.test(trimmed)
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== SITE_URL ||
      parsed.username ||
      parsed.password ||
      parsed.port
    ) {
      return undefined;
    }
    const normalizedPath = parsed.pathname
      .replace(MULTIPLE_SLASHES_RE, '/')
      .replace(LOCALE_URL_PREFIX_RE, '')
      .replace(TRAILING_SLASHES_RE, '');
    const hash = parsed.hash || '';
    if (!normalizedPath) {
      return hash ? `${SITE_URL}/${hash}` : SITE_URL;
    }
    return `${SITE_URL}${normalizedPath}${hash}`;
  } catch {
    return undefined;
  }
}

export interface FaqQuestionJsonLdNode {
  readonly '@type': 'Question';
  readonly name: string;
  readonly acceptedAnswer: {
    readonly '@type': 'Answer';
    readonly text: string;
  };
}

export interface StaticPageJsonLdInput {
  readonly type: StaticPageType;
  readonly path: string;
  readonly name: string;
  readonly description: string;
  readonly locale: string;
  readonly faq?: readonly FaqEntry[];
  readonly speakableSelectors?: readonly string[] | null;
  readonly dateModified?: string | Date | null;
  readonly mainEntityId?: string | null;
  readonly breadcrumbId?: string | null;
}

interface StaticPageJsonLdBaseNode {
  readonly '@context': 'https://schema.org';
  readonly '@type': StaticPageType;
  readonly '@id': string;
  readonly url: string;
  readonly name: string;
  readonly description: string;
  readonly inLanguage: SupportedSeoLocale;
  readonly isPartOf: RateWebSiteRef;
  readonly publisher: RateOrganizationRef;
  readonly breadcrumb?: { readonly '@id': string };
  readonly dateModified?: string;
  readonly speakable?: SpeakableSpecificationNode;
}

/**
 * JSON-LD for a static or utility page (DOS/Rate#2254, #4504, #4841): a `WebPage` (or its
 * `AboutPage`, `ContactPage`, `CollectionPage` or `FAQPage` subtype) that belongs to the site's
 * `WebSite` and names the `Organization` using typed refs carrying their canonical `@id`s. A
 * `FAQPage` lists its questions as `mainEntity`; an entry with an empty question or answer is
 * left out, and with none left the page stays a plain `WebPage`.
 */
export function staticPageJsonLd(
  input: StaticPageJsonLdInput & { readonly mainEntityId: string }
): StaticPageJsonLdBaseNode & {
  readonly mainEntity?: SiteEntityRef;
};
export function staticPageJsonLd(
  input: StaticPageJsonLdInput
): StaticPageJsonLdBaseNode & {
  readonly mainEntity?: readonly FaqQuestionJsonLdNode[];
};
export function staticPageJsonLd(
  input: StaticPageJsonLdInput
): StaticPageJsonLdBaseNode & {
  readonly mainEntity?: readonly FaqQuestionJsonLdNode[] | SiteEntityRef;
} {
  const record = isPlainOrDelegatedRecord(input) ? input : null;
  const rawLocale = record ? ownProp(record, 'locale') : undefined;
  const locale: SupportedSeoLocale = rawLocale === 'en' ? 'en' : 'vi';
  const rawPath = record ? ownProp(record, 'path') : undefined;
  const url = absoluteUrl(typeof rawPath === 'string' ? rawPath : '');
  const rawFaq = record ? ownProp(record, 'faq') : undefined;
  const mainEntity: FaqQuestionJsonLdNode[] = [];
  forEachOwnArrayItem(rawFaq, (entry) => {
    if (!isPlainOrDelegatedRecord(entry)) return;
    const question = cleanJsonLdText(ownProp(entry, 'question'), 300);
    const answer = cleanJsonLdText(ownProp(entry, 'answer'), 1000);
    if (!question || !answer) return;
    appendItem(mainEntity, {
      '@type': 'Question' as const,
      name: question,
      acceptedAnswer: { '@type': 'Answer' as const, text: answer },
    });
    if (mainEntity.length >= 100) return false;
  });
  const rawType = record ? ownProp(record, 'type') : undefined;
  const baseType: StaticPageType =
    typeof rawType === 'string' &&
    VALID_STATIC_PAGE_TYPES.has(rawType as StaticPageType)
      ? (rawType as StaticPageType)
      : 'WebPage';
  const type: StaticPageType =
    baseType === 'FAQPage' && mainEntity.length === 0 ? 'WebPage' : baseType;
  const safeSpeakableSelectors = sanitizeSpeakableSelectors(
    record ? ownProp(record, 'speakableSelectors') : undefined,
    false
  );
  const safeDateModified = resolveProductDateModified(
    record ? ownProp(record, 'dateModified') : undefined,
    undefined
  );
  const safeMainEntityId =
    type !== 'FAQPage'
      ? sanitizeSiteEntityId(
          record ? ownProp(record, 'mainEntityId') : undefined
        )
      : undefined;
  const safeBreadcrumbId = sanitizeSiteEntityId(
    record ? ownProp(record, 'breadcrumbId') : undefined
  );
  return {
    '@context': 'https://schema.org',
    '@type': type,
    '@id': `${url}#webpage`,
    url,
    name: cleanJsonLdText(record ? ownProp(record, 'name') : undefined, 200),
    description: cleanJsonLdText(
      record ? ownProp(record, 'description') : undefined,
      500
    ),
    inLanguage: locale,
    isPartOf: buildRateWebSiteRef(),
    publisher: buildRateOrganizationRef(),
    ...(safeBreadcrumbId ? { breadcrumb: { '@id': safeBreadcrumbId } } : {}),
    ...(safeDateModified ? { dateModified: safeDateModified } : {}),
    ...(type === 'FAQPage'
      ? { mainEntity }
      : safeMainEntityId
        ? { mainEntity: resolveSiteEntityRef(safeMainEntityId) }
        : {}),
    ...(safeSpeakableSelectors.length > 0
      ? {
          speakable: {
            '@type': 'SpeakableSpecification' as const,
            cssSelector: safeSpeakableSelectors,
          },
        }
      : {}),
  };
}

function sanitizeSiteUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const cleaned = raw.replace(CONTROL_CHARS_GLOBAL_RE, '').trim();
  if (
    !cleaned ||
    cleaned.length > 2048 ||
    HAS_WHITESPACE_RE.test(cleaned) ||
    cleaned.includes('\\') ||
    cleaned.includes('..')
  ) {
    return null;
  }
  if (cleaned !== SITE_URL && !cleaned.startsWith(`${SITE_URL}/`)) {
    return null;
  }
  try {
    const parsed = new URL(cleaned);
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== SITE_URL ||
      parsed.username ||
      parsed.password ||
      Boolean(parsed.port)
    ) {
      return null;
    }
    return cleaned;
  } catch {
    return null;
  }
}

export interface BreadcrumbListInputItem {
  readonly name: string;
  readonly item: string;
}

export interface BreadcrumbListNode {
  readonly '@type': 'BreadcrumbList';
  readonly '@id'?: string;
  readonly itemListElement: ReadonlyArray<{
    readonly '@type': 'ListItem';
    readonly position: number;
    readonly name: string;
    readonly item: string;
  }>;
}

/**
 * Build a Schema.org `BreadcrumbList` node with trimmed names and validated
 * `https://rate.vn` URLs (DOS/Rate#2695, #4624). When `canonicalUrl` is
 * supplied, attaches `@id: "<canonical>#breadcrumb"` so the page node can link
 * it via `breadcrumb: { '@id': ... }`. Returns `undefined` when empty.
 */
export function buildBreadcrumbListNode(
  items: readonly BreadcrumbListInputItem[],
  canonicalUrl?: string | null
): BreadcrumbListNode | undefined {
  if (!safeIsArray(items)) return undefined;
  const itemListElement: Array<{
    readonly '@type': 'ListItem';
    readonly position: number;
    readonly name: string;
    readonly item: string;
  }> = [];
  forEachOwnArrayItem(items, (entry) => {
    if (!isPlainOrDelegatedRecord(entry)) return;
    const name = cleanJsonLdText(ownProp(entry, 'name'), 200);
    const item = sanitizeSiteUrl(ownProp(entry, 'item'));
    if (!name || !item) return;
    appendItem(itemListElement, {
      '@type': 'ListItem' as const,
      position: itemListElement.length + 1,
      name,
      item,
    });
    if (itemListElement.length >= 50) return false;
  });
  if (itemListElement.length === 0) return undefined;
  let safeCanonical: string | null = null;
  if (
    typeof canonicalUrl === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(canonicalUrl)
  ) {
    const trimmed = canonicalUrl.replace(CONTROL_CHARS_GLOBAL_RE, '').trim();
    if (trimmed) {
      safeCanonical = sanitizeSiteUrl(
        trimmed.startsWith('/') ? absoluteUrl(trimmed) : trimmed
      );
    }
  }
  return {
    '@type': 'BreadcrumbList',
    ...(safeCanonical ? { '@id': `${safeCanonical}#breadcrumb` } : {}),
    itemListElement,
  };
}

const DEFAULT_DEVELOPERS_SPEAKABLE_SELECTORS = [
  'h1',
  '[data-testid="developers-hero-subtitle"]',
] as const;

/**
 * Build Schema.org `@graph` JSON-LD for `/developers` combining
 * `BreadcrumbList`, `WebPage` (`@id: <canonical>#webpage`, `mainEntity` -> `#webapi`,
 * `SpeakableSpecification`), and `WebAPI` (`@id: <canonical>#webapi`) without
 * nested `@context` (DOS/Rate#2695, #4073, #4785).
 */
export function developersWebApiJsonLd(options: {
  readonly locale: string;
  readonly name: string;
  readonly description: string;
  readonly homeLabel: string;
  readonly developersLabel: string;
  readonly speakableSelectors?: readonly string[] | null;
}) {
  const record = isPlainOrDelegatedRecord(options) ? options : null;
  const rawLocale = record ? ownProp(record, 'locale') : undefined;
  const safeLocale = rawLocale === 'en' ? 'en' : 'vi';
  const rawHomeLabel = record ? ownProp(record, 'homeLabel') : undefined;
  const rawDevelopersLabel = record
    ? ownProp(record, 'developersLabel')
    : undefined;
  const rawSpeakable = record
    ? ownProp(record, 'speakableSelectors')
    : undefined;
  const speakable: SpeakableSpecificationNode = buildSpeakableSpecification(
    rawSpeakable !== undefined && rawSpeakable !== null
      ? (rawSpeakable as readonly string[])
      : DEFAULT_DEVELOPERS_SPEAKABLE_SELECTORS
  ) ?? {
    '@type': 'SpeakableSpecification',
    cssSelector: ['h1'],
  };
  const canonicalUrl = `${SITE_URL}/developers`;
  const webPageId = `${canonicalUrl}#webpage`;
  const webApiId = `${canonicalUrl}#webapi`;
  const safeName = cleanJsonLdText(
    record ? ownProp(record, 'name') : undefined,
    200
  );
  const safeDescription = cleanJsonLdText(
    record ? ownProp(record, 'description') : undefined,
    500
  );
  const breadcrumb = buildBreadcrumbListNode(
    [
      {
        name: typeof rawHomeLabel === 'string' ? rawHomeLabel : '',
        item: SITE_URL,
      },
      {
        name: typeof rawDevelopersLabel === 'string' ? rawDevelopersLabel : '',
        item: canonicalUrl,
      },
    ],
    canonicalUrl
  );
  const webPageNode = {
    '@type': 'WebPage' as const,
    '@id': webPageId,
    url: canonicalUrl,
    name: safeName,
    description: safeDescription,
    inLanguage: safeLocale,
    isPartOf: buildRateWebSiteRef(),
    publisher: buildRateOrganizationRef(),
    ...(breadcrumb?.['@id']
      ? { breadcrumb: { '@id': breadcrumb['@id'] } }
      : {}),
    mainEntity: { '@id': webApiId },
    speakable,
  };
  const webApiNode = {
    '@type': 'WebAPI' as const,
    '@id': webApiId,
    name: safeName,
    description: safeDescription,
    url: RATE_OPENAPI_SPEC_URL,
    documentation: canonicalUrl,
    termsOfService: `${SITE_URL}/privacy-policy`,
    inLanguage: safeLocale,
    provider: buildRateOrganizationRef(),
  };
  const graph: Array<
    BreadcrumbListNode | typeof webPageNode | typeof webApiNode
  > = [];
  if (breadcrumb) appendItem(graph, breadcrumb);
  appendItem(graph, webPageNode);
  appendItem(graph, webApiNode);
  return {
    '@context': 'https://schema.org' as const,
    '@graph': graph,
  };
}

export interface SummaryItemListInputItem {
  readonly name: string;
  readonly url: string;
}

export interface SummaryItemListNode {
  readonly '@type': 'ItemList';
  readonly name: string;
  readonly description?: string;
  readonly numberOfItems: number;
  readonly itemListElement: ReadonlyArray<{
    readonly '@type': 'ListItem';
    readonly position: number;
    readonly name: string;
    readonly url: string;
  }>;
}

/**
 * Build a summary Schema.org `ItemList` node whose item URLs are validated
 * on `https://rate.vn/...` and capped at `maxItems` (default 15)
 * (DOS/Rate#2695).
 */
export function buildSummaryItemListNode(options: {
  readonly name: string;
  readonly description?: string;
  readonly items: readonly SummaryItemListInputItem[];
  readonly maxItems?: number;
}): SummaryItemListNode {
  const record = isPlainOrDelegatedRecord(options) ? options : null;
  const rawMaxItems = record ? ownProp(record, 'maxItems') : undefined;
  const limit =
    typeof rawMaxItems === 'number' &&
    Number.isFinite(rawMaxItems) &&
    rawMaxItems > 0
      ? Math.min(50, Math.floor(normalizeZero(rawMaxItems)))
      : 15;
  const itemListElement: Array<{
    readonly '@type': 'ListItem';
    readonly position: number;
    readonly name: string;
    readonly url: string;
  }> = [];
  const rawItems = record ? ownProp(record, 'items') : undefined;
  forEachOwnArrayItem(rawItems, (entry) => {
    if (!isPlainOrDelegatedRecord(entry)) return;
    const itemName = cleanJsonLdText(ownProp(entry, 'name'), 200);
    const itemUrl = sanitizeSiteUrl(ownProp(entry, 'url'));
    if (!itemName || !itemUrl) return;
    appendItem(itemListElement, {
      '@type': 'ListItem' as const,
      position: itemListElement.length + 1,
      name: itemName,
      url: itemUrl,
    });
    if (itemListElement.length >= limit) return false;
  });
  const rawDescription = record ? ownProp(record, 'description') : undefined;
  const cleanDescription =
    typeof rawDescription === 'string'
      ? cleanJsonLdText(rawDescription, 500)
      : '';
  return {
    '@type': 'ItemList',
    name: cleanJsonLdText(record ? ownProp(record, 'name') : undefined, 200),
    ...(cleanDescription ? { description: cleanDescription } : {}),
    numberOfItems: itemListElement.length,
    itemListElement,
  };
}

/**
 * Validate and normalize an external `http:`/`https:` URL for JSON-LD fields
 * such as `OnlineStore.sameAs` (DOS/Rate#2714). Rejects non-strings,
 * embedded credentials, non-HTTP schemes, localhost, and private/link-local IPs.
 */
export function safeExternalHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return null;
  const clean = raw.replace(CONTROL_CHARS_GLOBAL_RE, ' ').trim();
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const host = parsed.hostname.toLowerCase().replace(TRAILING_DOTS_RE, '');
    if (
      !host ||
      host === 'localhost' ||
      host === 'localhost.localdomain' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local') ||
      host.endsWith('.localdomain') ||
      host.endsWith('.internal') ||
      host.endsWith('.localhost') ||
      host.endsWith('.lan') ||
      host.endsWith('.home.arpa') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      PRIVATE_172_HOST_RE.test(host) ||
      host.startsWith('[') ||
      !host.includes('.')
    ) {
      return null;
    }
    return truncateCodePoints(parsed.toString(), 500);
  } catch {
    return null;
  }
}

const MAX_MERCHANT_LISTING_JSONLD_ITEMS = 15;
const UNSAFE_LISTING_HREF_CHARS_RE = /[<>"'`\\]/;

function isUnsafeListingPathSegment(rawSegment: string): boolean {
  const lower = rawSegment.toLowerCase();
  if (
    lower === '.' ||
    lower === '..' ||
    lower === '%2e' ||
    lower === '%2e%2e' ||
    lower === '.%2e' ||
    lower === '%2e.' ||
    UNSAFE_KEYS.has(lower)
  ) {
    return true;
  }
  try {
    const decoded = decodeURIComponent(rawSegment).toLowerCase();
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      HAS_CONTROL_CHAR_RE.test(decoded) ||
      UNSAFE_KEYS.has(decoded)
    ) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

function sanitizeMerchantListingCanonicalUrl(
  rawUrl: unknown,
  merchantCanonicalUrl: string
): string | null {
  if (typeof rawUrl !== 'string') return null;
  if (
    rawUrl.length === 0 ||
    rawUrl.length > 2048 ||
    HAS_LONE_SURROGATE_RE.test(rawUrl) ||
    HAS_CONTROL_CHAR_RE.test(rawUrl)
  ) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (
    trimmed.length <= 1 ||
    HAS_WHITESPACE_RE.test(trimmed) ||
    UNSAFE_LISTING_HREF_CHARS_RE.test(trimmed) ||
    trimmed.startsWith('//') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('..') ||
    DOT_DOT_SEGMENT_RE.test(trimmed)
  ) {
    return null;
  }
  const isSiteAbsolute = trimmed.startsWith(`${SITE_URL}/`);
  const isRootRelative = trimmed.startsWith('/');
  if (!isSiteAbsolute && !isRootRelative) {
    return null;
  }
  const rawPath = isSiteAbsolute ? trimmed.slice(SITE_URL.length) : trimmed;
  const rawSegments = rawPath.split('/').filter(Boolean);
  if (rawSegments.length === 0) return null;
  for (let i = 0; i < rawSegments.length; i += 1) {
    if (isUnsafeListingPathSegment(rawSegments[i]!)) {
      return null;
    }
  }
  try {
    const parsed = isSiteAbsolute
      ? new URL(trimmed)
      : new URL(trimmed, SITE_URL);
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== SITE_URL ||
      parsed.username ||
      parsed.password ||
      Boolean(parsed.port) ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    const parsedSegments = parsed.pathname.split('/').filter(Boolean);
    if (parsedSegments.length === 0) return null;
    for (let i = 0; i < parsedSegments.length; i += 1) {
      if (isUnsafeListingPathSegment(parsedSegments[i]!)) {
        return null;
      }
    }
    const normalized = sanitizeSiteUrl(
      normalizeCanonicalSiteUrl(parsed.pathname)
    );
    if (
      !normalized ||
      normalized === SITE_URL ||
      normalized === `${SITE_URL}/merchants` ||
      normalized === merchantCanonicalUrl ||
      !normalized.startsWith(`${SITE_URL}/`) ||
      normalized.includes('..')
    ) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

export interface MerchantListingsItemListJsonLdNode extends SummaryItemListNode {
  readonly '@id': string;
  readonly about: { readonly '@id': string };
  readonly isPartOf: { readonly '@id': string };
}

const DEFAULT_MERCHANT_DETAIL_SPEAKABLE_SELECTORS = [
  'h1',
  '[data-testid="merchant-review-summary"]',
  '[data-testid="merchant-trust-label"]',
] as const;

export interface MerchantDetailJsonLdInput {
  readonly id: string;
  readonly locale?: string | null;
  readonly name: string;
  readonly description?: string | null;
  readonly externalUrl?: string | null;
  readonly logoUrl?: string | null;
  readonly imageUrl?: string | null;
  readonly homeLabel: string;
  readonly merchantsLabel: string;
  readonly ratingStar?: number | null;
  readonly totalReviews?: number | null;
  readonly recentReviews?: readonly JsonLdReviewInput[] | null;
  readonly reviews?: readonly JsonLdReviewInput[] | null;
  readonly listings?: readonly SummaryItemListInputItem[] | null;
  readonly speakableSelectors?: readonly string[] | null;
}

/**
 * Build Schema.org `@graph` JSON-LD for a merchant profile page combining
 * `BreadcrumbList`, `ProfilePage` (`@id: <canonical>#webpage`, `inLanguage`,
 * `isPartOf` -> `#website`, `publisher` -> `#organization`, `mainEntity` -> `#store`,
 * `SpeakableSpecification`), hardened `OnlineStore` (`@id: <canonical>#store`),
 * and an optional `#1059` summary `ItemList` (`@id: <canonical>#listings`)
 * linking up to 15 canonical internal product URLs
 * (DOS/Rate#2714, #2989, #3763, #4118, #4126, #4785).
 */
export function buildMerchantDetailJsonLd(input: MerchantDetailJsonLdInput) {
  const record = isPlainOrDelegatedRecord(input) ? input : null;
  const rawLocale = record ? ownProp(record, 'locale') : undefined;
  const safeLocale: SupportedSeoLocale = rawLocale === 'en' ? 'en' : 'vi';
  const rawIdVal = record ? ownProp(record, 'id') : undefined;
  const rawId =
    typeof rawIdVal === 'string'
      ? truncateCodePoints(
          sanitizeLoneSurrogates(rawIdVal)
            .replace(CONTROL_CHARS_GLOBAL_RE, '')
            .trim(),
          256
        )
      : '';
  const hasSafeId =
    rawId.length > 0 &&
    rawId !== '.' &&
    rawId !== '..' &&
    !UNSAFE_KEYS.has(rawId.toLowerCase());
  const canonicalUrl = hasSafeId
    ? absoluteUrl(`/merchants/${encodeURIComponent(rawId)}`)
    : absoluteUrl('/merchants');
  const safeName = cleanJsonLdText(
    record ? ownProp(record, 'name') : undefined,
    200
  );
  const safeDescription = cleanJsonLdText(
    record ? ownProp(record, 'description') : undefined,
    500
  );
  const safeSameAs = safeExternalHttpUrl(
    record ? ownProp(record, 'externalUrl') : undefined
  );
  const rawLogoUrl = record ? ownProp(record, 'logoUrl') : undefined;
  const rawImageUrl = record ? ownProp(record, 'imageUrl') : undefined;
  const safeLogo = sanitizeStrictExternalUrl(rawLogoUrl, {
    requireHttps: true,
    rejectRateSelf: false,
  });
  const safeImage = sanitizeStrictExternalUrl(rawImageUrl, {
    requireHttps: true,
    rejectRateSelf: false,
  });
  const imageUrlAbsent =
    rawImageUrl === undefined ||
    rawImageUrl === null ||
    (typeof rawImageUrl === 'string' && rawImageUrl.trim() === '');
  const resolvedImage = safeImage ?? (imageUrlAbsent ? safeLogo : null);
  const rawRatingStar = record ? ownProp(record, 'ratingStar') : undefined;
  const rawTotalReviews = record ? ownProp(record, 'totalReviews') : undefined;
  const aggregateRating = buildAggregateRatingJsonLd(
    rawRatingStar,
    rawTotalReviews
  );
  const rawReviews = record
    ? (ownProp(record, 'recentReviews') ?? ownProp(record, 'reviews'))
    : undefined;
  const safeReviews = safeIsArray(rawReviews)
    ? buildVerifiedReviewJsonLdNodes(
        rawReviews as readonly JsonLdReviewInput[],
        3
      )
    : [];

  const homeLabelVal = record ? ownProp(record, 'homeLabel') : undefined;
  const merchantsLabelVal = record
    ? ownProp(record, 'merchantsLabel')
    : undefined;
  const breadcrumb = buildBreadcrumbListNode(
    [
      {
        name: typeof homeLabelVal === 'string' ? homeLabelVal : '',
        item: SITE_URL,
      },
      {
        name: typeof merchantsLabelVal === 'string' ? merchantsLabelVal : '',
        item: absoluteUrl('/merchants'),
      },
      { name: safeName, item: canonicalUrl },
    ],
    canonicalUrl
  );

  const rawSpeakable = record
    ? ownProp(record, 'speakableSelectors')
    : undefined;
  const speakable: SpeakableSpecificationNode = buildSpeakableSpecification(
    rawSpeakable !== undefined && rawSpeakable !== null
      ? (rawSpeakable as readonly string[])
      : DEFAULT_MERCHANT_DETAIL_SPEAKABLE_SELECTORS
  ) ?? {
    '@type': 'SpeakableSpecification',
    cssSelector: ['h1'],
  };

  const webPageId = `${canonicalUrl}#webpage`;
  const storeId = `${canonicalUrl}#store`;
  const profilePageNode = {
    '@type': 'ProfilePage' as const,
    '@id': webPageId,
    url: canonicalUrl,
    name: safeName,
    ...(safeDescription ? { description: safeDescription } : {}),
    inLanguage: safeLocale,
    isPartOf: buildRateWebSiteRef(),
    publisher: buildRateOrganizationRef(),
    ...(breadcrumb?.['@id']
      ? { breadcrumb: { '@id': breadcrumb['@id'] } }
      : {}),
    mainEntity: { '@id': storeId },
    speakable,
  };

  const onlineStoreNode = {
    '@type': 'OnlineStore' as const,
    '@id': storeId,
    name: safeName,
    url: canonicalUrl,
    areaServed: 'VN' as const,
    ...(safeDescription ? { description: safeDescription } : {}),
    ...(safeLogo ? { logo: safeLogo } : {}),
    ...(resolvedImage ? { image: resolvedImage } : {}),
    ...(safeSameAs ? { sameAs: [safeSameAs] } : {}),
    ...(aggregateRating ? { aggregateRating } : {}),
    ...(safeReviews.length > 0 ? { review: safeReviews } : {}),
  };

  const rawListings = record ? ownProp(record, 'listings') : undefined;
  const summaryItems: SummaryItemListInputItem[] = [];
  const seenListingUrls = new Set<string>();
  let inspectedListings = 0;
  forEachOwnArrayItem(rawListings, (rawListing) => {
    inspectedListings += 1;
    if (isPlainOrDelegatedRecord(rawListing)) {
      const listingUrl = sanitizeMerchantListingCanonicalUrl(
        ownProp(rawListing, 'url'),
        canonicalUrl
      );
      const listingName = cleanJsonLdText(ownProp(rawListing, 'name'), 200);
      if (listingUrl && listingName && !seenListingUrls.has(listingUrl)) {
        seenListingUrls.add(listingUrl);
        appendItem(summaryItems, { name: listingName, url: listingUrl });
      }
    }
    if (
      summaryItems.length >= MAX_MERCHANT_LISTING_JSONLD_ITEMS ||
      inspectedListings >= 200
    ) {
      return false;
    }
  });

  let listingsItemListNode: MerchantListingsItemListJsonLdNode | undefined;
  if (summaryItems.length > 0) {
    const listingsListName = safeName
      ? safeLocale === 'vi'
        ? `Sản phẩm tại ${safeName}`
        : `${safeName} listings`
      : safeLocale === 'vi'
        ? 'Danh sách sản phẩm'
        : 'Merchant listings';
    const summaryList = buildSummaryItemListNode({
      name: listingsListName,
      items: summaryItems,
      maxItems: MAX_MERCHANT_LISTING_JSONLD_ITEMS,
    });
    if (summaryList.itemListElement.length > 0) {
      listingsItemListNode = {
        '@id': `${canonicalUrl}#listings`,
        ...summaryList,
        about: { '@id': storeId },
        isPartOf: { '@id': webPageId },
      };
    }
  }

  const graph: Array<
    | BreadcrumbListNode
    | typeof profilePageNode
    | typeof onlineStoreNode
    | MerchantListingsItemListJsonLdNode
  > = [];
  if (breadcrumb) appendItem(graph, breadcrumb);
  appendItem(graph, profilePageNode);
  appendItem(graph, onlineStoreNode);
  if (listingsItemListNode) appendItem(graph, listingsItemListNode);
  return {
    '@context': 'https://schema.org' as const,
    '@graph': graph,
  };
}

const PRODUCT_DETAIL_DATE_MIN_MS = Date.UTC(2020, 0, 1);
const PRODUCT_DETAIL_DATE_FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;
const OFFER_PRICE_VALID_WINDOW_DAYS = 30;
const OFFER_PRICE_VALID_WINDOW_MS =
  OFFER_PRICE_VALID_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const OFFER_PRICE_VALID_MAX_LEAD_MS = 366 * 24 * 60 * 60 * 1000;
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}(?:$|[T\s])/;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_SPEAKABLE_SELECTOR_RE = /^[a-zA-Z0-9_.\-#[\]="'\s,:-]+$/;
const SPEAKABLE_TYPE_TOKEN_RE = /^[a-zA-Z][a-zA-Z0-9-]*/;
const SPEAKABLE_CLASS_OR_ID_TOKEN_RE =
  /^[.#](?:[a-zA-Z_]|-[a-zA-Z_])[a-zA-Z0-9_-]*/;
const SPEAKABLE_ATTR_TOKEN_RE =
  /^\[[a-zA-Z_][a-zA-Z0-9_-]*(?:=(?:"[^"[\]]*"|'[^'[\]]*'|[a-zA-Z0-9_-]+))?\]/;
const MAX_SPEAKABLE_SELECTORS = 8;
const MAX_SAME_AS_URLS = 8;

const UUID_IDENTIFIER_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRODUCT_SKU_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{1,99}$/;
const PRODUCT_MPN_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{2,63}$/;
const PRODUCT_MODEL_MPN_UPPER_RE = /^[A-Z0-9][A-Z0-9._/-]{3,63}$/;
const PRODUCT_MPN_UNIT_ONLY_RE =
  /^\d+(?:gb|tb|mb|kb|hz|khz|mhz|ghz|mah|wh|w|kw|hp|btu|inch|in|mm|cm|m|kg|g|ml|l|mp|px|fps|nm|v|a)$/i;
const PRODUCT_MPN_GENERIC_TECH_RE =
  /^(?:[2-6]g|wifi\d*[a-z]?|bt\d(?:\.\d)?|usb[0-9a-z.-]*|hdmi\d(?:\.\d)?|ip\d{2}|v\d+(?:\.\d+)?|gen\d+|pro\d*|max\d*|ultra\d*|plus\d*|lite\d*|mini\d*|air\d*)$/i;
const PLACEHOLDER_PRODUCT_IDS: ReadonlySet<string> = new Set([
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  'unknown',
  'tbd',
  'todo',
  'pending',
  'default',
  'generic',
  'other',
  'misc',
  'test',
  'sample',
  'example',
  'dummy',
  'placeholder',
  'untitled',
  'khong-ro',
  'chua-co',
  'dang-cap-nhat',
]);

function parseSafeProductDateMs(raw: unknown): number | null {
  let ms = Number.NaN;
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
      return null;
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64 || !ISO_DATE_PREFIX_RE.test(trimmed)) {
      return null;
    }
    ms = Date.parse(trimmed);
  } else if (raw !== null && typeof raw === 'object') {
    try {
      if (Object.prototype.toString.call(raw) !== '[object Date]') return null;
      ms = Date.prototype.getTime.call(raw);
    } catch {
      return null;
    }
  } else {
    return null;
  }
  if (!Number.isFinite(ms)) return null;
  if (ms < PRODUCT_DETAIL_DATE_MIN_MS) return null;
  if (ms > Date.now() + PRODUCT_DETAIL_DATE_FUTURE_TOLERANCE_MS) return null;
  return ms;
}

/**
 * Derive a deterministic UTC `YYYY-MM-DD` `priceValidUntil` date from verifiable
 * offer or product freshness timestamps (`newestTimestamp + 30 days`).
 * Returns `undefined` when no valid timestamp is available or when the computed
 * validity window has already expired (`< today UTC`), so ISR pages never emit
 * past validity dates or suffer wall-clock cache churn (DOS/Rate#3748).
 */
export function computeOfferPriceValidUntil(
  timestampCandidates: unknown,
  nowMs: number = Date.now()
): string | undefined {
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  let newestMs: number | null = null;
  if (safeIsArray(timestampCandidates)) {
    let inspected = 0;
    forEachOwnArrayItem(timestampCandidates, (candidate) => {
      inspected += 1;
      const ms = parseSafeProductDateMs(candidate);
      if (ms !== null && (newestMs === null || ms > newestMs)) {
        newestMs = ms;
      }
      if (inspected >= 64) return false;
    });
  } else {
    newestMs = parseSafeProductDateMs(timestampCandidates);
  }
  if (newestMs === null) return undefined;
  const validUntilDate = new Date(newestMs + OFFER_PRICE_VALID_WINDOW_MS)
    .toISOString()
    .slice(0, 10);
  const todayUtc = new Date(safeNowMs).toISOString().slice(0, 10);
  if (validUntilDate < todayUtc) return undefined;
  return validUntilDate;
}

function sanitizePriceValidUntilDate(
  raw: unknown,
  nowMs: number = Date.now()
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!ISO_DATE_ONLY_RE.test(trimmed)) return undefined;
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const ms = Date.parse(`${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return undefined;
  if (ms < PRODUCT_DETAIL_DATE_MIN_MS) return undefined;
  if (ms > safeNowMs + OFFER_PRICE_VALID_MAX_LEAD_MS) return undefined;
  // Reject non-existent calendar dates like 2026-02-31 that JS Date rolls over.
  if (new Date(ms).toISOString().slice(0, 10) !== trimmed) return undefined;
  const todayUtc = new Date(safeNowMs).toISOString().slice(0, 10);
  if (trimmed < todayUtc) return undefined;
  return trimmed;
}

function sanitizeProductSku(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length < 2 ||
    trimmed.length > 100 ||
    !PRODUCT_SKU_TOKEN_RE.test(trimmed) ||
    trimmed.includes('://') ||
    UUID_IDENTIFIER_RE.test(trimmed) ||
    ALL_ZEROS_RE.test(trimmed) ||
    !/[A-Za-z]/.test(trimmed)
  ) {
    return undefined;
  }
  if (PLACEHOLDER_PRODUCT_IDS.has(trimmed.toLowerCase())) {
    return undefined;
  }
  return trimmed;
}

function sanitizeProductMpn(
  raw: unknown,
  requireStrictModelCode = false
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length < (requireStrictModelCode ? 4 : 3) ||
    trimmed.length > 64 ||
    !PRODUCT_MPN_TOKEN_RE.test(trimmed) ||
    trimmed.includes('://') ||
    UUID_IDENTIFIER_RE.test(trimmed) ||
    !/[A-Za-z]/.test(trimmed) ||
    !/\d/.test(trimmed) ||
    PRODUCT_MPN_UNIT_ONLY_RE.test(trimmed) ||
    PRODUCT_MPN_GENERIC_TECH_RE.test(trimmed)
  ) {
    return undefined;
  }
  if (PLACEHOLDER_PRODUCT_IDS.has(trimmed.toLowerCase())) {
    return undefined;
  }
  if (requireStrictModelCode) {
    // Only infer MPN from a generic `model` field when it is genuinely a
    // compact uppercase manufacturer part code (e.g. SM-S928B, JC-09IU36,
    // A3296, MYWY3VN/A), never lowercase slugs or marketing names like
    // "iphone-16-pro-max" or "iPhone-16".
    if (!PRODUCT_MODEL_MPN_UPPER_RE.test(trimmed)) {
      return undefined;
    }
  }
  return trimmed;
}

const GTIN_PROPERTY_KEYS = ['gtin8', 'gtin12', 'gtin13', 'gtin14'] as const;
export type ProductGtinPropertyKey = (typeof GTIN_PROPERTY_KEYS)[number];

const GTIN_IDENTIFIER_TYPE_SET: ReadonlySet<string> = new Set([
  'ean13',
  'ean8',
  'upc_a',
  'gtin14',
  'jan',
]);

const ORIGIN_PROVENANCE_PRIORITY: Readonly<Record<string, number>> = {
  brand_official: 5,
  regulatory_registry: 4,
  authorized_distributor: 3,
  community_verified: 2,
  open_catalog: 1,
};

const AUTHORITATIVE_ORIGIN_PROVENANCES: ReadonlySet<string> = new Set([
  'brand_official',
  'regulatory_registry',
]);

const GTIN_PURE_DIGITS_RE = /^[0-9]+$/;
const GTIN_DIGITS_AND_SEPARATORS_RE = /^[0-9][0-9\s-]{0,63}$/;
const GTIN_IMEI_PREFIX_RE = /^(?:IMEISV|IMEI)\s*[:#-]?\s*/i;
const STRICT_ISO2_COUNTRY_RE = /^[A-Z]{2}$/;
const INVALID_COUNTRY_NAMES: ReadonlySet<string> = new Set([
  'zz',
  'unknown',
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  'tbd',
  'other',
  'khong ro',
  'chua ro',
  '-',
]);

export interface CountryOfOriginJsonLdNode {
  readonly '@type': 'Country';
  readonly name: string;
}

/**
 * Validate a retail GTIN/EAN/UPC string with GS1 Mod-10 checksum verification.
 * Accepts ONLY digits-only (optional spaces/hyphens) 8, 12, 13, or 14 digit
 * codes. Strictly rejects 15/16-digit IMEI/IMEISV, serial numbers, and bad
 * checksums (DOS/Rate#4504).
 */
export function validateGtinMod10(raw: unknown): {
  readonly key: ProductGtinPropertyKey;
  readonly value: string;
} | null {
  if (typeof raw !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || GTIN_IMEI_PREFIX_RE.test(trimmed)) {
    return null;
  }
  if (!GTIN_DIGITS_AND_SEPARATORS_RE.test(trimmed)) {
    return null;
  }
  const digits = trimmed.replace(/[\s-]+/g, '');
  if (!GTIN_PURE_DIGITS_RE.test(digits)) return null;
  if (digits.length === 15 || digits.length === 16) return null;

  let key: ProductGtinPropertyKey;
  if (digits.length === 8) key = 'gtin8';
  else if (digits.length === 12) key = 'gtin12';
  else if (digits.length === 13) key = 'gtin13';
  else if (digits.length === 14) key = 'gtin14';
  else return null;

  const body = digits.slice(0, -1);
  let sum = 0;
  for (let i = body.length - 1, pos = 1; i >= 0; i -= 1, pos += 1) {
    const digit = body.charCodeAt(i) - 48;
    sum += pos % 2 === 1 ? digit * 3 : digit;
  }
  const expectedCheck = (10 - (sum % 10)) % 10;
  const actualCheck = digits.charCodeAt(digits.length - 1) - 48;
  if (expectedCheck !== actualCheck) return null;

  return { key, value: digits };
}

function sanitizeCountryOfOriginName(raw: unknown): string | undefined {
  const cleaned = cleanJsonLdText(raw, 64);
  if (!cleaned || cleaned.length < 2) return undefined;
  const lower = cleaned.toLowerCase();
  if (INVALID_COUNTRY_NAMES.has(lower) || PLACEHOLDER_PRODUCT_IDS.has(lower)) {
    return undefined;
  }
  if (/^\d+$/.test(cleaned) || cleaned.includes('://')) {
    return undefined;
  }
  return cleaned;
}

export function sanitizeCountryOfOriginNode(
  raw: unknown
): CountryOfOriginJsonLdNode | undefined {
  if (!isPlainOrDelegatedRecord(raw)) return undefined;
  if (ownProp(raw, '@type') !== 'Country') return undefined;
  const name = sanitizeCountryOfOriginName(ownProp(raw, 'name'));
  if (!name) return undefined;
  return {
    '@type': 'Country',
    name,
  };
}

export interface ProductOriginJsonLdInput {
  readonly identifiers?: readonly {
    readonly identifierType?: string | null;
    readonly identifierValue?: string | null;
    readonly normalizedValue?: string | null;
    readonly provenance?: string | null;
    readonly masterProductId?: string | null;
    readonly countryOfOrigin?: string | null;
  }[];
  readonly originProfile?: {
    readonly originStatus?: string | null;
    readonly countryOfOrigin?: string | null;
    readonly provenance?: string | null;
  } | null;
  readonly canonicalOrigin?: {
    readonly status?: string | null;
    readonly countryOfOrigin?: string | null;
  } | null;
}

export interface ProductOriginJsonLdFields {
  readonly gtin8?: string;
  readonly gtin12?: string;
  readonly gtin13?: string;
  readonly gtin14?: string;
  readonly mpn?: string;
  readonly countryOfOrigin?: CountryOfOriginJsonLdNode;
}

function provenanceRank(raw: unknown): number {
  if (typeof raw !== 'string') return 1;
  return Object.hasOwn(ORIGIN_PROVENANCE_PRIORITY, raw)
    ? ORIGIN_PROVENANCE_PRIORITY[raw]!
    : 1;
}

/**
 * Resolve validated Mod-10 GTIN (`gtin8`/`12`/`13`/`14`), `brand_mpn` fallback
 * for `mpn`, and fail-closed `countryOfOrigin` (`{ "@type": "Country", name }`)
 * from a product origin profile (DOS/Rate#4504).
 *
 * Fail-closed invariants:
 * - Never emits `countryOfOrigin` on `conflicted` or `unknown` origin states.
 * - Never falls back to `gs1PrefixCountry` (barcode registrant country).
 * - Never emits IMEI, serial numbers, or failed Mod-10 GTINs.
 */
export function resolveProductOriginJsonLd(
  input: ProductOriginJsonLdInput | null | undefined,
  options?: { readonly masterProductId?: string | null }
): ProductOriginJsonLdFields {
  if (!isPlainOrDelegatedRecord(input)) return {};
  const targetMasterId =
    isPlainOrDelegatedRecord(options) &&
    typeof ownProp(options, 'masterProductId') === 'string'
      ? (ownProp(options, 'masterProductId') as string).trim().toLowerCase()
      : '';

  const rankedIds: Array<{
    readonly identifierType: string;
    readonly identifierValue: string;
    readonly normalizedValue: string;
    readonly provenance: string;
    readonly rank: number;
    readonly masterProductId: string;
    readonly countryOfOrigin: string | undefined;
    readonly index: number;
  }> = [];

  let scanned = 0;
  forEachOwnArrayItem(ownProp(input, 'identifiers'), (rawItem) => {
    scanned += 1;
    if (isPlainOrDelegatedRecord(rawItem)) {
      const rawType = ownProp(rawItem, 'identifierType');
      const identifierType = typeof rawType === 'string' ? rawType.trim() : '';
      const rawValue = ownProp(rawItem, 'identifierValue');
      const identifierValue = typeof rawValue === 'string' ? rawValue : '';
      const rawNormalized = ownProp(rawItem, 'normalizedValue');
      const normalizedValue =
        typeof rawNormalized === 'string' ? rawNormalized : '';
      const rawProv = ownProp(rawItem, 'provenance');
      const provenance =
        typeof rawProv === 'string' ? rawProv.trim() : 'open_catalog';
      const rawMaster = ownProp(rawItem, 'masterProductId');
      const masterProductId =
        typeof rawMaster === 'string' ? rawMaster.trim().toLowerCase() : '';
      const countryOfOrigin = sanitizeCountryOfOriginName(
        ownProp(rawItem, 'countryOfOrigin')
      );
      if (identifierType) {
        appendItem(rankedIds, {
          identifierType,
          identifierValue,
          normalizedValue,
          provenance,
          rank: provenanceRank(provenance),
          masterProductId,
          countryOfOrigin,
          index: scanned,
        });
      }
    }
    if (scanned >= 100) return false;
  });

  rankedIds.sort((a, b) => b.rank - a.rank || a.index - b.index);

  const scopedIds = targetMasterId
    ? rankedIds.filter((item) => item.masterProductId === targetMasterId)
    : rankedIds;

  let resolvedGtin: {
    readonly key: ProductGtinPropertyKey;
    readonly value: string;
  } | null = null;
  let resolvedBrandMpn: string | undefined;

  for (let i = 0; i < scopedIds.length; i += 1) {
    const item = scopedIds[i]!;
    if (!resolvedGtin && GTIN_IDENTIFIER_TYPE_SET.has(item.identifierType)) {
      const valid =
        validateGtinMod10(item.normalizedValue) ??
        validateGtinMod10(item.identifierValue);
      if (valid) {
        resolvedGtin = valid;
      }
    }
    if (!resolvedBrandMpn && item.identifierType === 'brand_mpn') {
      resolvedBrandMpn =
        sanitizeProductMpn(item.identifierValue) ??
        sanitizeProductMpn(item.normalizedValue);
    }
    if (resolvedGtin && resolvedBrandMpn) break;
  }

  let countryName: string | undefined;
  const hasExplicitCanonical =
    Object.hasOwn(input, 'canonicalOrigin') &&
    ownProp(input, 'canonicalOrigin') !== undefined;

  if (hasExplicitCanonical) {
    const canonical = ownProp(input, 'canonicalOrigin');
    if (
      isPlainOrDelegatedRecord(canonical) &&
      ownProp(canonical, 'status') === 'resolved'
    ) {
      countryName = sanitizeCountryOfOriginName(
        ownProp(canonical, 'countryOfOrigin')
      );
    }
  } else {
    const idsWithOrigin = rankedIds.filter(
      (item) => item.countryOfOrigin !== undefined
    );
    const authoritative = idsWithOrigin.find((item) =>
      AUTHORITATIVE_ORIGIN_PROVENANCES.has(item.provenance)
    );
    if (authoritative?.countryOfOrigin) {
      countryName = authoritative.countryOfOrigin;
    } else {
      const topId = idsWithOrigin[0];
      const rawStandalone = ownProp(input, 'originProfile');
      const standalone = isPlainOrDelegatedRecord(rawStandalone)
        ? rawStandalone
        : null;
      const standaloneProv = standalone
        ? typeof ownProp(standalone, 'provenance') === 'string'
          ? (ownProp(standalone, 'provenance') as string).trim()
          : 'open_catalog'
        : 'open_catalog';
      const standaloneDominates =
        standalone !== null &&
        (!topId || provenanceRank(standaloneProv) >= topId.rank);

      if (standalone && standaloneDominates) {
        const status = ownProp(standalone, 'originStatus');
        if (status === 'resolved') {
          const rawIso = ownProp(standalone, 'countryOfOrigin');
          if (
            typeof rawIso === 'string' &&
            STRICT_ISO2_COUNTRY_RE.test(rawIso) &&
            rawIso !== 'ZZ'
          ) {
            countryName = rawIso;
          }
        } else if (status === 'conflicted') {
          // Fail-closed: never fall through to equal- or lower-trust identifiers.
          countryName = undefined;
        } else if (topId?.countryOfOrigin) {
          countryName = topId.countryOfOrigin;
        }
      } else if (topId?.countryOfOrigin) {
        countryName = topId.countryOfOrigin;
      }
    }
  }

  return {
    ...(resolvedGtin ? { [resolvedGtin.key]: resolvedGtin.value } : {}),
    ...(resolvedBrandMpn ? { mpn: resolvedBrandMpn } : {}),
    ...(countryName
      ? {
          countryOfOrigin: {
            '@type': 'Country' as const,
            name: countryName,
          },
        }
      : {}),
  };
}

export interface ProductJsonLdIdentifiersInput {
  readonly entityType?: string | null;
  readonly slug?: string | null;
  readonly modelKey?: string | null;
  readonly model?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly specifications?: Readonly<Record<string, unknown>> | null;
  readonly originProfile?: ProductOriginJsonLdInput | null;
  readonly masterProductId?: string | null;
}

export interface ProductJsonLdIdentifiers {
  readonly sku?: string;
  readonly mpn?: string;
  readonly gtin8?: string;
  readonly gtin12?: string;
  readonly gtin13?: string;
  readonly gtin14?: string;
  readonly countryOfOrigin?: CountryOfOriginJsonLdNode;
}

/**
 * Resolve verifiable `sku`, `mpn`, validated Mod-10 `gtin*`, and fail-closed
 * `countryOfOrigin` identifiers for Schema.org `Product` JSON-LD strictly for
 * `entity_type === 'product'` (DOS/Rate#3748, #4504).
 * Never emits placeholder, UUID, or fabricated identifiers, and never emits
 * retail identifiers for places, services, or organizations.
 */
export function resolveProductJsonLdIdentifiers(
  input: ProductJsonLdIdentifiersInput
): ProductJsonLdIdentifiers {
  if (!isPlainOrDelegatedRecord(input)) return {};
  if (ownProp(input, 'entityType') !== 'product') return {};

  const rawMetadata = ownProp(input, 'metadata');
  const metadata = isPlainOrDelegatedRecord(rawMetadata) ? rawMetadata : null;
  const rawSpecs = ownProp(input, 'specifications');
  const specs = isPlainOrDelegatedRecord(rawSpecs) ? rawSpecs : null;
  const rawCustomFields = specs ? ownProp(specs, 'custom_fields') : undefined;
  const customFields = isPlainOrDelegatedRecord(rawCustomFields)
    ? rawCustomFields
    : null;

  const rawModelKey = ownProp(input, 'modelKey');
  const safeModelKeyFallback =
    typeof rawModelKey === 'string' && !rawModelKey.includes(':')
      ? sanitizeProductSku(rawModelKey)
      : undefined;

  const sku =
    sanitizeProductSku(metadata ? ownProp(metadata, 'sku') : undefined) ??
    sanitizeProductSku(
      customFields ? ownProp(customFields, 'sku') : undefined
    ) ??
    sanitizeProductSku(ownProp(input, 'slug')) ??
    safeModelKeyFallback;

  const rawOriginProfile = ownProp(input, 'originProfile');
  const rawMasterProductId = ownProp(input, 'masterProductId');
  const originFields = isPlainOrDelegatedRecord(rawOriginProfile)
    ? resolveProductOriginJsonLd(
        rawOriginProfile as ProductOriginJsonLdInput,
        typeof rawMasterProductId === 'string'
          ? { masterProductId: rawMasterProductId }
          : undefined
      )
    : {};

  const mpn =
    sanitizeProductMpn(metadata ? ownProp(metadata, 'mpn') : undefined) ??
    sanitizeProductMpn(
      metadata ? ownProp(metadata, 'model_number') : undefined
    ) ??
    sanitizeProductMpn(
      metadata ? ownProp(metadata, 'part_number') : undefined
    ) ??
    sanitizeProductMpn(
      customFields ? ownProp(customFields, 'mpn') : undefined
    ) ??
    sanitizeProductMpn(
      customFields ? ownProp(customFields, 'model_number') : undefined
    ) ??
    sanitizeProductMpn(
      customFields ? ownProp(customFields, 'part_number') : undefined
    ) ??
    sanitizeProductMpn(ownProp(input, 'model'), true) ??
    originFields.mpn;

  return {
    ...(sku ? { sku } : {}),
    ...(mpn ? { mpn } : {}),
    ...(originFields.gtin8 ? { gtin8: originFields.gtin8 } : {}),
    ...(originFields.gtin12 ? { gtin12: originFields.gtin12 } : {}),
    ...(originFields.gtin13 ? { gtin13: originFields.gtin13 } : {}),
    ...(originFields.gtin14 ? { gtin14: originFields.gtin14 } : {}),
    ...(originFields.countryOfOrigin
      ? { countryOfOrigin: originFields.countryOfOrigin }
      : {}),
  };
}

export interface CompareVersusWebPageNode {
  readonly '@type': 'WebPage';
  readonly '@id': string;
  readonly url: string;
  readonly name: string;
  readonly description?: string;
  readonly inLanguage: SupportedSeoLocale;
  readonly isPartOf: RateWebSiteRef;
  readonly publisher: RateOrganizationRef;
  readonly breadcrumb: { readonly '@id': string };
  readonly mainEntity?: SiteEntityRef;
  readonly dateModified?: string;
  readonly speakable?: SpeakableSpecificationNode;
}

/**
 * Build a Schema.org `WebPage` node for `/compare/[versus]` `@graph`, linking
 * the comparison page to the site `WebSite`, `Organization`, `BreadcrumbList`
 * (`#breadcrumb`), and summary `ItemList` (`#itemlist`) while enforcing
 * canonical cookie-only URLs (`https://rate.vn/...`, never `/en/` or `/cs/`)
 * (DOS/Rate#3748, #1059, #4132, #4504).
 */
export function buildCompareVersusWebPageNode(input: {
  readonly canonicalPath: string;
  readonly name: string;
  readonly description?: string | null;
  readonly locale?: string | null;
  readonly mainEntityId?: string | null;
  readonly breadcrumbId?: string | null;
  readonly dateModified?: string | Date | null;
  readonly speakableSelectors?: readonly string[] | null;
}): CompareVersusWebPageNode {
  const record = isPlainOrDelegatedRecord(input) ? input : null;
  const rawLocale = record ? ownProp(record, 'locale') : undefined;
  const safeLocale: SupportedSeoLocale = rawLocale === 'en' ? 'en' : 'vi';
  const rawCanonical = record ? ownProp(record, 'canonicalPath') : undefined;
  const canonicalUrl = normalizeCanonicalSiteUrl(
    typeof rawCanonical === 'string' ? rawCanonical : ''
  );
  const safeName = cleanJsonLdText(
    record ? ownProp(record, 'name') : undefined,
    200
  );
  const safeDescription = cleanJsonLdText(
    record ? ownProp(record, 'description') : undefined,
    500
  );
  const safeMainEntityId = sanitizeSiteEntityId(
    record ? ownProp(record, 'mainEntityId') : undefined
  );
  const safeBreadcrumbId =
    sanitizeSiteEntityId(
      record ? ownProp(record, 'breadcrumbId') : undefined
    ) ?? `${canonicalUrl}#breadcrumb`;
  const safeDateModified = resolveProductDateModified(
    record ? ownProp(record, 'dateModified') : undefined,
    undefined
  );
  const safeSpeakable = buildSpeakableSpecification(
    record
      ? (ownProp(record, 'speakableSelectors') as
          readonly string[] | null | undefined)
      : undefined
  );
  return {
    '@type': 'WebPage',
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    name: safeName,
    ...(safeDescription ? { description: safeDescription } : {}),
    inLanguage: safeLocale,
    isPartOf: buildRateWebSiteRef(),
    publisher: buildRateOrganizationRef(),
    breadcrumb: { '@id': safeBreadcrumbId },
    ...(safeMainEntityId
      ? { mainEntity: resolveSiteEntityRef(safeMainEntityId) }
      : {}),
    ...(safeDateModified ? { dateModified: safeDateModified } : {}),
    ...(safeSpeakable ? { speakable: safeSpeakable } : {}),
  };
}

/**
 * Resolve the newest valid ISO-8601 `dateModified` timestamp from a primary
 * date and/or candidate list, rejecting epoch fallbacks, invalid calendar
 * rollovers, and far-future timestamps (DOS/Rate#4504).
 */
export function resolveJsonLdDateModified(
  dateModified: unknown,
  updatedAtCandidates?: readonly (string | Date | null | undefined)[] | null
): string | undefined {
  return resolveProductDateModified(dateModified, updatedAtCandidates);
}

function resolveProductDateModified(
  dateModified: unknown,
  updatedAtCandidates: unknown
): string | undefined {
  let newestMs = parseSafeProductDateMs(dateModified);
  let inspected = 0;
  forEachOwnArrayItem(updatedAtCandidates, (candidate) => {
    inspected += 1;
    const ms = parseSafeProductDateMs(candidate);
    if (ms !== null && (newestMs === null || ms > newestMs)) {
      newestMs = ms;
    }
    if (inspected >= 64) return false;
  });
  return newestMs !== null ? new Date(newestMs).toISOString() : undefined;
}

function isValidSpeakableCompoundSelector(token: string): boolean {
  if (!token) return false;
  let offset = 0;
  const typeMatch = SPEAKABLE_TYPE_TOKEN_RE.exec(token);
  if (typeMatch) {
    offset = typeMatch[0].length;
  }
  while (offset < token.length) {
    const rest = token.slice(offset);
    const nextMatch =
      SPEAKABLE_CLASS_OR_ID_TOKEN_RE.exec(rest) ??
      SPEAKABLE_ATTR_TOKEN_RE.exec(rest);
    if (!nextMatch) return false;
    offset += nextMatch[0].length;
  }
  return offset > 0 && offset === token.length;
}

function isValidSpeakableSelector(selector: string): boolean {
  if (
    !selector ||
    selector.length > 120 ||
    !SAFE_SPEAKABLE_SELECTOR_RE.test(selector)
  ) {
    return false;
  }
  const groups = selector.split(',');
  for (const group of groups) {
    const trimmedGroup = group.trim();
    if (!trimmedGroup) return false;
    const compounds = trimmedGroup.split(' ');
    for (const compound of compounds) {
      if (!isValidSpeakableCompoundSelector(compound)) {
        return false;
      }
    }
  }
  return true;
}

function sanitizeSpeakableSelectors(
  raw: unknown,
  fallbackToDefault = true
): string[] {
  if (raw === undefined || raw === null) {
    return fallbackToDefault ? ['h1'] : [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  let inspected = 0;
  forEachOwnArrayItem(raw, (entry) => {
    inspected += 1;
    if (
      typeof entry === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(entry) &&
      !HAS_CONTROL_CHAR_RE.test(entry)
    ) {
      const cleaned = entry.replace(WHITESPACE_GLOBAL_RE, ' ').trim();
      if (isValidSpeakableSelector(cleaned) && !seen.has(cleaned)) {
        seen.add(cleaned);
        appendItem(out, cleaned);
      }
    }
    if (out.length >= MAX_SPEAKABLE_SELECTORS || inspected >= 32) {
      return false;
    }
  });
  if (out.length === 0 && fallbackToDefault) {
    appendItem(out, 'h1');
  }
  return out;
}

function isRateSelfHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(TRAILING_DOTS_RE, '');
  return lower === 'rate.vn' || lower.endsWith('.rate.vn');
}

function sanitizeStrictExternalUrl(
  raw: unknown,
  options: { requireHttps: boolean; rejectRateSelf: boolean }
): string | null {
  if (typeof raw !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500 || HAS_WHITESPACE_RE.test(trimmed)) {
    return null;
  }
  const safeUrl = safeExternalHttpUrl(trimmed);
  if (!safeUrl) return null;
  try {
    const parsed = new URL(trimmed);
    const serialized = parsed.toString();
    if (serialized.length > 500 || serialized !== safeUrl) return null;
    if (options.requireHttps && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.port) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..') ||
      IPV4_HOST_RE.test(host)
    ) {
      return null;
    }
    if (options.rejectRateSelf && isRateSelfHostname(host)) {
      return null;
    }
    return serialized;
  } catch {
    return null;
  }
}

function collectExternalSameAsUrls(sources: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushCandidate = (candidate: unknown): boolean => {
    if (out.length >= MAX_SAME_AS_URLS) return false;
    const safeUrl = sanitizeStrictExternalUrl(candidate, {
      requireHttps: false,
      rejectRateSelf: true,
    });
    if (!safeUrl || seen.has(safeUrl)) return true;
    seen.add(safeUrl);
    appendItem(out, safeUrl);
    return out.length < MAX_SAME_AS_URLS;
  };

  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i];
    if (typeof source === 'string') {
      if (!pushCandidate(source)) break;
    } else if (safeIsArray(source)) {
      let inspected = 0;
      forEachOwnArrayItem(source, (entry) => {
        inspected += 1;
        if (!pushCandidate(entry) || inspected >= 32) return false;
      });
    }
    if (out.length >= MAX_SAME_AS_URLS) break;
  }
  return out;
}

type EntityAggregateRatingNode =
  | AggregateRatingJsonLdNode
  | {
      readonly '@type': 'AggregateRating';
      readonly ratingValue: number;
      readonly ratingCount: number;
      readonly bestRating: 5;
      readonly worstRating: 1;
    };

function sanitizeEntityAggregateRating(
  raw: unknown
): EntityAggregateRatingNode | undefined {
  if (!isPlainOrDelegatedRecord(raw)) return undefined;
  const bestRating = ownProp(raw, 'bestRating');
  const worstRating = ownProp(raw, 'worstRating');
  if (bestRating !== undefined && bestRating !== 5) return undefined;
  if (worstRating !== undefined && worstRating !== 1) return undefined;
  const ratingValue = ownProp(raw, 'ratingValue');
  const rawReviewCount = ownProp(raw, 'reviewCount');
  const rawRatingCount = ownProp(raw, 'ratingCount');

  const fromReviewCount = buildAggregateRatingJsonLd(
    ratingValue,
    rawReviewCount
  );
  if (fromReviewCount) return fromReviewCount;

  const fromRatingCount = buildAggregateRatingJsonLd(
    ratingValue,
    rawRatingCount
  );
  if (fromRatingCount) {
    return {
      '@type': 'AggregateRating',
      ratingValue: fromRatingCount.ratingValue,
      ratingCount: fromRatingCount.reviewCount,
      bestRating: 5,
      worstRating: 1,
    };
  }
  return undefined;
}

function sanitizeEntityImageEntry(
  raw: unknown
): string | Record<string, unknown> | null {
  if (typeof raw === 'string') {
    return sanitizeStrictExternalUrl(raw, {
      requireHttps: true,
      rejectRateSelf: false,
    });
  }
  if (!isPlainOrDelegatedRecord(raw)) return null;
  const imgUrl = sanitizeStrictExternalUrl(ownProp(raw, 'url'), {
    requireHttps: true,
    rejectRateSelf: false,
  });
  if (!imgUrl) return null;
  const out: Record<string, unknown> = {
    '@type': 'ImageObject',
    url: imgUrl,
  };
  const caption = cleanJsonLdText(ownProp(raw, 'caption'), 200);
  if (caption) setOwnProperty(out, 'caption', caption);
  const width = ownProp(raw, 'width');
  if (typeof width === 'number' && Number.isSafeInteger(width) && width > 0) {
    setOwnProperty(out, 'width', normalizeZero(width));
  }
  const height = ownProp(raw, 'height');
  if (
    typeof height === 'number' &&
    Number.isSafeInteger(height) &&
    height > 0
  ) {
    setOwnProperty(out, 'height', normalizeZero(height));
  }
  return out;
}

function resolveEntityNodeId(
  rawId: unknown,
  rawType: unknown,
  canonicalUrl: string
): string {
  const suffix =
    rawType === 'Product' || rawType === 'ProductGroup'
      ? '#product'
      : '#entity';
  const fallbackId = `${canonicalUrl}${suffix}`;
  if (typeof rawId === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(rawId) || HAS_CONTROL_CHAR_RE.test(rawId)) {
      return fallbackId;
    }
    const cleaned = rawId.trim();
    if (
      cleaned.length > 0 &&
      cleaned.length <= 500 &&
      /^https:\/\//i.test(cleaned) &&
      !HAS_WHITESPACE_RE.test(cleaned)
    ) {
      try {
        const parsed = new URL(cleaned);
        if (
          parsed.protocol === 'https:' &&
          parsed.origin === SITE_URL &&
          !parsed.username &&
          !parsed.password &&
          !parsed.port
        ) {
          const normalized = parsed.toString();
          if (
            normalized.length <= 500 &&
            normalized !== `${canonicalUrl}#webpage` &&
            normalized !== `${SITE_URL}/#website` &&
            normalized !== `${SITE_URL}/#organization`
          ) {
            return normalized;
          }
        }
      } catch {
        // Fall through to deterministic canonical fragment id.
      }
    }
  }
  return fallbackId;
}

function sanitizeOfferNodePriceValidUntil(
  rawOffer: unknown,
  defaultPriceValidUntil?: string,
  allowAggregate = true
): Record<string, unknown> | Record<string, unknown>[] | undefined {
  if (allowAggregate && safeIsArray(rawOffer)) {
    const sanitizedList: Record<string, unknown>[] = [];
    let inspected = 0;
    forEachOwnArrayItem(rawOffer, (entry) => {
      inspected += 1;
      const safeSub = sanitizeOfferNodePriceValidUntil(
        entry,
        defaultPriceValidUntil,
        false
      );
      if (safeSub && !safeIsArray(safeSub)) {
        appendItem(sanitizedList, safeSub);
      }
      if (inspected >= 20) return false;
    });
    return sanitizedList.length > 0 ? sanitizedList : undefined;
  }
  if (!isPlainOrDelegatedRecord(rawOffer)) return undefined;
  const offerType = ownProp(rawOffer, '@type');
  if (
    offerType !== 'Offer' &&
    (!allowAggregate || offerType !== 'AggregateOffer')
  ) {
    return undefined;
  }
  const cloned: Record<string, unknown> = {};
  let keys: string[] = [];
  try {
    keys = Object.keys(rawOffer);
  } catch {
    keys = [];
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key) || key === '@context') continue;
    const val = ownProp(rawOffer, key);
    if (val !== undefined) {
      setOwnProperty(cloned, key, val);
    }
  }
  const existingValidUntil = ownProp(cloned, 'priceValidUntil');
  if (existingValidUntil !== undefined) {
    const safeDate = sanitizePriceValidUntilDate(existingValidUntil);
    if (safeDate) setOwnProperty(cloned, 'priceValidUntil', safeDate);
    else if (defaultPriceValidUntil) {
      setOwnProperty(cloned, 'priceValidUntil', defaultPriceValidUntil);
    } else {
      delete cloned.priceValidUntil;
    }
  } else if (defaultPriceValidUntil) {
    setOwnProperty(cloned, 'priceValidUntil', defaultPriceValidUntil);
  }
  const nestedOffers = ownProp(cloned, 'offers');
  if (offerType === 'AggregateOffer' && nestedOffers !== undefined) {
    if (safeIsArray(nestedOffers)) {
      const sanitizedNested: Record<string, unknown>[] = [];
      let inspected = 0;
      forEachOwnArrayItem(nestedOffers, (entry) => {
        inspected += 1;
        const safeSub = sanitizeOfferNodePriceValidUntil(
          entry,
          defaultPriceValidUntil,
          false
        );
        if (safeSub && !safeIsArray(safeSub)) {
          appendItem(sanitizedNested, safeSub);
        }
        if (inspected >= 20) return false;
      });
      if (sanitizedNested.length > 0) {
        setOwnProperty(cloned, 'offers', sanitizedNested);
      } else {
        delete cloned.offers;
      }
    } else {
      delete cloned.offers;
    }
  }
  return cloned;
}

const LODGING_STAR_RATING_TYPES = new Set(['Hotel', 'LodgingBusiness']);

function sanitizeEntityStarRating(
  raw: unknown,
  entityType: string
):
  | {
      readonly '@type': 'Rating';
      readonly ratingValue: number;
      readonly bestRating: 5;
      readonly worstRating: 1;
    }
  | undefined {
  if (!LODGING_STAR_RATING_TYPES.has(entityType)) return undefined;
  if (!isPlainOrDelegatedRecord(raw)) return undefined;
  const rawType = ownProp(raw, '@type');
  if (rawType !== undefined && rawType !== 'Rating') return undefined;
  const bestRating = ownProp(raw, 'bestRating');
  const worstRating = ownProp(raw, 'worstRating');
  if (bestRating !== undefined && bestRating !== 5) return undefined;
  if (worstRating !== undefined && worstRating !== 1) return undefined;
  const rawValue = ownProp(raw, 'ratingValue');
  let num: number;
  if (typeof rawValue === 'number') {
    num = rawValue;
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
    num = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isFinite(num) || num < 1 || num > 5) return undefined;
  const normalized = Math.round(num * 2) / 2;
  return {
    '@type': 'Rating',
    ratingValue: normalized,
    bestRating: 5,
    worstRating: 1,
  };
}

function sanitizeEntityBrandNode(
  rawBrand: unknown
): Record<string, unknown> | undefined {
  if (typeof rawBrand === 'string') {
    const cleaned = cleanJsonLdText(rawBrand, 120);
    return cleaned ? { '@type': 'Brand', name: cleaned } : undefined;
  }
  if (!isPlainOrDelegatedRecord(rawBrand)) return undefined;
  const cleanedName = cleanJsonLdText(ownProp(rawBrand, 'name'), 120);
  if (!cleanedName) return undefined;
  const rawType = cleanJsonLdText(ownProp(rawBrand, '@type'), 60);
  const safeType = rawType === 'Organization' ? 'Organization' : 'Brand';
  const out: Record<string, unknown> = {
    '@type': safeType,
    name: cleanedName,
  };
  const rawId = ownProp(rawBrand, '@id');
  if (typeof rawId === 'string') {
    const safeId = sanitizeStrictExternalUrl(rawId, {
      requireHttps: true,
      rejectRateSelf: false,
    });
    if (safeId && safeId.startsWith(`${SITE_URL}/`)) {
      setOwnProperty(out, '@id', safeId);
    }
  }
  const rawUrl = ownProp(rawBrand, 'url');
  if (typeof rawUrl === 'string' && rawUrl.trim() === SITE_URL) {
    setOwnProperty(out, 'url', SITE_URL);
  } else {
    const safeUrl = sanitizeStrictExternalUrl(rawUrl, {
      requireHttps: true,
      rejectRateSelf: false,
    });
    if (safeUrl) setOwnProperty(out, 'url', safeUrl);
  }
  const safeLogo = sanitizeEntityImageEntry(ownProp(rawBrand, 'logo'));
  if (safeLogo) setOwnProperty(out, 'logo', safeLogo);
  const safeSameAs = collectExternalSameAsUrls([ownProp(rawBrand, 'sameAs')]);
  if (safeSameAs.length > 0) setOwnProperty(out, 'sameAs', safeSameAs);
  return out;
}

function sanitizeSingleProviderNode(
  rawProvider: unknown
): Record<string, unknown> | undefined {
  if (typeof rawProvider === 'string') {
    const cleaned = cleanJsonLdText(rawProvider, 120);
    return cleaned ? { '@type': 'Organization', name: cleaned } : undefined;
  }
  if (!isPlainOrDelegatedRecord(rawProvider)) return undefined;
  const cleanedName = cleanJsonLdText(ownProp(rawProvider, 'name'), 120);
  if (!cleanedName) return undefined;
  const rawType = cleanJsonLdText(ownProp(rawProvider, '@type'), 60);
  const safeType =
    rawType === 'Organization' || rawType === 'Person' || rawType === 'Brand'
      ? rawType
      : 'Organization';
  const out: Record<string, unknown> = {
    '@type': safeType,
    name: cleanedName,
  };
  const rawId = ownProp(rawProvider, '@id');
  if (typeof rawId === 'string') {
    const safeId = sanitizeStrictExternalUrl(rawId, {
      requireHttps: true,
      rejectRateSelf: false,
    });
    if (safeId && safeId.startsWith(`${SITE_URL}/`)) {
      setOwnProperty(out, '@id', safeId);
    }
  }
  const rawUrl = ownProp(rawProvider, 'url');
  if (typeof rawUrl === 'string' && rawUrl.trim() === SITE_URL) {
    setOwnProperty(out, 'url', SITE_URL);
  } else {
    const safeUrl = sanitizeStrictExternalUrl(rawUrl, {
      requireHttps: true,
      rejectRateSelf: false,
    });
    if (safeUrl) setOwnProperty(out, 'url', safeUrl);
  }
  const safeLogo = sanitizeEntityImageEntry(ownProp(rawProvider, 'logo'));
  if (safeLogo) setOwnProperty(out, 'logo', safeLogo);
  const safeSameAs = collectExternalSameAsUrls([
    ownProp(rawProvider, 'sameAs'),
  ]);
  if (safeSameAs.length > 0) setOwnProperty(out, 'sameAs', safeSameAs);
  return out;
}

function sanitizeEntityProviderNode(
  rawProvider: unknown
): Record<string, unknown> | Record<string, unknown>[] | undefined {
  if (safeIsArray(rawProvider)) {
    const list: Record<string, unknown>[] = [];
    let inspected = 0;
    forEachOwnArrayItem(rawProvider, (entry) => {
      inspected += 1;
      const safe = sanitizeSingleProviderNode(entry);
      if (safe) appendItem(list, safe);
      if (inspected >= 16 || list.length >= 16) return false;
    });
    if (list.length === 0) return undefined;
    return list.length === 1 ? list[0] : list;
  }
  return sanitizeSingleProviderNode(rawProvider);
}

function sanitizeNestedVariantNodes(
  rawVariants: unknown,
  defaultPriceValidUntil?: string
): unknown[] {
  const normalizedVariants = safeIsArray(rawVariants)
    ? rawVariants
    : isPlainOrDelegatedRecord(rawVariants)
      ? [rawVariants]
      : null;
  if (!normalizedVariants) return [];
  const out: unknown[] = [];
  let inspected = 0;
  forEachOwnArrayItem(normalizedVariants, (entry) => {
    inspected += 1;
    if (isPlainOrDelegatedRecord(entry)) {
      const variantType = cleanJsonLdText(ownProp(entry, '@type'), 60);
      if (variantType === 'Product') {
        const cloned: Record<string, unknown> = {};
        let keys: string[] = [];
        try {
          keys = Object.keys(entry);
        } catch {
          keys = [];
        }
        for (let i = 0; i < keys.length; i += 1) {
          const key = keys[i]!;
          if (UNSAFE_KEYS.has(key) || key === '@context') continue;
          const val = ownProp(entry, key);
          if (val !== undefined) {
            setOwnProperty(cloned, key, val);
          }
        }
        setOwnProperty(cloned, '@type', 'Product');
        if (ownProp(cloned, 'name') !== undefined) {
          const cleanedName = cleanJsonLdText(ownProp(cloned, 'name'), 200);
          if (cleanedName) setOwnProperty(cloned, 'name', cleanedName);
          else delete cloned.name;
        }
        if (ownProp(cloned, 'brand') !== undefined) {
          const safeBrand = sanitizeEntityBrandNode(ownProp(cloned, 'brand'));
          if (safeBrand) setOwnProperty(cloned, 'brand', safeBrand);
          else delete cloned.brand;
        }
        if (ownProp(cloned, 'sku') !== undefined) {
          const safeSku = sanitizeProductSku(ownProp(cloned, 'sku'));
          if (safeSku) setOwnProperty(cloned, 'sku', safeSku);
          else delete cloned.sku;
        }
        if (ownProp(cloned, 'mpn') !== undefined) {
          const safeMpn = sanitizeProductMpn(ownProp(cloned, 'mpn'));
          if (safeMpn) setOwnProperty(cloned, 'mpn', safeMpn);
          else delete cloned.mpn;
        }
        for (let g = 0; g < GTIN_PROPERTY_KEYS.length; g += 1) {
          const gtinKey = GTIN_PROPERTY_KEYS[g]!;
          if (ownProp(cloned, gtinKey) !== undefined) {
            const validGtin = validateGtinMod10(ownProp(cloned, gtinKey));
            if (validGtin && validGtin.key === gtinKey) {
              setOwnProperty(cloned, gtinKey, validGtin.value);
            } else {
              delete cloned[gtinKey];
            }
          }
        }
        if (ownProp(cloned, 'countryOfOrigin') !== undefined) {
          const safeCountry = sanitizeCountryOfOriginNode(
            ownProp(cloned, 'countryOfOrigin')
          );
          if (safeCountry)
            setOwnProperty(cloned, 'countryOfOrigin', safeCountry);
          else delete cloned.countryOfOrigin;
        }
        if (ownProp(cloned, 'aggregateRating') !== undefined) {
          const safeAgg = sanitizeEntityAggregateRating(
            ownProp(cloned, 'aggregateRating')
          );
          if (safeAgg) setOwnProperty(cloned, 'aggregateRating', safeAgg);
          else delete cloned.aggregateRating;
        }
        if (ownProp(cloned, 'review') !== undefined) {
          const safeReviews = sanitizeVerifiedReviewJsonLdNodes(
            ownProp(cloned, 'review'),
            5
          );
          if (safeReviews.length > 0)
            setOwnProperty(cloned, 'review', safeReviews);
          else delete cloned.review;
        }
        const rawOffers = ownProp(cloned, 'offers');
        if (rawOffers !== undefined) {
          const safeOffers = sanitizeOfferNodePriceValidUntil(
            rawOffers,
            defaultPriceValidUntil
          );
          if (safeOffers) setOwnProperty(cloned, 'offers', safeOffers);
          else delete cloned.offers;
        }
        if (
          ownProp(cloned, 'name') !== undefined ||
          ownProp(cloned, 'sku') !== undefined ||
          ownProp(cloned, 'offers') !== undefined
        ) {
          appendItem(out, cloned);
        }
      }
    }
    if (inspected >= 64) return false;
  });
  return out;
}

const MAX_EXTRA_GRAPH_NODES = 16;
const MAX_EXTRA_GRAPH_NODE_SCAN = 32;
const MAX_EXTRA_GRAPH_ARRAY_ITEMS = 200;
const MAX_EXTRA_GRAPH_DEPTH = 10;

function sanitizeExtraGraphValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>
): unknown {
  if (depth > MAX_EXTRA_GRAPH_DEPTH) return undefined;
  if (value === null) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    return sanitizeLoneSurrogates(value).replace(CONTROL_CHARS_GLOBAL_RE, '');
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : undefined;
  }
  if (typeof value !== 'object') return undefined;

  if (safeIsArray(value)) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    const out: unknown[] = [];
    let inspected = 0;
    forEachOwnArrayItem(value, (entry) => {
      inspected += 1;
      const cleaned = sanitizeExtraGraphValue(entry, depth + 1, seen);
      if (cleaned !== undefined) {
        appendItem(out, cleaned);
      }
      if (inspected >= MAX_EXTRA_GRAPH_ARRAY_ITEMS) {
        return false;
      }
    });
    seen.delete(value);
    return out;
  }

  if (!isPlainOrDelegatedRecord(value)) return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);

  const cloned: Record<string, unknown> = {};
  let keys: string[] = [];
  try {
    keys = Object.keys(value);
  } catch {
    seen.delete(value);
    return undefined;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (
      UNSAFE_KEYS.has(key) ||
      key === '@context' ||
      HAS_LONE_SURROGATE_RE.test(key) ||
      HAS_CONTROL_CHAR_RE.test(key)
    ) {
      continue;
    }
    const propVal = ownProp(value, key);
    if (propVal === undefined) continue;
    const cleaned = sanitizeExtraGraphValue(propVal, depth + 1, seen);
    if (cleaned !== undefined) {
      setOwnProperty(cloned, key, cleaned);
    }
  }
  seen.delete(value);
  return cloned;
}

function sanitizeExtraGraphNodes(
  rawNodes: unknown,
  reservedIds: ReadonlySet<string>
): Record<string, unknown>[] {
  if (!safeIsArray(rawNodes)) return [];
  const out: Record<string, unknown>[] = [];
  const seenIds = new Set<string>(reservedIds);
  let inspected = 0;
  forEachOwnArrayItem(rawNodes, (entry) => {
    inspected += 1;
    if (isPlainOrDelegatedRecord(entry)) {
      const nodeType = cleanJsonLdText(ownProp(entry, '@type'), 80);
      if (nodeType) {
        const rawId = ownProp(entry, '@id');
        let skipNode = false;
        let cleanId: string | undefined;
        if (rawId !== undefined) {
          cleanId = cleanJsonLdText(rawId, 500) || undefined;
          if (!cleanId || seenIds.has(cleanId)) {
            skipNode = true;
          }
        }
        if (!skipNode) {
          const sanitized = sanitizeExtraGraphValue(
            entry,
            0,
            new WeakSet<object>()
          );
          if (isPlainOrDelegatedRecord(sanitized)) {
            setOwnProperty(sanitized, '@type', nodeType);
            if (cleanId) {
              setOwnProperty(sanitized, '@id', cleanId);
              seenIds.add(cleanId);
            } else {
              delete sanitized['@id'];
            }
            appendItem(out, sanitized);
          }
        }
      }
    }
    if (
      inspected >= MAX_EXTRA_GRAPH_NODE_SCAN ||
      out.length >= MAX_EXTRA_GRAPH_NODES
    ) {
      return false;
    }
  });
  return out;
}

export type ProductDetailExtraGraphNode =
  Readonly<Record<string, unknown>> | ChainBranchesItemListJsonLd;

export interface ProductDetailJsonLdInput {
  readonly canonicalUrl: string;
  readonly locale?: string | null;
  readonly name: string;
  readonly description?: string | null;
  readonly breadcrumbs?: readonly BreadcrumbListInputItem[] | null;
  readonly dateModified?: string | Date | null;
  readonly updatedAtCandidates?:
    readonly (string | Date | null | undefined)[] | null;
  readonly defaultOfferPriceValidUntil?: string | null;
  readonly speakableSelectors?: readonly string[] | null;
  readonly sameAs?: readonly (string | null | undefined)[] | null;
  readonly entityNode?: Readonly<Record<string, unknown>> | null;
  readonly extraGraphNodes?:
    readonly (ProductDetailExtraGraphNode | null | undefined)[] | null;
  readonly brand?: string | null;
  readonly category?: string | null;
  readonly sku?: string | null;
  readonly mpn?: string | null;
  readonly images?: readonly unknown[] | null;
  readonly ratingValue?: number | null;
  readonly reviewCount?: number | null;
  readonly reviews?: readonly JsonLdReviewInput[] | null;
}

/**
 * Build Schema.org `@graph` JSON-LD for a product/entity detail page combining
 * `BreadcrumbList`, `WebPage` (with `dateModified` and `SpeakableSpecification`),
 * the primary entity (`Product`, `ProductGroup`, `Service`, `Place`, or
 * `Organization`) with sanitized `sameAs` links and strict 5-star ratings, and
 * optional sanitized `extraGraphNodes` (with any nested `@context` stripped)
 * (DOS/Rate#3728, #3748, #4082).
 */
export function buildProductDetailJsonLd(input: ProductDetailJsonLdInput) {
  const record = isPlainOrDelegatedRecord(input) ? input : null;
  const rawLocale = record ? ownProp(record, 'locale') : undefined;
  const safeLocale: SupportedSeoLocale = rawLocale === 'en' ? 'en' : 'vi';
  const rawCanonical = record ? ownProp(record, 'canonicalUrl') : undefined;
  const canonicalUrl = normalizeCanonicalSiteUrl(
    typeof rawCanonical === 'string' ? rawCanonical : ''
  );
  const safeName = cleanJsonLdText(
    record ? ownProp(record, 'name') : undefined,
    200
  );
  const safeDescription = cleanJsonLdText(
    record ? ownProp(record, 'description') : undefined,
    500
  );
  const safeDateModified = resolveProductDateModified(
    record ? ownProp(record, 'dateModified') : undefined,
    record ? ownProp(record, 'updatedAtCandidates') : undefined
  );
  const explicitOfferValidUntil = sanitizePriceValidUntilDate(
    record ? ownProp(record, 'defaultOfferPriceValidUntil') : undefined
  );
  const defaultPriceValidUntil =
    explicitOfferValidUntil ??
    (safeDateModified
      ? computeOfferPriceValidUntil(safeDateModified)
      : undefined);
  const safeSpeakableSelectors = sanitizeSpeakableSelectors(
    record ? ownProp(record, 'speakableSelectors') : undefined
  );
  const rawSameAs = record ? ownProp(record, 'sameAs') : undefined;
  const rawBreadcrumbs = record ? ownProp(record, 'breadcrumbs') : undefined;
  const breadcrumb = safeIsArray(rawBreadcrumbs)
    ? buildBreadcrumbListNode(
        rawBreadcrumbs as readonly BreadcrumbListInputItem[],
        canonicalUrl
      )
    : null;

  const rawEntityNode = record ? ownProp(record, 'entityNode') : undefined;
  const rawEntityType = isPlainOrDelegatedRecord(rawEntityNode)
    ? cleanJsonLdText(ownProp(rawEntityNode, '@type'), 80)
    : '';
  let entityNode: Record<string, unknown>;
  let entityId: string;

  if (isPlainOrDelegatedRecord(rawEntityNode) && rawEntityType.length > 0) {
    const cloned: Record<string, unknown> = {};
    let keys: string[] = [];
    try {
      keys = Object.keys(rawEntityNode);
    } catch {
      keys = [];
    }
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (UNSAFE_KEYS.has(key) || key === '@context') continue;
      const val = ownProp(rawEntityNode, key);
      if (val !== undefined) {
        setOwnProperty(cloned, key, val);
      }
    }
    setOwnProperty(cloned, '@type', rawEntityType);
    if (typeof ownProp(cloned, 'name') === 'string') {
      const cleanedName = cleanJsonLdText(ownProp(cloned, 'name'), 200);
      if (cleanedName) setOwnProperty(cloned, 'name', cleanedName);
      else if (safeName) setOwnProperty(cloned, 'name', safeName);
    }
    if (typeof ownProp(cloned, 'description') === 'string') {
      const cleanedDesc = cleanJsonLdText(ownProp(cloned, 'description'), 500);
      if (cleanedDesc) setOwnProperty(cloned, 'description', cleanedDesc);
      else delete cloned.description;
    }
    if (typeof ownProp(cloned, 'category') === 'string') {
      const cleanedCat = cleanJsonLdText(ownProp(cloned, 'category'), 120);
      if (cleanedCat) setOwnProperty(cloned, 'category', cleanedCat);
      else delete cloned.category;
    }
    if (ownProp(cloned, 'brand') !== undefined) {
      const safeBrand = sanitizeEntityBrandNode(ownProp(cloned, 'brand'));
      if (safeBrand) setOwnProperty(cloned, 'brand', safeBrand);
      else delete cloned.brand;
    }
    if (ownProp(cloned, 'provider') !== undefined) {
      const safeProvider = sanitizeEntityProviderNode(
        ownProp(cloned, 'provider')
      );
      if (safeProvider) setOwnProperty(cloned, 'provider', safeProvider);
      else delete cloned.provider;
    }

    let effectiveEntityType = rawEntityType;
    if (rawEntityType === 'ProductGroup') {
      const rawHasVariant = ownProp(cloned, 'hasVariant');
      const sanitizedVariants =
        rawHasVariant !== undefined
          ? sanitizeNestedVariantNodes(rawHasVariant, defaultPriceValidUntil)
          : [];
      if (sanitizedVariants.length > 0) {
        setOwnProperty(cloned, 'hasVariant', sanitizedVariants);
      } else {
        effectiveEntityType = 'Product';
        setOwnProperty(cloned, '@type', 'Product');
        delete cloned.hasVariant;
        delete cloned.variesBy;
        delete cloned.productGroupID;
      }
    }

    if (effectiveEntityType === 'Product') {
      const safeSku = sanitizeProductSku(
        ownProp(cloned, 'sku') ?? (record ? ownProp(record, 'sku') : undefined)
      );
      if (safeSku) setOwnProperty(cloned, 'sku', safeSku);
      else delete cloned.sku;

      const safeMpn = sanitizeProductMpn(
        ownProp(cloned, 'mpn') ?? (record ? ownProp(record, 'mpn') : undefined)
      );
      if (safeMpn) setOwnProperty(cloned, 'mpn', safeMpn);
      else delete cloned.mpn;

      for (let g = 0; g < GTIN_PROPERTY_KEYS.length; g += 1) {
        const gtinKey = GTIN_PROPERTY_KEYS[g]!;
        if (ownProp(cloned, gtinKey) !== undefined) {
          const validGtin = validateGtinMod10(ownProp(cloned, gtinKey));
          if (validGtin && validGtin.key === gtinKey) {
            setOwnProperty(cloned, gtinKey, validGtin.value);
          } else {
            delete cloned[gtinKey];
          }
        }
      }

      if (ownProp(cloned, 'countryOfOrigin') !== undefined) {
        const safeCountry = sanitizeCountryOfOriginNode(
          ownProp(cloned, 'countryOfOrigin')
        );
        if (safeCountry) setOwnProperty(cloned, 'countryOfOrigin', safeCountry);
        else delete cloned.countryOfOrigin;
      }
    } else if (effectiveEntityType === 'ProductGroup') {
      delete cloned.sku;
      delete cloned.mpn;
      for (let g = 0; g < GTIN_PROPERTY_KEYS.length; g += 1) {
        delete cloned[GTIN_PROPERTY_KEYS[g]!];
      }
      if (ownProp(cloned, 'countryOfOrigin') !== undefined) {
        const safeCountry = sanitizeCountryOfOriginNode(
          ownProp(cloned, 'countryOfOrigin')
        );
        if (safeCountry) setOwnProperty(cloned, 'countryOfOrigin', safeCountry);
        else delete cloned.countryOfOrigin;
      }
    } else {
      delete cloned.sku;
      delete cloned.mpn;
      for (let g = 0; g < GTIN_PROPERTY_KEYS.length; g += 1) {
        delete cloned[GTIN_PROPERTY_KEYS[g]!];
      }
      delete cloned.countryOfOrigin;
      // Schema.org positiveNotes/negativeNotes are valid on Product/ProductGroup
      // (and nested Review nodes), not top-level LocalBusiness/Organization/
      // BankOrCreditUnion/Service nodes (DOS/Rate#4952).
      delete cloned.positiveNotes;
      delete cloned.negativeNotes;
    }

    entityId = resolveEntityNodeId(
      ownProp(cloned, '@id'),
      effectiveEntityType,
      canonicalUrl
    );
    setOwnProperty(cloned, '@id', entityId);

    const existingStarRating = ownProp(cloned, 'starRating');
    if (existingStarRating !== undefined) {
      const safeStarRating = sanitizeEntityStarRating(
        existingStarRating,
        effectiveEntityType
      );
      if (safeStarRating) {
        setOwnProperty(cloned, 'starRating', safeStarRating);
      } else {
        delete cloned.starRating;
      }
    }

    const existingAgg = ownProp(cloned, 'aggregateRating');
    if (existingAgg !== undefined) {
      const safeAgg = sanitizeEntityAggregateRating(existingAgg);
      if (safeAgg) {
        setOwnProperty(cloned, 'aggregateRating', safeAgg);
      } else {
        delete cloned.aggregateRating;
      }
    }

    const existingReviews = ownProp(cloned, 'review');
    if (existingReviews !== undefined) {
      const safeReviews = sanitizeVerifiedReviewJsonLdNodes(existingReviews, 5);
      if (safeReviews.length > 0) {
        setOwnProperty(cloned, 'review', safeReviews);
      } else {
        delete cloned.review;
      }
    }

    const existingOffers = ownProp(cloned, 'offers');
    if (existingOffers !== undefined) {
      const safeOffers = sanitizeOfferNodePriceValidUntil(
        existingOffers,
        defaultPriceValidUntil
      );
      if (safeOffers) {
        setOwnProperty(cloned, 'offers', safeOffers);
      } else {
        delete cloned.offers;
      }
    }

    const mergedSameAs = collectExternalSameAsUrls([
      ownProp(cloned, 'sameAs'),
      rawSameAs,
    ]);
    if (mergedSameAs.length > 0) {
      setOwnProperty(cloned, 'sameAs', mergedSameAs);
    } else {
      delete cloned.sameAs;
    }

    entityNode = cloned;
  } else {
    entityId = `${canonicalUrl}#product`;
    const safeBrand = cleanJsonLdText(
      record ? ownProp(record, 'brand') : undefined,
      120
    );
    const safeCategory = cleanJsonLdText(
      record ? ownProp(record, 'category') : undefined,
      120
    );
    const safeSku = sanitizeProductSku(
      record ? ownProp(record, 'sku') : undefined
    );
    const safeMpn = sanitizeProductMpn(
      record ? ownProp(record, 'mpn') : undefined
    );
    const rawImages = record ? ownProp(record, 'images') : undefined;
    const safeImages: Array<string | Record<string, unknown>> = [];
    if (safeIsArray(rawImages)) {
      const candidates = readOwnArrayItems(rawImages, 12);
      for (let i = 0; i < candidates.length; i += 1) {
        const safeImg = sanitizeEntityImageEntry(candidates[i]);
        if (safeImg) appendItem(safeImages, safeImg);
      }
    }
    const aggregateRating = buildAggregateRatingJsonLd(
      record ? ownProp(record, 'ratingValue') : undefined,
      record ? ownProp(record, 'reviewCount') : undefined
    );
    const rawReviews = record ? ownProp(record, 'reviews') : undefined;
    const safeReviews = safeIsArray(rawReviews)
      ? buildVerifiedReviewJsonLdNodes(
          rawReviews as readonly JsonLdReviewInput[],
          3
        )
      : [];
    const safeSameAs = collectExternalSameAsUrls([rawSameAs]);

    entityNode = {
      '@type': 'Product',
      '@id': entityId,
      name: safeName,
      url: canonicalUrl,
      ...(safeBrand
        ? {
            brand: {
              '@type': 'Brand',
              name: safeBrand,
            },
          }
        : {}),
      ...(safeCategory ? { category: safeCategory } : {}),
      ...(safeSku ? { sku: safeSku } : {}),
      ...(safeMpn ? { mpn: safeMpn } : {}),
      ...(safeDescription ? { description: safeDescription } : {}),
      ...(safeImages.length > 0 ? { image: safeImages } : {}),
      ...(aggregateRating ? { aggregateRating } : {}),
      ...(safeReviews.length > 0 ? { review: safeReviews } : {}),
      ...(safeSameAs.length > 0 ? { sameAs: safeSameAs } : {}),
    };
  }

  const webPageNode = {
    '@type': 'WebPage' as const,
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    name: safeName,
    ...(safeDescription ? { description: safeDescription } : {}),
    inLanguage: safeLocale,
    isPartOf: buildRateWebSiteRef(),
    publisher: buildRateOrganizationRef(),
    ...(breadcrumb?.['@id']
      ? { breadcrumb: { '@id': breadcrumb['@id'] } }
      : {}),
    mainEntity: { '@id': entityId },
    ...(safeDateModified ? { dateModified: safeDateModified } : {}),
    speakable: {
      '@type': 'SpeakableSpecification' as const,
      cssSelector: safeSpeakableSelectors,
    },
  };

  const rawExtraGraphNodes = record
    ? ownProp(record, 'extraGraphNodes')
    : undefined;
  const extraGraphNodes = sanitizeExtraGraphNodes(
    rawExtraGraphNodes,
    new Set([
      `${canonicalUrl}#webpage`,
      `${canonicalUrl}#breadcrumb`,
      entityId,
      `${SITE_URL}/#website`,
      `${SITE_URL}/#organization`,
    ])
  );

  const graph: Array<
    BreadcrumbListNode | typeof webPageNode | Record<string, unknown>
  > = [];
  if (breadcrumb) appendItem(graph, breadcrumb);
  appendItem(graph, webPageNode);
  appendItem(graph, entityNode);
  for (let i = 0; i < extraGraphNodes.length; i += 1) {
    appendItem(graph, extraGraphNodes[i]!);
  }

  return {
    '@context': 'https://schema.org' as const,
    '@graph': graph,
  };
}

const PUBLIC_EXTERNAL_DOMAIN_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Validate a public HTTPS URL (such as an avatar or publisher logo) for
 * Open Graph, Twitter cards, and JSON-LD. Rejects non-HTTPS schemes,
 * embedded credentials, ports, IP literals, localhost/private hosts,
 * whitespace, control characters, and lone surrogates.
 */
export function sanitizePublicHttpsUrl(raw: unknown): string | null {
  return sanitizeStrictExternalUrl(raw, {
    requireHttps: true,
    rejectRateSelf: false,
  });
}

/**
 * Convert a public external domain (e.g. `rtings.com`) into a validated HTTPS
 * origin URL for `Organization.sameAs`. Rejects paths, ports, credentials,
 * IP literals, localhost/private domains, and `rate.vn` self-references.
 */
export function sanitizeExternalDomainUrl(rawDomain: unknown): string | null {
  if (typeof rawDomain !== 'string') return null;
  if (
    HAS_LONE_SURROGATE_RE.test(rawDomain) ||
    HAS_CONTROL_CHAR_RE.test(rawDomain)
  ) {
    return null;
  }
  const normalized = rawDomain.trim().toLowerCase();
  if (
    !normalized ||
    normalized.length > 253 ||
    HAS_WHITESPACE_RE.test(normalized) ||
    !PUBLIC_EXTERNAL_DOMAIN_RE.test(normalized)
  ) {
    return null;
  }
  return sanitizeStrictExternalUrl(`https://${normalized}`, {
    requireHttps: true,
    rejectRateSelf: true,
  });
}

const STRICT_JSONLD_ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2}):(\d{2})))?$/;
const HAS_FORMAT_CHAR_RE = /\p{Cf}/u;
const MAX_INTERACTION_COUNT = 100_000_000;

/**
 * Validate and normalize an ISO-8601 date or timestamp string for Schema.org
 * `dateCreated` / `dateModified` fields. Rejects non-strings, lone surrogates,
 * control/format characters, calendar rollovers (e.g. Feb 30), epoch fallbacks
 * prior to 2020, and far-future timestamps (> now + 24h) (DOS/Rate#4055).
 */
export function sanitizeJsonLdIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (
    raw.length === 0 ||
    raw.length > 64 ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_FORMAT_CHAR_RE.test(raw)
  ) {
    return undefined;
  }
  const trimmed = raw.trim();
  const match = STRICT_JSONLD_ISO_DATE_RE.exec(trimmed);
  if (!match) return undefined;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return undefined;
  }

  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return undefined;
    if (match[8] !== undefined) {
      const tzHour = Number(match[9]);
      const tzMinute = Number(match[10]);
      if (tzHour > 23 || tzMinute > 59) return undefined;
    }
  }

  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return undefined;
  if (ms < PRODUCT_DETAIL_DATE_MIN_MS) return undefined;
  if (ms > Date.now() + PRODUCT_DETAIL_DATE_FUTURE_TOLERANCE_MS) {
    return undefined;
  }
  return new Date(ms).toISOString();
}

function sanitizePositiveInteractionCount(raw: unknown): number | null {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    raw <= 0 ||
    raw > MAX_INTERACTION_COUNT
  ) {
    return null;
  }
  return normalizeZero(raw);
}

export interface InteractionCounterJsonLdNode {
  readonly '@type': 'InteractionCounter';
  readonly interactionType:
    'https://schema.org/WriteAction' | 'https://schema.org/LikeAction';
  readonly userInteractionCount: number;
}

export interface ReviewerProfileJsonLdInput {
  readonly slug: string;
  readonly locale?: string | null;
  readonly displayName: string;
  readonly pageTitle?: string | null;
  readonly description?: string | null;
  readonly homeLabel?: string | null;
  readonly profileKind?: string | null;
  readonly hasExpertSource?: boolean;
  readonly avatarUrl?: string | null;
  readonly bio?: string | null;
  readonly expertSourceName?: string | null;
  readonly expertSourceDomain?: string | null;
  readonly createdAt?: string | null;
  readonly realReviews?: number | null;
  readonly citationCount?: number | null;
  readonly helpfulVotes?: number | null;
}

/**
 * Build Schema.org `@graph` JSON-LD for `/reviewers/[slug]` combining
 * `BreadcrumbList` (Home -> Profile), `ProfilePage` (with sanitized
 * `dateCreated`), and the profile's `mainEntity` (`Organization` for
 * external/verified expert publications with `expertSource`, or `Person` for
 * Rate members, enriched with `identifier` and authentic `interactionStatistic`)
 * using strictly sanitized public fields with zero PII (DOS/Rate#3778, #4055).
 */
export function buildReviewerProfileJsonLd(input: ReviewerProfileJsonLdInput) {
  const record = isPlainOrDelegatedRecord(input) ? input : null;
  const rawLocale = record ? ownProp(record, 'locale') : undefined;
  const safeLocale: SupportedSeoLocale = rawLocale === 'en' ? 'en' : 'vi';

  const rawSlug = record ? ownProp(record, 'slug') : undefined;
  const cleanedSlug =
    typeof rawSlug === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(rawSlug) &&
    !HAS_CONTROL_CHAR_RE.test(rawSlug) &&
    !HAS_FORMAT_CHAR_RE.test(rawSlug)
      ? rawSlug.trim()
      : '';
  const hasSafeSlug =
    cleanedSlug.length > 0 &&
    cleanedSlug.length <= 120 &&
    cleanedSlug !== '.' &&
    !UNSAFE_KEYS.has(cleanedSlug.toLowerCase()) &&
    !HAS_WHITESPACE_RE.test(cleanedSlug) &&
    !cleanedSlug.includes('/') &&
    !cleanedSlug.includes('\\') &&
    !cleanedSlug.includes('..') &&
    !cleanedSlug.includes('?') &&
    !cleanedSlug.includes('#') &&
    !cleanedSlug.includes('%') &&
    !cleanedSlug.includes('@');
  const candidateCanonicalUrl = hasSafeSlug
    ? normalizeCanonicalSiteUrl(`/reviewers/${encodeURIComponent(cleanedSlug)}`)
    : SITE_URL;
  const canonicalUrl = candidateCanonicalUrl.startsWith(
    `${SITE_URL}/reviewers/`
  )
    ? candidateCanonicalUrl
    : SITE_URL;
  const safeIdentifier =
    hasSafeSlug && canonicalUrl !== SITE_URL ? cleanedSlug : undefined;

  const safeDisplayName =
    cleanJsonLdText(record ? ownProp(record, 'displayName') : undefined, 160) ||
    cleanJsonLdText(safeIdentifier, 120) ||
    'Reviewer';
  const safePageTitle =
    cleanJsonLdText(record ? ownProp(record, 'pageTitle') : undefined, 200) ||
    safeDisplayName;
  const safeDescription = cleanJsonLdText(
    record ? ownProp(record, 'description') : undefined,
    500
  );
  const safeBio = cleanJsonLdText(
    record ? ownProp(record, 'bio') : undefined,
    400
  );
  const safeAvatarUrl = sanitizePublicHttpsUrl(
    record ? ownProp(record, 'avatarUrl') : undefined
  );
  const safeExpertSourceName = cleanJsonLdText(
    record ? ownProp(record, 'expertSourceName') : undefined,
    160
  );
  const safeExpertDomainUrl = sanitizeExternalDomainUrl(
    record ? ownProp(record, 'expertSourceDomain') : undefined
  );
  const safeDateCreated = sanitizeJsonLdIsoTimestamp(
    record ? ownProp(record, 'createdAt') : undefined
  );
  const rawProfileKind = record ? ownProp(record, 'profileKind') : undefined;
  const isKnownExpertProfile =
    rawProfileKind === 'external_expert' ||
    rawProfileKind === 'verified_expert';
  const hasExpertSource = record && ownProp(record, 'hasExpertSource') === true;
  const isOrganization =
    rawProfileKind !== 'rate_member' &&
    (isKnownExpertProfile ||
      hasExpertSource ||
      Boolean(safeExpertSourceName || safeExpertDomainUrl));

  const writeCount = sanitizePositiveInteractionCount(
    record
      ? isOrganization
        ? ownProp(record, 'citationCount')
        : ownProp(record, 'realReviews')
      : undefined
  );
  const likeCount = sanitizePositiveInteractionCount(
    record ? ownProp(record, 'helpfulVotes') : undefined
  );
  const interactionStatistic: InteractionCounterJsonLdNode[] = [];
  if (writeCount !== null) {
    appendItem(interactionStatistic, {
      '@type': 'InteractionCounter' as const,
      interactionType: 'https://schema.org/WriteAction' as const,
      userInteractionCount: writeCount,
    });
  }
  if (likeCount !== null) {
    appendItem(interactionStatistic, {
      '@type': 'InteractionCounter' as const,
      interactionType: 'https://schema.org/LikeAction' as const,
      userInteractionCount: likeCount,
    });
  }

  const entityId = `${canonicalUrl}#entity`;
  const entityNode = isOrganization
    ? {
        '@type': 'Organization' as const,
        '@id': entityId,
        ...(safeIdentifier ? { identifier: safeIdentifier } : {}),
        name: safeDisplayName,
        url: canonicalUrl,
        ...(safeBio ? { description: safeBio } : {}),
        ...(safeAvatarUrl ? { logo: safeAvatarUrl, image: safeAvatarUrl } : {}),
        ...(safeExpertDomainUrl ? { sameAs: [safeExpertDomainUrl] } : {}),
        ...(interactionStatistic.length > 0 ? { interactionStatistic } : {}),
      }
    : {
        '@type': 'Person' as const,
        '@id': entityId,
        ...(safeIdentifier ? { identifier: safeIdentifier } : {}),
        name: safeDisplayName,
        url: canonicalUrl,
        ...(safeBio ? { description: safeBio } : {}),
        ...(safeAvatarUrl ? { image: safeAvatarUrl } : {}),
        ...(interactionStatistic.length > 0 ? { interactionStatistic } : {}),
      };

  const defaultHomeLabel = safeLocale === 'vi' ? 'Trang chủ' : 'Home';
  const safeHomeLabel =
    cleanJsonLdText(record ? ownProp(record, 'homeLabel') : undefined, 80) ||
    defaultHomeLabel;
  const breadcrumb =
    canonicalUrl !== SITE_URL
      ? buildBreadcrumbListNode(
          [
            { name: safeHomeLabel, item: SITE_URL },
            { name: safeDisplayName, item: canonicalUrl },
          ],
          canonicalUrl
        )
      : undefined;

  const speakable = buildSpeakableSpecification(
    safeBio ? ['h1', '[data-speakable="reviewer-bio"]'] : ['h1']
  );

  const profilePageNode = {
    '@type': 'ProfilePage' as const,
    '@id': `${canonicalUrl}#webpage`,
    url: canonicalUrl,
    name: safePageTitle,
    ...(safeDescription ? { description: safeDescription } : {}),
    inLanguage: safeLocale,
    ...(safeDateCreated ? { dateCreated: safeDateCreated } : {}),
    isPartOf: buildRateWebSiteRef(),
    publisher: buildRateOrganizationRef(),
    ...(breadcrumb?.['@id']
      ? { breadcrumb: { '@id': breadcrumb['@id'] } }
      : {}),
    ...(speakable ? { speakable } : {}),
    mainEntity: { '@id': entityId },
  };

  const graph: Array<
    BreadcrumbListNode | typeof profilePageNode | typeof entityNode
  > = [];
  if (breadcrumb) appendItem(graph, breadcrumb);
  appendItem(graph, profilePageNode);
  appendItem(graph, entityNode);

  return {
    '@context': 'https://schema.org' as const,
    '@graph': graph,
  };
}

export interface ChainBranchJsonLdInput {
  readonly slug: string;
  readonly name: string;
  readonly display_name?: string | null;
  readonly category_slug?: string | null;
}

export interface ChainBranchesItemListJsonLdInput {
  readonly canonicalUrl: string;
  readonly chainName: string;
  readonly locale?: string | null;
  readonly branches: readonly ChainBranchJsonLdInput[];
  readonly totalBranches?: number | null;
  readonly maxItems?: number;
}

export interface ChainBranchesItemListJsonLd {
  readonly '@context': 'https://schema.org';
  readonly '@type': 'ItemList';
  readonly '@id': string;
  readonly url: string;
  readonly name: string;
  readonly numberOfItems: number;
  readonly about: { readonly '@id': string };
  readonly isPartOf: { readonly '@id': string };
  readonly itemListElement: SummaryItemListNode['itemListElement'];
}

/**
 * Build a `#1059` summary `ItemList` JSON-LD block for the branches of a brand
 * chain page (`/chains/[slug]`), linked to the primary `Organization` (`#entity`)
 * and `WebPage` (`#webpage`) nodes emitted by `buildProductDetailJsonLd`
 * (DOS/Rate#3791).
 *
 * Returns `null` when the canonical chain URL is invalid or no valid branch
 * URLs exist, so empty `ItemList` blocks are never emitted (DOS/Rate#3166).
 */
export function buildChainBranchesItemListJsonLd(
  input: ChainBranchesItemListJsonLdInput
): ChainBranchesItemListJsonLd | null {
  const record = isPlainOrDelegatedRecord(input) ? input : null;
  if (!record) return null;

  const rawCanonical = ownProp(record, 'canonicalUrl');
  const canonicalUrl =
    typeof rawCanonical === 'string'
      ? normalizeCanonicalSiteUrl(rawCanonical)
      : SITE_URL;
  if (
    !canonicalUrl.startsWith(`${SITE_URL}/chains/`) ||
    canonicalUrl === `${SITE_URL}/chains/`
  ) {
    return null;
  }

  const rawLocale = ownProp(record, 'locale');
  const safeLocale: SupportedSeoLocale = rawLocale === 'en' ? 'en' : 'vi';
  const safeChainName = cleanJsonLdText(ownProp(record, 'chainName'), 160);

  const rawMaxItems = ownProp(record, 'maxItems');
  const limit =
    typeof rawMaxItems === 'number' &&
    Number.isFinite(rawMaxItems) &&
    rawMaxItems > 0
      ? Math.min(50, Math.floor(normalizeZero(rawMaxItems)))
      : 15;

  const summaryItems: SummaryItemListInputItem[] = [];
  const seenUrls = new Set<string>();
  const rawBranches = ownProp(record, 'branches');
  forEachOwnArrayItem(rawBranches, (entry) => {
    if (!isPlainOrDelegatedRecord(entry)) return;
    const rawCat = ownProp(entry, 'category_slug');
    const cleanCat =
      typeof rawCat === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(rawCat) &&
      !HAS_CONTROL_CHAR_RE.test(rawCat)
        ? rawCat.trim().toLowerCase()
        : '';
    if (!cleanCat || !isCanonicalCategorySlug(cleanCat)) return;

    const rawSlug = ownProp(entry, 'slug');
    const cleanSlug =
      typeof rawSlug === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(rawSlug) &&
      !HAS_CONTROL_CHAR_RE.test(rawSlug)
        ? rawSlug.trim()
        : '';
    if (
      !cleanSlug ||
      cleanSlug.length > 200 ||
      cleanSlug === '.' ||
      cleanSlug.includes('..') ||
      cleanSlug.includes('/') ||
      cleanSlug.includes('\\') ||
      cleanSlug.includes('?') ||
      cleanSlug.includes('#') ||
      cleanSlug.includes('%') ||
      HAS_WHITESPACE_RE.test(cleanSlug) ||
      UNSAFE_KEYS.has(cleanSlug.toLowerCase())
    ) {
      return;
    }

    const branchUrl = sanitizeSiteUrl(
      normalizeCanonicalSiteUrl(`/${cleanCat}/${encodeURIComponent(cleanSlug)}`)
    );
    if (
      !branchUrl ||
      !branchUrl.startsWith(`${SITE_URL}/${cleanCat}/`) ||
      branchUrl === canonicalUrl ||
      seenUrls.has(branchUrl)
    ) {
      return;
    }

    const branchName =
      cleanJsonLdText(ownProp(entry, 'display_name'), 200) ||
      cleanJsonLdText(ownProp(entry, 'name'), 200);
    if (!branchName) return;

    seenUrls.add(branchUrl);
    appendItem(summaryItems, {
      name: branchName,
      url: branchUrl,
    });
    if (summaryItems.length >= limit) return false;
  });

  if (summaryItems.length === 0) return null;

  const listName = safeChainName
    ? safeLocale === 'vi'
      ? `Chi nhánh ${safeChainName}`
      : `${safeChainName} branches`
    : safeLocale === 'vi'
      ? 'Danh sách chi nhánh'
      : 'Chain branches';

  const summaryList = buildSummaryItemListNode({
    name: listName,
    items: summaryItems,
    maxItems: limit,
  });
  if (summaryList.itemListElement.length === 0) return null;

  const rawTotal = ownProp(record, 'totalBranches');
  const numberOfItems =
    typeof rawTotal === 'number' &&
    Number.isSafeInteger(rawTotal) &&
    rawTotal >= summaryList.numberOfItems &&
    rawTotal <= 10_000_000
      ? normalizeZero(rawTotal)
      : summaryList.numberOfItems;

  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    '@id': `${canonicalUrl}#branches`,
    url: `${canonicalUrl}#chain-branches-section`,
    name: summaryList.name,
    numberOfItems,
    about: { '@id': `${canonicalUrl}#entity` },
    isPartOf: { '@id': `${canonicalUrl}#webpage` },
    itemListElement: summaryList.itemListElement,
  };
}
