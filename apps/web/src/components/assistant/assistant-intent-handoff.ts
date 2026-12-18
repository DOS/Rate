import {
  MAX_RAM_GB,
  MAX_SHOPPING_INTENT_QUERY_LENGTH,
  MAX_STORAGE_GB,
  MIN_RAM_GB,
  MIN_STORAGE_GB,
  buildCriteriaSignature,
  getSavedShoppingIntents,
  hasActiveShoppingIntentCriteria,
  sanitizeShoppingIntentCriteriaClient,
  saveShoppingIntent,
} from '@/components/watchlist/shopping-intent-store';
import {
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { formatListingPrice } from '@/lib/locale-format';
import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
  ShoppingIntentSummaryChip,
  ShoppingIntentSummaryKind,
} from '@/lib/shopping-intent-types';
import type { AssistantChatMessage } from './AssistantSidebar';

export type AssistantIntentLocale = 'vi' | 'en' | 'cs';
export type AssistantIntentCallerTier = 'guest' | 'user' | null;
export type AssistantIntentParseErrorKind =
  'invalid' | 'rate_limit' | 'generic';

export const ASSISTANT_INTENT_BUDGET_STEP_VND = 5_000_000;
export const ASSISTANT_INTENT_MIN_BUDGET_VND = 2_000_000;
export const ASSISTANT_INTENT_DEFAULT_BUDGET_VND = 20_000_000;
export const MAX_ASSISTANT_INTENT_QUERY_LEN = MAX_SHOPPING_INTENT_QUERY_LENGTH;

const MAX_PREVIEW_SUMMARY_CHIPS = 16;
const MAX_PARSE_RESPONSE_CHARS = 65_536;
const MIN_SHOPPING_QUERY_ALNUM_LEN = 3;
const STRICT_POSITIVE_INT_RE = /^[1-9]\d{0,11}$/;
const STRICT_STARS_RE = /^[0-5](?:\.\d)?$/;
const COMBINING_MARKS_RE = /\p{M}+/gu;

