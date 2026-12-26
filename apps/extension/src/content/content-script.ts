import {
  extractProductSignalFromDom,
  sanitizeProductUrl,
} from '../extractors/ecommerce-detector.js';
import {
  buildCartItemsSignature,
  extractCartLineItems,
  isCheckoutOrCartUrl,
  sanitizeRateComparisonUrl,
} from '../extractors/checkout-detector.js';
import {
  buildProductSignalSignature,
  formatSafeExtensionPrice,
  formatSafeNumber,
  shouldRenderTrustPill,
  sliceCodePoints,
  stripLoneSurrogates,
} from '../security-guards.js';
import {
  getUiLocale,
  hydrateUiLocale,
  isForeignVietnamese,
  parseUiLocale,
  setUiLocale,
  t,
  UI_LOCALE_STORAGE_KEY,
} from '../i18n.js';
import type {
  CheckoutPriceTrapWarning,
  ExtensionLookupData,
} from '../types.js';
import { RateLimitRetry } from '../rate-limit.js';
import { renderTrustPillShadowHtml } from './trust-pill-view.js';

const HOST_ID = 'rate-vn-trust-pill-host';
const CHECKOUT_GUARD_HOST_ID = 'rate-vn-checkout-guard-host';
const MAX_CHECKOUT_WARNINGS = 3;
const MAX_WARNING_TITLE_LENGTH = 200;
const MAX_STORE_LABEL_LENGTH = 120;
const MAX_URL_LENGTH = 2048;
const MAX_PROTO_DEPTH = 16;
const MAX_DISMISSED_TRUST_PILL_SIGNATURES = 50;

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

function safeNonNegativeSafeNumber(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Object.is(value, -0) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  return value;
}

function safeHttpStatus(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < 100 ||
    value > 599
  ) {
    return null;
  }
  return value;
}

function sanitizeDisplayText(raw: unknown, maxCodePoints: number): string {
  if (
    typeof raw !== 'string' ||
    typeof maxCodePoints !== 'number' ||
    !Number.isSafeInteger(maxCodePoints) ||
    Object.is(maxCodePoints, -0) ||
    maxCodePoints <= 0
  ) {
    return '';
  }
  const cleaned = stripLoneSurrogates(raw)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return sliceCodePoints(cleaned, maxCodePoints).trim();
}

function forEachOwnArrayItem(
  raw: unknown,
  maxItems: number,
  visitor: (item: unknown) => boolean | void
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
    if (visitor(item) === false) break;
  }
}

