'use client';

import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { IntentLink } from '@/components/elementary/IntentLink';
import StarRating from '@/components/elementary/StarRating';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import { getAiDealHuntCopy } from '@/lib/ai-deal-hunt-bridge';
import { isValidComboSlugToken } from '@/lib/combo-cart-links';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { formatListingPrice } from '@/lib/locale-format';
import { formatCitationFreshnessBadge } from './assistant-citation-freshness';
import {
  getAssistantActionCardCopy,
  resolveBuyOrWaitConfidenceBandLabel,
  resolveBuyOrWaitVerdictPresentation,
  type AssistantActionCardData,
  type AssistantBadgeTone,
  type AssistantBuyOrWaitData,
  type AssistantDealBadgeKind,
  type DetectedInspectableUrl,
  type InspectMiniAuditResult,
} from './assistant-action-cards';
import styles from './AssistantSidebar.module.css';

export interface AssistantActionCardProps {
  readonly data: AssistantActionCardData;
  readonly locale: string;
  readonly nowMs?: number;
  readonly compareSelected: boolean;
  readonly compareLimitAlert: boolean;
  readonly compareAriaLabel: string;
  readonly compareTitle: string;
  readonly compareVisibleLabel: string;
  readonly onCompareClick: () => void;
  readonly canWatchPrice: boolean;
  readonly watched: boolean;
  readonly watchPending: boolean;
  readonly watchExpanded?: boolean;
  readonly watchAriaLabel: string;
  readonly watchTitle: string;
  readonly watchVisibleLabel: string;
  readonly onWatchClick: () => void;
  readonly onNavigate?: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
  readonly canCheckBuyOrWait?: boolean;
  readonly buyOrWaitLoading?: boolean;
  readonly buyOrWaitError?: boolean;
  readonly buyOrWaitData?: AssistantBuyOrWaitData | null;
  readonly buyOrWaitWatched?: boolean;
  readonly buyOrWaitWatchError?: boolean;
  readonly onCheckBuyOrWait?: () => void;
  readonly onDismissBuyOrWait?: () => void;
  readonly onBuyOrWaitWatch?: (data: AssistantBuyOrWaitData) => void;
  readonly dealHuntHref?: string | null;
  readonly compareWithTrayHref?: string | null;
  readonly compareWithTrayLabel?: string | null;
  readonly optimizeComboHref?: string | null;
  readonly optimizeComboLabel?: string | null;
  readonly children?: ReactNode;
}

const MAX_DEAL_HUNT_HREF_LEN = 900;
const MAX_COMPARE_TRAY_HREF_LEN = 760;
const MAX_OPTIMIZE_COMBO_HREF_LEN = 760;
const MIN_OPTIMIZE_COMBO_ITEMS = 2;
const MAX_OPTIMIZE_COMBO_ITEMS = 5;

function sanitizeSafeDealHuntHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_DEAL_HUNT_HREF_LEN ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    raw.startsWith('//') ||
    raw.includes('\\') ||
    /\s/.test(raw) ||
    !raw.startsWith('/watchlist?')
  ) {
    return null;
  }
  return raw;
}

function sanitizeSafeCompareTrayHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_COMPARE_TRAY_HREF_LEN ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    raw.startsWith('//') ||
    raw.includes('\\') ||
    raw.includes('..') ||
    /\s/.test(raw) ||
    (!raw.startsWith('/compare/') && !raw.startsWith('/compare?'))
  ) {
    return null;
  }
  return raw;
}

function sanitizeSafeOptimizeComboHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_OPTIMIZE_COMBO_HREF_LEN ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw) ||
    raw.startsWith('//') ||
    raw.includes('\\') ||
    raw.includes('..') ||
    raw.includes('#') ||
    /\s/.test(raw) ||
    !raw.startsWith('/watchlist?items=')
  ) {
    return null;
  }
  const query = raw.slice('/watchlist?'.length);
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(query);
  } catch {
    return null;
  }
  if (Array.from(params.keys()).length !== 1) return null;
  const rawItems = params.get('items');
  if (!rawItems) return null;
  const parts = rawItems.split(',');
  const seenLower = new Set<string>();
  for (const part of parts) {
    if (!isValidComboSlugToken(part)) return null;
    const lower = part.toLowerCase();
    if (seenLower.has(lower)) return null;
    seenLower.add(lower);
  }
  if (
    seenLower.size < MIN_OPTIMIZE_COMBO_ITEMS ||
    seenLower.size > MAX_OPTIMIZE_COMBO_ITEMS
  ) {
    return null;
  }
  return raw;
}