export const WATCHLIST_INTENT_HANDOFF_QUERY_KEYS = [
  'intent',
  'edited',
  'cat',
  'minPrice',
  'maxPrice',
  'ram',
  'storage',
  'brands',
  'trusted',
  'genuine',
  'stars',
  'kw',
] as const;
const EDGE_PUNCT_RE = /^[\s.,!?;:'"`~()[\]{}<>-]+|[\s.,!?;:'"`~()[\]{}<>-]+$/g;
const VALID_CHIP_KINDS: ReadonlySet<ShoppingIntentSummaryKind> = new Set([
  'category',
  'budget',
  'ram',
  'storage',
  'brand',
  'trusted',
  'deal',
  'rating',
  'keyword',
]);

const NON_SHOPPING_GREETINGS: ReadonlySet<string> = new Set([
  'hi',
  'hello',
  'hey',
  'ok',
  'okay',
  'oke',
  'okie',
  'yes',
  'no',
  'thanks',
  'thank you',
  'thx',
  'nice',
  'good',
  'great',
  'xin chao',
  'chao',
  'chao ban',
  'chao shop',
  'cam on',
  'cam on ban',
  'cam on nhieu',
  'khong',
  'khong co gi',
  'duoc',
  'tot',
  'ahoj',
  'cau',
  'dobry den',
  'diky',
  'dekuji',
  'ano',
  'ne',
]);

export interface AssistantIntentWatchHandoffParams {
  readonly query: string;
  readonly edited?: boolean;
  readonly criteria?: ShoppingIntentCriteria;
  readonly maxPriceVnd?: number;
  readonly trustedMerchantsOnly?: boolean;
  readonly genuineDealsOnly?: boolean;
}

export type AssistantIntentParseResult =
  | {
      readonly ok: true;
      readonly query: string;
      readonly criteria: ShoppingIntentCriteria;
      readonly summaryChips: ShoppingIntentSummaryChip[];
    }
  | {
      readonly ok: false;
      readonly aborted?: boolean;
      readonly errorKind: AssistantIntentParseErrorKind;
    };

export type AssistantIntentSaveResult =
  | {
      readonly ok: true;
      readonly saved: SavedShoppingIntent;
      readonly handoffHref: string;
      readonly duplicate: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: 'invalid' | 'storage_unavailable';
      readonly handoffHref: string;
    };

export interface AssistantIntentCopy {
  readonly triggerBtn: string;
  readonly triggerAria: string;
  readonly previewTitle: string;
  readonly previewRegionAria: string;
  readonly queryInputAria: string;
  readonly queryPlaceholder: string;
  readonly parseBtn: string;
  readonly parsingStatus: string;
  readonly budgetDownBtn: string;
  readonly budgetUpBtn: string;
  readonly budgetSet20MBtn: string;
  readonly trustedToggleBtn: string;
  readonly genuineToggleBtn: string;
  readonly saveBtn: string;
  readonly savingBtn: string;
  readonly guestSaveLocalBtn: string;
  readonly openWatchlistBtn: string;
  readonly guestOpenWatchlistBtn: string;
  readonly guestHint: string;
  readonly savedBanner: string;
  readonly savedDuplicateBanner: string;
  readonly savedWatchlistLink: string;
  readonly storageFallbackError: string;
  readonly errorInvalid: string;
  readonly errorRateLimit: string;
  readonly errorGeneric: string;
  readonly removeChipAriaPrefix: string;
  readonly chipTrustedLabel: string;
  readonly chipGenuineLabel: string;
  readonly chipBudgetMaxPrefix: string;
  readonly chipBudgetRangeSep: string;
  readonly chipBudgetMinPrefix: string;
}

const ASSISTANT_INTENT_COPY: Readonly<
  Record<AssistantIntentLocale, AssistantIntentCopy>
> = {
  vi: {
    triggerBtn: 'Lưu theo dõi săn deal',
    triggerAria: 'Lưu nhu cầu mua sắm hiện tại vào theo dõi săn deal',
    previewTitle: 'Theo dõi săn deal từ hội thoại',
    previewRegionAria: 'Xem trước tiêu chí theo dõi săn deal',
    queryInputAria: 'Chỉnh sửa nhu cầu mua sắm cần theo dõi',
    queryPlaceholder: 'Ví dụ: Laptop dưới 25 triệu, RAM 32GB, gian hàng uy tín',
    parseBtn: 'Cập nhật',
    parsingStatus: 'Đang tách tiêu chí săn deal...',
    budgetDownBtn: '-5 triệu',
    budgetUpBtn: '+5 triệu',
    budgetSet20MBtn: '<= 20 triệu',
    trustedToggleBtn: 'Gian hàng uy tín',
    genuineToggleBtn: 'Giá giảm thật',
    saveBtn: 'Lưu trên trình duyệt',
    savingBtn: 'Đang lưu...',
    guestSaveLocalBtn: 'Lưu trên trình duyệt',
    openWatchlistBtn: 'Mở Watchlist',
    guestOpenWatchlistBtn: 'Mở theo dõi trên Watchlist',
    guestHint:
      'Mở trực tiếp trên Watchlist hoặc lưu trên trình duyệt này, không cần đăng nhập.',
    savedBanner: 'Đã lưu theo dõi săn deal trên trình duyệt này.',
    savedDuplicateBanner: 'Đã cập nhật theo dõi săn deal trên trình duyệt này.',
    savedWatchlistLink: 'Xem trên Watchlist ->',
    storageFallbackError:
      'Trình duyệt đang chặn lưu cục bộ. Mở Watchlist để giữ nguyên tiêu chí.',
    errorInvalid:
      'Chưa tách được tiêu chí rõ ràng. Hãy thêm sản phẩm, ngân sách hoặc cấu hình.',
    errorRateLimit: 'Bạn thao tác hơi nhanh. Vui lòng thử lại sau vài giây.',
    errorGeneric:
      'Chưa phân tích được tiêu chí lúc này. Bạn vẫn có thể mở trực tiếp trên Watchlist.',
    removeChipAriaPrefix: 'Gỡ tiêu chí',
    chipTrustedLabel: 'Chỉ gian hàng uy tín',
    chipGenuineLabel: 'Chỉ giá giảm thật',
    chipBudgetMaxPrefix: 'Dưới',
    chipBudgetRangeSep: 'đến',
    chipBudgetMinPrefix: 'Từ',
  },
  en: {
    triggerBtn: 'Save shopping watch',
    triggerAria: 'Save the current shopping query as a deal watch alert',
    previewTitle: 'Shopping watch from chat',
    previewRegionAria: 'Shopping watch criteria preview',
    queryInputAria: 'Edit shopping query to watch',
    queryPlaceholder:
      'Example: Laptop under 25M VND, 32GB RAM, verified stores',
    parseBtn: 'Update',
    parsingStatus: 'Parsing deal criteria...',
    budgetDownBtn: '-5M VND',
    budgetUpBtn: '+5M VND',
    budgetSet20MBtn: '<= 20M VND',
    trustedToggleBtn: 'Verified stores',
    genuineToggleBtn: 'Genuine deals',
    saveBtn: 'Save in browser',
    savingBtn: 'Saving...',
    guestSaveLocalBtn: 'Save in browser',
    openWatchlistBtn: 'Open Watchlist',
    guestOpenWatchlistBtn: 'Open watch in Watchlist',
    guestHint:
      'Open directly in Watchlist or save in this browser with no sign-in required.',
    savedBanner: 'Deal watch saved in this browser.',
    savedDuplicateBanner: 'Deal watch updated in this browser.',
    savedWatchlistLink: 'Open Watchlist ->',
    storageFallbackError:
      'Browser storage is blocked. Open Watchlist directly to carry your criteria.',
    errorInvalid:
      'Could not extract clear criteria yet. Add a product type, budget, or spec.',
    errorRateLimit: 'Too many requests. Please try again in a few seconds.',
    errorGeneric:
      'Could not parse criteria right now. You can still open this query in Watchlist.',
    removeChipAriaPrefix: 'Remove criterion',
    chipTrustedLabel: 'Trusted stores only',
    chipGenuineLabel: 'Genuine deals only',
    chipBudgetMaxPrefix: 'Under',
    chipBudgetRangeSep: 'to',
    chipBudgetMinPrefix: 'From',
  },
  cs: {
    triggerBtn: 'Uložit hlídání slev',
    triggerAria: 'Uložit aktuální nákupní dotaz do hlídání slev',
    previewTitle: 'Hlídání slev z chatu',
    previewRegionAria: 'Náhled kritérií hlídání slev',
    queryInputAria: 'Upravit nákupní dotaz pro hlídání',
    queryPlaceholder:
      'Například: Notebook pod 25 mil. ₫, 32GB RAM, ověřené obchody',
    parseBtn: 'Aktualizovat',
    parsingStatus: 'Rozpoznávám kritéria slev...',
    budgetDownBtn: '-5 mil. ₫',
    budgetUpBtn: '+5 mil. ₫',
    budgetSet20MBtn: '<= 20 mil. ₫',
    trustedToggleBtn: 'Ověřené obchody',
    genuineToggleBtn: 'Reálné slevy',
    saveBtn: 'Uložit v prohlížeči',
    savingBtn: 'Ukládám...',
    guestSaveLocalBtn: 'Uložit v prohlížeči',
    openWatchlistBtn: 'Otevřít sledování',
    guestOpenWatchlistBtn: 'Otevřít hlídání ve sledování',
    guestHint:
      'Otevřete přímo ve sledování cen nebo uložte v tomto prohlížeči bez přihlášení.',
    savedBanner: 'Hlídání slev uloženo v tomto prohlížeči.',
    savedDuplicateBanner: 'Hlídání slev aktualizováno v tomto prohlížeči.',
    savedWatchlistLink: 'Přejít na sledování ->',
    storageFallbackError:
      'Úložiště prohlížeče je blokováno. Otevřete sledování přímo se zadanými kritérii.',
    errorInvalid:
      'Kritéria nejsou dostatečně konkrétní. Přidejte produkt, rozpočet nebo parametry.',
    errorRateLimit: 'Příliš mnoho požadavků. Zkuste to za pár sekund znovu.',
    errorGeneric:
      'Kritéria se teď nepodařilo zpracovat. Dotaz můžete otevřít přímo ve sledování.',
    removeChipAriaPrefix: 'Odebrat kritérium',
    chipTrustedLabel: 'Jen ověřené obchody',
    chipGenuineLabel: 'Jen reálné slevy',
    chipBudgetMaxPrefix: 'Do',
    chipBudgetRangeSep: 'až',
    chipBudgetMinPrefix: 'Od',
  },
};

export function normalizeAssistantIntentLocale(
  raw: unknown
): AssistantIntentLocale {
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase();
    if (clean.startsWith('en')) return 'en';
    if (clean.startsWith('cs')) return 'cs';
  }
  return 'vi';
}

