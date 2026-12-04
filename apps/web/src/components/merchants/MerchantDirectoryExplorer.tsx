'use client';

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { Link } from '@/lib/navigation';
import { escapeCsvCell } from '@/lib/csv-safe';
import { MAX_VALID_VND_PRICE, type MerchantSummary } from '@/lib/rate-domain';
import {
  MERCHANT_PAGE_SIZE,
  merchantDirectoryFilterParams,
  type MerchantDirectoryFilters,
  type MerchantDirectorySummary,
  type MerchantRiskTier,
  type MerchantSeedingTier,
  type MerchantSortOption,
} from '@/lib/merchant-directory';
import {
  DEFAULT_MERCHANT_DIRECTORY_URL_STATE,
  hasMerchantDirectoryUrlParams,
  isDefaultMerchantDirectoryUrlState,
  parseMerchantDirectoryUrlState,
  syncMerchantDirectoryHistory,
  type MerchantDirectoryUrlState,
} from '@/lib/merchant-directory-url';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  merchantRiskTone,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import {
  evaluateMerchantTrustBadge,
  type MerchantTrustBadgeResult,
} from '@/lib/merchant-trust-badge';
import {
  selectMerchantRadar,
  type CrossPlatformDealRadarResponse,
} from '@/lib/deal-radar';
import { useDealRadarPayload } from '@/components/radar/use-deal-radar';
import { useLocale, useTranslations } from 'next-intl';
import ContentText from '@/components/elementary/ContentText';
import {
  BsArrowCounterclockwise,
  BsBoxSeam,
  BsCheckCircleFill,
  BsFunnel,
  BsPeopleFill,
  BsRobot,
  BsSearch,
  BsShield,
  BsShieldCheck,
  BsShieldExclamation,
  BsShop,
  BsSortDown,
} from 'react-icons/bs';

import {
  sanitizeMerchantAuditText,
  sanitizeMerchantCount,
} from '@/components/merchants/MerchantShareAuditButton';
import {
  collapseWhitespace,
  formatListingPrice,
  formatNumber,
  formatPlainPercent,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

// Rows per request when an export collects every matching store.
const EXPORT_PAGE_SIZE = 500;
export const MAX_MERCHANT_EXPORT_PAGES = 20;

export function updateOpenSafeDetailsIds(
  prev: Set<string>,
  merchantId: string,
  isOpen: boolean
): Set<string> {
  if (prev.has(merchantId) === isOpen) {
    return prev;
  }
  const next = new Set(prev);
  if (isOpen) {
    next.add(merchantId);
  } else {
    next.delete(merchantId);
  }
  return next;
}

class EmptyMerchantExportError extends Error {
  constructor() {
    super('No merchants match export filters');
    this.name = 'EmptyMerchantExportError';
  }
}

export interface MerchantClipboardTarget<TItem = ClipboardItem> {
  readonly write?: (items: TItem[]) => Promise<void>;
  readonly writeText?: (text: string) => Promise<void>;
}

export async function copyMerchantsMarkdownWithClipboard<
  TItem = ClipboardItem,
>(params: {
  readonly matchedCount: number;
  readonly fetchAllMatching: () => Promise<
    readonly MerchantDirectoryExplorerItem[]
  >;
  readonly buildMarkdown: (
    rows: readonly MerchantDirectoryExplorerItem[]
  ) => string;
  readonly clipboard?: MerchantClipboardTarget<TItem>;
  readonly createClipboardItem?: (blobPromise: Promise<Blob>) => TItem;
}): Promise<boolean> {
  const {
    matchedCount,
    fetchAllMatching,
    buildMarkdown,
    clipboard,
    createClipboardItem,
  } = params;
  if (!clipboard || matchedCount === 0) return false;
  // The rows are fetched first, but Safari only lets the clipboard be written
  // during the click: hand it a promise via ClipboardItem so the write starts
  // inside the gesture. Browsers without ClipboardItem fall back to
  // writeText after the fetch.
  const markdown = fetchAllMatching().then((rowsToExport) => {
    if (rowsToExport.length === 0) {
      throw new EmptyMerchantExportError();
    }
    return buildMarkdown(rowsToExport);
  });
  // Handled below through the clipboard call; this only keeps an early
  // clipboard refusal from leaving the promise unobserved.
  markdown.catch(() => {});
  try {
    if (createClipboardItem && typeof clipboard.write === 'function') {
      const blobPromise = markdown.then(
        (md) => new Blob([md], { type: 'text/plain' })
      );
      blobPromise.catch(() => {});
      await clipboard.write([createClipboardItem(blobPromise)]);
      return true;
    }
    if (typeof clipboard.writeText === 'function') {
      await clipboard.writeText(await markdown);
      return true;
    }
    return false;
  } catch {
    // Clipboard refused, fetch failed, or filtered rows were empty: nothing copied.
    return false;
  }
}

function parseFiniteDirectoryNumber(value: unknown): number | null {
  if (
    value == null ||
    (typeof value !== 'number' && typeof value !== 'string')
  ) {
    return null;
  }
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    return parsed === 0 ? 0 : parsed;
  }
  if (!Number.isFinite(value)) return null;
  return value === 0 ? 0 : value;
}

export function merchantDirectoryDosafeDisplay(
  merchant:
    | {
        dosafe_risk_score?: unknown;
        dosafe_risk_known?: boolean;
      }
    | null
    | undefined
): {
  score: number;
  tone: MerchantRiskTone;
  badgeClass: string;
  statusKey: 'scamStatusClean' | 'scamStatusCaution' | 'scamStatusAlert';
} | null {
  if (!merchant || merchant.dosafe_risk_known === false) return null;
  const parsedScore = parseFiniteDirectoryNumber(merchant.dosafe_risk_score);
  if (parsedScore == null) return null;
  const rawDosafeScore = knownDosafeRiskScore({
    dosafe_risk_score: parsedScore,
    dosafe_risk_known: merchant.dosafe_risk_known,
  });
  if (rawDosafeScore == null) return null;
  const clamped = Math.min(100, Math.max(0, Math.round(rawDosafeScore)));
  const dosafeScore = clamped === 0 ? 0 : clamped;
  const tone = merchantRiskTone(dosafeScore);
  return {
    score: dosafeScore,
    tone,
    badgeClass:
      tone === 'good'
        ? 'bg-status-good-bg text-status-good-fg'
        : tone === 'warn'
          ? 'bg-status-warn-bg text-status-warn-fg'
          : 'bg-status-bad-bg text-status-bad-fg',
    statusKey:
      tone === 'good'
        ? 'scamStatusClean'
        : tone === 'warn'
          ? 'scamStatusCaution'
          : 'scamStatusAlert',
  };
}

export function merchantDirectoryReviewRiskDisplay(
  merchant:
    | {
        review_risk_score?: unknown;
        review_risk_breakdown?: { total_reviews?: unknown } | null;
      }
    | null
    | undefined
): {
  score: number;
  tone: MerchantRiskTone;
  badgeClass: string;
} | null {
  if (!merchant || !hasReviewRiskEvidence(merchant.review_risk_breakdown)) {
    return null;
  }
  const brk = merchant.review_risk_breakdown;
  if (
    brk &&
    typeof brk === 'object' &&
    'total_reviews' in brk &&
    brk.total_reviews !== undefined
  ) {
    const count = parseFiniteDirectoryNumber(brk.total_reviews);
    if (count == null || count <= 0) return null;
  }
  const rawScore = parseFiniteDirectoryNumber(merchant.review_risk_score);
  if (rawScore == null) return null;
  const clamped = Math.min(100, Math.max(0, Math.round(rawScore)));
  const reviewScore = clamped === 0 ? 0 : clamped;
  const tone = merchantRiskTone(reviewScore);
  return {
    score: reviewScore,
    tone,
    badgeClass:
      tone === 'good'
        ? 'bg-status-good-bg text-status-good-fg'
        : tone === 'warn'
          ? 'bg-status-warn-bg text-status-warn-fg'
          : 'bg-status-bad-bg text-status-bad-fg',
  };
}

