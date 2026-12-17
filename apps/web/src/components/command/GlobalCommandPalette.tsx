'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  SpriteIcon,
  type SpriteIconName,
} from '@/components/elementary/IconSprite';
import {
  isAssistantShortcutEvent,
  isRateAssistantEnabled,
  openAssistant,
} from '@/components/assistant/LazyAssistantHost';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeExternalHttpUrl,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  formatListingPrice,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import { useRouter } from '@/lib/navigation';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
  catalogRowSlug,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  resolveCompareExpertRating5Shown,
  resolveListingPriceCurrency,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatStarsText,
} from '@/lib/rating-display';
import {
  COMMAND_PALETTE_DIALOG_ID,
  consumeCommandPaletteReturnFocus,
} from './CommandPaletteHost';
import styles from './GlobalCommandPalette.module.css';

const SEARCH_DEBOUNCE_MS = 180;
const MIN_CATALOG_QUERY_LEN = 2;
const MAX_CATALOG_RESULTS = 5;
const DEFAULT_EMPTY_CATEGORY_LIMIT = 6;
const FILTERED_CATEGORY_LIMIT = 4;

const POPULAR_PALETTE_CATEGORIES: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'laptops',
  'tablets',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'restaurants',
  'cafes',
  'hotels',
  'banks',
  'cosmetics',
];

const EMBEDDED_HTTP_URL_RE = /https?:\/\/[^\s<>"'`]+/i;
const BARE_URL_CANDIDATE_RE =
  /^(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?:\/\S*)?$/i;
const TRAILING_URL_PUNCTUATION_RE = /[.,;:!?)'"\]]+$/;
const DIACRITIC_MARKS_RE = /[\u0300-\u036f]/g;

const RETAIL_DOMAIN_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['shopee.vn', 'Shopee'],
  ['shp.ee', 'Shopee'],
  ['lazada.vn', 'Lazada'],
  ['tiki.vn', 'Tiki'],
  ['tikinow.vn', 'Tiki'],
  ['tiktok.com', 'TikTok Shop'],
  ['thegioididong.com', 'TheGioiDiDong'],
  ['tgdd.vn', 'TheGioiDiDong'],
  ['dienmayxanh.com', 'DienMayXanh'],
  ['cellphones.com.vn', 'CellphoneS'],
  ['fptshop.com.vn', 'FPT Shop'],
  ['hoanghamobile.com', 'HoangHa Mobile'],
  ['phongvu.vn', 'PhongVu'],
  ['gearvn.com', 'GearVN'],
  ['hasaki.vn', 'Hasaki'],
  ['concung.com', 'ConCung'],
  ['nhathuoclongchau.com.vn', 'LongChau'],
  ['pharmacity.vn', 'Pharmacity'],
  ['amazon.com', 'Amazon'],
];

export interface DetectedRetailUrl {
  readonly url: string;
  readonly inspectHref: string;
  readonly platform: string;
  readonly host: string;
  readonly isPureUrl: boolean;
}

export interface CommandPaletteCategoryEntry {
  readonly slug: CanonicalCategorySlug;
  readonly label: string;
  readonly href: string;
}

export type CommandPaletteRatingSource = 'buyer' | 'expert';

export interface CommandPaletteProductEntry {
  readonly slug: string;
  readonly name: string;
  readonly brand: string;
  readonly categorySlug: CanonicalCategorySlug;
  readonly href: string;
  readonly priceLabel: string | null;
  readonly starsText: string | null;
  readonly stars5: number | null;
  readonly ratingSource: CommandPaletteRatingSource | null;
}

export type CommandPaletteGroupKind =
  'url' | 'catalog' | 'categories' | 'shortcuts';

export interface CommandPaletteOption {
  readonly id: string;
  readonly group: CommandPaletteGroupKind;
  readonly kind: 'navigate' | 'ask-ai';
  readonly title: string;
  readonly subtitle?: string;
  readonly href?: string;
  readonly starsText?: string | null;
  readonly trailText?: string | null;
  readonly kbd?: string;
  readonly icon: SpriteIconName;
  readonly accent?: boolean;
  readonly isUrlHighlight?: boolean;
}

export interface CommandPaletteCopy {
  readonly inspectUrlTitle: (platform: string) => string;
  readonly dealsLabel: string;
  readonly compareLabel: string;
  readonly intentWatchLabel: string;
  readonly leaderboardLabel: string;
  readonly inspectLabel: string;
  readonly askAiLabel: string;
  readonly searchInspectQuery: (query: string) => string;
}