export function getAssistantIntentCopy(locale: unknown): AssistantIntentCopy {
  return ASSISTANT_INTENT_COPY[normalizeAssistantIntentLocale(locale)];
}

export function sanitizeAssistantIntentQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeInlineText(raw, MAX_ASSISTANT_INTENT_QUERY_LEN, true);
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, MAX_ASSISTANT_INTENT_QUERY_LEN).trim();
}

function foldForGreetingCheck(value: string): string {
  return value
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(EDGE_PUNCT_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Selects the latest meaningful shopping query from user messages in the
 * assistant conversation, skipping trivial greetings and acknowledgements.
 */
export function extractLatestAssistantShoppingQuery(
  messages: readonly AssistantChatMessage[] | unknown
): string | null {
  if (!safeIsArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i];
    if (!isPlainRecord(entry)) continue;
    if (readSafeOwnProp(entry, 'role') !== 'user') continue;
    const cleaned = sanitizeAssistantIntentQuery(
      readSafeOwnProp(entry, 'content')
    );
    if (!cleaned) continue;
    const folded = foldForGreetingCheck(cleaned);
    if (folded.length < MIN_SHOPPING_QUERY_ALNUM_LEN) continue;
    if (NON_SHOPPING_GREETINGS.has(folded)) continue;
    return cleaned;
  }
  return null;
}

function parseStrictPositiveIntParam(
  raw: string | null,
  min: number,
  max: number
): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!STRICT_POSITIVE_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }
  return parsed;
}

