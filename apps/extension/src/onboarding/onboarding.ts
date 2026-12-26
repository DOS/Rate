/**
 * The consent screen shown once at install (DOS/Rate#1603, JOY 2026-11-04:
 * ask at install and keep the side panel toggle, default off). The choice
 * goes to the same setting as the side panel toggle; closing the page leaves
 * the default, off, so nothing extra is sent.
 */
import {
  applyDocumentMessages,
  parseUiLocale,
  saveUiLocale,
  setUiLocale,
  t,
  UI_LOCALE_STORAGE_KEY,
  type ExtensionUiLocale,
} from '../i18n.js';
import { sliceCodePoints, stripLoneSurrogates } from '../surrogate-safe.js';

const OPT_IN_CONSENT_VERSION = 2;
export const DEFAULT_ONBOARDING_PRIVACY_URL = 'https://rate.vn/privacy-policy';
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
    Object.getPrototypeOf(value);
    if (
      value instanceof Date ||
      value instanceof Map ||
      value instanceof Set ||
      value instanceof WeakMap ||
      value instanceof WeakSet ||
      value instanceof RegExp ||
      value instanceof Error ||
      value instanceof Promise ||
      value instanceof ArrayBuffer ||
      ArrayBuffer.isView(value) ||
      value instanceof String ||
      value instanceof Number ||
      value instanceof Boolean
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_OBJECT_KEYS.has(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function isValidHttpHostname(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    Boolean(lower) &&
    !lower.startsWith('.') &&
    !lower.endsWith('.') &&
    !lower.includes('..')
  );
}

/**
 * Strips lone UTF-16 surrogates and control characters and bounds length by
 * Unicode code points before writing text into the onboarding DOM.
 */
export function sanitizeOnboardingText(
  value: unknown,
  maxCodePoints = 500
): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripLoneSurrogates(value)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceCodePoints(cleaned, maxCodePoints);
}

/**
 * Validates that an onboarding hyperlink uses `http:` or `https:` without
 * embedded credentials, control characters, or lone surrogates.
 */
export function sanitizeOnboardingHref(
  rawUrl: unknown,
  fallbackUrl: unknown = DEFAULT_ONBOARDING_PRIVACY_URL
): string {
  const parseSafeHttpUrl = (candidate: unknown): string | null => {
    if (typeof candidate !== 'string') return null;
    if (
      stripLoneSurrogates(candidate) !== candidate ||
      /\p{Cc}/u.test(candidate)
    ) {
      return null;
    }
    const cleaned = candidate.trim();
    if (!cleaned || cleaned.length > 2048 || /\s/.test(cleaned)) return null;
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      if (parsed.username || parsed.password) return null;
      if (!isValidHttpHostname(parsed.hostname)) return null;
      return parsed.href;
    } catch {
      return null;
    }
  };

  const safeFallback =
    parseSafeHttpUrl(fallbackUrl) ?? DEFAULT_ONBOARDING_PRIVACY_URL;
  return parseSafeHttpUrl(rawUrl) ?? safeFallback;
}

export function parseOnboardingConsentVersion(raw: unknown): number {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    Object.is(raw, -0) ||
    raw <= 0
  ) {
    return 0;
  }
  return raw;
}

export function parseStoredConsentSnapshot(
  stored: unknown
): { optIn: boolean; consentVersion: number } | null {
  if (!isPlainRecord(stored)) return null;
  const optIn = ownProp(stored, 'crowdContributeOptIn') === true;
  const consentVersion = parseOnboardingConsentVersion(
    ownProp(stored, 'crowdConsentVersion')
  );
  return { optIn, consentVersion };
}

export function parseConsentStorageChanges(
  changes: unknown,
  areaName: unknown
): {
  hasOptIn: boolean;
  optIn: boolean;
  hasVersion: boolean;
  consentVersion: number;
} | null {
  if (areaName !== 'local' || !isPlainRecord(changes)) return null;
  let hasOptIn = false;
  let hasVersion = false;
  try {
    hasOptIn = Object.prototype.hasOwnProperty.call(
      changes,
      'crowdContributeOptIn'
    );
    hasVersion = Object.prototype.hasOwnProperty.call(
      changes,
      'crowdConsentVersion'
    );
  } catch {
    return null;
  }
  if (!hasOptIn && !hasVersion) return null;

  const rawOptInChange = hasOptIn
    ? ownProp(changes, 'crowdContributeOptIn')
    : undefined;
  const optIn =
    isPlainRecord(rawOptInChange) &&
    ownProp(rawOptInChange, 'newValue') === true;

  const rawVersionChange = hasVersion
    ? ownProp(changes, 'crowdConsentVersion')
    : undefined;
  const consentVersion = isPlainRecord(rawVersionChange)
    ? parseOnboardingConsentVersion(ownProp(rawVersionChange, 'newValue'))
    : 0;

  return { hasOptIn, optIn, hasVersion, consentVersion };
}

