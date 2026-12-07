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
  parseDealRadarFeedPayload,
  parseMerchantTrustFeedPayload,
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
  sortMerchantTrustFeed,
  togglePinnedAlert,
  type PanelActionLink,
  riskScoreText,
  trustText,
} from './panel-view.js';
import { verdictTexts } from '../verdict-display.js';

const MAX_STANDINGS_ITEMS = 20;
const MAX_OFFERS_ITEMS = 200;
const MAX_QUERY_LENGTH = 500;
const MAX_PANEL_TEXT_LENGTH = 500;
const MAX_SPEC_TEXT_LENGTH = 200;

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_OBJECT_KEYS.has(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function safeFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return value === 0 ? 0 : value;
}

function safeString(
  value: unknown,
  maxCodePoints = MAX_PANEL_TEXT_LENGTH
): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripLoneSurrogates(value);
  return maxCodePoints > 0 ? sliceCodePoints(cleaned, maxCodePoints) : cleaned;
}

function forEachOwnArrayItem(
  raw: unknown,
  maxItems: number,
  visitor: (item: unknown, index: number) => boolean | void
): void {
  if (!safeIsArray(raw) || maxItems <= 0) return;
  let length = 0;
  try {
    const rawLen = raw.length;
    length = Number.isSafeInteger(rawLen) && rawLen >= 0 ? rawLen : 0;
  } catch {
    return;
  }
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length && visited < maxItems; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length) continue;
    let hasOwn = false;
    try {
      hasOwn = Object.hasOwn(raw, key);
    } catch {
      continue;
    }
    if (!hasOwn) continue;
    let item: unknown;
    try {
      item = raw[index];
    } catch {
      continue;
    }
    visited += 1;
    if (visitor(item, index) === false) break;
  }
}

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

