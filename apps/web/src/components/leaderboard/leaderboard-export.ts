import type { RatingCriterion } from '@repo/shared-data/rules';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  RADAR_CSV_HEADERS,
  getRadarSignal,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  type RadarSignal,
} from '@/lib/deal-radar-client';
import type {
  CategoryCriteriaBreakdown,
  LeaderboardCriteriaBreakdown,
} from '@/lib/leaderboard-engine';
import type { ItemCatalogRow } from '@/lib/item-directory';
import {
  formatListingPrice,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  resolveListingPriceCurrency,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatExpertStarsText,
  formatScoreFixed,
} from '@/lib/rating-display';
import {
  isRecordAutomatedBenchmarkOnly,
  readExpertScoreOrigin,
  type ExpertScoreOrigin,
} from '@/lib/expert-citations';

const LEADERBOARD_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const LEGACY_SCORE_CRITERIA = [
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
] as const;

export type LeaderboardExportCurrencyMode = 'VND' | 'PCT' | 'MIXED';

export interface LeaderboardExportEntry {
  readonly product: ItemCatalogRow;
  readonly categorySlug: CanonicalCategorySlug;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly expertScoreOrigin?: ExpertScoreOrigin | null;
  readonly activeScore5: number;
  readonly criteria: LeaderboardCriteriaBreakdown;
  readonly categoryCriteria?: CategoryCriteriaBreakdown;
}

function areAllExpertEntriesAutomatedBenchmark(
  entries: ReadonlyArray<
    Pick<
      LeaderboardExportEntry,
      'product' | 'expertScore10' | 'expertScoreOrigin'
    >
  >
): boolean {
  const expertScored = entries.filter(
    (entry) =>
      typeof entry.expertScore10 === 'number' &&
      Number.isFinite(entry.expertScore10) &&
      entry.expertScore10 > 0
  );
  return (
    expertScored.length > 0 &&
    expertScored.every(
      (entry) =>
        entry.expertScoreOrigin === 'automated_benchmark' ||
        isRecordAutomatedBenchmarkOnly(entry.product)
    )
  );
}

function sanitizeExportPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let num: number;
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return 0;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return 0;
    }
    num = Number(trimmed);
  } else {
    num = value;
  }
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  const normalized = sanitizeCurrencyPriceValue(num, currency);
  return normalized > 0 && normalized <= MAX_VALID_VND_PRICE ? normalized : 0;
}

function formatExportDisplayPrice(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safePrice = sanitizeExportPriceVnd(value, currency);
  if (safePrice <= 0) return '-';
  if (currency || categorySlug) {
    return formatListingPrice(safePrice, currency ?? 'VND', locale, {
      categorySlug,
    });
  }
  return formatPriceVnd(safePrice, locale);
}

function resolveExportEntityFlags(
  categorySlug: string | null | undefined,
  entityType?: string | null
): {
  isOrganization: boolean;
  isPlace: boolean;
  isNonRetail: boolean;
} {
  const isOrganization =
    entityType === 'organization' || isOrganizationCategorySlug(categorySlug);
  const isPlace =
    !isOrganization &&
    (entityType === 'place' || isPlaceCategorySlug(categorySlug));
  return {
    isOrganization,
    isPlace,
    isNonRetail: isOrganization || isPlace,
  };
}

function sanitizeMarkdownCell(value: unknown, fallback = '-'): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value
    .replace(LEADERBOARD_CONTROL_CHARS_RE, ' ')
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  const sliced = Array.from(cleaned).slice(0, 160).join('');
  return sliced || fallback;
}

function formatActiveScore(
  activeScore5: number,
  scoreDigits: 1 | 2,
  emptyText = ''
): string {
  return activeScore5 > 0
    ? formatScoreFixed(activeScore5, scoreDigits)
    : emptyText;
}

