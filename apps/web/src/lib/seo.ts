import { collapseRun } from './locale-format';
import { isValidComboSlugToken } from './combo-cart-links';
import {
  MAX_VALID_VND_PRICE,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isRealEstateCategorySlug,
  isServiceCategorySlug,
} from './rate-domain-core';
import {
  isOfferStale,
  isOfferUnavailable,
  type OfferAvailability,
} from './product-market-stats';
/** The default share card for rate.vn links (1200x630, see scripts/og-image/rate-og.html). */
export const SHARE_IMAGE = {
  url: '/img/rate-og.png',
  width: 1200,
  height: 630,
  alt: 'Rate.vn',
} as const;

export const SITE_URL = 'https://rate.vn';

/** The longest title a search result shows uncut (DOS/Rate#765). */
export const MAX_TITLE_LENGTH = 65;

/** The longest meta description a search result shows uncut (DOS/Rate#793). */
export const MAX_DESCRIPTION_LENGTH = 160;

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
  if (!Array.isArray(candidates)) return '';
  const rawMax = typeof max === 'number' ? max : NaN;
  const limit = Number.isFinite(rawMax)
    ? Math.max(1, Math.min(1000, Math.floor(rawMax)))
    : MAX_TITLE_LENGTH;
  const cleanedCandidates = candidates
    .slice(0, 50)
    .map((c) =>
      typeof c === 'string'
        ? c
            .slice(0, 2000)
            .replace(/\p{Cc}+/gu, ' ')
            .replace(/\s+/g, (run) => collapseRun(run, locale))
            .trim()
        : ''
    )
    .filter(Boolean);
  for (const candidate of cleanedCandidates) {
    if (candidate.length <= limit) return candidate;
  }
  const last = cleanedCandidates[cleanedCandidates.length - 1];
  if (!last) return '';
  // Whole code points, so an emoji is never split, within the same UTF-16
  // length the candidates are measured in.
  let cut = '';
  for (const ch of last) {
    if (cut.length + ch.length > limit - 1) break;
    cut += ch;
  }
  const space = cut.lastIndexOf(' ');
  const kept = (space > limit / 2 ? cut.slice(0, space) : cut)
    // No dangling joiner such as "vs" before the ellipsis.
    .replace(/(?<!\s)\s+(vs|và|-|\+|\||:)$/u, '')
    .trimEnd();
  return `${kept}…`;
}

// A category word a display title puts before the brand ("Laptop Apple MacBook ...", "Đồng hồ
// thông minh Apple Watch ..."): the first thing a long name can lose without losing the product.
const GENERIC_NAME_PREFIX_RE =
  /^(?:đồng hồ thông minh|smart ?watch|tai nghe(?: không dây)?|laptop|máy tính bảng|tablet|điện thoại(?: thông minh)?|smartphone|màn hình|smart ?tivi|tivi|tủ lạnh|máy giặt|điều hòa|máy lọc không khí|máy ảnh)\s+/iu;