/** Parses a fetch Response as JSON, returning null on malformed bodies. */
async function readJsonResponseSafely(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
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

function resolveStandingScore5(entry: unknown): number {
  if (!isPlainRecord(entry)) return 0;
  const score5 = safeFiniteNumber(safeGetOwn(entry, 'score5'));
  if (score5 !== null && score5 > 0) {
    return Math.min(5, Math.max(0, score5));
  }
  const score10 = safeFiniteNumber(safeGetOwn(entry, 'score10'));
  if (score10 !== null && score10 > 0) {
    return Math.min(5, Math.max(0, score10 / 2));
  }
  return 0;
}

function cleanUrlSegment(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(raw).trim();
  if (!cleaned) return '';
  return sliceCodePoints(cleaned, maxCodePoints).trim();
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
    const rawJson = await readJsonResponseSafely(res);
    if (generationAtStart !== panelLoadGeneration) return;
    const parsed = parseDealRadarFeedPayload(rawJson);
    if (!parsed) return;
    const {
      genuineDeals: deals,
      fakeSaleTraps: traps,
      priceSpreadLeaders: spreads,
    } = parsed;

    const uiLocale = t('langCode');
    const resolveRadarCurrency = (item: unknown) => {
      const rawCurrency = safeGetOwn(item, 'currency');
      if (typeof rawCurrency === 'string' && rawCurrency.trim()) {
        return safeString(rawCurrency, 16).trim();
      }
      return safeGetOwn(item, 'categorySlug') === 'bank-savings'
        ? 'PCT'
        : 'VND';
    };
    const sections: string[] = [];
    if (deals.length > 0) {
      sections.push(`
        <div class="card-title"><span aria-hidden="true">🔥 </span>${escapeHtml(t('radarDealsTitle'))}</div>
        ${deals
          .slice(0, 4)
          .map((d) => {
            const itemCurrency = resolveRadarCurrency(d);
            const rawProductHref = safeGetOwn(d, 'productHref');
            const productName = safeString(
              safeGetOwn(d, 'productName'),
              MAX_PANEL_TEXT_LENGTH
            );
            const platformText = safeString(
              safeGetOwn(d, 'platform'),
              64
            ).toUpperCase();
            const merchantName = safeString(
              safeGetOwn(d, 'merchantName'),
              MAX_SPEC_TEXT_LENGTH
            );
            const savingsVnd = safeFiniteNumber(
              safeGetOwn(d, 'savingsVsMedianVnd')
            );
            const savingsPct = safeFiniteNumber(
              safeGetOwn(d, 'savingsVsMedianPct')
            );
            const rawOfferUrl = safeGetOwn(d, 'offerUrl');
            const priceCurrent = safeFiniteNumber(
              safeGetOwn(d, 'priceCurrent')
            );
            return `
            <div class="offer-item">
              <div>
                <div class="offer-shop">
                  <a href="${resolveSafeApiRelativeUrl(settings.apiBaseUrl, typeof rawProductHref === 'string' ? rawProductHref : undefined)}" target="_blank" rel="noopener noreferrer" style="color:#f3f4f6;text-decoration:none;">
                    ${contentTextHtml(productName)}
                  </a>
                </div>
                <div class="offer-meta">
                  ${escapeHtml(platformText)} (${contentTextHtml(merchantName)}) - ${escapeHtml(t('radarSavings', [formatPrice(savingsVnd, itemCurrency, uiLocale), formatSafeNumber(savingsPct, { min: 0, max: 100 }, uiLocale)]))}
                </div>
              </div>
              <a href="${escapeSafeExternalHref(typeof rawOfferUrl === 'string' ? rawOfferUrl : undefined)}" target="_blank" rel="noopener noreferrer" class="offer-price" style="text-decoration:none;color:#34d399;">
                ${formatPrice(priceCurrent, itemCurrency, uiLocale)}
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
            const productName = safeString(
              safeGetOwn(s, 'productName'),
              MAX_PANEL_TEXT_LENGTH
            );
            const cheapestPlatform = safeString(
              safeGetOwn(s, 'cheapestPlatform'),
              64
            ).toUpperCase();
            const priciestPlatform = safeString(
              safeGetOwn(s, 'priciestPlatform'),
              64
            ).toUpperCase();
            const minPrice = safeFiniteNumber(safeGetOwn(s, 'minPrice'));
            const maxPrice = safeFiniteNumber(safeGetOwn(s, 'maxPrice'));
            const spreadVnd = safeFiniteNumber(safeGetOwn(s, 'spreadVnd'));
            const rawCheapestOfferUrl = safeGetOwn(s, 'cheapestOfferUrl');
            return `
            <div class="offer-item">
              <div>
                <div class="offer-shop">${contentTextHtml(productName)}</div>
                <div class="offer-meta" style="color:#93c5fd;">
                  ${escapeHtml(t('radarSpreadVersus', [cheapestPlatform, formatPrice(minPrice, itemCurrency, uiLocale), priciestPlatform, formatPrice(maxPrice, itemCurrency, uiLocale)]))}
                </div>
              </div>
              <a href="${escapeSafeExternalHref(typeof rawCheapestOfferUrl === 'string' ? rawCheapestOfferUrl : undefined)}" target="_blank" rel="noopener noreferrer" class="offer-price" style="text-decoration:none;color:#60a5fa;">
                ${escapeHtml(t('radarSpreadAmount', [formatPrice(spreadVnd, itemCurrency, uiLocale)]))}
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
            const productName = safeString(
              safeGetOwn(trap, 'productName'),
              MAX_PANEL_TEXT_LENGTH
            );
            const platformText = safeString(
              safeGetOwn(trap, 'platform'),
              64
            ).toUpperCase();
            const fakeMarkupPct = safeFiniteNumber(
              safeGetOwn(trap, 'fakeMarkupPct')
            );
            const priceOriginal = safeFiniteNumber(
              safeGetOwn(trap, 'priceOriginal')
            );
            const priceCurrent = safeFiniteNumber(
              safeGetOwn(trap, 'priceCurrent')
            );
            return `
            <div class="offer-item">
              <div>
                <div class="offer-shop">${contentTextHtml(productName)}</div>
                <div class="offer-meta" style="color:#fca5a5;">
                  ${escapeHtml(platformText)} - ${escapeHtml(t('radarTrapMarkup', [formatSafeNumber(fakeMarkupPct, { min: 0, max: 10000 }, uiLocale), formatPrice(priceOriginal, itemCurrency, uiLocale)]))}
                </div>
              </div>
              <span class="offer-price" style="color:#f87171;">${formatPrice(priceCurrent, itemCurrency, uiLocale)}</span>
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
    const rawJson = await readJsonResponseSafely(res);
    if (generationAtStart !== panelLoadGeneration) return;
    const allMerchants = parseMerchantTrustFeedPayload(rawJson);
    if (allMerchants.length === 0) return;

    const sorted = sortMerchantTrustFeed(allMerchants, platform);

    const uiLocale = t('langCode');
    slot.innerHTML = `
      <div class="card">
        <div class="card-title"><span aria-hidden="true">🛡️ </span>${escapeHtml(t('merchantDirTitle', [formatSafeNumber(allMerchants.length, { min: 0 }, uiLocale)]))}</div>
        ${sorted
          .slice(0, 5)
          .map((rawM) => {
            const merchantSegment =
              cleanUrlSegment(safeGetOwn(rawM, 'slug'), 200) ||
              cleanUrlSegment(safeGetOwn(rawM, 'id'), 200);
            const detailHref = resolveSafeApiRelativeUrl(
              settings.apiBaseUrl,
              merchantSegment
                ? `/merchants/${encodeSurrogateSafeUriComponent(merchantSegment)}`
                : '/merchants',
              '/merchants'
            );
            const m = Object.create(null) as {
              trust_score: number | null;
              risk_score: number | null;
              dosafe_risk_score: number | null;
              review_risk_score: number | null;
            };
            setOwnProperty(
              m,
              'trust_score',
              safeFiniteNumber(safeGetOwn(rawM, 'trust_score'))
            );
            setOwnProperty(
              m,
              'risk_score',
              safeFiniteNumber(safeGetOwn(rawM, 'risk_score'))
            );
            setOwnProperty(
              m,
              'dosafe_risk_score',
              safeFiniteNumber(safeGetOwn(rawM, 'dosafe_risk_score'))
            );
            setOwnProperty(
              m,
              'review_risk_score',
              safeFiniteNumber(safeGetOwn(rawM, 'review_risk_score'))
            );
            const trustColor =
              m.trust_score === null ? '#9ca3af' : merchantTrustColor(m);
            const merchantName = safeString(
              safeGetOwn(rawM, 'name'),
              MAX_SPEC_TEXT_LENGTH
            );
            const isOfficial = safeGetOwn(rawM, 'is_official') === true;
            const platformText = safeString(
              safeGetOwn(rawM, 'platform'),
              64
            ).toUpperCase();
            const productCount = safeFiniteNumber(
              safeGetOwn(rawM, 'product_count')
            );
            return `
              <div class="offer-item">
                <div>
                  <div class="offer-shop">
                    <a href="${detailHref}" target="_blank" rel="noopener noreferrer" style="color:#f3f4f6;text-decoration:none;">
                      ${contentTextHtml(merchantName)}
                    </a>
                    ${isOfficial ? officialBadgeHtml() : ''}
                  </div>
                  <div class="offer-meta">
                    ${escapeHtml(platformText)} (${escapeHtml(t('merchantProductCount', [formatSafeNumber(productCount, { min: 0 }, uiLocale)]))}) - ${escapeHtml(t('merchantScamRisk', [riskScoreText(m.dosafe_risk_score)]))} | ${escapeHtml(t('merchantReviewRisk', [riskScoreText(m.review_risk_score)]))}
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
        const storagePayload: Record<string, unknown> = {};
        setOwnProperty(storagePayload, PINNED_ALERTS_STORAGE_KEY, nextAlerts);
        await chrome.storage.local.set(storagePayload);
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
        const json: unknown = await readJsonResponseSafely(res);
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
  rawSignal: ExtractedPageProductSignal | null,
  rawLookup: ExtensionLookupData | null,
  settings: ExtensionSettings,
  onSelectVariant: (variantLabel: string) => void,
  options: { forceRefreshPinned?: boolean } = {}
): void {
  const signal = isPlainRecord(rawSignal)
    ? (rawSignal as unknown as ExtractedPageProductSignal)
    : null;
  const lookup = isPlainRecord(rawLookup)
    ? (rawLookup as unknown as ExtensionLookupData)
    : null;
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

  const rawSignalPlatform = safeGetOwn(signal, 'platform');
  const signalPlatform =
    typeof rawSignalPlatform === 'string'
      ? safeString(rawSignalPlatform, 64)
      : undefined;
  const signalTitle = safeString(
    safeGetOwn(signal, 'title'),
    MAX_PANEL_TEXT_LENGTH
  );
  const signalPrice = safeFiniteNumber(safeGetOwn(signal, 'price'));

  // Not found or an accessory: a short state with a search link, no product
  // card and no product buttons (DOS/Rate#1299). A failed lookup never gets
  // here; it renders an error card (DOS/Rate#1300).
  if (!lookup || isLookupWithoutProduct(lookup)) {
    const rawLookupAssessment = safeGetOwn(lookup, 'priceAssessment');
    const accessory = Boolean(
      lookup &&
      (safeGetOwn(lookup, 'isAccessoryOrPart') === true ||
        safeGetOwn(lookup, 'matchStatus') === 'accessory_skip' ||
        safeGetOwn(rawLookupAssessment, 'verdict') === 'accessory_skip')
    );
    root.innerHTML = `
      ${renderNotFoundHtml(signal, settings.apiBaseUrl, accessory)}
      <div id="deal-radar-slot"></div>
      <div id="merchant-trust-slot"></div>
    `;
    void fetchAndRenderDealRadar(settings);
    void fetchAndRenderMerchantTrustDirectory(settings, signalPlatform);
    return;
  }

  const uiLocale = t('langCode');
  const rawAssessment = safeGetOwn(lookup, 'priceAssessment');
  const assessment = isPlainRecord(rawAssessment)
    ? (rawAssessment as unknown as NonNullable<
        ExtensionLookupData['priceAssessment']
      >)
    : null;
  let lookupCurrency: ReturnType<typeof resolveLookupPriceCurrency> = 'VND';
  try {
    lookupCurrency = resolveLookupPriceCurrency(lookup);
  } catch {
    lookupCurrency = 'VND';
  }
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
    'hospitals-clinics': 'categoryHospitalsClinics',
    schools: 'categorySchools',
  };
  const rawCategorySlugVal = safeGetOwn(lookup, 'categorySlug');
  const rawCategorySlug =
    typeof rawCategorySlugVal === 'string' && rawCategorySlugVal
      ? rawCategorySlugVal
      : 'smartphones';
  const categorySlug: CanonicalCategorySlug = Object.hasOwn(
    categoryNameMap,
    rawCategorySlug
  )
    ? (rawCategorySlug as CanonicalCategorySlug)
    : 'smartphones';
  const rawEntityType = safeGetOwn(lookup, 'entityType');
  const entityType =
    typeof rawEntityType === 'string'
      ? (rawEntityType as ExtensionLookupData['entityType'])
      : undefined;
  const isNonRetail = isNonRetailEntity({
    entityType,
    categorySlug,
  });
  // The verdict in the extension's language (DOS/Rate#1326).
  const verdict =
    isNonRetail || !assessment
      ? { label: '', explanation: '' }
      : verdictTexts(assessment, lookupCurrency);
  const rawMaster = safeGetOwn(lookup, 'masterProduct');
  const master = isPlainRecord(rawMaster)
    ? (rawMaster as unknown as NonNullable<
        ExtensionLookupData['masterProduct']
      >)
    : null;
  const rawReviews = safeGetOwn(lookup, 'reviewSummary');
  const reviews = isPlainRecord(rawReviews)
    ? (rawReviews as unknown as ExtensionLookupData['reviewSummary'])
    : null;
  const rawMerchant = safeGetOwn(lookup, 'merchantProfile');
  interface CleanMerchantProfile {
    trust_score: number | null;
    risk_score: number | null;
    dosafe_risk_score: number | null;
    review_risk_score: number | null;
  }
  let merchant: CleanMerchantProfile | null = null;
  if (isPlainRecord(rawMerchant)) {
    const cleanMerchant = Object.create(null) as CleanMerchantProfile;
    setOwnProperty(
      cleanMerchant,
      'trust_score',
      safeFiniteNumber(safeGetOwn(rawMerchant, 'trust_score'))
    );
    setOwnProperty(
      cleanMerchant,
      'risk_score',
      safeFiniteNumber(safeGetOwn(rawMerchant, 'risk_score'))
    );
    setOwnProperty(
      cleanMerchant,
      'dosafe_risk_score',
      safeFiniteNumber(safeGetOwn(rawMerchant, 'dosafe_risk_score'))
    );
    setOwnProperty(
      cleanMerchant,
      'review_risk_score',
      safeFiniteNumber(safeGetOwn(rawMerchant, 'review_risk_score'))
    );
    merchant = cleanMerchant;
  }

  const variantButtonsHtml = isNonRetail
    ? ''
    : renderVariantPickerHtml(lookup, uiLocale);

  const rawKeySpecs = safeGetOwn(master, 'key_specs');
  const keySpecs = isPlainRecord(rawKeySpecs) ? rawKeySpecs : null;
  const specScreen = safeString(
    safeGetOwn(keySpecs, 'screen'),
    MAX_SPEC_TEXT_LENGTH
  ).trim();
  const specChip = safeString(
    safeGetOwn(keySpecs, 'chip'),
    MAX_SPEC_TEXT_LENGTH
  ).trim();
  const specCamera = safeString(
    safeGetOwn(keySpecs, 'camera'),
    MAX_SPEC_TEXT_LENGTH
  ).trim();
  const specBattery = safeString(
    safeGetOwn(keySpecs, 'battery'),
    MAX_SPEC_TEXT_LENGTH
  ).trim();
  const keySpecsHtml =
    specScreen || specChip || specCamera || specBattery
      ? `
      <div class="card">
        <div class="card-title">${escapeHtml(t('keySpecsTitle'))}</div>
        <div class="stats-grid">
          ${
            specScreen
              ? `<div class="stat-box"><div class="stat-label">${escapeHtml(t('specScreen'))}</div><div class="stat-val" style="font-size: 13px;"${contentLangAttr(specScreen)}>${escapeHtml(specScreen)}</div></div>`
              : ''
          }
          ${
            specChip
              ? `<div class="stat-box"><div class="stat-label">${escapeHtml(t('specChip'))}</div><div class="stat-val" style="font-size: 13px;"${contentLangAttr(specChip)}>${escapeHtml(specChip)}</div></div>`
              : ''
          }
          ${
            specCamera
              ? `<div class="stat-box"><div class="stat-label">${escapeHtml(t('specCamera'))}</div><div class="stat-val" style="font-size: 13px;"${contentLangAttr(specCamera)}>${escapeHtml(specCamera)}</div></div>`
              : ''
          }
          ${
            specBattery
              ? `<div class="stat-box"><div class="stat-label">${escapeHtml(t('specBattery'))}</div><div class="stat-val" style="font-size: 13px;"${contentLangAttr(specBattery)}>${escapeHtml(specBattery)}</div></div>`
              : ''
          }
        </div>
      </div>
    `
      : '';

  const allOffersCollected: ExtensionLookupData['allOffers'] = [];
  forEachOwnArrayItem(
    safeGetOwn(lookup, 'allOffers'),
    MAX_OFFERS_ITEMS,
    (item) => {
      if (isPlainRecord(item)) {
        allOffersCollected.push(
          item as unknown as ExtensionLookupData['allOffers'][number]
        );
      }
    }
  );
  const topOffersCollected: ExtensionLookupData['topCheaperOffers'] = [];
  if (allOffersCollected.length === 0) {
    forEachOwnArrayItem(
      safeGetOwn(lookup, 'topCheaperOffers'),
      MAX_OFFERS_ITEMS,
      (item) => {
        if (isPlainRecord(item)) {
          topOffersCollected.push(
            item as unknown as ExtensionLookupData['topCheaperOffers'][number]
          );
        }
      }
    );
  }
  const offersList =
    allOffersCollected.length > 0 ? allOffersCollected : topOffersCollected;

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

  const rawPriceHistory = safeGetOwn(lookup, 'priceHistory');
  const priceHistory = isPlainRecord(rawPriceHistory) ? rawPriceHistory : null;
  const historyPoints = safeGetOwn(priceHistory, 'points') as
    NonNullable<ExtensionLookupData['priceHistory']>['points'] | undefined;
  const historyLow = safeFiniteNumber(
    safeGetOwn(priceHistory, 'lowestEverPrice')
  );
  const historyHigh = safeFiniteNumber(
    safeGetOwn(priceHistory, 'highestEverPrice')
  );
  const historyHtml =
    !isNonRetail && priceHistory
      ? `
      <div class="card">
        <div class="card-title">${escapeHtml(t('historyTitle'))}</div>
        ${buildSvgSparkline(historyPoints ?? [])}
        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('historyLow'))}</div>
            <div class="stat-val" style="color: #34d399;">${formatPrice(historyLow, lookupCurrency, uiLocale)}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('historyHigh'))}</div>
            <div class="stat-val">${formatPrice(historyHigh, lookupCurrency, uiLocale)}</div>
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
    const key = Object.hasOwn(focusLabelMap, criterion)
      ? focusLabelMap[criterion]
      : undefined;
    return key ? t(key) : criterion;
  };

  const standings: Record<string, unknown>[] = [];
  forEachOwnArrayItem(
    safeGetOwn(lookup, 'leaderboardStandings'),
    MAX_STANDINGS_ITEMS,
    (item) => {
      if (isPlainRecord(item)) {
        standings.push(item);
      }
    }
  );
  const overallBadge =
    standings.find((b) => safeGetOwn(b, 'criterion') === 'combined') ||
    standings[0] ||
    null;
  const subBadges = standings.filter(
    (b) => safeGetOwn(b, 'criterion') !== 'combined'
  );
  const leaderboardCardHtml = overallBadge
    ? `
      <div class="card">
        <div class="card-title">${escapeHtml(t('leaderboardCardTitle', [t(categoryNameMap[categorySlug] ?? 'categoryFallback')]))}</div>
        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('leaderboardRank'))}</div>
            <div class="stat-val" style="color: #ff6b6b;">#${formatSafeNumber(safeFiniteNumber(safeGetOwn(overallBadge, 'rank')), { min: 1 }, uiLocale)} / ${formatSafeNumber(safeFiniteNumber(safeGetOwn(overallBadge, 'totalInCategory')), { min: 1 }, uiLocale)}</div>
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
                  .map((sr) => {
                    const srRank = safeFiniteNumber(safeGetOwn(sr, 'rank'));
                    const srCriterion = safeString(
                      safeGetOwn(sr, 'criterion'),
                      64
                    );
                    return `<span style="font-size: 13px;background:#181c24;border:1px solid #2a2f3a;color:#e5e7eb;padding:3px 7px;border-radius:6px;"><span aria-hidden="true">🏆 </span>#${formatSafeNumber(srRank, { min: 1 }, uiLocale)} ${escapeHtml(focusLabel(srCriterion))} (★ ${formatSafeNumber(resolveStandingScore5(sr), { min: 0, max: 5, decimals: 1 }, uiLocale)})</span>`;
                  })
                  .join('')}
              </div>`
            : ''
        }
      </div>
    `
    : '';

  const rawDetailUrl = safeGetOwn(lookup, 'productDetailUrl');
  const detailUrl = resolveSafeApiRelativeUrl(
    settings.apiBaseUrl,
    typeof rawDetailUrl === 'string' ? rawDetailUrl : undefined,
    `/${categorySlug}`
  );
  const rawCompareUrl = safeGetOwn(lookup, 'compareUrl');
  const compareUrl = resolveSafeApiRelativeUrl(
    settings.apiBaseUrl,
    typeof rawCompareUrl === 'string' ? rawCompareUrl : undefined,
    // The compare page reads `category` (DOS/Rate#1299).
    `/compare?category=${categorySlug}`
  );
  const rawLeaderboardUrl = safeGetOwn(lookup, 'leaderboardUrl');
  const leaderboardUrl = resolveSafeApiRelativeUrl(
    settings.apiBaseUrl,
    typeof rawLeaderboardUrl === 'string' ? rawLeaderboardUrl : undefined,
    `/leaderboard?cat=${categorySlug}`
  );
  const rawVersusUrl = safeGetOwn(lookup, 'versusUrl');
  const versusUrl =
    typeof rawVersusUrl === 'string' && rawVersusUrl
      ? resolveSafeApiRelativeUrl(
          settings.apiBaseUrl,
          rawVersusUrl,
          `/compare?category=${categorySlug}`
        )
      : null;
  const rawInspectTarget =
    cleanUrlSegment(safeGetOwn(signal, 'canonicalUrl'), 2048) ||
    cleanUrlSegment(safeGetOwn(master, 'slug'), 200) ||
    cleanUrlSegment(signalTitle, 500);
  const inspectUrl = resolveSafeApiRelativeUrl(
    settings.apiBaseUrl,
    rawInspectTarget
      ? `/inspect?q=${encodeSurrogateSafeUriComponent(rawInspectTarget)}`
      : '/inspect',
    '/inspect'
  );
  // Alerts are per size: an Item page with no stated size adds nothing until
  // a size is picked (DOS/Rate#1158).
  const rawLookupItem = safeGetOwn(lookup, 'item');
  const lookupItem = isPlainRecord(rawLookupItem) ? rawLookupItem : null;
  const rawSelectedVariant = safeGetOwn(lookup, 'selectedVariant');
  const selectedVariant =
    typeof rawSelectedVariant === 'string' ? rawSelectedVariant : null;
  const sizeUnknown = Boolean(lookupItem) && !selectedVariant;
  const watchlistSlug = !sizeUnknown
    ? cleanUrlSegment(safeGetOwn(master, 'slug'), 200)
    : '';
  const watchlistUrl = resolveSafeApiRelativeUrl(
    settings.apiBaseUrl,
    watchlistSlug
      ? `/watchlist?add=${encodeSurrogateSafeUriComponent(watchlistSlug)}`
      : '/watchlist',
    '/watchlist'
  );

  const rawRadarSig = isNonRetail ? null : safeGetOwn(lookup, 'radarSignal');
  interface CleanRadarSig {
    verdict: unknown;
    genuineDeal: { verdict: unknown } | null;
    savingsPct: number | null;
    fakeMarkupPct: number | null;
    spreadPct: number | null;
  }
  let radarSig: CleanRadarSig | null = null;
  if (isPlainRecord(rawRadarSig)) {
    const cleanRadar = Object.create(null) as CleanRadarSig;
    const rawGenuineDeal = safeGetOwn(rawRadarSig, 'genuineDeal');
    let cleanGenuineDeal: { verdict: unknown } | null = null;
    if (isPlainRecord(rawGenuineDeal)) {
      cleanGenuineDeal = Object.create(null) as { verdict: unknown };
      setOwnProperty(
        cleanGenuineDeal,
        'verdict',
        safeGetOwn(rawGenuineDeal, 'verdict')
      );
    }
    setOwnProperty(cleanRadar, 'verdict', safeGetOwn(rawRadarSig, 'verdict'));
    setOwnProperty(cleanRadar, 'genuineDeal', cleanGenuineDeal);
    setOwnProperty(
      cleanRadar,
      'savingsPct',
      safeFiniteNumber(safeGetOwn(rawRadarSig, 'savingsPct'))
    );
    setOwnProperty(
      cleanRadar,
      'fakeMarkupPct',
      safeFiniteNumber(safeGetOwn(rawRadarSig, 'fakeMarkupPct'))
    );
    setOwnProperty(
      cleanRadar,
      'spreadPct',
      safeFiniteNumber(safeGetOwn(rawRadarSig, 'spreadPct'))
    );
    radarSig = cleanRadar;
  }
  const radarSpreadPct = radarSig?.spreadPct ?? null;
  const radarPillHtml = radarSig
    ? radarSig.verdict === 'genuine_deal'
      ? // Only a 3+ offer floor is the multi-platform floor; fewer offers are
        // just below the median (DOS/Rate#1145).
        radarSig.genuineDeal?.verdict === 'genuine_all_time_low'
        ? `<span class="verdict-pill verdict-genuine_deal" style="margin-left:6px;"><span aria-hidden="true">🔥 </span>${escapeHtml(t('radarPillDeal', [formatSafeNumber(radarSig.savingsPct, { min: 0, max: 100 }, uiLocale)]))}</span>`
        : `<span class="verdict-pill verdict-genuine_deal" style="margin-left:6px;"><span aria-hidden="true">✅ </span>${escapeHtml(t('radarPillBelowMedian', [formatSafeNumber(radarSig.savingsPct, { min: 0, max: 100 }, uiLocale)]))}</span>`
      : radarSig.verdict === 'fake_sale_trap'
        ? `<span class="verdict-pill verdict-inflated_fake_sale" style="margin-left:6px;"><span aria-hidden="true">🚨 </span>${escapeHtml(t('radarPillTrap', [formatSafeNumber(radarSig.fakeMarkupPct, { min: 0, max: 10000 }, uiLocale)]))}</span>`
        : radarSpreadPct !== null && radarSpreadPct >= 5
          ? `<span class="verdict-pill" style="margin-left:6px;background:#1e293b;color:#38bdf8;border:1px solid #0284c7;"><span aria-hidden="true">📊 </span>${escapeHtml(t('radarPillSpread', [formatSafeNumber(radarSpreadPct, { min: 0, max: 10000 }, uiLocale)]))}</span>`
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
    entityType,
    categorySlug,
    item: lookupItem as unknown as ExtensionLookupData['item'],
    selectedVariant,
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
        entityType,
        categorySlug,
        locale: uiLocale,
      })
    : '';

  const lookupItemName = safeString(
    safeGetOwn(lookupItem, 'name'),
    MAX_PANEL_TEXT_LENGTH
  );
  const entityName = safeString(
    (sizeUnknown
      ? lookupItemName
      : resolveExtensionMasterDisplayName(master)) || signalTitle,
    MAX_PANEL_TEXT_LENGTH
  );
  const assessmentImplausiblyLow =
    safeGetOwn(assessment, 'implausiblyLow') === true;
  const rawAssessmentVerdict = safeGetOwn(assessment, 'verdict');
  const assessmentObservedPrice = safeFiniteNumber(
    safeGetOwn(assessment, 'observedPrice')
  );
  const assessmentMedianPrice = safeFiniteNumber(
    safeGetOwn(assessment, 'marketMedianPrice')
  );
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
          assessmentImplausiblyLow
            ? 'implausibly_low'
            : sanitizeVerdictClassSuffix(
                typeof rawAssessmentVerdict === 'string'
                  ? rawAssessmentVerdict
                  : ''
              )
        }">${contentTextHtml(verdict.label)}</span>
        ${radarPillHtml}
      </div>
      <div class="product-name">${contentTextHtml(entityName)}</div>
      <p style="color: #d1d5db; font-size: 13px;">${contentTextHtml(verdict.explanation)}</p>
      <div class="stats-grid">
        <div class="stat-box">
          <div class="stat-label">${escapeHtml(t('observedPrice'))}</div>
          <div class="stat-val">${formatPrice(assessmentObservedPrice ?? signalPrice, lookupCurrency, uiLocale)}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">${escapeHtml(t('marketMedian'))}</div>
          <div class="stat-val">${formatPrice(assessmentMedianPrice, lookupCurrency, uiLocale)}</div>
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
    void fetchAndRenderMerchantTrustDirectory(settings, signalPlatform);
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
            productName: safeString(
              (sizeUnknown
                ? lookupItemName
                : resolveExtensionMasterDisplayName(master)) || signalTitle,
              MAX_PANEL_TEXT_LENGTH
            ),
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
    const rawRes: unknown = await chrome.runtime.sendMessage({
      type: 'RATE_SIDEPANEL_FETCH_FULL',
      selectedVariant: selectedVariant ?? null,
    });
    if (generation !== panelLoadGeneration) return;
    const res = isPlainRecord(rawRes) ? rawRes : null;
    if (safeGetOwn(res, 'stale') === true) {
      if (staleRetriesLeft > 0) {
        void loadSidePanel(undefined, staleRetriesLeft - 1, options);
      }
      return;
    }

    const rawSettingsVal = safeGetOwn(res, 'settings');
    const rawSettings = isPlainRecord(rawSettingsVal) ? rawSettingsVal : null;
    const rawApiBase = safeGetOwn(rawSettings, 'apiBaseUrl');
    const rawOptIn = safeGetOwn(rawSettings, 'crowdContributeOptIn');
    const rawCheckoutGuard = safeGetOwn(rawSettings, 'checkoutGuardEnabled');
    const settings: ExtensionSettings = {
      apiBaseUrl: normalizeAllowedApiBaseUrl(
        typeof rawApiBase === 'string' ? rawApiBase : null
      ),
      crowdContributeOptIn: rawOptIn === true,
      checkoutGuardEnabled: rawCheckoutGuard !== false,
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
      if (typeof rawCheckoutGuard === 'boolean') {
        lastConfirmedCheckoutGuard = rawCheckoutGuard;
        if (chkCheckoutGuard) {
          chkCheckoutGuard.checked = lastConfirmedCheckoutGuard;
        }
      } else if (checkoutGuardHydrated && chkCheckoutGuard) {
        chkCheckoutGuard.checked = lastConfirmedCheckoutGuard;
      }
    }

    if (apiBaseMutationSeq === apiSeqAtStart && apiBaseSaveInFlight === 0) {
      if (typeof rawApiBase === 'string' && rawApiBase.trim()) {
        lastConfirmedApiBaseUrl = settings.apiBaseUrl;
      }
      if (inpApiBase && !inpApiBase.value.trim()) {
        inpApiBase.value = lastConfirmedApiBaseUrl;
      }
    }

    const resSignalVal = safeGetOwn(res, 'signal');
    const resSignal = isPlainRecord(resSignalVal)
      ? (resSignalVal as unknown as ExtractedPageProductSignal)
      : null;
    const resDataVal = safeGetOwn(res, 'data');
    const resData = isPlainRecord(resDataVal)
      ? (resDataVal as unknown as ExtensionLookupData)
      : null;

    if (safeGetOwn(res, 'ok') === false) {
      const errStatus = safeFiniteNumber(safeGetOwn(res, 'status'));
      const errTitle = safeGetOwn(resSignal, 'title');
      const errRetryAfter = safeFiniteNumber(
        safeGetOwn(res, 'retryAfterSeconds')
      );
      renderLookupError(
        root,
        errStatus,
        typeof errTitle === 'string' ? errTitle : null,
        () => {
          void loadSidePanel(selectedVariant);
        },
        errRetryAfter
      );
      return;
    }

    renderPanelContent(
      root,
      resSignal,
      resData,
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
  const cleanQuery = safeString(query, MAX_QUERY_LENGTH).trim();
  if (!root || !cleanQuery) return;
  const generation = ++panelLoadGeneration;

  root.innerHTML = `
    <div class="card">
      <p style="color: #9ca3af;">${escapeHtml(t('quickLookupLoading', [cleanQuery]))}</p>
    </div>
  `;

  try {
    const rawRes: unknown = await chrome.runtime.sendMessage({
      type: 'RATE_SIDEPANEL_QUICK_QUERY',
      query: cleanQuery,
    });
    if (generation !== panelLoadGeneration) return;
    const res = isPlainRecord(rawRes) ? rawRes : null;

    const rawSettingsVal = safeGetOwn(res, 'settings');
    const rawSettings = isPlainRecord(rawSettingsVal) ? rawSettingsVal : null;
    const rawApiBase = safeGetOwn(rawSettings, 'apiBaseUrl');
    const settings: ExtensionSettings = {
      apiBaseUrl: normalizeAllowedApiBaseUrl(
        typeof rawApiBase === 'string' ? rawApiBase : null
      ),
      crowdContributeOptIn:
        safeGetOwn(rawSettings, 'crowdContributeOptIn') === true,
      checkoutGuardEnabled:
        safeGetOwn(rawSettings, 'checkoutGuardEnabled') !== false,
    };

    const resSignalVal = safeGetOwn(res, 'signal');
    const resSignal = isPlainRecord(resSignalVal)
      ? (resSignalVal as unknown as ExtractedPageProductSignal)
      : null;
    const resDataVal = safeGetOwn(res, 'data');
    const resData = isPlainRecord(resDataVal)
      ? (resDataVal as unknown as ExtensionLookupData)
      : null;

    if (safeGetOwn(res, 'ok') === false) {
      const errStatus = safeFiniteNumber(safeGetOwn(res, 'status'));
      const errTitle = safeGetOwn(resSignal, 'title');
      const errRetryAfter = safeFiniteNumber(
        safeGetOwn(res, 'retryAfterSeconds')
      );
      renderLookupError(
        root,
        errStatus,
        typeof errTitle === 'string' ? errTitle : cleanQuery,
        () => {
          void runQuickQuery(cleanQuery);
        },
        errRetryAfter
      );
      return;
    }

    renderPanelContent(root, resSignal, resData, settings, (variantLabel) => {
      void loadSidePanel(variantLabel);
    });
  } catch {
    if (generation !== panelLoadGeneration) return;
    renderLookupError(root, null, cleanQuery, () => {
      void runQuickQuery(cleanQuery);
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

  const finishStorageHydration = (rawStored: unknown) => {
    const stored = isPlainRecord(rawStored) ? rawStored : null;
    if (!apiBaseHydrated) {
      apiBaseHydrated = true;
      const storedApiBase = safeGetOwn(stored, 'apiBaseUrl');
      if (
        apiBaseMutationSeq === 0 &&
        apiBaseSaveInFlight === 0 &&
        typeof storedApiBase === 'string' &&
        storedApiBase.trim()
      ) {
        const normalized = normalizeAllowedApiBaseUrl(storedApiBase);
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
        safeGetOwn(stored, PINNED_ALERTS_STORAGE_KEY)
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
        lastConfirmedCheckoutGuard =
          safeGetOwn(stored, 'checkoutGuardEnabled') !== false;
        if (chkCheckoutGuard) {
          chkCheckoutGuard.checked = lastConfirmedCheckoutGuard;
        }
      }
    }

    if (!consentHydrated) {
      const buffered = bufferedConsentUpdate;
      bufferedConsentUpdate = null;
      sawRawConsentStorage = true;
      const baseOptIn = safeGetOwn(stored, 'crowdContributeOptIn') === true;
      const rawBaseVersion = safeFiniteNumber(
        safeGetOwn(stored, 'crowdConsentVersion')
      );
      const baseVersion = rawBaseVersion !== null ? rawBaseVersion : 0;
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
    if (!isPlainRecord(changes)) return;
    if (areaName === 'session') {
      if (safeGetOwn(changes, 'lookup_tab_latest')) {
        void loadSidePanel();
      }
      return;
    }
    if (areaName !== 'local') return;

    const apiBaseChange = safeGetOwn(changes, 'apiBaseUrl');
    if (apiBaseChange !== undefined) {
      const rawNewApiBase = safeGetOwn(apiBaseChange, 'newValue');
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

    const pinnedAlertsChange = safeGetOwn(changes, PINNED_ALERTS_STORAGE_KEY);
    if (pinnedAlertsChange !== undefined) {
      const incomingPins = sanitizePinnedAlerts(
        safeGetOwn(pinnedAlertsChange, 'newValue')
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

    const checkoutGuardChange = safeGetOwn(changes, 'checkoutGuardEnabled');
    if (checkoutGuardChange !== undefined) {
      checkoutGuardHydrated = true;
      lastConfirmedCheckoutGuard =
        safeGetOwn(checkoutGuardChange, 'newValue') !== false;
      if (checkoutGuardSaveInFlight === 0) {
        checkoutGuardMutationSeq += 1;
        if (chkCheckoutGuard) {
          chkCheckoutGuard.checked = lastConfirmedCheckoutGuard;
        }
      }
    }

    const optInChange = safeGetOwn(changes, 'crowdContributeOptIn');
    const versionChange = safeGetOwn(changes, 'crowdConsentVersion');
    const hasOptIn = optInChange !== undefined;
    const hasVersion = versionChange !== undefined;
    if (!hasOptIn && !hasVersion) return;

    consentMutationSeq += 1;
    sawRawConsentStorage = true;
    const nextOptInValue = safeGetOwn(optInChange, 'newValue') === true;
    const rawNextVersion = safeFiniteNumber(
      safeGetOwn(versionChange, 'newValue')
    );
    const nextVersionValue = rawNextVersion !== null ? rawNextVersion : 0;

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
      const rawRes: unknown = await chrome.runtime.sendMessage({
        type: 'RATE_UPDATE_SETTINGS',
        crowdContributeOptIn: desired,
      });
      const res = isPlainRecord(rawRes) ? rawRes : null;
      const resSettings = safeGetOwn(res, 'settings');
      const confirmedOptIn = safeGetOwn(resSettings, 'crowdContributeOptIn');
      if (
        !res ||
        safeGetOwn(res, 'ok') === false ||
        typeof confirmedOptIn !== 'boolean' ||
        confirmedOptIn !== desired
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
      const rawRes: unknown = await chrome.runtime.sendMessage({
        type: 'RATE_UPDATE_SETTINGS',
        checkoutGuardEnabled: desired,
      });
      const res = isPlainRecord(rawRes) ? rawRes : null;
      const resSettings = safeGetOwn(res, 'settings');
      const confirmedCheckoutGuard = safeGetOwn(
        resSettings,
        'checkoutGuardEnabled'
      );
      if (
        !res ||
        safeGetOwn(res, 'ok') === false ||
        typeof confirmedCheckoutGuard !== 'boolean' ||
        confirmedCheckoutGuard !== desired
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
      const rawUpdated: unknown = await chrome.runtime.sendMessage({
        type: 'RATE_UPDATE_SETTINGS',
        apiBaseUrl: requestedApiBase,
      });
      const updated = isPlainRecord(rawUpdated) ? rawUpdated : null;
      const updatedSettings = safeGetOwn(updated, 'settings');
      const updatedApiBase = safeGetOwn(updatedSettings, 'apiBaseUrl');
      if (
        !updated ||
        safeGetOwn(updated, 'ok') === false ||
        typeof updatedApiBase !== 'string' ||
        !updatedApiBase.trim()
      ) {
        throw new Error('API base URL update failed');
      }
      const savedApiBase = normalizeAllowedApiBaseUrl(updatedApiBase);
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