function parseStrictBooleanParam(raw: string | null): boolean | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toLowerCase();
  if (clean === '1' || clean === 'true') return true;
  if (clean === '0' || clean === 'false') return false;
  return undefined;
}

function parseStrictStarsParam(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!STRICT_STARS_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0.1 || parsed > 5) return null;
  return Math.round(parsed * 10) / 10;
}

function parseCommaListParam(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Builds a safe relative `/watchlist` handoff URL carrying `?intent=<encoded>`
 * and, when edited inline, the complete sanitized criteria payload (`edited=1`)
 * so Watchlist preserves removed chips and toggled-off filters without
 * re-parsing stale text.
 */
export function buildWatchlistIntentHandoffHref(input: {
  readonly query: unknown;
  readonly criteria?: ShoppingIntentCriteria | null;
  readonly criteriaEdited?: boolean;
}): string {
  const cleanQuery = sanitizeAssistantIntentQuery(input.query);
  if (!cleanQuery) return '/watchlist';

  const params = new URLSearchParams();
  params.set('intent', cleanQuery);

  if (input.criteriaEdited && input.criteria) {
    const safeCriteria = sanitizeShoppingIntentCriteriaClient(input.criteria);
    if (safeCriteria && hasActiveShoppingIntentCriteria(safeCriteria)) {
      params.set('edited', '1');
      if (safeCriteria.categorySlug !== null) {
        params.set('cat', safeCriteria.categorySlug);
      }
      if (safeCriteria.minPriceVnd !== null) {
        params.set('minPrice', String(safeCriteria.minPriceVnd));
      }
      if (safeCriteria.maxPriceVnd !== null) {
        params.set('maxPrice', String(safeCriteria.maxPriceVnd));
      }
      if (safeCriteria.minRamGb !== null) {
        params.set('ram', String(safeCriteria.minRamGb));
      }
      if (safeCriteria.minStorageGb !== null) {
        params.set('storage', String(safeCriteria.minStorageGb));
      }
      if (safeCriteria.brands.length > 0) {
        params.set('brands', safeCriteria.brands.join(','));
      }
      params.set('trusted', safeCriteria.trustedMerchantsOnly ? '1' : '0');
      params.set('genuine', safeCriteria.genuineDealsOnly ? '1' : '0');
      if (safeCriteria.minStars5 !== null) {
        params.set('stars', String(safeCriteria.minStars5));
      }
      if (safeCriteria.keywords.length > 0) {
        params.set('kw', safeCriteria.keywords.join(','));
      }
    }
  }

  return `/watchlist?${params.toString()}`;
}

/**
 * Builds the active sidebar "Open Watchlist" handoff URL, attaching parsed and
 * inline-edited criteria only when `criteria` is present and the sanitized
 * active draft query still matches the sanitized `parsedQuery`. When the user
 * edits the draft away from `parsedQuery` without re-parsing, returns a clean
 * `/watchlist?intent=<activeQuery>` URL so Watchlist parses the new query
 * without stale criteria or `edited=1`.
 */
export function buildActiveAssistantIntentHandoffHref(input: {
  readonly activeQuery: unknown;
  readonly parsedQuery: unknown;
  readonly criteria?: ShoppingIntentCriteria | null;
  readonly criteriaEdited?: boolean;
}): string {
  const cleanActiveQuery = sanitizeAssistantIntentQuery(input.activeQuery);
  if (!cleanActiveQuery) return '/watchlist';

  const cleanParsedQuery = sanitizeAssistantIntentQuery(input.parsedQuery);
  const hasMatchingParsedCriteria =
    input.criteria != null &&
    cleanParsedQuery.length > 0 &&
    cleanActiveQuery === cleanParsedQuery;

  return buildWatchlistIntentHandoffHref({
    query: cleanActiveQuery,
    criteria: hasMatchingParsedCriteria ? input.criteria : null,
    criteriaEdited: hasMatchingParsedCriteria && Boolean(input.criteriaEdited),
  });
}

/**
 * Parses and sanitizes `?intent=` and optional criteria parameters on
 * `/watchlist`. When `edited=1` is present, reconstructs and validates the
 * full edited criteria through `sanitizeShoppingIntentCriteriaClient`.
 */
export function parseWatchlistIntentHandoffParams(
  search: unknown
): AssistantIntentWatchHandoffParams | null {
  if (typeof search !== 'string' || !search) return null;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(
      search.startsWith('?') ? search.slice(1) : search
    );
  } catch {
    return null;
  }

  const query = sanitizeAssistantIntentQuery(params.get('intent'));
  if (!query) return null;

  const isEdited = parseStrictBooleanParam(params.get('edited')) === true;
  if (isEdited) {
    const candidateCriteria = sanitizeShoppingIntentCriteriaClient({
      categorySlug: params.get('cat'),
      minPriceVnd: parseStrictPositiveIntParam(
        params.get('minPrice'),
        1_000,
        MAX_VALID_VND_PRICE
      ),
      maxPriceVnd: parseStrictPositiveIntParam(
        params.get('maxPrice'),
        1_000,
        MAX_VALID_VND_PRICE
      ),
      minRamGb: parseStrictPositiveIntParam(
        params.get('ram'),
        MIN_RAM_GB,
        MAX_RAM_GB
      ),
      minStorageGb: parseStrictPositiveIntParam(
        params.get('storage'),
        MIN_STORAGE_GB,
        MAX_STORAGE_GB
      ),
      brands: parseCommaListParam(params.get('brands')),
      trustedMerchantsOnly:
        parseStrictBooleanParam(params.get('trusted')) === true,
      genuineDealsOnly: parseStrictBooleanParam(params.get('genuine')) === true,
      minStars5: parseStrictStarsParam(params.get('stars')),
      keywords: parseCommaListParam(params.get('kw')),
    });
    if (
      candidateCriteria &&
      hasActiveShoppingIntentCriteria(candidateCriteria)
    ) {
      return {
        query,
        edited: true,
        criteria: candidateCriteria,
      };
    }
  }

  const maxPriceVnd =
    parseStrictPositiveIntParam(
      params.get('maxPrice'),
      1_000,
      MAX_VALID_VND_PRICE
    ) ?? undefined;
  const trustedMerchantsOnly = parseStrictBooleanParam(params.get('trusted'));
  const genuineDealsOnly = parseStrictBooleanParam(params.get('genuine'));

  return {
    query,
    ...(maxPriceVnd !== undefined ? { maxPriceVnd } : {}),
    ...(trustedMerchantsOnly !== undefined ? { trustedMerchantsOnly } : {}),
    ...(genuineDealsOnly !== undefined ? { genuineDealsOnly } : {}),
  };
}