export function isValidUpdateSettingsResponse(
  response: unknown,
  expectedOptIn: boolean
): boolean {
  if (typeof expectedOptIn !== 'boolean' || !isPlainRecord(response)) {
    return false;
  }
  if (ownProp(response, 'ok') !== true) return false;
  const settings = ownProp(response, 'settings');
  if (!isPlainRecord(settings)) return false;
  return ownProp(settings, 'crowdContributeOptIn') === expectedOptIn;
}

export function sanitizeOnboardingDocumentLinks(
  doc: Document | null | undefined
): void {
  if (!doc || typeof doc !== 'object') return;
  let links: ArrayLike<Element> | null = null;
  try {
    if (typeof doc.querySelectorAll !== 'function') return;
    links = doc.querySelectorAll('a[href]');
  } catch {
    return;
  }
  if (!links) return;
  let len = 0;
  try {
    len = links.length;
  } catch {
    return;
  }
  if (!Number.isSafeInteger(len) || len <= 0) return;
  for (let i = 0; i < len; i++) {
    try {
      const link = links[i];
      if (!link || typeof link.getAttribute !== 'function') continue;
      const rawHref = link.getAttribute('href');
      const safeHref = sanitizeOnboardingHref(rawHref);
      if (rawHref !== safeHref && typeof link.setAttribute === 'function') {
        link.setAttribute('href', safeHref);
      }
    } catch {
      // Ignore malformed/revoked DOM nodes.
    }
  }
}

let busy = false;
let hydrated = false;
let consentMutationVersion = 0;
let storedOptIn = false;
let storedConsentVersion = 0;
let currentStep = 1;
const TOTAL_STEPS = 4;
let lastStatusKind: 'none' | 'saved' | 'error' = 'none';
let sawUiLocaleChange = false;
let bufferedHydrationUpdate: {
  hasOptIn: boolean;
  optIn: boolean;
  hasVersion: boolean;
  consentVersion: number;
  sawBusy: boolean;
} | null = null;

function isEffectiveOptIn(): boolean {
  return storedOptIn && storedConsentVersion === OPT_IN_CONSENT_VERSION;
}

function safeGetElementById(id: string): HTMLElement | null {
  try {
    if (typeof document === 'undefined' || document === null) return null;
    if (typeof document.getElementById !== 'function') return null;
    return document.getElementById(id);
  } catch {
    return null;
  }
}

function setStatusText(text: string): void {
  const status = safeGetElementById('status');
  if (!status) return;
  try {
    status.textContent = sanitizeOnboardingText(text);
  } catch {
    // Ignore malformed/revoked status elements.
  }
}

function setStatusState(kind: 'none' | 'saved' | 'error', text: string): void {
  lastStatusKind = kind;
  setStatusText(text);
}

function hasStatusText(): boolean {
  const status = safeGetElementById('status');
  if (!status) return false;
  try {
    return typeof status.textContent === 'string' && status.textContent !== '';
  } catch {
    return false;
  }
}

/** Marks the stored choice on its button. */
function markChoice(optIn: boolean | null): void {
  for (const [id, value] of [
    ['btn-no', false],
    ['btn-yes', true],
  ] as const) {
    const btn = safeGetElementById(id);
    if (!btn) continue;
    const active = optIn === value;
    try {
      if (typeof btn.setAttribute === 'function') {
        btn.setAttribute('aria-pressed', String(active));
      }
    } catch {
      // Ignore malformed/revoked button elements.
    }
    try {
      btn.classList?.toggle?.('primary', active);
    } catch {
      // Ignore malformed/revoked classList.
    }
  }
}

