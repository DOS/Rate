'use client';

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import dynamic from 'next/dynamic';
import { useLocale, useTranslations } from 'next-intl';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  merchantRiskTone,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import {
  formatMerchantPricingRiskSummaryText,
  resolveMerchantPricingRisk,
} from '@/lib/merchant-pricing-risk';
import {
  discountVerdictCopy,
  resolveInspectDiscountBadgeTone,
  type VerdictTranslator,
} from '@/lib/discount-verdict-copy';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import {
  evaluateOmnibusPriceAudit,
  formatOmnibusAuditCopy,
  resolveOmnibusReferenceAnchorMs,
  sanitizeOmnibusPriceVnd,
  type OmnibusPriceAuditResult,
  type OmnibusVerdictTranslator,
} from '@/lib/omnibus-price-audit';
import {
  formatExpertStarsText,
  formatScoreFixed,
  roundScore,
} from '@/lib/rating-display';
import { isRecordAutomatedBenchmarkOnly } from '@/lib/expert-citations';
import AnalyzerText from '@/components/reviews/AnalyzerText';
import ExportMenu from '@/components/elementary/ExportMenu';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { TableContainer } from '@/components/ui/table';
import { IntentLink } from '@/components/elementary/IntentLink';
import MerchantAvatar from '@/components/merchants/MerchantAvatar';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { extractMerchantLogoUrl } from '@/lib/merchant-logo';
import type {
  OfferDiscountAnalysis,
  UrlInspectionResult,
} from '@/lib/rate-domain';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  productImageUrl,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveEffectiveReviewCount,
  resolveListingPriceCurrency,
  resolveProductImageUrl,
} from '@/lib/rate-domain-shell';
import {
  resolveCompareBatteryMah,
  resolveCompareRamGb,
  resolveCompareStorageGb,
} from '@/lib/compare-spec-extractors';
import CompareQuickToggle from '@/components/compare/CompareQuickToggle';
import PriceWatchButton from '@/components/watchlist/PriceWatchButton';
import RadarBadge from '@/components/radar/RadarBadge';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import {
  EMPTY_RADAR_SIGNAL,
  getRadarSignal,
  isMultiPlatformFloor,
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
} from '@/lib/deal-radar-client';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import { escapeCsvCell } from '@/lib/csv-safe';
import type { KeySpecs } from '@repo/shared-data';
import { InspectIcon } from '@/components/inspect/InspectIcon';
import ContentText from '@/components/elementary/ContentText';
import SpecText from '@/components/elementary/SpecText';
import { contentLang } from '@/lib/content-lang';
import { trimOuterChars } from '@/lib/string-trim';
import { SAMPLE_AUDIT_URLS } from '@/lib/inspect-samples';
import {
  IMPLAUSIBLY_LOW_RATIO,
  MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  implausiblyLowIndexes,
  isImplausiblyLowPrice,
  isOfferImplausiblyLowAgainstInStock,
  minimumListingPriceVnd,
  normalizeOfferId,
  plausibleMinPrice,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  isOfferCurrent,
  isOfferNonNew,
  isOfferUnavailable,
  type OfferAvailability,
} from '@/lib/product-market-stats';
import {
  collapseWhitespace,
  formatDecimal,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainDecimal,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
  formatPlainPercent,
  toFormatLocale,
} from '@/lib/locale-format';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import {
  ORIGIN_SAMPLE_CODES,
  isOriginCodeCandidate,
  isSensitiveSerialOrImei,
  sanitizeOriginInput,
  verifyOriginCode,
  type OriginVerificationResult,
} from '@/lib/origin-code-verify';

function OriginCodeVerifierPanelSkeleton() {
  return (
    <div
      aria-busy="true"
      data-testid="origin-verification-panel-skeleton"
      className="flex min-h-[420px] flex-col gap-[24px]"
    >
      <Card className="min-h-[104px] border-border-subtle bg-surface p-[16px] shadow-xs sm:p-[20px]">
        <div className="h-[18px] w-[220px] max-w-full rounded-[6px] bg-elevated" />
        <div className="mt-[10px] h-[14px] w-[360px] max-w-full rounded-[6px] bg-elevated" />
      </Card>
      <Card className="min-h-[292px] border-border-subtle bg-surface p-[20px] shadow-xs sm:p-[24px]">
        <div className="h-[20px] w-[260px] max-w-full rounded-[6px] bg-elevated" />
        <div className="mt-[12px] h-[14px] w-full max-w-[540px] rounded-[6px] bg-elevated" />
        <div className="mt-[8px] h-[14px] w-full max-w-[440px] rounded-[6px] bg-elevated" />
        <div className="mt-[20px] grid grid-cols-1 gap-[12px] md:grid-cols-2">
          <div className="h-[112px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated" />
          <div className="h-[112px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated" />
        </div>
      </Card>
    </div>
  );
}

const CameraBarcodeScannerModal = dynamic(
  () => import('@/components/inspect/CameraBarcodeScannerModal'),
  { ssr: false }
);

const OriginCodeVerifierPanel = dynamic(
  () => import('@/components/inspect/OriginCodeVerifierPanel'),
  { loading: () => <OriginCodeVerifierPanelSkeleton /> }
);

function preloadOriginCodeVerifierPanel(): void {
  if (typeof window !== 'undefined') {
    void import('@/components/inspect/OriginCodeVerifierPanel').catch(() => {});
  }
}

export interface InspectChunkErrorBoundaryProps {
  readonly title: string;
  readonly description: string;
  readonly retryLabel: string;
  readonly dismissLabel?: string;
  readonly resetKey?: string;
  readonly testId: string;
  readonly onError?: (error: Error) => void;
  readonly onRetry?: () => void;
  readonly onDismiss?: () => void;
  readonly children: React.ReactNode;
}

interface InspectChunkErrorBoundaryState {
  readonly hasError: boolean;
  readonly retryNonce: number;
}

/**
 * Local error boundary for dynamically imported `/inspect` chunks
 * (`OriginCodeVerifierPanel` and `CameraBarcodeScannerModal`) so a transient
 * chunk-load failure recovers in-place via a semantic-token retry card without
 * tripping the outer `InspectErrorBoundary` (DOS/Rate#4514, DOS/Rate#4520).
 *
 * Every recovery path (`handleRetry`, `resetKey` change after error, and
 * `handleDismiss` after error) invokes `onRetry` and increments `retryNonce`
 * so the caller replaces the permanently-rejected `React.lazy` / `next/dynamic`
 * instance with a fresh loader.
 */
export class InspectChunkErrorBoundary extends React.Component<
  InspectChunkErrorBoundaryProps,
  InspectChunkErrorBoundaryState
> {
  state: InspectChunkErrorBoundaryState = { hasError: false, retryNonce: 0 };

  static getDerivedStateFromError(): Pick<
    InspectChunkErrorBoundaryState,
    'hasError'
  > {
    return { hasError: true };
  }

  override componentDidCatch(error: Error): void {
    this.props.onError?.(error);
  }

  override componentDidUpdate(prevProps: InspectChunkErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.props.onRetry?.();
      this.setState((prev) => ({
        hasError: false,
        retryNonce: prev.retryNonce + 1,
      }));
    }
  }

  handleRetry = (): void => {
    this.props.onRetry?.();
    this.setState((prev) => ({
      hasError: false,
      retryNonce: prev.retryNonce + 1,
    }));
  };

  handleDismiss = (): void => {
    if (this.state.hasError) {
      this.props.onRetry?.();
      this.setState((prev) => ({
        hasError: false,
        retryNonce: prev.retryNonce + 1,
      }));
    }
    this.props.onDismiss?.();
  };

  override render() {
    if (this.state.hasError) {
      return (
        <Card
          role="alert"
          data-testid={this.props.testId}
          className="mb-[16px] flex flex-col gap-[12px] rounded-[14px] border-[1px] border-solid border-status-bad-fg/35 bg-surface p-[16px] shadow-xs sm:p-[20px]"
        >
          <div className="flex items-start gap-[10px]">
            <InspectIcon
              name="exclamationTriangleFill"
              aria-hidden="true"
              className="mt-[2px] shrink-0 text-status-bad-fg"
            />
            <div className="min-w-0 flex-1">
              <p className="m-[0px]! text-[14px] font-semibold text-fg-primary">
                {this.props.title}
              </p>
              <p className="mt-[4px] mb-[0px]! text-[13px] text-fg-secondary">
                {this.props.description}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-[8px]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              data-testid={`${this.props.testId}-retry`}
              onClick={this.handleRetry}
            >
              {this.props.retryLabel}
            </Button>
            {this.props.dismissLabel && this.props.onDismiss ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-[44px] sm:min-h-9"
                data-testid={`${this.props.testId}-dismiss`}
                onClick={this.handleDismiss}
              >
                {this.props.dismissLabel}
              </Button>
            ) : null}
          </div>
        </Card>
      );
    }

    return (
      <React.Fragment key={this.state.retryNonce}>
        {this.props.children}
      </React.Fragment>
    );
  }
}

const INSPECT_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const INSPECT_BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const INSPECT_HAS_CONTROL_OR_BIDI_RE =
  /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;

export const CANONICAL_INSPECT_PATH = '/inspect';
const CANONICAL_INSPECT_PATH_RE = /^(?:\/(?:vi|en|cs))?\/inspect\/?$/i;
const MAX_INSPECT_URL_PART_LEN = 2_048;
const MAX_INSPECT_RAW_SEARCH_LEN = 16_384;
const MAX_INSPECT_PRESERVED_PARAMS = 64;
const MAX_INSPECT_SEARCH_PARAMS_SCAN = 512;

export interface InspectLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface InspectHistoryLike {
  readonly state: unknown;
  pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

export type InspectHistorySyncMode = 'push' | 'replace';

export type InspectPopStateAction =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'inspect'; readonly query: string }
  | {
      readonly kind: 'origin';
      readonly query: string;
      readonly stripHistory: boolean;
    }
  | { readonly kind: 'restore_initial'; readonly query: string }
  | { readonly kind: 'clear' };