// A trailing token that tells two variants apart: a size, a storage or a refresh rate.
const VARIANT_UNIT_TOKEN_RE =
  /^(?:\d+(?:[.,]\d+)?(?:gb|tb|mm|cm|hz|w|l|kg|"|″)|\d+(?:gb|tb)(?:\/\d+(?:gb|tb))+|inch|in)$/iu;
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
  return typeof value === 'string'
    ? value
        .replace(/\p{Cc}+/gu, ' ')
        .replace(/\s+/g, (run) => collapseRun(run, locale))
        .trim()
    : '';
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
  const limit = Number.isFinite(max) ? Math.max(1, Math.floor(max)) : 0;
  if (clean.length <= limit) return clean;
  const base = stripGenericNamePrefix(clean);
  if (base.length <= limit) return base;

  const tokens = base.split(' ');
  const tail: string[] = [];
  while (tokens.length > 2 && tail.length < 3) {
    const last = tokens[tokens.length - 1]!;
    // A bare number counts only as the size of the unit word after it ("14" before "inch").
    const sizeOfUnit =
      BARE_NUMBER_RE.test(last) &&
      tail[0] !== undefined &&
      /^(?:inch|in)$/iu.test(tail[0]);
    if (!VARIANT_UNIT_TOKEN_RE.test(last) && !sizeOfUnit) break;
    tail.unshift(tokens.pop()!);
  }
  let tailText = tail.join(' ');
  let headBudget = limit - (tailText ? tailText.length + 2 : 1);
  // A tail that leaves the head too little room loses its last tokens (the storage after the
  // screen size), so "14 inch" still tells "… 14 inch 36GB/2TB" from "… 16 inch 36GB/2TB".
  while (tail.length > 1 && headBudget < MIN_HEAD_WITH_TAIL) {
    tail.pop();
    tailText = tail.join(' ');
    headBudget = limit - (tailText.length + 2);
  }
  if (headBudget < 8) {
    // No room for both: the head, the name, wins.
    tokens.push(...tail);
    tailText = '';
    headBudget = limit - 1;
  }
  let head = '';
  let greedyCount = 0;
  for (const token of tokens) {
    const next = head ? `${head} ${token}` : token;
    if (next.length > headBudget) break;
    head = next;
    greedyCount += 1;
  }
  const middleElided = tryMiddleElideVariant(
    tokens,
    greedyCount,
    tailText,
    limit
  );
  if (middleElided) return middleElided;

  if (!head) {
    // One long word: whole code points, as fitTitle cuts.
    for (const ch of tokens[0] ?? '') {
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
  const allowed = new Array<number>(items.length).fill(0);
  let pending = items.map((_, i) => i);
  while (pending.length > 0) {
    const share = Math.floor(remaining / pending.length);
    const small = pending.filter((i) => items[i]!.length <= share);
    if (small.length === 0) {
      let extra = remaining - share * pending.length;
      for (const i of pending) {
        allowed[i] = share + (extra > 0 ? 1 : 0);
        if (extra > 0) extra -= 1;
      }
      break;
    }
    for (const i of small) {
      allowed[i] = items[i]!.length;
      remaining -= items[i]!.length;
    }
    pending = pending.filter((i) => !small.includes(i));
  }
  return items.map((name, i) => shortenName(name, allowed[i]!, locale));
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
        !/^(?:inch|in)$/iu.test(tokensB[common + 1] ?? '') &&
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
  const separator = ' vs ';
  const clean = names
    .slice(0, 8)
    .map((n) => shortenName(n, 1000, locale))
    .filter(Boolean);
  if (clean.length === 0) return '';
  if (clean.join(separator).length <= max) return clean.join(separator);

  const working = clean.map((n) => stripGenericNamePrefix(n));
  if (working.join(separator).length <= max) return working.join(separator);

  const brand0 = working[0]!.split(' ')[0] ?? '';
  const brandStripped = new Array<boolean>(working.length).fill(false);
  if (brand0) {
    const brand0Lower = brand0.toLowerCase();
    for (let i = 1; i < working.length; i++) {
      const parts = working[i]!.split(' ');
      if (parts.length >= 3 && parts[0]!.toLowerCase() === brand0Lower) {
        working[i] = parts.slice(1).join(' ');
        brandStripped[i] = true;
      }
    }
  }
  if (working.join(separator).length <= max) return working.join(separator);

  const baseDistinct = distinctSideCount(working, brand0, brandStripped);
  const withoutGpu = working.map((n) =>
    n.replace(GPU_CORE_COUNT_RE, '').replace(/\s+/g, ' ').trim()
  );
  if (distinctSideCount(withoutGpu, brand0, brandStripped) === baseDistinct) {
    for (let i = 0; i < working.length; i++) working[i] = withoutGpu[i]!;
  }
  if (working.join(separator).length <= max) return working.join(separator);

  const withoutTrailingStorage = working.map(stripTrailingStorageAfterSize);
  if (
    distinctSideCount(withoutTrailingStorage, brand0, brandStripped) ===
    baseDistinct
  ) {
    for (let i = 0; i < working.length; i++) {
      working[i] = withoutTrailingStorage[i]!;
    }
  }
  if (working.join(separator).length <= max) return working.join(separator);

  const direct = allocateAndShortenNames(working, max, separator, locale);
  if (working.length < 2) return direct.join(separator);

  const collapsed = [...working];
  const keptTailTokens = new Map<number, readonly string[]>();
  const tokens0All = working[0]!.split(' ');
  for (let i = 1; i < working.length; i++) {
    const tokens0 = brandStripped[i] ? tokens0All.slice(1) : tokens0All;
    const tokensI = working[i]!.split(' ');
    const common = countSharedPrefixTokens(tokens0, tokensI);
    if (
      common >= 2 &&
      tokensI.slice(0, common).join(' ').length >= 8 &&
      tokensI.length - common >= 2
    ) {
      const tailSlice = tokensI.slice(common);
      collapsed[i] = `… ${tailSlice.join(' ')}`;
      keptTailTokens.set(i, tailSlice);
    }
  }
  if (keptTailTokens.size === 0) return direct.join(separator);

  const withPrefixCollapsed = allocateAndShortenNames(
    collapsed,
    max,
    separator,
    locale
  );
  const collapsedClean = Array.from(keptTailTokens.keys()).every(
    (i) => !withPrefixCollapsed[i]!.startsWith('……')
  );
  const directLostDistinction =
    collapsedClean &&
    (distinctSideCount(direct, brand0, brandStripped) < baseDistinct ||
      Array.from(keptTailTokens.entries()).some(([i, tailSlice]) => {
        const dTokens = new Set(direct[i]!.toLowerCase().split(' '));
        const cTokens = new Set(
          withPrefixCollapsed[i]!.toLowerCase().split(' ')
        );
        return tailSlice.some(
          (t) => cTokens.has(t.toLowerCase()) && !dTokens.has(t.toLowerCase())
        );
      }));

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
  const locale = input.locale ?? undefined;
  const cleanPlaceTitle =
    typeof input.placeTitle === 'string' ? input.placeTitle.trim() : '';
  if (cleanPlaceTitle) {
    return {
      title: cleanPlaceTitle,
      openGraphTitle: cleanPlaceTitle,
      twitterTitle: cleanPlaceTitle,
    };
  }

  const normalizedCategorySlug =
    typeof input.categorySlug === 'string'
      ? input.categorySlug.replace(/^\/+/, '').trim().toLowerCase()
      : '';
  if (normalizedCategorySlug === 'chains') {
    const chainCandidates = [
      typeof input.chainTitleFull === 'string' ? input.chainTitleFull : '',
      typeof input.chainTitleShort === 'string' ? input.chainTitleShort : '',
      `${input.name} | Rate.vn`,
      shortenName(input.name, MAX_TITLE_LENGTH, locale),
    ].filter(Boolean);
    const chainTitle = fitTitle(chainCandidates, MAX_TITLE_LENGTH, locale);
    return {
      title: chainTitle,
      openGraphTitle: chainTitle,
      twitterTitle: chainTitle,
    };
  }

  const title = fitTitle(
    [
      ...(input.hasPrice && Array.isArray(input.priceCandidates)
        ? input.priceCandidates
        : []),
      `${input.name} | Rate.vn`,
      // A long name keeps its size and storage when it is cut (DOS/Rate#2252).
      shortenName(input.name, MAX_TITLE_LENGTH, locale),
    ],
    undefined,
    locale
  );
  return {
    title,
    openGraphTitle: input.productOgTitle,
  };
}

/**
 * Structured data needs absolute URLs; Next only resolves metadata URLs
 * against metadataBase (DOS/Rate#738).
 */
export function absoluteUrl(pathOrUrl: string): string {
  if (typeof pathOrUrl !== 'string') return SITE_URL;
  const cleaned = pathOrUrl.replace(/\p{Cc}+/gu, '').trim();
  if (!cleaned || cleaned.length > 2048 || /\s/.test(cleaned)) return SITE_URL;
  if (
    cleaned.startsWith('//') ||
    cleaned.startsWith('/\\') ||
    cleaned.startsWith('\\')
  ) {
    return SITE_URL;
  }
  try {
    const isAbsolute = /^https?:\/\//i.test(cleaned);
    if (
      !isAbsolute &&
      (cleaned.includes('\\') || /(?:^|\/)\.\.(?:\/|$)/.test(cleaned))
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
      /^\d+(?:\.\d+){3}$/.test(host) ||
      /\.(?:local|internal|localhost)$/i.test(host) ||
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
] as const;

/**
 * Organization and WebSite JSON-LD for the home page (DOS/Rate#738).
 * `knowsAbout` is free text, so the home page passes it in the page language
 * (`rate.seo.knowsAbout1..4`, DOS/Rate#2797); without it the English list is used.
 */
export function siteJsonLd(
  locale: string,
  description: string,
  knowsAbout?: readonly string[]
) {
  const safeLocale = locale === 'en' || locale === 'cs' ? locale : 'vi';
  const safeDescription =
    typeof description === 'string'
      ? description
          .replace(/\p{Cc}+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 500)
      : '';
  const safeKnowsAbout: string[] = [];
  if (Array.isArray(knowsAbout)) {
    for (let i = 0; i < knowsAbout.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(knowsAbout, i)) continue;
      let rawEntry: unknown;
      try {
        rawEntry = knowsAbout[i];
      } catch {
        continue;
      }
      const cleanEntry = cleanJsonLdText(rawEntry, 200);
      if (cleanEntry) safeKnowsAbout.push(cleanEntry);
    }
  }
  const organizationId = `${SITE_URL}/#organization`;
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': organizationId,
        name: 'Rate.vn',
        url: SITE_URL,
        logo: absoluteUrl('/icon.png'),
        sameAs: ['https://github.com/DOS/Rate'],
        publishingPrinciples: `${SITE_URL}/about-us`,
        areaServed: 'VN',
        contactPoint: {
          '@type': 'ContactPoint',
          contactType: 'customer support',
          email: 'security@rate.vn',
          url: `${SITE_URL}/contact-us`,
        },
        knowsAbout:
          safeKnowsAbout.length > 0 ? safeKnowsAbout : [...SITE_KNOWS_ABOUT_EN],
      },
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: 'Rate.vn',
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

const OG_LOCALES: Record<string, string> = {
  vi: 'vi_VN',
  en: 'en_US',
  cs: 'cs_CZ',
};

export const OG_TRUTH_CARD_WIDTH = 1200;
export const OG_TRUTH_CARD_HEIGHT = 630;
export const SOCIAL_TRUTH_CARD_WIDTH = 1080;
export const SOCIAL_TRUTH_CARD_HEIGHT = 1350;

export const OG_COMBO_SHIPPING_PRESETS = [
  0, 15_000, 20_000, 25_000, 30_000, 40_000, 50_000, 100_000,
] as const;

export type OgComboShippingPreset = (typeof OG_COMBO_SHIPPING_PRESETS)[number];

export function isOgComboShippingPreset(
  value: unknown
): value is OgComboShippingPreset {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    (OG_COMBO_SHIPPING_PRESETS as readonly number[]).includes(value)
  );
}

export function isOgComboMinTrust(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 100 &&
    value % 5 === 0
  );
}

export function isOgComboMaxStores(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= 5
  );
}

export type OgTruthCardLocale = 'vi' | 'en' | 'cs';
export type OgTruthCardFormat = 'og' | 'social';

export type OgTruthCardTarget =
  | {
      readonly type: 'product';
      readonly slug: string;
      readonly variant?: string | null;
      readonly locale?: string | null;
      readonly format?: OgTruthCardFormat;
      readonly download?: boolean;
    }
  | {
      readonly type: 'versus';
      readonly versus: string;
      readonly locale?: string | null;
      readonly format?: OgTruthCardFormat;
      readonly download?: boolean;
    }
  | {
      readonly type: 'deals';
      readonly locale?: string | null;
      readonly format?: OgTruthCardFormat;
      readonly download?: boolean;
    }
  | {
      readonly type: 'combo';
      readonly items: readonly string[];
      readonly officialOnly?: boolean;
      readonly minTrust?: number;
      readonly maxStores?: number;
      readonly shippingVnd?: number;
      readonly locale?: string | null;
      readonly format?: OgTruthCardFormat;
      readonly download?: boolean;
    };

const OG_CATALOG_SLUG_REGEX = /^(?=.*[a-zA-Z0-9])[a-zA-Z0-9._-]+$/;
const OG_VERSUS_SIDE_LEADING_RE = /^[a-zA-Z0-9]/;
const OG_VARIANT_KEY_REGEX = /^[a-z0-9][a-z0-9-]{0,40}$/;
const DISALLOWED_OG_SLUG_TOKENS = new Set([
  'null',
  'undefined',
  'nan',
  'na',
  'none',
  'infinity',
  '-infinity',
  'true',
  'false',
  '__proto__',
  'constructor',
  'prototype',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);

export function normalizeOgLocale(locale: unknown): OgTruthCardLocale {
  const cleaned =
    typeof locale === 'string'
      ? locale
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  return cleaned === 'en' || cleaned === 'cs' ? cleaned : 'vi';
}

export function isValidOgSlug(slug: unknown, maxLength = 120): boolean {
  if (typeof slug !== 'string') return false;
  const safeMax =
    typeof maxLength === 'number' && Number.isFinite(maxLength) && maxLength > 0
      ? Math.min(240, Math.floor(maxLength))
      : 120;
  if (
    !slug ||
    slug.length > safeMax ||
    /[\s\p{Cc}\p{Cf}]/u.test(slug) ||
    slug in Object.prototype
  ) {
    return false;
  }
  const lower = slug.toLowerCase();
  return (
    OG_CATALOG_SLUG_REGEX.test(slug) &&
    (!slug.includes('.') || OG_VERSUS_SIDE_LEADING_RE.test(slug)) &&
    !slug.startsWith('.') &&
    !/^0+$/.test(slug) &&
    !slug.endsWith('.') &&
    !slug.includes('..') &&
    !DISALLOWED_OG_SLUG_TOKENS.has(lower)
  );
}

export function isValidOgVariantKey(variant: unknown): variant is string {
  return (
    typeof variant === 'string' &&
    OG_VARIANT_KEY_REGEX.test(variant) &&
    !(variant in Object.prototype) &&
    !DISALLOWED_OG_SLUG_TOKENS.has(variant)
  );
}

export function parseOgVersusPair(
  versus: unknown,
  maxSlugLength = 120,
  keepCase = false
): [string, string] | null {
  if (typeof versus !== 'string') return null;
  const trimmed = versus.replace(/\p{Cc}+/gu, '').trim();
  const safeMax =
    typeof maxSlugLength === 'number' &&
    Number.isFinite(maxSlugLength) &&
    maxSlugLength > 0
      ? Math.min(240, Math.floor(maxSlugLength))
      : 120;
  if (!trimmed || trimmed.length > safeMax * 2 + 4 || /\s/.test(trimmed)) {
    return null;
  }
  const parts = trimmed.split(/-vs-/i);
  if (parts.length !== 2) return null;
  const rawA = parts[0] ?? '';
  const rawB = parts[1] ?? '';
  const sideA = keepCase ? rawA : rawA.toLowerCase();
  const sideB = keepCase ? rawB : rawB.toLowerCase();
  if (
    !isValidOgSlug(sideA, safeMax) ||
    !isValidOgSlug(sideB, safeMax) ||
    !OG_VERSUS_SIDE_LEADING_RE.test(sideA) ||
    !OG_VERSUS_SIDE_LEADING_RE.test(sideB) ||
    sideA.toLowerCase() === sideB.toLowerCase()
  ) {
    return null;
  }
  return [sideA, sideB];
}

export function buildOgTruthCardPath(target: OgTruthCardTarget): string {
  if (!target || typeof target !== 'object') return SHARE_IMAGE.url;
  const locale = normalizeOgLocale(target.locale);
  const format: OgTruthCardFormat =
    target.format === 'social' ? 'social' : 'og';
  const params = new URLSearchParams();

  if (target.type === 'product') {
    const cleanSlug =
      typeof target.slug === 'string'
        ? target.slug.replace(/\p{Cc}+/gu, '').trim()
        : '';
    if (!isValidOgSlug(cleanSlug)) return SHARE_IMAGE.url;
    params.set('type', 'product');
    params.set('slug', cleanSlug);
    if (typeof target.variant === 'string' && target.variant.trim()) {
      const cleanVar = target.variant.trim().toLowerCase();
      if (!isValidOgVariantKey(cleanVar)) return SHARE_IMAGE.url;
      params.set('variant', cleanVar);
    }
  } else if (target.type === 'versus') {
    const pair = parseOgVersusPair(target.versus, 120, true);
    if (!pair) return SHARE_IMAGE.url;
    params.set('type', 'versus');
    params.set('versus', `${pair[0]}-vs-${pair[1]}`);
  } else if (target.type === 'deals') {
    params.set('type', 'deals');
  } else if (target.type === 'combo') {
    if (!Array.isArray(target.items)) return SHARE_IMAGE.url;
    const cleanItems: string[] = [];
    const seenLower = new Set<string>();
    for (const raw of target.items) {
      if (typeof raw !== 'string') return SHARE_IMAGE.url;
      const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
      if (!isValidOgSlug(cleaned, 120) || !isValidComboSlugToken(cleaned)) {
        return SHARE_IMAGE.url;
      }
      const lower = cleaned.toLowerCase();
      if (seenLower.has(lower)) return SHARE_IMAGE.url;
      seenLower.add(lower);
      cleanItems.push(cleaned);
    }
    if (cleanItems.length < 2 || cleanItems.length > 5) {
      return SHARE_IMAGE.url;
    }
    if (
      target.officialOnly !== undefined &&
      typeof target.officialOnly !== 'boolean'
    ) {
      return SHARE_IMAGE.url;
    }
    const officialOnly = Boolean(target.officialOnly);
    const minTrust = target.minTrust ?? 80;
    const maxStores = target.maxStores ?? 3;
    const shippingVnd = target.shippingVnd ?? 0;
    if (
      !isOgComboMinTrust(minTrust) ||
      !isOgComboMaxStores(maxStores) ||
      !isOgComboShippingPreset(shippingVnd)
    ) {
      return SHARE_IMAGE.url;
    }
    params.set('type', 'combo');
    params.set('items', cleanItems.join(','));
    params.set('officialOnly', officialOnly ? '1' : '0');
    params.set('minTrust', String(minTrust));
    params.set('maxStores', String(maxStores));
    params.set('shippingVnd', String(shippingVnd));
  } else {
    return SHARE_IMAGE.url;
  }

  params.set('locale', locale);
  if (format === 'social') {
    params.set('format', 'social');
  }
  if (target.download === true) {
    params.set('download', '1');
  }
  return `/api/v1/rate/og?${params.toString()}`;
}

export function buildOgTruthCardImage(
  target: OgTruthCardTarget & { readonly alt?: string | null }
) {
  const relPath = buildOgTruthCardPath(target);
  if (relPath === SHARE_IMAGE.url) {
    return SHARE_IMAGE;
  }
  const safeAlt =
    typeof target.alt === 'string'
      ? target.alt
          .replace(/\p{Cc}+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 160) || 'Rate.vn'
      : 'Rate.vn';
  const isSocial = target.format === 'social';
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
  return images.length > 0 ? [...images] : [cardImageUrl];
}

export function defaultTwitterCard(
  image:
    | {
        readonly url: string;
        readonly width?: number;
        readonly height?: number;
        readonly alt?: string;
      }
    | string = SHARE_IMAGE
) {
  return {
    card: 'summary_large_image' as const,
    site: '@rate_vn',
    images: [image],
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
  const cleanLocale =
    typeof locale === 'string'
      ? locale
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  const resolvedOgLocale = Object.hasOwn(OG_LOCALES, cleanLocale)
    ? OG_LOCALES[cleanLocale]!
    : OG_LOCALES.vi;
  return {
    type: 'website' as const,
    siteName: 'Rate.vn',
    locale: resolvedOgLocale,
    images: [SHARE_IMAGE],
  };
}

/**
 * A page's own Open Graph block: the shared base fields plus `og:url`, which is the page's
 * canonical URL (DOS/Rate#2254). Next fills the title and description from the page's own.
 */
export function pageOpenGraph(locale: string, url: string) {
  return { ...defaultOpenGraph(locale), url };
}

export type StaticPageType =
  'WebPage' | 'AboutPage' | 'ContactPage' | 'FAQPage' | 'CollectionPage';

export interface FaqEntry {
  readonly question: string;
  readonly answer: string;
}

function truncateCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trimEnd();
}

export function cleanJsonLdText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const collapsed = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateCodePoints(collapsed, max);
}

function isPlainJsonLdRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeJsonLdOwnProp(obj: Record<string, unknown>, key: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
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
  const clean = categorySlug
    .replace(/\p{Cc}+/gu, '')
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
  if (!Array.isArray(lines)) return undefined;
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(20, Math.floor(maxItems))
      : 5;
  const seen = new Set<string>();
  const items: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(lines, i)) continue;
    let line: unknown;
    try {
      line = lines[i];
    } catch {
      continue;
    }
    const clean = cleanJsonLdText(line, 240);
    if (!clean) continue;
    const dedupeKey = clean.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    items.push(clean);
    if (items.length >= limit) break;
  }
  if (items.length === 0) return undefined;
  return {
    '@type': 'ItemList',
    itemListElement: items.map((name, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name,
    })),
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
  if (!isPlainJsonLdRecord(raw)) return undefined;
  if (safeJsonLdOwnProp(raw, '@type') !== 'ItemList') return undefined;
  const rawElements = safeJsonLdOwnProp(raw, 'itemListElement');
  if (!Array.isArray(rawElements)) return undefined;
  const names: string[] = [];
  for (let i = 0; i < rawElements.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(rawElements, i)) continue;
    let entry: unknown;
    try {
      entry = rawElements[i];
    } catch {
      continue;
    }
    if (!isPlainJsonLdRecord(entry)) continue;
    const name = safeJsonLdOwnProp(entry, 'name');
    if (typeof name === 'string') {
      names.push(name);
    }
  }
  return buildProductNotesItemList(names, maxItems);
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
    readonly '@type': 'Person';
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