function foldSearchText(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(DIACRITIC_MARKS_RE, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchRetailDomainLabel(hostname: string): string | null {
  const lower = hostname.toLowerCase().replace(/^www\./, '');
  for (const [domain, label] of RETAIL_DOMAIN_LABELS) {
    if (lower === domain || lower.endsWith(`.${domain}`)) {
      return label;
    }
  }
  return null;
}

/**
 * Detects an external product URL pasted into the command palette (full `http(s)://`,
 * mobile share text containing an embedded `http(s)://` link, or bare retail domain path
 * such as `shopee.vn/item-i.1.2`) and builds its 1-Enter `/inspect?url=...` jump target.
 * Rejects `javascript:`, `data:`, credentials, loopback/private hosts, and malformed inputs.
 */
export function detectCommandPaletteRetailUrl(
  rawInput: unknown
): DetectedRetailUrl | null {
  if (typeof rawInput !== 'string') return null;
  const cleaned = sanitizeInlineText(rawInput, 1_024, true);
  if (!cleaned) return null;

  let candidate = '';
  let isPureUrl = false;

  const embeddedMatch = EMBEDDED_HTTP_URL_RE.exec(cleaned);
  if (embeddedMatch && embeddedMatch[0]) {
    const rawMatched = embeddedMatch[0].replace(
      TRAILING_URL_PUNCTUATION_RE,
      ''
    );
    candidate = rawMatched;
    isPureUrl =
      rawMatched.length ===
      cleaned.replace(TRAILING_URL_PUNCTUATION_RE, '').length;
  } else if (
    !cleaned.includes(' ') &&
    cleaned.includes('/') &&
    BARE_URL_CANDIDATE_RE.test(cleaned)
  ) {
    const stripped = cleaned.replace(TRAILING_URL_PUNCTUATION_RE, '');
    const slashIdx = stripped.indexOf('/');
    const hostPart = slashIdx === -1 ? stripped : stripped.slice(0, slashIdx);
    const pathPart = slashIdx === -1 ? '' : stripped.slice(slashIdx);
    if (pathPart.length > 1 && matchRetailDomainLabel(hostPart) !== null) {
      candidate = `https://${stripped}`;
      isPureUrl = true;
    }
  }

  if (!candidate) return null;
  const safeUrl = safeExternalHttpUrl(candidate);
  if (!safeUrl) return null;

  let host = '';
  try {
    host = new URL(safeUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
  if (!host || host === 'rate.vn' || host.endsWith('.rate.vn')) {
    return null;
  }

  const platform = matchRetailDomainLabel(host) ?? host;
  return {
    url: safeUrl,
    inspectHref: `/inspect?url=${encodeURIComponent(safeUrl)}`,
    platform,
    host,
    isPureUrl,
  };
}

/**
 * Filters canonical category entries instantaneously (0ms network cost) using
 * accent-insensitive matching across localized labels and slug tokens.
 */
export function filterCommandPaletteCategories(
  rawQuery: unknown,
  categories: readonly CommandPaletteCategoryEntry[],
  limit?: number
): CommandPaletteCategoryEntry[] {
  const safeCategories: CommandPaletteCategoryEntry[] = [];
  forEachOwnArrayEntry(categories, 64, (entry) => {
    if (!isPlainRecord(entry)) return;
    const rawSlug = readSafeOwnProp(entry, 'slug');
    const rawLabel = readSafeOwnProp(entry, 'label');
    const rawHref = readSafeOwnProp(entry, 'href');
    if (
      !isCanonicalCategorySlug(rawSlug) ||
      typeof rawLabel !== 'string' ||
      !rawLabel.trim()
    ) {
      return;
    }
    safeCategories.push({
      slug: rawSlug,
      label: sanitizeInlineText(rawLabel, 120, true),
      href:
        typeof rawHref === 'string' &&
        /^\/(?![/\\])[^\s]*$/.test(rawHref) &&
        !/\p{Cc}/u.test(rawHref)
          ? rawHref
          : getCategoryRouteHref(rawSlug),
    });
  });

  const query = foldSearchText(sanitizeInlineText(rawQuery, 160, true));
  const maxItems =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), 38)
      : query
        ? FILTERED_CATEGORY_LIMIT
        : DEFAULT_EMPTY_CATEGORY_LIMIT;

  if (!query) {
    const bySlug = new Map<
      CanonicalCategorySlug,
      CommandPaletteCategoryEntry
    >();
    for (const item of safeCategories) {
      bySlug.set(item.slug, item);
    }
    const popular: CommandPaletteCategoryEntry[] = [];
    for (const slug of POPULAR_PALETTE_CATEGORIES) {
      if (popular.length >= maxItems) break;
      const found = bySlug.get(slug);
      if (found) popular.push(found);
    }
    for (const item of safeCategories) {
      if (popular.length >= maxItems) break;
      if (!popular.some((p) => p.slug === item.slug)) {
        popular.push(item);
      }
    }
    return popular;
  }

  const tokens = query.split(' ').filter(Boolean);
  const prefixMatches: CommandPaletteCategoryEntry[] = [];
  const substringMatches: CommandPaletteCategoryEntry[] = [];

  for (const item of safeCategories) {
    const foldedLabel = foldSearchText(item.label);
    const foldedSlug = foldSearchText(item.slug);
    const haystack = `${foldedLabel} ${foldedSlug}`;
    const allMatch = tokens.every((tok) => haystack.includes(tok));
    if (!allMatch) continue;
    if (foldedLabel.startsWith(query) || foldedSlug.startsWith(query)) {
      prefixMatches.push(item);
    } else {
      substringMatches.push(item);
    }
  }

  return [...prefixMatches, ...substringMatches].slice(0, maxItems);
}

/**
 * Parses `/api/v1/rate/products` JSON payload into prototype-safe command palette
 * product entries, deduplicating canonical Item URLs and converting all scores
 * strictly onto Rate's 5-star scale (`★ 4.8`, never `/10`).
 */
export function parseCommandPaletteProductsPayload(
  payload: unknown,
  locale: string,
  limit = MAX_CATALOG_RESULTS,
  expertLabel?: string
): CommandPaletteProductEntry[] {
  if (!isPlainRecord(payload)) return [];
  const rawData = readSafeOwnProp(payload, 'data');
  const maxItems =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), 20)
      : MAX_CATALOG_RESULTS;

  const seenHrefs = new Set<string>();
  const out: CommandPaletteProductEntry[] = [];

  forEachOwnArrayEntry(rawData, 32, (entry) => {
    if (out.length >= maxItems) return false;
    if (!isPlainRecord(entry)) return;

    const rawSlug = sanitizeInlineText(
      catalogRowSlug(entry as { slug: string; item_slug?: string }),
      200,
      false
    );
    if (
      !rawSlug ||
      UNSAFE_OBJECT_KEYS.has(rawSlug.toLowerCase()) ||
      HAS_LONE_SURROGATE_RE.test(rawSlug) ||
      HAS_CONTROL_CHAR_RE.test(rawSlug)
    ) {
      return;
    }

    const displayName = sanitizeInlineText(
      readSafeOwnProp(entry, 'display_name') ?? readSafeOwnProp(entry, 'name'),
      180,
      true
    );
    if (!displayName) return;

    const brand = sanitizeInlineText(readSafeOwnProp(entry, 'brand'), 80, true);
    const rawCategoryProp = sanitizeInlineText(
      readSafeOwnProp(entry, 'category_slug'),
      64,
      false
    ).toLowerCase();
    const categorySlug: CanonicalCategorySlug = isCanonicalCategorySlug(
      rawCategoryProp
    )
      ? rawCategoryProp
      : getMasterProductCategorySlug({
          slug: rawSlug,
          name: displayName,
          model:
            sanitizeInlineText(readSafeOwnProp(entry, 'model'), 120, true) ||
            null,
          category_id:
            sanitizeInlineText(
              readSafeOwnProp(entry, 'category_id'),
              64,
              false
            ) || null,
          metadata: isPlainRecord(readSafeOwnProp(entry, 'metadata'))
            ? (readSafeOwnProp(entry, 'metadata') as Record<string, unknown>)
            : null,
          specifications: isPlainRecord(
            readSafeOwnProp(entry, 'specifications')
          )
            ? (readSafeOwnProp(entry, 'specifications') as Record<
                string,
                unknown
              >)
            : null,
        });

    const href = getMasterProductHref({
      slug: rawSlug,
      name: displayName,
      metadata: { category_slug: categorySlug },
    });
    if (!href || href === `/${categorySlug}` || seenHrefs.has(href)) {
      return;
    }
    seenHrefs.add(href);

    let priceLabel: string | null = null;
    if (!isOrganizationCategorySlug(categorySlug)) {
      const currency = resolveListingPriceCurrency({
        currency:
          sanitizeInlineText(readSafeOwnProp(entry, 'currency'), 16, false) ||
          null,
        categorySlug,
        metadata: readSafeOwnProp(entry, 'metadata'),
      });
      const parsedMinPrice = parseSafeDecimalNumber(
        readSafeOwnProp(entry, 'min_price')
      );
      const safePrice =
        parsedMinPrice !== null
          ? sanitizeCurrencyPriceValue(parsedMinPrice, currency)
          : 0;
      if (
        safePrice > 0 &&
        (currency === 'PCT' || safePrice <= MAX_VALID_VND_PRICE)
      ) {
        const priceUnit =
          sanitizeInlineText(readSafeOwnProp(entry, 'price_unit'), 32, false) ||
          null;
        priceLabel = formatListingPrice(safePrice, currency, locale, {
          categorySlug,
          priceUnit,
        });
      }
    }

    const rawBuyer5 = parseSafeDecimalNumber(
      readSafeOwnProp(entry, 'rating_score_5')
    );
    const buyerStars5 =
      rawBuyer5 !== null && rawBuyer5 > 0 && rawBuyer5 <= 5
        ? displayedScore5(rawBuyer5)
        : 0;
    const rawExpertScore10 = readSafeOwnProp(entry, 'expert_score_10');
    const rawExpertRating = parseSafeDecimalNumber(
      readSafeOwnProp(entry, 'expert_rating')
    );
    const rawExpertScore = readSafeOwnProp(entry, 'expert_score');
    const expertStars5 =
      expertScore10ToStars5(rawExpertScore10) ??
      resolveCompareExpertRating5Shown({
        expert_rating: rawExpertRating,
      }) ??
      expertScore10ToStars5(rawExpertScore);
    const hasBuyerStars = buyerStars5 > 0;
    const hasExpertStars = expertStars5 !== null && expertStars5 > 0;
    const stars5 = hasBuyerStars
      ? buyerStars5
      : hasExpertStars
        ? expertStars5
        : null;
    const ratingSource: CommandPaletteRatingSource | null = hasBuyerStars
      ? 'buyer'
      : hasExpertStars
        ? 'expert'
        : null;
    const cleanExpertPrefix = sanitizeInlineText(expertLabel, 48, true);
    const rawStarsText =
      stars5 !== null ? formatStarsText(stars5, locale, 1) : null;
    const starsText =
      rawStarsText !== null && ratingSource === 'expert' && cleanExpertPrefix
        ? `${cleanExpertPrefix} ${rawStarsText}`
        : rawStarsText;

    out.push({
      slug: rawSlug,
      name: displayName,
      brand,
      categorySlug,
      href,
      priceLabel,
      starsText,
      stars5,
      ratingSource,
    });
  });

  return out;
}