export function hasWatchlistIntentQueryParam(search: unknown): boolean {
  return parseWatchlistIntentHandoffParams(search) !== null;
}

/**
 * Applies bounded URL handoff criteria or partial overrides on top of parsed
 * criteria from `/api/v1/rate/watchlist/intent-parse`.
 */
export function applyWatchlistIntentHandoffOverrides(
  criteria: ShoppingIntentCriteria,
  handoff: AssistantIntentWatchHandoffParams | null | undefined
): {
  readonly criteria: ShoppingIntentCriteria;
  readonly modified: boolean;
} {
  if (!handoff) {
    return { criteria, modified: false };
  }

  if (handoff.criteria) {
    const validated = sanitizeShoppingIntentCriteriaClient(handoff.criteria);
    if (validated && hasActiveShoppingIntentCriteria(validated)) {
      const modified =
        buildCriteriaSignature(validated) !== buildCriteriaSignature(criteria);
      return {
        criteria: validated,
        modified,
      };
    }
  }

  let nextMax = criteria.maxPriceVnd;
  let nextMin = criteria.minPriceVnd;
  let modified = false;

  if (
    typeof handoff.maxPriceVnd === 'number' &&
    Number.isSafeInteger(handoff.maxPriceVnd) &&
    handoff.maxPriceVnd >= 1_000 &&
    handoff.maxPriceVnd <= MAX_VALID_VND_PRICE &&
    handoff.maxPriceVnd !== criteria.maxPriceVnd
  ) {
    nextMax = handoff.maxPriceVnd;
    if (nextMin !== null && nextMin > nextMax) {
      nextMin = null;
    }
    modified = true;
  }

  const nextTrusted =
    typeof handoff.trustedMerchantsOnly === 'boolean'
      ? handoff.trustedMerchantsOnly
      : criteria.trustedMerchantsOnly;
  if (nextTrusted !== criteria.trustedMerchantsOnly) {
    modified = true;
  }

  const nextGenuine =
    typeof handoff.genuineDealsOnly === 'boolean'
      ? handoff.genuineDealsOnly
      : criteria.genuineDealsOnly;
  if (nextGenuine !== criteria.genuineDealsOnly) {
    modified = true;
  }

  if (!modified) {
    return { criteria, modified: false };
  }

  return {
    criteria: {
      ...criteria,
      minPriceVnd: nextMin,
      maxPriceVnd: nextMax,
      trustedMerchantsOnly: nextTrusted,
      genuineDealsOnly: nextGenuine,
    },
    modified: true,
  };
}