export function resolveLeaderboardExportCurrencyMode(
  entries: ReadonlyArray<
    Pick<LeaderboardExportEntry, 'product' | 'categorySlug'>
  >,
  fallbackCategorySlug?: string | null
): LeaderboardExportCurrencyMode {
  if (entries.length === 0) {
    return fallbackCategorySlug
      ? resolveListingPriceCurrency({ categorySlug: fallbackCategorySlug })
      : 'VND';
  }
  let hasVnd = false;
  let hasPct = false;
  for (const entry of entries) {
    const cur = resolveListingPriceCurrency({
      categorySlug: entry.categorySlug,
      metadata: entry.product.metadata,
    });
    if (cur === 'PCT') hasPct = true;
    else hasVnd = true;
    if (hasVnd && hasPct) return 'MIXED';
  }
  return hasPct ? 'PCT' : 'VND';
}

export function buildLeaderboardMarkdownHeaders(
  currencyMode: LeaderboardExportCurrencyMode = 'VND',
  options?: { readonly isAutomatedBenchmarkOnly?: boolean }
): string[] {
  return [
    'Rank',
    'Product',
    'Brand',
    'Active Score (/5.0)',
    'User Rating (/5.0)',
    options?.isAutomatedBenchmarkOnly
      ? 'Automated Benchmark Score (/5.0)'
      : 'Expert Score (/5.0)',
    currencyMode === 'PCT'
      ? 'Reference Price (PCT)'
      : currencyMode === 'MIXED'
        ? 'Reference Price'
        : 'Reference Price (VND)',
    'Price signal',
  ];
}

export function buildLeaderboardCsvHeaders(
  criteria: readonly RatingCriterion[],
  currencyMode: LeaderboardExportCurrencyMode = 'VND',
  options?: { readonly isAutomatedBenchmarkOnly?: boolean }
): string[] {
  const minPriceHeader =
    currencyMode === 'PCT'
      ? 'MinPricePCT'
      : currencyMode === 'MIXED'
        ? 'MinPrice'
        : 'MinPriceVND';
  return [
    'Rank',
    'Slug',
    'Name',
    'Brand',
    'Category',
    'ActiveScore5',
    'UserScore5',
    options?.isAutomatedBenchmarkOnly
      ? 'AutomatedBenchmarkScore5'
      : 'ExpertScore5',
    ...criteria.map((criterion) => `${criterion.key}5`),
    minPriceHeader,
    ...RADAR_CSV_HEADERS,
    'PriceCurrency',
  ];
}

export function buildLeaderboardMarkdownRow(
  entry: Pick<
    LeaderboardExportEntry,
    'product' | 'activeScore5' | 'userScore5' | 'expertScore10'
  >,
  rank: number,
  scoreDigits: 1 | 2,
  unratedShort: string,
  radar: RadarSignal | null | undefined,
  locale?: string
): string[] {
  const entryCategorySlug = getMasterProductCategorySlug(entry.product);
  const { isOrganization, isNonRetail } = resolveExportEntityFlags(
    entryCategorySlug,
    entry.product.entity_type
  );
  const entryCurrency = resolveListingPriceCurrency({
    categorySlug: entryCategorySlug,
    metadata: entry.product.metadata,
  });
  const safePrice = isOrganization
    ? 0
    : sanitizeExportPriceVnd(entry.product.min_price, entryCurrency);
  return [
    `#${rank}`,
    sanitizeMarkdownCell(entry.product.name),
    sanitizeMarkdownCell(entry.product.brand),
    formatActiveScore(entry.activeScore5, scoreDigits, unratedShort),
    entry.userScore5 > 0
      ? formatScoreFixed(displayedScore5(entry.userScore5), 1)
      : unratedShort,
    formatExpertStarsText(entry.expertScore10, locale) ?? unratedShort,
    formatExportDisplayPrice(
      safePrice,
      locale,
      entryCurrency,
      entryCategorySlug
    ),
    radarMarkdownCell(isNonRetail ? null : radar, locale),
  ];
}