const ISO_DATE_ONLY_OR_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function sanitizeIsoDatePublished(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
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
  if (!Array.isArray(reviews)) return [];
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(20, Math.floor(maxItems))
      : 3;
  const out: VerifiedReviewJsonLdNode[] = [];
  for (let i = 0; i < reviews.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(reviews, i)) continue;
    let review: unknown;
    try {
      review = reviews[i];
    } catch {
      continue;
    }
    if (!isPlainJsonLdRecord(review)) {
      continue;
    }
    if (safeJsonLdOwnProp(review, 'include_in_rating') !== true) continue;
    const verdict = safeJsonLdOwnProp(review, 'verdict');
    if (
      verdict === 'fake' ||
      verdict === 'suspicious' ||
      verdict === 'unanalyzed'
    ) {
      continue;
    }
    const helpfulnessWeight = safeJsonLdOwnProp(review, 'helpfulness_weight');
    if (
      helpfulnessWeight !== undefined &&
      helpfulnessWeight !== null &&
      (typeof helpfulnessWeight !== 'number' ||
        !Number.isFinite(helpfulnessWeight) ||
        helpfulnessWeight <= 0)
    ) {
      continue;
    }
    const authorName = cleanJsonLdText(
      safeJsonLdOwnProp(review, 'author_name'),
      120
    );
    if (!authorName) continue;
    const rawRatingProp = safeJsonLdOwnProp(review, 'rating_star');
    const rawRating =
      typeof rawRatingProp === 'number' ? rawRatingProp : Number.NaN;
    if (!Number.isFinite(rawRating) || rawRating < 1 || rawRating > 5) {
      continue;
    }
    const ratingValue = Number(rawRating.toFixed(2));
    const reviewBody =
      cleanJsonLdText(safeJsonLdOwnProp(review, 'writer_verdict'), 500) ||
      cleanJsonLdText(safeJsonLdOwnProp(review, 'comment'), 500);
    if (!reviewBody) continue;
    const datePublished = sanitizeIsoDatePublished(
      safeJsonLdOwnProp(review, 'created_at')
    );
    const rawPros = safeJsonLdOwnProp(review, 'writer_pros');
    const rawCons = safeJsonLdOwnProp(review, 'writer_cons');
    const positiveNotes = Array.isArray(rawPros)
      ? buildProductNotesItemList(rawPros)
      : undefined;
    const negativeNotes = Array.isArray(rawCons)
      ? buildProductNotesItemList(rawCons)
      : undefined;
    out.push({
      '@type': 'Review',
      author: {
        '@type': 'Person',
        name: authorName,
      },
      ...(datePublished ? { datePublished } : {}),
      reviewRating: {
        '@type': 'Rating',
        ratingValue,
        bestRating: 5,
        worstRating: 1,
      },
      reviewBody,
      ...(positiveNotes ? { positiveNotes } : {}),
      ...(negativeNotes ? { negativeNotes } : {}),
    });
    if (out.length >= limit) break;
  }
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
  if (!Array.isArray(reviews)) return [];
  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.min(20, Math.floor(maxItems))
      : 3;
  const out: VerifiedReviewJsonLdNode[] = [];
  for (let i = 0; i < reviews.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(reviews, i)) continue;
    let entry: unknown;
    try {
      entry = reviews[i];
    } catch {
      continue;
    }
    if (!isPlainJsonLdRecord(entry)) continue;
    if (safeJsonLdOwnProp(entry, '@type') !== 'Review') continue;
    const rawAuthor = safeJsonLdOwnProp(entry, 'author');
    if (!isPlainJsonLdRecord(rawAuthor)) continue;
    if (safeJsonLdOwnProp(rawAuthor, '@type') !== 'Person') continue;
    const authorName = cleanJsonLdText(
      safeJsonLdOwnProp(rawAuthor, 'name'),
      120
    );
    if (!authorName) continue;
    const rawRatingObj = safeJsonLdOwnProp(entry, 'reviewRating');
    if (!isPlainJsonLdRecord(rawRatingObj)) continue;
    const rawBest = safeJsonLdOwnProp(rawRatingObj, 'bestRating');
    if (rawBest !== undefined && rawBest !== 5) continue;
    const rawWorst = safeJsonLdOwnProp(rawRatingObj, 'worstRating');
    if (rawWorst !== undefined && rawWorst !== 1) continue;
    const rawRatingVal = safeJsonLdOwnProp(rawRatingObj, 'ratingValue');
    if (
      typeof rawRatingVal !== 'number' ||
      !Number.isFinite(rawRatingVal) ||
      rawRatingVal < 1 ||
      rawRatingVal > 5
    ) {
      continue;
    }
    const reviewBody = cleanJsonLdText(
      safeJsonLdOwnProp(entry, 'reviewBody'),
      500
    );
    if (!reviewBody) continue;
    const datePublished = sanitizeIsoDatePublished(
      safeJsonLdOwnProp(entry, 'datePublished')
    );
    const positiveNotes = sanitizeProductNotesItemList(
      safeJsonLdOwnProp(entry, 'positiveNotes')
    );
    const negativeNotes = sanitizeProductNotesItemList(
      safeJsonLdOwnProp(entry, 'negativeNotes')
    );
    out.push({
      '@type': 'Review',
      author: {
        '@type': 'Person',
        name: authorName,
      },
      ...(datePublished ? { datePublished } : {}),
      reviewRating: {
        '@type': 'Rating',
        ratingValue: Number(rawRatingVal.toFixed(2)),
        bestRating: 5,
        worstRating: 1,
      },
      reviewBody,
      ...(positiveNotes ? { positiveNotes } : {}),
      ...(negativeNotes ? { negativeNotes } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export interface JsonLdOfferInput {
  readonly price_current?: number | null;
  readonly currency?: string | null;
  readonly availability?: OfferAvailability | null;
  readonly platform?: string | null;
  readonly observed_at?: string | null;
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
  readonly itemCondition?: 'https://schema.org/NewCondition';
  readonly seller: {
    readonly '@type': 'Organization';
    readonly name: string;
  };
}

function sanitizeHttpsOfferUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
  if (!cleaned || cleaned.length > 2048 || /\s/.test(cleaned)) return null;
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
      /^\d+(?:\.\d+){3}$/.test(host) ||
      /\.(?:local|internal|localhost)$/i.test(host) ||
      Boolean(parsed.port)
    ) {
      return null;
    }
    return cleaned;
  } catch {
    return null;
  }
}

