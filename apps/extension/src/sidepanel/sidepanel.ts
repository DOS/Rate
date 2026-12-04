import type {
  CanonicalCategorySlug,
  ExtensionLookupData,
  ExtensionSettings,
  ExtractedPageProductSignal,
  PinnedPriceAlert,
} from '../types.js';
import {
  DEFAULT_API_BASE_URL,
  escapeSafeExternalHref,
  formatSafeExtensionPrice,
  formatSafeExtensionVnd,
  formatSafeNumber,
  isNonRetailEntity,
  isPinExcludedEntity,
  normalizeAllowedApiBaseUrl,
  resolveLookupPriceCurrency,
  resolveSafeApiRelativeUrl,
  sanitizeVerdictClassSuffix,
} from '../security-guards.js';
import {
  encodeSurrogateSafeUriComponent,
  sliceCodePoints,
  stripLoneSurrogates,
} from '../surrogate-safe.js';
import {
  applyDocumentMessages,
  contentLangAttr,
  contentTextHtml,
  resolveExtensionMasterDisplayName,
  t,
  tHtml,
  type MessageKey,
} from '../i18n.js';
import {
  applyLivePricesToPinnedAlerts,
  buildSvgSparkline,
  classifyLookupFailure,
  computeDefaultAlertTargetVnd,
  escapeHtml,
  extractLivePricesFromWatchlistResponse,
  isLookupWithoutProduct,
  merchantTrustColor,
  officialBadgeHtml,
  PINNED_ALERTS_STORAGE_KEY,
  removePinnedAlertBySlug,
  renderActionRowsHtml,
  renderLookupErrorHtml,
  renderNotFoundHtml,
  renderOffersCardHtml,
  renderPinAlertButtonHtml,
  renderPinnedAlertsCardHtml,
  renderReviewCardHtml,
  renderVariantPickerHtml,
  resolveLookupBestPriceVnd,
  resolvePinEligibleProductSlug,
  sanitizePinnedAlerts,
  togglePinnedAlert,
  type PanelActionLink,
  riskScoreText,
  trustText,
} from './panel-view.js';
import { verdictTexts } from '../verdict-display.js';

/** Cancels an unread Response stream so aborted/non-OK fetches do not leak sockets. */
function releaseResponseBody(
  res: { body?: { cancel?: () => unknown } | null } | null | undefined
): void {
  try {
    const result = res?.body?.cancel?.();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Ignore stream cleanup failures on unread responses.
  }
}

function formatPrice(
  val: number | null | undefined,
  currency: string | null | undefined,
  locale = t('langCode')
): string {
  return formatSafeExtensionPrice(val, {
    currency,
    fallbackText: t('notAvailable'),
    locale,
  });
}

function resolveStandingScore5(entry: {
  score5?: number | null;
  score10?: number | null;
}): number {
  if (
    typeof entry.score5 === 'number' &&
    Number.isFinite(entry.score5) &&
    entry.score5 > 0
  ) {
    return Math.min(5, Math.max(0, entry.score5));
  }
  if (
    typeof entry.score10 === 'number' &&
    Number.isFinite(entry.score10) &&
    entry.score10 > 0
  ) {
    return Math.min(5, Math.max(0, entry.score10 / 2));
  }
  return 0;
}

function cleanUrlSegment(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(raw).trim();
  if (!cleaned) return '';
  return sliceCodePoints(cleaned, maxCodePoints).trim();
}

interface DealRadarFeedItem {
  id: string;
  verdict: string;
  verdictBadgeVi: string;
  productSlug: string;
  productName: string;
  categorySlug: string;
  productHref: string;
  platform: string;
  merchantName: string;
  offerUrl: string;
  currency?: string;
  priceCurrent: number;
  priceOriginal: number | null;
  savingsVsMedianVnd: number;
  savingsVsMedianPct: number;
  fakeMarkupPct: number;
  explanationVi: string;
}

interface PriceSpreadFeedItem {
  id: string;
  productSlug: string;
  productName: string;
  categorySlug?: string;
  productHref: string;
  currency?: string;
  minPrice: number;
  maxPrice: number;
  spreadVnd: number;
  spreadPct: number;
  cheapestPlatform: string;
  cheapestOfferUrl: string;
  priciestPlatform: string;
}

async function fetchAndRenderDealRadar(
  settings: ExtensionSettings,
  categorySlug?: string
): Promise<void> {
  const slot = document.getElementById('deal-radar-slot');
  if (!slot) return;
  const generationAtStart = panelLoadGeneration;
  slot.innerHTML = '';

  try {
    const safeCategory = cleanUrlSegment(categorySlug, 120);
    const catParam = safeCategory
      ? `&category=${encodeSurrogateSafeUriComponent(safeCategory)}`
      : '';
    const res = await fetch(
      `${settings.apiBaseUrl}/api/v1/rate/deals?limit=4${catParam}`,
      { redirect: 'error', signal: AbortSignal.timeout(8_000) }
    );
    if (!res.ok) {
      releaseResponseBody(res);
      return;
    }
    const json = (await res.json()) as {
      ok?: boolean;
      data?: {
        genuineDeals?: DealRadarFeedItem[];
        fakeSaleTraps?: DealRadarFeedItem[];
        priceSpreadLeaders?: PriceSpreadFeedItem[];
      };
    };
    if (generationAtStart !== panelLoadGeneration) return;
    if (!json || json.ok === false) return;
    const deals = (
      Array.isArray(json.data?.genuineDeals) ? json.data.genuineDeals : []
    ).filter((d): d is DealRadarFeedItem =>
      Boolean(d && typeof d === 'object')
    );
    const traps = (
      Array.isArray(json.data?.fakeSaleTraps) ? json.data.fakeSaleTraps : []
    ).filter((d): d is DealRadarFeedItem =>
      Boolean(d && typeof d === 'object')
    );
    const spreads = (
      Array.isArray(json.data?.priceSpreadLeaders)
        ? json.data.priceSpreadLeaders
        : []
    ).filter((s): s is PriceSpreadFeedItem =>
      Boolean(s && typeof s === 'object')
    );
    if (deals.length === 0 && traps.length === 0 && spreads.length === 0)
      return;

    const uiLocale = t('langCode');
    const resolveRadarCurrency = (item: {
      currency?: string;
      categorySlug?: string;
    }) =>
      typeof item.currency === 'string' && item.currency.trim()
        ? item.currency
        : item.categorySlug === 'bank-savings'
          ? 'PCT'
          : 'VND';
    const sections: string[] = [];
    if (deals.length > 0) {
      sections.push(`
        <div class="card-title"><span aria-hidden="true">🔥 </span>${escapeHtml(t('radarDealsTitle'))}</div>
        ${deals
          .slice(0, 4)
          .map((d) => {
            const itemCurrency = resolveRadarCurrency(d);
            return `
            <div class="offer-item">
              <div>
                <div class="offer-shop">
                  <a href="${resolveSafeApiRelativeUrl(settings.apiBaseUrl, d.productHref)}" target="_blank" rel="noopener noreferrer" style="color:#f3f4f6;text-decoration:none;">
                    ${contentTextHtml(stripLoneSurrogates(String(d.productName ?? '')))}
                  </a>
                </div>
                <div class="offer-meta">
                  ${escapeHtml(String(d.platform ?? '').toUpperCase())} (${contentTextHtml(stripLoneSurrogates(String(d.merchantName ?? '')))}) - ${escapeHtml(t('radarSavings', [formatPrice(d.savingsVsMedianVnd, itemCurrency, uiLocale), formatSafeNumber(d.savingsVsMedianPct, { min: 0, max: 100 }, uiLocale)]))}
                </div>
              </div>
              <a href="${escapeSafeExternalHref(d.offerUrl)}" target="_blank" rel="noopener noreferrer" class="offer-price" style="text-decoration:none;color:#34d399;">
                ${formatPrice(d.priceCurrent, itemCurrency, uiLocale)}
              </a>
            </div>
          `;
          })
          .join('')}
      `);
    }
    if (spreads.length > 0) {
      sections.push(`
        <div class="card-title" style="color:#60a5fa;"><span aria-hidden="true">📊 </span>${escapeHtml(t('radarSpreadTitle'))}</div>
        ${spreads
          .slice(0, 2)
          .map((s) => {
            const itemCurrency = resolveRadarCurrency(s);
            return `
            <div class="offer-item">
              <div>
                <div class="offer-shop">${contentTextHtml(stripLoneSurrogates(String(s.productName ?? '')))}</div>
                <div class="offer-meta" style="color:#93c5fd;">
                  ${escapeHtml(t('radarSpreadVersus', [String(s.cheapestPlatform ?? '').toUpperCase(), formatPrice(s.minPrice, itemCurrency, uiLocale), String(s.priciestPlatform ?? '').toUpperCase(), formatPrice(s.maxPrice, itemCurrency, uiLocale)]))}
                </div>
              </div>
              <a href="${escapeSafeExternalHref(s.cheapestOfferUrl)}" target="_blank" rel="noopener noreferrer" class="offer-price" style="text-decoration:none;color:#60a5fa;">
                ${escapeHtml(t('radarSpreadAmount', [formatPrice(s.spreadVnd, itemCurrency, uiLocale)]))}
              </a>
            </div>
          `;
          })
          .join('')}
      `);
    }
    if (traps.length > 0) {
      sections.push(`
        <div class="card-title" style="color:#f87171;"><span aria-hidden="true">⚠️ </span>${escapeHtml(t('radarTrapsTitle'))}</div>
        ${traps
          .slice(0, 2)
          .map((trap) => {
            const itemCurrency = resolveRadarCurrency(trap);
            return `
            <div class="offer-item">
              <div>
                <div class="offer-shop">${contentTextHtml(stripLoneSurrogates(String(trap.productName ?? '')))}</div>
                <div class="offer-meta" style="color:#fca5a5;">
                  ${escapeHtml(String(trap.platform ?? '').toUpperCase())} - ${escapeHtml(t('radarTrapMarkup', [formatSafeNumber(trap.fakeMarkupPct, { min: 0, max: 10000 }, uiLocale), formatPrice(trap.priceOriginal, itemCurrency, uiLocale)]))}
                </div>
              </div>
              <span class="offer-price" style="color:#f87171;">${formatPrice(trap.priceCurrent, itemCurrency, uiLocale)}</span>
            </div>
          `;
          })
          .join('')}
      `);
    }

    slot.innerHTML = `
      <div class="card">
        ${sections
          .map((section, idx) =>
            idx === 0
              ? `<div>${section}</div>`
              : `<div style="margin-top:10px;padding-top:8px;border-top:1px solid #2a2f3a;">${section}</div>`
          )
          .join('')}
      </div>
    `;
  } catch {
    // Non-blocking radar feed
  }
}

