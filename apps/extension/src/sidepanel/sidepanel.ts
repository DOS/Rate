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
  createBoundedTimeoutSignal,
  readBoundedJsonResponse,
  releaseResponseBody,
} from '../bounded-json.js';
import {
  encodeSurrogateSafeUriComponent,
  sliceCodePoints,
  stripLoneSurrogates,
} from '../surrogate-safe.js';
import {
  applyDocumentMessages,
  contentLangAttr,
  contentTextHtml,
  hydrateUiLocale,
  parseUiLocale,
  resolveExtensionMasterDisplayName,
  saveUiLocale,
  setUiLocale,
  t,
  tHtml,
  UI_LOCALE_STORAGE_KEY,
  type ExtensionUiLocale,
  type MessageKey,
} from '../i18n.js';
import {
  applyLivePricesToPinnedAlerts,
  bindMerchantLogoErrorFallback,
  buildOfferOutboundAriaLabel,
  buildSvgSparkline,
  classifyLookupFailure,
  computeDefaultAlertTargetVnd,
  escapeHtml,
  extractLivePricesFromWatchlistResponse,
  isLookupWithoutProduct,
  merchantTrustColor,
  parseDealRadarFeedPayload,
  parseMerchantTrustFeedPayload,
  PINNED_ALERTS_STORAGE_KEY,
  removePinnedAlertBySlug,
  renderActionRowsHtml,
  renderLookupErrorHtml,
  renderMerchantTrustDirectoryCardHtml,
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
} from './panel-view.js';
import {
  createBuyOrWaitRequestTracker,
  fetchBuyOrWaitAdvice,
  getBuyOrWaitCopy,
  renderBuyOrWaitCardHtml,
  shouldFetchBuyOrWait,
  type BuyOrWaitAdvicePayload,
} from './buy-or-wait-view.js';
import {
  getBuyOrWaitHandoffCopy,
  isSmartTargetReached,
  SMART_TARGET_MIN_FLOOR_VND,
  SMART_TARGET_STEP_PCT,
  stepSmartTargetPriceVnd,
} from './buy-or-wait-handoff.js';
import {
  createAiDealDigestRequestTracker,
  fetchAiDealDigest,
  renderAiDealDigestStripHtml,
  shouldFetchAiDealDigest,
} from './ai-deal-digest-view.js';
import { verdictTexts } from '../verdict-display.js';

const MAX_STANDINGS_ITEMS = 20;
const MAX_OFFERS_ITEMS = 200;
const MAX_QUERY_LENGTH = 500;
const MAX_PANEL_TEXT_LENGTH = 500;
const MAX_SPEC_TEXT_LENGTH = 200;
const MAX_RETRY_AFTER_SECONDS = 86_400;
const MAX_JSON_RESPONSE_BYTES = 512 * 1024;
const UI_THEME_STORAGE_KEY = 'uiTheme';

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SOCIAL_ELIGIBILITY_ERROR_CODES = new Set([
  'ACCOUNT_ANONYMOUS',
  'ACCOUNT_UNCONFIRMED',
  'ACCOUNT_TOO_NEW',
  'ACCOUNT_INELIGIBLE',
]);
const BAIT_REPORT_ELIGIBILITY_ERROR_CODES = new Set([
  'REPORTER_NOT_ELIGIBLE',
  ...SOCIAL_ELIGIBILITY_ERROR_CODES,
]);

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
  if (typeof key === 'string' && UNSAFE_OBJECT_KEYS.has(key)) {
    return;
  }
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function safeFiniteNumber(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Object.is(value, -0)
  ) {
    return null;
  }
  return value;
}

function safeBoundedNumber(
  value: unknown,
  min: number,
  max: number
): number | null {
  const n = safeFiniteNumber(value);
  if (n === null || n < min || n > max) {
    return null;
  }
  return n;
}

function safeNonNegativePrice(value: unknown): number | null {
  return safeBoundedNumber(value, 0, Number.MAX_SAFE_INTEGER);
}

function safePositivePrice(value: unknown): number | null {
  const n = safeFiniteNumber(value);
  if (n === null || n <= 0 || n > Number.MAX_SAFE_INTEGER) {
    return null;
  }
  return n;
}

function safeNonNegativeSafeInt(
  value: unknown,
  max = Number.MAX_SAFE_INTEGER
): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < 0 ||
    value > max
  ) {
    return null;
  }
  return value;
}

function safePositiveSafeInt(
  value: unknown,
  max = Number.MAX_SAFE_INTEGER
): number | null {
  const n = safeNonNegativeSafeInt(value, max);
  return n !== null && n >= 1 ? n : null;
}

function safeHttpStatus(value: unknown): number | null {
  const n = safePositiveSafeInt(value, 599);
  return n !== null && n >= 100 ? n : null;
}

function safeRetryAfterSeconds(value: unknown): number | null {
  const n = safeFiniteNumber(value);
  if (n === null || n <= 0 || n > MAX_RETRY_AFTER_SECONDS) {
    return null;
  }
  return n;
}

function safeTimestampMs(): number | null {
  try {
    return safeNonNegativeSafeInt(Date.now());
  } catch {
    return null;
  }
}

function safeString(
  value: unknown,
  maxCodePoints = MAX_PANEL_TEXT_LENGTH
): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripLoneSurrogates(value).replace(/\p{Cc}+/gu, '');
  const safeLimit = safePositiveSafeInt(maxCodePoints) ?? MAX_PANEL_TEXT_LENGTH;
  return sliceCodePoints(cleaned, safeLimit);
}

function sanitizeSafeHttpUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const cleaned = stripLoneSurrogates(rawUrl)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned || cleaned.length > 2048 || /\s/.test(cleaned)) return '';
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username || parsed.password) {
      return '';
    }
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..')
    ) {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

function decodeHtmlHrefEntities(href: string): string {
  return href.replace(
    /&(?:amp|#39|quot|lt|gt);/g,
    (entity) =>
      ({
        '&amp;': '&',
        '&#39;': "'",
        '&quot;': '"',
        '&lt;': '<',
        '&gt;': '>',
      })[entity] ?? entity
  );
}

function toSafeDomExternalHref(
  rawUrl: string | null | undefined,
  fallbackUrl = DEFAULT_API_BASE_URL
): string {
  const unescapedRaw =
    typeof rawUrl === 'string' ? decodeHtmlHrefEntities(rawUrl) : rawUrl;
  const unescapedFallback = decodeHtmlHrefEntities(fallbackUrl);
  const escaped = escapeSafeExternalHref(unescapedRaw, unescapedFallback);
  if (!escaped) return '';
  return sanitizeSafeHttpUrl(decodeHtmlHrefEntities(escaped));
}

function normalizeExtensionSettings(raw: unknown): ExtensionSettings {
  const rec = isPlainRecord(raw) ? raw : null;
  const rawApiBase = safeGetOwn(rec, 'apiBaseUrl');
  return {
    apiBaseUrl: normalizeAllowedApiBaseUrl(
      typeof rawApiBase === 'string' ? rawApiBase : null
    ),
    crowdContributeOptIn: safeGetOwn(rec, 'crowdContributeOptIn') === true,
    checkoutGuardEnabled: safeGetOwn(rec, 'checkoutGuardEnabled') !== false,
  };
}

function safeGetElementById(id: string): HTMLElement | null {
  try {
    if (
      typeof document === 'undefined' ||
      typeof document.getElementById !== 'function'
    ) {
      return null;
    }
    return document.getElementById(id);
  } catch {
    return null;
  }
}

function safeQuerySelectorAll<T extends Element>(
  root: ParentNode | null | undefined,
  selector: string
): T[] {
  if (!root) return [];
  try {
    if (typeof root.querySelectorAll !== 'function') return [];
    const rawList = root.querySelectorAll<T>(selector);
    if (!rawList) return [];
    const results: T[] = [];
    const len = safeNonNegativeSafeInt(rawList.length, 500) ?? 0;
    for (let i = 0; i < len; i += 1) {
      try {
        const item = rawList[i];
        if (item) results.push(item);
      } catch {
        // Ignore throwing element getters in poisoned NodeLists.
      }
    }
    return results;
  } catch {
    return [];
  }
}

function safeGetAttribute(
  el: Element | null | undefined,
  attr: string
): string | null {
  if (!el) return null;
  try {
    if (typeof el.getAttribute !== 'function') return null;
    const val = el.getAttribute(attr);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function forEachOwnArrayItem(
  raw: unknown,
  maxItems: number,
  visitor: (item: unknown, index: number) => boolean | void
): void {
  const safeMaxItems = safePositiveSafeInt(maxItems);
  if (!safeIsArray(raw) || safeMaxItems === null) return;
  let length = 0;
  try {
    const rawLen = raw.length;
    length = safeNonNegativeSafeInt(rawLen) ?? 0;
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
  for (let i = 0; i < keys.length && visited < safeMaxItems; i += 1) {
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

/**
 * Parses a fetch Response as JSON up to `MAX_JSON_RESPONSE_BYTES` via the
 * shared bounded reader, forwarding the request `AbortSignal`.
 */
function readJsonResponseSafely(
  res: Response,
  signal?: AbortSignal
): Promise<unknown> {
  return readBoundedJsonResponse(
    res,
    MAX_JSON_RESPONSE_BYTES,
    signal ? { signal } : undefined
  );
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
  const cleaned = stripLoneSurrogates(raw)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned) return '';
  const safeLimit = safePositiveSafeInt(maxCodePoints) ?? MAX_SPEC_TEXT_LENGTH;
  const truncated = sliceCodePoints(cleaned, safeLimit).trim();
  if (
    !truncated ||
    UNSAFE_OBJECT_KEYS.has(truncated.toLowerCase()) ||
    truncated === '.' ||
    truncated === '..' ||
    /[\\/]/.test(truncated)
  ) {
    return '';
  }
  return truncated;
}

async function fetchAndRenderDealRadar(
  settings: ExtensionSettings,
  categorySlug?: string
): Promise<void> {
  const slot = safeGetElementById('deal-radar-slot');
  if (!slot) return;
  const safeSettings = normalizeExtensionSettings(settings);
  const generationAtStart = panelLoadGeneration;
  slot.innerHTML = '';

  const { signal, cleanup } = createBoundedTimeoutSignal(8_000);
  let res: Response | undefined;
  let bodyConsumed = false;
  try {
    const safeCategory = cleanUrlSegment(categorySlug, 120);
    const catParam = safeCategory
      ? `&category=${encodeSurrogateSafeUriComponent(safeCategory)}`
      : '';
    res = await fetch(
      `${safeSettings.apiBaseUrl}/api/v1/rate/deals?limit=4${catParam}`,
      signal ? { redirect: 'error', signal } : { redirect: 'error' }
    );
    if (!res) return;
    if (
      generationAtStart !== panelLoadGeneration ||
      res.ok !== true ||
      res.status === 204
    ) {
      releaseResponseBody(res);
      return;
    }
    const rawJson = await readJsonResponseSafely(res, signal);
    bodyConsumed = true;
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
      if (typeof rawCurrency === 'string') {
        const cleaned = safeString(rawCurrency, 16).trim();
        if (cleaned) return cleaned;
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
            const productHref =
              typeof rawProductHref === 'string'
                ? safeString(rawProductHref, 2048).trim()
                : undefined;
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
            const savingsVnd = safeNonNegativePrice(
              safeGetOwn(d, 'savingsVsMedianVnd')
            );
            const savingsPct = safeBoundedNumber(
              safeGetOwn(d, 'savingsVsMedianPct'),
              0,
              100
            );
            const rawOfferUrl = safeGetOwn(d, 'offerUrl');
            const offerUrl =
              typeof rawOfferUrl === 'string'
                ? safeString(rawOfferUrl, 2048).trim()
                : undefined;
            const priceCurrent = safeNonNegativePrice(
              safeGetOwn(d, 'priceCurrent')
            );
            const formattedDealPrice = formatPrice(
              priceCurrent,
              itemCurrency,
              uiLocale
            );
            const dealOfferAriaLabel = buildOfferOutboundAriaLabel(
              formattedDealPrice,
              merchantName || productName,
              platformText
            );
            const dealOfferAriaAttr = dealOfferAriaLabel
              ? ` aria-label="${escapeHtml(dealOfferAriaLabel)}"`
              : '';
            return `
            <div class="offer-item">
              <div>
                <div class="offer-shop">
                  <a href="${resolveSafeApiRelativeUrl(safeSettings.apiBaseUrl, productHref)}" target="_blank" rel="noopener noreferrer" style="color:var(--text-main);text-decoration:none;">
                    ${contentTextHtml(productName)}
                  </a>
                </div>
                <div class="offer-meta">
                  ${escapeHtml(platformText)} (${contentTextHtml(merchantName)}) - ${escapeHtml(t('radarSavings', [formatPrice(savingsVnd, itemCurrency, uiLocale), formatSafeNumber(savingsPct, { min: 0, max: 100 }, uiLocale)]))}
                </div>
              </div>
              <a href="${escapeSafeExternalHref(offerUrl)}" target="_blank" rel="noopener noreferrer" class="offer-price"${dealOfferAriaAttr} style="text-decoration:none;color:var(--green-text);">
                ${escapeHtml(formattedDealPrice)}
              </a>
            </div>
          `;
          })
          .join('')}
      `);
    }
    if (spreads.length > 0) {
      sections.push(`
        <div class="card-title" style="color:var(--blue-text);"><span aria-hidden="true">📊 </span>${escapeHtml(t('radarSpreadTitle'))}</div>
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
            const minPrice = safeNonNegativePrice(safeGetOwn(s, 'minPrice'));
            const maxPrice = safeNonNegativePrice(safeGetOwn(s, 'maxPrice'));
            const spreadVnd = safeNonNegativePrice(safeGetOwn(s, 'spreadVnd'));
            const rawCheapestOfferUrl = safeGetOwn(s, 'cheapestOfferUrl');
            const cheapestOfferUrl =
              typeof rawCheapestOfferUrl === 'string'
                ? safeString(rawCheapestOfferUrl, 2048).trim()
                : undefined;
            const spreadAmountLabel = t('radarSpreadAmount', [
              formatPrice(spreadVnd, itemCurrency, uiLocale),
            ]);
            const spreadOfferAriaLabel = buildOfferOutboundAriaLabel(
              spreadAmountLabel,
              productName,
              cheapestPlatform
            );
            const spreadOfferAriaAttr = spreadOfferAriaLabel
              ? ` aria-label="${escapeHtml(spreadOfferAriaLabel)}"`
              : '';
            return `
            <div class="offer-item">
              <div>
                <div class="offer-shop">${contentTextHtml(productName)}</div>
                <div class="offer-meta" style="color:var(--blue-text);">
                  ${escapeHtml(t('radarSpreadVersus', [cheapestPlatform, formatPrice(minPrice, itemCurrency, uiLocale), priciestPlatform, formatPrice(maxPrice, itemCurrency, uiLocale)]))}
                </div>
              </div>
              <a href="${escapeSafeExternalHref(cheapestOfferUrl)}" target="_blank" rel="noopener noreferrer" class="offer-price"${spreadOfferAriaAttr} style="text-decoration:none;color:var(--blue-text);">
                ${escapeHtml(spreadAmountLabel)}
              </a>
            </div>
          `;
          })
          .join('')}
      `);
    }
    if (traps.length > 0) {
      sections.push(`
        <div class="card-title" style="color:var(--danger-text);"><span aria-hidden="true">⚠️ </span>${escapeHtml(t('radarTrapsTitle'))}</div>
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
            const fakeMarkupPct = safeBoundedNumber(
              safeGetOwn(trap, 'fakeMarkupPct'),
              0,
              10_000
            );
            const priceOriginal = safeNonNegativePrice(
              safeGetOwn(trap, 'priceOriginal')
            );
            const priceCurrent = safeNonNegativePrice(
              safeGetOwn(trap, 'priceCurrent')
            );
            return `
            <div class="offer-item">
              <div>
                <div class="offer-shop">${contentTextHtml(productName)}</div>
                <div class="offer-meta" style="color:var(--accent-text);">
                  ${escapeHtml(platformText)} - ${escapeHtml(t('radarTrapMarkup', [formatSafeNumber(fakeMarkupPct, { min: 0, max: 10000 }, uiLocale), formatPrice(priceOriginal, itemCurrency, uiLocale)]))}
                </div>
              </div>
              <span class="offer-price" style="color:var(--danger-text);">${escapeHtml(formatPrice(priceCurrent, itemCurrency, uiLocale))}</span>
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
              : `<div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);">${section}</div>`
          )
          .join('')}
      </div>
    `;
  } catch {
    if (res && !bodyConsumed) {
      releaseResponseBody(res);
    }
    // Non-blocking radar feed
  } finally {
    cleanup();
  }
}

async function fetchAndRenderMerchantTrustDirectory(
  settings: ExtensionSettings,
  platform?: string
): Promise<void> {
  const slot = safeGetElementById('merchant-trust-slot');
  if (!slot) return;
  const safeSettings = normalizeExtensionSettings(settings);
  const generationAtStart = panelLoadGeneration;
  slot.innerHTML = '';

  const { signal, cleanup } = createBoundedTimeoutSignal(8_000);
  let res: Response | undefined;
  let bodyConsumed = false;
  try {
    res = await fetch(
      `${safeSettings.apiBaseUrl}/api/v1/rate/merchants?sort=trust_desc&limit=18`,
      signal ? { redirect: 'error', signal } : { redirect: 'error' }
    );
    if (!res) return;
    if (
      generationAtStart !== panelLoadGeneration ||
      res.ok !== true ||
      res.status === 204
    ) {
      releaseResponseBody(res);
      return;
    }
    const rawJson = await readJsonResponseSafely(res, signal);
    bodyConsumed = true;
    if (generationAtStart !== panelLoadGeneration) return;
    const allMerchants = parseMerchantTrustFeedPayload(rawJson);
    if (allMerchants.length === 0) return;

    const html = renderMerchantTrustDirectoryCardHtml(allMerchants, {
      apiBaseUrl: safeSettings.apiBaseUrl,
      platform,
      locale: t('langCode'),
    });
    if (!html) return;
    slot.innerHTML = html;
    bindMerchantLogoErrorFallback(slot);
  } catch {
    if (res && !bodyConsumed) {
      releaseResponseBody(res);
    }
    // Non-blocking merchant trust directory
  } finally {
    cleanup();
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
type RenderedPanelView =
  | { kind: 'none' }
  | { kind: 'loading'; query: string }
  | {
      kind: 'content';
      signal: ExtractedPageProductSignal | null;
      lookup: ExtensionLookupData | null;
      onSelectVariant: (variantLabel: string) => void;
    }
  | {
      kind: 'error';
      status: number | null;
      productTitle: string | null;
      retry: () => void;
      retryAfterSeconds: number | null;
    };

let currentRenderedSignal: ExtractedPageProductSignal | null = null;
let currentRenderedLookup: ExtensionLookupData | null = null;
let currentRenderedSettings: ExtensionSettings = {
  apiBaseUrl: DEFAULT_API_BASE_URL,
  crowdContributeOptIn: false,
  checkoutGuardEnabled: true,
};
let currentRenderedView: RenderedPanelView = { kind: 'none' };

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
  if (!btn) return;
  const cleanSlug = cleanUrlSegment(pinSlug, 200);
  if (!cleanSlug) return;
  const existing =
    currentPinnedAlerts.find(
      (a) => a.slug.toLowerCase() === cleanSlug.toLowerCase()
    ) ?? null;
  const displayTarget = safePositivePrice(
    existing?.targetPriceVnd ?? defaultTargetVnd
  );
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
  try {
    btn.className = `btn-pin-alert${isPinned ? ' active' : ''}`;
    if (typeof btn.setAttribute === 'function') {
      btn.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
    }
    btn.innerHTML = `<span aria-hidden="true">📌 </span>${escapeHtml(label)}`;
  } catch {
    // Ignore detached or poisoned DOM nodes.
  }
}

const buyOrWaitTracker = createBuyOrWaitRequestTracker();
let currentBuyOrWaitAdvice: BuyOrWaitAdvicePayload | null = null;
let currentBuyOrWaitContext: {
  slug: string;
  productName: string;
  categorySlug: CanonicalCategorySlug;
  bestPriceVnd: number | null;
  detailUrl: string | null;
} | null = null;
let lastRequestedSmartTargetKey = '';
let smartTargetReportSeq = 0;

function notifySmartTargetStatus(slug: string, reached: boolean): void {
  const cleanSlug = cleanUrlSegment(slug, 120);
  if (!cleanSlug) return;
  const nextHit = reached === true;
  const statusKey = `${cleanSlug.toLowerCase()}:${nextHit ? '1' : '0'}`;
  if (statusKey === lastRequestedSmartTargetKey) {
    return;
  }
  const prevRequestedKey = lastRequestedSmartTargetKey;
  lastRequestedSmartTargetKey = statusKey;
  const reqSeq = ++smartTargetReportSeq;
  const rollbackIfLatest = () => {
    if (
      reqSeq === smartTargetReportSeq &&
      lastRequestedSmartTargetKey === statusKey
    ) {
      lastRequestedSmartTargetKey = prevRequestedKey;
    }
  };
  try {
    if (
      typeof chrome === 'undefined' ||
      typeof chrome.runtime?.sendMessage !== 'function'
    ) {
      rollbackIfLatest();
      return;
    }
    const maybePromise = chrome.runtime.sendMessage({
      type: 'RATE_SMART_TARGET_STATUS',
      slug: cleanSlug,
      reached: nextHit,
    });
    if (
      maybePromise &&
      typeof (maybePromise as Promise<unknown>).then === 'function'
    ) {
      void (maybePromise as Promise<unknown>).then(
        (rawResp) => {
          const resp = isPlainRecord(rawResp) ? rawResp : null;
          const ok = safeGetOwn(resp, 'ok') === true;
          const applied = safeGetOwn(resp, 'applied') === true;
          if (!ok || (nextHit && !applied)) {
            rollbackIfLatest();
          }
        },
        () => {
          rollbackIfLatest();
        }
      );
    }
  } catch {
    rollbackIfLatest();
  }
}

function clearBuyOrWaitSlot(): void {
  buyOrWaitTracker.cancel();
  // Only reset local panel view state; valid HIT badges belong to open product
  // tabs and are cleared only on unpin, target miss, price rise, or tab close.
  lastRequestedSmartTargetKey = '';
  currentBuyOrWaitAdvice = null;
  currentBuyOrWaitContext = null;
  const slot = safeGetElementById('buy-or-wait-slot');
  if (slot) {
    slot.innerHTML = '';
  }
}

const aiDealDigestTracker = createAiDealDigestRequestTracker();

function clearAiDealDigestSlot(): void {
  aiDealDigestTracker.cancel();
  const slot = safeGetElementById('ai-deal-digest-slot');
  if (slot) {
    slot.innerHTML = '';
  }
}

async function fetchAndRenderAiDealDigest(params: {
  settings: ExtensionSettings;
  categorySlug: CanonicalCategorySlug;
  generationAtStart: number;
}): Promise<void> {
  const slot = safeGetElementById('ai-deal-digest-slot');
  if (!slot) return;
  const handle = aiDealDigestTracker.start();
  slot.innerHTML = '';

  const uiLocale = t('langCode');
  const digest = await fetchAiDealDigest({
    apiBaseUrl: params.settings.apiBaseUrl,
    category: params.categorySlug,
    locale: uiLocale,
    signal: handle.signal,
  });
  if (
    !digest ||
    !handle.isCurrent() ||
    params.generationAtStart !== panelLoadGeneration
  ) {
    return;
  }

  const html = renderAiDealDigestStripHtml(digest, {
    categorySlug: params.categorySlug,
    locale: uiLocale,
  });
  if (!html) return;
  slot.innerHTML = html;
}

function syncBuyOrWaitPinButtonInSlot(): void {
  const slot = safeGetElementById('buy-or-wait-slot');
  if (!slot || !currentBuyOrWaitAdvice) return;
  const advice = currentBuyOrWaitAdvice;
  const existing =
    currentPinnedAlerts.find(
      (a) => a.slug.toLowerCase() === advice.slug.toLowerCase()
    ) ?? null;
  const smartTargetVnd = safePositivePrice(advice.suggestedTargetPriceVnd);
  const displayTargetVnd =
    existing !== null
      ? safePositivePrice(existing.targetPriceVnd)
      : smartTargetVnd;
  const isPinned = existing !== null;
  const uiLocale = t('langCode');
  const copy = getBuyOrWaitCopy(uiLocale);
  const handoffCopy = getBuyOrWaitHandoffCopy(uiLocale);
  const livePriceVnd =
    safePositivePrice(currentBuyOrWaitContext?.bestPriceVnd) ??
    safePositivePrice(pinnedLivePriceCache.get(advice.slug.toLowerCase())) ??
    safePositivePrice(advice.signals?.lowestInStockPriceVnd);
  const targetHit =
    existing !== null &&
    isSmartTargetReached({
      livePriceVnd,
      pinnedTargetVnd: existing.targetPriceVnd,
      currency: advice.currency,
    });
  notifySmartTargetStatus(advice.slug, targetHit);
  for (const priceEl of safeQuerySelectorAll<HTMLElement>(
    slot,
    '[data-buy-or-wait-target-price="true"]'
  )) {
    try {
      if (displayTargetVnd !== null) {
        priceEl.textContent = formatSafeExtensionVnd(
          displayTargetVnd,
          t('notAvailable'),
          uiLocale
        );
      }
    } catch {
      // Ignore detached or poisoned DOM nodes.
    }
  }
  for (const hitSlot of safeQuerySelectorAll<HTMLElement>(
    slot,
    '[data-buy-or-wait-target-hit-slot="true"]'
  )) {
    try {
      hitSlot.innerHTML = targetHit
        ? `<span class="bow-target-hit-pill" data-buy-or-wait-target-hit="true" role="status">${escapeHtml(handoffCopy.targetReachedPill)}</span>`
        : '';
    } catch {
      // Ignore detached or poisoned DOM nodes.
    }
  }
  const label =
    isPinned && displayTargetVnd !== null
      ? copy.pinSmartTargetActive(
          formatSafeExtensionVnd(displayTargetVnd, t('notAvailable'), uiLocale)
        )
      : copy.pinSmartTarget;
  for (const btn of safeQuerySelectorAll<HTMLButtonElement>(
    slot,
    '[data-buy-or-wait-pin-btn="true"]'
  )) {
    try {
      btn.className = `bow-pin-btn${isPinned ? ' active' : ''}`;
      if (typeof btn.setAttribute === 'function') {
        btn.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
        if (displayTargetVnd !== null) {
          btn.setAttribute(
            'data-buy-or-wait-target-vnd',
            String(displayTargetVnd)
          );
        }
      }
      btn.innerHTML = `<span aria-hidden="true">📌 </span>${escapeHtml(label)}`;
    } catch {
      // Ignore detached or poisoned DOM nodes.
    }
  }
}

async function fetchAndRenderBuyOrWait(params: {
  settings: ExtensionSettings;
  slug: string;
  productName: string;
  categorySlug: CanonicalCategorySlug;
  bestPriceVnd: number | null;
  detailUrl: string | null;
  generationAtStart: number;
}): Promise<void> {
  const slot = safeGetElementById('buy-or-wait-slot');
  if (!slot) return;
  const handle = buyOrWaitTracker.start();
  lastRequestedSmartTargetKey = '';
  currentBuyOrWaitAdvice = null;
  currentBuyOrWaitContext = {
    slug: params.slug,
    productName: params.productName,
    categorySlug: params.categorySlug,
    bestPriceVnd: params.bestPriceVnd,
    detailUrl: params.detailUrl,
  };
  slot.innerHTML = '';

  const uiLocale = t('langCode');
  const advice = await fetchBuyOrWaitAdvice({
    apiBaseUrl: params.settings.apiBaseUrl,
    slug: params.slug,
    locale: uiLocale,
    signal: handle.signal,
  });
  if (
    !advice ||
    !handle.isCurrent() ||
    params.generationAtStart !== panelLoadGeneration
  ) {
    return;
  }

  currentBuyOrWaitAdvice = advice;
  const targetVnd = advice.suggestedTargetPriceVnd;
  const existing =
    currentPinnedAlerts.find(
      (a) => a.slug.toLowerCase() === advice.slug.toLowerCase()
    ) ?? null;
  const isPinned = existing !== null;
  const pinBaselinePrice =
    safePositivePrice(params.bestPriceVnd) ??
    safePositivePrice(advice.signals?.lowestInStockPriceVnd);
  const canPinTarget = existing !== null || pinBaselinePrice !== null;
  slot.innerHTML = renderBuyOrWaitCardHtml(advice, {
    apiBaseUrl: params.settings.apiBaseUrl,
    detailUrl: params.detailUrl,
    productName: params.productName,
    categorySlug: params.categorySlug,
    liveBestPriceVnd: params.bestPriceVnd,
    locale: uiLocale,
    isPinned,
    pinnedTargetVnd: existing?.targetPriceVnd ?? null,
    canPinTarget,
  });

  const initialLivePriceVnd =
    safePositivePrice(params.bestPriceVnd) ??
    safePositivePrice(advice.signals?.lowestInStockPriceVnd);
  const initialTargetHit =
    existing !== null &&
    isSmartTargetReached({
      livePriceVnd: initialLivePriceVnd,
      pinnedTargetVnd: existing.targetPriceVnd,
      currency: advice.currency,
    });
  notifySmartTargetStatus(advice.slug, initialTargetHit);

  if (!advice.insufficientData && targetVnd !== null && canPinTarget) {
    for (const stepBtn of safeQuerySelectorAll<HTMLButtonElement>(
      slot,
      '[data-buy-or-wait-step-btn="true"]'
    )) {
      try {
        stepBtn.addEventListener('click', () => {
          const ctx = currentBuyOrWaitContext;
          if (!ctx || ctx.slug.toLowerCase() !== advice.slug.toLowerCase()) {
            return;
          }
          const rawDelta = safeGetAttribute(
            stepBtn,
            'data-buy-or-wait-step-delta'
          );
          const deltaPct =
            rawDelta === `-${SMART_TARGET_STEP_PCT}`
              ? -SMART_TARGET_STEP_PCT
              : rawDelta === String(SMART_TARGET_STEP_PCT)
                ? SMART_TARGET_STEP_PCT
                : null;
          if (deltaPct === null) {
            return;
          }
          const existingNow =
            currentPinnedAlerts.find(
              (a) => a.slug.toLowerCase() === advice.slug.toLowerCase()
            ) ?? null;
          const baseTargetVnd =
            safePositivePrice(existingNow?.targetPriceVnd) ?? targetVnd;
          const nextTargetVnd = stepSmartTargetPriceVnd(
            baseTargetVnd,
            deltaPct,
            SMART_TARGET_MIN_FLOOR_VND
          );
          if (nextTargetVnd === null) {
            return;
          }
          const bestPrice =
            safePositivePrice(ctx.bestPriceVnd) ??
            safePositivePrice(advice.signals?.lowestInStockPriceVnd) ??
            safePositivePrice(existingNow?.bestPriceAtPinVnd);
          if (bestPrice === null) {
            return;
          }
          const candidate: PinnedPriceAlert = {
            slug: advice.slug,
            productName: ctx.productName,
            categorySlug: ctx.categorySlug,
            targetPriceVnd: nextTargetVnd,
            bestPriceAtPinVnd: bestPrice,
            currentPriceVnd: bestPrice,
            pinnedAt: new Date().toISOString(),
          };
          void mutatePinnedAlerts(
            (base) =>
              togglePinnedAlert(
                removePinnedAlertBySlug(base, advice.slug),
                candidate
              ).alerts
          );
          syncBuyOrWaitPinButtonInSlot();
        });
      } catch {
        // Ignore poisoned button nodes.
      }
    }

    for (const btn of safeQuerySelectorAll<HTMLButtonElement>(
      slot,
      '[data-buy-or-wait-pin-btn="true"]'
    )) {
      try {
        btn.addEventListener('click', () => {
          const ctx = currentBuyOrWaitContext;
          if (!ctx || ctx.slug.toLowerCase() !== advice.slug.toLowerCase()) {
            return;
          }
          const existingNow =
            currentPinnedAlerts.find(
              (a) => a.slug.toLowerCase() === advice.slug.toLowerCase()
            ) ?? null;
          const bestPrice =
            safePositivePrice(ctx.bestPriceVnd) ??
            safePositivePrice(advice.signals?.lowestInStockPriceVnd) ??
            safePositivePrice(existingNow?.bestPriceAtPinVnd);
          if (bestPrice === null) {
            return;
          }
          const candidate: PinnedPriceAlert = {
            slug: advice.slug,
            productName: ctx.productName,
            categorySlug: ctx.categorySlug,
            targetPriceVnd: targetVnd,
            bestPriceAtPinVnd: bestPrice,
            currentPriceVnd: bestPrice,
            pinnedAt: new Date().toISOString(),
          };
          void mutatePinnedAlerts((base) => {
            const current =
              base.find(
                (a) => a.slug.toLowerCase() === advice.slug.toLowerCase()
              ) ?? null;
            if (current) {
              return removePinnedAlertBySlug(base, advice.slug);
            }
            return togglePinnedAlert(base, candidate).alerts;
          });
          syncBuyOrWaitPinButtonInSlot();
        });
      } catch {
        // Ignore poisoned button nodes.
      }
    }
  }
}

function refreshActivePinButtonInRoot(): void {
  syncBuyOrWaitPinButtonInSlot();
  const root = safeGetElementById('panel-root');
  if (!root) return;
  const lookup = currentRenderedLookup;
  if (!lookup || isLookupWithoutProduct(lookup)) return;
  const rawSlug = resolvePinEligibleProductSlug(lookup);
  if (!rawSlug) return;
  const liveBest = resolveLookupBestPriceVnd(lookup, currentRenderedSignal);
  const defaultTargetVnd = computeDefaultAlertTargetVnd(liveBest);
  for (const btn of safeQuerySelectorAll<HTMLButtonElement>(
    root,
    '[data-pin-alert-toggle="true"]'
  )) {
    syncPinToggleButtonElement(btn, rawSlug, defaultTargetVnd);
  }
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
  if (
    currentBuyOrWaitContext &&
    currentBuyOrWaitContext.slug.toLowerCase() === key
  ) {
    currentBuyOrWaitContext.bestPriceVnd = liveBest;
    syncBuyOrWaitPinButtonInSlot();
  }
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
  const forceRefresh =
    isPlainRecord(options) && safeGetOwn(options, 'force') === true;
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
    const cleanSlug = cleanUrlSegment(alert.slug, 200);
    if (!cleanSlug) continue;
    const lower = cleanSlug.toLowerCase();
    if (seenLower.has(lower)) continue;
    if (hasFreshActiveLookup && lower === activeSlugLower) continue;
    seenLower.add(lower);
    candidateSlugs.push(cleanSlug);
  }
  if (candidateSlugs.length === 0) return;

  const apiBaseAtStart = normalizeAllowedApiBaseUrl(
    currentRenderedSettings.apiBaseUrl
  );
  const refreshKey = `${apiBaseAtStart}|${candidateSlugs
    .map((s) => s.toLowerCase())
    .sort()
    .join(',')}`;
  const now = safeTimestampMs();
  if (
    !forceRefresh &&
    now !== null &&
    refreshKey === lastWatchlistRefreshKey &&
    now >= lastWatchlistRefreshAt &&
    now - lastWatchlistRefreshAt < WATCHLIST_REFRESH_COOLDOWN_MS
  ) {
    return;
  }
  lastWatchlistRefreshKey = refreshKey;
  lastWatchlistRefreshAt = now ?? 0;
  const refreshSeq = ++pinnedLiveRefreshSeq;

  const chunks: string[][] = [];
  for (let i = 0; i < candidateSlugs.length; i += WATCHLIST_BATCH_LIMIT) {
    chunks.push(candidateSlugs.slice(i, i + WATCHLIST_BATCH_LIMIT));
  }

  try {
    const batchUpdates = new Map<string, number | null>();
    await Promise.allSettled(
      chunks.map(async (chunk) => {
        const { signal, cleanup } = createBoundedTimeoutSignal(8_000);
        let res: Response | undefined;
        let bodyConsumed = false;
        try {
          const query = chunk
            .map((s) => encodeSurrogateSafeUriComponent(s, 200))
            .join(',');
          res = await fetch(
            `${apiBaseAtStart}/api/v1/rate/watchlist?slugs=${query}`,
            signal ? { redirect: 'error', signal } : { redirect: 'error' }
          );
          if (!res) return;
          if (refreshSeq !== pinnedLiveRefreshSeq) {
            releaseResponseBody(res);
            return;
          }
          let responseOk = false;
          let responseStatus = 0;
          try {
            responseOk = res.ok === true;
            responseStatus = res.status;
          } catch {
            releaseResponseBody(res);
            return;
          }
          if (!responseOk || responseStatus === 204) {
            releaseResponseBody(res);
            return;
          }
          const json: unknown = await readJsonResponseSafely(res, signal);
          bodyConsumed = true;
          if (refreshSeq !== pinnedLiveRefreshSeq) return;
          const extracted = extractLivePricesFromWatchlistResponse(json);
          for (const [slugLower, price] of extracted) {
            const safeSlugLower = cleanUrlSegment(slugLower, 200).toLowerCase();
            if (!safeSlugLower) continue;
            const safePrice = price === null ? null : safePositivePrice(price);
            batchUpdates.set(safeSlugLower, safePrice);
          }
        } catch {
          if (res && !bodyConsumed) {
            releaseResponseBody(res);
          }
          // Isolate per-chunk transient fetch failures so surviving chunks still update.
        } finally {
          cleanup();
        }
      })
    );
    if (
      refreshSeq !== pinnedLiveRefreshSeq ||
      normalizeAllowedApiBaseUrl(currentRenderedSettings.apiBaseUrl) !==
        apiBaseAtStart ||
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
  const slot = safeGetElementById('pinned-alerts-slot');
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
    apiBaseUrl: normalizeAllowedApiBaseUrl(currentRenderedSettings.apiBaseUrl),
    livePriceBySlug,
    locale: t('langCode'),
  });

  for (const btn of safeQuerySelectorAll<HTMLButtonElement>(
    slot,
    '[data-unpin-slug]'
  )) {
    try {
      btn.addEventListener('click', () => {
        const slugToRemove = cleanUrlSegment(
          safeGetAttribute(btn, 'data-unpin-slug'),
          200
        );
        if (!slugToRemove) return;
        void mutatePinnedAlerts((base) =>
          removePinnedAlertBySlug(base, slugToRemove)
        );
      });
    } catch {
      // Ignore poisoned button nodes.
    }
  }
}

function renderPanelContent(
  root: HTMLElement,
  rawSignal: ExtractedPageProductSignal | null,
  rawLookup: ExtensionLookupData | null,
  rawSettings: ExtensionSettings,
  onSelectVariant: (variantLabel: string) => void,
  options: { forceRefreshPinned?: boolean } = {}
): void {
  const signal = isPlainRecord(rawSignal)
    ? (rawSignal as unknown as ExtractedPageProductSignal)
    : null;
  const lookup = isPlainRecord(rawLookup)
    ? (rawLookup as unknown as ExtensionLookupData)
    : null;
  const settings = normalizeExtensionSettings(rawSettings);
  const forceRefreshPinned =
    isPlainRecord(options) &&
    safeGetOwn(options, 'forceRefreshPinned') === true;
  currentRenderedSignal = signal;
  currentRenderedLookup = lookup;
  currentRenderedSettings = settings;
  currentRenderedView = {
    kind: 'content',
    signal,
    lookup,
    onSelectVariant,
  };
  syncPinnedAlertsFromCurrentLookup();
  renderPinnedAlertsSlot();
  void refreshPinnedAlertsLivePrices({ force: forceRefreshPinned });

  if (!signal) {
    clearBuyOrWaitSlot();
    clearAiDealDigestSlot();
    root.innerHTML = `
      <div class="card">
        <div class="card-title">${escapeHtml(t('noProductTitle'))}</div>
        <p style="color: var(--text-muted);">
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
  const signalPrice = safeNonNegativePrice(safeGetOwn(signal, 'price'));

  // Not found or an accessory: a short state with a search link, no product
  // card and no product buttons (DOS/Rate#1299). A failed lookup never gets
  // here; it renders an error card (DOS/Rate#1300).
  if (!lookup || isLookupWithoutProduct(lookup)) {
    clearBuyOrWaitSlot();
    clearAiDealDigestSlot();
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
    typeof rawCategorySlugVal === 'string'
      ? safeString(rawCategorySlugVal, 64).trim() || 'smartphones'
      : 'smartphones';
  const categorySlug: CanonicalCategorySlug =
    !UNSAFE_OBJECT_KEYS.has(rawCategorySlug) &&
    Object.hasOwn(categoryNameMap, rawCategorySlug)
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
    id: string;
    trust_score: number | null;
    risk_score: number | null;
    dosafe_risk_score: number | null;
    pricing_risk_score: number | null;
    pricing_risk_reason: string | null;
    review_risk_score: number | null;
    bait_price_warning: boolean;
    community_bait_reporters_90d: number;
  }
  const formatExtensionPricingReason = (
    rawPricing: unknown,
    score: number | null
  ): string | null => {
    if (!isPlainRecord(rawPricing) || score === null) return null;
    const pctText = (val: unknown): string | null => {
      const n = safeBoundedNumber(val, 0, 100);
      if (n === null || n <= 0) return null;
      return Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`;
    };
    const fakePct = pctText(safeGetOwn(rawPricing, 'fake_sale_ratio_pct'));
    const baitPct = pctText(safeGetOwn(rawPricing, 'bait_price_ratio_pct'));
    const oosPct = pctText(safeGetOwn(rawPricing, 'seo_bait_oos_ratio_pct'));
    const labelFor = (code: string): string | null => {
      if (code === 'ELEVATED_FAKE_SALE_RATIO') {
        return fakePct
          ? t('pricingReasonFakeSalePct', [fakePct])
          : t('pricingReasonFakeSale');
      }
      if (code === 'HIGH_BAIT_PRICE_LISTING_RATIO') {
        return baitPct
          ? t('pricingReasonBaitListingPct', [baitPct])
          : t('pricingReasonBaitListing');
      }
      if (code === 'SEO_BAIT_OUT_OF_STOCK_PATTERN') {
        return oosPct
          ? t('pricingReasonSeoBaitOosPct', [oosPct])
          : t('pricingReasonSeoBaitOos');
      }
      if (code === 'LOW_STORE_RATING_PENALTY') {
        return t('pricingReasonLowStoreRating');
      }
      return null;
    };
    const out: string[] = [];
    const seen = new Set<string>();
    const rawCodes = safeGetOwn(rawPricing, 'reason_codes');
    forEachOwnArrayItem(rawCodes, 20, (code) => {
      if (typeof code !== 'string' || seen.has(code)) return;
      const label = labelFor(code);
      if (label) {
        seen.add(code);
        out.push(label);
      }
    });
    if (out.length === 0 && score >= 20) {
      if (fakePct) out.push(labelFor('ELEVATED_FAKE_SALE_RATIO')!);
      if (baitPct) out.push(labelFor('HIGH_BAIT_PRICE_LISTING_RATIO')!);
      if (oosPct) out.push(labelFor('SEO_BAIT_OUT_OF_STOCK_PATTERN')!);
    }
    return out.length > 0 ? out.join('; ') : null;
  };
  let merchant: CleanMerchantProfile | null = null;
  if (isPlainRecord(rawMerchant)) {
    const cleanMerchant = Object.create(null) as CleanMerchantProfile;
    const rawId = safeString(safeGetOwn(rawMerchant, 'id'), 64).trim();
    setOwnProperty(cleanMerchant, 'id', rawId);
    setOwnProperty(
      cleanMerchant,
      'trust_score',
      safeBoundedNumber(safeGetOwn(rawMerchant, 'trust_score'), 0, 100)
    );
    setOwnProperty(
      cleanMerchant,
      'risk_score',
      safeBoundedNumber(safeGetOwn(rawMerchant, 'risk_score'), 0, 100)
    );
    setOwnProperty(
      cleanMerchant,
      'dosafe_risk_score',
      safeBoundedNumber(safeGetOwn(rawMerchant, 'dosafe_risk_score'), 0, 100)
    );
    const rawPricingRiskObj = safeGetOwn(rawMerchant, 'pricing_risk');
    const pricingScoreFromObj = isPlainRecord(rawPricingRiskObj)
      ? safeBoundedNumber(safeGetOwn(rawPricingRiskObj, 'score'), 0, 100)
      : null;
    const resolvedPricingScore =
      safeBoundedNumber(
        safeGetOwn(rawMerchant, 'pricing_risk_score'),
        0,
        100
      ) ?? pricingScoreFromObj;
    setOwnProperty(cleanMerchant, 'pricing_risk_score', resolvedPricingScore);
    setOwnProperty(
      cleanMerchant,
      'pricing_risk_reason',
      formatExtensionPricingReason(rawPricingRiskObj, resolvedPricingScore)
    );
    setOwnProperty(
      cleanMerchant,
      'review_risk_score',
      safeBoundedNumber(safeGetOwn(rawMerchant, 'review_risk_score'), 0, 100)
    );
    const communityReporters =
      safePositiveSafeInt(
        safeGetOwn(rawMerchant, 'community_bait_reporters_90d')
      ) ?? 0;
    setOwnProperty(
      cleanMerchant,
      'community_bait_reporters_90d',
      communityReporters
    );
    setOwnProperty(
      cleanMerchant,
      'bait_price_warning',
      safeGetOwn(rawMerchant, 'bait_price_warning') === true ||
        communityReporters >= 3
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

  const rawMatchedOfferForBait = safeGetOwn(lookup, 'matchedOffer');
  const matchedOfferIdForBait = isPlainRecord(rawMatchedOfferForBait)
    ? safeString(safeGetOwn(rawMatchedOfferForBait, 'id'), 64).trim()
    : '';
  const merchantNoTrust =
    !merchant ||
    merchant.trust_score == null ||
    !Number.isFinite(merchant.trust_score);
  const merchantHasValidId =
    merchant !== null &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      merchant.id
    );
  const merchantBaitWarningHtml =
    merchant && merchant.bait_price_warning
      ? `<div style="margin-top:8px;padding:8px 10px;border-radius:8px;border:1px solid var(--border-amber);background:var(--surface-amber);font-size:12px;color:var(--amber-text);">
          <strong>${escapeHtml(t('baitWarningPill'))}</strong>
          ${
            merchant.community_bait_reporters_90d >= 3
              ? `<div style="margin-top:2px;color:var(--amber-text);">${escapeHtml(t('baitWarningCommunityDetail', [String(merchant.community_bait_reporters_90d)]))}</div>`
              : ''
          }
        </div>`
      : '';
  const merchantBaitFormHtml = merchantHasValidId
    ? `<div style="margin-top:10px;">
        <button type="button" data-bait-report-toggle="true" style="width:100%;cursor:pointer;padding:6px 10px;border-radius:7px;border:1px solid var(--border-amber);background:var(--surface-amber);color:var(--amber-text);font-size:12px;font-weight:600;">
          ${escapeHtml(t('baitReportToggle'))}
        </button>
        <div data-bait-report-panel="true" style="display:none;margin-top:8px;padding:10px;border-radius:8px;border:1px solid var(--border);background:var(--bg-card-alt);font-size:12px;color:var(--text-main);">
          <label style="display:flex;gap:6px;align-items:flex-start;margin-bottom:6px;cursor:pointer;">
            <input type="radio" name="rate-ext-bait-reason" value="messaged_out_of_stock" checked />
            <span>${escapeHtml(t('baitReportReasonOos'))}</span>
          </label>
          <label style="display:flex;gap:6px;align-items:flex-start;margin-bottom:6px;cursor:pointer;">
            <input type="radio" name="rate-ext-bait-reason" value="quoted_higher_price" />
            <span>${escapeHtml(t('baitReportReasonHigher'))}</span>
          </label>
          <label style="display:flex;gap:6px;align-items:flex-start;margin-bottom:8px;cursor:pointer;">
            <input type="radio" name="rate-ext-bait-reason" value="bait_switch_model" />
            <span>${escapeHtml(t('baitReportReasonSwitch'))}</span>
          </label>
          <input type="text" inputmode="numeric" data-bait-quoted-input="true" placeholder="${escapeHtml(t('baitReportQuotedPlaceholder'))}" style="display:none;width:100%;box-sizing:border-box;margin-bottom:8px;padding:6px 8px;border-radius:6px;border:1px solid var(--border);background:var(--bg-input);color:var(--text-main);font-size:12px;" />
          <button type="button" data-bait-submit-btn="true" style="width:100%;cursor:pointer;padding:7px 10px;border-radius:6px;border:0;background:var(--accent);color:#fff;font-size:12px;font-weight:600;">
            ${escapeHtml(t('baitReportSubmit'))}
          </button>
          <div data-bait-feedback="true" style="margin-top:6px;font-size:11px;line-height:1.4;"></div>
        </div>
      </div>`
    : '';
  const merchantRiskHtml =
    !isNonRetail && merchant
      ? `
      <div class="card">
        <div class="card-title">${escapeHtml(t('merchantCardTitle'))}</div>
        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('merchantTrustScore'))}</div>
            <div class="stat-val" style="color: ${merchantNoTrust ? 'var(--text-muted)' : merchantTrustColor(merchant)};">${escapeHtml(merchantNoTrust ? t('noDataYet') : `${formatSafeNumber(merchant.trust_score, { min: 0, max: 100 }, uiLocale)}/100`)}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('merchantRiskPair'))}</div>
            <div class="stat-val">${escapeHtml(riskScoreText(merchant.dosafe_risk_score))} / ${escapeHtml(riskScoreText(merchant.review_risk_score))}</div>
          </div>
          ${
            merchant.pricing_risk_score !== null
              ? `<div class="stat-box" data-merchant-pricing-risk="true">
            <div class="stat-label">${escapeHtml(t('merchantPricingRiskLabel'))}</div>
            <div class="stat-val">${escapeHtml(riskScoreText(merchant.pricing_risk_score))}</div>
            ${
              merchant.pricing_risk_reason
                ? `<div class="stat-sub" style="font-size:11px;color:var(--text-muted);margin-top:2px;">${escapeHtml(merchant.pricing_risk_reason)}</div>`
                : ''
            }
          </div>`
              : ''
          }
        </div>
        ${merchantBaitWarningHtml}
        ${merchantBaitFormHtml}
      </div>
    `
      : '';

  const rawPriceHistory = safeGetOwn(lookup, 'priceHistory');
  const priceHistory = isPlainRecord(rawPriceHistory) ? rawPriceHistory : null;
  const historyPoints = safeGetOwn(priceHistory, 'points') as
    NonNullable<ExtensionLookupData['priceHistory']>['points'] | undefined;
  const historyLow = safeNonNegativePrice(
    safeGetOwn(priceHistory, 'lowestEverPrice')
  );
  const historyHigh = safeNonNegativePrice(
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
            <div class="stat-val" style="color: var(--green-text);">${escapeHtml(formatPrice(historyLow, lookupCurrency, uiLocale))}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('historyHigh'))}</div>
            <div class="stat-val">${escapeHtml(formatPrice(historyHigh, lookupCurrency, uiLocale))}</div>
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
    const safeCriterion = safeString(criterion, 64).trim();
    if (!safeCriterion || UNSAFE_OBJECT_KEYS.has(safeCriterion)) {
      return '';
    }
    const key = Object.hasOwn(focusLabelMap, safeCriterion)
      ? focusLabelMap[safeCriterion]
      : undefined;
    return key ? t(key) : safeCriterion;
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
            <div class="stat-val" style="color: var(--accent-text);">#${formatSafeNumber(safePositiveSafeInt(safeGetOwn(overallBadge, 'rank')), { min: 1 }, uiLocale)} / ${formatSafeNumber(safePositiveSafeInt(safeGetOwn(overallBadge, 'totalInCategory')), { min: 1 }, uiLocale)}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('leaderboardScore'))}</div>
            <div class="stat-val" style="color: var(--amber-text);">★ ${formatSafeNumber(resolveStandingScore5(overallBadge), { min: 0, max: 5, decimals: 1 }, uiLocale)} / 5</div>
          </div>
        </div>
        ${
          subBadges.length > 0
            ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">
                ${subBadges
                  .map((sr) => {
                    const srRank = safePositiveSafeInt(safeGetOwn(sr, 'rank'));
                    const srCriterion = safeString(
                      safeGetOwn(sr, 'criterion'),
                      64
                    );
                    return `<span style="font-size: 13px;background:var(--bg-card-alt);border:1px solid var(--border);color:var(--text-main);padding:3px 7px;border-radius:6px;"><span aria-hidden="true">🏆 </span>#${formatSafeNumber(srRank, { min: 1 }, uiLocale)} ${escapeHtml(focusLabel(srCriterion))} (★ ${formatSafeNumber(resolveStandingScore5(sr), { min: 0, max: 5, decimals: 1 }, uiLocale)})</span>`;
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
    sanitizeSafeHttpUrl(safeGetOwn(signal, 'canonicalUrl')) ||
    cleanUrlSegment(safeGetOwn(master, 'slug'), 200) ||
    safeString(signalTitle, 500).trim();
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
    typeof rawSelectedVariant === 'string'
      ? safeString(rawSelectedVariant, 200).trim() || null
      : null;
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
      safeBoundedNumber(safeGetOwn(rawRadarSig, 'savingsPct'), 0, 100)
    );
    setOwnProperty(
      cleanRadar,
      'fakeMarkupPct',
      safeBoundedNumber(safeGetOwn(rawRadarSig, 'fakeMarkupPct'), 0, 10_000)
    );
    setOwnProperty(
      cleanRadar,
      'spreadPct',
      safeBoundedNumber(safeGetOwn(rawRadarSig, 'spreadPct'), 0, 10_000)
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
          ? `<span class="verdict-pill" style="margin-left:6px;background:var(--surface-blue);color:var(--blue-text);border:1px solid var(--border-blue);"><span aria-hidden="true">📊 </span>${escapeHtml(t('radarPillSpread', [formatSafeNumber(radarSpreadPct, { min: 0, max: 10000 }, uiLocale)]))}</span>`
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
  const assessmentObservedPrice = safeNonNegativePrice(
    safeGetOwn(assessment, 'observedPrice')
  );
  const assessmentMedianPrice = safeNonNegativePrice(
    safeGetOwn(assessment, 'marketMedianPrice')
  );
  const summaryCardHtml =
    isNonRetail || !assessment
      ? `
    <div class="card">
      <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center;">
        <span class="verdict-pill" style="background:var(--bg-card-alt);color:var(--text-main);border:1px solid var(--border);">${escapeHtml(t(categoryNameMap[categorySlug] ?? 'categoryFallback'))}</span>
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
      <p style="color: var(--text-subtle); font-size: 13px;">${contentTextHtml(verdict.explanation)}</p>
      <div class="stats-grid">
        <div class="stat-box">
          <div class="stat-label">${escapeHtml(t('observedPrice'))}</div>
          <div class="stat-val">${escapeHtml(formatPrice(assessmentObservedPrice ?? signalPrice, lookupCurrency, uiLocale))}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">${escapeHtml(t('marketMedian'))}</div>
          <div class="stat-val">${escapeHtml(formatPrice(assessmentMedianPrice, lookupCurrency, uiLocale))}</div>
        </div>
      </div>
      ${renderActionRowsHtml(actionLinks)}
      ${pinButtonHtml}
    </div>
  `;

  const rawMasterIdForSocial = master ? safeGetOwn(master, 'id') : null;
  const masterUuidForSocial =
    typeof rawMasterIdForSocial === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      rawMasterIdForSocial.trim()
    )
      ? rawMasterIdForSocial.trim()
      : '';
  const socialLinkHtml = masterUuidForSocial
    ? `
    <div class="card" data-social-link-card="true">
      <button
        type="button"
        data-social-link-toggle="true"
        style="width: 100%; background: var(--bg-card-alt); color: var(--text-primary); border: 1px solid var(--border); border-radius: 8px; padding: 7px 10px; font-size: 12px; font-weight: 600; font-family: inherit; cursor: pointer; text-align: left;"
      >${escapeHtml(t('socialLinkTrigger'))}</button>
      <div data-social-link-panel="true" style="display: none; margin-top: 8px;">
        <div style="font-size: 12px; font-weight: 600; color: var(--text-primary); margin-bottom: 4px;">${escapeHtml(t('socialLinkTitle'))}</div>
        <p style="font-size: 11px; color: var(--text-muted); margin: 0 0 8px 0; line-height: 1.4;">${escapeHtml(t('socialLinkHint'))}</p>
        <div style="display: flex; gap: 6px; align-items: center;">
          <input
            type="url"
            maxlength="1000"
            class="input-url"
            data-social-link-input="true"
            placeholder="${escapeHtml(t('socialLinkPlaceholder'))}"
            style="margin-top: 0; flex: 1;"
          />
          <button
            type="button"
            data-social-link-submit-btn="true"
            style="background: var(--accent); color: #fff; border: none; border-radius: 8px; padding: 7px 10px; font-size: 12px; font-weight: 700; cursor: pointer; white-space: nowrap;"
          >${escapeHtml(t('socialLinkSubmit'))}</button>
        </div>
        <div role="status" data-social-link-feedback="true" style="margin-top: 6px; font-size: 12px;"></div>
      </div>
    </div>
  `
    : '';

  root.innerHTML = `
    ${summaryCardHtml}
    ${leaderboardCardHtml}
    ${variantButtonsHtml}
    ${keySpecsHtml}
    ${historyHtml}
    ${offersHtml}
    ${reviewHtml}
    ${socialLinkHtml}
    ${merchantRiskHtml}
    ${isNonRetail ? '' : '<div id="deal-radar-slot"></div>'}
    ${isNonRetail ? '' : '<div id="merchant-trust-slot"></div>'}
  `;

  if (!isNonRetail) {
    void fetchAndRenderDealRadar(settings, categorySlug);
    void fetchAndRenderMerchantTrustDirectory(settings, signalPlatform);
  }
  const buyOrWaitSlug = shouldFetchBuyOrWait({
    entityType,
    categorySlug,
    currency: lookupCurrency,
    slug: pinSlug,
  });
  if (buyOrWaitSlug) {
    void fetchAndRenderBuyOrWait({
      settings,
      slug: buyOrWaitSlug,
      productName: entityName,
      categorySlug,
      bestPriceVnd: liveBestPrice,
      detailUrl: typeof rawDetailUrl === 'string' ? rawDetailUrl : null,
      generationAtStart: panelLoadGeneration,
    });
  } else {
    clearBuyOrWaitSlot();
  }
  const digestCategorySlug = shouldFetchAiDealDigest({
    entityType,
    categorySlug: rawCategorySlugVal,
    currency: lookupCurrency,
  });
  if (digestCategorySlug) {
    void fetchAndRenderAiDealDigest({
      settings,
      categorySlug: digestCategorySlug,
      generationAtStart: panelLoadGeneration,
    });
  } else {
    clearAiDealDigestSlot();
  }

  if (!isNonRetail && merchant && merchantHasValidId) {
    const toggleBtn = root.querySelector<HTMLButtonElement>(
      '[data-bait-report-toggle="true"]'
    );
    const panel = root.querySelector<HTMLDivElement>(
      '[data-bait-report-panel="true"]'
    );
    const quotedInput = root.querySelector<HTMLInputElement>(
      '[data-bait-quoted-input="true"]'
    );
    const submitBtn = root.querySelector<HTMLButtonElement>(
      '[data-bait-submit-btn="true"]'
    );
    const feedbackEl = root.querySelector<HTMLDivElement>(
      '[data-bait-feedback="true"]'
    );
    const radios = safeQuerySelectorAll<HTMLInputElement>(
      root,
      'input[name="rate-ext-bait-reason"]'
    );

    if (toggleBtn && panel) {
      toggleBtn.addEventListener('click', () => {
        panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
      });
    }
    for (const radio of radios) {
      radio.addEventListener('change', () => {
        if (quotedInput) {
          quotedInput.style.display =
            radio.checked && radio.value === 'quoted_higher_price'
              ? 'block'
              : 'none';
        }
      });
    }
    if (submitBtn && feedbackEl) {
      const targetMerchantId = merchant.id;
      const targetPriceVnd = assessmentObservedPrice ?? signalPrice;
      const renderBaitReportWebLink = (ctaKey: MessageKey): void => {
        const qp: string[] = ['report_bait=1'];
        if (matchedOfferIdForBait) {
          qp.push(
            `product=${encodeSurrogateSafeUriComponent(matchedOfferIdForBait)}`
          );
        }
        if (typeof targetPriceVnd === 'number' && targetPriceVnd > 0) {
          qp.push(`price=${Math.round(targetPriceVnd)}`);
        }
        const merchantSegment =
          encodeSurrogateSafeUriComponent(targetMerchantId);
        const deepUrl = resolveSafeApiRelativeUrl(
          settings.apiBaseUrl,
          `/merchants/${merchantSegment}?${qp.join('&')}#mer-reviews`,
          `/merchants/${merchantSegment}`
        );
        const fallbackUrl = resolveSafeApiRelativeUrl(
          settings.apiBaseUrl,
          `/merchants/${merchantSegment}`,
          '/'
        );
        const safeHref = toSafeDomExternalHref(deepUrl, fallbackUrl);
        feedbackEl.style.color = 'var(--amber-text)';
        feedbackEl.textContent = '';
        if (safeHref && typeof document.createElement === 'function') {
          const link = document.createElement('a');
          link.href = safeHref;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.style.color = 'var(--accent-text)';
          link.style.textDecoration = 'underline';
          link.style.fontWeight = '600';
          link.textContent = `${t(ctaKey)} ↗`;
          feedbackEl.appendChild(link);
        } else {
          feedbackEl.textContent = t(ctaKey);
        }
      };
      submitBtn.addEventListener('click', () => {
        const selectedReason =
          radios.find((r) => r.checked)?.value || 'messaged_out_of_stock';
        const rawQuotedDigits = (quotedInput?.value || '').replace(
          /[^\d]/g,
          ''
        );
        const parsedQuoted =
          selectedReason === 'quoted_higher_price' && rawQuotedDigits.length > 0
            ? Number.parseInt(rawQuotedDigits, 10)
            : null;
        submitBtn.disabled = true;
        submitBtn.textContent = t('baitReportSending');
        feedbackEl.textContent = '';

        void chrome.runtime
          .sendMessage({
            type: 'RATE_SUBMIT_BAIT_REPORT',
            merchantId: targetMerchantId,
            productId: matchedOfferIdForBait || null,
            action: 'report',
            reason: selectedReason,
            listedPriceVnd:
              typeof targetPriceVnd === 'number' && targetPriceVnd > 0
                ? Math.round(targetPriceVnd)
                : null,
            quotedPriceVnd:
              parsedQuoted && Number.isFinite(parsedQuoted) && parsedQuoted > 0
                ? parsedQuoted
                : null,
          })
          .then((resp: unknown) => {
            const rec = isPlainRecord(resp) ? resp : null;
            const ok = rec ? safeGetOwn(rec, 'ok') === true : false;
            const rawStatus = rec ? safeGetOwn(rec, 'status') : 0;
            const status =
              typeof rawStatus === 'number' && Number.isSafeInteger(rawStatus)
                ? rawStatus
                : 0;
            const rawCode = rec ? safeGetOwn(rec, 'code') : '';
            const errCode = typeof rawCode === 'string' ? rawCode.trim() : '';
            if (ok) {
              feedbackEl.style.color = 'var(--green-text)';
              feedbackEl.textContent = t('baitReportSuccess');
              return;
            }
            if (status === 401) {
              renderBaitReportWebLink('baitReportAuthCta');
              return;
            }
            if (status === 403 && errCode === 'CROSS_SITE') {
              renderBaitReportWebLink('baitReportCrossSiteCta');
              return;
            }
            feedbackEl.style.color = 'var(--danger-text)';
            if (status === 403 && errCode === 'REPORT_DISMISSED') {
              feedbackEl.textContent = t('baitReportDismissedErr');
            } else if (
              status === 403 &&
              BAIT_REPORT_ELIGIBILITY_ERROR_CODES.has(errCode)
            ) {
              feedbackEl.textContent = t('baitReportEligibilityErr');
            } else if (status === 429) {
              feedbackEl.textContent = t('baitReportRateLimitErr');
            } else {
              feedbackEl.textContent = t('baitReportGenericErr');
            }
          })
          .catch(() => {
            feedbackEl.style.color = 'var(--danger-text)';
            feedbackEl.textContent = t('baitReportGenericErr');
          })
          .finally(() => {
            submitBtn.disabled = false;
            submitBtn.textContent = t('baitReportSubmit');
          });
      });
    }
  }

  if (masterUuidForSocial) {
    const socialToggleBtn = root.querySelector<HTMLButtonElement>(
      '[data-social-link-toggle="true"]'
    );
    const socialPanel = root.querySelector<HTMLDivElement>(
      '[data-social-link-panel="true"]'
    );
    const socialInput = root.querySelector<HTMLInputElement>(
      '[data-social-link-input="true"]'
    );
    const socialSubmitBtn = root.querySelector<HTMLButtonElement>(
      '[data-social-link-submit-btn="true"]'
    );
    const socialFeedbackEl = root.querySelector<HTMLDivElement>(
      '[data-social-link-feedback="true"]'
    );

    if (socialToggleBtn && socialPanel) {
      socialToggleBtn.addEventListener('click', () => {
        const opening = socialPanel.style.display === 'none';
        socialPanel.style.display = opening ? 'block' : 'none';
        if (opening) {
          socialInput?.focus();
        }
      });
    }

    if (socialSubmitBtn && socialInput && socialFeedbackEl) {
      const targetMasterId = masterUuidForSocial;
      const renderSocialWebFallback = (
        messageKey: MessageKey,
        ctaKey: MessageKey,
        targetUrl: string
      ): void => {
        const loginFallbackUrl = resolveSafeApiRelativeUrl(
          settings.apiBaseUrl,
          '/login',
          '/login'
        );
        const candidateUrl = targetUrl.trim() || loginFallbackUrl;
        const safeHref = toSafeDomExternalHref(candidateUrl, loginFallbackUrl);
        socialFeedbackEl.style.color = 'var(--amber-text)';
        socialFeedbackEl.textContent = `${t(messageKey)} `;
        if (safeHref && typeof document.createElement === 'function') {
          const link = document.createElement('a');
          link.href = safeHref;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.style.color = 'var(--accent-text)';
          link.style.textDecoration = 'underline';
          link.style.fontWeight = '600';
          link.textContent = `${t(ctaKey)} ↗`;
          socialFeedbackEl.appendChild(link);
        }
      };
      socialSubmitBtn.addEventListener('click', () => {
        void (async () => {
          const rawUrl = safeString(socialInput.value, 1000).trim();
          let validHttps = false;
          if (rawUrl.length >= 12 && rawUrl.length <= 1000) {
            try {
              const parsed = new URL(rawUrl);
              validHttps =
                parsed.protocol === 'https:' &&
                !parsed.username &&
                !parsed.password &&
                Boolean(parsed.hostname);
            } catch {
              validHttps = false;
            }
          }
          if (!validHttps) {
            socialFeedbackEl.style.color = 'var(--danger-text)';
            socialFeedbackEl.textContent = t('socialLinkInvalidUrl');
            return;
          }

          socialSubmitBtn.disabled = true;
          socialSubmitBtn.textContent = t('socialLinkSending');
          socialFeedbackEl.textContent = '';

          try {
            const resp: unknown = await chrome.runtime.sendMessage({
              type: 'RATE_SUBMIT_SOCIAL_LINK',
              masterProductId: targetMasterId,
              url: rawUrl,
            });
            const rec = isPlainRecord(resp) ? resp : null;
            const ok = rec ? safeGetOwn(rec, 'ok') === true : false;
            const rawStatus = rec ? safeGetOwn(rec, 'status') : 0;
            const status =
              typeof rawStatus === 'number' && Number.isSafeInteger(rawStatus)
                ? rawStatus
                : 0;
            const rawCode = rec ? safeGetOwn(rec, 'code') : '';
            const errCode = typeof rawCode === 'string' ? rawCode.trim() : '';

            if (ok) {
              socialInput.value = '';
              socialFeedbackEl.style.color = 'var(--green-text)';
              socialFeedbackEl.textContent = t('socialLinkSuccess');
              return;
            }
            if (status === 401) {
              const loginUrl = resolveSafeApiRelativeUrl(
                settings.apiBaseUrl,
                '/login',
                '/login'
              );
              renderSocialWebFallback(
                'socialLinkAuthRequired',
                'socialLinkSignInCta',
                loginUrl
              );
              return;
            }
            if (status === 403 && errCode === 'CROSS_SITE') {
              renderSocialWebFallback(
                'socialLinkCrossSiteFallback',
                'socialLinkOpenWebCta',
                detailUrl
              );
              return;
            }
            socialFeedbackEl.style.color = 'var(--danger-text)';
            if (status === 409 && errCode === 'DUPLICATE_LINK') {
              socialFeedbackEl.textContent = t('socialLinkDuplicate');
            } else if (status === 429) {
              socialFeedbackEl.textContent = t('socialLinkRateLimited');
            } else if (
              status === 403 &&
              SOCIAL_ELIGIBILITY_ERROR_CODES.has(errCode)
            ) {
              socialFeedbackEl.textContent = t('baitReportEligibilityErr');
            } else if (status === 400) {
              socialFeedbackEl.textContent = t('socialLinkInvalidUrl');
            } else {
              socialFeedbackEl.textContent = t('socialLinkNetworkError');
            }
          } catch {
            socialFeedbackEl.style.color = 'var(--danger-text)';
            socialFeedbackEl.textContent = t('socialLinkNetworkError');
          } finally {
            socialSubmitBtn.disabled = false;
            socialSubmitBtn.textContent = t('socialLinkSubmit');
          }
        })();
      });
    }
  }

  if (pinSlug) {
    for (const btn of safeQuerySelectorAll<HTMLButtonElement>(
      root,
      '[data-pin-alert-toggle="true"]'
    )) {
      try {
        btn.addEventListener('click', () => {
          const existingNow =
            currentPinnedAlerts.find(
              (a) => a.slug.toLowerCase() === pinSlug.toLowerCase()
            ) ?? null;
          const latestBest =
            safePositivePrice(resolveLookupBestPriceVnd(lookup, signal)) ??
            safePositivePrice(existingNow?.bestPriceAtPinVnd) ??
            safePositivePrice(defaultTargetVnd) ??
            10_000;
          const targetVnd =
            safePositivePrice(computeDefaultAlertTargetVnd(latestBest)) ??
            safePositivePrice(defaultTargetVnd) ??
            safePositivePrice(existingNow?.targetPriceVnd) ??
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
      } catch {
        // Ignore poisoned button nodes.
      }
    }
  }

  for (const btn of safeQuerySelectorAll<HTMLButtonElement>(
    root,
    '.variant-btn'
  )) {
    try {
      btn.addEventListener('click', () => {
        const selected = safeString(
          safeGetAttribute(btn, 'data-variant'),
          200
        ).trim();
        if (selected) {
          onSelectVariant(selected);
        }
      });
    } catch {
      // Ignore poisoned button nodes.
    }
  }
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
  const root = safeGetElementById('panel-root');
  const chkOptIn = safeGetElementById(
    'chk-crowd-optin'
  ) as HTMLInputElement | null;
  const chkCheckoutGuard = safeGetElementById(
    'chk-checkout-guard'
  ) as HTMLInputElement | null;
  const inpApiBase = safeGetElementById(
    'inp-api-base'
  ) as HTMLInputElement | null;
  if (!root) return;
  const generation = ++panelLoadGeneration;
  const consentSeqAtStart = consentMutationSeq;
  const checkoutSeqAtStart = checkoutGuardMutationSeq;
  const apiSeqAtStart = apiBaseMutationSeq;
  const cleanSelectedVariant =
    typeof selectedVariant === 'string'
      ? safeString(selectedVariant, 200).trim() || null
      : null;
  const safeRetriesLeft = Math.min(
    STALE_FULL_LOOKUP_RETRIES,
    safeNonNegativeSafeInt(staleRetriesLeft) ?? 0
  );

  try {
    const rawRes: unknown = await chrome.runtime.sendMessage({
      type: 'RATE_SIDEPANEL_FETCH_FULL',
      selectedVariant: cleanSelectedVariant,
    });
    if (generation !== panelLoadGeneration) return;
    const res = isPlainRecord(rawRes) ? rawRes : null;
    if (safeGetOwn(res, 'stale') === true) {
      if (safeRetriesLeft > 0) {
        void loadSidePanel(undefined, safeRetriesLeft - 1, options);
      }
      return;
    }

    const rawSettingsVal = safeGetOwn(res, 'settings');
    const rawSettings = isPlainRecord(rawSettingsVal) ? rawSettingsVal : null;
    const rawApiBase = safeGetOwn(rawSettings, 'apiBaseUrl');
    const rawCheckoutGuard = safeGetOwn(rawSettings, 'checkoutGuardEnabled');
    const settings = normalizeExtensionSettings(rawSettings);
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
      const errStatus = safeHttpStatus(safeGetOwn(res, 'status'));
      const rawErrTitle = safeGetOwn(resSignal, 'title');
      const errTitle =
        typeof rawErrTitle === 'string'
          ? safeString(rawErrTitle, MAX_PANEL_TEXT_LENGTH).trim() || null
          : null;
      const errRetryAfter = safeRetryAfterSeconds(
        safeGetOwn(res, 'retryAfterSeconds')
      );
      renderLookupError(
        root,
        errStatus,
        errTitle,
        () => {
          void loadSidePanel(cleanSelectedVariant ?? undefined);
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
  const safeStatus = safeHttpStatus(status);
  const safeTitle =
    typeof productTitle === 'string'
      ? safeString(productTitle, MAX_PANEL_TEXT_LENGTH).trim() || null
      : null;
  const safeRetryAfter = safeRetryAfterSeconds(retryAfterSeconds);
  currentRenderedSignal = null;
  currentRenderedLookup = null;
  clearBuyOrWaitSlot();
  clearAiDealDigestSlot();
  currentRenderedView = {
    kind: 'error',
    status: safeStatus,
    productTitle: safeTitle,
    retry,
    retryAfterSeconds: safeRetryAfter,
  };
  root.innerHTML = renderLookupErrorHtml(
    classifyLookupFailure(safeStatus),
    safeTitle,
    safeRetryAfter
  );
  try {
    root
      .querySelector<HTMLButtonElement>('[data-action="retry"]')
      ?.addEventListener('click', retry);
  } catch {
    // Ignore poisoned DOM querySelector implementations.
  }
}

function renderQuickQueryLoading(root: HTMLElement, query: string): void {
  const cleanQuery = safeString(query, MAX_QUERY_LENGTH).trim();
  currentRenderedSignal = null;
  currentRenderedLookup = null;
  clearBuyOrWaitSlot();
  clearAiDealDigestSlot();
  currentRenderedView = {
    kind: 'loading',
    query: cleanQuery,
  };
  root.innerHTML = `
    <div class="card">
      <p style="color: var(--text-muted);">${escapeHtml(t('quickLookupLoading', [cleanQuery]))}</p>
    </div>
  `;
}

async function runQuickQuery(query: string): Promise<void> {
  const root = safeGetElementById('panel-root');
  const cleanQuery = safeString(query, MAX_QUERY_LENGTH).trim();
  if (!root || !cleanQuery) return;
  const generation = ++panelLoadGeneration;

  renderQuickQueryLoading(root, cleanQuery);

  try {
    const rawRes: unknown = await chrome.runtime.sendMessage({
      type: 'RATE_SIDEPANEL_QUICK_QUERY',
      query: cleanQuery,
    });
    if (generation !== panelLoadGeneration) return;
    const res = isPlainRecord(rawRes) ? rawRes : null;

    const rawSettingsVal = safeGetOwn(res, 'settings');
    const rawSettings = isPlainRecord(rawSettingsVal) ? rawSettingsVal : null;
    const settings = normalizeExtensionSettings(rawSettings);

    const resSignalVal = safeGetOwn(res, 'signal');
    const resSignal = isPlainRecord(resSignalVal)
      ? (resSignalVal as unknown as ExtractedPageProductSignal)
      : null;
    const resDataVal = safeGetOwn(res, 'data');
    const resData = isPlainRecord(resDataVal)
      ? (resDataVal as unknown as ExtensionLookupData)
      : null;

    if (safeGetOwn(res, 'ok') === false) {
      const errStatus = safeHttpStatus(safeGetOwn(res, 'status'));
      const rawErrTitle = safeGetOwn(resSignal, 'title');
      const errTitle =
        typeof rawErrTitle === 'string'
          ? safeString(rawErrTitle, MAX_PANEL_TEXT_LENGTH).trim() || cleanQuery
          : cleanQuery;
      const errRetryAfter = safeRetryAfterSeconds(
        safeGetOwn(res, 'retryAfterSeconds')
      );
      renderLookupError(
        root,
        errStatus,
        errTitle,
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
  const btnLangVi = document.getElementById('btn-lang-vi');
  const btnLangEn = document.getElementById('btn-lang-en');
  const btnThemeToggle = document.getElementById('btn-theme-toggle');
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

  currentRenderedSignal = null;
  currentRenderedLookup = null;
  currentRenderedView = { kind: 'none' };
  lastConfirmedApiBaseUrl = inpApiBase?.value.trim()
    ? normalizeAllowedApiBaseUrl(inpApiBase.value)
    : DEFAULT_API_BASE_URL;
  lastLoadedPanelApiBaseUrl = lastConfirmedApiBaseUrl;
  currentRenderedSettings = {
    apiBaseUrl: lastConfirmedApiBaseUrl,
    crowdContributeOptIn: false,
    checkoutGuardEnabled: true,
  };

  const rerenderForLocale = () => {
    renderPinnedAlertsSlot();
    const root = safeGetElementById('panel-root');
    if (!root) return;
    if (currentRenderedView.kind === 'loading') {
      renderQuickQueryLoading(root, currentRenderedView.query);
      return;
    }
    if (currentRenderedView.kind === 'error') {
      renderLookupError(
        root,
        currentRenderedView.status,
        currentRenderedView.productTitle,
        currentRenderedView.retry,
        currentRenderedView.retryAfterSeconds
      );
      return;
    }
    if (currentRenderedView.kind === 'content') {
      renderPanelContent(
        root,
        currentRenderedView.signal,
        currentRenderedView.lookup,
        currentRenderedSettings,
        currentRenderedView.onSelectVariant
      );
      return;
    }
    void loadSidePanel(undefined, STALE_FULL_LOOKUP_RETRIES);
  };
  let displayedUiLocale: ExtensionUiLocale = 'vi';
  let displayedUiTheme: 'light' | 'dark' = 'light';
  let themeMutationSeq = 0;
  let themeSaveInFlight = 0;
  let localeMutationSeq = 0;
  let localeHydrated = false;
  const syncSidepanelThemeUi = (theme: 'light' | 'dark') => {
    displayedUiTheme = theme;
    try {
      const rootEl = document.documentElement;
      if (rootEl && rootEl.classList && typeof rootEl.classList.toggle === 'function') {
        rootEl.classList.toggle('dark', theme === 'dark');
      }
    } catch {
      // Ignore read-only documentElement mocks.
    }
    const toggleLabel = t(
      theme === 'dark' ? 'themeToggleToLightAria' : 'themeToggleToDarkAria'
    );
    btnThemeToggle?.setAttribute('aria-pressed', String(theme === 'dark'));
    btnThemeToggle?.setAttribute('aria-label', toggleLabel);
    btnThemeToggle?.setAttribute('title', toggleLabel);
  };
  const syncSidepanelLangUi = (locale: ExtensionUiLocale) => {
    displayedUiLocale = locale;
    setUiLocale(locale);
    btnLangVi?.setAttribute('aria-pressed', String(locale === 'vi'));
    btnLangEn?.setAttribute('aria-pressed', String(locale === 'en'));
    applyDocumentMessages(document);
    syncSidepanelThemeUi(displayedUiTheme);
  };
  const applyManualLocaleSelection = (locale: ExtensionUiLocale) => {
    if (localeHydrated && displayedUiLocale === locale) return;
    const changed = displayedUiLocale !== locale;
    localeMutationSeq += 1;
    localeHydrated = true;
    syncSidepanelLangUi(locale);
    void saveUiLocale(locale);
    if (changed) {
      rerenderForLocale();
    }
  };
  syncSidepanelLangUi('vi');
  btnLangVi?.addEventListener('click', () => {
    applyManualLocaleSelection('vi');
  });
  btnLangEn?.addEventListener('click', () => {
    applyManualLocaleSelection('en');
  });
  btnThemeToggle?.addEventListener('click', () => {
    const nextTheme: 'light' | 'dark' =
      displayedUiTheme === 'dark' ? 'light' : 'dark';
    themeMutationSeq += 1;
    syncSidepanelThemeUi(nextTheme);
    try {
      const setFn = chrome?.storage?.local?.set;
      if (typeof setFn === 'function') {
        themeSaveInFlight += 1;
        void Promise.resolve(
          setFn.call(chrome.storage.local, {
            [UI_THEME_STORAGE_KEY]: nextTheme,
          })
        )
          .catch(() => {})
          .finally(() => {
            themeSaveInFlight = Math.max(0, themeSaveInFlight - 1);
          });
      }
    } catch {
      themeSaveInFlight = Math.max(0, themeSaveInFlight - 1);
    }
  });
  const hydrationLocaleSeq = localeMutationSeq;
  void hydrateUiLocale('vi').then((locale) => {
    localeHydrated = true;
    if (localeMutationSeq !== hydrationLocaleSeq) return;
    if (locale !== displayedUiLocale) {
      syncSidepanelLangUi(locale);
      if (currentRenderedView.kind !== 'none') {
        rerenderForLocale();
      } else {
        renderPinnedAlertsSlot();
      }
    }
  });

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
    const submitted = safeString(inpQuickQuery?.value, MAX_QUERY_LENGTH).trim();
    if (submitted) {
      void runQuickQuery(submitted);
    }
  });

  const finishStorageHydration = (rawStored: unknown) => {
    const stored = isPlainRecord(rawStored) ? rawStored : null;
    if (themeMutationSeq === 0) {
      const rawTheme = safeGetOwn(stored, UI_THEME_STORAGE_KEY);
      syncSidepanelThemeUi(rawTheme === 'dark' ? 'dark' : 'light');
    }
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
      const rawBaseVersion = safeNonNegativeSafeInt(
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
    let storageGetPromise: Promise<unknown>;
    try {
      storageGetPromise = Promise.resolve(
        chrome.storage.local.get([
          'crowdContributeOptIn',
          'crowdConsentVersion',
          'checkoutGuardEnabled',
          'apiBaseUrl',
          PINNED_ALERTS_STORAGE_KEY,
          UI_THEME_STORAGE_KEY,
        ])
      );
    } catch {
      storageGetPromise = Promise.resolve(undefined);
    }
    pinnedAlertsHydrationPromise = storageGetPromise
      .then((stored) => {
        finishStorageHydration(stored);
      })
      .catch(() => {
        finishStorageHydration(undefined);
      });
  }

  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (!isPlainRecord(changes) || typeof areaName !== 'string') return;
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

    const localeChange = safeGetOwn(changes, UI_LOCALE_STORAGE_KEY);
    if (localeChange !== undefined) {
      const nextLocale = parseUiLocale(safeGetOwn(localeChange, 'newValue'));
      if (nextLocale) {
        const changed = nextLocale !== displayedUiLocale;
        localeMutationSeq += 1;
        localeHydrated = true;
        syncSidepanelLangUi(nextLocale);
        if (changed) {
          rerenderForLocale();
        }
      }
    }

    const themeChange = safeGetOwn(changes, UI_THEME_STORAGE_KEY);
    if (themeChange !== undefined && themeSaveInFlight === 0) {
      themeMutationSeq += 1;
      syncSidepanelThemeUi(
        safeGetOwn(themeChange, 'newValue') === 'dark' ? 'dark' : 'light'
      );
    }

    const optInChange = safeGetOwn(changes, 'crowdContributeOptIn');
    const versionChange = safeGetOwn(changes, 'crowdConsentVersion');
    const hasOptIn = optInChange !== undefined;
    const hasVersion = versionChange !== undefined;
    if (!hasOptIn && !hasVersion) return;

    consentMutationSeq += 1;
    sawRawConsentStorage = true;
    const nextOptInValue = safeGetOwn(optInChange, 'newValue') === true;
    const rawNextVersion = safeNonNegativeSafeInt(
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
    const rawInput = safeString(inpApiBase.value, 2048).trim();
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