function safeReadProp(obj: unknown, propName: string): unknown {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    typeof propName !== 'string' ||
    UNSAFE_OBJECT_KEYS.has(propName)
  ) {
    return undefined;
  }
  try {
    let current: object | null = obj;
    let depth = 0;
    while (current && current !== Object.prototype && depth < MAX_PROTO_DEPTH) {
      const desc = Object.getOwnPropertyDescriptor(current, propName);
      if (desc) {
        if ('value' in desc) return desc.value;
        if (typeof desc.get === 'function') return desc.get.call(obj);
        return undefined;
      }
      current = Object.getPrototypeOf(current) as object | null;
      depth += 1;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function safeCallMethod(
  obj: unknown,
  methodName: string,
  ...args: unknown[]
): unknown {
  const fn = safeReadProp(obj, methodName);
  if (typeof fn !== 'function') return undefined;
  try {
    return Function.prototype.apply.call(fn, obj, args);
  } catch {
    return undefined;
  }
}

function sanitizeSafeLocationHref(rawHref: unknown): string {
  if (typeof rawHref !== 'string' || rawHref.length > MAX_URL_LENGTH * 2) {
    return '';
  }
  const cleaned = stripLoneSurrogates(rawHref).trim();
  if (!cleaned || /[\s\p{Cc}]/u.test(cleaned)) {
    return '';
  }
  try {
    const parsed = new URL(cleaned);
    const host = parsed.hostname.toLowerCase();
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password ||
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..')
    ) {
      return '';
    }
    return cleaned;
  } catch {
    return '';
  }
}

function safeLocationHref(): string {
  try {
    if (typeof window === 'undefined' || !window) return '';
    const loc = safeReadProp(window, 'location');
    const href = safeReadProp(loc, 'href');
    return sanitizeSafeLocationHref(href);
  } catch {
    return '';
  }
}

function buildRuntimePayload(
  entries: ReadonlyArray<readonly [string, unknown]>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (!safeIsArray(entries)) return payload;
  forEachOwnArrayItem(entries, 64, (entry) => {
    if (!safeIsArray(entry)) return;
    let key: unknown;
    let value: unknown;
    try {
      key = entry[0];
      value = entry[1];
    } catch {
      return;
    }
    if (typeof key !== 'string' || !key || UNSAFE_OBJECT_KEYS.has(key)) {
      return;
    }
    setOwnProperty(payload, key, value);
  });
  return payload;
}

function removeTrustPillHost(): void {
  try {
    const existing = safeCallMethod(document, 'getElementById', HOST_ID);
    if (existing) {
      safeCallMethod(existing, 'remove');
    }
  } catch {
    // Ignore host page DOM mutation errors
  }
}

function removeCheckoutGuardHost(): void {
  try {
    const existing = safeCallMethod(
      document,
      'getElementById',
      CHECKOUT_GUARD_HOST_ID
    );
    if (existing) {
      safeCallMethod(existing, 'remove');
    }
  } catch {
    // Ignore host page DOM mutation errors
  }
}

function formatPillPrice(
  amount: number | null | undefined,
  currency: string | null | undefined,
  locale = t('langCode')
): string {
  return formatSafeExtensionPrice(amount, {
    currency,
    fallbackText: t('priceUpdating'),
    locale,
  });
}

function isTrustPillSignatureDismissed(signature: string): boolean {
  return (
    signature !== '' &&
    (dismissedTrustPillSignature === signature ||
      dismissedTrustPillSignatures.has(signature))
  );
}

function markTrustPillSignatureDismissed(signature: string): void {
  if (!signature) return;
  dismissedTrustPillSignature = signature;
  if (dismissedTrustPillSignatures.has(signature)) {
    dismissedTrustPillSignatures.delete(signature);
  }
  dismissedTrustPillSignatures.add(signature);
  while (
    dismissedTrustPillSignatures.size > MAX_DISMISSED_TRUST_PILL_SIGNATURES
  ) {
    const oldest = dismissedTrustPillSignatures.values().next().value;
    if (oldest === undefined) break;
    dismissedTrustPillSignatures.delete(oldest);
  }
}

/**
 * Render an isolated Shadow DOM Floating Trust Pill on supported e-commerce pages.
 * Zero host CSS pollution; clicking opens the Chrome Native Side Panel, and the
 * per-product dismiss button hides the pill for the current product signature
 * without affecting other products (DOS/Rate#3855).
 */
function renderShadowTrustPill(
  rawLookup: ExtensionLookupData,
  expectedGeneration = detectGeneration,
  expectedCanonicalUrl?: string,
  expectedSignature = ''
): void {
  if (
    !isPlainRecord(rawLookup) ||
    !shouldRenderTrustPill(rawLookup) ||
    isTrustPillSignatureDismissed(expectedSignature)
  ) {
    removeTrustPillHost();
    return;
  }

  requestAnimationFrame(() => {
    try {
      if (expectedGeneration !== detectGeneration) {
        return;
      }
      if (isTrustPillSignatureDismissed(expectedSignature)) {
        removeTrustPillHost();
        return;
      }
      if (
        expectedCanonicalUrl &&
        sanitizeProductUrl(safeLocationHref()) !== expectedCanonicalUrl
      ) {
        if (expectedSignature && lastProcessedSignature === expectedSignature) {
          lastProcessedSignature = '';
        }
        void inspectCurrentPage();
        return;
      }
      const body = safeReadProp(document, 'body');
      if (!body || typeof body !== 'object') {
        if (expectedSignature && lastProcessedSignature === expectedSignature) {
          lastProcessedSignature = '';
        }
        return;
      }
      const shadowHtml = renderTrustPillShadowHtml(rawLookup);
      if (!shadowHtml) {
        removeTrustPillHost();
        return;
      }
      let host = document.getElementById(HOST_ID);
      if (!host) {
        host = document.createElement('div');
        host.id = HOST_ID;
        document.body.appendChild(host);
      }

      const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
      shadow.innerHTML = shadowHtml;

      const dismissPill = (event?: Event) => {
        if (event && typeof event.stopPropagation === 'function') {
          event.stopPropagation();
        }
        markTrustPillSignatureDismissed(expectedSignature);
        removeTrustPillHost();
      };

      const trigger =
        typeof shadow.getElementById === 'function'
          ? shadow.getElementById('rate-pill-trigger')
          : null;
      if (trigger && typeof trigger.addEventListener === 'function') {
        const openSidePanel = () => {
          sendRuntimeMessageFireAndForget(
            buildRuntimePayload([['type', 'RATE_OPEN_SIDE_PANEL']])
          );
        };
        trigger.addEventListener('click', openSidePanel);
        trigger.addEventListener('keydown', (event: KeyboardEvent) => {
          if (event.key === 'Escape') {
            if (typeof event.preventDefault === 'function') {
              event.preventDefault();
            }
            dismissPill(event);
          }
        });
      }

      const dismissBtn =
        typeof shadow.getElementById === 'function'
          ? shadow.getElementById('rate-pill-dismiss')
          : null;
      if (dismissBtn && typeof dismissBtn.addEventListener === 'function') {
        dismissBtn.addEventListener('click', (event: Event) => {
          dismissPill(event);
        });
        dismissBtn.addEventListener('keydown', (event: KeyboardEvent) => {
          if (event.key === 'Escape') {
            if (typeof event.preventDefault === 'function') {
              event.preventDefault();
            }
            dismissPill(event);
          }
        });
      }
    } catch {
      // Ignore host page DOM mutation errors
    }
  });
}

function sendRuntimeMessageFireAndForget(
  payload: Record<string, unknown>
): void {
  try {
    if (
      typeof chrome === 'undefined' ||
      typeof chrome.runtime?.sendMessage !== 'function'
    ) {
      return;
    }
    void Promise.resolve(chrome.runtime.sendMessage(payload)).catch(() => {
      // Ignore messaging rejections during page unload or worker restart
    });
  } catch {
    // Ignore synchronous messaging errors if extension context was invalidated
  }
}

// Lookups sent from this page, so a late answer for an earlier product is
// ignored (DOS/Rate#1300, #1809).
let detectGeneration = 0;
let lastProcessedSignature = '';
let lastRenderedPillData: {
  data: ExtensionLookupData;
  canonicalUrl: string;
  signature: string;
  generation: number;
} | null = null;
let dismissedTrustPillSignature = '';
const dismissedTrustPillSignatures = new Set<string>();
let hasDetectedProduct = false;
let prerenderListenerAttached = false;
let checkoutGeneration = 0;
let lastCheckoutSignature = '';
let lastRenderedCheckoutWarnings: {
  warnings: readonly CheckoutPriceTrapWarning[];
  signature: string;
  generation: number;
} | null = null;
let dismissedCheckoutSignature = '';
let localCheckoutGuardEnabled = true;
// After a rate limit the same product is looked up again once the wait is over
// (DOS/Rate#1466).
const rateLimitRetry = new RateLimitRetry();

const CHECKOUT_GUARD_STYLES = `
  :host {
    all: initial;
    position: fixed;
    right: 20px;
    bottom: 24px;
    z-index: 2147483646;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .guard-card {
    background: #12151a;
    color: #f3f4f6;
    border: 1.5px solid #d83030;
    border-radius: 14px;
    padding: 12px 14px;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.62);
    max-width: 420px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .guard-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .guard-brand-wrap {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .brand-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: #ff2e29;
    box-shadow: 0 0 9px #ff2e29;
    flex-shrink: 0;
  }
  .guard-brand {
    font-size: 13px;
    font-weight: 800;
    color: #ffffff;
  }
  .guard-badge {
    background: rgba(216, 48, 48, 0.22);
    color: #fca5a5;
    border: 1px solid rgba(216, 48, 48, 0.45);
    border-radius: 999px;
    padding: 2px 8px;
    font-size: 12px;
    font-weight: 700;
  }
  .dismiss-btn {
    background: #1c2027;
    color: #d1d5db;
    border: 1px solid #2a2f3a;
    border-radius: 8px;
    padding: 4px 9px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    flex-shrink: 0;
  }
  .dismiss-btn:hover {
    color: #ffffff;
    border-color: #4b5563;
  }
  .guard-item {
    border-top: 1px solid #232833;
    padding-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .guard-item-title {
    font-size: 13px;
    font-weight: 700;
    color: #ffffff;
    line-height: 1.35;
  }
  .guard-item-body {
    font-size: 12.5px;
    color: #d1d5db;
    line-height: 1.45;
  }
  .guard-cta-link {
    align-self: flex-start;
    margin-top: 2px;
    background: #d83030;
    color: #ffffff;
    text-decoration: none;
    border-radius: 8px;
    padding: 5px 10px;
    font-size: 12.5px;
    font-weight: 700;
  }
`;

function clearShadowChildren(shadow: ShadowRoot): void {
  const candidate = shadow as ShadowRoot & {
    replaceChildren?: () => void;
    firstChild?: ChildNode | null;
    removeChild?: (child: ChildNode) => ChildNode;
  };
  if (typeof candidate.replaceChildren === 'function') {
    candidate.replaceChildren();
    return;
  }
  while (candidate.firstChild && typeof candidate.removeChild === 'function') {
    candidate.removeChild(candidate.firstChild);
  }
}

const MAX_CHECKOUT_WARNING_SCAN = 64;

function collectSafeCheckoutWarnings(
  warnings: unknown
): Record<string, unknown>[] {
  const safeWarnings: Record<string, unknown>[] = [];
  forEachOwnArrayItem(warnings, MAX_CHECKOUT_WARNING_SCAN, (entry) => {
    if (!isPlainRecord(entry)) return;
    const reason = safeGetOwn(entry, 'reason');
    if (reason !== 'cheaper_official' && reason !== 'markup_trap') {
      return;
    }
    safeWarnings.push(entry);
    if (safeWarnings.length >= MAX_CHECKOUT_WARNINGS) {
      return false;
    }
  });
  return safeWarnings;
}

/**
 * Renders an accessible, Shadow-DOM-isolated, dismissible checkout warning banner
 * built strictly with safe DOM APIs (`createElement` + `textContent`) and a
 * strict `https://rate.vn` comparison URL guard.
 */
function renderShadowCheckoutGuardBanner(
  warnings: readonly CheckoutPriceTrapWarning[],
  expectedGeneration: number,
  expectedSignature: string
): void {
  const safeWarnings = collectSafeCheckoutWarnings(warnings);
  if (safeWarnings.length === 0 || !localCheckoutGuardEnabled) {
    lastRenderedCheckoutWarnings = null;
    removeCheckoutGuardHost();
    return;
  }

  requestAnimationFrame(() => {
    try {
      if (
        expectedGeneration !== checkoutGeneration ||
        !localCheckoutGuardEnabled ||
        dismissedCheckoutSignature === expectedSignature ||
        !isCheckoutOrCartUrl(safeLocationHref())
      ) {
        return;
      }

      const body = safeReadProp(document, 'body');
      if (!body || typeof body !== 'object') {
        if (expectedSignature && lastCheckoutSignature === expectedSignature) {
          lastCheckoutSignature = '';
        }
        return;
      }

      let host = document.getElementById(CHECKOUT_GUARD_HOST_ID);
      if (!host) {
        host = document.createElement('div');
        host.id = CHECKOUT_GUARD_HOST_ID;
        document.body.appendChild(host);
      }

      const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
      clearShadowChildren(shadow);

      const styleEl = document.createElement('style');
      styleEl.textContent = CHECKOUT_GUARD_STYLES;
      shadow.appendChild(styleEl);

      const uiLocale = t('langCode');
      const card = document.createElement('div');
      card.className = 'guard-card';
      card.setAttribute('role', 'region');
      card.setAttribute('aria-label', t('checkoutGuardRegionAria'));

      const dismiss = () => {
        dismissedCheckoutSignature = expectedSignature;
        removeCheckoutGuardHost();
      };
      if (typeof card.addEventListener === 'function') {
        card.addEventListener('keydown', (ev: KeyboardEvent) => {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            dismiss();
          }
        });
      }

      const header = document.createElement('div');
      header.className = 'guard-header';

      const brandWrap = document.createElement('div');
      brandWrap.className = 'guard-brand-wrap';

      const dot = document.createElement('span');
      dot.className = 'brand-dot';
      dot.setAttribute('aria-hidden', 'true');
      brandWrap.appendChild(dot);

      const brand = document.createElement('span');
      brand.className = 'guard-brand';
      brand.textContent = 'Rate';
      brandWrap.appendChild(brand);

      const badge = document.createElement('span');
      badge.className = 'guard-badge';
      badge.textContent = t('checkoutGuardTitle');
      brandWrap.appendChild(badge);

      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.id = 'rate-checkout-guard-dismiss';
      dismissBtn.className = 'dismiss-btn';
      dismissBtn.textContent = t('checkoutGuardDismiss');
      if (typeof dismissBtn.addEventListener === 'function') {
        dismissBtn.addEventListener('click', dismiss);
      }

      header.appendChild(brandWrap);
      header.appendChild(dismissBtn);
      card.appendChild(header);

      for (const warning of safeWarnings) {
        const row = document.createElement('div');
        row.className = 'guard-item';

        const titleEl = document.createElement('div');
        titleEl.className = 'guard-item-title';
        const rawTitle = safeGetOwn(warning, 'itemTitle');
        const cleanTitle = sanitizeDisplayText(
          rawTitle,
          MAX_WARNING_TITLE_LENGTH
        );
        titleEl.textContent = cleanTitle;
        if (isForeignVietnamese(cleanTitle)) {
          titleEl.setAttribute('lang', 'vi');
        }
        row.appendChild(titleEl);

        const bodyEl = document.createElement('div');
        bodyEl.className = 'guard-item-body';
        const reason = safeGetOwn(warning, 'reason');
        if (reason === 'cheaper_official') {
          const rawMerchant = safeGetOwn(warning, 'cheaperMerchantName');
          const rawPlatform = safeGetOwn(warning, 'cheaperPlatform');
          const cleanMerchant = sanitizeDisplayText(
            rawMerchant,
            MAX_STORE_LABEL_LENGTH
          );
          const cleanPlatform = sanitizeDisplayText(
            rawPlatform,
            MAX_STORE_LABEL_LENGTH
          );
          const storeLabel = cleanMerchant || cleanPlatform || 'Rate';
          const savingsVnd = safeNonNegativeSafeNumber(
            safeGetOwn(warning, 'savingsVnd')
          );
          const savingsPct = safeNonNegativeSafeNumber(
            safeGetOwn(warning, 'savingsPct')
          );
          bodyEl.textContent = t('checkoutGuardCheaperOfficial', [
            storeLabel,
            formatPillPrice(savingsVnd, 'VND', uiLocale),
            formatSafeNumber(
              savingsPct,
              { min: 1, max: 99, decimals: 1 },
              uiLocale
            ),
          ]);
        } else {
          const markupPct = safeNonNegativeSafeNumber(
            safeGetOwn(warning, 'markupPct')
          );
          const referencePriceVnd = safeNonNegativeSafeNumber(
            safeGetOwn(warning, 'referencePriceVnd')
          );
          bodyEl.textContent = t('checkoutGuardMarkupTrap', [
            formatSafeNumber(
              markupPct,
              { min: 1, max: 10000, decimals: 1 },
              uiLocale
            ),
            formatPillPrice(referencePriceVnd, 'VND', uiLocale),
          ]);
        }
        row.appendChild(bodyEl);

        const linkEl = document.createElement('a');
        linkEl.className = 'guard-cta-link';
        const rawComparisonUrl = safeGetOwn(warning, 'comparisonUrl');
        linkEl.href = sanitizeRateComparisonUrl(
          typeof rawComparisonUrl === 'string' ? rawComparisonUrl : '',
          {
            strictProdHttpsOnly: true,
          }
        );
        linkEl.target = '_blank';
        linkEl.rel = 'noopener noreferrer';
        linkEl.textContent = t('checkoutGuardCompareCta');
        row.appendChild(linkEl);

        card.appendChild(row);
      }

      shadow.appendChild(card);
    } catch {
      // Ignore host page DOM mutation errors
    }
  });
}