interface MerchantTrustFeedItem {
  id: string;
  platform: string;
  name: string;
  slug: string | null;
  is_official: boolean;
  /** Null when no DOSafe score is known (DOS/Rate#1465). */
  dosafe_risk_score: number | null;
  /** Null when the store has no analysed review (DOS/Rate#1258). */
  review_risk_score: number | null;
  /** Null for a store with neither a DOSafe score nor analysed reviews (DOS/Rate#1484). */
  risk_score: number | null;
  trust_score: number | null;
  product_count: number;
}

async function fetchAndRenderMerchantTrustDirectory(
  settings: ExtensionSettings,
  platform?: string
): Promise<void> {
  const slot = document.getElementById('merchant-trust-slot');
  if (!slot) return;
  const generationAtStart = panelLoadGeneration;
  slot.innerHTML = '';

  try {
    const res = await fetch(
      `${settings.apiBaseUrl}/api/v1/rate/merchants?sort=trust_desc&limit=18`,
      { redirect: 'error', signal: AbortSignal.timeout(8_000) }
    );
    if (!res.ok) {
      releaseResponseBody(res);
      return;
    }
    const json = (await res.json()) as {
      ok?: boolean;
      data?: MerchantTrustFeedItem[];
    };
    if (generationAtStart !== panelLoadGeneration) return;
    if (!json || json.ok === false) return;
    const allMerchants = (Array.isArray(json.data) ? json.data : []).filter(
      (m): m is MerchantTrustFeedItem => Boolean(m && typeof m === 'object')
    );
    if (allMerchants.length === 0) return;

    const sorted = [...allMerchants].sort((a, b) => {
      if (platform) {
        const aMatch =
          String(a.platform ?? '').toLowerCase() === platform.toLowerCase()
            ? 1
            : 0;
        const bMatch =
          String(b.platform ?? '').toLowerCase() === platform.toLowerCase()
            ? 1
            : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
      }
      // A store with no trust score sorts last (DOS/Rate#1484).
      return (
        (b.trust_score ?? -1) - (a.trust_score ?? -1) ||
        (Number(b.product_count) || 0) - (Number(a.product_count) || 0)
      );
    });

    const uiLocale = t('langCode');
    slot.innerHTML = `
      <div class="card">
        <div class="card-title"><span aria-hidden="true">🛡️ </span>${escapeHtml(t('merchantDirTitle', [formatSafeNumber(allMerchants.length, { min: 0 }, uiLocale)]))}</div>
        ${sorted
          .slice(0, 5)
          .map((m) => {
            const merchantSegment =
              cleanUrlSegment(m.slug, 200) || cleanUrlSegment(m.id, 200);
            const detailHref = resolveSafeApiRelativeUrl(
              settings.apiBaseUrl,
              merchantSegment
                ? `/merchants/${encodeSurrogateSafeUriComponent(merchantSegment)}`
                : '/merchants',
              '/merchants'
            );
            const trustColor =
              m.trust_score == null || !Number.isFinite(m.trust_score)
                ? '#9ca3af'
                : merchantTrustColor(m);
            return `
              <div class="offer-item">
                <div>
                  <div class="offer-shop">
                    <a href="${detailHref}" target="_blank" rel="noopener noreferrer" style="color:#f3f4f6;text-decoration:none;">
                      ${contentTextHtml(stripLoneSurrogates(String(m.name ?? '')))}
                    </a>
                    ${m.is_official ? officialBadgeHtml() : ''}
                  </div>
                  <div class="offer-meta">
                    ${escapeHtml(String(m.platform ?? '').toUpperCase())} (${escapeHtml(t('merchantProductCount', [formatSafeNumber(m.product_count, { min: 0 }, uiLocale)]))}) - ${escapeHtml(t('merchantScamRisk', [riskScoreText(m.dosafe_risk_score)]))} | ${escapeHtml(t('merchantReviewRisk', [riskScoreText(m.review_risk_score)]))}
                  </div>
                </div>
                <a href="${detailHref}" target="_blank" rel="noopener noreferrer" class="offer-price" style="text-decoration:none;color:${trustColor};">
                  ${escapeHtml(trustText(m.trust_score))}
                </a>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  } catch {
    // Non-blocking merchant trust directory
  }
}

let currentPinnedAlerts: PinnedPriceAlert[] = [];
let lastConfirmedPinnedAlerts: PinnedPriceAlert[] = [];
let pinnedAlertsHydrated = false;
let pinnedAlertsMutationSeq = 0;
let pinnedAlertsSaveInFlight = 0;
let pinnedAlertsHydrationPromise: Promise<void> = Promise.resolve();
let pinnedAlertsSaveChain: Promise<void> = Promise.resolve();
let pinnedLivePriceCache = new Map<string, number | null>();
let pinnedLiveRefreshSeq = 0;
let lastWatchlistRefreshKey = '';
let lastWatchlistRefreshAt = 0;
const WATCHLIST_REFRESH_COOLDOWN_MS = 5_000;
const WATCHLIST_BATCH_LIMIT = 20;
let currentRenderedSignal: ExtractedPageProductSignal | null = null;
let currentRenderedLookup: ExtensionLookupData | null = null;
let currentRenderedSettings: ExtensionSettings = {
  apiBaseUrl: DEFAULT_API_BASE_URL,
  crowdContributeOptIn: false,
  checkoutGuardEnabled: true,
};

function arePinnedAlertListsEqual(
  a: readonly PinnedPriceAlert[],
  b: readonly PinnedPriceAlert[]
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.slug !== right.slug ||
      left.productName !== right.productName ||
      left.categorySlug !== right.categorySlug ||
      left.targetPriceVnd !== right.targetPriceVnd ||
      left.bestPriceAtPinVnd !== right.bestPriceAtPinVnd ||
      left.pinnedAt !== right.pinnedAt ||
      left.currentPriceVnd !== right.currentPriceVnd
    ) {
      return false;
    }
  }
  return true;
}

function syncPinToggleButtonElement(
  btn: HTMLButtonElement,
  pinSlug: string,
  defaultTargetVnd: number | null
): void {
  const existing =
    currentPinnedAlerts.find(
      (a) => a.slug.toLowerCase() === pinSlug.toLowerCase()
    ) ?? null;
  const displayTarget = existing?.targetPriceVnd ?? defaultTargetVnd;
  if (displayTarget === null) return;
  const uiLocale = t('langCode');
  const formattedTarget = formatSafeExtensionVnd(
    displayTarget,
    t('notAvailable'),
    uiLocale
  );
  const isPinned = existing !== null;
  const label = isPinned
    ? t('unpinAlertBtn', [formattedTarget])
    : t('pinAlertBtn', [formattedTarget]);
  btn.className = `btn-pin-alert${isPinned ? ' active' : ''}`;
  if (typeof btn.setAttribute === 'function') {
    btn.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
  }
  btn.innerHTML = `<span aria-hidden="true">📌 </span>${escapeHtml(label)}`;
}