async function choose(optIn: boolean): Promise<void> {
  if (typeof optIn !== 'boolean') return;
  // A flag, not disabled buttons, so keyboard focus stays where it was.
  if (busy) return;
  busy = true;
  const mutationAtStart = consentMutationVersion;
  // Cleared first, so the same choice made twice is announced again.
  setStatusState('none', '');
  try {
    const sendMessage =
      typeof chrome !== 'undefined' ? chrome?.runtime?.sendMessage : undefined;
    if (typeof sendMessage !== 'function') {
      throw new Error('runtime unavailable');
    }
    const res: unknown = await sendMessage.call(chrome.runtime, {
      type: 'RATE_UPDATE_SETTINGS',
      crowdContributeOptIn: optIn,
    });
    if (!isValidUpdateSettingsResponse(res, optIn)) {
      throw new Error('not saved');
    }
    if (consentMutationVersion === mutationAtStart) {
      hydrated = true;
      bufferedHydrationUpdate = null;
      storedOptIn = optIn;
      storedConsentVersion = optIn ? OPT_IN_CONSENT_VERSION : 0;
      markChoice(optIn);
      setStatusState(
        'saved',
        t(optIn ? 'onboardingSavedYes' : 'onboardingSavedNo')
      );
    }
  } catch {
    if (hydrated) {
      markChoice(isEffectiveOptIn());
    }
    setStatusState('error', t('onboardingSaveFailed'));
  } finally {
    busy = false;
  }
}

function updateLangButtons(locale: ExtensionUiLocale): void {
  for (const [id, code] of [
    ['btn-lang-vi', 'vi'],
    ['btn-lang-en', 'en'],
  ] as const) {
    const btn = safeGetElementById(id);
    if (!btn) continue;
    try {
      btn.setAttribute?.('aria-pressed', String(locale === code));
    } catch {
      // Ignore malformed/revoked button nodes.
    }
  }
}

function updateStepUi(step: number): void {
  const clamped = Math.max(1, Math.min(TOTAL_STEPS, Math.trunc(step)));
  currentStep = clamped;
  try {
    if (
      typeof document !== 'undefined' &&
      document !== null &&
      typeof document.querySelectorAll === 'function'
    ) {
      const panels = document.querySelectorAll('[data-step]');
      for (let i = 0; i < panels.length; i += 1) {
        const panel = panels[i] as HTMLElement | undefined;
        if (!panel) continue;
        const stepNum = Number(panel.getAttribute?.('data-step'));
        panel.hidden = stepNum !== clamped;
      }
      const dots = document.querySelectorAll('[data-step-dot]');
      for (let i = 0; i < dots.length; i += 1) {
        const dot = dots[i] as HTMLElement | undefined;
        if (!dot) continue;
        const dotNum = Number(dot.getAttribute?.('data-step-dot'));
        dot.classList?.toggle?.('active', dotNum === clamped);
        dot.classList?.toggle?.('done', dotNum < clamped);
        if (dotNum === clamped) {
          dot.setAttribute?.('aria-current', 'step');
        } else {
          dot.removeAttribute?.('aria-current');
        }
      }
    }
  } catch {
    // Ignore malformed/revoked DOM nodes.
  }
  const counter = safeGetElementById('step-counter');
  if (counter) {
    try {
      counter.textContent = sanitizeOnboardingText(
        t('onboardingStepLabel', [String(clamped)])
      );
    } catch {
      // Ignore malformed/revoked counter element.
    }
  }
  const prevBtn = safeGetElementById('btn-prev') as HTMLButtonElement | null;
  if (prevBtn) {
    try {
      prevBtn.disabled = clamped <= 1;
    } catch {
      // Ignore malformed/revoked button.
    }
  }
  const nextBtn = safeGetElementById('btn-next') as HTMLButtonElement | null;
  if (nextBtn) {
    try {
      nextBtn.hidden = clamped >= TOTAL_STEPS;
    } catch {
      // Ignore malformed/revoked button.
    }
  }
  const skipBtn = safeGetElementById('btn-skip') as HTMLButtonElement | null;
  if (skipBtn) {
    try {
      skipBtn.hidden = clamped >= TOTAL_STEPS;
    } catch {
      // Ignore malformed/revoked button.
    }
  }
}

