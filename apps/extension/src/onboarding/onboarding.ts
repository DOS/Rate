/**
 * The consent screen shown once at install (DOS/Rate#1603, JOY 2026-11-04:
 * ask at install and keep the side panel toggle, default off). The choice
 * goes to the same setting as the side panel toggle; closing the page leaves
 * the default, off, so nothing extra is sent.
 */
import { applyDocumentMessages, t } from '../i18n.js';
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
  setStatusText('');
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
      setStatusText(t(optIn ? 'onboardingSavedYes' : 'onboardingSavedNo'));
    }
  } catch {
    if (hydrated) {
      markChoice(isEffectiveOptIn());
    }
    setStatusText(t('onboardingSaveFailed'));
  } finally {
    busy = false;
  }
}

function onDomContentLoaded(): void {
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
  // The status always shows the stored choice, also one changed in the side
  // panel after this page saved it.
  if (typeof chrome === 'undefined' || chrome === null) return;
  const finishHydration = (stored: unknown) => {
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
        setStatusText(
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
        localStorage.get(['crowdContributeOptIn', 'crowdConsentVersion'])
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
          setStatusText(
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