function resolveDealBadgePresentation(
  kind: AssistantDealBadgeKind,
  locale: string
): { readonly label: string; readonly toneClass: string } {
  const copy = getAssistantActionCardCopy(locale);
  if (kind === 'genuine_all_time_low') {
    return {
      label: copy.genuineAllTimeLowBadge,
      toneClass: styles.actionToneGood ?? '',
    };
  }
  if (kind === 'best_market_deal') {
    return {
      label: copy.bestMarketDealBadge,
      toneClass: styles.actionToneGood ?? '',
    };
  }
  return {
    label: copy.fakeSaleBadge,
    toneClass: styles.actionToneBad ?? '',
  };
}

function resolveToneClass(tone: AssistantBadgeTone): string {
  switch (tone) {
    case 'good':
      return styles.actionToneGood ?? '';
    case 'warn':
      return styles.actionToneWarn ?? '';
    case 'bad':
      return styles.actionToneBad ?? '';
    case 'info':
      return styles.actionToneInfo ?? '';
    case 'unknown':
    default:
      return styles.actionToneNeutral ?? '';
  }
}

/**
 * Compact interactive citation action card for the Rate assistant sidebar.
 * Renders 5-star ratings strictly via StarRating / ExpertStarRating (never /10).
 */
export function AssistantActionCard({
  data,
  locale,
  nowMs,
  compareSelected,
  compareLimitAlert,
  compareAriaLabel,
  compareTitle,
  compareVisibleLabel,
  onCompareClick,
  canWatchPrice,
  watched,
  watchPending,
  watchExpanded,
  watchAriaLabel,
  watchTitle,
  watchVisibleLabel,
  onWatchClick,
  onNavigate,
  canCheckBuyOrWait = false,
  buyOrWaitLoading = false,
  buyOrWaitError = false,
  buyOrWaitData = null,
  buyOrWaitWatched = false,
  buyOrWaitWatchError = false,
  onCheckBuyOrWait,
  onDismissBuyOrWait,
  onBuyOrWaitWatch,
  dealHuntHref = null,
  compareWithTrayHref = null,
  compareWithTrayLabel = null,
  optimizeComboHref = null,
  optimizeComboLabel = null,
  children,
}: AssistantActionCardProps) {
  const copy = getAssistantActionCardCopy(locale);
  const dealHuntCopy = getAiDealHuntCopy(locale);
  const safeDealHuntHref = sanitizeSafeDealHuntHref(dealHuntHref);
  const safeCompareWithTrayHref =
    sanitizeSafeCompareTrayHref(compareWithTrayHref);
  const resolvedCompareWithTrayLabel =
    sanitizeInlineText(compareWithTrayLabel, 80, true) ||
    (locale.toLowerCase().startsWith('en')
      ? 'Compare with Tray'
      : 'So sánh với khay');
  const safeOptimizeComboHref =
    sanitizeSafeOptimizeComboHref(optimizeComboHref);
  const resolvedOptimizeComboLabel =
    sanitizeInlineText(optimizeComboLabel, 80, true) ||
    (locale.toLowerCase().startsWith('en')
      ? 'Optimize Combo Cart'
      : 'Tối ưu giỏ combo');
  const bowVerdict = buyOrWaitData
    ? resolveBuyOrWaitVerdictPresentation(buyOrWaitData, locale)
    : null;
  const bowBandLabel = buyOrWaitData
    ? resolveBuyOrWaitConfidenceBandLabel(buyOrWaitData.confidenceBand, locale)
    : null;
  const bowTargetPrice =
    buyOrWaitData &&
    !buyOrWaitData.insufficientData &&
    buyOrWaitData.currency === 'VND' &&
    buyOrWaitData.suggestedTargetPriceVnd !== null
      ? formatListingPrice(
          buyOrWaitData.suggestedTargetPriceVnd,
          'VND',
          locale,
          { categorySlug: data.categorySlug }
        )
      : null;
  const canBowWatchTarget = Boolean(
    buyOrWaitData &&
    !buyOrWaitData.insufficientData &&
    buyOrWaitData.currency === 'VND' &&
    buyOrWaitData.suggestedTargetPriceVnd !== null &&
    buyOrWaitData.suggestedTargetPriceVnd >= 10_000 &&
    onBuyOrWaitWatch
  );
  const showBowDealHunt = Boolean(
    buyOrWaitData &&
    !buyOrWaitData.insufficientData &&
    (buyOrWaitData.verdict === 'wait_for_drop' ||
      buyOrWaitData.verdict === 'avoid_inflated') &&
    safeDealHuntHref !== null
  );
  const freshnessBadge = formatCitationFreshnessBadge(
    data.observedAtIso,
    locale,
    nowMs
  );
  const dealBadge = data.dealBadge
    ? resolveDealBadgePresentation(data.dealBadge, locale)
    : null;
  const formattedPrice =
    data.lowestPriceVnd !== null
      ? formatListingPrice(data.lowestPriceVnd, data.currency, locale, {
          categorySlug: data.categorySlug,
        })
      : null;
  const hasMetaRow =
    data.buyerRating5 !== null ||
    data.expertScore10 !== null ||
    formattedPrice !== null;

  return (
    <div
      className={styles.citationItemRow}
      data-testid="assistant-citation-item"
      data-slug={data.slug}
    >
      <div className={styles.citationHeaderRow}>
        <IntentLink
          href={data.href}
          data-slot="link"
          className={styles.citationItemLink}
          onClick={onNavigate}
        >
          {data.name}
        </IntentLink>
        <div className={styles.actionBadgesRow}>
          {dealBadge ? (
            <span
              className={`${styles.actionStatusBadge} ${dealBadge.toneClass}`}
              data-testid="assistant-action-deal-badge"
              data-deal={data.dealBadge ?? undefined}
            >
              {dealBadge.label}
            </span>
          ) : null}
          {freshnessBadge ? (
            <time
              dateTime={freshnessBadge.iso}
              title={freshnessBadge.ariaLabel}
              aria-label={freshnessBadge.ariaLabel}
              data-testid="assistant-citation-freshness"
              className={styles.citationFreshnessBadge}
            >
              {freshnessBadge.label}
            </time>
          ) : null}
        </div>
      </div>

      {hasMetaRow ? (
        <div className={styles.actionMetaRow}>
          {data.buyerRating5 !== null ? (
            <StarRating
              value={data.buyerRating5}
              count={data.reviewCount}
              size="sm"
            />
          ) : null}
          {data.expertScore10 !== null ? (
            <ExpertStarRating
              score10={data.expertScore10}
              size="sm"
              isAutomatedBenchmark={data.isAutomatedBenchmark}
            />
          ) : null}
          {formattedPrice ? (
            <span
              className={styles.actionPrice}
              data-testid="assistant-action-price"
              aria-label={`${copy.lowestPriceLabel}: ${formattedPrice}`}
            >
              {formattedPrice}
            </span>
          ) : null}
        </div>
      ) : null}

      <div className={styles.citationChips} role="group" aria-label={data.name}>
        <button
          type="button"
          data-testid="assistant-citation-compare-btn"
          data-selected={compareSelected ? 'true' : 'false'}
          title={compareTitle}
          aria-label={compareAriaLabel}
          aria-pressed={compareSelected}
          className={`${styles.citationChip} ${
            compareLimitAlert
              ? styles.citationChipWarn
              : compareSelected
                ? styles.citationChipActive
                : ''
          }`}
          onClick={onCompareClick}
        >
          {compareVisibleLabel}
        </button>

        {canWatchPrice ? (
          <button
            type="button"
            data-testid="assistant-citation-watch-btn"
            data-watched={watched ? 'true' : 'false'}
            disabled={watchPending}
            aria-busy={watchPending ? 'true' : undefined}
            aria-expanded={watchExpanded}
            title={watchTitle}
            aria-label={watchAriaLabel}
            aria-pressed={watched}
            className={`${styles.citationChip} ${
              watched || watchExpanded ? styles.citationChipActive : ''
            }`}
            onClick={onWatchClick}
          >
            {watchVisibleLabel}
          </button>
        ) : null}

        <IntentLink
          href={data.inspectHref}
          data-slot="link"
          data-testid="assistant-citation-inspect-link"
          aria-label={`${copy.inspectLabel}: ${data.name}`}
          className={styles.citationChip}
          onClick={onNavigate}
        >
          {copy.inspectLabel}
        </IntentLink>

        {safeCompareWithTrayHref ? (
          <IntentLink
            href={safeCompareWithTrayHref}
            data-slot="link"
            data-testid="assistant-citation-compare-tray-link"
            aria-label={`${resolvedCompareWithTrayLabel}: ${data.name}`}
            className={styles.citationChip}
            onClick={onNavigate}
          >
            {resolvedCompareWithTrayLabel}
          </IntentLink>
        ) : null}

        {safeOptimizeComboHref ? (
          <IntentLink
            href={safeOptimizeComboHref}
            data-slot="link"
            data-testid="assistant-citation-optimize-combo-link"
            aria-label={`${resolvedOptimizeComboLabel}: ${data.name}`}
            className={styles.citationChip}
            onClick={onNavigate}
          >
            {resolvedOptimizeComboLabel}
          </IntentLink>
        ) : null}

        {canCheckBuyOrWait && !buyOrWaitData && onCheckBuyOrWait ? (
          <button
            type="button"
            data-testid="assistant-bow-trigger-btn"
            disabled={buyOrWaitLoading}
            aria-busy={buyOrWaitLoading ? 'true' : undefined}
            aria-label={`${copy.bowTriggerLabel}: ${data.name}`}
            className={styles.citationChip}
            onClick={onCheckBuyOrWait}
          >
            {buyOrWaitLoading ? copy.bowLoadingLabel : copy.bowTriggerLabel}
          </button>
        ) : null}
      </div>

      {buyOrWaitError && !buyOrWaitData ? (
        <p
          role="status"
          data-testid="assistant-bow-error"
          className={styles.urlAuditNote}
        >
          {copy.bowErrorLabel}
        </p>
      ) : null}

      {buyOrWaitData && bowVerdict && bowBandLabel ? (
        <section
          aria-label={copy.bowCardAriaLabel}
          data-testid="assistant-bow-card"
          data-verdict={
            buyOrWaitData.insufficientData
              ? 'insufficient_data'
              : buyOrWaitData.verdict
          }
          className={styles.urlAuditCard}
        >
          <div className={styles.urlAuditHeader}>
            <div className={styles.urlAuditTitleGroup}>
              <span
                className={`${styles.actionStatusBadge} ${resolveToneClass(bowVerdict.tone)}`}
                data-testid="assistant-bow-verdict"
              >
                {bowVerdict.label}
              </span>
              <span
                className={styles.urlAuditStat}
                data-testid="assistant-bow-confidence"
              >
                <span className={styles.urlAuditStatLabel}>
                  {copy.bowConfidenceLabel}:
                </span>{' '}
                <strong>
                  {buyOrWaitData.confidence}% ({bowBandLabel})
                </strong>
              </span>
            </div>
            {onDismissBuyOrWait ? (
              <button
                type="button"
                aria-label={copy.bowDismissAria}
                data-testid="assistant-bow-dismiss-btn"
                className={styles.urlAuditCloseBtn}
                onClick={onDismissBuyOrWait}
              >
                <span aria-hidden="true">✕</span>
              </button>
            ) : null}
          </div>

          {bowTargetPrice ? (
            <div className={styles.urlAuditStats}>
              <span
                className={styles.urlAuditStat}
                data-testid="assistant-bow-target-price"
              >
                <span className={styles.urlAuditStatLabel}>
                  {copy.bowTargetPriceLabel}:
                </span>{' '}
                <strong>{bowTargetPrice}</strong>
              </span>
            </div>
          ) : null}

          {buyOrWaitData.reasons.length > 0 ? (
            <p className={styles.urlAuditNote}>{buyOrWaitData.reasons[0]}</p>
          ) : null}

          {canBowWatchTarget || showBowDealHunt ? (
            <div className={styles.citationChips}>
              {canBowWatchTarget ? (
                <button
                  type="button"
                  data-testid="assistant-bow-watch-btn"
                  data-watched={buyOrWaitWatched ? 'true' : 'false'}
                  aria-pressed={buyOrWaitWatched}
                  aria-label={`${buyOrWaitWatched ? copy.bowWatchingLabel : copy.bowWatchBtnLabel}: ${data.name}`}
                  className={`${styles.citationChip} ${
                    buyOrWaitWatched ? styles.citationChipActive : ''
                  }`}
                  onClick={() => onBuyOrWaitWatch?.(buyOrWaitData)}
                >
                  {buyOrWaitWatched
                    ? copy.bowWatchingLabel
                    : copy.bowWatchBtnLabel}
                </button>
              ) : null}
              {showBowDealHunt && safeDealHuntHref ? (
                <IntentLink
                  href={safeDealHuntHref}
                  data-slot="link"
                  data-testid="assistant-bow-deal-hunt-link"
                  aria-label={`${dealHuntCopy.buttonAriaPrefix}: ${data.name}`}
                  className={styles.citationChip}
                  onClick={onNavigate}
                >
                  {dealHuntCopy.buttonShortLabel}
                </IntentLink>
              ) : null}
            </div>
          ) : null}

          {buyOrWaitWatchError ? (
            <p
              role="alert"
              data-testid="assistant-bow-watch-error"
              className={styles.urlAuditNote}
            >
              {copy.bowWatchFailedLabel}
            </p>
          ) : null}
        </section>
      ) : null}

      {children}
    </div>
  );
}