export function merchantDirectoryTrustDisplay(trustScore: unknown): {
  score: number;
  tier: 'high' | 'moderate' | 'risk';
  badgeClass: string;
} | null {
  const rawTrust = parseFiniteDirectoryNumber(trustScore);
  if (rawTrust == null) return null;
  const score = Math.min(100, Math.max(0, Math.round(rawTrust)));
  if (score >= 80) {
    return {
      score,
      tier: 'high',
      badgeClass: 'bg-status-good-bg text-status-good-fg',
    };
  }
  if (score > 50) {
    return {
      score,
      tier: 'moderate',
      badgeClass: 'bg-status-warn-bg text-status-warn-fg',
    };
  }
  return {
    score,
    tier: 'risk',
    badgeClass: 'bg-status-bad-bg text-status-bad-fg',
  };
}

export function sanitizeMerchantDirectoryPriceVnd(
  value: unknown,
  currency?: string | null
): number | null {
  const raw = parseFiniteDirectoryNumber(value);
  if (raw == null || raw <= 0 || raw > MAX_VALID_VND_PRICE) return null;
  const sanitized = sanitizeCurrencyPriceValue(raw, currency);
  return sanitized > 0 && sanitized <= MAX_VALID_VND_PRICE ? sanitized : null;
}

export function formatMerchantDirectoryPriceRange(
  merchant:
    | {
        min_price?: unknown;
        max_price?: unknown;
        currency?: string | null;
      }
    | null
    | undefined,
  locale?: string | null
): string | null {
  if (!merchant) return null;
  const currency = merchant.currency ?? null;
  const safeMin = sanitizeMerchantDirectoryPriceVnd(
    merchant.min_price,
    currency
  );
  const safeMax = sanitizeMerchantDirectoryPriceVnd(
    merchant.max_price,
    currency
  );
  if (safeMin == null && safeMax == null) return null;
  if (safeMin != null && safeMax != null) {
    const low = Math.min(safeMin, safeMax);
    const high = Math.max(safeMin, safeMax);
    return high > low
      ? `${formatListingPrice(low, currency, locale)} - ${formatListingPrice(high, currency, locale)}`
      : formatListingPrice(low, currency, locale);
  }
  return formatListingPrice((safeMin ?? safeMax)!, currency, locale);
}

export type MerchantDirectoryExplorerItem = Omit<
  MerchantSummary,
  'dosafe_risk_score' | 'review_risk_score' | 'dosafe_risk_known'
> & {
  dosafe_risk_score: number | null;
  review_risk_score: number | null;
  dosafe_risk_known?: boolean;
  offerCount?: number | null;
  activeFakeDiscountCount?: number | null;
  fakeDiscountCount?: number | null;
};

function toNonNegativeCountOrNull(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0
    ? raw
    : null;
}

export function resolveDirectoryMerchantFakeDiscountCount(
  merchant: Pick<
    MerchantDirectoryExplorerItem,
    'id' | 'name' | 'activeFakeDiscountCount' | 'fakeDiscountCount'
  >,
  radarPayload: CrossPlatformDealRadarResponse | null | undefined
): number | null {
  if (
    merchant.activeFakeDiscountCount !== undefined ||
    merchant.fakeDiscountCount !== undefined
  ) {
    return toNonNegativeCountOrNull(
      merchant.activeFakeDiscountCount ?? merchant.fakeDiscountCount
    );
  }
  if (!radarPayload) return null;
  const stats = selectMerchantRadar(radarPayload, merchant);
  if (stats.fakeTrapCount > 0) return stats.fakeTrapCount;
  // Deal radar only inspects a subset of master products and keeps one trap per
  // cluster, so an absence from fakeSaleTraps never proves 0 active fake
  // discounts across all merchant offers. Fail closed unless an explicit
  // merchant-wide fake-discount count is supplied above.
  return null;
}

export function filterVerifiedSafeDirectoryMerchants(
  items: readonly MerchantDirectoryExplorerItem[],
  radarPayload: CrossPlatformDealRadarResponse | null | undefined
): MerchantDirectoryExplorerItem[] {
  return items.filter(
    (m) => evaluateMerchantDirectoryTrustBadge(m, radarPayload).verifiedSafe
  );
}

export function evaluateMerchantDirectoryTrustBadge(
  merchant: MerchantDirectoryExplorerItem,
  radarPayload: CrossPlatformDealRadarResponse | null | undefined
): MerchantTrustBadgeResult {
  return evaluateMerchantTrustBadge({
    dosafe_risk_score: merchant.dosafe_risk_score,
    dosafe_risk_known: merchant.dosafe_risk_known,
    review_risk_score: merchant.review_risk_score,
    review_risk_breakdown: merchant.review_risk_breakdown,
    risk_score: merchant.risk_score,
    trust_score: merchant.trust_score,
    is_official: merchant.is_official,
    offerCount: merchant.offerCount ?? merchant.product_count,
    product_count: merchant.product_count,
    activeFakeDiscountCount: resolveDirectoryMerchantFakeDiscountCount(
      merchant,
      radarPayload
    ),
  });
}

export interface MerchantDirectoryExplorerPage {
  items: MerchantDirectoryExplorerItem[];
  /** Stores matching the filters, across all pages. */
  matched: number;
  offset: number;
}

type MerchantDirectoryMarkdownKey =
  | 'dirMdHeading'
  | 'dirMdColMerchant'
  | 'dirMdColPlatform'
  | 'dirMdColOfficialMall'
  | 'dirMdColTrustScore'
  | 'dirMdColReviewRisk'
  | 'dirMdColGenuineDeals'
  | 'dirMdColFakeTraps'
  | 'dirMdColAuthenticReviews'
  | 'dirMdColTrackedProducts'
  | 'dirMdYes'
  | 'dirMdNo'
  | 'dirMdUnknownMerchant'
  | 'trustNoData'
  | 'reviewRiskNoDataShort';

export type MerchantDirectoryMarkdownTranslator = (
  key: MerchantDirectoryMarkdownKey,
  values?: Record<string, string | number>
) => string;

const DIRECTORY_CONTROL_CHARS_RE = /\p{Cc}+/gu;

function sanitizeMerchantDirectoryMarkdownCell(
  value: unknown,
  fallback = '-',
  locale?: string | null,
  maxLen = 160
): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = collapseWhitespace(
    value.replace(DIRECTORY_CONTROL_CHARS_RE, ' ').replace(/\|/g, '-'),
    locale
  )
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