function refreshActivePinButtonInRoot(): void {
  const root = document.getElementById('panel-root');
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const lookup = currentRenderedLookup;
  if (!lookup || isLookupWithoutProduct(lookup)) return;
  const rawSlug = resolvePinEligibleProductSlug(lookup);
  if (!rawSlug) return;
  const liveBest = resolveLookupBestPriceVnd(lookup, currentRenderedSignal);
  const defaultTargetVnd = computeDefaultAlertTargetVnd(liveBest);
  root
    .querySelectorAll<HTMLButtonElement>('[data-pin-alert-toggle="true"]')
    .forEach((btn) => {
      syncPinToggleButtonElement(btn, rawSlug, defaultTargetVnd);
    });
}

function mutatePinnedAlerts(
  applyFn: (base: PinnedPriceAlert[]) => PinnedPriceAlert[],
  options: { skipStorageIfUnchanged?: boolean } = {}
): Promise<void> {
  const prevAlerts = currentPinnedAlerts;
  const optimisticNext = applyFn(prevAlerts);
  if (
    options.skipStorageIfUnchanged &&
    arePinnedAlertListsEqual(prevAlerts, optimisticNext)
  ) {
    return pinnedAlertsSaveChain;
  }
  pinnedAlertsMutationSeq += 1;
  pinnedAlertsSaveInFlight += 1;
  currentPinnedAlerts = optimisticNext;
  renderPinnedAlertsSlot();
  refreshActivePinButtonInRoot();

  const runWrite = async (): Promise<void> => {
    try {
      if (!pinnedAlertsHydrated) {
        await pinnedAlertsHydrationPromise;
      }
      const nextAlerts = applyFn(lastConfirmedPinnedAlerts);
      if (
        options.skipStorageIfUnchanged &&
        arePinnedAlertListsEqual(lastConfirmedPinnedAlerts, nextAlerts)
      ) {
        currentPinnedAlerts = lastConfirmedPinnedAlerts;
        return;
      }
      if (
        typeof chrome !== 'undefined' &&
        typeof chrome.storage?.local?.set === 'function'
      ) {
        await chrome.storage.local.set({
          [PINNED_ALERTS_STORAGE_KEY]: nextAlerts,
        });
      }
      lastConfirmedPinnedAlerts = nextAlerts;
      currentPinnedAlerts = nextAlerts;
    } catch {
      // Reconciled against lastConfirmedPinnedAlerts in finally once in-flight saves settle.
    } finally {
      pinnedAlertsSaveInFlight = Math.max(0, pinnedAlertsSaveInFlight - 1);
      if (pinnedAlertsSaveInFlight === 0) {
        currentPinnedAlerts = lastConfirmedPinnedAlerts;
        renderPinnedAlertsSlot();
        refreshActivePinButtonInRoot();
      }
    }
  };
  pinnedAlertsSaveChain = pinnedAlertsSaveChain.then(runWrite, runWrite);
  return pinnedAlertsSaveChain;
}

function syncPinnedAlertsFromCurrentLookup(): void {
  const lookup = currentRenderedLookup;
  if (!lookup || isLookupWithoutProduct(lookup)) return;
  const activeSlug = resolvePinEligibleProductSlug(lookup);
  if (!activeSlug) return;
  const liveBest = resolveLookupBestPriceVnd(lookup, currentRenderedSignal);
  const key = activeSlug.toLowerCase();
  pinnedLivePriceCache.set(key, liveBest);
  if (!pinnedAlertsHydrated || currentPinnedAlerts.length === 0) return;
  const singleUpdate = new Map<string, number | null>([[key, liveBest]]);
  void mutatePinnedAlerts(
    (base) => applyLivePricesToPinnedAlerts(base, singleUpdate).alerts,
    { skipStorageIfUnchanged: true }
  );
}

async function refreshPinnedAlertsLivePrices(
  options: { force?: boolean } = {}
): Promise<void> {
  if (
    typeof fetch !== 'function' ||
    !pinnedAlertsHydrated ||
    currentPinnedAlerts.length === 0
  ) {
    return;
  }
  const activeSlugLower =
    currentRenderedLookup && !isLookupWithoutProduct(currentRenderedLookup)
      ? resolvePinEligibleProductSlug(currentRenderedLookup).toLowerCase()
      : '';
  const hasFreshActiveLookup =
    activeSlugLower !== '' && pinnedLivePriceCache.has(activeSlugLower);
  const candidateSlugs: string[] = [];
  const seenLower = new Set<string>();
  for (const alert of currentPinnedAlerts) {
    if (
      isPinExcludedEntity({ categorySlug: alert.categorySlug }) ||
      alert.categorySlug === 'bank-savings'
    ) {
      continue;
    }
    const lower = alert.slug.toLowerCase();
    if (seenLower.has(lower)) continue;
    if (hasFreshActiveLookup && lower === activeSlugLower) continue;
    seenLower.add(lower);
    candidateSlugs.push(alert.slug);
  }
  if (candidateSlugs.length === 0) return;

  const apiBaseAtStart = currentRenderedSettings.apiBaseUrl;
  const refreshKey = `${apiBaseAtStart}|${candidateSlugs
    .map((s) => s.toLowerCase())
    .sort()
    .join(',')}`;
  const now = Date.now();
  if (
    !options.force &&
    refreshKey === lastWatchlistRefreshKey &&
    now - lastWatchlistRefreshAt < WATCHLIST_REFRESH_COOLDOWN_MS
  ) {
    return;
  }
  lastWatchlistRefreshKey = refreshKey;
  lastWatchlistRefreshAt = now;
  const refreshSeq = ++pinnedLiveRefreshSeq;

  const chunks: string[][] = [];
  for (let i = 0; i < candidateSlugs.length; i += WATCHLIST_BATCH_LIMIT) {
    chunks.push(candidateSlugs.slice(i, i + WATCHLIST_BATCH_LIMIT));
  }

  try {
    const signal =
      typeof AbortSignal !== 'undefined' &&
      typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(8_000)
        : undefined;
    const batchUpdates = new Map<string, number | null>();
    await Promise.all(
      chunks.map(async (chunk) => {
        const query = chunk
          .map((s) => encodeSurrogateSafeUriComponent(s, 200))
          .join(',');
        const res = await fetch(
          `${apiBaseAtStart}/api/v1/rate/watchlist?slugs=${query}`,
          signal ? { redirect: 'error', signal } : { redirect: 'error' }
        );
        if (!res.ok) {
          releaseResponseBody(res);
          return;
        }
        const json: unknown = await res.json();
        const extracted = extractLivePricesFromWatchlistResponse(json);
        for (const [slugLower, price] of extracted) {
          batchUpdates.set(slugLower, price);
        }
      })
    );
    if (
      refreshSeq !== pinnedLiveRefreshSeq ||
      currentRenderedSettings.apiBaseUrl !== apiBaseAtStart ||
      batchUpdates.size === 0
    ) {
      return;
    }
    const latestActiveLower =
      currentRenderedLookup && !isLookupWithoutProduct(currentRenderedLookup)
        ? resolvePinEligibleProductSlug(currentRenderedLookup).toLowerCase()
        : '';
    if (latestActiveLower) {
      batchUpdates.delete(latestActiveLower);
    }
    if (batchUpdates.size === 0) return;
    for (const [slugLower, price] of batchUpdates) {
      pinnedLivePriceCache.set(slugLower, price);
    }
    renderPinnedAlertsSlot();
    await mutatePinnedAlerts(
      (base) => applyLivePricesToPinnedAlerts(base, batchUpdates).alerts,
      { skipStorageIfUnchanged: true }
    );
  } catch {
    // Non-blocking pinned alert live price refresh
  }
}

function renderPinnedAlertsSlot(): void {
  const slot = document.getElementById('pinned-alerts-slot');
  if (!slot) return;

  const livePriceBySlug = new Map<string, number | null>(pinnedLivePriceCache);
  if (currentRenderedLookup && !isLookupWithoutProduct(currentRenderedLookup)) {
    const activeSlug = resolvePinEligibleProductSlug(currentRenderedLookup);
    if (activeSlug) {
      const liveBest = resolveLookupBestPriceVnd(
        currentRenderedLookup,
        currentRenderedSignal
      );
      livePriceBySlug.set(activeSlug.toLowerCase(), liveBest);
    }
  }

  slot.innerHTML = renderPinnedAlertsCardHtml(currentPinnedAlerts, {
    apiBaseUrl: currentRenderedSettings.apiBaseUrl,
    livePriceBySlug,
    locale: t('langCode'),
  });

  if (typeof slot.querySelectorAll === 'function') {
    slot
      .querySelectorAll<HTMLButtonElement>('[data-unpin-slug]')
      .forEach((btn) => {
        btn.addEventListener('click', () => {
          const slugToRemove = btn.getAttribute('data-unpin-slug');
          if (!slugToRemove) return;
          void mutatePinnedAlerts((base) =>
            removePinnedAlertBySlug(base, slugToRemove)
          );
        });
      });
  }
}