/**
 * Validate and sanitize top current VND retail offers for Schema.org
 * `AggregateOffer.offers` (DOS/Rate#2689).
 */
export function sanitizeJsonLdOffers(
  offers: readonly JsonLdOfferInput[],
  isPhysicalProduct: boolean,
  maxOffers = 5
): SanitizedJsonLdOfferNode[] {
  if (!Array.isArray(offers)) return [];
  const limit =
    typeof maxOffers === 'number' && Number.isFinite(maxOffers) && maxOffers > 0
      ? Math.min(20, Math.floor(maxOffers))
      : 5;
  const valid: SanitizedJsonLdOfferNode[] = [];
  for (const offer of offers) {
    if (!offer || typeof offer !== 'object' || Array.isArray(offer)) continue;
    if (isOfferUnavailable(offer) || isOfferStale(offer)) continue;
    if (
      offer.currency !== undefined &&
      offer.currency !== null &&
      offer.currency !== 'VND'
    ) {
      continue;
    }
    const price =
      typeof offer.price_current === 'number'
        ? offer.price_current
        : Number.NaN;
    if (!Number.isFinite(price) || price <= 0 || price > MAX_VALID_VND_PRICE) {
      continue;
    }
    const safeUrl = sanitizeHttpsOfferUrl(offer.url);
    if (!safeUrl) continue;
    const sellerName = cleanJsonLdText(offer.merchant?.name, 120);
    if (!sellerName) continue;
    valid.push({
      '@type': 'Offer',
      priceCurrency: 'VND',
      price,
      availability: 'https://schema.org/InStock',
      url: safeUrl,
      ...(isPhysicalProduct
        ? { itemCondition: 'https://schema.org/NewCondition' }
        : {}),
      seller: {
        '@type': 'Organization',
        name: sellerName,
      },
    });
  }
  valid.sort((a, b) => a.price - b.price);
  return valid.slice(0, limit);
}