export function adjustAssistantIntentBudget(
  criteria: ShoppingIntentCriteria,
  deltaVnd: number
): ShoppingIntentCriteria {
  if (criteria.maxPriceVnd === null) {
    const nextMax = ASSISTANT_INTENT_DEFAULT_BUDGET_VND;
    const nextMin =
      criteria.minPriceVnd !== null && criteria.minPriceVnd > nextMax
        ? null
        : criteria.minPriceVnd;
    return {
      ...criteria,
      minPriceVnd: nextMin,
      maxPriceVnd: nextMax,
    };
  }
  const nextMax = Math.max(
    ASSISTANT_INTENT_MIN_BUDGET_VND,
    Math.min(MAX_VALID_VND_PRICE, criteria.maxPriceVnd + deltaVnd)
  );
  const nextMin =
    criteria.minPriceVnd !== null && criteria.minPriceVnd > nextMax
      ? null
      : criteria.minPriceVnd;
  return {
    ...criteria,
    minPriceVnd: nextMin,
    maxPriceVnd: nextMax,
  };
}

export function removeAssistantIntentChip(
  criteria: ShoppingIntentCriteria,
  chip: ShoppingIntentSummaryChip
): ShoppingIntentCriteria {
  switch (chip.kind) {
    case 'category':
      return { ...criteria, categorySlug: null };
    case 'budget':
      return { ...criteria, minPriceVnd: null, maxPriceVnd: null };
    case 'ram':
      return { ...criteria, minRamGb: null };
    case 'storage':
      return { ...criteria, minStorageGb: null };
    case 'trusted':
      return { ...criteria, trustedMerchantsOnly: false };
    case 'deal':
      return { ...criteria, genuineDealsOnly: false };
    case 'rating':
      return { ...criteria, minStars5: null };
    case 'brand': {
      const target = chip.key.startsWith('brand:')
        ? chip.key.slice('brand:'.length).toLowerCase()
        : chip.label.toLowerCase();
      return {
        ...criteria,
        brands: criteria.brands.filter((b) => b.toLowerCase() !== target),
      };
    }
    case 'keyword': {
      const target = chip.key.startsWith('keyword:')
        ? chip.key.slice('keyword:'.length).toLowerCase()
        : chip.label.replace(/^"|"$/g, '').toLowerCase();
      return {
        ...criteria,
        keywords: criteria.keywords.filter((kw) => kw.toLowerCase() !== target),
      };
    }
    default:
      return criteria;
  }
}

function formatBudgetChipLabel(
  minPriceVnd: number | null,
  maxPriceVnd: number | null,
  locale: AssistantIntentLocale
): string | null {
  const copy = getAssistantIntentCopy(locale);
  if (minPriceVnd !== null && maxPriceVnd !== null) {
    const minText = formatListingPrice(minPriceVnd, 'VND', locale);
    const maxText = formatListingPrice(maxPriceVnd, 'VND', locale);
    return `${minText} ${copy.chipBudgetRangeSep} ${maxText}`;
  }
  if (maxPriceVnd !== null) {
    const maxText = formatListingPrice(maxPriceVnd, 'VND', locale);
    return `${copy.chipBudgetMaxPrefix} ${maxText}`;
  }
  if (minPriceVnd !== null) {
    const minText = formatListingPrice(minPriceVnd, 'VND', locale);
    return `${copy.chipBudgetMinPrefix} ${minText}`;
  }
  return null;
}

/**
 * Synchronizes preview chips after inline criteria edits (chip removal, budget
 * stepping, or trusted/genuine toggle) while preserving server-parsed chips
 * for untouched fields.
 */