/**
 * Pure cyclic keyboard navigation stepper for WCAG listbox option movement.
 */
export function stepCommandPaletteActiveIndex(
  currentIndex: number,
  totalCount: number,
  key: 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'
): number {
  if (!Number.isSafeInteger(totalCount) || totalCount <= 0) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return totalCount - 1;
  const safeCurrent =
    Number.isSafeInteger(currentIndex) &&
    currentIndex >= 0 &&
    currentIndex < totalCount
      ? currentIndex
      : -1;
  if (key === 'ArrowDown') {
    return safeCurrent < 0 ? 0 : (safeCurrent + 1) % totalCount;
  }
  return safeCurrent <= 0 ? totalCount - 1 : safeCurrent - 1;
}

export interface BuildCommandPaletteOptionsInput {
  readonly query: string;
  readonly detectedUrl: DetectedRetailUrl | null;
  readonly products: readonly CommandPaletteProductEntry[];
  readonly categories: readonly CommandPaletteCategoryEntry[];
  readonly categoryLabelsBySlug: ReadonlyMap<CanonicalCategorySlug, string>;
  readonly assistantEnabled: boolean;
  readonly copy: CommandPaletteCopy;
}

/**
 * Composes all 4 high-intent command palette flows in priority order:
 * 1. Smart retail URL detection -> 1-Enter `/inspect?url=...`
 * 2. Live catalog products (with 5-star ratings and localized prices)
 * 3. Instant localized category jumps
 * 4. Quick shortcuts (`/deals`, `/compare`, `/watchlist`, `/leaderboard`, `/inspect`)
 *    plus 1-keystroke handoff to Ask Rate AI and Shopping Intent Watch.
 */