export function buildLeaderboardCsvRow(
  entry: Pick<
    LeaderboardExportEntry,
    | 'product'
    | 'categorySlug'
    | 'activeScore5'
    | 'userScore5'
    | 'expertScore10'
    | 'criteria'
    | 'categoryCriteria'
  >,
  rank: number,
  scoreDigits: 1 | 2,
  radar: RadarSignal | null | undefined,
  categoryCriteriaList?: readonly RatingCriterion[]
): string[] {
  const { isOrganization, isNonRetail } = resolveExportEntityFlags(
    entry.categorySlug,
    entry.product.entity_type
  );
  const currency = resolveListingPriceCurrency({
    categorySlug: entry.categorySlug,
    metadata: entry.product.metadata,
  });
  const safePrice = isOrganization
    ? 0
    : sanitizeExportPriceVnd(entry.product.min_price, currency);
  const expertStars5 = expertScore10ToStars5(entry.expertScore10);
  const formatCsvCriterionScore = (score: number | null | undefined) =>
    typeof score === 'number' && Number.isFinite(score) && score > 0
      ? formatScoreFixed(score, 1)
      : '';
  const criteriaCells = categoryCriteriaList
    ? categoryCriteriaList.map((c) =>
        formatCsvCriterionScore(entry.categoryCriteria?.[c.key])
      )
    : LEGACY_SCORE_CRITERIA.map((c) =>
        formatCsvCriterionScore(entry.criteria[c])
      );
  return [
    String(rank),
    entry.product.slug,
    entry.product.name,
    entry.product.brand || '',
    entry.categorySlug,
    formatActiveScore(entry.activeScore5, scoreDigits),
    entry.userScore5 > 0
      ? formatScoreFixed(displayedScore5(entry.userScore5), 1)
      : '',
    expertStars5 != null ? formatScoreFixed(expertStars5, 1) : '',
    ...criteriaCells,
    safePrice > 0 ? String(safePrice) : '',
    ...radarCsvCells(isNonRetail ? null : radar),
    currency,
  ];
}

export function buildLeaderboardJsonItem(
  entry: Pick<
    LeaderboardExportEntry,
    | 'product'
    | 'activeScore5'
    | 'userScore5'
    | 'expertScore10'
    | 'expertScoreOrigin'
    | 'criteria'
    | 'categoryCriteria'
  >,
  rank: number,
  signal: RadarSignal | null | undefined
) {
  const entryCategorySlug = getMasterProductCategorySlug(entry.product);
  const { isOrganization, isNonRetail } = resolveExportEntityFlags(
    entryCategorySlug,
    entry.product.entity_type
  );
  const currency = resolveListingPriceCurrency({ master: entry.product });
  const minPrice = isOrganization
    ? 0
    : sanitizeExportPriceVnd(entry.product.min_price, currency);
  return {
    rank,
    slug: entry.product.slug,
    name: entry.product.name,
    brand: entry.product.brand,
    activeScore5: entry.activeScore5,
    userScore5: entry.userScore5,
    ratingScore5:
      entry.userScore5 > 0 ? displayedScore5(entry.userScore5) : null,
    expertScore10: entry.expertScore10,
    ...(entry.expertScoreOrigin
      ? { expertScoreOrigin: entry.expertScoreOrigin }
      : readExpertScoreOrigin(entry.product)
        ? { expertScoreOrigin: readExpertScoreOrigin(entry.product)! }
        : {}),
    criteria: entry.criteria,
    ...(entry.categoryCriteria
      ? { categoryCriteria: entry.categoryCriteria }
      : {}),
    currency,
    minPrice,
    minPriceVnd: minPrice,
    dealRadar: radarExportFields(isNonRetail ? null : signal),
  };
}