function readInspectHostProp(obj: object, key: string): unknown {
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function sanitizeInspectHash(rawHash: unknown): string {
  if (
    typeof rawHash !== 'string' ||
    rawHash.length === 0 ||
    HAS_LONE_SURROGATE_RE.test(rawHash)
  ) {
    return '';
  }
  const cleaned = sliceUtf16Safe(
    rawHash
      .replace(INSPECT_BIDI_AND_FORMAT_RE, '')
      .replace(INSPECT_CONTROL_CHARS_RE, '')
      .trim(),
    MAX_INSPECT_URL_PART_LEN
  );
  return cleaned.startsWith('#') ? cleaned : '';
}

export function isInspectPathname(rawPathname: unknown): boolean {
  if (
    typeof rawPathname !== 'string' ||
    rawPathname.length === 0 ||
    rawPathname.length > MAX_INSPECT_URL_PART_LEN ||
    HAS_LONE_SURROGATE_RE.test(rawPathname) ||
    INSPECT_HAS_CONTROL_OR_BIDI_RE.test(rawPathname) ||
    rawPathname.includes('\\') ||
    rawPathname.includes('?') ||
    rawPathname.includes('#')
  ) {
    return false;
  }
  return CANONICAL_INSPECT_PATH_RE.test(rawPathname.trim());
}

export function parseInspectQueryFromSearch(
  rawSearch: string | URLSearchParams | null | undefined
): string {
  if (rawSearch == null) return '';
  try {
    let params: URLSearchParams;
    if (rawSearch instanceof URLSearchParams) {
      params = rawSearch;
    } else if (typeof rawSearch === 'string') {
      const stripped = rawSearch.startsWith('?')
        ? rawSearch.slice(1)
        : rawSearch;
      if (!stripped || stripped.length > MAX_INSPECT_RAW_SEARCH_LEN) {
        return '';
      }
      params = new URLSearchParams(stripped);
    } else {
      return '';
    }
    const primary = sanitizeInspectQuery(params.get('q'));
    if (primary) return primary;
    return sanitizeInspectQuery(params.get('url'));
  } catch {
    return '';
  }
}

export function buildInspectHistoryHref(
  query: unknown,
  options?: {
    readonly currentSearch?: string | URLSearchParams | null;
    readonly hash?: string | null;
  }
): string {
  const nextParams = new URLSearchParams();
  const rawCurrent = options?.currentSearch;
  if (rawCurrent != null) {
    try {
      let existing: URLSearchParams | null = null;
      if (rawCurrent instanceof URLSearchParams) {
        existing = rawCurrent;
      } else if (typeof rawCurrent === 'string') {
        const stripped = rawCurrent.startsWith('?')
          ? rawCurrent.slice(1)
          : rawCurrent;
        if (stripped && stripped.length <= MAX_INSPECT_RAW_SEARCH_LEN) {
          existing = new URLSearchParams(stripped);
        }
      }
      if (existing) {
        let kept = 0;
        let scanned = 0;
        for (const [k, v] of existing.entries()) {
          scanned += 1;
          if (
            scanned > MAX_INSPECT_SEARCH_PARAMS_SCAN ||
            kept >= MAX_INSPECT_PRESERVED_PARAMS
          ) {
            break;
          }
          const lower = k.toLowerCase();
          if (
            !k ||
            lower === 'q' ||
            lower === 'url' ||
            UNSAFE_OBJECT_KEYS.has(lower) ||
            k.length > 256 ||
            v.length > MAX_INSPECT_URL_PART_LEN ||
            HAS_LONE_SURROGATE_RE.test(k) ||
            HAS_LONE_SURROGATE_RE.test(v) ||
            INSPECT_HAS_CONTROL_OR_BIDI_RE.test(k) ||
            INSPECT_HAS_CONTROL_OR_BIDI_RE.test(v)
          ) {
            continue;
          }
          nextParams.append(k, v);
          kept += 1;
        }
      }
    } catch {
      // Ignore malformed currentSearch and preserve no extra params.
    }
  }

  const cleanQuery = sanitizePublicInspectQuery(query);
  if (cleanQuery) {
    nextParams.set('q', cleanQuery);
  }
  const qs = nextParams.toString();
  const hash = sanitizeInspectHash(options?.hash);
  return `${CANONICAL_INSPECT_PATH}${qs ? `?${qs}` : ''}${hash}`;
}

export function sanitizePublicInspectQuery(
  rawQuery: unknown,
  fallbackQuery?: unknown
): string {
  const clean = sanitizeInspectQuery(rawQuery);
  if (clean && !isSensitiveSerialOrImei(clean)) {
    return clean;
  }
  const fallback = sanitizeInspectQuery(fallbackQuery);
  return fallback && !isSensitiveSerialOrImei(fallback) ? fallback : '';
}

export function buildInspectShareUrl(
  origin: unknown,
  query: unknown,
  fallbackQuery?: unknown
): string {
  const cleanOrigin =
    (typeof origin === 'string'
      ? origin.replace(INSPECT_CONTROL_CHARS_RE, '').trim().replace(/\/+$/, '')
      : '') || 'https://rate.vn';
  const publicQuery = sanitizePublicInspectQuery(query, fallbackQuery);
  return publicQuery
    ? `${cleanOrigin}${CANONICAL_INSPECT_PATH}?q=${encodeURIComponent(publicQuery)}`
    : `${cleanOrigin}${CANONICAL_INSPECT_PATH}`;
}

/**
 * Syncs `/inspect` query state directly via the browser History API
 * (`pushState` for new queries, `replaceState` for canonicalizing identical
 * queries or explicit replace) without triggering a redundant Next.js
 * `force-dynamic` SSR re-fetch.
 */
export function syncInspectHistory(
  locationLike: InspectLocationLike | null | undefined,
  historyLike: InspectHistoryLike | null | undefined,
  query: unknown,
  mode: InspectHistorySyncMode = 'push'
): InspectHistorySyncMode | null {
  if (
    locationLike === null ||
    typeof locationLike !== 'object' ||
    safeIsArray(locationLike) ||
    historyLike === null ||
    typeof historyLike !== 'object' ||
    safeIsArray(historyLike)
  ) {
    return null;
  }
  const pathname = readInspectHostProp(locationLike, 'pathname');
  const search = readInspectHostProp(locationLike, 'search');
  const hash = readInspectHostProp(locationLike, 'hash');
  if (
    typeof pathname !== 'string' ||
    typeof search !== 'string' ||
    typeof hash !== 'string' ||
    !isInspectPathname(pathname) ||
    HAS_LONE_SURROGATE_RE.test(hash)
  ) {
    return null;
  }

  const cleanQuery = sanitizePublicInspectQuery(query);
  const currentQuery = parseInspectQueryFromSearch(search);
  const currentHref = `${pathname}${search}${hash}`;
  const nextHref = buildInspectHistoryHref(cleanQuery, {
    currentSearch: search,
    hash,
  });
  if (nextHref === currentHref) {
    return null;
  }

  const effectiveMode: InspectHistorySyncMode =
    mode === 'replace' || currentQuery === cleanQuery ? 'replace' : 'push';
  const methodKey = effectiveMode === 'push' ? 'pushState' : 'replaceState';
  const historyFn = readInspectHostProp(historyLike, methodKey);
  if (typeof historyFn !== 'function') {
    return null;
  }

  const historyState = readInspectHostProp(historyLike, 'state') ?? null;
  try {
    (
      historyFn as (
        data: unknown,
        unused: string,
        url?: string | URL | null
      ) => void
    ).call(historyLike, historyState, '', nextHref);
    return effectiveMode;
  } catch {
    return null;
  }
}

export function resolveInspectPopStateAction(params: {
  readonly pathname: unknown;
  readonly search: unknown;
  readonly currentCommittedQuery: string;
  readonly initialQuery: string;
  readonly hasInitialInspection: boolean;
  readonly defaultSampleQuery?: string;
}): InspectPopStateAction {
  if (!isInspectPathname(params.pathname)) {
    return { kind: 'ignore' };
  }
  const nextQuery = parseInspectQueryFromSearch(
    typeof params.search === 'string' ||
      params.search instanceof URLSearchParams
      ? params.search
      : ''
  );
  const currentClean = sanitizeInspectQuery(params.currentCommittedQuery);
  if (nextQuery) {
    if (isSensitiveSerialOrImei(nextQuery)) {
      return { kind: 'origin', query: nextQuery, stripHistory: true };
    }
    if (isOriginCodeCandidate(nextQuery)) {
      return { kind: 'origin', query: nextQuery, stripHistory: false };
    }
    if (nextQuery === currentClean) {
      return { kind: 'ignore' };
    }
    return { kind: 'inspect', query: nextQuery };
  }
  if (!currentClean) {
    return { kind: 'ignore' };
  }
  const initialClean = sanitizeInspectQuery(params.initialQuery);
  if (!initialClean && params.hasInitialInspection) {
    const fallbackQuery =
      sanitizeInspectQuery(params.defaultSampleQuery) ||
      SAMPLE_AUDIT_URLS[0]!.query;
    return { kind: 'restore_initial', query: fallbackQuery };
  }
  return { kind: 'clear' };
}

export function resolveInspectMerchantLogoUrl(
  merchantRecord: unknown
): string | null {
  return extractMerchantLogoUrl(merchantRecord);
}

export function resolveInspectOfferMerchantLogoUrl(
  offer:
    | {
        readonly merchant?: { readonly id?: string | null } | null;
      }
    | null
    | undefined,
  fallbackMerchant?: {
    readonly id?: string | null;
    readonly logo_url?: string | null;
  } | null
): string | null {
  const direct = extractMerchantLogoUrl(offer?.merchant);
  if (direct) return direct;
  if (
    offer?.merchant?.id &&
    fallbackMerchant?.id &&
    offer.merchant.id === fallbackMerchant.id
  ) {
    return extractMerchantLogoUrl(fallbackMerchant);
  }
  return null;
}

export type InspectProductTitleInput = Parameters<
  typeof formatProductDisplayTitle
>[0] & {
  readonly display_name?: string | null;
};

/**
 * Prefers the API-supplied localized `display_name` when present, falling back
 * to `formatProductDisplayTitle` for server-hydrated or mock records.
 */
export function resolveInspectProductDisplayName(
  product: InspectProductTitleInput | null | undefined,
  locale?: string | null,
  options?: Parameters<typeof formatProductDisplayTitle>[2]
): string {
  const apiDisplayName =
    typeof product?.display_name === 'string'
      ? product.display_name.trim()
      : '';
  if (apiDisplayName) return apiDisplayName;
  return formatProductDisplayTitle(product, locale, options);
}

export function sanitizeInspectQuery(rawQuery: unknown, maxLen = 512): string {
  if (typeof rawQuery !== 'string') return '';
  const cleaned = stripLoneSurrogates(rawQuery)
    .replace(INSPECT_CONTROL_CHARS_RE, ' ')
    .replace(/`+/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen
    ? sliceUtf16Safe(cleaned, maxLen).trim()
    : cleaned;
}

function parseInspectFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const cleaned = value.replace(INSPECT_CONTROL_CHARS_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return null;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function sanitizeInspectPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  const num = parseInspectFiniteNumber(value);
  if (num == null || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  const sanitized = sanitizeCurrencyPriceValue(num, currency);
  return sanitized > 0 && sanitized <= MAX_VALID_VND_PRICE ? sanitized : 0;
}

export function formatInspectPriceVndOrDash(
  value: unknown,
  locale?: string | null,
  currency?: string | null
): string {
  const safePrice = sanitizeInspectPriceVnd(value, currency);
  if (safePrice <= 0) return '-';
  return currency === 'PCT'
    ? formatListingPrice(safePrice, currency, locale)
    : formatPriceVnd(safePrice, locale);
}

export function formatInspectSuggestionLabel(
  name: string,
  minPrice: unknown,
  locale?: string | null,
  currency?: string | null
): string {
  const safePrice = sanitizeInspectPriceVnd(minPrice, currency);
  if (safePrice <= 0) return name;
  const formatted =
    currency === 'PCT'
      ? formatListingPrice(safePrice, currency, locale)
      : formatPriceVnd(safePrice, locale);
  return `${name} (${formatted})`;
}

export function sanitizeInspectDownloadSlug(
  value: unknown,
  fallback = 'audit'
): string {
  if (typeof value !== 'string') return fallback;
  const normalized = value
    .replace(INSPECT_CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  const slug = trimOuterChars(normalized, '-').slice(0, 80);
  return slug || fallback;
}

function inspectRiskToneClasses(tone: MerchantRiskTone): {
  textClass: string;
  barClass: string;
} {
  return {
    textClass:
      tone === 'good'
        ? 'text-success'
        : tone === 'warn'
          ? 'text-warning-emphasis'
          : 'text-danger',
    barClass:
      tone === 'good'
        ? 'bg-success'
        : tone === 'warn'
          ? 'bg-warning'
          : 'bg-danger',
  };
}

function inspectRiskTailwindClasses(tone: MerchantRiskTone): {
  textClass: string;
  barClass: string;
} {
  return {
    textClass:
      tone === 'good'
        ? 'text-ink-success'
        : tone === 'warn'
          ? 'text-ink-warning'
          : 'text-ink-danger',
    barClass:
      tone === 'good'
        ? 'bg-ink-success'
        : tone === 'warn'
          ? 'bg-ink-warning'
          : 'bg-ink-danger',
  };
}

export function inspectDosafeDisplay(
  merchant: Parameters<typeof knownDosafeRiskScore>[0] | null | undefined
): {
  score: number;
  tone: MerchantRiskTone;
  textClass: string;
  barClass: string;
  widthPct: number;
} | null {
  if (!merchant) return null;
  const rawDosafeScore = knownDosafeRiskScore(merchant);
  if (rawDosafeScore == null) return null;
  const dosafeScore = Math.min(100, Math.max(0, Math.round(rawDosafeScore)));
  const tone = merchantRiskTone(dosafeScore);
  return {
    score: dosafeScore,
    tone,
    ...inspectRiskToneClasses(tone),
    widthPct: Math.min(100, Math.max(4, dosafeScore)),
  };
}

export function inspectReviewRiskDisplay(
  merchant:
    | {
        review_risk_score?: number | string | null;
        review_risk_breakdown?: { total_reviews?: unknown } | null;
      }
    | null
    | undefined
): {
  score: number;
  tone: MerchantRiskTone;
  textClass: string;
  barClass: string;
  widthPct: number;
} | null {
  if (!merchant || !hasReviewRiskEvidence(merchant.review_risk_breakdown)) {
    return null;
  }
  const rawReviewScore = parseInspectFiniteNumber(merchant.review_risk_score);
  if (rawReviewScore == null) return null;
  const reviewScore = Math.min(100, Math.max(0, Math.round(rawReviewScore)));
  const tone = merchantRiskTone(reviewScore);
  return {
    score: reviewScore,
    tone,
    ...inspectRiskToneClasses(tone),
    widthPct: Math.min(100, Math.max(4, reviewScore)),
  };
}

export function orderInspectOffers<
  T extends {
    id: string;
    price_current: number;
    availability?: OfferAvailability | null;
  },
>(
  offers: readonly T[] | null | undefined,
  minFloorVnd = MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  currency?: string | null
): {
  inStockOffers: T[];
  plausibilityOffers: T[];
  implausibleOfferIds: Set<string>;
  listedOffers: T[];
} {
  const safeOffers = Array.isArray(offers) ? offers : [];
  const inStockOffers = safeOffers.filter((o) => isOfferCurrent(o));
  const hasInStock = inStockOffers.length > 0;
  const plausibilityOffers = hasInStock ? inStockOffers : safeOffers;
  const flaggedIndexes = implausiblyLowIndexes(
    plausibilityOffers.map((o) => o?.price_current)
  );
  const implausibleOfferIds = new Set<string>();
  for (const idx of flaggedIndexes) {
    const cleanId = normalizeOfferId(plausibilityOffers[idx]?.id);
    if (cleanId) implausibleOfferIds.add(cleanId);
  }

  let plausibleCutoff = 0;
  if (hasInStock && flaggedIndexes.size === 0 && inStockOffers.length >= 2) {
    const validPrices: number[] = [];
    for (let i = 0; i < inStockOffers.length; i++) {
      const p = inStockOffers[i]!.price_current;
      if (
        typeof p === 'number' &&
        Number.isFinite(p) &&
        p > 0 &&
        p <= MAX_VALID_VND_PRICE
      ) {
        validPrices.push(p);
      } else {
        const sp = sanitizeInspectPriceVnd(p, currency);
        if (sp > 0) validPrices.push(sp);
      }
    }
    if (validPrices.length >= 2) {
      validPrices.sort((a, b) => a - b);
      plausibleCutoff =
        validPrices[Math.floor((validPrices.length - 1) / 2)]! *
        IMPLAUSIBLY_LOW_RATIO;
    }
  }

  const inStockPlausible: T[] = [];
  const inStockBait: T[] = [];
  const unavailablePlausible: T[] = [];
  const unavailableBait: T[] = [];
  let inStockCursor = 0;
  for (let i = 0; i < safeOffers.length; i++) {
    const offer = safeOffers[i]!;
    const unavailable = isOfferUnavailable(offer);
    const rawPrice = offer.price_current;
    const safePrice =
      typeof rawPrice === 'number'
        ? Number.isFinite(rawPrice) &&
          rawPrice > 0 &&
          rawPrice <= MAX_VALID_VND_PRICE
          ? sanitizeCurrencyPriceValue(rawPrice, currency)
          : 0
        : sanitizeInspectPriceVnd(rawPrice, currency);
    const subFloorOrExplicit =
      (offer as { implausiblyLow?: boolean | null }).implausiblyLow === true ||
      (safePrice > 0 && minFloorVnd > 0 && safePrice < minFloorVnd);

    if (!unavailable) {
      const idx = inStockCursor++;
      if (subFloorOrExplicit || flaggedIndexes.has(idx)) {
        inStockBait.push(offer);
      } else {
        inStockPlausible.push(offer);
      }
    } else if (!hasInStock) {
      if (subFloorOrExplicit || flaggedIndexes.has(i)) {
        unavailableBait.push(offer);
      } else {
        unavailablePlausible.push(offer);
      }
    } else if (subFloorOrExplicit) {
      unavailableBait.push(offer);
    } else if (
      flaggedIndexes.size === 0 &&
      !(plausibleCutoff > 0 && safePrice > 0 && safePrice < plausibleCutoff)
    ) {
      unavailablePlausible.push(offer);
    } else if (
      isInspectOfferBait(
        offer,
        implausibleOfferIds,
        plausibilityOffers,
        minFloorVnd,
        currency
      )
    ) {
      unavailableBait.push(offer);
    } else {
      unavailablePlausible.push(offer);
    }
  }
  const listedOffers = [
    ...inStockPlausible,
    ...inStockBait,
    ...unavailablePlausible,
    ...unavailableBait,
  ];
  return {
    inStockOffers,
    plausibilityOffers,
    implausibleOfferIds,
    listedOffers,
  };
}

export function filterInspectOfferDiscount<
  T extends { verdict?: string | null },
>(analysis: T | null | undefined, unavailable: boolean): T | null {
  if (!analysis) return null;
  if (
    unavailable &&
    analysis.verdict !== 'fake_discount' &&
    analysis.verdict !== 'suspicious_discount'
  ) {
    return null;
  }
  return analysis;
}

export interface InspectLimitedHistoryCopy {
  readonly label: string;
  readonly explanation: string;
}

/**
 * Resolves the verdict label and explanation for `/inspect` exports (Markdown
 * and CSV) so single-observation `genuine_deal` offers match the page's
 * limited-history badge and explanation (DOS/Rate#4690).
 */
export function resolveInspectExportVerdictCopy(
  tVerdict: VerdictTranslator,
  discount: OfferDiscountAnalysis,
  locale: string,
  limitedHistoryCopy?: InspectLimitedHistoryCopy | null
): { label: string; explanation: string } {
  if (
    limitedHistoryCopy &&
    discount != null &&
    typeof discount === 'object' &&
    !Array.isArray(discount) &&
    Object.hasOwn(discount, 'verdict') &&
    discount.verdict === 'genuine_deal' &&
    resolveInspectDiscountBadgeTone(discount) === 'secondary'
  ) {
    return {
      label: limitedHistoryCopy.label,
      explanation: limitedHistoryCopy.explanation,
    };
  }
  return discountVerdictCopy(tVerdict, discount, locale);
}

/**
 * The copied Markdown's price verdict, `**label** (explanation)`, in the UI
 * locale so prices and percentages match the page badges (DOS/Rate#1711).
 */
export function inspectMarkdownPriceVerdict(
  tVerdict: VerdictTranslator,
  discount: OfferDiscountAnalysis,
  locale: string,
  limitedHistoryCopy?: InspectLimitedHistoryCopy | null
): string {
  const copy = resolveInspectExportVerdictCopy(
    tVerdict,
    discount,
    locale,
    limitedHistoryCopy
  );
  return `**${copy.label}** (${copy.explanation})`;
}

export function sanitizeInspectOriginalPriceVnd(
  priceOriginal: unknown,
  priceCurrent: unknown,
  currency?: string | null
): number {
  const safeCurrent = sanitizeInspectPriceVnd(priceCurrent, currency);
  const safeOrig = sanitizeInspectPriceVnd(priceOriginal, currency);
  return safeCurrent > 0 && safeOrig > safeCurrent ? safeOrig : 0;
}

export function resolveInspectMasterMinPriceVnd(params: {
  matchedOffer?: {
    id?: string | null;
    price_current?: unknown;
    availability?: OfferAvailability | null;
    implausiblyLow?: boolean | null;
  } | null;
  allOffers?:
    | readonly {
        id: string;
        title?: unknown;
        price_current: number;
        availability?: OfferAvailability | null;
        implausiblyLow?: boolean | null;
      }[]
    | null;
  inStockOffers?:
    | readonly {
        id?: string | null;
        title?: unknown;
        price_current: number;
        availability?: OfferAvailability | null;
        implausiblyLow?: boolean | null;
      }[]
    | null;
  offerImplausiblyLow?: boolean;
  master?: {
    min_price?: unknown;
  } | null;
  minFloorVnd?: number;
  currency?: string | null;
}): number {
  const { matchedOffer, allOffers, master } = params;
  const currency = params.currency ?? null;
  const minFloorVnd =
    typeof params.minFloorVnd === 'number' &&
    Number.isFinite(params.minFloorVnd) &&
    params.minFloorVnd >= 0
      ? params.minFloorVnd
      : MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  const rawMasterMin = sanitizeInspectPriceVnd(master?.min_price, currency);
  const safeOfferCurrent = sanitizeInspectPriceVnd(
    matchedOffer?.price_current,
    currency
  );
  const hasAllOffers = Array.isArray(allOffers) && allOffers.length > 0;
  const hasExplicitInStock =
    Array.isArray(params.inStockOffers) && params.inStockOffers.length > 0;

  if (!hasAllOffers && !hasExplicitInStock) {
    if (minFloorVnd > 0 && rawMasterMin > 0 && rawMasterMin < minFloorVnd) {
      return 0;
    }
    const explicitBait =
      params.offerImplausiblyLow === true ||
      matchedOffer?.implausiblyLow === true ||
      (minFloorVnd > 0 &&
        safeOfferCurrent > 0 &&
        safeOfferCurrent < minFloorVnd);
    if (
      explicitBait &&
      safeOfferCurrent > 0 &&
      rawMasterMin === safeOfferCurrent
    ) {
      return 0;
    }
    return rawMasterMin;
  }

  const candidateOffers = hasExplicitInStock
    ? params.inStockOffers!
    : allOffers!;
  const matchedCanonicalId = normalizeOfferId(matchedOffer?.id);
  const excludeMatchedBait =
    params.offerImplausiblyLow === true ||
    matchedOffer?.implausiblyLow === true ||
    (minFloorVnd > 0 && safeOfferCurrent > 0 && safeOfferCurrent < minFloorVnd);

  const pricedNonBaitInStock = candidateOffers.filter((o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    if (!isOfferCurrent(o) || isOfferNonNew(o)) return false;
    if (o.implausiblyLow === true) return false;
    const price = sanitizeInspectPriceVnd(o.price_current, currency);
    if (price <= 0 || (minFloorVnd > 0 && price < minFloorVnd)) return false;
    if (excludeMatchedBait && matchedOffer) {
      if (o === matchedOffer) return false;
      if (
        price === safeOfferCurrent &&
        ((typeof o.id === 'string' && o.id === matchedOffer.id) ||
          (matchedCanonicalId !== '' &&
            normalizeOfferId(o.id) === matchedCanonicalId))
      ) {
        return false;
      }
    }
    return true;
  });

  if (pricedNonBaitInStock.length === 0) {
    return 0;
  }
  return plausibleMinPrice(0, pricedNonBaitInStock);
}

export function resolveInspectPriceVerdictPrices(params: {
  matchedOffer?: {
    id?: string | null;
    price_current?: unknown;
    price_original?: unknown;
    availability?: OfferAvailability | null;
    implausiblyLow?: boolean | null;
  } | null;
  allOffers?:
    | readonly {
        id: string;
        title?: unknown;
        price_current: number;
        availability?: OfferAvailability | null;
        implausiblyLow?: boolean | null;
      }[]
    | null;
  inStockOffers?:
    | readonly {
        id?: string | null;
        title?: unknown;
        price_current: number;
        availability?: OfferAvailability | null;
        implausiblyLow?: boolean | null;
      }[]
    | null;
  offerUnavailable?: boolean;
  offerImplausiblyLow?: boolean;
  master?: {
    min_price?: unknown;
    max_price?: unknown;
  } | null;
  priceHistory?: {
    lowestEverPrice?: unknown;
    highestEverPrice?: unknown;
  } | null;
  minFloorVnd?: number;
  currency?: string | null;
}): {
  currentPriceVnd: number;
  claimedOriginalVnd: number;
  historicalLowVnd: number;
  historicalHighVnd: number;
} {
  const { matchedOffer, allOffers, master, priceHistory } = params;
  const currency = params.currency ?? null;
  const minFloorVnd =
    typeof params.minFloorVnd === 'number' &&
    Number.isFinite(params.minFloorVnd) &&
    params.minFloorVnd >= 0
      ? params.minFloorVnd
      : MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  const safeOfferCurrent = sanitizeInspectPriceVnd(
    matchedOffer?.price_current,
    currency
  );
  const rawMasterMin = sanitizeInspectPriceVnd(master?.min_price, currency);
  const hasAllOffers = Array.isArray(allOffers) && allOffers.length > 0;
  let cachedOrdered: ReturnType<typeof orderInspectOffers> | null = null;
  const getOrdered = () => {
    if (!hasAllOffers) return null;
    if (!cachedOrdered) {
      cachedOrdered = orderInspectOffers(allOffers, minFloorVnd, currency);
    }
    return cachedOrdered;
  };

  const unavailable = Boolean(
    params.offerUnavailable ||
    (matchedOffer && isOfferUnavailable(matchedOffer))
  );
  const bait = (() => {
    if (
      params.offerImplausiblyLow === true ||
      matchedOffer?.implausiblyLow === true
    ) {
      return true;
    }
    if (
      minFloorVnd > 0 &&
      safeOfferCurrent > 0 &&
      safeOfferCurrent < minFloorVnd
    ) {
      return true;
    }
    if (
      minFloorVnd > 0 &&
      rawMasterMin >= minFloorVnd &&
      safeOfferCurrent > 0 &&
      safeOfferCurrent < rawMasterMin * IMPLAUSIBLY_LOW_RATIO
    ) {
      return true;
    }
    if (params.offerImplausiblyLow === false) {
      return false;
    }
    if (!matchedOffer || safeOfferCurrent <= 0) {
      return false;
    }
    const candidate =
      typeof matchedOffer.id === 'string' &&
      typeof matchedOffer.price_current === 'number'
        ? (matchedOffer as {
            id: string;
            price_current: number;
            availability?: OfferAvailability | null;
          })
        : {
            id: typeof matchedOffer.id === 'string' ? matchedOffer.id : '',
            price_current: safeOfferCurrent,
            availability: matchedOffer.availability ?? null,
          };
    const matchedCanonicalId = normalizeOfferId(matchedOffer.id);
    const isPeerOffer = (o: { id?: string | null; price_current: number }) => {
      if (o === matchedOffer) return false;
      if (
        ((typeof o.id === 'string' && o.id === matchedOffer.id) ||
          (matchedCanonicalId !== '' &&
            normalizeOfferId(o.id) === matchedCanonicalId)) &&
        sanitizeInspectPriceVnd(o.price_current, currency) === safeOfferCurrent
      ) {
        return false;
      }
      return true;
    };

    const ordered = getOrdered();
    if (ordered) {
      if (
        isInspectOfferBait(
          candidate,
          ordered.implausibleOfferIds,
          ordered.plausibilityOffers,
          minFloorVnd,
          currency
        )
      ) {
        return true;
      }
      return isImplausiblyLowPrice(
        safeOfferCurrent,
        plausibleOffers(ordered.plausibilityOffers.filter(isPeerOffer))
      );
    }
    if (
      Array.isArray(params.inStockOffers) &&
      params.inStockOffers.length > 0
    ) {
      if (
        isOfferImplausiblyLowAgainstInStock(candidate, params.inStockOffers)
      ) {
        return true;
      }
      return isImplausiblyLowPrice(
        safeOfferCurrent,
        plausibleOffers(params.inStockOffers.filter(isPeerOffer))
      );
    }
    return false;
  })();

  const safeFallbackMin = resolveInspectMasterMinPriceVnd({
    matchedOffer,
    allOffers,
    inStockOffers:
      params.inStockOffers ??
      (hasAllOffers ? (getOrdered()?.inStockOffers ?? null) : null),
    offerImplausiblyLow: bait,
    master,
    minFloorVnd,
    currency,
  });

  const suppressOfferPrices = unavailable || bait;
  const currentPriceVnd =
    (suppressOfferPrices ? 0 : safeOfferCurrent) || safeFallbackMin;
  const claimedOriginalVnd = suppressOfferPrices
    ? 0
    : sanitizeInspectOriginalPriceVnd(
        matchedOffer?.price_original,
        currentPriceVnd,
        currency
      );

  return {
    currentPriceVnd,
    claimedOriginalVnd,
    historicalLowVnd:
      sanitizeInspectPriceVnd(priceHistory?.lowestEverPrice, currency) ||
      safeFallbackMin,
    historicalHighVnd:
      sanitizeInspectPriceVnd(priceHistory?.highestEverPrice, currency) ||
      sanitizeInspectPriceVnd(master?.max_price, currency),
  };
}

export const resolveInspectVerdictPrices = resolveInspectPriceVerdictPrices;

export function buildInspectMarkdownPriceLines(params: {
  currentListedPrice: unknown;
  claimedOrigPrice: unknown;
  histLow: unknown;
  histHigh: unknown;
  labels: {
    currentPriceLabel: string;
    claimedOriginalLabel: string;
    historicalLowLabel: string;
    historicalHighLabel: string;
  };
  locale?: string | null;
  currency?: string | null;
}): string[] {
  const currency = params.currency ?? null;
  const fmtAmount = (amount: number) =>
    currency === 'PCT'
      ? formatListingPrice(amount, currency, params.locale)
      : formatPriceVnd(amount, params.locale);
  const current = sanitizeInspectPriceVnd(params.currentListedPrice, currency);
  const orig = sanitizeInspectPriceVnd(params.claimedOrigPrice, currency);
  const low = sanitizeInspectPriceVnd(params.histLow, currency);
  const high = sanitizeInspectPriceVnd(params.histHigh, currency);
  const out: string[] = [];
  if (current > 0) {
    const origSuffix =
      orig > current
        ? ` | ${params.labels.claimedOriginalLabel}: ${fmtAmount(orig)}`
        : '';
    out.push(
      `- **${params.labels.currentPriceLabel}:** ${fmtAmount(current)}${origSuffix}`
    );
  }
  if (low > 0 || high > 0) {
    const lowStr = low > 0 ? fmtAmount(low) : '-';
    const highStr = high > 0 ? fmtAmount(high) : '-';
    out.push(
      `- **${params.labels.historicalLowLabel} / ${params.labels.historicalHighLabel}:** ${lowStr} - ${highStr}`
    );
  }
  return out;
}

function formatInspectNonNegativePercent(
  value: unknown,
  locale?: string | null
): string {
  const num = parseInspectFiniteNumber(value);
  const safe = num != null && num > 0 ? num : 0;
  return formatPlainPercent(safe, locale);
}

function sanitizeInspectMarkdownInline(
  value: unknown,
  fallback: string,
  locale?: string | null,
  maxLen = 160
): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = collapseWhitespace(
    value.replace(INSPECT_CONTROL_CHARS_RE, ' ').replace(/\|/g, '-'),
    locale
  )
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

function sanitizeInspectMarkdownCodeSpan(
  value: unknown,
  fallback = '-',
  maxLen = 120
): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value
    .replace(INSPECT_CONTROL_CHARS_RE, ' ')
    .replace(/`+/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

function sanitizeInspectNullableScore100(value: unknown): number | null {
  const num = parseInspectFiniteNumber(value);
  if (num == null) return null;
  const clamped = Math.min(100, Math.max(0, Math.round(num)));
  return clamped === 0 ? 0 : clamped;
}

type InspectMarkdownKey =
  | 'title'
  | 'mdQuery'
  | 'mdProduct'
  | 'mdBuyerScore'
  | 'userNoScore'
  | 'mdExpertScore'
  | 'mdAutomatedBenchmarkScore'
  | 'verifiedReviewsCount'
  | 'mdPriceSignal'
  | 'mdPriceVerdict'
  | 'implausiblyLowBadge'
  | 'nonNewListingBadge'
  | 'limitedPriceHistoryBadge'
  | 'limitedPriceHistoryExplain'
  | 'currentPriceLabel'
  | 'claimedOriginalLabel'
  | 'historicalLowLabel'
  | 'historicalHighLabel'
  | 'radarGenuinePill'
  | 'radarGenuinePillCurrency'
  | 'radarBelowMedianPill'
  | 'radarBelowMedianPillCurrency'
  | 'radarFakePill'
  | 'radarSpreadPill'
  | 'radarSpreadPillCurrency'
  | 'mdSeller'
  | 'unknownShop'
  | 'mdTrustScore'
  | 'trustNoData'
  | 'dosafeRiskLabel'
  | 'pricingRiskLabel'
  | 'reviewRiskNoData'
  | 'reviewRiskLabel'
  | 'mdLink';

export type InspectMarkdownTranslator = (
  key: InspectMarkdownKey,
  values?: Record<string, string | number>
) => string;

export function buildInspectCsvHeaders(
  labels: {
    colMerchant: string;
    colListingTitle: string;
    colCurrentPrice: string;
    colOriginalPrice: string;
    historicalLowLabel: string;
    historicalHighLabel: string;
    colAuditStatus: string;
  },
  currency?: 'VND' | 'PCT' | string | null
): string[] {
  const priceUnit =
    typeof currency === 'string' && currency.trim().toUpperCase() === 'PCT'
      ? '%'
      : 'VND';
  return [
    labels.colMerchant,
    'Platform',
    labels.colListingTitle,
    `${labels.colCurrentPrice} (${priceUnit})`,
    `${labels.colOriginalPrice} (${priceUnit})`,
    `${labels.historicalLowLabel} (${priceUnit})`,
    `${labels.historicalHighLabel} (${priceUnit})`,
    '10-Platform Price Spread (%)',
    labels.colAuditStatus,
    ...RADAR_CSV_HEADERS,
  ];
}

export function buildInspectAuditMarkdown(params: {
  queryInput: string;
  origin: string;
  locale: string;
  t: InspectMarkdownTranslator;
  tVerdict: VerdictTranslator;
  tOffers: (
    key: 'offersDiscontinuedBadge' | 'offersUnavailableBadge'
  ) => string;
  master: UrlInspectionResult['masterProduct'] | null;
  masterUserRating: number;
  masterExpertRating10: number | null;
  radarSignal: ReturnType<typeof getRadarSignal>;
  offerImplausiblyLow: boolean;
  matchedOfferNonNew?: boolean;
  matchedOfferUnavailable: boolean;
  matchedOfferAvailability?: OfferAvailability | null;
  discount: OfferDiscountAnalysis | null;
  verdictPrices: ReturnType<typeof resolveInspectPriceVerdictPrices>;
  merchant: UrlInspectionResult['merchantProfile'] | null;
  safeMerchantTrust: number | null;
  dosafeDisplay: ReturnType<typeof inspectDosafeDisplay>;
  reviewRiskDisplay: ReturnType<typeof inspectReviewRiskDisplay>;
  currency?: string | null;
  suppressRetailPriceVerdict?: boolean;
}): string {
  const {
    queryInput,
    origin,
    locale,
    t,
    tVerdict,
    tOffers,
    master,
    masterUserRating,
    masterExpertRating10,
    radarSignal,
    offerImplausiblyLow,
    matchedOfferNonNew = false,
    matchedOfferUnavailable,
    matchedOfferAvailability,
    discount,
    verdictPrices,
    merchant,
    safeMerchantTrust,
    dosafeDisplay,
    reviewRiskDisplay,
    currency,
    suppressRetailPriceVerdict = false,
  } = params;
  const masterCategorySlug = master
    ? getMasterProductCategorySlug(master)
    : null;
  const mdCurrency =
    currency ||
    resolveListingPriceCurrency({
      categorySlug: masterCategorySlug,
      metadata: master?.metadata,
    });
  const cleanQuery = sanitizePublicInspectQuery(queryInput);
  const shareUrl = buildInspectShareUrl(origin, cleanQuery);
  const {
    currentPriceVnd: currentListedPrice,
    claimedOriginalVnd: rawClaimedOrig,
    historicalLowVnd: histLow,
    historicalHighVnd: histHigh,
  } = verdictPrices;
  const matchedGenuineDeal = radarSignal.genuineDeal ?? null;
  const genuineDealCurrency = matchedGenuineDeal?.currency ?? mdCurrency;
  const genuinePillKey = isMultiPlatformFloor(matchedGenuineDeal)
    ? genuineDealCurrency === 'PCT'
      ? 'radarGenuinePillCurrency'
      : 'radarGenuinePill'
    : genuineDealCurrency === 'PCT'
      ? 'radarBelowMedianPillCurrency'
      : 'radarBelowMedianPill';
  const matchedFakeTrap = radarSignal.fakeSaleTrap ?? null;
  const matchedPriceSpread = radarSignal.priceSpread ?? null;
  const priceSpreadCurrency = matchedPriceSpread?.currency ?? mdCurrency;
  const genuineDealPriceVnd = sanitizeInspectPriceVnd(
    matchedGenuineDeal?.priceCurrent,
    genuineDealCurrency
  );
  const spreadVnd = sanitizeInspectPriceVnd(
    matchedPriceSpread?.spreadVnd,
    priceSpreadCurrency
  );
  const parsedUserRating = parseInspectFiniteNumber(masterUserRating);
  const clampedUserRating =
    parsedUserRating != null && parsedUserRating > 0
      ? Math.min(5, parsedUserRating)
      : 0;
  const hasShownUserRating = roundScore(clampedUserRating, 2) > 0;
  const parsedExpertRating10 = parseInspectFiniteNumber(masterExpertRating10);
  const clampedExpertRating10 =
    parsedExpertRating10 != null && parsedExpertRating10 > 0
      ? Math.min(10, parsedExpertRating10)
      : 0;
  const hasShownExpertRating10 = roundScore(clampedExpertRating10, 1) > 0;
  const safeReviewCount = resolveEffectiveReviewCount(master);
  const normalizedTrust = sanitizeInspectNullableScore100(safeMerchantTrust);
  const normalizedDosafe = sanitizeInspectNullableScore100(
    dosafeDisplay?.score
  );
  const pricingRiskForMd = resolveMerchantPricingRisk(merchant);
  const pricingRiskReasonForMd = formatMerchantPricingRiskSummaryText(
    pricingRiskForMd,
    locale
  );
  const normalizedReviewRisk = sanitizeInspectNullableScore100(
    reviewRiskDisplay?.score
  );
  const lines = [
    `### 🔬 ${t('title')} · Rate`,
    ...(cleanQuery ? [`- **${t('mdQuery')}:** \`${cleanQuery}\``] : []),
    ...(master
      ? [
          `- **${t('mdProduct')}:** ${sanitizeInspectMarkdownInline(resolveInspectProductDisplayName(master, locale, { categorySlug: masterCategorySlug }), '-', locale)} (\`${sanitizeInspectMarkdownCodeSpan(master.model_key)}\`)`,
          `- **${t('mdBuyerScore')}:** ${
            hasShownUserRating
              ? `★ ${formatPlainDecimal(formatScoreFixed(clampedUserRating, 2), locale)}/${formatDecimal(5, locale, 1)}`
              : t('userNoScore')
          }${
            hasShownExpertRating10
              ? ` | ${t(isRecordAutomatedBenchmarkOnly(master) ? 'mdAutomatedBenchmarkScore' : 'mdExpertScore')}: ${formatExpertStarsText(clampedExpertRating10, locale)}`
              : ''
          } ${t('verifiedReviewsCount', { count: safeReviewCount })}`,
          ...(suppressRetailPriceVerdict
            ? []
            : [
                `- **${t('mdPriceSignal')}:** ${radarMarkdownCell(radarSignal, locale)}`,
              ]),
        ]
      : []),
    ...(!suppressRetailPriceVerdict && offerImplausiblyLow
      ? [`- **${t('mdPriceVerdict')}:** **${t('implausiblyLowBadge')}**`]
      : !suppressRetailPriceVerdict && matchedOfferNonNew
        ? [`- **${t('mdPriceVerdict')}:** **${t('nonNewListingBadge')}**`]
        : !suppressRetailPriceVerdict && matchedOfferUnavailable && !discount
          ? [
              `- **${t('mdPriceVerdict')}:** **${
                matchedOfferAvailability === 'discontinued'
                  ? tOffers('offersDiscontinuedBadge')
                  : tOffers('offersUnavailableBadge')
              }**`,
            ]
          : !suppressRetailPriceVerdict && discount
            ? [
                `- **${t('mdPriceVerdict')}:** ${inspectMarkdownPriceVerdict(tVerdict, discount, locale, { label: t('limitedPriceHistoryBadge'), explanation: t('limitedPriceHistoryExplain') })}`,
              ]
            : []),
    ...(suppressRetailPriceVerdict
      ? []
      : buildInspectMarkdownPriceLines({
          currentListedPrice,
          claimedOrigPrice: rawClaimedOrig,
          histLow,
          histHigh,
          locale,
          currency: mdCurrency,
          labels: {
            currentPriceLabel: t('currentPriceLabel'),
            claimedOriginalLabel: t('claimedOriginalLabel'),
            historicalLowLabel: t('historicalLowLabel'),
            historicalHighLabel: t('historicalHighLabel'),
          },
        })),
    ...(!suppressRetailPriceVerdict &&
    matchedGenuineDeal &&
    genuineDealPriceVnd > 0
      ? [
          `- ${t(genuinePillKey, {
            pct: formatInspectNonNegativePercent(
              matchedGenuineDeal.savingsVsMedianPct,
              locale
            ),
            platform: sanitizeInspectMarkdownInline(
              matchedGenuineDeal.platform,
              'shopee',
              locale,
              32
            ).toUpperCase(),
            price:
              genuineDealCurrency === 'PCT'
                ? formatListingPrice(
                    genuineDealPriceVnd,
                    genuineDealCurrency,
                    locale
                  )
                : formatNumber(genuineDealPriceVnd, locale),
          })}`,
        ]
      : []),
    ...(!suppressRetailPriceVerdict && matchedFakeTrap
      ? [
          `- ${t('radarFakePill', {
            pct: formatInspectNonNegativePercent(
              matchedFakeTrap.fakeMarkupPct,
              locale
            ),
            platform: sanitizeInspectMarkdownInline(
              matchedFakeTrap.platform,
              'shopee',
              locale,
              32
            ).toUpperCase(),
          })}`,
        ]
      : []),
    ...(!suppressRetailPriceVerdict && matchedPriceSpread && spreadVnd > 0
      ? [
          `- ${t(
            priceSpreadCurrency === 'PCT'
              ? 'radarSpreadPillCurrency'
              : 'radarSpreadPill',
            {
              pct: formatInspectNonNegativePercent(
                matchedPriceSpread.spreadPct,
                locale
              ),
              vnd:
                priceSpreadCurrency === 'PCT'
                  ? formatListingPrice(spreadVnd, priceSpreadCurrency, locale)
                  : formatNumber(spreadVnd, locale),
              cheapest: sanitizeInspectMarkdownInline(
                matchedPriceSpread.cheapestPlatform,
                'shopee',
                locale,
                32
              ).toUpperCase(),
              priciest: sanitizeInspectMarkdownInline(
                matchedPriceSpread.priciestPlatform,
                'lazada',
                locale,
                32
              ).toUpperCase(),
            }
          )}`,
        ]
      : []),
    ...(merchant
      ? [
          `- **${t('mdSeller')}:** ${sanitizeInspectMarkdownInline(merchant.name, t('unknownShop'), locale)} (${sanitizeInspectMarkdownInline(merchant.platform, 'shopee', locale, 32).toUpperCase()}) | ${t('mdTrustScore')}: ${normalizedTrust == null ? t('trustNoData') : `**${formatNumber(normalizedTrust, locale)}/100**`} (${t('dosafeRiskLabel')}: ${normalizedDosafe == null ? t('reviewRiskNoData') : `${formatNumber(normalizedDosafe, locale)}/100`}${pricingRiskForMd != null ? `, ${t('pricingRiskLabel')}: ${formatNumber(pricingRiskForMd.score, locale)}/100${pricingRiskReasonForMd ? ` (${sanitizeInspectMarkdownInline(pricingRiskReasonForMd, '', locale, 160)})` : ''}` : ''}, ${t('reviewRiskLabel')}: ${normalizedReviewRisk == null ? t('reviewRiskNoData') : `${formatNumber(normalizedReviewRisk, locale)}/100`})`,
        ]
      : []),
    `- **${t('mdLink')}:** ${shareUrl}`,
  ];
  return lines.join('\n');
}

export function resolveInspectOfferPlatform(offer: {
  platform?: string | null;
  merchant?: { platform?: string | null } | null;
}): string {
  return offer.platform || offer.merchant?.platform || 'shopee';
}

export function isInspectOfferBait(
  offer:
    | {
        id: string;
        price_current: number;
        availability?: OfferAvailability | null;
        implausiblyLow?: boolean | null;
      }
    | null
    | undefined,
  implausibleOfferIds: ReadonlySet<string>,
  inStockOffers: readonly { id?: string | null; price_current: number }[],
  minFloorVnd = MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  currency?: string | null
): boolean {
  if (!offer) return false;
  if (offer.implausiblyLow === true) return true;
  const safeFloor =
    typeof minFloorVnd === 'number' &&
    Number.isFinite(minFloorVnd) &&
    minFloorVnd >= 0
      ? minFloorVnd
      : MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  const safePrice = sanitizeInspectPriceVnd(offer.price_current, currency);
  if (safeFloor > 0 && safePrice > 0 && safePrice < safeFloor) {
    return true;
  }
  return isOfferImplausiblyLowAgainstInStock(
    offer,
    inStockOffers,
    implausibleOfferIds
  );
}

function clampInspectPercent(value: unknown): number {
  const num = parseInspectFiniteNumber(value);
  if (num == null) return 0;
  return Math.min(100, Math.max(0, num));
}

export function hasAnalyzedInspectReviews(
  reviewSummary: { total_analyzed?: unknown } | null | undefined
): boolean {
  const total = parseInspectFiniteNumber(reviewSummary?.total_analyzed);
  return total != null && Math.floor(total) > 0;
}

function resolveInspectRiskLevelKey(
  score: number
): 'riskLevelSafe' | 'riskLevelLow' | 'riskLevelCaution' | 'riskLevelHigh' {
  if (score < 10) return 'riskLevelSafe';
  if (score < 20) return 'riskLevelLow';
  if (score < 50) return 'riskLevelCaution';
  return 'riskLevelHigh';
}

function resolveInspectReviewBarWidths(
  reviewSummary:
    | {
        authentic_pct?: unknown;
        suspicious_pct?: unknown;
        fake_pct?: unknown;
      }
    | null
    | undefined
): { authenticPct: number; suspiciousPct: number; fakePct: number } {
  const authentic = clampInspectPercent(reviewSummary?.authentic_pct);
  const suspicious = clampInspectPercent(reviewSummary?.suspicious_pct);
  const fake = clampInspectPercent(reviewSummary?.fake_pct);
  const sum = authentic + suspicious + fake;
  if (sum <= 0) {
    return { authenticPct: 0, suspiciousPct: 0, fakePct: 0 };
  }
  if (sum <= 100) {
    return {
      authenticPct: Math.round(authentic * 10) / 10,
      suspiciousPct: Math.round(suspicious * 10) / 10,
      fakePct: Math.round(fake * 10) / 10,
    };
  }
  return {
    authenticPct: Math.round((authentic / sum) * 1000) / 10,
    suspiciousPct: Math.round((suspicious / sum) * 1000) / 10,
    fakePct: Math.round((fake / sum) * 1000) / 10,
  };
}

export function resolveInspectReviewTaxonomyDisplay(
  reviewSummary:
    | {
        total_analyzed?: unknown;
        authentic_pct?: unknown;
        suspicious_pct?: unknown;
        fake_pct?: unknown;
        ai_summary?: string | null;
      }
    | null
    | undefined,
  locale: string
):
  | {
      hasAnalyzedReviews: true;
      totalAnalyzed: number;
      authenticPctText: string;
      suspiciousPctText: string;
      fakePctText: string;
      aiSummary: string | null;
    }
  | {
      hasAnalyzedReviews: false;
      totalAnalyzed: 0;
      aiSummary: null;
    }
  | null {
  if (!reviewSummary) return null;
  const rawTotal = parseInspectFiniteNumber(reviewSummary.total_analyzed);
  const totalAnalyzed =
    rawTotal != null && rawTotal > 0 ? Math.floor(rawTotal) : 0;
  if (totalAnalyzed <= 0) {
    return {
      hasAnalyzedReviews: false,
      totalAnalyzed: 0,
      aiSummary: null,
    };
  }
  const cleanSummary =
    typeof reviewSummary.ai_summary === 'string' &&
    reviewSummary.ai_summary.trim()
      ? reviewSummary.ai_summary
      : null;
  return {
    hasAnalyzedReviews: true,
    totalAnalyzed,
    authenticPctText: formatPercent(
      clampInspectPercent(reviewSummary.authentic_pct),
      locale
    ),
    suspiciousPctText: formatPercent(
      clampInspectPercent(reviewSummary.suspicious_pct),
      locale
    ),
    fakePctText: formatPercent(
      clampInspectPercent(reviewSummary.fake_pct),
      locale
    ),
    aiSummary: cleanSummary,
  };
}

export function resolveInspectEntityFlags(
  master:
    | (Pick<NonNullable<UrlInspectionResult['masterProduct']>, 'slug'> & {
        name?: string | null;
        model?: string | null;
        entity_type?: string | null;
        category_id?: string | null;
        category_slug?: string | null;
        metadata?: Record<string, unknown> | null;
        specifications?: Record<string, unknown> | null;
      })
    | null
    | undefined
): {
  categorySlug: string | null;
  isOrganization: boolean;
  isPlace: boolean;
} {
  if (!master) {
    return { categorySlug: null, isOrganization: false, isPlace: false };
  }
  const categorySlug = getMasterProductCategorySlug(master);
  const directCategorySlug = master.category_slug;
  const metadataCategorySlug = master.metadata?.category_slug;
  const specCategorySlug = master.specifications?.category_slug;
  const rawCategoryHints = [
    categorySlug,
    typeof directCategorySlug === 'string'
      ? directCategorySlug.trim().toLowerCase()
      : null,
    typeof metadataCategorySlug === 'string'
      ? metadataCategorySlug.trim().toLowerCase()
      : null,
    typeof specCategorySlug === 'string'
      ? specCategorySlug.trim().toLowerCase()
      : null,
  ];
  const isOrganization =
    master.entity_type === 'organization' ||
    (master.entity_type !== 'place' &&
      rawCategoryHints.some((slug) => isOrganizationCategorySlug(slug)));
  const isPlace =
    master.entity_type === 'place' ||
    (!isOrganization &&
      rawCategoryHints.some((slug) => isPlaceCategorySlug(slug)));
  return { categorySlug, isOrganization, isPlace };
}

export function shouldShowInspectPriceVerdictCard(params: {
  isOrganization: boolean;
  isPlace: boolean;
  matchedOffer: UrlInspectionResult['matchedOffer'] | null;
  priceHistory: UrlInspectionResult['priceHistory'] | null;
  allOffers?: UrlInspectionResult['allOffers'] | null;
  verdictPrices: {
    currentPriceVnd: number;
  };
  currency?: string | null;
}): boolean {
  const {
    isOrganization,
    isPlace,
    matchedOffer,
    priceHistory,
    allOffers,
    verdictPrices,
    currency,
  } = params;
  if (isOrganization) return false;
  if (!matchedOffer && !priceHistory) return false;
  if (!isPlace) return true;
  const hasMatchedOfferPrice =
    sanitizeInspectPriceVnd(matchedOffer?.price_current, currency) > 0;
  const hasAnyOfferPrice = Boolean(
    Array.isArray(allOffers) &&
    allOffers.some(
      (offer) => sanitizeInspectPriceVnd(offer?.price_current, currency) > 0
    )
  );
  return (
    verdictPrices.currentPriceVnd > 0 ||
    hasMatchedOfferPrice ||
    hasAnyOfferPrice
  );
}

export interface DeepInspectionCallbacks {
  readonly isMounted?: () => boolean;
  readonly onStart: () => void;
  readonly onSuccess: (data: UrlInspectionResult) => void;
  readonly onInspectError: () => void;
  readonly onNetworkError: () => void;
  readonly onClearLoading: () => void;
}

export const MAX_DEEP_INSPECT_RESPONSE_BYTES = 1_048_576;
export const DEEP_INSPECT_CLIPBOARD_RESET_MS = 2500;
const MAX_DEEP_INSPECT_CONTENT_TYPE_LENGTH = 512;
const DEEP_INSPECT_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const DEEP_INSPECT_ABORTED_SENTINEL = Symbol('deep_inspect_aborted');

function noop(): void {}

function hasUnsafeOwnProto(record: Record<string, unknown>): boolean {
  try {
    return Object.hasOwn(record, '__proto__');
  } catch {
    return true;
  }
}

function safeIsMounted(isMounted?: () => boolean): boolean {
  if (typeof isMounted !== 'function') return true;
  try {
    return Boolean(isMounted());
  } catch {
    return false;
  }
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

async function raceInspectWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  if (signal.aborted) {
    promise.then(noop, noop);
    return { aborted: true };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof DEEP_INSPECT_ABORTED_SENTINEL>(
    (resolve) => {
      onAbort = () => resolve(DEEP_INSPECT_ABORTED_SENTINEL);
      signal.addEventListener('abort', onAbort, { once: true });
    }
  );
  promise.then(noop, noop);
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === DEEP_INSPECT_ABORTED_SENTINEL || signal.aborted) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function readSafeInspectHeader(
  res: Response,
  name: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  try {
    const headers = (
      res as { headers?: { get?: (k: string) => string | null } | null }
    ).headers;
    if (headers == null) {
      return { ok: true, value: null };
    }
    if (typeof headers.get !== 'function') {
      return { ok: false };
    }
    const val = headers.get(name);
    if (val === null || val === undefined) {
      return { ok: true, value: null };
    }
    return typeof val === 'string' ? { ok: true, value: val } : { ok: false };
  } catch {
    return { ok: false };
  }
}

export function isInspectAbortError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  try {
    return (err as { name?: unknown }).name === 'AbortError';
  } catch {
    return false;
  }
}

export function extractDeepInspectPayloadData(
  payload: unknown
): UrlInspectionResult | null {
  if (!isPlainRecord(payload) || hasUnsafeOwnProto(payload)) {
    return null;
  }
  if (readSafeOwnProp(payload, 'ok') !== true) {
    return null;
  }
  const data = readSafeOwnProp(payload, 'data');
  if (!isPlainRecord(data) || hasUnsafeOwnProto(data)) {
    return null;
  }
  return data as unknown as UrlInspectionResult;
}

type InspectJsonReadOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly aborted: boolean };

export async function readBoundedInspectJsonResponse(
  res: Response,
  signal?: AbortSignal,
  maxBytes = MAX_DEEP_INSPECT_RESPONSE_BYTES
): Promise<InspectJsonReadOutcome> {
  if (res === null || res === undefined || typeof res !== 'object') {
    return { ok: false, aborted: false };
  }
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: true };
  }

  const safeMax =
    typeof maxBytes === 'number' &&
    Number.isFinite(maxBytes) &&
    Number.isSafeInteger(maxBytes) &&
    maxBytes > 0
      ? maxBytes
      : MAX_DEEP_INSPECT_RESPONSE_BYTES;

  const contentTypeHeader = readSafeInspectHeader(res, 'content-type');
  if (!contentTypeHeader.ok) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }
  if (contentTypeHeader.value !== null) {
    const rawType = contentTypeHeader.value;
    const mime = rawType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (
      rawType.length === 0 ||
      rawType.length > MAX_DEEP_INSPECT_CONTENT_TYPE_LENGTH ||
      rawType.includes(',') ||
      HAS_CONTROL_CHAR_RE.test(rawType) ||
      HAS_LONE_SURROGATE_RE.test(rawType) ||
      !DEEP_INSPECT_JSON_MEDIA_TYPE_RE.test(mime)
    ) {
      cancelUnreadResponseBody(res);
      return { ok: false, aborted: false };
    }
  }

  const contentLengthHeader = readSafeInspectHeader(res, 'content-length');
  if (!contentLengthHeader.ok) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }
  if (contentLengthHeader.value !== null) {
    const trimmedLength = contentLengthHeader.value.trim();
    if (trimmedLength !== '') {
      if (!STRICT_CONTENT_LENGTH_RE.test(trimmedLength)) {
        cancelUnreadResponseBody(res);
        return { ok: false, aborted: false };
      }
      const parsedLength = Number(trimmedLength);
      if (!Number.isSafeInteger(parsedLength) || parsedLength > safeMax) {
        cancelUnreadResponseBody(res);
        return { ok: false, aborted: false };
      }
    }
  }

  let capturedBody: ReadableStream<Uint8Array> | null | undefined;
  let hasReadableBody = false;
  try {
    capturedBody = res.body;
    hasReadableBody =
      capturedBody != null && typeof capturedBody.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }

  if (hasReadableBody && capturedBody != null) {
    const bounded = await readBoundedJsonResponse(
      { body: capturedBody } as unknown as Response,
      safeMax,
      signal
    );
    if (!bounded.ok) {
      cancelUnreadResponseBody(res);
      return { ok: false, aborted: bounded.aborted };
    }
    return { ok: true, value: bounded.value };
  }

  let textFn: (() => unknown) | null = null;
  let jsonFn: (() => unknown) | null = null;
  try {
    textFn = typeof res.text === 'function' ? res.text : null;
    jsonFn = typeof res.json === 'function' ? res.json : null;
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }

  if (textFn) {
    try {
      const raced = await raceInspectWithSignal(
        Promise.resolve(textFn.call(res)),
        signal
      );
      if (raced.aborted) {
        cancelUnreadResponseBody(res);
        return { ok: false, aborted: true };
      }
      const rawText = raced.value;
      if (
        typeof rawText !== 'string' ||
        rawText.length === 0 ||
        rawText.length > safeMax ||
        utf8ByteLength(rawText) > safeMax
      ) {
        cancelUnreadResponseBody(res);
        return { ok: false, aborted: false };
      }
      return { ok: true, value: JSON.parse(rawText) as unknown };
    } catch (err) {
      cancelUnreadResponseBody(res);
      const aborted = Boolean(signal?.aborted) || isInspectAbortError(err);
      return { ok: false, aborted };
    }
  }

  if (jsonFn) {
    try {
      const raced = await raceInspectWithSignal(
        Promise.resolve(jsonFn.call(res)),
        signal
      );
      if (raced.aborted) {
        cancelUnreadResponseBody(res);
        return { ok: false, aborted: true };
      }
      return { ok: true, value: raced.value };
    } catch (err) {
      cancelUnreadResponseBody(res);
      const aborted = Boolean(signal?.aborted) || isInspectAbortError(err);
      return { ok: false, aborted };
    }
  }

  cancelUnreadResponseBody(res);
  return { ok: false, aborted: false };
}