/**
 * JSON-LD for a static or utility page (DOS/Rate#2254): a `WebPage` (or its `AboutPage`,
 * `ContactPage`, `CollectionPage` or `FAQPage` subtype) that belongs to the site's `WebSite`
 * and names the `Organization`, by the `@id`s the home page defines. A `FAQPage` lists its
 * questions as `mainEntity`; an entry with an empty question or answer is left out, and
 * with none left the page stays a plain `WebPage`.
 */
export function staticPageJsonLd(input: {
  readonly type: StaticPageType;
  readonly path: string;
  readonly name: string;
  readonly description: string;
  readonly locale: string;
  readonly faq?: readonly FaqEntry[];
}) {
  const locale =
    input.locale === 'en' || input.locale === 'cs' ? input.locale : 'vi';
  const url = absoluteUrl(input.path);
  const questions = (input.faq ?? [])
    .map((entry) => ({
      question: cleanJsonLdText(entry.question, 300),
      answer: cleanJsonLdText(entry.answer, 1000),
    }))
    .filter((entry) => entry.question && entry.answer);
  const type =
    input.type === 'FAQPage' && questions.length === 0 ? 'WebPage' : input.type;
  return {
    '@context': 'https://schema.org',
    '@type': type,
    '@id': `${url}#webpage`,
    url,
    name: cleanJsonLdText(input.name, 200),
    description: cleanJsonLdText(input.description, 500),
    inLanguage: locale,
    isPartOf: { '@id': `${SITE_URL}/#website` },
    publisher: { '@id': `${SITE_URL}/#organization` },
    ...(type === 'FAQPage'
      ? {
          mainEntity: questions.map((entry) => ({
            '@type': 'Question',
            name: entry.question,
            acceptedAnswer: { '@type': 'Answer', text: entry.answer },
          })),
        }
      : {}),
  };
}

function sanitizeSiteUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
  if (
    !cleaned ||
    cleaned.length > 2048 ||
    /\s/.test(cleaned) ||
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
  readonly itemListElement: ReadonlyArray<{
    readonly '@type': 'ListItem';
    readonly position: number;
    readonly name: string;
    readonly item: string;
  }>;
}

/**
 * Build a Schema.org `BreadcrumbList` node with trimmed names and validated
 * `https://rate.vn` URLs (DOS/Rate#2695). Returns `undefined` when empty.
 */
export function buildBreadcrumbListNode(
  items: readonly BreadcrumbListInputItem[]
): BreadcrumbListNode | undefined {
  if (!Array.isArray(items)) return undefined;
  const valid: { name: string; item: string }[] = [];
  for (const entry of items) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const name = cleanJsonLdText(entry.name, 200);
    const item = sanitizeSiteUrl(entry.item);
    if (!name || !item) continue;
    valid.push({ name, item });
  }
  if (valid.length === 0) return undefined;
  return {
    '@type': 'BreadcrumbList',
    itemListElement: valid.map((entry, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: entry.name,
      item: entry.item,
    })),
  };
}

/**
 * Build Schema.org `@graph` JSON-LD for `/developers` combining
 * `BreadcrumbList` and `WebAPI` (DOS/Rate#2695).
 */