export function syncAssistantIntentPreviewChips(
  criteria: ShoppingIntentCriteria,
  baseChips: readonly ShoppingIntentSummaryChip[],
  locale: AssistantIntentLocale
): ShoppingIntentSummaryChip[] {
  const copy = getAssistantIntentCopy(locale);
  const next: ShoppingIntentSummaryChip[] = [];
  const seenKeys = new Set<string>();
  const activeBrands = new Set(criteria.brands.map((b) => b.toLowerCase()));
  const activeKeywords = new Set(criteria.keywords.map((k) => k.toLowerCase()));
  let hasBudgetChip = false;
  let hasTrustedChip = false;
  let hasDealChip = false;

  for (const chip of baseChips) {
    if (seenKeys.has(chip.key)) continue;
    switch (chip.kind) {
      case 'category':
        if (criteria.categorySlug !== null) {
          seenKeys.add(chip.key);
          next.push(chip);
        }
        break;
      case 'budget': {
        const label = formatBudgetChipLabel(
          criteria.minPriceVnd,
          criteria.maxPriceVnd,
          locale
        );
        if (label) {
          hasBudgetChip = true;
          seenKeys.add(chip.key);
          next.push({ ...chip, label });
        }
        break;
      }
      case 'ram':
        if (criteria.minRamGb !== null) {
          seenKeys.add(chip.key);
          next.push(chip);
        }
        break;
      case 'storage':
        if (criteria.minStorageGb !== null) {
          seenKeys.add(chip.key);
          next.push(chip);
        }
        break;
      case 'brand': {
        const target = chip.key.startsWith('brand:')
          ? chip.key.slice('brand:'.length).toLowerCase()
          : chip.label.toLowerCase();
        if (activeBrands.has(target)) {
          seenKeys.add(chip.key);
          next.push(chip);
        }
        break;
      }
      case 'trusted':
        if (criteria.trustedMerchantsOnly) {
          hasTrustedChip = true;
          seenKeys.add(chip.key);
          next.push(chip);
        }
        break;
      case 'deal':
        if (criteria.genuineDealsOnly) {
          hasDealChip = true;
          seenKeys.add(chip.key);
          next.push(chip);
        }
        break;
      case 'rating':
        if (criteria.minStars5 !== null) {
          seenKeys.add(chip.key);
          next.push(chip);
        }
        break;
      case 'keyword': {
        const target = chip.key.startsWith('keyword:')
          ? chip.key.slice('keyword:'.length).toLowerCase()
          : chip.label.replace(/^"|"$/g, '').toLowerCase();
        if (activeKeywords.has(target)) {
          seenKeys.add(chip.key);
          next.push(chip);
        }
        break;
      }
      default:
        break;
    }
  }

  if (!hasBudgetChip) {
    const budgetLabel = formatBudgetChipLabel(
      criteria.minPriceVnd,
      criteria.maxPriceVnd,
      locale
    );
    if (budgetLabel && !seenKeys.has('budget')) {
      seenKeys.add('budget');
      next.push({ key: 'budget', kind: 'budget', label: budgetLabel });
    }
  }

  if (
    criteria.trustedMerchantsOnly &&
    !hasTrustedChip &&
    !seenKeys.has('trusted')
  ) {
    seenKeys.add('trusted');
    next.push({
      key: 'trusted',
      kind: 'trusted',
      label: copy.chipTrustedLabel,
    });
  }

  if (criteria.genuineDealsOnly && !hasDealChip && !seenKeys.has('deal')) {
    seenKeys.add('deal');
    next.push({
      key: 'deal',
      kind: 'deal',
      label: copy.chipGenuineLabel,
    });
  }

  return next.slice(0, MAX_PREVIEW_SUMMARY_CHIPS);
}

function sanitizeSummaryChips(raw: unknown): ShoppingIntentSummaryChip[] {
  if (!safeIsArray(raw)) return [];
  const out: ShoppingIntentSummaryChip[] = [];
  const seen = new Set<string>();
  for (
    let i = 0;
    i < raw.length && out.length < MAX_PREVIEW_SUMMARY_CHIPS;
    i += 1
  ) {
    const entry = raw[i];
    if (!isPlainRecord(entry)) continue;
    const rawKind = readSafeOwnProp(entry, 'kind');
    if (
      typeof rawKind !== 'string' ||
      !VALID_CHIP_KINDS.has(rawKind as ShoppingIntentSummaryKind)
    ) {
      continue;
    }
    const key = sanitizeInlineText(readSafeOwnProp(entry, 'key'), 64, false);
    const rawLabel = sanitizeInlineText(
      readSafeOwnProp(entry, 'label'),
      96,
      true
    );
    const label = rawLabel.replace(/[\u2013\u2014]+/g, '-');
    if (!key || !label || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      kind: rawKind as ShoppingIntentSummaryKind,
      label,
    });
  }
  return out;
}

function safeParseJsonBounded(raw: string): unknown {
  if (!raw || raw.length > MAX_PARSE_RESPONSE_CHARS) return null;
  try {
    return JSON.parse(raw, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return undefined;
      }
      return value;
    });
  } catch {
    return null;
  }
}

/**
 * Parses a natural-language shopping query through the existing deterministic
 * server endpoint (`POST /api/v1/rate/watchlist/intent-parse`) without
 * duplicating regex logic or calling auth-gated endpoints.
 */