function renderPanelContent(
  root: HTMLElement,
  signal: ExtractedPageProductSignal | null,
  lookup: ExtensionLookupData | null,
  settings: ExtensionSettings,
  onSelectVariant: (variantLabel: string) => void,
  options: { forceRefreshPinned?: boolean } = {}
): void {
  currentRenderedSignal = signal;
  currentRenderedLookup = lookup;
  currentRenderedSettings = settings;
  syncPinnedAlertsFromCurrentLookup();
  renderPinnedAlertsSlot();
  void refreshPinnedAlertsLivePrices({ force: options.forceRefreshPinned });

  if (!signal) {
    root.innerHTML = `
      <div class="card">
        <div class="card-title">${escapeHtml(t('noProductTitle'))}</div>
        <p style="color: #9ca3af;">
          ${tHtml('noProductBody', [
            `<strong>${t('noProductStores')
              .split(', ')
              .map((s) => contentTextHtml(s))
              .join(', ')}</strong>`,
            `<strong>${contentTextHtml(t('noProductLastStore'))}</strong>`,
            `<strong>${escapeHtml(t('quickLookupBoxName'))}</strong>`,
          ])}
        </p>
      </div>
      <div id="deal-radar-slot"></div>
      <div id="merchant-trust-slot"></div>
    `;
    void fetchAndRenderDealRadar(settings);
    void fetchAndRenderMerchantTrustDirectory(settings);
    return;
  }

  // Not found or an accessory: a short state with a search link, no product
  // card and no product buttons (DOS/Rate#1299). A failed lookup never gets
  // here; it renders an error card (DOS/Rate#1300).
  if (!lookup || isLookupWithoutProduct(lookup)) {
    const accessory = Boolean(
      lookup &&
      (lookup.isAccessoryOrPart ||
        lookup.matchStatus === 'accessory_skip' ||
        lookup.priceAssessment?.verdict === 'accessory_skip')
    );
    root.innerHTML = `
      ${renderNotFoundHtml(signal, settings.apiBaseUrl, accessory)}
      <div id="deal-radar-slot"></div>
      <div id="merchant-trust-slot"></div>
    `;
    void fetchAndRenderDealRadar(settings);
    void fetchAndRenderMerchantTrustDirectory(settings, signal.platform);
    return;
  }

  const uiLocale = t('langCode');
  const assessment = lookup.priceAssessment;
  const lookupCurrency = resolveLookupPriceCurrency(lookup);
  const categoryNameMap: Record<CanonicalCategorySlug, MessageKey> = {
    smartphones: 'categorySmartphones',
    tablets: 'categoryTablets',
    laptops: 'categoryLaptops',
    smartwatches: 'categorySmartwatches',
    earbuds: 'categoryEarbuds',
    tvs: 'categoryTvs',
    'air-conditioners': 'categoryAirConditioners',
    refrigerators: 'categoryRefrigerators',
    'washing-machines': 'categoryWashingMachines',
    'air-purifiers': 'categoryAirPurifiers',
    'bank-savings': 'categoryBankSavings',
    'internet-telecom': 'categoryInternetTelecom',
    supplements: 'categorySupplements',
    cosmetics: 'categoryCosmetics',
    'mother-baby': 'categoryMotherBaby',
    restaurants: 'categoryRestaurants',
    cafes: 'categoryCafes',
    hotels: 'categoryHotels',
    homestays: 'categoryHomestays',
    'dental-clinics': 'categoryDentalClinics',
    'gyms-fitness': 'categoryGymsFitness',
    'spas-aesthetics': 'categorySpasAesthetics',
    'english-centers': 'categoryEnglishCenters',
    'credit-cards': 'categoryCreditCards',
    monitors: 'categoryMonitors',
    cameras: 'categoryCameras',
    'vps-hosting': 'categoryVpsHosting',
    'real-estate-projects': 'categoryRealEstateProjects',
    'real-estate-developers': 'categoryRealEstateDevelopers',
    'real-estate-contractors': 'categoryRealEstateContractors',
    'property-management': 'categoryPropertyManagement',
    chains: 'categoryChains',
    banks: 'categoryBanks',
    'bank-branches': 'categoryBankBranches',
    'hosting-providers': 'categoryHostingProviders',
    'telecom-providers': 'categoryTelecomProviders',
  };
  const rawCategorySlug = lookup.categorySlug || 'smartphones';
  const categorySlug: CanonicalCategorySlug =
    Object.prototype.hasOwnProperty.call(categoryNameMap, rawCategorySlug)
      ? (rawCategorySlug as CanonicalCategorySlug)
      : 'smartphones';
  const isNonRetail = isNonRetailEntity({
    entityType: lookup.entityType,
    categorySlug,
  });
  // The verdict in the extension's language (DOS/Rate#1326).
  const verdict =
    isNonRetail || !assessment
      ? { label: '', explanation: '' }
      : verdictTexts(assessment, lookupCurrency);
  const master = lookup.masterProduct;
  const reviews = lookup.reviewSummary;
  const merchant = lookup.merchantProfile;

  const variantButtonsHtml = isNonRetail
    ? ''
    : renderVariantPickerHtml(lookup, uiLocale);

  const keySpecs = master?.key_specs;
  const keySpecsHtml =
    keySpecs &&
    (keySpecs.screen || keySpecs.chip || keySpecs.camera || keySpecs.battery)
      ? `
      <div class="card">
        <div class="card-title">${escapeHtml(t('keySpecsTitle'))}</div>
        <div class="stats-grid">
          ${
            keySpecs.screen
              ? `<div class="stat-box"><div class="stat-label">${escapeHtml(t('specScreen'))}</div><div class="stat-val" style="font-size: 13px;"${contentLangAttr(keySpecs.screen)}>${escapeHtml(keySpecs.screen)}</div></div>`
              : ''
          }
          ${
            keySpecs.chip
              ? `<div class="stat-box"><div class="stat-label">${escapeHtml(t('specChip'))}</div><div class="stat-val" style="font-size: 13px;"${contentLangAttr(keySpecs.chip)}>${escapeHtml(keySpecs.chip)}</div></div>`
              : ''
          }
          ${
            keySpecs.camera
              ? `<div class="stat-box"><div class="stat-label">${escapeHtml(t('specCamera'))}</div><div class="stat-val" style="font-size: 13px;"${contentLangAttr(keySpecs.camera)}>${escapeHtml(keySpecs.camera)}</div></div>`
              : ''
          }
          ${
            keySpecs.battery
              ? `<div class="stat-box"><div class="stat-label">${escapeHtml(t('specBattery'))}</div><div class="stat-val" style="font-size: 13px;"${contentLangAttr(keySpecs.battery)}>${escapeHtml(keySpecs.battery)}</div></div>`
              : ''
          }
        </div>
      </div>
    `
      : '';

  const offersList =
    lookup.allOffers.length > 0 ? lookup.allOffers : lookup.topCheaperOffers;

  const offersHtml = isNonRetail
    ? ''
    : renderOffersCardHtml(offersList, uiLocale, lookupCurrency);

  const reviewHtml = renderReviewCardHtml(reviews, master, uiLocale);

  const merchantNoTrust =
    !merchant ||
    merchant.trust_score == null ||
    !Number.isFinite(merchant.trust_score);
  const merchantRiskHtml =
    !isNonRetail && merchant
      ? `
      <div class="card">
        <div class="card-title">${escapeHtml(t('merchantCardTitle'))}</div>
        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('merchantTrustScore'))}</div>
            <div class="stat-val" style="color: ${merchantNoTrust ? '#9ca3af' : merchantTrustColor(merchant)};">${escapeHtml(merchantNoTrust ? t('noDataYet') : `${formatSafeNumber(merchant.trust_score, { min: 0, max: 100 }, uiLocale)}/100`)}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('merchantRiskPair'))}</div>
            <div class="stat-val">${escapeHtml(riskScoreText(merchant.dosafe_risk_score))} / ${escapeHtml(riskScoreText(merchant.review_risk_score))}</div>
          </div>
        </div>
      </div>
    `
      : '';

  const historyHtml =
    !isNonRetail && lookup.priceHistory
      ? `
      <div class="card">
        <div class="card-title">${escapeHtml(t('historyTitle'))}</div>
        ${buildSvgSparkline(lookup.priceHistory.points)}
        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('historyLow'))}</div>
            <div class="stat-val" style="color: #34d399;">${formatPrice(lookup.priceHistory.lowestEverPrice, lookupCurrency, uiLocale)}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('historyHigh'))}</div>
            <div class="stat-val">${formatPrice(lookup.priceHistory.highestEverPrice, lookupCurrency, uiLocale)}</div>
          </div>
        </div>
      </div>
    `
      : '';

  const focusLabelMap: Record<string, MessageKey> = {
    combined: 'focusCombined',
    screen: 'focusScreen',
    performance: 'focusPerformance',
    camera: 'focusCamera',
    battery: 'focusBattery',
    value: 'focusValue',
  };
  const focusLabel = (criterion: string) => {
    const key = Object.prototype.hasOwnProperty.call(focusLabelMap, criterion)
      ? focusLabelMap[criterion]
      : undefined;
    return key ? t(key) : criterion;
  };

  const standings = lookup.leaderboardStandings;
  const overallBadge =
    standings?.find((b) => b.criterion === 'combined') ||
    standings?.[0] ||
    null;
  const subBadges = standings?.filter((b) => b.criterion !== 'combined') || [];
  const leaderboardCardHtml = overallBadge
    ? `
      <div class="card">
        <div class="card-title">${escapeHtml(t('leaderboardCardTitle', [t(categoryNameMap[categorySlug] ?? 'categoryFallback')]))}</div>
        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('leaderboardRank'))}</div>
            <div class="stat-val" style="color: #ff6b6b;">#${formatSafeNumber(overallBadge.rank, { min: 1 }, uiLocale)} / ${formatSafeNumber(overallBadge.totalInCategory, { min: 1 }, uiLocale)}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('leaderboardScore'))}</div>
            <div class="stat-val" style="color: #fbbf24;">★ ${formatSafeNumber(resolveStandingScore5(overallBadge), { min: 0, max: 5, decimals: 1 }, uiLocale)} / 5</div>
          </div>
        </div>
        ${
          subBadges.length > 0
            ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">
                ${subBadges
                  .map(
                    (sr) =>
                      `<span style="font-size: 13px;background:#181c24;border:1px solid #2a2f3a;color:#e5e7eb;padding:3px 7px;border-radius:6px;"><span aria-hidden="true">🏆 </span>#${formatSafeNumber(sr.rank, { min: 1 }, uiLocale)} ${escapeHtml(focusLabel(sr.criterion))} (★ ${formatSafeNumber(resolveStandingScore5(sr), { min: 0, max: 5, decimals: 1 }, uiLocale)})</span>`
                  )
                  .join('')}
              </div>`
            : ''
        }
      </div>
    `
    : '';

  const detailUrl = resolveSafeApiRelativeUrl(
    settings.apiBaseUrl,
    lookup.productDetailUrl,
    `/${categorySlug}`
  );
  const compareUrl = resolveSafeApiRelativeUrl(
    settings.apiBaseUrl,
    lookup.compareUrl,
    // The compare page reads `category` (DOS/Rate#1299).
    `/compare?category=${categorySlug}`
  );
  const leaderboardUrl = resolveSafeApiRelativeUrl(
    settings.apiBaseUrl,
    lookup.leaderboardUrl,
    `/leaderboard?cat=${categorySlug}`
  );
  const versusUrl = lookup.versusUrl
    ? resolveSafeApiRelativeUrl(
        settings.apiBaseUrl,
        lookup.versusUrl,
        `/compare?category=${categorySlug}`
      )
    : null;
  const rawInspectTarget =
    cleanUrlSegment(signal.canonicalUrl, 2048) ||
    cleanUrlSegment(master?.slug, 200) ||
    cleanUrlSegment(signal.title, 500);
  const inspectUrl = resolveSafeApiRelativeUrl(
    settings.apiBaseUrl,
    rawInspectTarget
      ? `/inspect?q=${encodeSurrogateSafeUriComponent(rawInspectTarget)}`
      : '/inspect',
    '/inspect'
  );
  // Alerts are per size: an Item page with no stated size adds nothing until
  // a size is picked (DOS/Rate#1158).
  const sizeUnknown = Boolean(lookup.item) && !lookup.selectedVariant;
  const watchlistSlug = !sizeUnknown ? cleanUrlSegment(master?.slug, 200) : '';
  const watchlistUrl = resolveSafeApiRelativeUrl(
    settings.apiBaseUrl,
    watchlistSlug
      ? `/watchlist?add=${encodeSurrogateSafeUriComponent(watchlistSlug)}`
      : '/watchlist',
    '/watchlist'
  );

  const radarSig = isNonRetail ? null : lookup.radarSignal;
  const radarSpreadPct = Number(radarSig?.spreadPct ?? 0);
  const radarPillHtml = radarSig
    ? radarSig.verdict === 'genuine_deal'
      ? // Only a 3+ offer floor is the multi-platform floor; fewer offers are
        // just below the median (DOS/Rate#1145).
        radarSig.genuineDeal?.verdict === 'genuine_all_time_low'
        ? `<span class="verdict-pill verdict-genuine_deal" style="margin-left:6px;"><span aria-hidden="true">🔥 </span>${escapeHtml(t('radarPillDeal', [formatSafeNumber(radarSig.savingsPct, { min: 0, max: 100 }, uiLocale)]))}</span>`
        : `<span class="verdict-pill verdict-genuine_deal" style="margin-left:6px;"><span aria-hidden="true">✅ </span>${escapeHtml(t('radarPillBelowMedian', [formatSafeNumber(radarSig.savingsPct, { min: 0, max: 100 }, uiLocale)]))}</span>`
      : radarSig.verdict === 'fake_sale_trap'
        ? `<span class="verdict-pill verdict-inflated_fake_sale" style="margin-left:6px;"><span aria-hidden="true">🚨 </span>${escapeHtml(t('radarPillTrap', [formatSafeNumber(radarSig.fakeMarkupPct, { min: 0, max: 10000 }, uiLocale)]))}</span>`
        : Number.isFinite(radarSpreadPct) && radarSpreadPct >= 5
          ? `<span class="verdict-pill" style="margin-left:6px;background:#1e293b;color:#38bdf8;border:1px solid #0284c7;"><span aria-hidden="true">📊 </span>${escapeHtml(t('radarPillSpread', [formatSafeNumber(radarSig.spreadPct, { min: 0, max: 10000 }, uiLocale)]))}</span>`
          : ''
    : '';

  // Each link once; with no rival the versus slot is simply absent
  // (DOS/Rate#1299). Non-retail entities (`organization` and `place`) omit
  // compare/versus/watchlist controls.
  const actionLinks: PanelActionLink[] = isNonRetail
    ? [
        { href: detailUrl, label: t('linkDetail'), primary: true },
        { href: leaderboardUrl, icon: '🏆', label: t('linkLeaderboard') },
        { href: inspectUrl, icon: '🔬', label: t('linkInspect') },
      ]
    : [
        { href: detailUrl, label: t('linkDetail'), primary: true },
        { href: compareUrl, label: t('linkCompare') },
        { href: leaderboardUrl, icon: '🏆', label: t('linkLeaderboard') },
        ...(versusUrl
          ? [{ href: versusUrl, icon: '⚔️', label: t('linkVersus') }]
          : []),
        { href: inspectUrl, icon: '🔬', label: t('linkInspect') },
        { href: watchlistUrl, icon: '🔔', label: t('linkWatch') },
      ];

  const pinSlug = resolvePinEligibleProductSlug({
    entityType: lookup.entityType,
    categorySlug,
    item: lookup.item,
    selectedVariant: lookup.selectedVariant,
    masterProduct: master,
  });
  const liveBestPrice = resolveLookupBestPriceVnd(lookup, signal);
  const defaultTargetVnd = computeDefaultAlertTargetVnd(liveBestPrice);
  const existingPin = pinSlug
    ? (currentPinnedAlerts.find(
        (a) => a.slug.toLowerCase() === pinSlug.toLowerCase()
      ) ?? null)
    : null;
  const pinButtonHtml = pinSlug
    ? renderPinAlertButtonHtml({
        pinnedAlert: existingPin,
        defaultTargetVnd,
        entityType: lookup.entityType,
        categorySlug,
        locale: uiLocale,
      })
    : '';

  const entityName =
    (sizeUnknown
      ? lookup.item?.name
      : resolveExtensionMasterDisplayName(master)) || signal.title;
  const summaryCardHtml =
    isNonRetail || !assessment
      ? `
    <div class="card">
      <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center;">
        <span class="verdict-pill" style="background:#1e293b;color:#e5e7eb;border:1px solid #334155;">${escapeHtml(t(categoryNameMap[categorySlug] ?? 'categoryFallback'))}</span>
      </div>
      <div class="product-name">${contentTextHtml(entityName)}</div>
      ${renderActionRowsHtml(actionLinks)}
    </div>
  `
      : `
    <div class="card">
      <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center;">
        <span class="verdict-pill verdict-${
          // A bait price warns in amber, as the badge and pill do (#1298).
          assessment.implausiblyLow
            ? 'implausibly_low'
            : sanitizeVerdictClassSuffix(assessment.verdict)
        }">${contentTextHtml(verdict.label)}</span>
        ${radarPillHtml}
      </div>
      <div class="product-name">${contentTextHtml(entityName)}</div>
      <p style="color: #d1d5db; font-size: 13px;">${contentTextHtml(verdict.explanation)}</p>
      <div class="stats-grid">
        <div class="stat-box">
          <div class="stat-label">${escapeHtml(t('observedPrice'))}</div>
          <div class="stat-val">${formatPrice(assessment.observedPrice ?? signal.price, lookupCurrency, uiLocale)}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">${escapeHtml(t('marketMedian'))}</div>
          <div class="stat-val">${formatPrice(assessment.marketMedianPrice, lookupCurrency, uiLocale)}</div>
        </div>
      </div>
      ${renderActionRowsHtml(actionLinks)}
      ${pinButtonHtml}
    </div>
  `;

  root.innerHTML = `
    ${summaryCardHtml}
    ${leaderboardCardHtml}
    ${variantButtonsHtml}
    ${keySpecsHtml}
    ${historyHtml}
    ${offersHtml}
    ${reviewHtml}
    ${merchantRiskHtml}
    ${isNonRetail ? '' : '<div id="deal-radar-slot"></div>'}
    ${isNonRetail ? '' : '<div id="merchant-trust-slot"></div>'}
  `;

  if (!isNonRetail) {
    void fetchAndRenderDealRadar(settings, categorySlug);
    void fetchAndRenderMerchantTrustDirectory(settings, signal.platform);
  }

  if (pinSlug) {
    root
      .querySelectorAll<HTMLButtonElement>('[data-pin-alert-toggle="true"]')
      .forEach((btn) => {
        btn.addEventListener('click', () => {
          const existingNow =
            currentPinnedAlerts.find(
              (a) => a.slug.toLowerCase() === pinSlug.toLowerCase()
            ) ?? null;
          const latestBest =
            resolveLookupBestPriceVnd(lookup, signal) ??
            existingNow?.bestPriceAtPinVnd ??
            defaultTargetVnd ??
            10_000;
          const targetVnd =
            computeDefaultAlertTargetVnd(latestBest) ??
            defaultTargetVnd ??
            existingNow?.targetPriceVnd ??
            10_000;
          const candidate: PinnedPriceAlert = {
            slug: pinSlug,
            productName:
              (sizeUnknown
                ? lookup.item?.name
                : resolveExtensionMasterDisplayName(master)) || signal.title,
            categorySlug,
            targetPriceVnd: targetVnd,
            bestPriceAtPinVnd: latestBest,
            currentPriceVnd: latestBest,
            pinnedAt: new Date().toISOString(),
          };
          void mutatePinnedAlerts(
            (base) => togglePinnedAlert(base, candidate).alerts
          );
          syncPinToggleButtonElement(btn, pinSlug, targetVnd);
        });
      });
  }

  root.querySelectorAll<HTMLButtonElement>('.variant-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const selected = btn.getAttribute('data-variant');
      if (selected) {
        onSelectVariant(selected);
      }
    });
  });
}