/** The heading of the visible step, which takes focus when a control goes. */
function focusStepHeading(step: number): void {
  try {
    const heading = document.querySelector<HTMLElement>(
      `[data-step="${step}"] :is(h1, h2)`
    );
    heading?.focus?.();
  } catch {
    // Ignore malformed/revoked heading nodes.
  }
}

/**
 * Moves to a step on the user's action. Hiding or disabling the focused button
 * would drop keyboard focus to the page, so the new heading takes it. A locale
 * refresh calls `updateStepUi` directly and never moves focus.
 */
function goToStep(step: number): void {
  let focused: Element | null = null;
  try {
    focused = document.activeElement;
  } catch {
    // Ignore malformed/revoked documents.
  }
  updateStepUi(step);
  if (!focused) return;
  for (const id of ['btn-prev', 'btn-next', 'btn-skip']) {
    const btn = safeGetElementById(id) as HTMLButtonElement | null;
    if (btn !== focused) continue;
    if (btn.hidden || btn.disabled) focusStepHeading(currentStep);
    return;
  }
}

function applyLocalizedOnboarding(locale: ExtensionUiLocale): void {
  setUiLocale(locale);
  try {
    applyDocumentMessages(document);
  } catch {
    // Ignore malformed document during i18n hydration.
  }
  try {
    document.title = sanitizeOnboardingText(t('onboardingTitle'));
  } catch {
    // Ignore malformed/revoked document title setter.
  }
  updateLangButtons(locale);
  updateStepUi(currentStep);
  if (lastStatusKind === 'error') {
    setStatusText(t('onboardingSaveFailed'));
  } else if (lastStatusKind === 'saved' || hasStatusText()) {
    setStatusText(
      t(isEffectiveOptIn() ? 'onboardingSavedYes' : 'onboardingSavedNo')
    );
  }
}