export function buildMerchantsDirectoryMarkdown(params: {
  merchants: readonly MerchantDirectoryExplorerItem[];
  radarPayload?: Parameters<typeof selectMerchantRadar>[0];
  t: MerchantDirectoryMarkdownTranslator;
  locale: string;
}): string {
  const { merchants, radarPayload, t, locale } = params;
  const headers = [
    sanitizeMerchantDirectoryMarkdownCell(t('dirMdColMerchant'), '-', locale),
    sanitizeMerchantDirectoryMarkdownCell(t('dirMdColPlatform'), '-', locale),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColOfficialMall'),
      '-',
      locale
    ),
    sanitizeMerchantDirectoryMarkdownCell(t('dirMdColTrustScore'), '-', locale),
    sanitizeMerchantDirectoryMarkdownCell(t('dirMdColReviewRisk'), '-', locale),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColGenuineDeals'),
      '-',
      locale
    ),
    sanitizeMerchantDirectoryMarkdownCell(t('dirMdColFakeTraps'), '-', locale),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColAuthenticReviews'),
      '-',
      locale
    ),
    sanitizeMerchantDirectoryMarkdownCell(
      t('dirMdColTrackedProducts'),
      '-',
      locale
    ),
  ];
  const sep = headers.map(() => '---');
  const yesCell = sanitizeMerchantDirectoryMarkdownCell(
    t('dirMdYes'),
    '-',
    locale
  );
  const noCell = sanitizeMerchantDirectoryMarkdownCell(
    t('dirMdNo'),
    '-',
    locale
  );
  const unknownMerchant = sanitizeMerchantDirectoryMarkdownCell(
    t('dirMdUnknownMerchant'),
    '-',
    locale
  );
  const trustNoData = sanitizeMerchantDirectoryMarkdownCell(
    t('trustNoData'),
    '-',
    locale
  );
  const reviewNoData = sanitizeMerchantDirectoryMarkdownCell(
    t('reviewRiskNoDataShort'),
    '-',
    locale
  );
  const rows = merchants.map((m) => {
    const rStats = selectMerchantRadar(radarPayload, m);
    const trust = merchantDirectoryTrustDisplay(m.trust_score);
    const review = merchantDirectoryReviewRiskDisplay(m);
    return [
      sanitizeMerchantDirectoryMarkdownCell(m.name, unknownMerchant, locale),
      sanitizeMerchantDirectoryMarkdownCell(
        m.platform,
        'shopee',
        locale,
        32
      ).toUpperCase(),
      m.is_official ? yesCell : noCell,
      // No trust score: no number (DOS/Rate#1484).
      trust == null ? trustNoData : `${formatNumber(trust.score, locale)}/100`,
      review == null
        ? reviewNoData
        : `${formatNumber(review.score, locale)}/100`,
      formatNumber(sanitizeMerchantCount(rStats.genuineDealCount), locale),
      formatNumber(sanitizeMerchantCount(rStats.fakeTrapCount), locale),
      formatNumber(
        sanitizeMerchantCount(m.review_risk_breakdown?.authentic_count),
        locale
      ),
      formatNumber(sanitizeMerchantCount(m.product_count), locale),
    ];
  });
  return [
    t('dirMdHeading', { count: merchants.length }),
    '',
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

interface MerchantDirectoryExplorerProps {
  /** First page for the initial filters, rendered on the server. */
  readonly initialPage: MerchantDirectoryExplorerPage;
  /** Whole-directory stats; they do not depend on the filters. */
  readonly summary: MerchantDirectorySummary;
  readonly locale?: string;
  /** SSR/unit-test fixture override (#1883). */
  readonly initialRadarPayload?: CrossPlatformDealRadarResponse | null;
  /** SSR/unit-test fixture override (#1883). */
  readonly initialVerifiedSafeOnly?: boolean;
}

/** Safely cancels an unread fetch response body without throwing on closed streams. */
export function cancelUnreadResponseBody(
  res:
    | { body?: { cancel?: () => Promise<unknown> | unknown } | null }
    | null
    | undefined
): void {
  try {
    const cancelResult = res?.body?.cancel?.();
    if (
      cancelResult &&
      typeof (cancelResult as PromiseLike<unknown>).then === 'function'
    ) {
      void Promise.resolve(cancelResult).catch(() => undefined);
    }
  } catch {
    // Ignore stream cleanup failures on unread responses.
  }
}

export async function fetchDirectoryPage(
  filters: MerchantDirectoryFilters,
  offset: number,
  limit: number,
  signal?: AbortSignal
): Promise<MerchantDirectoryExplorerPage> {
  const params = merchantDirectoryFilterParams(filters);
  params.set('offset', String(offset));
  params.set('limit', String(limit));
  const resp = await fetch(`/api/v1/rate/merchants/directory?${params}`, {
    signal,
    redirect: 'error',
  });
  if (!resp.ok) {
    cancelUnreadResponseBody(resp);
    throw new Error(`merchant directory HTTP ${resp.status}`);
  }
  if (signal?.aborted) {
    cancelUnreadResponseBody(resp);
    throw new DOMException('The operation was aborted.', 'AbortError');
  }
  const body = (await resp.json()) as { data: MerchantDirectoryExplorerPage };
  return body.data;
}

/**
 * Reports the URL's query string from useSearchParams inside its Suspense
 * boundary so the first page stays in the cached server HTML.
 */
function FiltersFromUrl({
  onSearchChange,
}: {
  readonly onSearchChange: (searchStr: string) => void;
}) {
  const searchParams = useSearchParams();
  const searchStr = searchParams.toString();

  useEffect(() => {
    onSearchChange(searchStr);
  }, [searchStr, onSearchChange]);

  return null;
}

export default function MerchantDirectoryExplorer({
  initialPage,
  summary,
  initialRadarPayload,
  initialVerifiedSafeOnly = false,
}: MerchantDirectoryExplorerProps) {
  const t = useTranslations('merchants');
  const locale = useLocale();
  const [query, setQuery] = useState(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.query
  );
  const [platform, setPlatform] = useState(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.platform
  );
  const [officialOnly, setOfficialOnly] = useState(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.officialOnly
  );
  const [verifiedSafeOnly, setVerifiedSafeOnly] = useState(
    initialVerifiedSafeOnly
  );
  const [riskTier, setRiskTier] = useState<MerchantRiskTier>(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.riskTier
  );
  const [seedingTier, setSeedingTier] = useState<MerchantSeedingTier>(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.seedingTier
  );
  const [sortBy, setSortBy] = useState<MerchantSortOption>(
    DEFAULT_MERCHANT_DIRECTORY_URL_STATE.sortBy
  );
  // The page is cached unfiltered; FiltersFromUrl applies a link's filters
  // (and later navigations) here, and the effect below fetches that page.
  const applyUrlFilters = useCallback((next: MerchantDirectoryUrlState) => {
    setQuery(next.query);
    setPlatform(next.platform);
    setOfficialOnly(next.officialOnly);
    setVerifiedSafeOnly(next.verifiedSafeOnly);
    setRiskTier(next.riskTier);
    setSeedingTier(next.seedingTier);
    setSortBy(next.sortBy);
  }, []);
  const [copiedMerchantsMd, setCopiedMerchantsMd] = useState(false);
  const [openSafeDetailsIds, setOpenSafeDetailsIds] = useState<Set<string>>(
    () => new Set<string>()
  );
  // The server filters and pages the directory (DOS/Rate#452): only the
  // stores on screen are in the browser. Exports fetch every matching store.
  const filters = useMemo<MerchantDirectoryFilters>(
    () => ({ query, platform, officialOnly, riskTier, seedingTier, sortBy }),
    [query, platform, officialOnly, riskTier, seedingTier, sortBy]
  );
  // JSON, not a joined string: a query containing the separator cannot collide.
  const filterKey = JSON.stringify(filters);
  const [pageState, setPageState] = useState({
    key: filterKey,
    items: initialPage.items,
    matched: initialPage.matched,
  });
  const [loadingMore, setLoadingMore] = useState(false);
  const firstRender = useRef(true);
  const lastQuery = useRef(query);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    // Typing waits for a pause; other filter changes apply at once.
    const delay = filters.query !== lastQuery.current ? 250 : 0;
    lastQuery.current = filters.query;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const page = await fetchDirectoryPage(
          filters,
          0,
          MERCHANT_PAGE_SIZE,
          controller.signal
        );
        if (controller.signal.aborted) return;
        setPageState({
          key: filterKey,
          items: page.items,
          matched: page.matched,
        });
      } catch {
        // Aborted or offline: keep the current results.
      }
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [filterKey, filters]);
  const visibleMerchants = pageState.items;
  const matchedCount = pageState.matched;
  const handleShowMore = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    const offset = visibleMerchants.length;
    try {
      const page = await fetchDirectoryPage(
        filters,
        offset,
        MERCHANT_PAGE_SIZE
      );
      setPageState((prev) => {
        // Only append to the list this page continues (same filters, same
        // length); skip ids already shown if the order shifted meanwhile.
        if (prev.key !== filterKey || prev.items.length !== offset) return prev;
        const shown = new Set(prev.items.map((m) => m.id));
        return {
          key: prev.key,
          items: [...prev.items, ...page.items.filter((m) => !shown.has(m.id))],
          matched: page.matched,
        };
      });
    } catch {
      // Keep what is shown; the button stays available to retry.
    } finally {
      setLoadingMore(false);
    }
  };
  /** Every store matching the current filters, for the exports. */
  const fetchAllMatching = async (): Promise<
    MerchantDirectoryExplorerItem[]
  > => {
    const all: MerchantDirectoryExplorerItem[] = [];
    for (let pageIdx = 0; pageIdx < MAX_MERCHANT_EXPORT_PAGES; pageIdx += 1) {
      const offset = pageIdx * EXPORT_PAGE_SIZE;
      const page = await fetchDirectoryPage(filters, offset, EXPORT_PAGE_SIZE);
      all.push(...page.items);
      if (page.items.length < EXPORT_PAGE_SIZE || all.length >= page.matched) {
        break;
      }
    }
    // Pages can come from different cache snapshots: drop repeats.
    const unique = [...new Map(all.map((m) => [m.id, m])).values()];
    return verifiedSafeOnly
      ? filterVerifiedSafeDirectoryMerchants(unique, radarPayload)
      : unique;
  };
  const radarPayload = useDealRadarPayload(initialRadarPayload);

  const badgeByMerchantId = useMemo(() => {
    const map = new Map<string, MerchantTrustBadgeResult>();
    for (const m of visibleMerchants) {
      map.set(m.id, evaluateMerchantDirectoryTrustBadge(m, radarPayload));
    }
    return map;
  }, [visibleMerchants, radarPayload]);

  const displayedMerchants = useMemo(
    () =>
      verifiedSafeOnly
        ? visibleMerchants.filter(
            (m) => badgeByMerchantId.get(m.id)?.verifiedSafe === true
          )
        : visibleMerchants,
    [verifiedSafeOnly, visibleMerchants, badgeByMerchantId]
  );

  const displayedMatchedCount = verifiedSafeOnly
    ? displayedMerchants.length
    : matchedCount;

  const labels = useMemo(
    () => ({
      totalMerchants: t('totalMerchants'),
      officialMalls: t('officialMalls'),
      highTrustShops: t('highTrustShops'),
      avgTrustScore: t('avgTrustScore'),
      searchPlaceholder: t('searchPlaceholder'),
      allPlatforms: t('allPlatforms'),
      platformFilterAria: t('platformFilterAria'),
      seedingFilterAria: t('seedingFilterAria'),
      officialMallOnly: t('officialMallOnly'),
      verifiedSafeFilterBtn: t('verifiedSafeFilterBtn'),
      verifiedSafeBadge: t('verifiedSafeBadge'),
      verifiedSafeTooltip: t('verifiedSafeTooltip'),
      verifiedSafeSignalDosafe: t('verifiedSafeSignalDosafe'),
      verifiedSafeSignalReview: t('verifiedSafeSignalReview'),
      verifiedSafeSignalTrust: t('verifiedSafeSignalTrust'),
      verifiedSafeSignalFakeZero: t('verifiedSafeSignalFakeZero'),
      riskFilterLabel: t('riskFilterLabel'),
      riskAll: t('riskAll'),
      riskSafe: t('riskSafe'),
      riskModerate: t('riskModerate'),
      riskWarning: t('riskWarning'),
      seedingAll: t('seedingAll'),
      seedingLow: t('seedingLow'),
      seedingElevated: t('seedingElevated'),
      copyMdBtn: t('copyMdBtn'),
      copiedMdBtn: t('copiedMdBtn'),
      exportCsvBtn: t('exportCsvBtn'),
      sortLabel: t('sortLabel'),
      sortTrust: t('sortTrust'),
      sortProducts: t('sortProducts'),
      sortSeeding: t('sortSeeding'),
      sortFollowers: t('sortFollowers'),
      resetFilters: t('resetFilters'),
      showingCount: t('showingCount'),
      ofCount: t('ofCount'),
      merchantsUnit: t('merchantsUnit'),
      officialBadge: t('officialBadge'),
      platformRating: t('platformRating'),
      noRating: t('noRating'),
      followers: t('followers'),
      productsUnit: t('productsUnit'),
      scamStatusClean: t('scamStatusClean'),
      scamStatusCaution: t('scamStatusCaution'),
      scamStatusAlert: t('scamStatusAlert'),
      authenticLabel: t('authenticLabel'),
      noReviewsToAnalyse: t('layer2NoReviews'),
      reviewRiskNoData: t('reviewRiskNoDataShort'),
      trustNoData: t('trustNoData'),
      riskScamLabel: t('riskScamLabel'),
      riskReviewLabel: t('riskReviewLabel'),
      priceRangeLabel: t('priceRangeLabel'),
      viewTrustProfileCta: t('viewTrustProfileCta'),
      openStorefrontCta: t('openStorefrontCta'),
      emptyTitle: t('emptyTitle'),
      emptySubtitle: t('emptySubtitle'),
      inspectUrlCta: t('inspectUrlCta'),
    }),
    [t]
  );

  const platformCounts = useMemo(
    () => new Map(Object.entries(summary.platformCounts)),
    [summary.platformCounts]
  );

  const availablePlatforms = useMemo(() => {
    const base = [
      'shopee',
      'lazada',
      'tiki',
      'tiktok',
      'cellphones',
      'tgdd',
      'fptshop',
      'hoangha',
      'didongviet',
      'phongvu',
      'dienmayxanh',
      'topzone',
      'gearvn',
      'nguyenkim',
      'shopdunk',
      'hacom',
      'clickbuy',
      'viettelstore',
      'pico',
      'mediamart',
      'memoryzone',
      'anphatpc',
    ];
    for (const p of platformCounts.keys()) {
      if (!base.includes(p)) base.push(p);
    }
    return base;
  }, [platformCounts]);

  const summaryStats = summary;

  const urlState = useMemo<MerchantDirectoryUrlState>(
    () => ({
      query,
      platform,
      officialOnly,
      verifiedSafeOnly,
      riskTier,
      seedingTier,
      sortBy,
    }),
    [
      query,
      platform,
      officialOnly,
      verifiedSafeOnly,
      riskTier,
      seedingTier,
      sortBy,
    ]
  );
  const urlStateKey = JSON.stringify(urlState);
  const latestUrlStateKeyRef = useRef(urlStateKey);
  const hasAppliedInitialUrlRef = useRef(false);
  const lastWrittenSearchRef = useRef<string | null>(null);
  const pendingUrlApplyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    latestUrlStateKeyRef.current = urlStateKey;
  }, [urlStateKey]);

  const handleUrlSearchChange = useCallback(
    (searchStr: string) => {
      if (typeof window !== 'undefined') {
        const windowSearch = window.location.search;
        const windowSearchNormalized = new URLSearchParams(
          windowSearch
        ).toString();
        if (searchStr !== windowSearchNormalized) {
          return;
        }
        if (
          lastWrittenSearchRef.current !== null &&
          windowSearch === lastWrittenSearchRef.current
        ) {
          return;
        }
        lastWrittenSearchRef.current = null;
      }

      const isInitial = !hasAppliedInitialUrlRef.current;
      hasAppliedInitialUrlRef.current = true;

      if (isInitial && !hasMerchantDirectoryUrlParams(searchStr)) {
        return;
      }

      const parsed = parseMerchantDirectoryUrlState(searchStr, {
        validPlatforms: availablePlatforms,
      });
      const parsedKey = JSON.stringify(parsed);
      if (parsedKey !== latestUrlStateKeyRef.current) {
        pendingUrlApplyKeyRef.current = parsedKey;
        applyUrlFilters(parsed);
      }
    },
    [availablePlatforms, applyUrlFilters]
  );

  useEffect(() => {
    if (typeof window === 'undefined' || !hasAppliedInitialUrlRef.current) {
      return;
    }
    if (pendingUrlApplyKeyRef.current !== null) {
      if (urlStateKey !== pendingUrlApplyKeyRef.current) {
        return;
      }
      pendingUrlApplyKeyRef.current = null;
    }
    if (
      syncMerchantDirectoryHistory(window.location, window.history, urlState)
    ) {
      lastWrittenSearchRef.current = window.location.search;
    }
  }, [urlStateKey, urlState]);

  const hasActiveFilters = !isDefaultMerchantDirectoryUrlState(urlState);

  const handleReset = () => {
    applyUrlFilters(DEFAULT_MERCHANT_DIRECTORY_URL_STATE);
  };

  const getMerchantRadarStats = (m: MerchantDirectoryExplorerItem) => {
    const r = selectMerchantRadar(radarPayload, m);
    return {
      genuineDealCount: r.genuineDealCount,
      fakeTrapCount: r.fakeTrapCount,
      bestSavingsPct: r.bestSavingsPct,
    };
  };

  const buildMerchantsMarkdown = (
    filteredMerchants: readonly MerchantDirectoryExplorerItem[]
  ) =>
    buildMerchantsDirectoryMarkdown({
      merchants: filteredMerchants,
      radarPayload,
      t: (key, values) => t(key, values),
      locale,
    });

  const handleCopyMerchantsMarkdown = async () => {
    if (typeof navigator === 'undefined') return;
    const copied = await copyMerchantsMarkdownWithClipboard({
      matchedCount,
      fetchAllMatching,
      buildMarkdown: buildMerchantsMarkdown,
      clipboard: navigator.clipboard,
      createClipboardItem:
        typeof ClipboardItem !== 'undefined'
          ? (blobPromise) => new ClipboardItem({ 'text/plain': blobPromise })
          : undefined,
    });
    if (copied) {
      setCopiedMerchantsMd(true);
      setTimeout(() => setCopiedMerchantsMd(false), 2500);
    }
  };

  const handleDownloadMerchantsCsv = async () => {
    if (typeof document === 'undefined' || matchedCount === 0) return;
    let filteredMerchants: MerchantDirectoryExplorerItem[];
    try {
      filteredMerchants = await fetchAllMatching();
    } catch {
      return;
    }
    if (filteredMerchants.length === 0) return;
    const headers = [
      'MerchantID',
      'Name',
      'Platform',
      'ShopID',
      'IsOfficial',
      'TrustScore',
      'ReviewRiskScore',
      'GenuineDeals60D',
      'FakeSaleTraps60D',
      'AuthenticReviewCount',
      'IgnoredReviewCount',
      'TrackedProducts',
      'FollowerCount',
    ];
    const rows = filteredMerchants.map((m) => {
      const rStats = getMerchantRadarStats(m);
      const trust = merchantDirectoryTrustDisplay(m.trust_score);
      const review = merchantDirectoryReviewRiskDisplay(m);
      const ignoredReviews =
        sanitizeMerchantCount(m.review_risk_breakdown?.coin_spam_count) +
        sanitizeMerchantCount(m.review_risk_breakdown?.seeding_fake_count);
      return [
        sanitizeMerchantAuditText(m.id, '', 120),
        sanitizeMerchantAuditText(m.name, 'Unknown'),
        sanitizeMerchantAuditText(m.platform, 'shopee', 32),
        sanitizeMerchantAuditText(m.platform_shop_id, '', 80),
        m.is_official ? 'true' : 'false',
        trust == null ? '' : String(trust.score),
        // Empty without analysed reviews (DOS/Rate#1258).
        review == null ? '' : String(review.score),
        String(sanitizeMerchantCount(rStats.genuineDealCount)),
        String(sanitizeMerchantCount(rStats.fakeTrapCount)),
        String(sanitizeMerchantCount(m.review_risk_breakdown?.authentic_count)),
        String(ignoredReviews),
        String(sanitizeMerchantCount(m.product_count)),
        String(sanitizeMerchantCount(m.follower_count)),
      ];
    });
    const csvContent =
      '\uFEFF' +
      [
        headers.map(escapeCsvCell).join(','),
        ...rows.map((r) => r.map(escapeCsvCell).join(',')),
      ].join('\r\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-merchants-audit-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadMerchantsJson = async () => {
    if (typeof document === 'undefined' || matchedCount === 0) return;
    let filteredMerchants: MerchantDirectoryExplorerItem[];
    try {
      filteredMerchants = await fetchAllMatching();
    } catch {
      return;
    }
    if (filteredMerchants.length === 0) return;
    const payload = {
      source: 'Rate.vn Merchant Trust Directory',
      exportedAt: new Date().toISOString(),
      merchantCount: filteredMerchants.length,
      merchants: filteredMerchants.map((m) => {
        const { dosafe_risk_known: _dosafeKnown, ...rest } = m;
        void _dosafeKnown;
        return {
          ...rest,
          min_price: sanitizeMerchantDirectoryPriceVnd(m.min_price),
          max_price: sanitizeMerchantDirectoryPriceVnd(m.max_price),
          dosafe_risk_score: merchantDirectoryDosafeDisplay(m)?.score ?? null,
          // Null without analysed reviews (DOS/Rate#1258, #1821).
          review_risk_score:
            merchantDirectoryReviewRiskDisplay(m)?.score ?? null,
          dealRadarStats: getMerchantRadarStats(m),
        };
      }),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-merchants-audit-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      <Suspense fallback={null}>
        <FiltersFromUrl onSearchChange={handleUrlSearchChange} />
      </Suspense>
      {/* KPI Summary Strip */}
      <div className="mb-[24px] grid grid-cols-2 gap-[12px] md:grid-cols-4 md:gap-[16px]">
        <Card className="h-full p-[16px] shadow-xs">
          <div className="text-[13px] text-fg-secondary">
            {labels.totalMerchants}
          </div>
          <div className="rate-tabular mt-[4px] flex items-center gap-[8px] text-[22px] font-bold text-fg-primary">
            <BsShop aria-hidden="true" className="shrink-0 text-ink-primary" />
            <span>{summaryStats.total}</span>
          </div>
        </Card>
        <Card className="h-full p-[16px] shadow-xs">
          <div className="text-[13px] text-fg-secondary">
            {labels.officialMalls}
          </div>
          <div className="rate-tabular mt-[4px] flex items-center gap-[8px] text-[22px] font-bold text-ink-success">
            <BsCheckCircleFill aria-hidden="true" className="shrink-0" />
            <span>{summaryStats.official}</span>
          </div>
        </Card>
        <Card className="h-full p-[16px] shadow-xs">
          <div className="text-[13px] text-fg-secondary">
            {labels.highTrustShops}
          </div>
          <div
            className="rate-tabular mt-[4px] flex items-center gap-[8px] text-[22px] font-bold text-ink-primary"
            data-testid="merchant-safe-count"
          >
            <BsShieldCheck aria-hidden="true" className="shrink-0" />
            <span>{summaryStats.safe}</span>
          </div>
        </Card>
        <Card className="h-full p-[16px] shadow-xs">
          <div className="text-[13px] text-fg-secondary">
            {labels.avgTrustScore}
          </div>
          {/* No store with a trust score: no average (DOS/Rate#1484). */}
          {summaryStats.avgTrust == null ? (
            <div className="mt-[6px] text-[15px] text-fg-secondary">
              {labels.trustNoData}
            </div>
          ) : (
            <div className="rate-tabular mt-[4px] text-[22px] font-bold text-fg-primary">
              {summaryStats.avgTrust}
              <span className="text-[15px] font-normal text-fg-secondary">
                /100
              </span>
            </div>
          )}
        </Card>
      </div>

      {/* Interactive Filter & Search Controls */}
      <Card className="mb-[24px] p-[16px] shadow-xs sm:p-[24px]">
        <div className="grid grid-cols-1 items-center gap-[12px] md:grid-cols-2 lg:grid-cols-12">
          {/* Search Input */}
          <div className="md:col-span-2 lg:col-span-5">
            <div className="relative flex items-center">
              <BsSearch
                aria-hidden="true"
                className="pointer-events-none absolute left-[12px] text-[14px] text-fg-muted"
              />
              <Input
                type="search"
                className="min-h-[44px] pl-[36px] sm:min-h-10"
                placeholder={labels.searchPlaceholder}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label={labels.searchPlaceholder}
              />
            </div>
          </div>

          {/* Risk Tier Filter */}
          <div className="lg:col-span-3">
            <div className="flex items-stretch overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-focus-ring">
              <span className="flex shrink-0 items-center gap-[6px] border-r-[1px] border-solid border-border-subtle bg-elevated px-[10px] text-[13px] font-medium text-fg-secondary">
                <BsFunnel aria-hidden="true" />
                <span>{labels.riskFilterLabel}</span>
              </span>
              <select
                className="min-h-[44px] w-full min-w-0 bg-surface px-[10px] py-[6px] text-[13px] text-fg-primary focus:outline-none sm:min-h-9"
                value={riskTier}
                onChange={(e) =>
                  setRiskTier(e.target.value as MerchantRiskTier)
                }
                aria-label={labels.riskFilterLabel}
              >
                <option value="all">{labels.riskAll}</option>
                <option value="safe">{labels.riskSafe}</option>
                <option value="moderate">{labels.riskModerate}</option>
                <option value="warning">{labels.riskWarning}</option>
              </select>
            </div>
          </div>

          {/* Sort Select */}
          <div className="lg:col-span-4">
            <div className="flex items-stretch overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-focus-ring">
              <span className="flex shrink-0 items-center gap-[6px] border-r-[1px] border-solid border-border-subtle bg-elevated px-[10px] text-[13px] font-medium text-fg-secondary">
                <BsSortDown aria-hidden="true" />
                <span>{labels.sortLabel}</span>
              </span>
              <select
                className="min-h-[44px] w-full min-w-0 bg-surface px-[10px] py-[6px] text-[13px] text-fg-primary focus:outline-none sm:min-h-9"
                value={sortBy}
                onChange={(e) =>
                  setSortBy(e.target.value as MerchantSortOption)
                }
                aria-label={labels.sortLabel}
              >
                <option value="trust_desc">{labels.sortTrust}</option>
                <option value="products_desc">{labels.sortProducts}</option>
                <option value="seeding_asc">{labels.sortSeeding}</option>
                <option value="followers_desc">{labels.sortFollowers}</option>
              </select>
            </div>
          </div>
        </div>

        {/* Platform Pills + Official Toggle + Seeding Risk Filter */}
        <div className="mt-[12px] flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[12px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            {/* Each filter exposes its pressed choice, not only its colour
                (DOS/Rate#1069). */}
            <div
              className="flex flex-wrap items-center gap-[8px]"
              role="group"
              aria-label={labels.platformFilterAria}
            >
              <Button
                type="button"
                variant={platform === 'all' ? 'secondary' : 'outline'}
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                aria-pressed={platform === 'all'}
                onClick={() => setPlatform('all')}
              >
                {labels.allPlatforms} ({summary.total})
              </Button>
              {availablePlatforms.map((p) => {
                const count = platformCounts.get(p) ?? 0;
                return (
                  <Button
                    key={p}
                    type="button"
                    variant={platform === p ? 'primary' : 'outline'}
                    size="sm"
                    wrap
                    className="min-h-[44px] uppercase sm:min-h-9"
                    aria-pressed={platform === p}
                    onClick={() => setPlatform(p)}
                  >
                    {p} ({count})
                  </Button>
                );
              })}
            </div>

            <Button
              type="button"
              variant={officialOnly ? 'success' : 'outline-success'}
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={officialOnly}
              onClick={() => setOfficialOnly(!officialOnly)}
            >
              <BsCheckCircleFill aria-hidden="true" />
              {labels.officialMallOnly}
            </Button>

            <Button
              type="button"
              variant={verifiedSafeOnly ? 'success' : 'outline-success'}
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={verifiedSafeOnly}
              data-testid="merchant-verified-safe-filter"
              onClick={() => setVerifiedSafeOnly(!verifiedSafeOnly)}
            >
              <BsShieldCheck aria-hidden="true" />
              {labels.verifiedSafeFilterBtn}
            </Button>

            <div
              className="flex flex-wrap gap-[4px]"
              role="group"
              aria-label={labels.seedingFilterAria}
            >
              {(
                [
                  { id: 'all', label: labels.seedingAll },
                  { id: 'low', label: labels.seedingLow },
                  { id: 'elevated', label: labels.seedingElevated },
                ] as const
              ).map((tier) => (
                <Button
                  key={tier.id}
                  type="button"
                  variant={
                    seedingTier === tier.id ? 'primary' : 'outline-primary'
                  }
                  size="sm"
                  wrap
                  className="min-h-[44px] sm:min-h-9"
                  aria-pressed={seedingTier === tier.id}
                  onClick={() => setSeedingTier(tier.id)}
                >
                  {tier.label}
                </Button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-[8px]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              onClick={handleCopyMerchantsMarkdown}
              data-testid="copy-merchants-md-btn"
            >
              {copiedMerchantsMd ? labels.copiedMdBtn : labels.copyMdBtn}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              onClick={handleDownloadMerchantsCsv}
              data-testid="download-merchants-csv-btn"
            >
              {labels.exportCsvBtn}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              onClick={handleDownloadMerchantsJson}
              data-testid="download-merchants-json-btn"
            >
              JSON
            </Button>
            <span className="ml-[4px] text-[13px] text-fg-secondary">
              {labels.showingCount}{' '}
              <strong className="text-fg-primary">
                {displayedMatchedCount}
              </strong>{' '}
              {labels.ofCount} {summary.total} {labels.merchantsUnit}
            </span>
            {hasActiveFilters && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                onClick={handleReset}
                data-testid="merchant-directory-reset-filters"
              >
                <BsArrowCounterclockwise aria-hidden="true" />
                {labels.resetFilters}
              </Button>
            )}
          </div>
        </div>
      </Card>

      {/* Results Grid */}
      {displayedMatchedCount === 0 ? (
        <Card className="p-[32px] text-center shadow-xs sm:p-[48px]">
          <div className="mb-[12px] flex justify-center">
            <BsShieldExclamation
              aria-hidden="true"
              className="text-[36px] text-ink-warning"
            />
          </div>
          <h3 className="mt-[0px]! mb-[8px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
            {labels.emptyTitle}
          </h3>
          <p className="mx-auto! mb-[24px]! max-w-[520px] text-[13px]! leading-[1.5]! text-fg-secondary!">
            {verifiedSafeOnly && matchedCount > visibleMerchants.length
              ? t('verifiedSafeMorePagesHint', {
                  shown: visibleMerchants.length,
                  total: matchedCount,
                })
              : labels.emptySubtitle}
          </p>
          <div className="flex flex-wrap justify-center gap-[8px]">
            {verifiedSafeOnly && matchedCount > visibleMerchants.length && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                onClick={handleShowMore}
                disabled={loadingMore}
              >
                {t('showMoreMerchants', {
                  count: matchedCount - visibleMerchants.length,
                })}
              </Button>
            )}
            {hasActiveFilters && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                onClick={handleReset}
              >
                {labels.resetFilters}
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              wrap
              className="min-h-[44px] sm:min-h-9"
              asChild
            >
              <Link
                href={
                  query.trim()
                    ? `/inspect?q=${encodeURIComponent(query.trim())}`
                    : '/inspect'
                }
              >
                <BsSearch aria-hidden="true" />
                {labels.inspectUrlCta}
              </Link>
            </Button>
          </div>
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-[20px] lg:grid-cols-2 lg:gap-[24px]">
            {displayedMerchants.map((merchant) => {
              const dosafeDisplay = merchantDirectoryDosafeDisplay(merchant);
              const reviewDisplay =
                merchantDirectoryReviewRiskDisplay(merchant);
              const trustDisplay = merchantDirectoryTrustDisplay(
                merchant.trust_score
              );
              const priceRangeText = formatMerchantDirectoryPriceRange(
                merchant,
                locale
              );
              const brk = merchant.review_risk_breakdown;
              const totalReviews = sanitizeMerchantCount(brk?.total_reviews);

              return (
                <Card
                  key={merchant.id}
                  className="rate-card flex h-full flex-col p-[16px] shadow-xs md:p-[24px]"
                  data-merchant-id={merchant.id}
                >
                  <div className="mb-[16px] flex flex-wrap items-start justify-between gap-[12px]">
                    <div className="flex min-w-0 flex-1 items-center gap-[12px]">
                      <div className="flex h-[56px] w-[56px] shrink-0 items-center justify-center rounded-[14px] bg-brand-bg text-[22px] font-bold text-ink-primary">
                        <BsShop aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                          <Badge variant="brand" className="uppercase">
                            {merchant.platform}
                          </Badge>
                          {merchant.is_official && (
                            <Badge variant="success">
                              <BsCheckCircleFill aria-hidden="true" />
                              {labels.officialBadge}
                            </Badge>
                          )}
                          <span className="hidden text-[13px] text-fg-secondary md:inline">
                            ID: <code>{merchant.platform_shop_id}</code>
                          </span>
                        </div>
                        <h3 className="m-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                          <Link
                            href={`/merchants/${merchant.id}`}
                            data-slot="link"
                            className="inline-flex min-h-[44px] items-center text-fg-primary no-underline hover:text-ink-primary hover:underline sm:min-h-0"
                          >
                            <ContentText text={merchant.name} locale={locale} />
                          </Link>
                        </h3>
                      </div>
                    </div>

                    <div className="max-w-full shrink-0 text-right">
                      <Badge
                        variant={
                          trustDisplay == null
                            ? 'secondary'
                            : trustDisplay.tier === 'high'
                              ? 'success'
                              : trustDisplay.tier === 'moderate'
                                ? 'warning'
                                : 'danger'
                        }
                        className="rate-tabular max-w-full text-left whitespace-normal"
                        data-testid="merchant-directory-trust-badge"
                      >
                        {trustDisplay == null
                          ? t('trustBadgeNoData')
                          : t('trustBadge', { score: trustDisplay.score })}
                      </Badge>
                    </div>
                  </div>

                  {/* Shop quick metrics: one wrapping line, not three boxes,
                      so the card stays short on phones (DOS/Rate#635). */}
                  <ul className="rate-tabular m-[0px]! mb-[12px]! flex list-none flex-wrap gap-x-[16px] gap-y-[4px] p-[0px]! text-[13px]">
                    <li className="flex items-center gap-[4px]">
                      <span className="text-fg-secondary">
                        {labels.platformRating}:
                      </span>
                      <StarRating
                        value={merchant.rating_star}
                        size="sm"
                        emptyLabel={labels.noRating}
                      />
                    </li>
                    {merchant.follower_count > 0 && (
                      <li className="flex items-center gap-[4px]">
                        <BsPeopleFill
                          aria-hidden="true"
                          className="shrink-0 text-ink-primary"
                        />
                        <span className="text-fg-secondary">
                          {labels.followers}:
                        </span>
                        <strong className="text-fg-primary">
                          {formatNumber(merchant.follower_count, locale)}
                        </strong>
                      </li>
                    )}
                    <li className="flex items-center gap-[4px]">
                      <BsBoxSeam
                        aria-hidden="true"
                        className="shrink-0 text-ink-success"
                      />
                      <strong className="text-fg-primary">
                        {merchant.product_count} {labels.productsUnit}
                      </strong>
                    </li>
                  </ul>

                  {/* Dual Risk Score Breakdown */}
                  <div className="mb-[12px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[12px]">
                    <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
                      <div className="sm:border-r-[1px] sm:border-solid sm:border-border-subtle sm:pr-[12px]">
                        <div className="mb-[4px] flex items-center justify-between gap-[8px]">
                          <span className="flex items-center gap-[4px] text-[13px] font-medium text-fg-secondary">
                            <BsShield aria-hidden="true" className="shrink-0" />
                            <span>{labels.riskScamLabel}</span>
                          </span>
                          {dosafeDisplay == null ? (
                            // No DOSafe score: no number, and no alert (#1465).
                            <Badge
                              variant="secondary"
                              data-testid="merchant-directory-scam-badge"
                              data-tone="unknown"
                            >
                              {labels.reviewRiskNoData}
                            </Badge>
                          ) : (
                            <Badge
                              variant={
                                dosafeDisplay.tone === 'good'
                                  ? 'success'
                                  : dosafeDisplay.tone === 'warn'
                                    ? 'warning'
                                    : 'danger'
                              }
                              className="rate-tabular"
                              data-testid="merchant-directory-scam-badge"
                              data-tone={dosafeDisplay.tone}
                            >
                              {dosafeDisplay.score}/100
                            </Badge>
                          )}
                        </div>
                        {dosafeDisplay != null && (
                          <div className="hidden text-[13px] text-fg-secondary sm:block">
                            {labels[dosafeDisplay.statusKey]}
                          </div>
                        )}
                      </div>

                      <div>
                        <div className="mb-[4px] flex items-center justify-between gap-[8px]">
                          <span className="flex items-center gap-[4px] text-[13px] font-medium text-fg-secondary">
                            <BsRobot aria-hidden="true" className="shrink-0" />
                            <span>{labels.riskReviewLabel}</span>
                          </span>
                          {reviewDisplay == null ? (
                            // No analysed reviews: no number (#1249).
                            <Badge
                              variant="secondary"
                              data-testid="merchant-directory-review-badge"
                              data-tone="unknown"
                            >
                              {labels.reviewRiskNoData}
                            </Badge>
                          ) : (
                            <Badge
                              variant={
                                reviewDisplay.tone === 'good'
                                  ? 'success'
                                  : reviewDisplay.tone === 'warn'
                                    ? 'warning'
                                    : 'danger'
                              }
                              className="rate-tabular"
                              data-testid="merchant-directory-review-badge"
                              data-tone={reviewDisplay.tone}
                            >
                              {reviewDisplay.score}/100
                            </Badge>
                          )}
                        </div>
                        <div className="hidden text-[13px] text-fg-secondary sm:block">
                          {totalReviews > 0 ? (
                            <>
                              {labels.authenticLabel}{' '}
                              <strong className="text-fg-primary">
                                {sanitizeMerchantCount(brk?.authentic_count)}
                              </strong>
                              /{totalReviews} (
                              {t('filteredSpamCount', {
                                count:
                                  sanitizeMerchantCount(brk?.coin_spam_count) +
                                  sanitizeMerchantCount(
                                    brk?.seeding_fake_count
                                  ),
                              })}
                              )
                            </>
                          ) : (
                            labels.noReviewsToAnalyse
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  {priceRangeText && (
                    <div className="mb-[8px] text-[13px] text-fg-secondary">
                      {labels.priceRangeLabel}{' '}
                      <strong className="rate-tabular text-fg-primary">
                        {priceRangeText}
                      </strong>
                    </div>
                  )}

                  {(() => {
                    const rStats = getMerchantRadarStats(merchant);
                    const trustBadge = badgeByMerchantId.get(merchant.id);
                    const dosafeVal =
                      trustBadge?.signals.dosafeRiskScore != null
                        ? `${formatNumber(Math.round(trustBadge.signals.dosafeRiskScore), locale)}/100`
                        : labels.reviewRiskNoData;
                    const reviewVal =
                      trustBadge?.signals.reviewRiskScore != null
                        ? `${formatNumber(Math.round(trustBadge.signals.reviewRiskScore), locale)}/100`
                        : labels.reviewRiskNoData;
                    const authorityVal = trustBadge?.signals.isOfficial
                      ? trustBadge.signals.combinedTrustScore != null
                        ? `${labels.officialBadge} (${formatNumber(Math.round(trustBadge.signals.combinedTrustScore), locale)}/100)`
                        : labels.officialBadge
                      : trustBadge?.signals.combinedTrustScore != null
                        ? `${formatNumber(Math.round(trustBadge.signals.combinedTrustScore), locale)}/100`
                        : labels.trustNoData;
                    const signalTooltip = trustBadge?.verifiedSafe
                      ? `${labels.verifiedSafeTooltip}: ${labels.verifiedSafeSignalDosafe} ${dosafeVal} | ${labels.verifiedSafeSignalReview} ${reviewVal} | ${labels.verifiedSafeSignalTrust} ${authorityVal} | ${labels.verifiedSafeSignalFakeZero}`
                      : '';
                    return (
                      <div
                        className="mb-[12px] flex flex-wrap items-center gap-[4px]"
                        data-testid="merchant-deal-radar-badge"
                      >
                        {trustBadge?.verifiedSafe && (
                          <details
                            open={openSafeDetailsIds.has(merchant.id)}
                            className={
                              openSafeDetailsIds.has(merchant.id)
                                ? 'w-full'
                                : 'inline-block'
                            }
                            data-testid="merchant-verified-safe-details"
                            onToggle={(e) => {
                              const isOpen = e.currentTarget.open;
                              setOpenSafeDetailsIds((prev) =>
                                updateOpenSafeDetailsIds(
                                  prev,
                                  merchant.id,
                                  isOpen
                                )
                              );
                            }}
                          >
                            <summary className="inline-flex min-h-[44px] cursor-pointer list-none items-center sm:min-h-[24px]">
                              <Badge
                                variant="success"
                                data-testid="merchant-verified-safe-badge"
                                title={signalTooltip}
                              >
                                <BsShieldCheck aria-hidden="true" />
                                {labels.verifiedSafeBadge}
                              </Badge>
                            </summary>
                            <div
                              className="mt-[8px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-[13px] text-fg-primary"
                              data-testid="merchant-verified-safe-breakdown"
                            >
                              <div className="mb-[4px] font-semibold text-ink-success">
                                {labels.verifiedSafeTooltip}
                              </div>
                              <ul className="m-[0px]! flex list-none flex-col gap-[4px] p-[0px]!">
                                <li>
                                  {labels.verifiedSafeSignalDosafe}{' '}
                                  <strong>{dosafeVal}</strong>
                                </li>
                                <li>
                                  {labels.verifiedSafeSignalReview}{' '}
                                  <strong>{reviewVal}</strong>
                                </li>
                                <li>
                                  {labels.verifiedSafeSignalTrust}{' '}
                                  <strong>{authorityVal}</strong>
                                </li>
                                <li>{labels.verifiedSafeSignalFakeZero}</li>
                              </ul>
                            </div>
                          </details>
                        )}
                        {rStats.genuineDealCount > 0 && (
                          <Badge
                            variant="success"
                            className="max-w-full text-left whitespace-normal"
                          >
                            {t('radarGenuineBadge', {
                              count: rStats.genuineDealCount,
                              pct: formatPlainPercent(
                                rStats.bestSavingsPct,
                                locale
                              ),
                            })}
                          </Badge>
                        )}
                        {rStats.fakeTrapCount > 0 ? (
                          <Badge
                            variant="danger"
                            className="max-w-full text-left whitespace-normal"
                          >
                            {t('radarFakeBadge', {
                              count: rStats.fakeTrapCount,
                            })}
                          </Badge>
                        ) : (
                          <Badge
                            variant="secondary"
                            className="max-w-full text-left whitespace-normal"
                          >
                            {t('radarZeroFakeBadge')}
                          </Badge>
                        )}
                      </div>
                    );
                  })()}

                  <div className="mt-auto flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
                    <Button
                      variant="primary"
                      size="sm"
                      wrap
                      className="min-h-[44px] sm:min-h-9"
                      asChild
                    >
                      <Link href={`/merchants/${merchant.id}`}>
                        {labels.viewTrustProfileCta}
                      </Link>
                    </Button>
                    {merchant.url && (
                      <Button
                        variant="outline"
                        size="sm"
                        wrap
                        className="min-h-[44px] sm:min-h-9"
                        asChild
                      >
                        <a
                          href={merchant.url}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {labels.openStorefrontCta}
                        </a>
                      </Button>
                    )}
                  </div>
                </Card>
              );
            })}
          </div>
          {matchedCount > visibleMerchants.length && (
            <div className="mt-[24px] text-center">
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                className="min-h-[44px] sm:min-h-9"
                onClick={handleShowMore}
                disabled={loadingMore}
              >
                {t('showMoreMerchants', {
                  count: matchedCount - visibleMerchants.length,
                })}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