export function buildCommandPaletteOptions({
  query,
  detectedUrl,
  products,
  categories,
  categoryLabelsBySlug,
  assistantEnabled,
  copy,
}: BuildCommandPaletteOptionsInput): CommandPaletteOption[] {
  const trimmedQuery = sanitizeInlineText(query, 200, true);
  const foldedQuery = foldSearchText(trimmedQuery);
  const options: CommandPaletteOption[] = [];

  // Flow 2: Smart retail URL 1-Enter jump to /inspect?url=...
  if (detectedUrl) {
    options.push({
      id: 'url-inspect-jump',
      group: 'url',
      kind: 'navigate',
      title: copy.inspectUrlTitle(detectedUrl.platform),
      subtitle: detectedUrl.url,
      href: detectedUrl.inspectHref,
      kbd: '↵',
      icon: 'shieldCheck',
      accent: true,
      isUrlHighlight: true,
    });
  }

  // Flow 1a: Live catalog product matches
  if (!detectedUrl?.isPureUrl) {
    for (const product of products) {
      const catLabel =
        categoryLabelsBySlug.get(product.categorySlug) ?? product.categorySlug;
      const metaParts: string[] = [];
      if (product.brand) metaParts.push(product.brand);
      if (catLabel) metaParts.push(catLabel);
      options.push({
        id: `prod-${product.categorySlug}-${product.slug}`,
        group: 'catalog',
        kind: 'navigate',
        title: product.name,
        subtitle: metaParts.join(' · '),
        href: product.href,
        starsText: product.starsText,
        trailText: product.priceLabel,
        icon: 'patchCheckFill',
      });
    }

    // Flow 1b: Instant localized category jumps
    for (const category of categories) {
      options.push({
        id: `cat-${category.slug}`,
        group: 'categories',
        kind: 'navigate',
        title: category.label,
        subtitle: category.href,
        href: category.href,
        icon: 'grid',
      });
    }
  }

  // Flow 3 & Flow 4: Quick route shortcuts + Ask Rate AI & Shopping Intent Watch handoff
  const staticShortcuts: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly href: string;
    readonly icon: SpriteIconName;
    readonly keywords: string;
    readonly accent?: boolean;
  }> = [
    {
      id: 'shortcut-deals',
      title: copy.dealsLabel,
      href: '/deals',
      icon: 'graphUpArrow',
      keywords: 'deals sale discount khuyen mai slevy',
    },
    {
      id: 'shortcut-compare',
      title: copy.compareLabel,
      href: '/compare',
      icon: 'arrowLeftRight',
      keywords: 'compare versus vs so sanh porovnat',
    },
    {
      id: 'shortcut-watchlist',
      title: copy.intentWatchLabel,
      href: '/watchlist',
      icon: 'bellFill',
      keywords: 'watchlist alert price watch intent canh bao gia hlidani',
      accent: true,
    },
    {
      id: 'shortcut-leaderboard',
      title: copy.leaderboardLabel,
      href: '/leaderboard',
      icon: 'star',
      keywords: 'leaderboard top ranking bang xep hang zebricek',
    },
    {
      id: 'shortcut-inspect',
      title: copy.inspectLabel,
      href: '/inspect',
      icon: 'shieldCheck',
      keywords: 'inspect link url check kiem tra link kontrola',
    },
  ];

  if (trimmedQuery.length >= MIN_CATALOG_QUERY_LEN && !detectedUrl?.isPureUrl) {
    options.push({
      id: 'shortcut-deep-inspect-query',
      group: 'shortcuts',
      kind: 'navigate',
      title: copy.searchInspectQuery(trimmedQuery),
      subtitle: '/inspect',
      href: `/inspect?q=${encodeURIComponent(trimmedQuery)}`,
      icon: 'shieldCheck',
    });
  }

  if (assistantEnabled) {
    options.push({
      id: 'shortcut-ask-ai',
      group: 'shortcuts',
      kind: 'ask-ai',
      title: copy.askAiLabel,
      kbd: '⌘J',
      icon: 'star',
      accent: true,
    });
  }

  for (const shortcut of staticShortcuts) {
    if (!foldedQuery || detectedUrl?.isPureUrl) {
      if (detectedUrl?.isPureUrl && shortcut.id !== 'shortcut-watchlist') {
        continue;
      }
      options.push({
        id: shortcut.id,
        group: 'shortcuts',
        kind: 'navigate',
        title: shortcut.title,
        subtitle: shortcut.href,
        href: shortcut.href,
        icon: shortcut.icon,
        accent: shortcut.accent,
      });
      continue;
    }

    const haystack = `${foldSearchText(shortcut.title)} ${shortcut.keywords}`;
    const queryTokens = foldedQuery.split(' ').filter(Boolean);
    const matchesKeyword = queryTokens.every((tok) => haystack.includes(tok));
    if (matchesKeyword || shortcut.id === 'shortcut-watchlist') {
      options.push({
        id: shortcut.id,
        group: 'shortcuts',
        kind: 'navigate',
        title: shortcut.title,
        subtitle: shortcut.href,
        href: shortcut.href,
        icon: shortcut.icon,
        accent: shortcut.accent,
      });
    }
  }

  return options;
}