export async function parseAssistantShoppingIntent(input: {
  readonly query: string;
  readonly locale: AssistantIntentLocale;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<AssistantIntentParseResult> {
  const cleanQuery = sanitizeAssistantIntentQuery(input.query);
  if (!cleanQuery) {
    return { ok: false, errorKind: 'invalid' };
  }
  const safeLocale = normalizeAssistantIntentLocale(input.locale);
  const doFetch =
    input.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (typeof doFetch !== 'function') {
    return { ok: false, errorKind: 'generic' };
  }

  try {
    const res = await doFetch('/api/v1/rate/watchlist/intent-parse', {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        query: cleanQuery,
        locale: safeLocale,
      }),
      signal: input.signal,
    });

    if (input.signal?.aborted) {
      cancelUnreadResponseBody(res);
      return { ok: false, aborted: true, errorKind: 'generic' };
    }

    const statusErrorKind: AssistantIntentParseErrorKind =
      res.status === 429
        ? 'rate_limit'
        : res.status === 400 || res.status === 413
          ? 'invalid'
          : 'generic';

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!res.ok || !contentType.includes('application/json')) {
      cancelUnreadResponseBody(res);
      return { ok: false, errorKind: statusErrorKind };
    }

    const rawText = stripLoneSurrogates(await res.text());
    if (input.signal?.aborted) {
      return { ok: false, aborted: true, errorKind: 'generic' };
    }

    const json = safeParseJsonBounded(rawText);
    if (!isPlainRecord(json) || readSafeOwnProp(json, 'ok') !== true) {
      return { ok: false, errorKind: statusErrorKind };
    }

    const data = readSafeOwnProp(json, 'data');
    if (!isPlainRecord(data)) {
      return { ok: false, errorKind: 'generic' };
    }

    const criteria = sanitizeShoppingIntentCriteriaClient(
      readSafeOwnProp(data, 'criteria')
    );
    if (!criteria || !hasActiveShoppingIntentCriteria(criteria)) {
      return { ok: false, errorKind: 'invalid' };
    }

    const summaryChips = syncAssistantIntentPreviewChips(
      criteria,
      sanitizeSummaryChips(readSafeOwnProp(data, 'summaryChips')),
      safeLocale
    );

    return {
      ok: true,
      query: cleanQuery,
      criteria,
      summaryChips,
    };
  } catch (err: unknown) {
    const isAbort =
      input.signal?.aborted ||
      (err instanceof Error && err.name === 'AbortError') ||
      (isPlainRecord(err) && readSafeOwnProp(err, 'name') === 'AbortError');
    if (isAbort) {
      return { ok: false, aborted: true, errorKind: 'generic' };
    }
    return { ok: false, errorKind: 'generic' };
  }
}

/**
 * Persists a validated Shopping Intent Watch into the shared browser store
 * (`rate_shopping_intents_v1`, zero DB migrations, zero 401s) and returns the
 * safe `/watchlist?intent=...` handoff URL matching the saved query and
 * criteria.
 */
export function saveAssistantShoppingIntent(input: {
  readonly query: string;
  readonly criteria: ShoppingIntentCriteria;
  readonly criteriaEdited?: boolean;
  readonly summaryChips?: readonly ShoppingIntentSummaryChip[];
}): AssistantIntentSaveResult {
  const cleanQuery = sanitizeAssistantIntentQuery(input.query);
  const safeCriteria = sanitizeShoppingIntentCriteriaClient(input.criteria);

  const chipSummary = (input.summaryChips ?? [])
    .map((chip) => sanitizeInlineText(chip.label, 80, true))
    .filter(Boolean)
    .join(', ');
  const preferredQuery = sanitizeAssistantIntentQuery(
    input.criteriaEdited && chipSummary
      ? chipSummary
      : cleanQuery || chipSummary
  );

  const handoffHref = buildWatchlistIntentHandoffHref({
    query: preferredQuery || cleanQuery,
    criteria: safeCriteria,
    criteriaEdited: Boolean(input.criteriaEdited),
  });

  if (!safeCriteria || !hasActiveShoppingIntentCriteria(safeCriteria)) {
    return { ok: false, reason: 'invalid', handoffHref };
  }

  if (!preferredQuery) {
    return { ok: false, reason: 'invalid', handoffHref };
  }

  const targetSig = buildCriteriaSignature(safeCriteria);
  const normQuery = preferredQuery.toLowerCase();
  const existingBefore = getSavedShoppingIntents();
  const duplicate = existingBefore.some(
    (entry) =>
      entry.query.toLowerCase() === normQuery &&
      buildCriteriaSignature(entry.criteria) === targetSig
  );

  const writeResult = saveShoppingIntent({
    query: preferredQuery,
    criteria: safeCriteria,
  });

  if (!writeResult.persisted || !writeResult.items[0]) {
    return { ok: false, reason: 'storage_unavailable', handoffHref };
  }

  return {
    ok: true,
    saved: writeResult.items[0],
    handoffHref,
    duplicate,
  };
}