const OPT_IN_CONSENT_VERSION = 2;

let panelLoadGeneration = 0;
let consentHydrated = false;
let apiBaseHydrated = false;
let sawRawConsentStorage = false;
let storedOptIn = false;
let storedConsentVersion = 0;
let lastConfirmedOptIn = false;
let consentMutationSeq = 0;
let optInOpCounter = 0;
let lastConfirmedOptInSeq = 0;
let optInSaveInFlight = 0;
let bufferedConsentUpdate: {
  hasOptIn: boolean;
  optIn: boolean;
  hasVersion: boolean;
  consentVersion: number;
} | null = null;

let lastConfirmedApiBaseUrl = DEFAULT_API_BASE_URL;
let lastLoadedPanelApiBaseUrl = DEFAULT_API_BASE_URL;
let apiBaseMutationSeq = 0;
let apiBaseOpCounter = 0;
let lastConfirmedApiBaseSeq = 0;
let apiBaseSaveInFlight = 0;

let checkoutGuardHydrated = false;
let lastConfirmedCheckoutGuard = true;
let checkoutGuardMutationSeq = 0;
let checkoutGuardOpCounter = 0;
let lastConfirmedCheckoutGuardSeq = 0;
let checkoutGuardSaveInFlight = 0;

function isEffectiveConsentOptIn(): boolean {
  return storedOptIn && storedConsentVersion === OPT_IN_CONSENT_VERSION;
}