export interface GlobalCommandPaletteProps {
  readonly initialQuery?: string;
  readonly onClose: () => void;
}

export default function GlobalCommandPalette({
  initialQuery = '',
  onClose,
}: GlobalCommandPaletteProps) {
  const tNav = useTranslations('rate.nav');
  const tStar = useTranslations('starRating');
  const locale = useLocale();
  const router = useRouter();
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const pressedOutsideRef = useRef(false);

  const [query, setQuery] = useState(() =>
    sanitizeInlineText(initialQuery, 500, true)
  );
  const [activeIndex, setActiveIndex] = useState(0);
  const [catalogResults, setCatalogResults] = useState<{
    readonly query: string;
    readonly items: readonly CommandPaletteProductEntry[];
  }>({ query: '', items: [] });
  const [isSearching, setIsSearching] = useState(false);

  const isFirstInitialQuerySyncRef = useRef(true);
  useEffect(() => {
    if (isFirstInitialQuerySyncRef.current) {
      isFirstInitialQuerySyncRef.current = false;
      return;
    }
    setQuery(sanitizeInlineText(initialQuery, 500, true));
    setActiveIndex(0);
  }, [initialQuery]);

  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Open native Top-Layer <dialog> on mount via showModal() and restore focus on unmount.
  // Only overwrite returnFocusRef when consumeCommandPaletteReturnFocus() returns a non-null
  // element so React Strict Mode double-mount never clobbers the saved trigger element.
  useEffect(() => {
    const consumed = consumeCommandPaletteReturnFocus();
    if (consumed) {
      returnFocusRef.current = consumed;
    }
    const dialog = dialogRef.current;
    if (dialog && !dialog.open && typeof dialog.showModal === 'function') {
      if (dialog.isConnected) {
        try {
          dialog.showModal();
        } catch {
          onCloseRef.current();
          return;
        }
      }
    }
    inputRef.current?.focus({ preventScroll: true });

    const handleNativeClose = () => {
      if (dialog && !dialog.open) {
        onCloseRef.current();
      }
    };
    dialog?.addEventListener('close', handleNativeClose);

    return () => {
      dialog?.removeEventListener('close', handleNativeClose);
      if (dialog?.open && typeof dialog.close === 'function') {
        try {
          dialog.close();
        } catch {
          // Ignore close errors during teardown.
        }
      }
      if (!skipFocusRestoreRef.current) {
        const target = returnFocusRef.current;
        if (target && target.isConnected) {
          try {
            target.focus({ preventScroll: true });
          } catch {
            // Ignore focus restoration errors.
          }
        }
      }
    };
  }, []);

  const detectedUrl = useMemo(
    () => detectCommandPaletteRetailUrl(query),
    [query]
  );

  const allCategories = useMemo<readonly CommandPaletteCategoryEntry[]>(() => {
    return ALL_CANONICAL_CATEGORY_SLUGS.map((slug) => ({
      slug,
      label: tNav(slug),
      href: getCategoryRouteHref(slug),
    }));
  }, [tNav]);

  const categoryLabelsBySlug = useMemo(() => {
    const map = new Map<CanonicalCategorySlug, string>();
    for (const entry of allCategories) {
      map.set(entry.slug, entry.label);
    }
    return map;
  }, [allCategories]);

  const filteredCategories = useMemo(
    () => filterCommandPaletteCategories(query, allCategories),
    [query, allCategories]
  );

  const trimmedQuery = useMemo(
    () => sanitizeInlineText(query, 160, true),
    [query]
  );

  const expertBadgeLabel = tStar('expertLabel');

  // Abortable debounced live catalog query against /api/v1/rate/products
  useEffect(() => {
    if (trimmedQuery.length < MIN_CATALOG_QUERY_LEN || detectedUrl?.isPureUrl) {
      setCatalogResults({ query: '', items: [] });
      setIsSearching(false);
      return;
    }

    const controller = new AbortController();
    setIsSearching(true);

    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({
          category: 'all',
          q: trimmedQuery,
          limit: '8',
          locale,
        });
        const response = await fetch(
          `/api/v1/rate/products?${params.toString()}`,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
            redirect: 'error',
            signal: controller.signal,
          }
        );
        if (!response.ok) {
          cancelUnreadResponseBody(response);
          if (!controller.signal.aborted) {
            setCatalogResults({ query: trimmedQuery, items: [] });
            setIsSearching(false);
          }
          return;
        }
        const json: unknown = await response.json();
        if (controller.signal.aborted) return;
        setCatalogResults({
          query: trimmedQuery,
          items: parseCommandPaletteProductsPayload(
            json,
            locale,
            MAX_CATALOG_RESULTS,
            expertBadgeLabel
          ),
        });
        setIsSearching(false);
      } catch {
        if (!controller.signal.aborted) {
          setCatalogResults({ query: trimmedQuery, items: [] });
          setIsSearching(false);
        }
      }
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [trimmedQuery, detectedUrl?.isPureUrl, locale, expertBadgeLabel]);

  const assistantEnabled = isRateAssistantEnabled();
  const activeProducts = useMemo<readonly CommandPaletteProductEntry[]>(
    () => (catalogResults.query === trimmedQuery ? catalogResults.items : []),
    [catalogResults, trimmedQuery]
  );

  const options = useMemo(
    () =>
      buildCommandPaletteOptions({
        query,
        detectedUrl,
        products: activeProducts,
        categories: filteredCategories,
        categoryLabelsBySlug,
        assistantEnabled,
        copy: {
          inspectUrlTitle: (platform) =>
            tNav('cmdInspectUrlTitle', { platform }),
          dealsLabel: tNav('cmdDealsLabel'),
          compareLabel: tNav('compare'),
          intentWatchLabel: tNav('cmdIntentWatch'),
          leaderboardLabel: tNav('leaderboard'),
          inspectLabel: tNav('inspect'),
          askAiLabel: tNav('cmdAskAi'),
          searchInspectQuery: (q) =>
            tNav('cmdSearchInspectQuery', { query: q }),
        },
      }),
    [
      query,
      detectedUrl,
      activeProducts,
      filteredCategories,
      categoryLabelsBySlug,
      assistantEnabled,
      tNav,
    ]
  );

  const clampedActiveIndex =
    options.length === 0
      ? -1
      : activeIndex >= 0 && activeIndex < options.length
        ? activeIndex
        : 0;

  const activeOption =
    clampedActiveIndex >= 0 ? options[clampedActiveIndex] : undefined;
  const activeDomId = activeOption
    ? `${baseId}-opt-${activeOption.id}`
    : undefined;

  useEffect(() => {
    if (!activeDomId || typeof document === 'undefined') return;
    try {
      const el = document.getElementById(activeDomId);
      el?.scrollIntoView({ block: 'nearest' });
    } catch {
      // Ignore scrollIntoView errors in non-visual test environments.
    }
  }, [activeDomId]);

  const executeOption = useCallback(
    (option: CommandPaletteOption | undefined) => {
      if (!option) return;
      if (option.kind === 'ask-ai') {
        skipFocusRestoreRef.current = true;
        onClose();
        openAssistant();
        return;
      }
      if (option.href) {
        skipFocusRestoreRef.current = true;
        onClose();
        router.push(option.href);
      }
    },
    [onClose, router]
  );

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (assistantEnabled && isAssistantShortcutEvent(event)) {
      event.preventDefault();
      event.stopPropagation();
      skipFocusRestoreRef.current = true;
      onClose();
      openAssistant();
      return;
    }
    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      if (options.length === 0) return;
      event.preventDefault();
      setActiveIndex((prev) =>
        stepCommandPaletteActiveIndex(
          prev >= 0 && prev < options.length ? prev : 0,
          options.length,
          event.key as 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'
        )
      );
      return;
    }
    if (event.key === 'Enter') {
      if (!activeOption) return;
      event.preventDefault();
      executeOption(activeOption);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };

  const isBackdropPointerEvent = (
    event: ReactPointerEvent<HTMLDialogElement>
  ): boolean => {
    const dialog = dialogRef.current;
    if (!dialog || event.target !== dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };

  const groupLabels: Readonly<Record<CommandPaletteGroupKind, string>> = {
    url: tNav('cmdGroupUrl'),
    catalog: tNav('cmdGroupCatalog'),
    categories: tNav('cmdGroupCategories'),
    shortcuts: tNav('cmdGroupShortcuts'),
  };

  return (
    <dialog
      ref={dialogRef}
      id={COMMAND_PALETTE_DIALOG_ID}
      data-testid="global-command-palette"
      aria-label={tNav('cmdDialogAria')}
      {...({ closedby: 'any' } as Record<string, string>)}
      className={styles.dialog}
      onPointerDown={(e) => {
        pressedOutsideRef.current = isBackdropPointerEvent(e);
      }}
      onPointerUp={(e) => {
        const shouldDismiss =
          pressedOutsideRef.current && isBackdropPointerEvent(e);
        pressedOutsideRef.current = false;
        if (shouldDismiss) {
          onClose();
        }
      }}
    >
      <div className={styles.panel}>
        <div className={styles.searchRow}>
          <span className={styles.searchIcon} aria-hidden="true">
            <svg
              viewBox="0 0 16 16"
              width="17"
              height="17"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="7" cy="7" r="4.75" />
              <path d="M10.5 10.5L14 14" />
            </svg>
          </span>
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-expanded={options.length > 0}
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-activedescendant={activeDomId}
            aria-label={tNav('cmdPlaceholder')}
            placeholder={tNav('cmdPlaceholder')}
            value={query}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-testid="cmd-palette-input"
            className={styles.input}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleInputKeyDown}
          />
          {query.length > 0 ? (
            <button
              type="button"
              data-testid="cmd-palette-clear"
              aria-label={tNav('cmdClearAria')}
              className={styles.iconBtn}
              onClick={() => {
                setQuery('');
                setActiveIndex(0);
                inputRef.current?.focus({ preventScroll: true });
              }}
            >
              <span aria-hidden="true">✕</span>
            </button>
          ) : null}
          <button
            type="button"
            data-testid="cmd-palette-close"
            aria-label={tNav('cmdCloseAria')}
            className={styles.iconBtn}
            onClick={onClose}
          >
            <span aria-hidden="true">Esc</span>
          </button>
        </div>

        <ul
          id={listboxId}
          role="listbox"
          aria-label={tNav('cmdDialogAria')}
          data-testid="cmd-palette-listbox"
          className={styles.list}
        >
          {isSearching && activeProducts.length === 0 ? (
            <li role="presentation" className={styles.statusMsg}>
              {tNav('cmdSearching')}
            </li>
          ) : null}

          {!isSearching &&
          trimmedQuery.length >= MIN_CATALOG_QUERY_LEN &&
          !detectedUrl &&
          activeProducts.length === 0 &&
          filteredCategories.length === 0 ? (
            <li role="presentation" className={styles.statusMsg}>
              {tNav('cmdEmpty')}
            </li>
          ) : null}

          {options.map((option, idx) => {
            const prevGroup = idx > 0 ? options[idx - 1]?.group : null;
            const showGroupHeader = option.group !== prevGroup;
            const isSelected = idx === clampedActiveIndex;
            const optionDomId = `${baseId}-opt-${option.id}`;
            const optionClasses = [
              styles.option,
              isSelected ? styles.optionActive : '',
              option.isUrlHighlight ? styles.optionUrl : '',
            ]
              .filter(Boolean)
              .join(' ');
            const iconClasses = [
              styles.optionIcon,
              option.accent ? styles.optionIconAccent : '',
            ]
              .filter(Boolean)
              .join(' ');

            return (
              <li key={option.id} role="presentation">
                {showGroupHeader ? (
                  <div className={styles.groupHeader} aria-hidden="true">
                    {groupLabels[option.group]}
                  </div>
                ) : null}
                <div
                  id={optionDomId}
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  data-testid={`cmd-option-${option.id}`}
                  className={optionClasses}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => {
                    // Keep combobox focus inside the search input on pointer press.
                    e.preventDefault();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      executeOption(option);
                    }
                  }}
                  onClick={() => executeOption(option)}
                >
                  <span className={styles.optionMain}>
                    <span className={iconClasses} aria-hidden="true">
                      <SpriteIcon name={option.icon} aria-hidden="true" />
                    </span>
                    <span className={styles.optionBody}>
                      <span className={styles.optionTitle}>{option.title}</span>
                      {option.subtitle ? (
                        <span className={styles.optionMeta}>
                          {option.subtitle}
                        </span>
                      ) : null}
                    </span>
                  </span>
                  {option.starsText || option.trailText || option.kbd ? (
                    <span className={styles.optionTrail}>
                      {option.starsText ? (
                        <span className={styles.starPill}>
                          {option.starsText}
                        </span>
                      ) : null}
                      {option.trailText ? (
                        <span>{option.trailText}</span>
                      ) : null}
                      {option.kbd ? (
                        <kbd className={styles.kbdHint} aria-hidden="true">
                          {option.kbd}
                        </kbd>
                      ) : null}
                    </span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>

        <div className={styles.footer}>
          <span>{tNav('cmdFooterHint')}</span>
          <kbd className={styles.kbdHint} aria-hidden="true">
            ⌘K
          </kbd>
        </div>
      </div>
    </dialog>
  );
}