async function inspectCheckoutCartPage(currentUrl: string): Promise<void> {
  const items = extractCartLineItems(document, currentUrl);
  if (items.length === 0) {
    ++checkoutGeneration;
    lastCheckoutSignature = '';
    lastRenderedCheckoutWarnings = null;
    removeCheckoutGuardHost();
    return;
  }

  if (
    typeof chrome !== 'undefined' &&
    typeof chrome.storage?.local?.get === 'function'
  ) {
    try {
      const stored: unknown = await chrome.storage.local.get(
        'checkoutGuardEnabled'
      );
      if (isPlainRecord(stored)) {
        localCheckoutGuardEnabled =
          safeGetOwn(stored, 'checkoutGuardEnabled') !== false;
      }
    } catch {
      // Fall through to service worker settings check
    }
  }

  if (!localCheckoutGuardEnabled) {
    ++checkoutGeneration;
    lastCheckoutSignature = '';
    lastRenderedCheckoutWarnings = null;
    removeCheckoutGuardHost();
    return;
  }

  const signature = buildCartItemsSignature(currentUrl, items);
  if (
    signature === dismissedCheckoutSignature ||
    signature === lastCheckoutSignature
  ) {
    return;
  }

  lastCheckoutSignature = signature;
  rateLimitRetry.track(signature);
  lastRenderedCheckoutWarnings = null;
  const generation = ++checkoutGeneration;

  try {
    const response: unknown = await chrome.runtime.sendMessage(
      buildRuntimePayload([
        ['type', 'RATE_CHECKOUT_GUARD_LOOKUP'],
        ['pageUrl', currentUrl],
        ['items', items],
      ])
    );

    if (generation !== checkoutGeneration) return;
    if (!isPlainRecord(response)) {
      lastCheckoutSignature = '';
      lastRenderedCheckoutWarnings = null;
      removeCheckoutGuardHost();
      return;
    }
    if (safeGetOwn(response, 'stale') === true) return;
    if (!isCheckoutOrCartUrl(safeLocationHref())) {
      lastRenderedCheckoutWarnings = null;
      removeCheckoutGuardHost();
      return;
    }
    if (safeGetOwn(response, 'enabled') === false) {
      localCheckoutGuardEnabled = false;
      lastCheckoutSignature = '';
      lastRenderedCheckoutWarnings = null;
      removeCheckoutGuardHost();
      return;
    }
    const ok = safeGetOwn(response, 'ok');
    if (typeof ok !== 'boolean') {
      lastCheckoutSignature = '';
      lastRenderedCheckoutWarnings = null;
      removeCheckoutGuardHost();
      return;
    }
    const status = safeHttpStatus(safeGetOwn(response, 'status'));
    const retryAfterSeconds = safeNonNegativeSafeNumber(
      safeGetOwn(response, 'retryAfterSeconds')
    );
    if (ok === false) {
      if (status === 429) {
        const retryMeta: {
          ok?: boolean;
          status?: number | null;
          retryAfterSeconds?: number;
        } = {};
        setOwnProperty(retryMeta, 'ok', false);
        setOwnProperty(retryMeta, 'status', 429);
        if (retryAfterSeconds !== null) {
          setOwnProperty(retryMeta, 'retryAfterSeconds', retryAfterSeconds);
        }
        rateLimitRetry.after(signature, retryMeta, () => {
          lastCheckoutSignature = '';
          void inspectCurrentPage();
        });
      } else {
        lastCheckoutSignature = '';
      }
      lastRenderedCheckoutWarnings = null;
      removeCheckoutGuardHost();
      return;
    }
    const rawWarnings = safeGetOwn(response, 'warnings');
    const safeWarnings = collectSafeCheckoutWarnings(rawWarnings);
    if (ok === true && safeWarnings.length > 0) {
      const typedWarnings =
        safeWarnings as unknown as readonly CheckoutPriceTrapWarning[];
      lastRenderedCheckoutWarnings = {
        warnings: typedWarnings,
        signature,
        generation,
      };
      renderShadowCheckoutGuardBanner(
        typedWarnings,
        generation,
        signature
      );
    } else {
      lastRenderedCheckoutWarnings = null;
      removeCheckoutGuardHost();
    }
  } catch {
    if (generation === checkoutGeneration) {
      lastCheckoutSignature = '';
      lastRenderedCheckoutWarnings = null;
      removeCheckoutGuardHost();
    }
  }
}