export function clearInspectTimer(
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  clearTimerFn: (id: ReturnType<typeof setTimeout>) => void = clearTimeout
): void {
  const existing = timerRef.current;
  if (existing !== null) {
    timerRef.current = null;
    try {
      clearTimerFn(existing);
    } catch {
      // Ignore timer cancellation errors on teardown.
    }
  }
}

export function scheduleInspectClipboardReset(
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  mountedRef: { readonly current: boolean },
  setFlag: (value: boolean) => void,
  delayMs = DEEP_INSPECT_CLIPBOARD_RESET_MS,
  setTimerFn: (
    fn: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout> = setTimeout,
  clearTimerFn: (id: ReturnType<typeof setTimeout>) => void = clearTimeout
): void {
  clearInspectTimer(timerRef, clearTimerFn);
  if (!mountedRef.current) return;
  setFlag(true);
  let fired = false;
  let handle: ReturnType<typeof setTimeout> | null = null;
  handle = setTimerFn(() => {
    fired = true;
    if (handle !== null && timerRef.current === handle) {
      timerRef.current = null;
    }
    if (mountedRef.current) {
      setFlag(false);
    }
  }, delayMs);
  if (!fired) {
    timerRef.current = handle;
  }
}

/**
 * Fetches URL inspection results with redirect error mode, abort tracking,
 * unread non-OK/aborted stream cancellation, bounded JSON parsing, strict
 * envelope validation, and stale-request guards.
 */
export async function startDeepInspectionFetch(
  clean: string,
  locale: string,
  inspectAbortRef: { current: AbortController | null },
  callbacks: DeepInspectionCallbacks
): Promise<void> {
  try {
    inspectAbortRef.current?.abort();
  } catch {
    // Ignore abort errors from a previous controller.
  }
  const controller = new AbortController();
  inspectAbortRef.current = controller;

  const isCurrent = () =>
    safeIsMounted(callbacks.isMounted) &&
    !controller.signal.aborted &&
    inspectAbortRef.current === controller;

  callbacks.onStart();

  try {
    const res = await fetch(
      `/api/v1/rate/inspect?q=${encodeURIComponent(clean)}&locale=${encodeURIComponent(toFormatLocale(locale))}`,
      { redirect: 'error', signal: controller.signal }
    );
    if (!isCurrent()) {
      cancelUnreadResponseBody(res);
      return;
    }
    if (res === null || res === undefined || typeof res !== 'object') {
      callbacks.onInspectError();
      return;
    }

    let resType: unknown;
    let resRedirected: unknown;
    let resOk: unknown;
    let resStatus: unknown;
    try {
      resType = res.type;
      resRedirected = res.redirected;
      resOk = res.ok;
      resStatus = res.status;
    } catch {
      cancelUnreadResponseBody(res);
      callbacks.onInspectError();
      return;
    }

    if (
      resType !== undefined &&
      (typeof resType !== 'string' ||
        (resType !== 'basic' && resType !== 'cors' && resType !== 'default'))
    ) {
      cancelUnreadResponseBody(res);
      callbacks.onInspectError();
      return;
    }

    if (resRedirected !== undefined && resRedirected !== false) {
      cancelUnreadResponseBody(res);
      callbacks.onInspectError();
      return;
    }

    if (resOk !== true) {
      cancelUnreadResponseBody(res);
      callbacks.onInspectError();
      return;
    }

    if (
      resStatus !== undefined &&
      (typeof resStatus !== 'number' ||
        !Number.isInteger(resStatus) ||
        resStatus < 200 ||
        resStatus >= 300 ||
        resStatus === 204 ||
        resStatus === 205)
    ) {
      cancelUnreadResponseBody(res);
      callbacks.onInspectError();
      return;
    }

    const readOutcome = await readBoundedInspectJsonResponse(
      res,
      controller.signal
    );
    if (!isCurrent()) {
      return;
    }
    if (!readOutcome.ok) {
      if (!readOutcome.aborted) {
        callbacks.onInspectError();
      }
      return;
    }

    const data = extractDeepInspectPayloadData(readOutcome.value);
    if (!data) {
      callbacks.onInspectError();
    } else {
      callbacks.onSuccess(data);
    }
  } catch (err) {
    if (
      !safeIsMounted(callbacks.isMounted) ||
      controller.signal.aborted ||
      isInspectAbortError(err) ||
      inspectAbortRef.current !== controller
    ) {
      return;
    }
    callbacks.onNetworkError();
  } finally {
    if (inspectAbortRef.current === controller) {
      inspectAbortRef.current = null;
      if (safeIsMounted(callbacks.isMounted)) {
        callbacks.onClearLoading();
      }
    }
  }
}

interface DeepInspectWorkspaceProps {
  initialQuery?: string;
  initialInspection?: UrlInspectionResult | null;
  locale?: string;
  breadcrumbAriaLabel?: string;
  homeLabel?: string;
  inspectLabel?: string;
}

export default function DeepInspectWorkspace({
  initialQuery = '',
  initialInspection = null,
  breadcrumbAriaLabel,
  homeLabel,
  inspectLabel,
}: DeepInspectWorkspaceProps) {
  const t = useTranslations('inspect');
  const tVerdict = useTranslations('priceVerdict');
  const tOffers = useTranslations('productDetail');
  const locale = useLocale();
  const isVi = locale.toLowerCase().startsWith('vi');
  const resolvedBreadcrumbAriaLabel =
    sanitizeInlineText(breadcrumbAriaLabel, 120, true) ||
    (isVi ? 'Đường dẫn trang' : 'Breadcrumb');
  const resolvedHomeLabel =
    sanitizeInlineText(homeLabel, 80, true) || (isVi ? 'Trang chủ' : 'Home');
  const resolvedInspectLabel =
    sanitizeInlineText(inspectLabel, 80, true) ||
    (isVi ? 'Kiểm tra link' : 'Inspect');
  const initialCleanQuery = sanitizeInspectQuery(initialQuery);
  const initialIsOriginCandidate = isOriginCodeCandidate(initialCleanQuery);

  const [inspectMode, setInspectMode] = useState<'url' | 'origin'>(
    initialIsOriginCandidate ? 'origin' : 'url'
  );
  const [originInput, setOriginInput] = useState(
    initialIsOriginCandidate ? initialCleanQuery : ''
  );
  const [originVerification, setOriginVerification] =
    useState<OriginVerificationResult | null>(() =>
      initialIsOriginCandidate ? verifyOriginCode(initialCleanQuery) : null
    );
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraRetryComponent, setCameraRetryComponent] = useState<
    typeof CameraBarcodeScannerModal | null
  >(null);
  const [originRetryComponent, setOriginRetryComponent] = useState<
    typeof OriginCodeVerifierPanel | null
  >(null);
  const cameraChunkErroredRef = useRef(false);
  const originChunkErroredRef = useRef(false);

  const handleCameraChunkError = useCallback(() => {
    cameraChunkErroredRef.current = true;
  }, []);

  const handleOriginChunkError = useCallback(() => {
    originChunkErroredRef.current = true;
  }, []);

  const handleRetryCameraChunk = useCallback(() => {
    cameraChunkErroredRef.current = false;
    setCameraRetryComponent(() =>
      dynamic(() => import('@/components/inspect/CameraBarcodeScannerModal'), {
        ssr: false,
      })
    );
  }, []);

  const handleRetryOriginChunk = useCallback(() => {
    originChunkErroredRef.current = false;
    setOriginRetryComponent(() =>
      dynamic(() => import('@/components/inspect/OriginCodeVerifierPanel'), {
        loading: () => <OriginCodeVerifierPanelSkeleton />,
      })
    );
  }, []);

  const selectInspectMode = useCallback(
    (nextMode: 'url' | 'origin') => {
      if (nextMode === 'origin' && originChunkErroredRef.current) {
        handleRetryOriginChunk();
      }
      setInspectMode(nextMode);
    },
    [handleRetryOriginChunk]
  );

  const toggleCameraScanner = useCallback(() => {
    selectInspectMode('origin');
    if (!cameraOpen && cameraChunkErroredRef.current) {
      handleRetryCameraChunk();
    }
    setCameraOpen((prev) => !prev);
  }, [cameraOpen, handleRetryCameraChunk, selectInspectMode]);

  const [queryInput, setQueryInput] = useState(
    initialCleanQuery && !initialIsOriginCandidate
      ? initialCleanQuery
      : SAMPLE_AUDIT_URLS[0]!.query
  );
  const [result, setResult] = useState<UrlInspectionResult | null>(
    initialInspection
  );
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedMd, setCopiedMd] = useState(false);
  const radarIndex = useDealRadarIndex();
  const mountedRef = useRef(true);
  const inspectAbortRef = useRef<AbortController | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inspectRequestSeqRef = useRef(0);
  const committedQueryRef = useRef(initialCleanQuery);
  const pendingLiveSyncRef = useRef(false);
  const prevInitialPropsRef = useRef({
    query: initialCleanQuery,
    inspection: initialInspection,
  });

  const abortActiveInspection = useCallback(() => {
    inspectRequestSeqRef.current += 1;
    try {
      inspectAbortRef.current?.abort();
    } catch {
      // Ignore abort errors from an active controller.
    }
    inspectAbortRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearInspectTimer(copiedTimerRef);
      clearInspectTimer(copiedMdTimerRef);
      abortActiveInspection();
    };
  }, [abortActiveInspection]);

  const runInspection = useCallback(
    async (targetQuery: string) => {
      const clean = sanitizeInspectQuery(targetQuery);
      if (!clean) return;
      const requestSeq = ++inspectRequestSeqRef.current;
      const isCurrentSeq = () =>
        mountedRef.current && inspectRequestSeqRef.current === requestSeq;
      await startDeepInspectionFetch(clean, locale, inspectAbortRef, {
        isMounted: isCurrentSeq,
        onStart: () => {
          if (!isCurrentSeq()) return;
          setLoading(true);
          setErrorMsg(null);
        },
        onSuccess: (data) => {
          if (!isCurrentSeq()) return;
          pendingLiveSyncRef.current = false;
          setResult(data);
        },
        onInspectError: () => {
          if (!isCurrentSeq()) return;
          pendingLiveSyncRef.current = false;
          setErrorMsg(t('errInspectFailed'));
        },
        onNetworkError: () => {
          if (!isCurrentSeq()) return;
          pendingLiveSyncRef.current = false;
          setErrorMsg(t('errNetwork'));
        },
        onClearLoading: () => {
          if (!isCurrentSeq()) return;
          pendingLiveSyncRef.current = false;
          setLoading(false);
        },
      });
    },
    [locale, t]
  );

  // Resync local state when Next.js delivers updated SSR props (e.g. Link navigation).
  useEffect(() => {
    const prev = prevInitialPropsRef.current;
    if (
      prev.query === initialCleanQuery &&
      prev.inspection === initialInspection
    ) {
      return;
    }
    prevInitialPropsRef.current = {
      query: initialCleanQuery,
      inspection: initialInspection,
    };
    abortActiveInspection();
    pendingLiveSyncRef.current = false;
    setLoading(false);
    setErrorMsg(null);
    setCameraOpen(false);
    if (initialCleanQuery && isSensitiveSerialOrImei(initialCleanQuery)) {
      committedQueryRef.current = '';
      setInspectMode('origin');
      setOriginInput(initialCleanQuery);
      setOriginVerification(verifyOriginCode(initialCleanQuery));
      setQueryInput('');
      setResult(null);
      if (typeof window !== 'undefined') {
        try {
          syncInspectHistory(window.location, window.history, '', 'replace');
        } catch {
          // Ignore restricted history access during resync.
        }
      }
      return;
    }
    if (initialCleanQuery && isOriginCodeCandidate(initialCleanQuery)) {
      committedQueryRef.current = initialCleanQuery;
      setInspectMode('origin');
      setOriginInput(initialCleanQuery);
      setOriginVerification(verifyOriginCode(initialCleanQuery));
      setResult(null);
      return;
    }
    committedQueryRef.current = initialCleanQuery;
    setInspectMode('url');
    setQueryInput(initialCleanQuery || SAMPLE_AUDIT_URLS[0]!.query);
    setResult(initialInspection);
  }, [initialCleanQuery, initialInspection, abortActiveInspection]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        if (isInspectPathname(window.location.pathname)) {
          const liveQuery = parseInspectQueryFromSearch(window.location.search);
          if (liveQuery && isSensitiveSerialOrImei(liveQuery)) {
            setInspectMode('origin');
            setOriginInput(liveQuery);
            setOriginVerification(verifyOriginCode(liveQuery));
            setQueryInput('');
            committedQueryRef.current = '';
            syncInspectHistory(window.location, window.history, '', 'replace');
            return;
          }
          if (liveQuery && isOriginCodeCandidate(liveQuery)) {
            setInspectMode('origin');
            setOriginInput(liveQuery);
            setOriginVerification(verifyOriginCode(liveQuery));
            return;
          }
          if (
            liveQuery &&
            (liveQuery !== committedQueryRef.current ||
              pendingLiveSyncRef.current)
          ) {
            pendingLiveSyncRef.current = true;
            committedQueryRef.current = liveQuery;
            setQueryInput(liveQuery);
            void runInspection(liveQuery);
            return;
          }
        }
      } catch {
        // Ignore restricted location access on mount.
      }
    }
    if (!initialInspection && !initialIsOriginCandidate && queryInput) {
      void runInspection(queryInput);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Synchronize input and inspection state cleanly on browser Back/Forward.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      try {
        const action = resolveInspectPopStateAction({
          pathname: window.location.pathname,
          search: window.location.search,
          currentCommittedQuery: committedQueryRef.current,
          initialQuery: initialCleanQuery,
          hasInitialInspection: initialInspection !== null,
          defaultSampleQuery: SAMPLE_AUDIT_URLS[0]!.query,
        });
        if (action.kind === 'ignore') {
          return;
        }
        pendingLiveSyncRef.current = false;
        if (action.kind === 'origin') {
          abortActiveInspection();
          setLoading(false);
          setErrorMsg(null);
          setCameraOpen(false);
          selectInspectMode('origin');
          setOriginInput(action.query);
          setOriginVerification(verifyOriginCode(action.query));
          if (action.stripHistory) {
            setQueryInput('');
            committedQueryRef.current = '';
            syncInspectHistory(window.location, window.history, '', 'replace');
          } else {
            committedQueryRef.current = action.query;
          }
          return;
        }
        if (action.kind === 'inspect') {
          setInspectMode('url');
          setCameraOpen(false);
          committedQueryRef.current = action.query;
          setQueryInput(action.query);
          void runInspection(action.query);
          return;
        }
        abortActiveInspection();
        committedQueryRef.current = '';
        setInspectMode('url');
        setCameraOpen(false);
        setLoading(false);
        setErrorMsg(null);
        if (action.kind === 'restore_initial') {
          setQueryInput(action.query);
          setResult(initialInspection);
        } else {
          setQueryInput('');
          setResult(null);
        }
      } catch {
        // Ignore restricted location access on popstate.
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [
    initialCleanQuery,
    initialInspection,
    runInspection,
    abortActiveInspection,
    selectInspectMode,
  ]);

  const syncHistoryUrl = (
    targetQuery: string,
    mode: InspectHistorySyncMode
  ) => {
    if (typeof window === 'undefined') return;
    try {
      syncInspectHistory(window.location, window.history, targetQuery, mode);
    } catch {
      // Ignore history errors in restricted browser environments.
    }
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inspectMode === 'origin') {
      const cleanOrigin = sanitizeOriginInput(originInput);
      if (!cleanOrigin) return;
      setOriginInput(cleanOrigin);
      setOriginVerification(verifyOriginCode(cleanOrigin));
      setCameraOpen(false);
      return;
    }

    const clean = sanitizeInspectQuery(queryInput);
    if (!clean) return;
    if (isSensitiveSerialOrImei(clean) || isOriginCodeCandidate(clean)) {
      abortActiveInspection();
      setLoading(false);
      setErrorMsg(null);
      selectInspectMode('origin');
      setOriginInput(clean);
      setOriginVerification(verifyOriginCode(clean));
      setCameraOpen(false);
      if (isSensitiveSerialOrImei(clean)) {
        setQueryInput('');
      }
      return;
    }
    pendingLiveSyncRef.current = false;
    setQueryInput(clean);
    committedQueryRef.current = clean;
    syncHistoryUrl(clean, 'push');
    await runInspection(clean);
  };

  const handleSelectOriginSample = (sampleCode: string) => {
    const cleanOrigin = sanitizeOriginInput(sampleCode);
    if (!cleanOrigin) return;
    selectInspectMode('origin');
    setOriginInput(cleanOrigin);
    setOriginVerification(verifyOriginCode(cleanOrigin));
    setCameraOpen(false);
  };

  const handleCameraDetected = useCallback(
    (rawCode: string) => {
      const cleanOrigin = sanitizeOriginInput(rawCode);
      setCameraOpen(false);
      if (!cleanOrigin) return;
      selectInspectMode('origin');
      setOriginInput(cleanOrigin);
      setOriginVerification(verifyOriginCode(cleanOrigin));
    },
    [selectInspectMode]
  );

  const handleInspectFromOrigin = async (urlOrQuery: string) => {
    const clean = sanitizeInspectQuery(urlOrQuery);
    if (!clean) return;
    if (isSensitiveSerialOrImei(clean) || isOriginCodeCandidate(clean)) {
      abortActiveInspection();
      setLoading(false);
      setErrorMsg(null);
      selectInspectMode('origin');
      setOriginInput(clean);
      setOriginVerification(verifyOriginCode(clean));
      setCameraOpen(false);
      if (isSensitiveSerialOrImei(clean)) {
        setQueryInput('');
      }
      return;
    }
    setInspectMode('url');
    setCameraOpen(false);
    pendingLiveSyncRef.current = false;
    setQueryInput(clean);
    committedQueryRef.current = clean;
    syncHistoryUrl(clean, 'push');
    await runInspection(clean);
  };

  const handleSelectSample = async (sampleQuery: string) => {
    const clean = sanitizeInspectQuery(sampleQuery);
    if (!clean) return;
    pendingLiveSyncRef.current = false;
    setQueryInput(clean);
    committedQueryRef.current = clean;
    syncHistoryUrl(clean, 'push');
    await runInspection(clean);
  };

  const handleCopyReportLink = async () => {
    if (typeof window === 'undefined') return;
    const shareUrl = buildInspectShareUrl(
      window.location.origin,
      queryInput,
      result?.query
    );
    try {
      await navigator.clipboard.writeText(shareUrl);
      scheduleInspectClipboardReset(copiedTimerRef, mountedRef, setCopied);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const master = result?.masterProduct ?? null;
  const matchedRawOffer = result?.matchedOffer ?? null;
  const {
    categorySlug: inspectCategorySlug,
    isOrganization,
    isPlace,
  } = resolveInspectEntityFlags(master);
  const inspectCurrency = resolveListingPriceCurrency({
    categorySlug: inspectCategorySlug,
    currency:
      matchedRawOffer?.currency ??
      result?.allOffers?.find((o) => o?.currency)?.currency,
    metadata: master?.metadata,
  });
  const rawCategoryOfferFloor = minimumListingPriceVnd(
    [master?.name ?? '', matchedRawOffer?.title ?? '', result?.query ?? ''],
    {
      categorySlug: inspectCategorySlug,
      entityType: master?.entity_type,
      currency: inspectCurrency,
    }
  );
  const inspectOfferFloorVnd =
    rawCategoryOfferFloor < MINIMUM_EARBUDS_PRICE_FLOOR_VND
      ? rawCategoryOfferFloor
      : MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  const {
    inStockOffers,
    plausibilityOffers,
    implausibleOfferIds,
    listedOffers,
  } = useMemo(
    () =>
      orderInspectOffers(
        result?.allOffers,
        inspectOfferFloorVnd,
        inspectCurrency
      ),
    [result?.allOffers, inspectOfferFloorVnd, inspectCurrency]
  );
  // A sold-out, unpriced, or bait listing is never the fallback match (DOS/Rate#1177, #1810).
  const matchedOffer =
    result?.matchedOffer ??
    plausibleOffers(
      inStockOffers.filter((o) => {
        const safePrice = sanitizeInspectPriceVnd(
          o.price_current,
          inspectCurrency
        );
        return (
          safePrice > 0 &&
          (inspectOfferFloorVnd === 0 || safePrice >= inspectOfferFloorVnd) &&
          !isInspectOfferBait(
            o,
            implausibleOfferIds,
            plausibilityOffers,
            inspectOfferFloorVnd,
            inspectCurrency
          )
        );
      })
    )[0] ??
    null;
  const apiVerdictImplausiblyLow = Boolean(
    (
      result as {
        priceVerdict?: { implausiblyLow?: boolean | null } | null;
      } | null
    )?.priceVerdict?.implausiblyLow === true
  );
  const rawMasterMinForBait = sanitizeInspectPriceVnd(
    master?.min_price,
    inspectCurrency
  );
  const safeMatchedOfferPrice = sanitizeInspectPriceVnd(
    matchedOffer?.price_current,
    inspectCurrency
  );
  // Judged among in-stock listings, as the product page's offers table does (#797, #1141).
  const offerImplausiblyLow = Boolean(
    matchedOffer &&
    (apiVerdictImplausiblyLow ||
      isInspectOfferBait(
        matchedOffer,
        implausibleOfferIds,
        plausibilityOffers,
        inspectOfferFloorVnd,
        inspectCurrency
      ) ||
      (rawMasterMinForBait > 0 &&
        (inspectOfferFloorVnd === 0 ||
          rawMasterMinForBait >= inspectOfferFloorVnd) &&
        safeMatchedOfferPrice > 0 &&
        safeMatchedOfferPrice < rawMasterMinForBait * IMPLAUSIBLY_LOW_RATIO))
  );
  const hasAllOffersList = Boolean(
    Array.isArray(result?.allOffers) && result.allOffers.length > 0
  );
  const allOffersUnavailable = Boolean(
    hasAllOffersList &&
    !inStockOffers.some(
      (o) => sanitizeInspectPriceVnd(o.price_current, inspectCurrency) > 0
    )
  );
  const matchedOfferUnavailable = Boolean(
    (matchedOffer && isOfferUnavailable(matchedOffer)) ||
    (!matchedOffer && allOffersUnavailable)
  );
  const matchedOfferNonNew = Boolean(
    matchedOffer && isOfferNonNew(matchedOffer)
  );
  const discount = (() => {
    const rawDiscount = result?.discountAnalysis ?? null;
    if (
      !rawDiscount ||
      offerImplausiblyLow ||
      matchedOfferUnavailable ||
      matchedOfferNonNew
    ) {
      return null;
    }
    if (
      matchedOffer &&
      (safeMatchedOfferPrice <= 0 ||
        (inspectOfferFloorVnd > 0 &&
          safeMatchedOfferPrice < inspectOfferFloorVnd))
    ) {
      return null;
    }
    const safeDiscountPrice = sanitizeInspectPriceVnd(
      rawDiscount.price_current,
      inspectCurrency
    );
    if (
      safeDiscountPrice <= 0 ||
      (inspectOfferFloorVnd > 0 && safeDiscountPrice < inspectOfferFloorVnd)
    ) {
      return null;
    }
    if (
      isInspectOfferBait(
        {
          id:
            typeof rawDiscount.product_id === 'string'
              ? rawDiscount.product_id
              : '',
          price_current: safeDiscountPrice,
        },
        implausibleOfferIds,
        plausibilityOffers,
        inspectOfferFloorVnd,
        inspectCurrency
      )
    ) {
      return null;
    }
    return filterInspectOfferDiscount(rawDiscount, matchedOfferUnavailable);
  })();
  const priceHistory = result?.priceHistory ?? null;
  const reviewSummary = result?.reviewSummary ?? null;
  const merchant = result?.merchantProfile ?? null;
  const dosafeDisplay = inspectDosafeDisplay(merchant);
  const pricingRisk = resolveMerchantPricingRisk(merchant);
  const pricingRiskTone =
    pricingRisk == null ? null : merchantRiskTone(pricingRisk.score);
  const pricingRiskTailwind = pricingRiskTone
    ? inspectRiskTailwindClasses(pricingRiskTone)
    : null;
  const pricingRiskReason = formatMerchantPricingRiskSummaryText(
    pricingRisk,
    locale
  );
  const reviewRiskDisplay = inspectReviewRiskDisplay(merchant);
  const dosafeTailwind = dosafeDisplay
    ? inspectRiskTailwindClasses(dosafeDisplay.tone)
    : null;
  const reviewRiskTailwind = reviewRiskDisplay
    ? inspectRiskTailwindClasses(reviewRiskDisplay.tone)
    : null;
  const reviewTaxonomyDisplay = resolveInspectReviewTaxonomyDisplay(
    reviewSummary,
    locale
  );
  const reviewBarWidths = resolveInspectReviewBarWidths(reviewSummary);
  const verdictPrices = resolveInspectPriceVerdictPrices({
    matchedOffer,
    allOffers: result?.allOffers,
    inStockOffers,
    offerUnavailable: matchedOfferUnavailable,
    offerImplausiblyLow,
    master,
    priceHistory,
    minFloorVnd: inspectOfferFloorVnd,
    currency: inspectCurrency,
  });
  const safeMasterMinPriceVnd = resolveInspectMasterMinPriceVnd({
    matchedOffer,
    allOffers: result?.allOffers,
    inStockOffers,
    offerImplausiblyLow,
    master,
    minFloorVnd: inspectOfferFloorVnd,
    currency: inspectCurrency,
  });
  const watchableMinPriceVnd = isOrganization
    ? 0
    : safeMasterMinPriceVnd ||
      (matchedOfferNonNew ? 0 : verdictPrices.currentPriceVnd);
  const showPriceVerdictCard = shouldShowInspectPriceVerdictCard({
    isOrganization,
    isPlace,
    matchedOffer,
    priceHistory,
    allOffers: result?.allOffers,
    verdictPrices,
    currency: inspectCurrency,
  });
  const suppressRetailPriceAudit =
    isOrganization || (isPlace && !showPriceVerdictCard);
  const rawMerchantTrust = parseInspectFiniteNumber(merchant?.trust_score);
  const safeMerchantTrust =
    rawMerchantTrust == null
      ? null
      : Math.min(100, Math.max(0, Math.round(rawMerchantTrust)));

  const radarSignal =
    result?.radarSignal ??
    (master ? getRadarSignal(radarIndex, master.slug) : EMPTY_RADAR_SIGNAL);
  const matchedGenuineDeal = radarSignal.genuineDeal ?? null;
  const genuineDealCurrency = matchedGenuineDeal?.currency ?? inspectCurrency;
  // Only a multi-platform floor is the lowest price across stores; any other
  // genuine deal is just below the median (DOS/Rate#1661).
  const genuinePillKey = isMultiPlatformFloor(matchedGenuineDeal)
    ? genuineDealCurrency === 'PCT'
      ? 'radarGenuinePillCurrency'
      : 'radarGenuinePill'
    : genuineDealCurrency === 'PCT'
      ? 'radarBelowMedianPillCurrency'
      : 'radarBelowMedianPill';
  const matchedFakeTrap = radarSignal.fakeSaleTrap ?? null;
  const matchedPriceSpread = radarSignal.priceSpread ?? null;
  const priceSpreadCurrency = matchedPriceSpread?.currency ?? inspectCurrency;

  const masterUserRating = master
    ? resolveCompareEffectiveUserRating(master)
    : 0;
  const masterExpertRating10 = master
    ? resolveCompareExpertRating10(master)
    : null;

  const explicitMatchedOffer = result?.matchedOffer ?? null;

  const inspectOmnibusState = useMemo<{
    audit: OmnibusPriceAuditResult;
    listingScoped: boolean;
  } | null>(() => {
    if (
      offerImplausiblyLow ||
      matchedOfferUnavailable ||
      matchedOfferNonNew ||
      verdictPrices.currentPriceVnd <= 0 ||
      !priceHistory ||
      !Array.isArray(priceHistory.points) ||
      priceHistory.points.length === 0
    ) {
      return null;
    }

    const inspectCategorySlug = master
      ? getMasterProductCategorySlug(master)
      : null;
    const minValidPriceVnd =
      inspectCategorySlug === 'earbuds'
        ? MINIMUM_EARBUDS_PRICE_FLOOR_VND
        : minimumListingPriceVnd(
            [
              master?.name ?? '',
              explicitMatchedOffer?.title ?? matchedOffer?.title ?? '',
              result?.query ?? '',
            ],
            {
              categorySlug: inspectCategorySlug,
              entityType: master?.entity_type,
              currency: resolveListingPriceCurrency({
                categorySlug: inspectCategorySlug,
                currency:
                  explicitMatchedOffer?.currency ?? matchedOffer?.currency,
                metadata: master?.metadata,
              }),
            }
          );

    const anchorMs = resolveOmnibusReferenceAnchorMs({
      points: priceHistory.points,
      referenceOffers: result?.allOffers,
      implausibleOfferIds,
      minValidPriceVnd,
      currency: inspectCurrency,
    });

    if (explicitMatchedOffer?.id) {
      if (
        isOfferUnavailable(explicitMatchedOffer) ||
        isOfferNonNew(explicitMatchedOffer) ||
        isInspectOfferBait(
          explicitMatchedOffer,
          implausibleOfferIds,
          plausibilityOffers,
          minValidPriceVnd,
          inspectCurrency
        )
      ) {
        return null;
      }
      const listingCurrentVnd = sanitizeOmnibusPriceVnd(
        explicitMatchedOffer.price_current,
        minValidPriceVnd,
        inspectCurrency
      );
      if (listingCurrentVnd == null) {
        return null;
      }
      const rawListingOrig = sanitizeInspectOriginalPriceVnd(
        explicitMatchedOffer.price_original,
        listingCurrentVnd,
        inspectCurrency
      );
      const listingOrigVnd = rawListingOrig > 0 ? rawListingOrig : null;

      const targetCanon = normalizeOfferId(explicitMatchedOffer.id);
      const offerPts = priceHistory.points.filter((pt) => {
        if (pt.source === 'live_listing') return false;
        if (pt.product_id === explicitMatchedOffer.id) return true;
        return Boolean(
          targetCanon && normalizeOfferId(pt.product_id) === targetCanon
        );
      });
      const marketCycleForListing = evaluateOmnibusPriceAudit({
        points: priceHistory.points,
        currentPriceVnd: listingCurrentVnd,
        claimedOriginalPriceVnd: listingOrigVnd,
        currentInStockPriceVnd: listingCurrentVnd,
        mode: 'market',
        referenceOffers: result?.allOffers,
        implausibleOfferIds,
        minValidPriceVnd,
        referenceTimestampMs: anchorMs,
        currency: inspectCurrency,
      });
      const offerAudit = evaluateOmnibusPriceAudit({
        points: offerPts,
        currentPriceVnd: listingCurrentVnd,
        claimedOriginalPriceVnd: listingOrigVnd,
        currentInStockPriceVnd: listingCurrentVnd,
        mode: 'offer',
        referenceOffers: result?.allOffers,
        implausibleOfferIds,
        minValidPriceVnd,
        referenceTimestampMs: anchorMs,
        currency: inspectCurrency,
      });
      return {
        audit: {
          ...offerAudit,
          cycle90d:
            marketCycleForListing.cycle90d.signal !== 'insufficient_data'
              ? marketCycleForListing.cycle90d
              : offerAudit.cycle90d,
        },
        listingScoped: true,
      };
    }

    const inStockFloorVnd =
      safeMasterMinPriceVnd > 0
        ? safeMasterMinPriceVnd
        : verdictPrices.currentPriceVnd;
    let bestInStockOrig: number | null = null;
    for (const off of inStockOffers) {
      if (
        isInspectOfferBait(
          off,
          implausibleOfferIds,
          plausibilityOffers,
          minValidPriceVnd,
          inspectCurrency
        )
      ) {
        continue;
      }
      if (
        sanitizeInspectPriceVnd(off.price_current, inspectCurrency) !==
        inStockFloorVnd
      ) {
        continue;
      }
      const orig = sanitizeInspectOriginalPriceVnd(
        off.price_original,
        inStockFloorVnd,
        inspectCurrency
      );
      if (orig > 0 && (bestInStockOrig == null || orig > bestInStockOrig)) {
        bestInStockOrig = orig;
      }
    }

    const marketAudit = evaluateOmnibusPriceAudit({
      points: priceHistory.points,
      currentPriceVnd: inStockFloorVnd,
      claimedOriginalPriceVnd: bestInStockOrig,
      currentInStockPriceVnd:
        safeMasterMinPriceVnd > 0 ? safeMasterMinPriceVnd : null,
      mode: 'market',
      referenceOffers: result?.allOffers,
      implausibleOfferIds,
      minValidPriceVnd,
      referenceTimestampMs: anchorMs,
      currency: inspectCurrency,
    });

    return {
      audit: marketAudit,
      listingScoped: false,
    };
  }, [
    explicitMatchedOffer,
    implausibleOfferIds,
    inStockOffers,
    inspectCurrency,
    master,
    matchedOffer?.currency,
    matchedOffer?.title,
    matchedOfferNonNew,
    matchedOfferUnavailable,
    offerImplausiblyLow,
    plausibilityOffers,
    priceHistory,
    result?.allOffers,
    result?.query,
    safeMasterMinPriceVnd,
    verdictPrices.currentPriceVnd,
  ]);

  const tOmnibus: OmnibusVerdictTranslator = (key, values) =>
    tVerdict(key, values);
  const inspectOmnibusCopy =
    inspectOmnibusState && inspectOmnibusState.audit.currentPriceVnd != null
      ? formatOmnibusAuditCopy(
          inspectOmnibusState.audit,
          tOmnibus,
          locale,
          inspectCurrency
        )
      : null;

  const handleCopyAuditMarkdown = async () => {
    if (typeof window === 'undefined') return;
    try {
      const md = buildInspectAuditMarkdown({
        queryInput: sanitizePublicInspectQuery(queryInput, result?.query),
        origin: window.location.origin,
        locale,
        t: (key, values) => t(key, values),
        tVerdict,
        tOffers: (key) => tOffers(key),
        master,
        masterUserRating,
        masterExpertRating10,
        radarSignal: suppressRetailPriceAudit
          ? EMPTY_RADAR_SIGNAL
          : radarSignal,
        offerImplausiblyLow: suppressRetailPriceAudit
          ? false
          : offerImplausiblyLow,
        matchedOfferNonNew: suppressRetailPriceAudit
          ? false
          : matchedOfferNonNew,
        matchedOfferUnavailable: suppressRetailPriceAudit
          ? false
          : matchedOfferUnavailable,
        matchedOfferAvailability: matchedOffer?.availability,
        discount: suppressRetailPriceAudit ? null : discount,
        verdictPrices: suppressRetailPriceAudit
          ? {
              currentPriceVnd: 0,
              claimedOriginalVnd: 0,
              historicalLowVnd: 0,
              historicalHighVnd: 0,
            }
          : verdictPrices,
        merchant,
        safeMerchantTrust,
        dosafeDisplay,
        reviewRiskDisplay,
        currency: inspectCurrency,
        suppressRetailPriceVerdict: suppressRetailPriceAudit,
      });
      await navigator.clipboard.writeText(md);
      scheduleInspectClipboardReset(copiedMdTimerRef, mountedRef, setCopiedMd);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const handleDownloadInspectCsv = () => {
    if (typeof window === 'undefined' || !result) return;
    const escapeCsv = escapeCsvCell;
    const headers = buildInspectCsvHeaders(
      {
        colMerchant: t('colMerchant'),
        colListingTitle: t('colListingTitle'),
        colCurrentPrice: t('colCurrentPrice'),
        colOriginalPrice: t('colOriginalPrice'),
        historicalLowLabel: t('historicalLowLabel'),
        historicalHighLabel: t('historicalHighLabel'),
        colAuditStatus: t('colAuditStatus'),
      },
      inspectCurrency
    );
    const offers =
      listedOffers.length > 0
        ? listedOffers
        : matchedOffer
          ? [matchedOffer]
          : [];
    const { historicalLowVnd: histLow, historicalHighVnd: histHigh } =
      verdictPrices;
    const cleanQuery = sanitizePublicInspectQuery(queryInput, result?.query);
    const rows = offers.map((o) => [
      o.merchant?.name || merchant?.name || t('unknownShop'),
      (
        o.platform ||
        o.merchant?.platform ||
        merchant?.platform ||
        'shopee'
      ).toUpperCase(),
      o.title || master?.name || cleanQuery,
      sanitizeInspectPriceVnd(o.price_current, inspectCurrency),
      sanitizeInspectOriginalPriceVnd(
        o.price_original,
        o.price_current,
        inspectCurrency
      ),
      histLow,
      histHigh,
      matchedPriceSpread?.spreadPct ?? 0,
      (() => {
        if (
          isInspectOfferBait(
            o,
            implausibleOfferIds,
            plausibilityOffers,
            inspectOfferFloorVnd,
            inspectCurrency
          )
        ) {
          return t('implausiblyLowBadge');
        }
        if (isOfferNonNew(o)) {
          return t('nonNewListingBadge');
        }
        const canonicalOfferId = normalizeOfferId(o.id);
        const byOfferMap = priceHistory?.byOffer;
        const directByOffer =
          byOfferMap && Object.hasOwn(byOfferMap, o.id)
            ? priceHistory?.byOffer?.[o.id]
            : undefined;
        const canonicalByOffer =
          canonicalOfferId &&
          byOfferMap &&
          Object.hasOwn(byOfferMap, canonicalOfferId)
            ? byOfferMap[canonicalOfferId]
            : undefined;
        const safeRowPrice = sanitizeInspectPriceVnd(
          o.price_current,
          inspectCurrency
        );
        const rawAnalysis =
          safeRowPrice > 0 &&
          (inspectOfferFloorVnd === 0 || safeRowPrice >= inspectOfferFloorVnd)
            ? (directByOffer ??
              canonicalByOffer ??
              (o.id === matchedOffer?.id ? result?.discountAnalysis : null))
            : null;
        const a = filterInspectOfferDiscount(
          rawAnalysis,
          isOfferUnavailable(o)
        );
        if (a) {
          return resolveInspectExportVerdictCopy(tVerdict, a, locale, {
            label: t('limitedPriceHistoryBadge'),
            explanation: t('limitedPriceHistoryExplain'),
          }).label;
        }
        if (isOfferUnavailable(o)) {
          return o.availability === 'discontinued'
            ? tOffers('offersDiscontinuedBadge')
            : tOffers('offersUnavailableBadge');
        }
        return t('checkedStatus');
      })(),
      ...radarCsvCells(radarSignal),
    ]);
    const csvContent = `\uFEFF${[
      headers.map(escapeCsv).join(','),
      ...rows.map((r) => r.map(escapeCsv).join(',')),
    ].join('\n')}`;
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-inspect-${sanitizeInspectDownloadSlug(master?.slug, 'audit')}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadInspectJson = () => {
    if (typeof window === 'undefined' || !result) return;
    const payload = {
      source: 'Rate Deep URL & Fake Discount Inspector',
      query: sanitizePublicInspectQuery(queryInput, result?.query),
      currency: inspectCurrency,
      exportedAt: new Date().toISOString(),
      dealRadar: radarExportFields(radarSignal),
      dealRadarContext: {
        genuineDeal: matchedGenuineDeal,
        fakeSaleTrap: matchedFakeTrap,
        priceSpread: matchedPriceSpread,
      },
      implausiblyLowOfferIds: Array.from(
        new Set([
          ...implausibleOfferIds,
          ...listedOffers
            .filter((o) =>
              isInspectOfferBait(
                o,
                implausibleOfferIds,
                plausibilityOffers,
                inspectOfferFloorVnd,
                inspectCurrency
              )
            )
            .map((o) => normalizeOfferId(o.id))
            .filter(Boolean),
        ])
      ),
      inspection: result,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-inspect-${sanitizeInspectDownloadSlug(master?.slug, 'audit')}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const keySpecs = (master?.key_specs || {}) as KeySpecs;
  const chipSpec =
    keySpecs.chip || master?.specifications?.hardware?.chipset || null;
  const resolvedRamGb = master ? resolveCompareRamGb(master) : null;
  const resolvedStorageGb = master ? resolveCompareStorageGb(master) : null;
  const ramSpec = keySpecs.ram || (resolvedRamGb ? `${resolvedRamGb}GB` : null);
  const storageSpec =
    keySpecs.storage ||
    (resolvedStorageGb
      ? resolvedStorageGb >= 1024
        ? `${Number((resolvedStorageGb / 1024).toFixed(1))}TB`
        : `${resolvedStorageGb}GB`
      : null);
  const resolvedBatteryMah = master ? resolveCompareBatteryMah(master) : null;
  const batterySpec =
    keySpecs.battery ||
    (resolvedBatteryMah ? `${resolvedBatteryMah} mAh` : null);
  const masterHref = master ? getMasterProductHref(master) : '/smartphones';
  const productCategoryPath =
    masterHref.replace(`/${master?.slug || ''}`, '') || '/smartphones';
  // The Item page itself, not a master slug that redirects to it (#2384).
  const productHref =
    (master && result?.canonicalHrefs?.[master.id]) || masterHref;

  return (
    <div className="bg-canvas py-[48px]">
      <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
        {/* Top Hero Inspector Card */}
        <div className="rate-scoreboard-dark rate-surface-dark mb-[24px] p-[24px] lg:p-[48px]">
          <nav
            aria-label={resolvedBreadcrumbAriaLabel}
            data-testid="breadcrumb"
            className="mb-[12px]"
          >
            <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
              <li>
                <IntentLink
                  href="/"
                  data-slot="link"
                  className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
                >
                  {resolvedHomeLabel}
                </IntentLink>
              </li>
              <li aria-hidden="true" className="text-fg-secondary">
                /
              </li>
              <li aria-current="page" className="font-semibold text-fg-primary">
                {resolvedInspectLabel}
              </li>
            </ol>
          </nav>

          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
            <span className="rate-eyebrow">{t('badge')}</span>
            <ExportMenu label={t('exportMenu')} className="ml-auto">
              {(close) => (
                <>
                  <button
                    type="button"
                    onClick={handleCopyAuditMarkdown}
                    data-testid="inspect-copy-md-btn"
                  >
                    {copiedMd ? t('copiedAuditMdBtn') : t('copyAuditMdBtn')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleDownloadInspectCsv();
                      close();
                    }}
                    data-testid="inspect-export-csv-btn"
                  >
                    {t('exportCsvBtn')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleDownloadInspectJson();
                      close();
                    }}
                    data-testid="inspect-export-json-btn"
                  >
                    {t('exportJsonBtn')}
                  </button>
                  <button type="button" onClick={handleCopyReportLink}>
                    {copied ? t('copiedLinkBtn') : t('copyLinkBtn')}
                  </button>
                </>
              )}
            </ExportMenu>
          </div>

          <h1 className="mt-[0px]! mb-[8px]! text-[26px]! leading-[1.2]! font-bold! text-fg-primary! sm:text-[32px]!">
            {t('title')}
          </h1>
          <p className="mb-[16px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
            {inspectMode === 'origin' ? t('originPanelLead') : t('subtitle')}
          </p>

          {/* Mode tabs & progressive camera trigger */}
          <div className="mb-[16px] flex flex-wrap items-center gap-[8px]">
            <div
              className="flex flex-wrap items-center gap-[8px]"
              role="tablist"
              aria-label={t('badge')}
            >
              <Button
                type="button"
                id="inspect-tab-url"
                role="tab"
                aria-selected={inspectMode === 'url'}
                aria-controls="inspect-panel-url"
                variant={inspectMode === 'url' ? 'primary' : 'outline'}
                size="sm"
                data-testid="inspect-mode-url"
                className="min-h-[44px] max-w-full whitespace-normal text-left motion-reduce:transition-none sm:min-h-9"
                onClick={() => {
                  setInspectMode('url');
                  setCameraOpen(false);
                }}
              >
                <InspectIcon name="link45Deg" aria-hidden="true" />
                <span>{t('originModeUrlTab')}</span>
              </Button>
              <Button
                type="button"
                id="inspect-tab-origin"
                role="tab"
                aria-selected={inspectMode === 'origin'}
                aria-controls="inspect-panel-origin"
                variant={inspectMode === 'origin' ? 'primary' : 'outline'}
                size="sm"
                data-testid="inspect-mode-origin"
                className="min-h-[44px] max-w-full whitespace-normal text-left motion-reduce:transition-none sm:min-h-9"
                onMouseEnter={preloadOriginCodeVerifierPanel}
                onFocus={preloadOriginCodeVerifierPanel}
                onClick={() => selectInspectMode('origin')}
              >
                <InspectIcon name="shieldCheck" aria-hidden="true" />
                <span>{t('originModeCodeTab')}</span>
              </Button>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-expanded={cameraOpen}
              data-testid="inspect-open-camera-btn"
              className="min-h-[44px] max-w-full whitespace-normal text-left motion-reduce:transition-none sm:min-h-9"
              onMouseEnter={preloadOriginCodeVerifierPanel}
              onFocus={preloadOriginCodeVerifierPanel}
              onClick={toggleCameraScanner}
            >
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="currentColor"
                aria-hidden="true"
                className="shrink-0"
              >
                <path d="M10.5 8.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0" />
                <path d="M2 4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-1.172a2 2 0 0 1-1.414-.586l-.828-.828A2 2 0 0 0 9.172 2H6.828a2 2 0 0 0-1.414.586l-.828.828A2 2 0 0 1 3.172 4zm.5 2a.5.5 0 1 1 0-1 .5.5 0 0 1 0 1m9 2.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0" />
              </svg>
              <span>
                {cameraOpen ? t('originCameraCloseBtn') : t('originCameraBtn')}
              </span>
            </Button>
          </div>

          <form
            onSubmit={handleFormSubmit}
            className="mb-[16px] grid grid-cols-1 gap-[8px] lg:grid-cols-12"
          >
            <div className="min-w-0 lg:col-span-9">
              <div className="relative flex items-center">
                <InspectIcon
                  name={inspectMode === 'origin' ? 'shieldCheck' : 'link45Deg'}
                  aria-hidden="true"
                  className="pointer-events-none absolute left-[14px] text-[20px] text-ink-primary"
                />
                <Input
                  type="text"
                  className="h-12 pl-[42px] text-[15px]"
                  placeholder={
                    inspectMode === 'origin'
                      ? t('originInputPlaceholder')
                      : t('inputPlaceholder')
                  }
                  // The sample URL pre-fills it, so the placeholder is never a
                  // visible label (DOS/Rate#1088).
                  aria-label={
                    inspectMode === 'origin'
                      ? t('originInputAria')
                      : t('inputAria')
                  }
                  data-testid={
                    inspectMode === 'origin'
                      ? 'origin-code-input'
                      : 'inspect-url-input'
                  }
                  value={inspectMode === 'origin' ? originInput : queryInput}
                  onChange={(e) => {
                    if (inspectMode === 'origin') {
                      setOriginInput(e.target.value);
                    } else {
                      setQueryInput(e.target.value);
                    }
                  }}
                />
              </div>
            </div>
            <div className="grid lg:col-span-3">
              <Button
                type="submit"
                variant="primary"
                size="default"
                wrap
                disabled={inspectMode === 'url' && loading}
                data-testid={
                  inspectMode === 'origin'
                    ? 'origin-verify-submit'
                    : 'inspect-url-submit'
                }
                className="min-h-12 w-full motion-reduce:transition-none"
              >
                <InspectIcon name="search" aria-hidden="true" />
                <span>
                  {inspectMode === 'origin'
                    ? t('originVerifyBtn')
                    : loading
                      ? t('inspectingBtn')
                      : t('inspectBtn')}
                </span>
              </Button>
            </div>
          </form>

          {/* Sample quick-test pills */}
          <div className="flex max-w-full min-w-0 flex-nowrap items-center gap-[8px] overflow-x-auto pt-[8px] pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]">
            <span className="shrink-0 text-[13px] text-fg-secondary">
              {inspectMode === 'origin'
                ? t('originSampleLabel')
                : t('sampleLabel')}
            </span>
            {inspectMode === 'origin'
              ? ORIGIN_SAMPLE_CODES.map((s) => (
                  <Button
                    key={s.id}
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid={`origin-sample-${s.kind}`}
                    className="min-h-[44px] shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                    onClick={() => handleSelectOriginSample(s.code)}
                  >
                    {isVi ? s.labelVi : s.labelEn}
                  </Button>
                ))
              : SAMPLE_AUDIT_URLS.map((s) => (
                  <Button
                    key={s.label}
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-[44px] shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                    onClick={() => handleSelectSample(s.query)}
                  >
                    {s.label}
                  </Button>
                ))}
          </div>

          <InspectChunkErrorBoundary
            resetKey={cameraOpen ? 'open' : 'closed'}
            title={
              isVi
                ? 'Không thể tải máy quét mã vạch'
                : 'Could not load barcode scanner'
            }
            description={
              isVi
                ? 'Kết nối mạng bị gián đoạn khi tải mô-đun máy ảnh. Nhấn thử lại để tải lại máy quét.'
                : 'A transient network error prevented loading the camera scanner module. Retry to load it again.'
            }
            retryLabel={isVi ? 'Thử lại' : 'Retry'}
            dismissLabel={isVi ? 'Đóng' : 'Close'}
            onError={handleCameraChunkError}
            onRetry={handleRetryCameraChunk}
            onDismiss={() => setCameraOpen(false)}
            testId="camera-scanner-chunk-error"
          >
            {cameraRetryComponent ? (
              cameraOpen ? (
                React.createElement(cameraRetryComponent, {
                  open: cameraOpen,
                  onClose: () => setCameraOpen(false),
                  onDetected: handleCameraDetected,
                })
              ) : null
            ) : (
              <>
                {cameraOpen ? (
                  <CameraBarcodeScannerModal
                    open={cameraOpen}
                    onClose={() => setCameraOpen(false)}
                    onDetected={handleCameraDetected}
                  />
                ) : null}
              </>
            )}
          </InspectChunkErrorBoundary>
        </div>

        {inspectMode === 'origin' ? (
          <div
            id="inspect-panel-origin"
            role="tabpanel"
            aria-labelledby="inspect-tab-origin"
          >
            <InspectChunkErrorBoundary
              resetKey={originVerification?.rawInput ?? ''}
              title={
                isVi
                  ? 'Không thể tải bảng kiểm tra xuất xứ'
                  : 'Could not load origin verifier'
              }
              description={
                isVi
                  ? 'Kết nối mạng bị gián đoạn khi tải mô-đun kiểm tra mã vạch và chứng nhận. Nhấn thử lại để tải lại.'
                  : 'A transient network error prevented loading the origin verification panel. Retry to load it again.'
              }
              retryLabel={isVi ? 'Thử lại' : 'Retry'}
              onError={handleOriginChunkError}
              onRetry={handleRetryOriginChunk}
              testId="origin-verifier-chunk-error"
            >
              {originRetryComponent ? (
                React.createElement(originRetryComponent, {
                  verification: originVerification,
                  locale,
                  onInspectUrl: (target: string) => {
                    void handleInspectFromOrigin(target);
                  },
                })
              ) : (
                <OriginCodeVerifierPanel
                  verification={originVerification}
                  locale={locale}
                  onInspectUrl={(target) => {
                    void handleInspectFromOrigin(target);
                  }}
                />
              )}
            </InspectChunkErrorBoundary>
          </div>
        ) : (
          <div
            id="inspect-panel-url"
            role="tabpanel"
            aria-labelledby="inspect-tab-url"
          >
            {errorMsg && (
              <div
                role="alert"
                className="mb-[24px] flex items-center gap-[8px] rounded-[14px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg p-[20px] text-[14px] font-medium text-status-bad-fg"
              >
                <InspectIcon
                  name="exclamationTriangleFill"
                  aria-hidden="true"
                  className="shrink-0"
                />
                <span>{errorMsg}</span>
              </div>
            )}

            {result && (master || merchant) ? (
              <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-12">
                {/* Left 8 Columns: Price Verdict, Master Product & Cross-Merchant Offers */}
                <div className="flex min-w-0 flex-col gap-[24px] lg:col-span-8">
                  {/* 1. Price & Fake Discount Verdict Card */}
                  {showPriceVerdictCard && (
                    <Card
                      className="p-[20px] shadow-xs sm:p-[24px]"
                      data-testid="inspect-price-verdict-card"
                    >
                      <h2 className="mt-[0px]! mb-[12px]! flex items-center gap-[8px] text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                        <InspectIcon
                          name="graphDownArrow"
                          aria-hidden="true"
                          className="shrink-0 text-ink-primary"
                        />
                        <span>{t('verdictTitle')}</span>
                      </h2>

                      <div className="flex flex-wrap items-baseline gap-x-[12px] gap-y-[8px]">
                        <span
                          className={`rate-tabular text-[26px] leading-[1.15] font-bold sm:text-[30px] ${
                            verdictPrices.currentPriceVnd > 0
                              ? 'text-ink-danger'
                              : 'text-fg-secondary'
                          }`}
                        >
                          <span className="sr-only">
                            {t('currentPriceLabel')}:{' '}
                          </span>
                          {formatInspectPriceVndOrDash(
                            verdictPrices.currentPriceVnd,
                            locale,
                            inspectCurrency
                          )}
                        </span>
                        {verdictPrices.claimedOriginalVnd > 0 && (
                          <span className="rate-tabular text-[15px] font-medium text-fg-secondary line-through">
                            <span className="sr-only">
                              {t('claimedOriginalLabel')}:{' '}
                            </span>
                            {formatInspectPriceVndOrDash(
                              verdictPrices.claimedOriginalVnd,
                              locale,
                              inspectCurrency
                            )}
                          </span>
                        )}
                        {offerImplausiblyLow ? (
                          <Badge
                            variant="warning"
                            className="max-w-full self-center text-left whitespace-normal"
                            data-testid="inspect-implausibly-low"
                            title={t('implausiblyLowTitle')}
                          >
                            <InspectIcon
                              name="exclamationTriangleFill"
                              aria-hidden="true"
                            />
                            {t('implausiblyLowBadge')}
                          </Badge>
                        ) : matchedOfferNonNew ? (
                          <Badge
                            variant="warning"
                            className="max-w-full self-center text-left whitespace-normal"
                            data-testid="inspect-non-new-listing"
                            title={t('nonNewListingExplain')}
                          >
                            <InspectIcon
                              name="exclamationTriangleFill"
                              aria-hidden="true"
                            />
                            {t('nonNewListingBadge')}
                          </Badge>
                        ) : discount ? (
                          (() => {
                            const badgeTone =
                              resolveInspectDiscountBadgeTone(discount);
                            if (badgeTone === 'danger') {
                              return (
                                <Badge
                                  variant="danger"
                                  className="max-w-full self-center text-left whitespace-normal"
                                >
                                  <InspectIcon
                                    name="exclamationTriangleFill"
                                    aria-hidden="true"
                                  />
                                  {t('fakeSaleWarning')}
                                </Badge>
                              );
                            }
                            if (badgeTone === 'warning') {
                              return (
                                <Badge
                                  variant="warning"
                                  className="max-w-full self-center text-left whitespace-normal"
                                >
                                  <InspectIcon
                                    name="exclamationTriangleFill"
                                    aria-hidden="true"
                                  />
                                  {
                                    discountVerdictCopy(
                                      tVerdict,
                                      discount,
                                      locale
                                    ).label
                                  }
                                </Badge>
                              );
                            }
                            if (badgeTone === 'success') {
                              return (
                                <Badge
                                  variant="success"
                                  className="max-w-full self-center text-left whitespace-normal"
                                >
                                  <InspectIcon
                                    name="checkCircleFill"
                                    aria-hidden="true"
                                  />
                                  {t('genuineDiscountBadge')}
                                </Badge>
                              );
                            }
                            return (
                              <Badge
                                variant="secondary"
                                className="max-w-full self-center text-left whitespace-normal"
                              >
                                {discount.verdict === 'genuine_deal'
                                  ? t('limitedPriceHistoryBadge')
                                  : discountVerdictCopy(
                                      tVerdict,
                                      discount,
                                      locale
                                    ).label}
                              </Badge>
                            );
                          })()
                        ) : matchedOfferUnavailable ? (
                          <Badge
                            variant="secondary"
                            className="max-w-full self-center text-left whitespace-normal"
                            data-testid="inspect-unavailable"
                            title={tOffers('offersUnavailableTitle')}
                          >
                            {matchedOffer?.availability === 'discontinued'
                              ? tOffers('offersDiscontinuedBadge')
                              : tOffers('offersUnavailableBadge')}
                          </Badge>
                        ) : null}
                      </div>

                      {matchedOfferNonNew ? (
                        <p className="mt-[8px] mb-[0px]! text-[13px] leading-[1.5] text-fg-secondary">
                          {t('nonNewListingExplain')}
                        </p>
                      ) : (
                        discount?.explanation && (
                          <p className="mt-[8px] mb-[0px]! text-[13px] leading-[1.5] text-fg-secondary">
                            {discount.verdict === 'genuine_deal' &&
                            resolveInspectDiscountBadgeTone(discount) ===
                              'secondary'
                              ? t('limitedPriceHistoryExplain')
                              : discountVerdictCopy(tVerdict, discount, locale)
                                  .explanation}
                          </p>
                        )
                      )}

                      <div className="mt-[16px] grid grid-cols-1 gap-[10px] sm:grid-cols-3">
                        <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                          <div className="mb-[2px] text-[12px] text-fg-secondary">
                            {inspectOmnibusCopy &&
                            inspectOmnibusState &&
                            inspectOmnibusState.audit.windowStatus !==
                              'omnibus_30d_certified' &&
                            inspectOmnibusCopy.floorPriceText !== '-'
                              ? inspectOmnibusCopy.colFloorTitle
                              : t('statFloor30dLabel')}
                          </div>
                          <div
                            className={`rate-tabular text-[15px] font-bold ${
                              inspectOmnibusCopy &&
                              inspectOmnibusCopy.floorPriceText !== '-'
                                ? 'text-fg-primary'
                                : 'text-fg-secondary'
                            }`}
                          >
                            {inspectOmnibusCopy
                              ? inspectOmnibusCopy.floorPriceText
                              : '-'}
                          </div>
                          {inspectOmnibusCopy &&
                            inspectOmnibusCopy.floorPriceText !== '-' && (
                              <div
                                className={`mt-[2px] text-[12px] leading-[1.35] ${
                                  inspectOmnibusCopy.floorDeltaTone === 'good'
                                    ? 'font-medium text-ink-success'
                                    : inspectOmnibusCopy.floorDeltaTone ===
                                        'bad'
                                      ? 'font-medium text-ink-danger'
                                      : 'text-fg-secondary'
                                }`}
                              >
                                {inspectOmnibusCopy.floorDeltaText}
                              </div>
                            )}
                          {inspectOmnibusCopy &&
                            inspectOmnibusCopy.floorDisclaimerText && (
                              <div className="mt-[2px] text-[12px] leading-[1.35] text-fg-secondary">
                                {inspectOmnibusCopy.floorDisclaimerText}
                              </div>
                            )}
                        </div>

                        <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                          <div className="mb-[2px] text-[12px] text-fg-secondary">
                            {t('statHistoricalLowLabel')}
                          </div>
                          <div
                            className={`rate-tabular text-[15px] font-bold ${
                              verdictPrices.historicalLowVnd > 0
                                ? 'text-ink-success'
                                : 'text-fg-secondary'
                            }`}
                          >
                            {formatInspectPriceVndOrDash(
                              verdictPrices.historicalLowVnd,
                              locale,
                              inspectCurrency
                            )}
                          </div>
                        </div>

                        <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                          <div className="mb-[2px] text-[12px] text-fg-secondary">
                            {t('statHistoricalHighLabel')}
                          </div>
                          <div
                            className={`rate-tabular text-[15px] font-bold ${
                              verdictPrices.historicalHighVnd > 0
                                ? 'text-fg-primary'
                                : 'text-fg-secondary'
                            }`}
                          >
                            {formatInspectPriceVndOrDash(
                              verdictPrices.historicalHighVnd,
                              locale,
                              inspectCurrency
                            )}
                          </div>
                        </div>
                      </div>

                      {((matchedGenuineDeal &&
                        sanitizeInspectPriceVnd(
                          matchedGenuineDeal.priceCurrent,
                          genuineDealCurrency
                        ) > 0) ||
                        matchedFakeTrap ||
                        (matchedPriceSpread &&
                          sanitizeInspectPriceVnd(
                            matchedPriceSpread.spreadVnd,
                            priceSpreadCurrency
                          ) > 0)) && (
                        <div
                          className="mt-[14px] flex flex-wrap items-center justify-between gap-x-[12px] gap-y-[6px] border-t-[1px] border-t-solid border-t-border-subtle pt-[12px] text-[13px] text-fg-secondary"
                          data-testid="inspect-deal-radar-verdict"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-x-[10px] gap-y-[4px]">
                            {matchedGenuineDeal &&
                              sanitizeInspectPriceVnd(
                                matchedGenuineDeal.priceCurrent,
                                genuineDealCurrency
                              ) > 0 && (
                                <span className="font-medium text-fg-primary">
                                  {t(genuinePillKey, {
                                    pct: formatPlainPercent(
                                      matchedGenuineDeal.savingsVsMedianPct,
                                      locale
                                    ),
                                    platform:
                                      matchedGenuineDeal.platform.toUpperCase(),
                                    price:
                                      genuineDealCurrency === 'PCT'
                                        ? formatListingPrice(
                                            sanitizeInspectPriceVnd(
                                              matchedGenuineDeal.priceCurrent,
                                              genuineDealCurrency
                                            ),
                                            genuineDealCurrency,
                                            locale
                                          )
                                        : formatNumber(
                                            sanitizeInspectPriceVnd(
                                              matchedGenuineDeal.priceCurrent,
                                              genuineDealCurrency
                                            ),
                                            locale
                                          ),
                                  })}
                                </span>
                              )}
                            {matchedFakeTrap && (
                              <span className="font-medium text-ink-danger">
                                {t('radarFakePill', {
                                  pct: formatPlainPercent(
                                    matchedFakeTrap.fakeMarkupPct,
                                    locale
                                  ),
                                  platform:
                                    matchedFakeTrap.platform.toUpperCase(),
                                })}
                              </span>
                            )}
                            {matchedPriceSpread &&
                              sanitizeInspectPriceVnd(
                                matchedPriceSpread.spreadVnd,
                                priceSpreadCurrency
                              ) > 0 && (
                                <span>
                                  {t(
                                    priceSpreadCurrency === 'PCT'
                                      ? 'radarSpreadPillCurrency'
                                      : 'radarSpreadPill',
                                    {
                                      pct: formatPlainPercent(
                                        matchedPriceSpread.spreadPct,
                                        locale
                                      ),
                                      vnd:
                                        priceSpreadCurrency === 'PCT'
                                          ? formatListingPrice(
                                              sanitizeInspectPriceVnd(
                                                matchedPriceSpread.spreadVnd,
                                                priceSpreadCurrency
                                              ),
                                              priceSpreadCurrency,
                                              locale
                                            )
                                          : formatNumber(
                                              sanitizeInspectPriceVnd(
                                                matchedPriceSpread.spreadVnd,
                                                priceSpreadCurrency
                                              ),
                                              locale
                                            ),
                                      cheapest:
                                        matchedPriceSpread.cheapestPlatform.toUpperCase(),
                                      priciest:
                                        matchedPriceSpread.priciestPlatform.toUpperCase(),
                                    }
                                  )}
                                </span>
                              )}
                          </div>
                          <IntentLink
                            href="/deals"
                            data-slot="link"
                            className="inline-flex min-h-[44px] shrink-0 items-center text-[13px] font-semibold text-ink-primary no-underline transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:min-h-[24px]"
                          >
                            {t('openDealRadarLink')}
                          </IntentLink>
                        </div>
                      )}

                      {/* 30-Day Floor & 90-Day Cycle Disclosure (#1863, #4673) */}
                      {inspectOmnibusCopy && inspectOmnibusState && (
                        <details
                          className="group mt-[14px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated"
                          data-testid="inspect-omnibus-audit-card"
                        >
                          <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-[8px] px-[14px] py-[10px] text-[13px] font-semibold text-fg-primary select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[40px] [&::-webkit-details-marker]:hidden">
                            <span className="flex items-center gap-[8px]">
                              <InspectIcon
                                name="shieldCheck"
                                aria-hidden="true"
                                className="shrink-0 text-ink-primary"
                              />
                              <span>{t('cycleDetailsSummary')}</span>
                            </span>
                            <span
                              aria-hidden="true"
                              className="text-[11px] text-fg-secondary transition-transform duration-150 group-open:rotate-180 motion-reduce:transition-none"
                            >
                              ▾
                            </span>
                          </summary>

                          <div className="border-t-[1px] border-t-solid border-t-border-subtle px-[14px] pt-[12px] pb-[14px]">
                            <div className="mb-[10px] flex flex-wrap items-center justify-between gap-[8px]">
                              <div className="text-[13px] text-fg-secondary">
                                {inspectOmnibusState.listingScoped &&
                                explicitMatchedOffer
                                  ? (() => {
                                      const resolvedMerchantName =
                                        explicitMatchedOffer.merchant?.name ||
                                        merchant?.name ||
                                        t('unknownShop');
                                      const scopeParts = t(
                                        'omnibusScopeListing',
                                        {
                                          merchant: '\u0000',
                                          platform:
                                            resolveInspectOfferPlatform(
                                              explicitMatchedOffer
                                            ).toUpperCase(),
                                        }
                                      ).split('\u0000');
                                      return (
                                        <>
                                          {scopeParts[0]}
                                          <ContentText
                                            text={resolvedMerchantName}
                                            locale={locale}
                                          />
                                          {scopeParts[1] ?? ''}
                                        </>
                                      );
                                    })()
                                  : t('omnibusScopeProduct')}
                              </div>
                              <Badge
                                data-testid="inspect-omnibus-window-badge"
                                variant={
                                  inspectOmnibusCopy.statusBadgeTone === 'good'
                                    ? 'success'
                                    : inspectOmnibusCopy.statusBadgeTone ===
                                        'bad'
                                      ? 'danger'
                                      : inspectOmnibusCopy.statusBadgeTone ===
                                          'warn'
                                        ? 'warning'
                                        : 'secondary'
                                }
                                className="max-w-full text-left whitespace-normal"
                              >
                                {inspectOmnibusCopy.statusBadgeText}
                              </Badge>
                            </div>

                            <div className="grid grid-cols-1 gap-[10px] md:grid-cols-3">
                              <div>
                                <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]">
                                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                                    {inspectOmnibusCopy.colCurrentTitle}
                                  </div>
                                  <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                                    <span className="rate-tabular text-[15px] font-bold text-ink-danger">
                                      {inspectOmnibusCopy.currentPriceText}
                                    </span>
                                    {inspectOmnibusCopy.claimedBadgeText && (
                                      <Badge variant="warning">
                                        {inspectOmnibusCopy.claimedBadgeText}
                                      </Badge>
                                    )}
                                  </div>
                                  <div
                                    className={`text-[13px] ${
                                      inspectOmnibusCopy.currentSubTone ===
                                      'bad'
                                        ? 'font-semibold text-ink-danger'
                                        : inspectOmnibusCopy.currentSubTone ===
                                            'good'
                                          ? 'text-ink-success'
                                          : 'text-fg-secondary'
                                    }`}
                                  >
                                    {inspectOmnibusCopy.currentSubText}
                                  </div>
                                </div>
                              </div>

                              <div>
                                <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]">
                                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                                    {inspectOmnibusCopy.colFloorTitle}
                                  </div>
                                  <div className="rate-tabular mb-[4px] text-[15px] font-bold text-fg-primary">
                                    {inspectOmnibusCopy.floorPriceText}
                                  </div>
                                  <div
                                    className={`text-[13px] ${
                                      inspectOmnibusCopy.floorDeltaTone ===
                                      'good'
                                        ? 'font-semibold text-ink-success'
                                        : inspectOmnibusCopy.floorDeltaTone ===
                                            'bad'
                                          ? 'font-semibold text-ink-danger'
                                          : 'text-fg-secondary'
                                    }`}
                                  >
                                    {inspectOmnibusCopy.floorDeltaText}
                                  </div>
                                  {inspectOmnibusCopy.floorDisclaimerText && (
                                    <div className="mt-[4px] text-[13px] text-fg-secondary">
                                      {inspectOmnibusCopy.floorDisclaimerText}
                                    </div>
                                  )}
                                </div>
                              </div>

                              <div>
                                <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]">
                                  <div className="mb-[4px] text-[13px] text-fg-secondary">
                                    {inspectOmnibusCopy.colCycleTitle}
                                  </div>
                                  <div
                                    data-testid="inspect-omnibus-cycle-signal"
                                    className={`mb-[4px] font-bold ${
                                      inspectOmnibusCopy.cycleValueTone ===
                                      'good'
                                        ? 'text-ink-success'
                                        : inspectOmnibusCopy.cycleValueTone ===
                                            'bad'
                                          ? 'text-ink-danger'
                                          : 'text-fg-primary'
                                    }`}
                                  >
                                    {inspectOmnibusCopy.cycleValueText}
                                  </div>
                                  <div className="text-[13px] text-fg-secondary">
                                    {inspectOmnibusCopy.cycleSubText}
                                  </div>
                                </div>
                              </div>
                            </div>
                          </div>
                        </details>
                      )}
                    </Card>
                  )}

                  {/* 2. Canonical Master Product Card */}
                  {master && (
                    <Card className="p-[20px] shadow-xs sm:p-[24px]">
                      <div className="mb-[16px] flex flex-wrap items-start justify-between gap-[12px]">
                        <div className="min-w-0">
                          <Badge variant="default" className="mb-[8px]">
                            {t('masterProductSection')}
                          </Badge>
                          <h3 className="mt-[0px]! mb-[4px]! text-[22px]! leading-[1.25]! font-bold! text-fg-primary!">
                            {resolveInspectProductDisplayName(master, locale, {
                              categorySlug: inspectCategorySlug,
                            })}
                          </h3>
                          <div className="text-[13px] text-fg-secondary">
                            {t('specModelKey')}:{' '}
                            <code className="rounded-[4px] bg-elevated px-[5px] py-[1px] font-mono text-[12px] text-fg-primary">
                              {master.model_key}
                            </code>{' '}
                            | {t('specBrand')}:{' '}
                            <strong className="text-fg-primary">
                              {master.brand}
                            </strong>
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-[8px]">
                          <CompareQuickToggle
                            includeWatchlist={
                              !isOrganization && watchableMinPriceVnd <= 0
                            }
                            item={{
                              slug: master.slug,
                              name: resolveInspectProductDisplayName(
                                master,
                                locale,
                                {
                                  categorySlug: inspectCategorySlug,
                                }
                              ),
                              brand: master.brand,
                              categoryPath: productCategoryPath,
                              currency: inspectCurrency,
                              thumbnail: resolveProductImageUrl(
                                master.slug,
                                productImageUrl(master)
                              ),
                              min_price: watchableMinPriceVnd,
                            }}
                          />
                          {!isOrganization && watchableMinPriceVnd > 0 && (
                            <PriceWatchButton
                              slug={master.slug}
                              name={resolveInspectProductDisplayName(
                                master,
                                locale,
                                {
                                  categorySlug: inspectCategorySlug,
                                }
                              )}
                              brand={master.brand}
                              categoryPath={productCategoryPath}
                              currency={inspectCurrency}
                              thumbnail={resolveProductImageUrl(
                                master.slug,
                                productImageUrl(master)
                              )}
                              currentMinPrice={watchableMinPriceVnd}
                            />
                          )}
                        </div>
                      </div>

                      {/* Quick Key Specs Strip */}
                      <div className="mb-[16px] grid grid-cols-1 gap-[8px] sm:grid-cols-2 md:grid-cols-3">
                        {chipSpec && (
                          <div>
                            <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-[13px] text-fg-primary">
                              <InspectIcon
                                name="cpu"
                                aria-hidden="true"
                                className="mr-[4px] inline-block text-ink-primary"
                              />
                              <strong>{t('specChip')}:</strong>{' '}
                              <SpecText text={chipSpec} locale={locale} />
                            </div>
                          </div>
                        )}
                        {(ramSpec || storageSpec) && (
                          <div>
                            <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-[13px] text-fg-primary">
                              <strong>RAM/ROM:</strong>{' '}
                              {[ramSpec, storageSpec]
                                .filter(Boolean)
                                .join(' / ')}
                            </div>
                          </div>
                        )}
                        {batterySpec && (
                          <div>
                            <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-[13px] text-fg-primary">
                              <strong>{t('specBattery')}:</strong>{' '}
                              <SpecText text={batterySpec} locale={locale} />
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[14px]">
                        <div className="flex flex-wrap items-center gap-[8px]">
                          <StarRating
                            value={masterUserRating}
                            count={
                              masterUserRating > 0
                                ? resolveEffectiveReviewCount(master)
                                : null
                            }
                            size="sm"
                            emptyLabel={t('userNoScore')}
                          />
                          <ExpertStarRating
                            score10={masterExpertRating10}
                            size="sm"
                            isAutomatedBenchmark={isRecordAutomatedBenchmarkOnly(
                              master
                            )}
                            emptyLabel={`${t(isRecordAutomatedBenchmarkOnly(master) ? 'automatedBenchmarkLabel' : 'expertLabel')} ${t('expertNoScore')}`}
                          />
                          {!suppressRetailPriceAudit && (
                            <RadarBadge signal={radarSignal} />
                          )}
                        </div>
                        <Button
                          variant="primary"
                          size="sm"
                          wrap
                          className="min-h-[44px] motion-reduce:transition-none sm:min-h-9"
                          asChild
                        >
                          <IntentLink href={productHref}>
                            <span>{t('viewFullSpecsBtn')}</span>
                            <InspectIcon name="arrowRight" aria-hidden="true" />
                          </IntentLink>
                        </Button>
                      </div>
                    </Card>
                  )}

                  {/* 3. Cross-Merchant Offers Table */}
                  {!isOrganization &&
                    result.allOffers &&
                    result.allOffers.length > 0 && (
                      <Card
                        data-testid="inspect-offers-card"
                        className={`p-[20px] shadow-xs sm:p-[24px]${
                          showPriceVerdictCard || master
                            ? ' [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_360px]'
                            : ''
                        }`}
                      >
                        <h3
                          id="inspect-offers-heading"
                          className="mt-[0px]! mb-[14px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!"
                        >
                          {t('offersTableTitle')} ({result.allOffers.length})
                        </h3>
                        <TableContainer
                          role="region"
                          tabIndex={0}
                          aria-labelledby="inspect-offers-heading"
                          className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                        >
                          <table className="w-full border-collapse text-left text-[13px] text-fg-primary">
                            <caption className="sr-only">
                              {t('offersTableTitle')}
                            </caption>
                            <thead>
                              <tr className="border-b-[1px] border-solid border-border-subtle bg-elevated">
                                <th
                                  scope="col"
                                  className="px-[12px] py-[10px] text-[13px] font-semibold text-fg-primary"
                                >
                                  {t('colMerchant')}
                                </th>
                                <th
                                  scope="col"
                                  className="px-[12px] py-[10px] text-[13px] font-semibold text-fg-primary"
                                >
                                  {t('colListingTitle')}
                                </th>
                                <th
                                  scope="col"
                                  className="px-[12px] py-[10px] text-[13px] font-semibold text-fg-primary"
                                >
                                  {t('colCurrentPrice')}
                                </th>
                                <th
                                  scope="col"
                                  className="px-[12px] py-[10px] text-[13px] font-semibold text-fg-primary"
                                >
                                  {t('colOriginalPrice')}
                                </th>
                                <th
                                  scope="col"
                                  className="px-[12px] py-[10px] text-[13px] font-semibold text-fg-primary"
                                >
                                  {t('colAction')}
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {listedOffers.map((offer) => (
                                <tr
                                  key={offer.id}
                                  className="border-b-[1px] border-solid border-border-subtle last:border-b-0"
                                >
                                  <th
                                    scope="row"
                                    data-label={t('colMerchant')}
                                    className="overflow-hidden px-[12px] py-[10px] text-left align-middle font-normal max-[991.98px]:flex max-[991.98px]:items-center max-[991.98px]:justify-between max-[991.98px]:gap-[12px] max-[991.98px]:border-b-[1px] max-[991.98px]:border-solid max-[991.98px]:border-border-subtle max-[991.98px]:before:shrink-0 max-[991.98px]:before:text-[13px] max-[991.98px]:before:font-semibold max-[991.98px]:before:uppercase max-[991.98px]:before:content-[attr(data-label)] lg:overflow-visible"
                                  >
                                    <div className="flex items-center gap-[10px]">
                                      <MerchantAvatar
                                        name={
                                          offer.merchant?.name ||
                                          t('unknownShop')
                                        }
                                        platform={resolveInspectOfferPlatform(
                                          offer
                                        )}
                                        logoUrl={resolveInspectOfferMerchantLogoUrl(
                                          offer,
                                          merchant
                                        )}
                                        size="md"
                                      />
                                      <div className="min-w-0">
                                        <div className="font-semibold text-fg-primary">
                                          {offer.merchant?.name ? (
                                            <ContentText
                                              text={offer.merchant.name}
                                              locale={locale}
                                            />
                                          ) : (
                                            t('unknownShop')
                                          )}
                                        </div>
                                        <div className="mt-[4px]">
                                          <Badge
                                            variant="secondary"
                                            className="uppercase"
                                          >
                                            {resolveInspectOfferPlatform(offer)}
                                          </Badge>
                                        </div>
                                      </div>
                                    </div>
                                  </th>
                                  <td
                                    data-label={t('colListingTitle')}
                                    className="overflow-hidden px-[12px] py-[10px] align-middle text-[13px] break-words text-fg-secondary lg:overflow-visible"
                                    lang={contentLang(offer.title, locale)}
                                  >
                                    {offer.title}
                                  </td>
                                  <td
                                    data-label={t('colCurrentPrice')}
                                    className={`rate-tabular overflow-hidden px-[12px] py-[10px] align-middle font-bold lg:overflow-visible ${
                                      sanitizeInspectPriceVnd(
                                        offer.price_current,
                                        offer.currency ?? inspectCurrency
                                      ) > 0
                                        ? 'text-ink-danger'
                                        : 'text-fg-secondary'
                                    }`}
                                  >
                                    {formatInspectPriceVndOrDash(
                                      offer.price_current,
                                      locale,
                                      offer.currency ?? inspectCurrency
                                    )}
                                    {isInspectOfferBait(
                                      offer,
                                      implausibleOfferIds,
                                      plausibilityOffers,
                                      inspectOfferFloorVnd,
                                      offer.currency ?? inspectCurrency
                                    ) && (
                                      <div className="mt-[4px]">
                                        <Badge
                                          variant="warning"
                                          className="max-w-full text-left whitespace-normal"
                                          data-testid="inspect-offer-implausibly-low"
                                          title={t('implausiblyLowTitle')}
                                        >
                                          {t('implausiblyLowBadge')}
                                        </Badge>
                                      </div>
                                    )}
                                    {isOfferUnavailable(offer) && (
                                      <div className="mt-[4px]">
                                        <Badge
                                          variant="secondary"
                                          className="max-w-full text-left whitespace-normal"
                                          data-testid="inspect-offer-unavailable"
                                          title={tOffers(
                                            'offersUnavailableTitle'
                                          )}
                                        >
                                          {offer.availability === 'discontinued'
                                            ? tOffers('offersDiscontinuedBadge')
                                            : tOffers('offersUnavailableBadge')}
                                        </Badge>
                                      </div>
                                    )}
                                  </td>
                                  <td
                                    data-label={t('colOriginalPrice')}
                                    className={`rate-tabular overflow-hidden px-[12px] py-[10px] align-middle text-[13px] text-fg-secondary lg:overflow-visible ${
                                      sanitizeInspectOriginalPriceVnd(
                                        offer.price_original,
                                        offer.price_current,
                                        offer.currency ?? inspectCurrency
                                      ) > 0
                                        ? 'line-through'
                                        : ''
                                    }`}
                                  >
                                    {formatInspectPriceVndOrDash(
                                      sanitizeInspectOriginalPriceVnd(
                                        offer.price_original,
                                        offer.price_current,
                                        offer.currency ?? inspectCurrency
                                      ),
                                      locale,
                                      offer.currency ?? inspectCurrency
                                    )}
                                  </td>
                                  <td
                                    data-label={t('colAction')}
                                    className="overflow-hidden px-[12px] py-[10px] align-middle lg:overflow-visible"
                                  >
                                    {offer.merchant?.id && (
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        wrap
                                        className="min-h-[44px] motion-reduce:transition-none sm:min-h-9"
                                        asChild
                                      >
                                        <IntentLink
                                          href={`/merchants/${offer.merchant.id}`}
                                        >
                                          {t('auditShopBtn')}
                                        </IntentLink>
                                      </Button>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </TableContainer>
                      </Card>
                    )}
                </div>

                {/* Right 4 Columns: Merchant Dual Risk Profile & AI Review Taxonomy */}
                <div className="flex min-w-0 flex-col gap-[24px] lg:col-span-4">
                  {merchant && (
                    <Card className="p-[20px] shadow-xs sm:p-[24px]">
                      <div className="mb-[16px] flex items-center gap-[8px]">
                        <h3 className="m-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                          {t('merchantAuditSection')}
                        </h3>
                      </div>

                      <div className="mb-[16px] flex items-center gap-[12px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                        <MerchantAvatar
                          name={merchant.name || t('unknownShop')}
                          platform={merchant.platform || 'shopee'}
                          logoUrl={resolveInspectMerchantLogoUrl(merchant)}
                          size="md"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="mb-[4px] text-[17px] font-bold text-fg-primary">
                            <ContentText text={merchant.name} locale={locale} />
                          </div>
                          <div className="flex flex-wrap items-center gap-[8px] text-[13px] text-fg-secondary">
                            <Badge variant="default" className="uppercase">
                              {merchant.platform}
                            </Badge>
                            {merchant.is_official && (
                              <Badge variant="brand">
                                {t('officialStore')}
                              </Badge>
                            )}
                          </div>
                          {merchant.platform_shop_id && (
                            <div className="mt-[4px] truncate text-[12px] text-fg-secondary/80">
                              ID: {merchant.platform_shop_id}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="mb-[16px]">
                        <div className="mb-[4px] flex flex-wrap items-baseline justify-between gap-x-[8px] gap-y-[2px] text-[13px]">
                          <span className="text-fg-secondary">
                            {t('dosafeRiskLabel')}
                          </span>
                          {/* No DOSafe score: no number, not 0 (DOS/Rate#1465). */}
                          {dosafeDisplay == null ? (
                            <span className="text-fg-secondary">
                              {t('reviewRiskNoData')}
                            </span>
                          ) : (
                            <strong
                              className={`rate-tabular ${dosafeTailwind?.textClass ?? ''}`}
                            >
                              {t(
                                resolveInspectRiskLevelKey(dosafeDisplay.score)
                              )}{' '}
                              · {Number(dosafeDisplay.score).toFixed(0)}/100
                            </strong>
                          )}
                        </div>
                        {dosafeDisplay != null && (
                          <div
                            role="progressbar"
                            aria-label={t('dosafeRiskLabel')}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={Math.round(
                              Number(dosafeDisplay.score)
                            )}
                            className="h-[8px] w-full overflow-hidden rounded-[6px] bg-elevated"
                          >
                            <div
                              className={`h-full rounded-[6px] transition-[width] duration-200 motion-reduce:transition-none ${dosafeTailwind?.barClass ?? ''}`}
                              style={{
                                width: `${dosafeDisplay.widthPct}%`,
                              }}
                            />
                          </div>
                        )}
                      </div>

                      {pricingRisk != null && (
                        <div
                          className="mb-[16px]"
                          data-testid="inspect-pricing-risk"
                        >
                          <div className="mb-[4px] flex flex-wrap items-baseline justify-between gap-x-[8px] gap-y-[2px] text-[13px]">
                            <span className="text-fg-secondary">
                              {t('pricingRiskLabel')}
                            </span>
                            <strong
                              className={`rate-tabular ${pricingRiskTailwind?.textClass ?? ''}`}
                            >
                              {t(resolveInspectRiskLevelKey(pricingRisk.score))}{' '}
                              · {pricingRisk.score}/100
                            </strong>
                          </div>
                          <div
                            role="progressbar"
                            aria-label={t('pricingRiskLabel')}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={Math.round(pricingRisk.score)}
                            className="h-[8px] w-full overflow-hidden rounded-[6px] bg-elevated"
                          >
                            <div
                              className={`h-full rounded-[6px] transition-[width] duration-200 motion-reduce:transition-none ${pricingRiskTailwind?.barClass ?? ''}`}
                              style={{
                                width: `${Math.min(100, Math.max(4, pricingRisk.score))}%`,
                              }}
                            />
                          </div>
                          {pricingRiskReason && (
                            <div className="mt-[4px] text-[12px] text-fg-secondary">
                              {pricingRiskReason}
                            </div>
                          )}
                        </div>
                      )}

                      <div className="mb-[24px]">
                        <div className="mb-[4px] flex flex-wrap items-baseline justify-between gap-x-[8px] gap-y-[2px] text-[13px]">
                          <span className="text-fg-secondary">
                            {t('reviewRiskLabel')}
                          </span>
                          {/* No analysed reviews: no number (DOS/Rate#1258). */}
                          {reviewRiskDisplay == null ? (
                            <span className="text-fg-secondary">
                              {t('reviewRiskNoData')}
                            </span>
                          ) : (
                            <strong
                              className={`rate-tabular ${reviewRiskTailwind?.textClass ?? ''}`}
                            >
                              {t(
                                resolveInspectRiskLevelKey(
                                  reviewRiskDisplay.score
                                )
                              )}{' '}
                              · {reviewRiskDisplay.score}/100
                            </strong>
                          )}
                        </div>
                        {reviewRiskDisplay != null && (
                          <div
                            role="progressbar"
                            aria-label={t('reviewRiskLabel')}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={Math.round(
                              Number(reviewRiskDisplay.score)
                            )}
                            className="h-[8px] w-full overflow-hidden rounded-[6px] bg-elevated"
                          >
                            <div
                              className={`h-full rounded-[6px] transition-[width] duration-200 motion-reduce:transition-none ${reviewRiskTailwind?.barClass ?? ''}`}
                              style={{
                                width: `${reviewRiskDisplay.widthPct}%`,
                              }}
                            />
                          </div>
                        )}
                      </div>

                      <Button
                        variant="outline-primary"
                        size="default"
                        wrap
                        asChild
                        className="min-h-[44px] w-full motion-reduce:transition-none sm:min-h-10"
                      >
                        <IntentLink href={`/merchants/${merchant.id}`}>
                          <InspectIcon name="shieldCheck" aria-hidden="true" />
                          {t('viewMerchantProfileBtn')}
                        </IntentLink>
                      </Button>
                    </Card>
                  )}

                  {reviewTaxonomyDisplay && (
                    <Card
                      data-testid="inspect-review-taxonomy-card"
                      className={`p-[20px] shadow-xs sm:p-[24px]${
                        merchant
                          ? ' [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_320px]'
                          : ''
                      }`}
                    >
                      <div className="mb-[16px] flex items-center gap-[8px]">
                        <InspectIcon
                          name="shieldExclamation"
                          aria-hidden="true"
                          className="shrink-0 text-[20px] text-ink-primary"
                        />
                        <h3 className="m-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                          {t('reviewTaxonomySection')}
                        </h3>
                      </div>

                      {reviewTaxonomyDisplay.hasAnalyzedReviews ? (
                        <div className="flex flex-col gap-[12px] text-[13px]">
                          <div
                            role="img"
                            aria-label={t('reviewBarAria')}
                            className="flex h-[10px] w-full overflow-hidden rounded-[9999px] bg-elevated"
                          >
                            {reviewBarWidths.authenticPct > 0 && (
                              <div
                                className="h-full bg-ink-success"
                                style={{
                                  width: `${reviewBarWidths.authenticPct}%`,
                                }}
                              />
                            )}
                            {reviewBarWidths.suspiciousPct > 0 && (
                              <div
                                className="h-full bg-ink-warning"
                                style={{
                                  width: `${reviewBarWidths.suspiciousPct}%`,
                                }}
                              />
                            )}
                            {reviewBarWidths.fakePct > 0 && (
                              <div
                                className="h-full bg-ink-danger"
                                style={{
                                  width: `${reviewBarWidths.fakePct}%`,
                                }}
                              />
                            )}
                          </div>

                          <div className="flex flex-col gap-[8px]">
                            <div className="flex items-center justify-between gap-[8px]">
                              <span className="flex items-center gap-[8px] text-fg-secondary">
                                <span
                                  aria-hidden="true"
                                  className="h-[8px] w-[8px] shrink-0 rounded-[9999px] bg-ink-success"
                                />
                                <span>{t('authenticLabel')}</span>
                              </span>
                              <strong className="rate-tabular text-fg-primary">
                                {reviewTaxonomyDisplay.authenticPctText}
                              </strong>
                            </div>
                            <div className="flex items-center justify-between gap-[8px]">
                              <span className="flex items-center gap-[8px] text-fg-secondary">
                                <span
                                  aria-hidden="true"
                                  className="h-[8px] w-[8px] shrink-0 rounded-[9999px] bg-ink-warning"
                                />
                                <span>{t('coinSpamLabel')}</span>
                              </span>
                              <strong className="rate-tabular text-fg-primary">
                                {reviewTaxonomyDisplay.suspiciousPctText}
                              </strong>
                            </div>
                            <div className="flex items-center justify-between gap-[8px]">
                              <span className="flex items-center gap-[8px] text-fg-secondary">
                                <span
                                  aria-hidden="true"
                                  className="h-[8px] w-[8px] shrink-0 rounded-[9999px] bg-ink-danger"
                                />
                                <span>{t('seedingFakeLabel')}</span>
                              </span>
                              <strong className="rate-tabular text-fg-primary">
                                {reviewTaxonomyDisplay.fakePctText}
                              </strong>
                            </div>
                          </div>

                          {reviewTaxonomyDisplay.aiSummary && (
                            <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-fg-secondary">
                              <AnalyzerText
                                text={reviewTaxonomyDisplay.aiSummary}
                              />
                            </div>
                          )}

                          <div className="border-t-[1px] border-t-solid border-t-border-subtle pt-[10px] text-[12px] text-fg-secondary">
                            {t('reviewsCheckedFooter', {
                              count: reviewTaxonomyDisplay.totalAnalyzed,
                            })}
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-col gap-[10px] text-[13px]">
                          <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] text-fg-secondary">
                            {t('reviewRiskNoData')}
                          </div>
                          <div className="border-t-[1px] border-t-solid border-t-border-subtle pt-[10px] text-[12px] text-fg-secondary">
                            {t('reviewsCheckedFooter', { count: 0 })}
                          </div>
                        </div>
                      )}
                    </Card>
                  )}
                </div>
              </div>
            ) : (
              !loading && (
                <Card className="p-[32px] text-center shadow-xs sm:p-[48px]">
                  <h2 className="mt-[0px]! mb-[8px]! text-[22px]! leading-[1.25]! font-bold! text-fg-primary!">
                    {t('notFoundTitle')}
                  </h2>
                  <p className="mb-[24px]! text-[14px]! text-fg-secondary!">
                    {t('notFoundDesc')}
                  </p>
                  {result?.suggestions && result.suggestions.length > 0 && (
                    <div className="flex flex-wrap justify-center gap-[8px]">
                      {result.suggestions.map((item) => (
                        <Button
                          key={item.id}
                          variant="outline-primary"
                          size="sm"
                          wrap
                          className="min-h-[44px] motion-reduce:transition-none sm:min-h-9"
                          asChild
                        >
                          <IntentLink
                            href={
                              result.canonicalHrefs?.[item.id] ??
                              getMasterProductHref(item)
                            }
                          >
                            {formatInspectSuggestionLabel(
                              resolveInspectProductDisplayName(item, locale, {
                                categorySlug:
                                  getMasterProductCategorySlug(item),
                              }),
                              item.min_price,
                              locale,
                              resolveListingPriceCurrency({
                                categorySlug:
                                  getMasterProductCategorySlug(item),
                                metadata: item.metadata,
                              })
                            )}
                          </IntentLink>
                        </Button>
                      ))}
                    </div>
                  )}
                </Card>
              )
            )}
          </div>
        )}
        <div
          id={
            inspectMode === 'origin'
              ? 'inspect-panel-url'
              : 'inspect-panel-origin'
          }
          role="tabpanel"
          aria-labelledby={
            inspectMode === 'origin' ? 'inspect-tab-url' : 'inspect-tab-origin'
          }
          hidden
        />
      </div>
    </div>
  );
}