export function buildLeaderboardMarkdownDocument(params: {
  readonly entries: readonly LeaderboardExportEntry[];
  readonly activeCategory: CanonicalCategorySlug;
  readonly activeScoreLabel: string;
  readonly scoreDigits: 1 | 2;
  readonly unratedShort: string;
  readonly radarIndex: ReadonlyMap<string, RadarSignal> | null | undefined;
  readonly locale?: string;
}): string {
  const {
    entries,
    activeCategory,
    activeScoreLabel,
    scoreDigits,
    unratedShort,
    radarIndex,
    locale,
  } = params;
  const headers = buildLeaderboardMarkdownHeaders(
    resolveLeaderboardExportCurrencyMode(entries, activeCategory),
    {
      isAutomatedBenchmarkOnly: areAllExpertEntriesAutomatedBenchmark(entries),
    }
  );
  const sep = headers.map(() => '---');
  const rows = entries.map((entry, idx) =>
    buildLeaderboardMarkdownRow(
      entry,
      idx + 1,
      scoreDigits,
      unratedShort,
      getRadarSignal(radarIndex ?? new Map(), entry.product.slug),
      locale
    )
  );
  return [
    `### 🏆 Rate.vn Leaderboard (${activeCategory.toUpperCase()} - ${activeScoreLabel})`,
    '',
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

export function buildLeaderboardCsvContent(params: {
  readonly entries: readonly LeaderboardExportEntry[];
  readonly activeCategory: CanonicalCategorySlug;
  readonly activeCategoryCriteria: readonly RatingCriterion[];
  readonly scoreDigits: 1 | 2;
  readonly radarIndex: ReadonlyMap<string, RadarSignal> | null | undefined;
}): string {
  const {
    entries,
    activeCategory,
    activeCategoryCriteria,
    scoreDigits,
    radarIndex,
  } = params;
  const escapeCsv = escapeCsvCell;
  const headers = buildLeaderboardCsvHeaders(
    activeCategoryCriteria,
    resolveLeaderboardExportCurrencyMode(entries, activeCategory),
    {
      isAutomatedBenchmarkOnly: areAllExpertEntriesAutomatedBenchmark(entries),
    }
  );
  const rows = entries.map((entry, idx) =>
    buildLeaderboardCsvRow(
      entry,
      idx + 1,
      scoreDigits,
      getRadarSignal(radarIndex ?? new Map(), entry.product.slug),
      activeCategoryCriteria
    )
  );
  return (
    '\uFEFF' +
    [
      headers.map(escapeCsv).join(','),
      ...rows.map((r) => r.map(escapeCsv).join(',')),
    ].join('\r\n')
  );
}

export function buildLeaderboardJsonPayload(params: {
  readonly entries: readonly LeaderboardExportEntry[];
  readonly activeCategory: CanonicalCategorySlug;
  readonly activeCriterion: string;
  readonly weightMode: string;
  readonly radarIndex: ReadonlyMap<string, RadarSignal> | null | undefined;
}) {
  const { entries, activeCategory, activeCriterion, weightMode, radarIndex } =
    params;
  return {
    source: 'Rate.vn Leaderboard',
    category: activeCategory,
    criterion: activeCriterion,
    persona: weightMode,
    exportedAt: new Date().toISOString(),
    count: entries.length,
    items: entries.map((entry, idx) =>
      buildLeaderboardJsonItem(
        entry,
        idx + 1,
        getRadarSignal(radarIndex ?? new Map(), entry.product.slug)
      )
    ),
  };
}

export function downloadLeaderboardCsv(params: {
  readonly entries: readonly LeaderboardExportEntry[];
  readonly activeCategory: CanonicalCategorySlug;
  readonly activeCriterion: string;
  readonly activeCategoryCriteria: readonly RatingCriterion[];
  readonly scoreDigits: 1 | 2;
  readonly radarIndex: ReadonlyMap<string, RadarSignal> | null | undefined;
}): void {
  if (typeof document === 'undefined' || params.entries.length === 0) return;
  const csvContent = buildLeaderboardCsvContent(params);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `rate-leaderboard-${params.activeCategory}-${params.activeCriterion}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadLeaderboardJson(params: {
  readonly entries: readonly LeaderboardExportEntry[];
  readonly activeCategory: CanonicalCategorySlug;
  readonly activeCriterion: string;
  readonly weightMode: string;
  readonly radarIndex: ReadonlyMap<string, RadarSignal> | null | undefined;
}): void {
  if (typeof document === 'undefined' || params.entries.length === 0) return;
  const payload = buildLeaderboardJsonPayload(params);
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json;charset=utf-8;',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `rate-leaderboard-${params.activeCategory}-${params.activeCriterion}.json`;
  a.click();
  URL.revokeObjectURL(url);
}