function deferWhilePrerendering(): boolean {
  if (safeReadProp(document, 'prerendering') !== true) {
    return false;
  }
  if (!prerenderListenerAttached) {
    const addListener = safeReadProp(document, 'addEventListener');
    if (typeof addListener === 'function') {
      prerenderListenerAttached = true;
      const opts = {} as { once: boolean };
      setOwnProperty(opts, 'once', true);
      safeCallMethod(
        document,
        'addEventListener',
        'prerenderingchange',
        () => {
          prerenderListenerAttached = false;
          void inspectCurrentPage();
        },
        opts
      );
    }
  }
  return true;
}

async function inspectCurrentPage(): Promise<void> {
  try {
    if (deferWhilePrerendering()) return;
    requestAnimationFrame(async () => {
      try {
        if (deferWhilePrerendering()) return;
        const currentUrl = safeLocationHref();
        const isCheckoutRoute = isCheckoutOrCartUrl(currentUrl);
        const signal = isCheckoutRoute
          ? null
          : extractProductSignalFromDom(document, currentUrl);
        if (!signal) {
          ++detectGeneration;
          const shouldNotifyCleared = hasDetectedProduct;
          hasDetectedProduct = false;
          lastProcessedSignature = '';
          lastRenderedPillData = null;
          rateLimitRetry.track('');
          removeTrustPillHost();
          if (shouldNotifyCleared) {
            sendRuntimeMessageFireAndForget(
              buildRuntimePayload([['type', 'RATE_PRODUCT_CLEARED']])
            );
          }
          if (isCheckoutRoute) {
            await inspectCheckoutCartPage(currentUrl);
          } else {
            ++checkoutGeneration;
            lastCheckoutSignature = '';
            lastRenderedCheckoutWarnings = null;
            removeCheckoutGuardHost();
          }
          return;
        }

        ++checkoutGeneration;
        lastCheckoutSignature = '';
        lastRenderedCheckoutWarnings = null;
        removeCheckoutGuardHost();

        const signature = buildProductSignalSignature(signal);
        if (signature === lastProcessedSignature) return;
        lastProcessedSignature = signature;
        hasDetectedProduct = true;
        // Only the latest page's answer may draw or clear the pill: on a
        // single-page shop an earlier lookup can answer after a later one.
        lastRenderedPillData = null;
        const generation = ++detectGeneration;

        try {
          rateLimitRetry.track(signature);
          const rawResponse: unknown = await chrome.runtime.sendMessage(
            buildRuntimePayload([
              ['type', 'RATE_PRODUCT_DETECTED'],
              ['signal', signal],
            ])
          );

          if (generation !== detectGeneration) return;
          if (!isPlainRecord(rawResponse)) {
            lastProcessedSignature = '';
            lastRenderedPillData = null;
            removeTrustPillHost();
            return;
          }
          if (safeGetOwn(rawResponse, 'stale') === true) return;
          if (sanitizeProductUrl(safeLocationHref()) !== signal.canonicalUrl) {
            lastProcessedSignature = '';
            lastRenderedPillData = null;
            void inspectCurrentPage();
            return;
          }
          const ok = safeGetOwn(rawResponse, 'ok');
          if (typeof ok !== 'boolean') {
            lastProcessedSignature = '';
            lastRenderedPillData = null;
            removeTrustPillHost();
            return;
          }
          const rawStatus = safeGetOwn(rawResponse, 'status');
          const status = safeHttpStatus(rawStatus);
          const retryAfterSeconds = safeNonNegativeSafeNumber(
            safeGetOwn(rawResponse, 'retryAfterSeconds')
          );
          if (ok === false && rawStatus === undefined) {
            lastProcessedSignature = '';
            lastRenderedPillData = null;
            hasDetectedProduct = false;
            removeTrustPillHost();
            return;
          }
          if (
            ok === false &&
            rawStatus !== undefined &&
            rawStatus !== null &&
            status === null
          ) {
            lastProcessedSignature = '';
            lastRenderedPillData = null;
            removeTrustPillHost();
            return;
          }
          const responseData = safeGetOwn(rawResponse, 'data');
          if (
            ok === true &&
            responseData !== undefined &&
            responseData !== null &&
            !isPlainRecord(responseData)
          ) {
            lastProcessedSignature = '';
            lastRenderedPillData = null;
            removeTrustPillHost();
            return;
          }
          const response: {
            ok?: boolean;
            status?: number | null;
            retryAfterSeconds?: number;
          } = {};
          setOwnProperty(response, 'ok', ok);
          if (status !== null) {
            setOwnProperty(response, 'status', status);
          } else if (rawStatus === null) {
            setOwnProperty(response, 'status', null);
          }
          if (retryAfterSeconds !== null) {
            setOwnProperty(response, 'retryAfterSeconds', retryAfterSeconds);
          }
          rateLimitRetry.after(signature, response, () => {
            lastProcessedSignature = '';
            void inspectCurrentPage();
          });
          if (ok === true && isPlainRecord(responseData)) {
            const lookupData = responseData as unknown as ExtensionLookupData;
            lastRenderedPillData = {
              data: lookupData,
              canonicalUrl: signal.canonicalUrl,
              signature,
              generation,
            };
            if (isTrustPillSignatureDismissed(signature)) {
              removeTrustPillHost();
            } else {
              renderShadowTrustPill(
                lookupData,
                generation,
                signal.canonicalUrl,
                signature
              );
            }
          } else {
            // Nothing matched or the lookup failed: never leave the previous
            // product's pill on a single-page shop (DOS/Rate#1300).
            lastRenderedPillData = null;
            removeTrustPillHost();
          }
        } catch {
          // Messaging failed (page unloading, worker restarting): drop the pill
          // and reset the signature so subsequent navigation or DOM mutations can
          // retry the lookup (DOS/Rate#1300, #5083).
          if (generation === detectGeneration) {
            lastProcessedSignature = '';
            lastRenderedPillData = null;
            removeTrustPillHost();
          }
        }
      } catch {
        // Guard async rAF callback against unexpected errors so they never
        // surface as unhandled promise rejections (DOS/Rate#5083).
      }
    });
  } catch {
    // Ignore host page scheduling errors
  }
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleImmediateInspection(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  void inspectCurrentPage();
}

// Initial inspection + lightweight observation for SPA route/variant selection changes
if (
  typeof document !== 'undefined' &&
  typeof requestAnimationFrame === 'function'
) {
  void inspectCurrentPage();
}

if (typeof window !== 'undefined') {
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', scheduleImmediateInspection);
    window.addEventListener('hashchange', scheduleImmediateInspection);
  }
  const nav = safeReadProp(window, 'navigation');
  if (nav && typeof safeReadProp(nav, 'addEventListener') === 'function') {
    safeCallMethod(
      nav,
      'addEventListener',
      'currententrychange',
      scheduleImmediateInspection
    );
  }
}