/**
 * A full lookup the service worker marks stale (a newer tab detection started
 * while it was in flight) is fetched again once when no newer panel load has
 * started: if that detection resolves to the same product it writes an
 * unchanged `lookup_tab_latest`, Chrome fires no `onChanged`, and nothing else
 * would reload the panel (DOS/Rate#1710). The retry is the reload that
 * `onChanged` would have made: no variant, so a variant picked on the old
 * product is never saved onto a newer one. One retry keeps two panels from
 * invalidating each other forever.
 */
const STALE_FULL_LOOKUP_RETRIES = 1;

async function loadSidePanel(
  selectedVariant?: string,
  staleRetriesLeft = STALE_FULL_LOOKUP_RETRIES,
  options: { forceRefreshPinned?: boolean } = {}
): Promise<void> {
  const root = document.getElementById('panel-root');
  const chkOptIn = document.getElementById(
    'chk-crowd-optin'
  ) as HTMLInputElement | null;
  const chkCheckoutGuard = document.getElementById(
    'chk-checkout-guard'
  ) as HTMLInputElement | null;
  const inpApiBase = document.getElementById(
    'inp-api-base'
  ) as HTMLInputElement | null;
  if (!root) return;
  const generation = ++panelLoadGeneration;
  const consentSeqAtStart = consentMutationSeq;
  const checkoutSeqAtStart = checkoutGuardMutationSeq;
  const apiSeqAtStart = apiBaseMutationSeq;

  try {
    const res = (await chrome.runtime.sendMessage({
      type: 'RATE_SIDEPANEL_FETCH_FULL',
      selectedVariant: selectedVariant ?? null,
    })) as {
      ok?: boolean;
      stale?: boolean;
      settings?: ExtensionSettings;
      signal?: ExtractedPageProductSignal | null;
      data?: ExtensionLookupData | null;
      status?: number | null;
      retryAfterSeconds?: number;
    };
    if (generation !== panelLoadGeneration) return;
    if (res?.stale) {
      if (staleRetriesLeft > 0) {
        void loadSidePanel(undefined, staleRetriesLeft - 1, options);
      }
      return;
    }

    const rawSettings = res?.settings;
    const settings: ExtensionSettings = {
      apiBaseUrl: normalizeAllowedApiBaseUrl(rawSettings?.apiBaseUrl),
      crowdContributeOptIn: rawSettings?.crowdContributeOptIn === true,
      checkoutGuardEnabled: rawSettings?.checkoutGuardEnabled !== false,
    };
    lastLoadedPanelApiBaseUrl = settings.apiBaseUrl;

    if (
      rawSettings &&
      consentMutationSeq === consentSeqAtStart &&
      optInSaveInFlight === 0
    ) {
      if (!sawRawConsentStorage) {
        storedOptIn = settings.crowdContributeOptIn;
        storedConsentVersion = 0;
        lastConfirmedOptIn = settings.crowdContributeOptIn;
        if (chkOptIn) {
          chkOptIn.checked = settings.crowdContributeOptIn;
        }
      } else if (consentHydrated) {
        lastConfirmedOptIn = isEffectiveConsentOptIn();
        if (chkOptIn) {
          chkOptIn.checked = lastConfirmedOptIn;
        }
      }
    } else if (
      !rawSettings &&
      chkOptIn &&
      optInSaveInFlight === 0 &&
      consentHydrated &&
      sawRawConsentStorage
    ) {
      chkOptIn.checked = isEffectiveConsentOptIn();
    }

    if (
      checkoutGuardMutationSeq === checkoutSeqAtStart &&
      checkoutGuardSaveInFlight === 0
    ) {
      if (typeof rawSettings?.checkoutGuardEnabled === 'boolean') {
        lastConfirmedCheckoutGuard = rawSettings.checkoutGuardEnabled;
        if (chkCheckoutGuard) {
          chkCheckoutGuard.checked = lastConfirmedCheckoutGuard;
        }
      } else if (checkoutGuardHydrated && chkCheckoutGuard) {
        chkCheckoutGuard.checked = lastConfirmedCheckoutGuard;
      }
    }

    if (apiBaseMutationSeq === apiSeqAtStart && apiBaseSaveInFlight === 0) {
      if (
        typeof rawSettings?.apiBaseUrl === 'string' &&
        rawSettings.apiBaseUrl.trim()
      ) {
        lastConfirmedApiBaseUrl = settings.apiBaseUrl;
      }
      if (inpApiBase && !inpApiBase.value.trim()) {
        inpApiBase.value = lastConfirmedApiBaseUrl;
      }
    }

    if (res?.ok === false) {
      renderLookupError(
        root,
        res.status,
        res.signal?.title,
        () => {
          void loadSidePanel(selectedVariant);
        },
        res.retryAfterSeconds
      );
      return;
    }

    renderPanelContent(
      root,
      res?.signal || null,
      res?.data || null,
      settings,
      (variantLabel) => {
        void loadSidePanel(variantLabel);
      },
      options
    );
  } catch {
    if (generation !== panelLoadGeneration) return;
    renderLookupError(root, null, null, () => {
      void loadSidePanel(selectedVariant);
    });
  }
}

/**
 * A failed lookup shows why and a retry button, never "not a product page"
 * or the server settings hint (DOS/Rate#1300).
 */