export function developersWebApiJsonLd(options: {
  readonly locale: string;
  readonly name: string;
  readonly description: string;
  readonly homeLabel: string;
  readonly developersLabel: string;
}) {
  const safeLocale =
    options.locale === 'en' || options.locale === 'cs' ? options.locale : 'vi';
  const breadcrumb = buildBreadcrumbListNode([
    { name: options.homeLabel, item: SITE_URL },
    { name: options.developersLabel, item: `${SITE_URL}/developers` },
  ]);
  const webApiNode = {
    '@type': 'WebAPI' as const,
    '@id': `${SITE_URL}/developers#webapi`,
    name: cleanJsonLdText(options.name, 200),
    description: cleanJsonLdText(options.description, 500),
    url: `${SITE_URL}/api/v1/rate/openapi.json`,
    documentation: `${SITE_URL}/developers`,
    termsOfService: `${SITE_URL}/privacy-policy`,
    inLanguage: safeLocale,
    provider: { '@id': `${SITE_URL}/#organization` },
  };
  return {
    '@context': 'https://schema.org' as const,
    '@graph': [...(breadcrumb ? [breadcrumb] : []), webApiNode],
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
  const limit =
    typeof options.maxItems === 'number' &&
    Number.isFinite(options.maxItems) &&
    options.maxItems > 0
      ? Math.min(50, Math.floor(options.maxItems))
      : 15;
  const valid: { name: string; url: string }[] = [];
  if (Array.isArray(options.items)) {
    for (const entry of options.items) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const itemName = cleanJsonLdText(entry.name, 200);
      const itemUrl = sanitizeSiteUrl(entry.url);
      if (!itemName || !itemUrl) continue;
      valid.push({ name: itemName, url: itemUrl });
      if (valid.length >= limit) break;
    }
  }
  const cleanDescription = options.description
    ? cleanJsonLdText(options.description, 500)
    : '';
  return {
    '@type': 'ItemList',
    name: cleanJsonLdText(options.name, 200),
    ...(cleanDescription ? { description: cleanDescription } : {}),
    numberOfItems: valid.length,
    itemListElement: valid.map((entry, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: entry.name,
      url: entry.url,
    })),
  };
}