if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
  const observer = new MutationObserver(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void inspectCurrentPage();
    }, 700);
  });

  const observeBodyNode = (body: unknown): boolean => {
    if (!body || typeof body !== 'object') {
      return false;
    }
    try {
      observer.observe(body as Node, {
        childList: true,
        subtree: true,
      });
      return true;
    } catch {
      // Ignore host DOM observation errors
      return false;
    }
  };

  const initialBody = safeReadProp(document, 'body');
  if (initialBody && typeof initialBody === 'object') {
    observeBodyNode(initialBody);
  } else if (typeof safeReadProp(document, 'addEventListener') === 'function') {
    const opts = {} as { once: boolean };
    setOwnProperty(opts, 'once', true);
    let handledDomContentLoaded = false;
    safeCallMethod(
      document,
      'addEventListener',
      'DOMContentLoaded',
      () => {
        if (handledDomContentLoaded) return;
        handledDomContentLoaded = true;
        if (observeBodyNode(safeReadProp(document, 'body'))) {
          void inspectCurrentPage();
        }
      },
      opts
    );
  }
}

if (typeof chrome !== 'undefined') {
  const rerenderContentOverlaysForLocale = () => {
    if (
      lastRenderedPillData &&
      lastRenderedPillData.generation === detectGeneration &&
      !isTrustPillSignatureDismissed(lastRenderedPillData.signature)
    ) {
      renderShadowTrustPill(
        lastRenderedPillData.data,
        lastRenderedPillData.generation,
        lastRenderedPillData.canonicalUrl,
        lastRenderedPillData.signature
      );
    }
    if (
      localCheckoutGuardEnabled &&
      lastRenderedCheckoutWarnings &&
      lastRenderedCheckoutWarnings.generation === checkoutGeneration &&
      lastRenderedCheckoutWarnings.signature !== dismissedCheckoutSignature
    ) {
      renderShadowCheckoutGuardBanner(
        lastRenderedCheckoutWarnings.warnings,
        lastRenderedCheckoutWarnings.generation,
        lastRenderedCheckoutWarnings.signature
      );
    }
  };
  if (typeof chrome.storage?.local?.get === 'function') {
    setUiLocale('vi');
    void hydrateUiLocale('vi').then((locale) => {
      if (locale !== 'vi') {
        rerenderContentOverlaysForLocale();
      }
    });
  }
  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName !== 'local' || !isPlainRecord(changes)) return;
    const localeChange = safeGetOwn(changes, UI_LOCALE_STORAGE_KEY);
    if (isPlainRecord(localeChange)) {
      const nextLocale = parseUiLocale(safeGetOwn(localeChange, 'newValue'));
      if (nextLocale && nextLocale !== getUiLocale()) {
        setUiLocale(nextLocale);
        rerenderContentOverlaysForLocale();
      }
    }
    const change = safeGetOwn(changes, 'checkoutGuardEnabled');
    if (!isPlainRecord(change)) {
      return;
    }
    const enabled = safeGetOwn(change, 'newValue') !== false;
    localCheckoutGuardEnabled = enabled;
    if (!enabled) {
      ++checkoutGeneration;
      lastCheckoutSignature = '';
      lastRenderedCheckoutWarnings = null;
      removeCheckoutGuardHost();
    } else if (isCheckoutOrCartUrl(safeLocationHref())) {
      lastCheckoutSignature = '';
      dismissedCheckoutSignature = '';
      void inspectCurrentPage();
    }
  });
}