function renderLookupError(
  root: HTMLElement,
  status: number | null | undefined,
  productTitle: string | null | undefined,
  retry: () => void,
  retryAfterSeconds?: number | null
): void {
  root.innerHTML = renderLookupErrorHtml(
    classifyLookupFailure(status),
    productTitle,
    retryAfterSeconds
  );
  root
    .querySelector<HTMLButtonElement>('[data-action="retry"]')
    ?.addEventListener('click', retry);
}

async function runQuickQuery(query: string): Promise<void> {
  const root = document.getElementById('panel-root');
  if (!root || !query.trim()) return;
  const generation = ++panelLoadGeneration;

  root.innerHTML = `
    <div class="card">
      <p style="color: #9ca3af;">${escapeHtml(t('quickLookupLoading', [query.trim()]))}</p>
    </div>
  `;

  try {
    const res = (await chrome.runtime.sendMessage({
      type: 'RATE_SIDEPANEL_QUICK_QUERY',
      query: query.trim(),
    })) as {
      ok?: boolean;
      settings?: ExtensionSettings;
      signal?: ExtractedPageProductSignal | null;
      data?: ExtensionLookupData | null;
      error?: string;
      status?: number | null;
      retryAfterSeconds?: number;
    };
    if (generation !== panelLoadGeneration) return;

    const rawSettings = res?.settings;
    const settings: ExtensionSettings = {
      apiBaseUrl: normalizeAllowedApiBaseUrl(rawSettings?.apiBaseUrl),
      crowdContributeOptIn: rawSettings?.crowdContributeOptIn === true,
      checkoutGuardEnabled: rawSettings?.checkoutGuardEnabled !== false,
    };

    if (res?.ok === false) {
      renderLookupError(
        root,
        res.status,
        res.signal?.title ?? query,
        () => {
          void runQuickQuery(query);
        },
        res.retryAfterSeconds
      );
      return;
    }

    renderPanelContent(
      root,
      res?.signal || null,
      res?.data || null,
      settings,
      (variantLabel) => {
        void loadSidePanel(variantLabel);
      }
    );
  } catch {
    if (generation !== panelLoadGeneration) return;
    renderLookupError(root, null, query, () => {
      void runQuickQuery(query);
    });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  applyDocumentMessages(document);
  const btnRefresh = document.getElementById('btn-refresh');
  const formQuickInspect = document.getElementById(
    'form-quick-inspect'
  ) as HTMLFormElement | null;
  const inpQuickQuery = document.getElementById(
    'inp-quick-query'
  ) as HTMLInputElement | null;
  const chkOptIn = document.getElementById(
    'chk-crowd-optin'
  ) as HTMLInputElement | null;
  const chkCheckoutGuard = document.getElementById(
    'chk-checkout-guard'
  ) as HTMLInputElement | null;
  const inpApiBase = document.getElementById(
    'inp-api-base'
  ) as HTMLInputElement | null;

  const hasLocalStorageGet =
    typeof chrome !== 'undefined' &&
    typeof chrome.storage?.local?.get === 'function';

  currentPinnedAlerts = [];
  lastConfirmedPinnedAlerts = [];
  pinnedAlertsHydrated = !hasLocalStorageGet;
  pinnedAlertsMutationSeq = 0;
  pinnedAlertsSaveInFlight = 0;
  pinnedAlertsHydrationPromise = Promise.resolve();
  pinnedLivePriceCache = new Map();
  pinnedLiveRefreshSeq = 0;
  lastWatchlistRefreshKey = '';
  lastWatchlistRefreshAt = 0;

  consentHydrated = !hasLocalStorageGet;
  apiBaseHydrated = !hasLocalStorageGet;
  sawRawConsentStorage = hasLocalStorageGet;
  storedOptIn = false;
  storedConsentVersion = 0;
  lastConfirmedOptIn = false;
  consentMutationSeq = 0;
  optInOpCounter = 0;
  lastConfirmedOptInSeq = 0;
  optInSaveInFlight = 0;
  bufferedConsentUpdate = null;

  checkoutGuardHydrated = !hasLocalStorageGet;
  lastConfirmedCheckoutGuard = true;
  checkoutGuardMutationSeq = 0;
  checkoutGuardOpCounter = 0;
  lastConfirmedCheckoutGuardSeq = 0;
  checkoutGuardSaveInFlight = 0;

  lastConfirmedApiBaseUrl = inpApiBase?.value.trim()
    ? normalizeAllowedApiBaseUrl(inpApiBase.value)
    : DEFAULT_API_BASE_URL;
  lastLoadedPanelApiBaseUrl = lastConfirmedApiBaseUrl;
  apiBaseMutationSeq = 0;
  apiBaseOpCounter = 0;
  lastConfirmedApiBaseSeq = 0;
  apiBaseSaveInFlight = 0;
  if (chkOptIn) {
    chkOptIn.checked = false;
  }
  if (chkCheckoutGuard) {
    chkCheckoutGuard.checked = true;
  }
  renderPinnedAlertsSlot();

  btnRefresh?.addEventListener('click', () => {
    void loadSidePanel(undefined, STALE_FULL_LOOKUP_RETRIES, {
      forceRefreshPinned: true,
    });
  });

  formQuickInspect?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (inpQuickQuery?.value.trim()) {
      void runQuickQuery(inpQuickQuery.value.trim());
    }
  });

  const finishStorageHydration = (
    stored: Record<string, unknown> | undefined
  ) => {
    if (!apiBaseHydrated) {
      apiBaseHydrated = true;
      if (
        apiBaseMutationSeq === 0 &&
        apiBaseSaveInFlight === 0 &&
        stored &&
        typeof stored.apiBaseUrl === 'string' &&
        stored.apiBaseUrl.trim()
      ) {
        const normalized = normalizeAllowedApiBaseUrl(stored.apiBaseUrl);
        lastConfirmedApiBaseUrl = normalized;
        if (!currentRenderedLookup) {
          currentRenderedSettings = {
            ...currentRenderedSettings,
            apiBaseUrl: normalized,
          };
        }
        if (inpApiBase && !inpApiBase.value.trim()) {
          inpApiBase.value = normalized;
        }
      }
    }

    if (!pinnedAlertsHydrated) {
      pinnedAlertsHydrated = true;
      lastConfirmedPinnedAlerts = sanitizePinnedAlerts(
        stored?.[PINNED_ALERTS_STORAGE_KEY]
      );
      if (pinnedAlertsMutationSeq === 0 && pinnedAlertsSaveInFlight === 0) {
        currentPinnedAlerts = lastConfirmedPinnedAlerts;
        syncPinnedAlertsFromCurrentLookup();
        renderPinnedAlertsSlot();
        refreshActivePinButtonInRoot();
        void refreshPinnedAlertsLivePrices();
      }
    }

    if (!checkoutGuardHydrated) {
      checkoutGuardHydrated = true;
      if (checkoutGuardMutationSeq === 0 && checkoutGuardSaveInFlight === 0) {
        lastConfirmedCheckoutGuard = stored?.checkoutGuardEnabled !== false;
        if (chkCheckoutGuard) {
          chkCheckoutGuard.checked = lastConfirmedCheckoutGuard;
        }
      }
    }

    if (!consentHydrated) {
      const buffered = bufferedConsentUpdate;
      bufferedConsentUpdate = null;
      sawRawConsentStorage = true;
      const baseOptIn = stored?.crowdContributeOptIn === true;
      const baseVersion =
        typeof stored?.crowdConsentVersion === 'number'
          ? stored.crowdConsentVersion
          : 0;
      storedOptIn = buffered?.hasOptIn ? buffered.optIn : baseOptIn;
      storedConsentVersion = buffered?.hasVersion
        ? buffered.consentVersion
        : baseVersion;
      lastConfirmedOptIn = isEffectiveConsentOptIn();
      consentHydrated = true;
      if (optInSaveInFlight === 0 && chkOptIn) {
        chkOptIn.checked = lastConfirmedOptIn;
      }
    }
  };

  if (hasLocalStorageGet) {
    pinnedAlertsHydrationPromise = Promise.resolve(
      chrome.storage.local.get([
        'crowdContributeOptIn',
        'crowdConsentVersion',
        'checkoutGuardEnabled',
        'apiBaseUrl',
        PINNED_ALERTS_STORAGE_KEY,
      ])
    )
      .then((stored) => {
        finishStorageHydration(stored);
      })
      .catch(() => {
        finishStorageHydration(undefined);
      });
  }

  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName === 'session') {
      if (changes.lookup_tab_latest) {
        void loadSidePanel();
      }
      return;
    }
    if (areaName !== 'local') return;

    if (Object.prototype.hasOwnProperty.call(changes, 'apiBaseUrl')) {
      const rawNewApiBase = changes.apiBaseUrl?.newValue;
      const nextApiBase = normalizeAllowedApiBaseUrl(
        typeof rawNewApiBase === 'string' ? rawNewApiBase : null
      );
      apiBaseHydrated = true;
      lastConfirmedApiBaseUrl = nextApiBase;
      currentRenderedSettings = {
        ...currentRenderedSettings,
        apiBaseUrl: nextApiBase,
      };
      pinnedLivePriceCache.clear();
      pinnedLiveRefreshSeq += 1;
      lastWatchlistRefreshKey = '';
      lastWatchlistRefreshAt = 0;
      renderPinnedAlertsSlot();
      if (pinnedAlertsHydrated && currentPinnedAlerts.length > 0) {
        void refreshPinnedAlertsLivePrices({ force: true });
      }
      if (apiBaseSaveInFlight === 0) {
        apiBaseMutationSeq += 1;
        if (inpApiBase) {
          inpApiBase.value = nextApiBase;
        }
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(changes, PINNED_ALERTS_STORAGE_KEY)
    ) {
      const incomingPins = sanitizePinnedAlerts(
        changes[PINNED_ALERTS_STORAGE_KEY]?.newValue
      );
      pinnedAlertsHydrated = true;
      if (pinnedAlertsSaveInFlight === 0) {
        pinnedAlertsMutationSeq += 1;
        lastConfirmedPinnedAlerts = incomingPins;
        currentPinnedAlerts = incomingPins;
        renderPinnedAlertsSlot();
        refreshActivePinButtonInRoot();
        void refreshPinnedAlertsLivePrices();
      }
    }

    if (Object.prototype.hasOwnProperty.call(changes, 'checkoutGuardEnabled')) {
      checkoutGuardHydrated = true;
      lastConfirmedCheckoutGuard =
        changes.checkoutGuardEnabled?.newValue !== false;
      if (checkoutGuardSaveInFlight === 0) {
        checkoutGuardMutationSeq += 1;
        if (chkCheckoutGuard) {
          chkCheckoutGuard.checked = lastConfirmedCheckoutGuard;
        }
      }
    }

    const hasOptIn = Object.prototype.hasOwnProperty.call(
      changes,
      'crowdContributeOptIn'
    );
    const hasVersion = Object.prototype.hasOwnProperty.call(
      changes,
      'crowdConsentVersion'
    );
    if (!hasOptIn && !hasVersion) return;

    consentMutationSeq += 1;
    sawRawConsentStorage = true;
    const nextOptInValue = changes.crowdContributeOptIn?.newValue === true;
    const nextVersionValue =
      typeof changes.crowdConsentVersion?.newValue === 'number'
        ? changes.crowdConsentVersion.newValue
        : 0;

    if (!consentHydrated) {
      if (hasOptIn && hasVersion) {
        consentHydrated = true;
        bufferedConsentUpdate = null;
        storedOptIn = nextOptInValue;
        storedConsentVersion = nextVersionValue;
        lastConfirmedOptIn = isEffectiveConsentOptIn();
        if (optInSaveInFlight === 0 && chkOptIn) {
          chkOptIn.checked = lastConfirmedOptIn;
        }
        return;
      }
      bufferedConsentUpdate = {
        hasOptIn: hasOptIn || Boolean(bufferedConsentUpdate?.hasOptIn),
        optIn: hasOptIn
          ? nextOptInValue
          : (bufferedConsentUpdate?.optIn ?? false),
        hasVersion: hasVersion || Boolean(bufferedConsentUpdate?.hasVersion),
        consentVersion: hasVersion
          ? nextVersionValue
          : (bufferedConsentUpdate?.consentVersion ?? 0),
      };
      if (
        (hasOptIn && !nextOptInValue) ||
        (hasVersion && nextVersionValue !== OPT_IN_CONSENT_VERSION)
      ) {
        lastConfirmedOptIn = false;
        if (optInSaveInFlight === 0 && chkOptIn) {
          chkOptIn.checked = false;
        }
      }
      return;
    }

    if (hasOptIn) {
      storedOptIn = nextOptInValue;
    }
    if (hasVersion) {
      storedConsentVersion = nextVersionValue;
    }
    lastConfirmedOptIn = isEffectiveConsentOptIn();
    if (optInSaveInFlight === 0 && chkOptIn) {
      chkOptIn.checked = lastConfirmedOptIn;
    }
  });

  chkOptIn?.addEventListener('change', async () => {
    const desired = Boolean(chkOptIn.checked);
    consentMutationSeq += 1;
    const opSeq = ++optInOpCounter;
    optInSaveInFlight += 1;
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'RATE_UPDATE_SETTINGS',
        crowdContributeOptIn: desired,
      })) as { ok?: boolean; settings?: ExtensionSettings } | undefined;
      if (
        !res ||
        res.ok === false ||
        typeof res.settings?.crowdContributeOptIn !== 'boolean' ||
        res.settings.crowdContributeOptIn !== desired
      ) {
        throw new Error('Settings update failed');
      }
      if (opSeq >= lastConfirmedOptInSeq) {
        lastConfirmedOptInSeq = opSeq;
        consentHydrated = true;
        bufferedConsentUpdate = null;
        sawRawConsentStorage = true;
        storedOptIn = desired;
        storedConsentVersion = desired ? OPT_IN_CONSENT_VERSION : 0;
        lastConfirmedOptIn = desired;
      }
    } catch {
      // Reconciled against latest confirmed state in finally once in-flight saves settle.
    } finally {
      optInSaveInFlight = Math.max(0, optInSaveInFlight - 1);
      if (optInSaveInFlight === 0 && chkOptIn) {
        chkOptIn.checked =
          sawRawConsentStorage && consentHydrated
            ? isEffectiveConsentOptIn()
            : lastConfirmedOptIn;
      }
    }
  });

  chkCheckoutGuard?.addEventListener('change', async () => {
    const desired = Boolean(chkCheckoutGuard.checked);
    checkoutGuardMutationSeq += 1;
    const opSeq = ++checkoutGuardOpCounter;
    checkoutGuardSaveInFlight += 1;
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'RATE_UPDATE_SETTINGS',
        checkoutGuardEnabled: desired,
      })) as { ok?: boolean; settings?: ExtensionSettings } | undefined;
      if (
        !res ||
        res.ok === false ||
        typeof res.settings?.checkoutGuardEnabled !== 'boolean' ||
        res.settings.checkoutGuardEnabled !== desired
      ) {
        throw new Error('Checkout guard settings update failed');
      }
      if (opSeq >= lastConfirmedCheckoutGuardSeq) {
        lastConfirmedCheckoutGuardSeq = opSeq;
        checkoutGuardHydrated = true;
        lastConfirmedCheckoutGuard = desired;
      }
    } catch {
      // Reconciled against lastConfirmedCheckoutGuard in finally once in-flight saves settle.
    } finally {
      checkoutGuardSaveInFlight = Math.max(0, checkoutGuardSaveInFlight - 1);
      if (checkoutGuardSaveInFlight === 0 && chkCheckoutGuard) {
        chkCheckoutGuard.checked = lastConfirmedCheckoutGuard;
      }
    }
  });

  inpApiBase?.addEventListener('change', async () => {
    const rawInput = inpApiBase.value.trim();
    const requestedApiBase = rawInput || DEFAULT_API_BASE_URL;
    apiBaseMutationSeq += 1;
    const opSeq = ++apiBaseOpCounter;
    apiBaseSaveInFlight += 1;
    let succeeded = false;
    if (!rawInput) {
      inpApiBase.value = DEFAULT_API_BASE_URL;
    }
    try {
      const updated = (await chrome.runtime.sendMessage({
        type: 'RATE_UPDATE_SETTINGS',
        apiBaseUrl: requestedApiBase,
      })) as { ok?: boolean; settings?: ExtensionSettings } | undefined;
      if (
        !updated ||
        updated.ok === false ||
        typeof updated.settings?.apiBaseUrl !== 'string' ||
        !updated.settings.apiBaseUrl.trim()
      ) {
        throw new Error('API base URL update failed');
      }
      const savedApiBase = normalizeAllowedApiBaseUrl(
        updated.settings.apiBaseUrl
      );
      succeeded = true;
      apiBaseHydrated = true;
      if (opSeq >= lastConfirmedApiBaseSeq) {
        lastConfirmedApiBaseSeq = opSeq;
        lastConfirmedApiBaseUrl = savedApiBase;
      }
    } catch {
      // Reconciled against lastConfirmedApiBaseUrl in finally once in-flight saves settle.
    } finally {
      apiBaseSaveInFlight = Math.max(0, apiBaseSaveInFlight - 1);
      if (apiBaseSaveInFlight === 0) {
        if (inpApiBase) {
          inpApiBase.value = lastConfirmedApiBaseUrl;
        }
        if (
          succeeded ||
          lastConfirmedApiBaseUrl !== lastLoadedPanelApiBaseUrl
        ) {
          pinnedLivePriceCache.clear();
          pinnedLiveRefreshSeq += 1;
          lastWatchlistRefreshKey = '';
          lastWatchlistRefreshAt = 0;
          void loadSidePanel(undefined, STALE_FULL_LOOKUP_RETRIES, {
            forceRefreshPinned: true,
          });
        }
      }
    }
  });

  void loadSidePanel();
});