/**
 * Validate and normalize an external `http:`/`https:` URL for JSON-LD fields
 * such as `OnlineStore.sameAs` (DOS/Rate#2714). Rejects non-strings,
 * embedded credentials, non-HTTP schemes, localhost, and private/link-local IPs.
 */
export function safeExternalHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/\p{Cc}+/gu, ' ').trim();
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (
      !host ||
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.localhost') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.startsWith('[') ||
      !host.includes('.')
    ) {
      return null;
    }
    return parsed.toString().slice(0, 500);
  } catch {
    return null;
  }
}

export interface MerchantDetailJsonLdInput {
  readonly id: string;
  readonly name: string;
  readonly description?: string | null;
  readonly externalUrl?: string | null;
  readonly homeLabel: string;
  readonly merchantsLabel: string;
  readonly ratingStar?: number | null;
  readonly totalReviews?: number | null;
  readonly recentReviews?: readonly JsonLdReviewInput[] | null;
  readonly reviews?: readonly JsonLdReviewInput[] | null;
}

/**
 * Build Schema.org `@graph` JSON-LD for a merchant profile page combining
 * `BreadcrumbList` and hardened `OnlineStore` (DOS/Rate#2714, #2989).
 */
export function buildMerchantDetailJsonLd(input: MerchantDetailJsonLdInput) {
  const record = isPlainJsonLdRecord(input) ? input : null;
  const rawIdVal = record ? safeJsonLdOwnProp(record, 'id') : undefined;
  const rawId =
    typeof rawIdVal === 'string'
      ? rawIdVal.replace(/\p{Cc}+/gu, '').trim()
      : '';
  const canonicalUrl = rawId
    ? absoluteUrl(`/merchants/${encodeURIComponent(rawId)}`)
    : absoluteUrl('/merchants');
  const safeName = cleanJsonLdText(
    record ? safeJsonLdOwnProp(record, 'name') : undefined,
    200
  );
  const safeDescription = cleanJsonLdText(
    record ? safeJsonLdOwnProp(record, 'description') : undefined,
    500
  );
  const safeSameAs = safeExternalHttpUrl(
    record ? safeJsonLdOwnProp(record, 'externalUrl') : undefined
  );
  const rawRatingStar = record
    ? safeJsonLdOwnProp(record, 'ratingStar')
    : undefined;
  const rawTotalReviews = record
    ? safeJsonLdOwnProp(record, 'totalReviews')
    : undefined;
  const hasAggregateRating =
    typeof rawRatingStar === 'number' &&
    Number.isFinite(rawRatingStar) &&
    rawRatingStar > 0 &&
    rawRatingStar <= 5 &&
    typeof rawTotalReviews === 'number' &&
    Number.isSafeInteger(rawTotalReviews) &&
    rawTotalReviews > 0;
  const rawReviews = record
    ? (safeJsonLdOwnProp(record, 'recentReviews') ??
      safeJsonLdOwnProp(record, 'reviews'))
    : undefined;
  const safeReviews = Array.isArray(rawReviews)
    ? buildVerifiedReviewJsonLdNodes(rawReviews, 3)
    : [];

  const homeLabelVal = record
    ? safeJsonLdOwnProp(record, 'homeLabel')
    : undefined;
  const merchantsLabelVal = record
    ? safeJsonLdOwnProp(record, 'merchantsLabel')
    : undefined;
  const breadcrumb = buildBreadcrumbListNode([
    {
      name: typeof homeLabelVal === 'string' ? homeLabelVal : '',
      item: SITE_URL,
    },
    {
      name: typeof merchantsLabelVal === 'string' ? merchantsLabelVal : '',
      item: absoluteUrl('/merchants'),
    },
    { name: safeName, item: canonicalUrl },
  ]);

  const onlineStoreNode = {
    '@type': 'OnlineStore' as const,
    name: safeName,
    url: canonicalUrl,
    areaServed: 'VN' as const,
    ...(safeDescription ? { description: safeDescription } : {}),
    ...(safeSameAs ? { sameAs: [safeSameAs] } : {}),
    ...(hasAggregateRating
      ? {
          aggregateRating: {
            '@type': 'AggregateRating' as const,
            ratingValue: Number((rawRatingStar as number).toFixed(2)),
            reviewCount: rawTotalReviews as number,
            bestRating: 5,
            worstRating: 1,
          },
        }
      : {}),
    ...(safeReviews.length > 0 ? { review: safeReviews } : {}),
  };

  return {
    '@context': 'https://schema.org' as const,
    '@graph': [...(breadcrumb ? [breadcrumb] : []), onlineStoreNode],
  };
}