export interface AssistantUrlAuditPanelProps {
  readonly detected: DetectedInspectableUrl;
  readonly locale: string;
  readonly nowMs?: number;
  readonly loading: boolean;
  readonly error: boolean;
  readonly result: InspectMiniAuditResult | null;
  readonly onRunAudit: () => void;
  readonly onDismiss: () => void;
  readonly onNavigate?: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
}

/**
 * 1-click live URL audit chip and inline mini-audit summary card rendered
 * above the chat composer when a supported 22-platform HTTPS URL is pasted.
 */
export function AssistantUrlAuditPanel({
  detected,
  locale,
  nowMs,
  loading,
  error,
  result,
  onRunAudit,
  onDismiss,
  onNavigate,
}: AssistantUrlAuditPanelProps) {
  const copy = getAssistantActionCardCopy(locale);
  const freshnessBadge = result?.observedAtIso
    ? formatCitationFreshnessBadge(result.observedAtIso, locale, nowMs)
    : null;
  const formattedObservedPrice =
    result && result.observedPrice !== null
      ? formatListingPrice(result.observedPrice, result.currency, locale)
      : null;
  const formattedMarketFloorPrice =
    result && result.observedPrice === null && result.marketMinPrice !== null
      ? formatListingPrice(result.marketMinPrice, result.currency, locale)
      : null;
  const formattedMedianPrice =
    result && result.marketMedianPrice !== null
      ? formatListingPrice(result.marketMedianPrice, result.currency, locale)
      : null;

  return (
    <div className={styles.urlAuditWrap}>
      {!result && !error ? (
        <button
          type="button"
          data-testid="assistant-url-audit-chip"
          disabled={loading}
          aria-busy={loading ? 'true' : undefined}
          className={styles.urlAuditChip}
          onClick={onRunAudit}
        >
          <span>
            {loading
              ? copy.urlAuditLoadingLabel
              : `${copy.urlAuditChipLabel}: ${detected.displayName}`}
          </span>
        </button>
      ) : null}

      {error ? (
        <div
          role="status"
          data-testid="assistant-url-audit-error"
          className={styles.urlAuditCard}
        >
          <div className={styles.urlAuditHeader}>
            <span className={styles.urlAuditTitle}>{copy.urlAuditTitle}</span>
            <button
              type="button"
              aria-label={copy.urlAuditDismissAria}
              className={styles.urlAuditCloseBtn}
              onClick={onDismiss}
            >
              <span aria-hidden="true">✕</span>
            </button>
          </div>
          <p className={styles.urlAuditNote}>{copy.urlAuditErrorLabel}</p>
          <IntentLink
            href={detected.inspectHref}
            data-slot="link"
            data-testid="assistant-url-audit-full-link"
            className={styles.urlAuditFullLink}
            onClick={onNavigate}
          >
            {copy.urlAuditOpenFullLabel}
          </IntentLink>
        </div>
      ) : null}

      {result ? (
        <section
          aria-label={copy.auditCardAriaLabel}
          data-testid="assistant-url-audit-card"
          data-verdict={result.verdict}
          className={styles.urlAuditCard}
        >
          <div className={styles.urlAuditHeader}>
            <div className={styles.urlAuditTitleGroup}>
              <span className={styles.urlAuditTitle}>
                {result.platformDisplayName ?? copy.urlAuditTitle}
              </span>
              <span
                className={`${styles.actionStatusBadge} ${resolveToneClass(result.verdictTone)}`}
                data-testid="assistant-url-audit-verdict"
              >
                {result.verdictLabel}
              </span>
            </div>
            <button
              type="button"
              aria-label={copy.urlAuditDismissAria}
              className={styles.urlAuditCloseBtn}
              onClick={onDismiss}
            >
              <span aria-hidden="true">✕</span>
            </button>
          </div>

          {result.matched ? (
            <>
              <div className={styles.urlAuditItemTitle}>
                {result.productHref ? (
                  <IntentLink
                    href={result.productHref}
                    data-slot="link"
                    className={styles.citationItemLink}
                    onClick={onNavigate}
                  >
                    {result.title}
                  </IntentLink>
                ) : (
                  <span>{result.title}</span>
                )}
              </div>

              {result.buyerRating5 !== null || result.expertScore10 !== null ? (
                <div className={styles.actionMetaRow}>
                  {result.buyerRating5 !== null ? (
                    <StarRating
                      value={result.buyerRating5}
                      count={result.reviewCount}
                      size="sm"
                    />
                  ) : null}
                  {result.expertScore10 !== null ? (
                    <ExpertStarRating
                      score10={result.expertScore10}
                      size="sm"
                      isAutomatedBenchmark={result.isAutomatedBenchmark}
                    />
                  ) : null}
                </div>
              ) : null}

              <div className={styles.urlAuditStats}>
                {formattedObservedPrice ? (
                  <span className={styles.urlAuditStat}>
                    <span className={styles.urlAuditStatLabel}>
                      {copy.urlAuditPriceLabel}:
                    </span>{' '}
                    <strong>{formattedObservedPrice}</strong>
                  </span>
                ) : null}
                {formattedMarketFloorPrice ? (
                  <span className={styles.urlAuditStat}>
                    <span className={styles.urlAuditStatLabel}>
                      {copy.urlAuditMarketFloorLabel}:
                    </span>{' '}
                    <strong>{formattedMarketFloorPrice}</strong>
                  </span>
                ) : null}
                {formattedMedianPrice ? (
                  <span className={styles.urlAuditStat}>
                    <span className={styles.urlAuditStatLabel}>
                      {copy.urlAuditMarketMedianLabel}:
                    </span>{' '}
                    <strong>{formattedMedianPrice}</strong>
                  </span>
                ) : null}
                <span className={styles.urlAuditStat}>
                  <span className={styles.urlAuditStatLabel}>
                    {copy.urlAuditMerchantTrustLabel}:
                  </span>{' '}
                  <span
                    className={`${styles.actionStatusBadge} ${resolveToneClass(result.merchantRiskTone)}`}
                  >
                    {result.merchantTrustScore !== null
                      ? `${result.merchantTrustScore}/100 · ${result.merchantRiskLabel}`
                      : result.merchantRiskLabel}
                  </span>
                </span>
              </div>

              {freshnessBadge ? (
                <time
                  dateTime={freshnessBadge.iso}
                  title={freshnessBadge.ariaLabel}
                  aria-label={freshnessBadge.ariaLabel}
                  className={styles.citationFreshnessBadge}
                >
                  {freshnessBadge.label}
                </time>
              ) : null}
            </>
          ) : (
            <p className={styles.urlAuditNote}>{copy.urlAuditNoMatchLabel}</p>
          )}

          <IntentLink
            href={result.inspectHref}
            data-slot="link"
            data-testid="assistant-url-audit-full-link"
            className={styles.urlAuditFullLink}
            onClick={onNavigate}
          >
            {copy.urlAuditOpenFullLabel}
          </IntentLink>
        </section>
      ) : null}
    </div>
  );
}