function onDomContentLoaded(): void {
  applyLocalizedOnboarding('vi');
  try {
    sanitizeOnboardingDocumentLinks(document);
  } catch {
    // Ignore malformed/revoked document links.
  }
  markChoice(false);
  try {
    safeGetElementById('btn-no')?.addEventListener?.(
      'click',
      () => void choose(false)
    );
  } catch {
    // Ignore malformed/revoked button.
  }
  try {
    safeGetElementById('btn-yes')?.addEventListener?.(
      'click',
      () => void choose(true)
    );
  } catch {
    // Ignore malformed/revoked button.
  }
  try {
    safeGetElementById('btn-next')?.addEventListener?.('click', () =>
      goToStep(currentStep + 1)
    );
    safeGetElementById('btn-prev')?.addEventListener?.('click', () =>
      goToStep(currentStep - 1)
    );
    safeGetElementById('btn-skip')?.addEventListener?.('click', () =>
      goToStep(TOTAL_STEPS)
    );
    safeGetElementById('btn-lang-vi')?.addEventListener?.('click', () => {
      sawUiLocaleChange = true;
      applyLocalizedOnboarding('vi');
      void saveUiLocale('vi');
    });
    safeGetElementById('btn-lang-en')?.addEventListener?.('click', () => {
      sawUiLocaleChange = true;
      applyLocalizedOnboarding('en');
      void saveUiLocale('en');
    });
    if (
      typeof document !== 'undefined' &&
      document !== null &&
      typeof document.querySelectorAll === 'function'
    ) {
      const dots = document.querySelectorAll('[data-step-dot]');
      for (let i = 0; i < dots.length; i += 1) {
        const dot = dots[i] as HTMLElement | undefined;
        const target = Number(dot?.getAttribute?.('data-step-dot'));
        if (Number.isInteger(target) && target >= 1 && target <= TOTAL_STEPS) {
          dot?.addEventListener?.('click', () => updateStepUi(target));
        }
      }
    }
  } catch {
    // Ignore malformed/revoked navigation elements.
  }
  // The status always shows the stored choice, also one changed in the side
  // panel after this page saved it.
  if (typeof chrome === 'undefined' || chrome === null) return;
  const finishHydration = (stored: unknown) => {
    // The saved language applies even when a consent choice hydrated first.
    if (!sawUiLocaleChange && isPlainRecord(stored)) {
      const savedLocale = parseUiLocale(ownProp(stored, UI_LOCALE_STORAGE_KEY));
      if (savedLocale && savedLocale !== 'vi') {
        applyLocalizedOnboarding(savedLocale);
      }
    }
    if (hydrated) return;
    const buffered = bufferedHydrationUpdate;
    bufferedHydrationUpdate = null;
    const snapshot = parseStoredConsentSnapshot(stored);
    if (!snapshot && !buffered) {
      hydrated = true;
      return;
    }
    const baseOptIn = snapshot?.optIn ?? false;
    const baseVersion = snapshot?.consentVersion ?? 0;
    const baseEffectiveOptIn =
      baseOptIn && baseVersion === OPT_IN_CONSENT_VERSION;
    storedOptIn = buffered?.hasOptIn ? buffered.optIn : baseOptIn;
    storedConsentVersion = buffered?.hasVersion
      ? buffered.consentVersion
      : baseVersion;
    hydrated = true;
    const nextOptIn = isEffectiveOptIn();
    if (buffered) {
      markChoice(nextOptIn);
      if (
        buffered.hasOptIn ||
        buffered.sawBusy ||
        busy ||
        nextOptIn !== baseEffectiveOptIn ||
        hasStatusText()
      ) {
        setStatusState(
          'saved',
          t(nextOptIn ? 'onboardingSavedYes' : 'onboardingSavedNo')
        );
      }
    } else if (!busy) {
      markChoice(nextOptIn);
    }
  };
  try {
    const localStorage = chrome.storage?.local;
    if (localStorage && typeof localStorage.get === 'function') {
      void Promise.resolve(
        localStorage.get([
          'crowdContributeOptIn',
          'crowdConsentVersion',
          UI_LOCALE_STORAGE_KEY,
        ])
      )
        .then((stored) => {
          finishHydration(stored);
        })
        .catch(() => {
          finishHydration(undefined);
        });
    } else {
      finishHydration(undefined);
    }
  } catch {
    finishHydration(undefined);
  }
  try {
    const onChanged = chrome.storage?.onChanged;
    if (onChanged && typeof onChanged.addListener === 'function') {
      onChanged.addListener((changes, areaName) => {
        if (areaName === 'local' && isPlainRecord(changes)) {
          try {
            if (
              Object.prototype.hasOwnProperty.call(
                changes,
                UI_LOCALE_STORAGE_KEY
              )
            ) {
              const rawLocaleChange = ownProp(changes, UI_LOCALE_STORAGE_KEY);
              const nextLocale = isPlainRecord(rawLocaleChange)
                ? parseUiLocale(ownProp(rawLocaleChange, 'newValue'))
                : null;
              if (nextLocale) {
                sawUiLocaleChange = true;
                applyLocalizedOnboarding(nextLocale);
              }
            }
          } catch {
            // Ignore malformed locale storage changes.
          }
        }
        const parsed = parseConsentStorageChanges(changes, areaName);
        if (!parsed) return;
        const { hasOptIn, optIn, hasVersion, consentVersion } = parsed;
        consentMutationVersion += 1;
        if (!hydrated) {
          bufferedHydrationUpdate = {
            hasOptIn: hasOptIn || Boolean(bufferedHydrationUpdate?.hasOptIn),
            optIn: hasOptIn ? optIn : (bufferedHydrationUpdate?.optIn ?? false),
            hasVersion:
              hasVersion || Boolean(bufferedHydrationUpdate?.hasVersion),
            consentVersion: hasVersion
              ? consentVersion
              : (bufferedHydrationUpdate?.consentVersion ?? 0),
            sawBusy: busy || Boolean(bufferedHydrationUpdate?.sawBusy),
          };
          return;
        }
        const prevOptIn = isEffectiveOptIn();
        if (hasOptIn) {
          storedOptIn = optIn;
        }
        if (hasVersion) {
          storedConsentVersion = consentVersion;
        }
        const nextOptIn = isEffectiveOptIn();
        markChoice(nextOptIn);
        if (hasOptIn || busy || nextOptIn !== prevOptIn || hasStatusText()) {
          setStatusState(
            'saved',
            t(nextOptIn ? 'onboardingSavedYes' : 'onboardingSavedNo')
          );
        }
      });
    }
  } catch {
    // Ignore malformed/revoked chrome.storage.onChanged.
  }
}

if (typeof document !== 'undefined' && document !== null) {
  try {
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', onDomContentLoaded);
    }
  } catch {
    // Ignore malformed/revoked document.
  }
}
