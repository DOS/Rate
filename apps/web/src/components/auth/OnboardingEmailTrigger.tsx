'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';

export const ONBOARDING_TRIGGER_STORAGE_PREFIX = 'rate:onboarding-welcome:v1:';
export const ONBOARDING_WELCOME_ENDPOINT = '/api/v1/rate/onboarding/welcome';
export const ONBOARDING_EMAIL_FETCH_TIMEOUT_MS = 10_000;
export const MAX_ATTEMPTED_USER_IDS = 256;
export const MAX_COOKIE_HEADER_LENGTH = 16_384;

const MAX_ONBOARDING_EMAIL_FETCH_TIMEOUT_MS = 60_000;
const MAX_USER_ID_INPUT_LENGTH = 64;
const MAX_EMAIL_INPUT_LENGTH = 320;
const MAX_EMAIL_LENGTH = 254;
const MAX_CONFIRMED_AT_INPUT_LENGTH = 128;
const MAX_CONFIRMED_AT_LENGTH = 64;
const MAX_LOCALE_CANDIDATE_LENGTH = 64;

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const FETCH_ABORTED_OR_TIMED_OUT = Symbol(
  'onboarding_fetch_aborted_or_timed_out'
);
const SET_SIZE_GETTER = Object.getOwnPropertyDescriptor(
  Set.prototype,
  'size'
)?.get;

export type ClientOnboardingLocale = 'vi' | 'en' | 'cs';

const SUPABASE_AUTH_COOKIE_RE =
  /(?:^|;\s*)sb-[a-z0-9_-]{1,64}-auth-token(?:\.\d{1,3})?=[^;\s]/i;
const NEXT_LOCALE_COOKIE_RE = /(?:^|;\s*)NEXT_LOCALE=([^;\s]+)/i;
const USER_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLIENT_LOCALE_CANDIDATE_RE = /^(cs|en|vi)(?:[-_][a-z0-9]{1,8}){0,4}$/;

const attemptedUserIds = new Set<string>();
const inFlightUserIds = new Set<string>();
const inFlightByCache = new WeakMap<Set<string>, Set<string>>([
  [attemptedUserIds, inFlightUserIds],
]);

function noop(): void {}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function readOwnPropChecked(
  obj: Record<string, unknown>,
  key: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    if (!Object.hasOwn(obj, key)) {
      return { ok: true, value: undefined };
    }
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false };
  }
}

function safeIsSet(value: unknown): value is Set<string> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (!(value instanceof Set)) return false;
    if (SET_SIZE_GETTER) {
      return typeof SET_SIZE_GETTER.call(value) === 'number';
    }
    return typeof value.size === 'number';
  } catch {
    return false;
  }
}

function resolveInFlightSet(cache: Set<string>): Set<string> {
  let set = inFlightByCache.get(cache);
  if (!set) {
    set = new Set<string>();
    inFlightByCache.set(cache, set);
  }
  return set;
}

function recordAttemptedUserId(
  cache: Set<string>,
  userId: string,
  maxEntries = MAX_ATTEMPTED_USER_IDS
): void {
  if (cache.has(userId)) {
    return;
  }
  while (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.add(userId);
}

function isSafeCookieHeader(cookieHeader: unknown): cookieHeader is string {
  if (
    typeof cookieHeader !== 'string' ||
    cookieHeader.length === 0 ||
    cookieHeader.length > MAX_COOKIE_HEADER_LENGTH
  ) {
    return false;
  }
  if (
    cookieHeader.includes('\0') ||
    cookieHeader.includes('\r') ||
    cookieHeader.includes('\n') ||
    HAS_LONE_SURROGATE_RE.test(cookieHeader)
  ) {
    return false;
  }
  return true;
}

function normalizeOnboardingUserId(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_USER_ID_INPUT_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (!USER_ID_RE.test(normalized) || normalized === NIL_UUID) {
    return null;
  }
  return normalized;
}

function normalizeOnboardingEmail(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_EMAIL_INPUT_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_EMAIL_LENGTH) {
    return null;
  }
  return trimmed;
}

function normalizeOnboardingConfirmedAt(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CONFIRMED_AT_INPUT_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CONFIRMED_AT_LENGTH) {
    return null;
  }
  return trimmed;
}

function resolveOnboardingFetchTimeoutMs(rawTimeoutMs: unknown): number {
  if (
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs >= 1
  ) {
    return Math.min(
      Math.floor(rawTimeoutMs),
      MAX_ONBOARDING_EMAIL_FETCH_TIMEOUT_MS
    );
  }
  return ONBOARDING_EMAIL_FETCH_TIMEOUT_MS;
}

function isSignalAbortedSafe(signal: AbortSignal | null): boolean {
  if (!signal) return false;
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

export function isTerminalOnboardingResponse(res: unknown): boolean {
  if (res === null || typeof res !== 'object') {
    return false;
  }
  try {
    const rawType = (res as { type?: unknown }).type;
    if (
      rawType !== undefined &&
      rawType !== 'basic' &&
      rawType !== 'cors' &&
      rawType !== 'default'
    ) {
      return false;
    }
    const rawStatus = (res as { status?: unknown }).status;
    if (typeof rawStatus !== 'number' || !Number.isInteger(rawStatus)) {
      return false;
    }
    if (rawStatus >= 200 && rawStatus <= 299) {
      return rawStatus !== 204 && rawStatus !== 205;
    }
    if (rawStatus >= 400 && rawStatus <= 499) {
      return rawStatus !== 408 && rawStatus !== 429;
    }
    return false;
  } catch {
    return false;
  }
}

export function hasSupabaseSessionCookie(
  cookieHeader: string | null | undefined
): boolean {
  if (!isSafeCookieHeader(cookieHeader)) {
    return false;
  }
  return SUPABASE_AUTH_COOKIE_RE.test(cookieHeader);
}

function normalizeClientLocaleCandidate(
  raw: unknown
): ClientOnboardingLocale | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_LOCALE_CANDIDATE_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  const match = CLIENT_LOCALE_CANDIDATE_RE.exec(cleaned);
  if (!match?.[1]) return null;
  return match[1] as ClientOnboardingLocale;
}

export function resolveClientOnboardingLocale(input?: {
  cookieHeader?: string | null;
  htmlLang?: string | null;
  navigatorLanguage?: string | null;
}): ClientOnboardingLocale {
  if (!isSafePlainRecord(input)) {
    return 'vi';
  }

  const cookieProp = readOwnPropChecked(input, 'cookieHeader');
  if (cookieProp.ok && isSafeCookieHeader(cookieProp.value)) {
    const cookieMatch = NEXT_LOCALE_COOKIE_RE.exec(cookieProp.value);
    if (
      cookieMatch?.[1] &&
      cookieMatch[1].length <= MAX_LOCALE_CANDIDATE_LENGTH
    ) {
      let decoded = cookieMatch[1];
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // Keep raw cookie value if percent-decoding fails.
      }
      const fromCookie = normalizeClientLocaleCandidate(decoded);
      if (fromCookie) return fromCookie;
    }
  }

  const htmlProp = readOwnPropChecked(input, 'htmlLang');
  if (htmlProp.ok) {
    const fromHtml = normalizeClientLocaleCandidate(htmlProp.value);
    if (fromHtml) return fromHtml;
  }

  const navProp = readOwnPropChecked(input, 'navigatorLanguage');
  if (navProp.ok) {
    const fromNav = normalizeClientLocaleCandidate(navProp.value);
    if (fromNav) return fromNav;
  }

  return 'vi';
}

export function readDocumentCookieSafe(
  doc: { readonly cookie?: unknown } | null | undefined = typeof document !==
  'undefined'
    ? document
    : null
): string {
  if (!doc || typeof doc !== 'object') return '';
  try {
    const raw = doc.cookie;
    return isSafeCookieHeader(raw) ? raw : '';
  } catch {
    return '';
  }
}

export function readDocumentHtmlLangSafe(
  doc:
    | {
        readonly documentElement?: { readonly lang?: unknown } | null;
      }
    | null
    | undefined = typeof document !== 'undefined' ? document : null
): string | null {
  if (!doc || typeof doc !== 'object') return null;
  try {
    const lang = doc.documentElement?.lang;
    return typeof lang === 'string' ? lang : null;
  } catch {
    return null;
  }
}

export function readNavigatorLanguageSafe(
  nav: { readonly language?: unknown } | null | undefined = typeof navigator !==
  'undefined'
    ? navigator
    : null
): string | null {
  if (!nav || typeof nav !== 'object') return null;
  try {
    const language = nav.language;
    return typeof language === 'string' ? language : null;
  } catch {
    return null;
  }
}

export function extractSessionUserFromEnvelope(
  envelope: unknown
): OnboardingTriggerUser | null {
  if (!isSafePlainRecord(envelope)) return null;

  const errorProp = readOwnPropChecked(envelope, 'error');
  if (!errorProp.ok || errorProp.value) return null;

  const dataProp = readOwnPropChecked(envelope, 'data');
  if (!dataProp.ok || !isSafePlainRecord(dataProp.value)) return null;

  const sessionProp = readOwnPropChecked(dataProp.value, 'session');
  if (!sessionProp.ok || !isSafePlainRecord(sessionProp.value)) return null;

  const userProp = readOwnPropChecked(sessionProp.value, 'user');
  if (!userProp.ok || !isSafePlainRecord(userProp.value)) return null;

  const idProp = readOwnPropChecked(userProp.value, 'id');
  const emailProp = readOwnPropChecked(userProp.value, 'email');
  const confirmedAtProp = readOwnPropChecked(
    userProp.value,
    'email_confirmed_at'
  );
  if (!idProp.ok || !emailProp.ok || !confirmedAtProp.ok) {
    return null;
  }

  return {
    id: typeof idProp.value === 'string' ? idProp.value : null,
    email: typeof emailProp.value === 'string' ? emailProp.value : null,
    email_confirmed_at:
      typeof confirmedAtProp.value === 'string' ? confirmedAtProp.value : null,
  };
}

export function getOnboardingTriggerStorageKey(userId: string): string {
  const normalized =
    typeof userId === 'string' ? userId.trim().toLowerCase() : '';
  return `${ONBOARDING_TRIGGER_STORAGE_PREFIX}${normalized}`;
}

export interface OnboardingTriggerStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface OnboardingTriggerUser {
  id?: string | null;
  email?: string | null;
  email_confirmed_at?: string | null;
}

export interface TriggerOnboardingEmailOptions {
  user: OnboardingTriggerUser | null | undefined;
  locale: ClientOnboardingLocale;
  storage?: OnboardingTriggerStorage | null;
  memoryCache?: Set<string>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal | null;
  timeoutMs?: number;
}

export async function triggerOnboardingEmailOnce(
  options: TriggerOnboardingEmailOptions
): Promise<'triggered' | 'skipped'> {
  if (!isSafePlainRecord(options)) {
    return 'skipped';
  }

  const userProp = readOwnPropChecked(options, 'user');
  const localeProp = readOwnPropChecked(options, 'locale');
  const storageProp = readOwnPropChecked(options, 'storage');
  const memoryCacheProp = readOwnPropChecked(options, 'memoryCache');
  const fetchImplProp = readOwnPropChecked(options, 'fetchImpl');
  const signalProp = readOwnPropChecked(options, 'signal');
  const timeoutMsProp = readOwnPropChecked(options, 'timeoutMs');

  if (
    !userProp.ok ||
    !localeProp.ok ||
    !storageProp.ok ||
    !memoryCacheProp.ok ||
    !fetchImplProp.ok ||
    !signalProp.ok ||
    !timeoutMsProp.ok
  ) {
    return 'skipped';
  }

  const rawUser = userProp.value;
  if (!isSafePlainRecord(rawUser)) {
    return 'skipped';
  }

  const idProp = readOwnPropChecked(rawUser, 'id');
  const emailProp = readOwnPropChecked(rawUser, 'email');
  const confirmedAtProp = readOwnPropChecked(rawUser, 'email_confirmed_at');
  if (!idProp.ok || !emailProp.ok || !confirmedAtProp.ok) {
    return 'skipped';
  }

  const userId = normalizeOnboardingUserId(idProp.value);
  const email = normalizeOnboardingEmail(emailProp.value);
  const confirmedAt = normalizeOnboardingConfirmedAt(confirmedAtProp.value);

  if (!userId || !email || !confirmedAt) {
    return 'skipped';
  }

  const rawSignal = signalProp.value;
  let externalSignal: AbortSignal | null = null;
  if (rawSignal !== undefined && rawSignal !== null) {
    if (typeof rawSignal !== 'object') {
      return 'skipped';
    }
    externalSignal = rawSignal as AbortSignal;
    if (isSignalAbortedSafe(externalSignal)) {
      return 'skipped';
    }
  }

  let cache: Set<string>;
  if (memoryCacheProp.value === undefined) {
    cache = attemptedUserIds;
  } else if (safeIsSet(memoryCacheProp.value)) {
    cache = memoryCacheProp.value;
  } else {
    return 'skipped';
  }

  const inFlight = resolveInFlightSet(cache);
  try {
    if (cache.has(userId) || inFlight.has(userId)) {
      return 'skipped';
    }
  } catch {
    return 'skipped';
  }

  const storageKey = getOnboardingTriggerStorageKey(userId);
  const rawStorage = storageProp.value;
  const storage: OnboardingTriggerStorage | null =
    rawStorage !== null && typeof rawStorage === 'object'
      ? (rawStorage as OnboardingTriggerStorage)
      : null;

  if (storage) {
    try {
      if (
        typeof storage.getItem === 'function' &&
        storage.getItem(storageKey) === '1'
      ) {
        try {
          recordAttemptedUserId(cache, userId);
        } catch {
          // Ignore cache mutation errors.
        }
        return 'skipped';
      }
    } catch {
      // Ignore storage access failures in private/restricted browsers.
    }
  }

  let fetchImpl: typeof fetch;
  if (fetchImplProp.value !== undefined) {
    if (typeof fetchImplProp.value !== 'function') {
      return 'skipped';
    }
    fetchImpl = fetchImplProp.value as typeof fetch;
  } else if (typeof globalThis.fetch === 'function') {
    fetchImpl = globalThis.fetch;
  } else {
    return 'skipped';
  }

  const locale = normalizeClientLocaleCandidate(localeProp.value) ?? 'vi';
  const effectiveTimeoutMs = resolveOnboardingFetchTimeoutMs(
    timeoutMsProp.value
  );

  try {
    inFlight.add(userId);
  } catch {
    return 'skipped';
  }

  const controller =
    typeof AbortController === 'function' ? new AbortController() : null;
  let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;
  let onExternalAbort: (() => void) | null = null;
  let abortedOrTimedOut = false;
  let settleAbortRace: (() => void) | null = null;

  const abortRacePromise = new Promise<typeof FETCH_ABORTED_OR_TIMED_OUT>(
    (resolve) => {
      settleAbortRace = () => {
        resolve(FETCH_ABORTED_OR_TIMED_OUT);
      };
    }
  );

  const triggerAbort = (): void => {
    if (abortedOrTimedOut) return;
    abortedOrTimedOut = true;
    try {
      controller?.abort();
    } catch {
      // Ignore controller abort errors.
    }
    settleAbortRace?.();
  };

  try {
    if (externalSignal) {
      if (isSignalAbortedSafe(externalSignal)) {
        return 'skipped';
      }
      onExternalAbort = () => {
        triggerAbort();
      };
      try {
        if (typeof externalSignal.addEventListener === 'function') {
          externalSignal.addEventListener('abort', onExternalAbort, {
            once: true,
          });
        }
      } catch {
        onExternalAbort = null;
        return 'skipped';
      }
      if (isSignalAbortedSafe(externalSignal)) {
        return 'skipped';
      }
    }

    timerId = globalThis.setTimeout(() => {
      timerId = null;
      triggerAbort();
    }, effectiveTimeoutMs);

    let fetchPromise: Promise<unknown>;
    try {
      fetchPromise = Promise.resolve(
        fetchImpl(ONBOARDING_WELCOME_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ locale }),
          credentials: 'same-origin',
          redirect: 'error',
          keepalive: true,
          ...(controller ? { signal: controller.signal } : {}),
        })
      );
    } catch {
      // Non-blocking best-effort trigger: never surface errors to the user UI,
      // and do not persist so transient failures can retry later.
      return 'triggered';
    }

    let bodyCancelled = false;
    const cancelBodyOnce = (res: unknown): void => {
      if (bodyCancelled) return;
      bodyCancelled = true;
      cancelUnreadResponseBody(
        res as { body?: { cancel?: () => unknown } | null } | null | undefined
      );
    };

    // Ensure late settlements after timeout/abort cancel any unread body and
    // never produce unhandled rejections.
    fetchPromise.then((lateRes) => {
      if (abortedOrTimedOut) {
        cancelBodyOnce(lateRes);
      }
    }, noop);

    const settled = await Promise.race([fetchPromise, abortRacePromise]);
    if (settled === FETCH_ABORTED_OR_TIMED_OUT) {
      return 'triggered';
    }

    cancelBodyOnce(settled);

    if (
      abortedOrTimedOut ||
      isSignalAbortedSafe(externalSignal) ||
      Boolean(controller?.signal.aborted)
    ) {
      return 'triggered';
    }

    if (isTerminalOnboardingResponse(settled)) {
      try {
        recordAttemptedUserId(cache, userId);
      } catch {
        // Ignore cache mutation errors.
      }
      if (storage) {
        try {
          if (typeof storage.setItem === 'function') {
            storage.setItem(storageKey, '1');
          }
        } catch {
          // Ignore quota/security errors.
        }
      }
    }
  } catch {
    // Non-blocking best-effort trigger: never surface errors to the user UI,
    // and do not persist so transient network failures can retry later.
  } finally {
    if (timerId !== null) {
      try {
        globalThis.clearTimeout(timerId);
      } catch {
        // Ignore timer cleanup errors.
      }
      timerId = null;
    }
    if (externalSignal && onExternalAbort) {
      try {
        if (typeof externalSignal.removeEventListener === 'function') {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      } catch {
        // Ignore signal cleanup errors.
      }
    }
    try {
      inFlight.delete(userId);
    } catch {
      // Ignore cleanup errors.
    }
  }

  return 'triggered';
}

export interface OnboardingEffectDeps {
  readonly readCookie?: () => string;
  readonly readHtmlLang?: () => string | null;
  readonly readNavigatorLanguage?: () => string | null;
  readonly readStorage?: () => OnboardingTriggerStorage | null;
  readonly loadSupabase?: () => Promise<unknown>;
  readonly memoryCache?: Set<string>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function readSafeStringCallback(fn: () => unknown): string {
  try {
    const value = fn();
    return isSafeCookieHeader(value) ? value : '';
  } catch {
    return '';
  }
}

function readSafeNullableStringCallback(fn: () => unknown): string | null {
  try {
    const value = fn();
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

export async function executeOnboardingEmailEffect(
  signal: AbortSignal | null,
  deps?: OnboardingEffectDeps
): Promise<'triggered' | 'skipped'> {
  if (isSignalAbortedSafe(signal)) return 'skipped';

  const safeDeps = isSafePlainRecord(deps) ? deps : null;
  const readCookieProp = safeDeps
    ? readOwnPropChecked(safeDeps, 'readCookie')
    : { ok: true as const, value: undefined };
  const readHtmlLangProp = safeDeps
    ? readOwnPropChecked(safeDeps, 'readHtmlLang')
    : { ok: true as const, value: undefined };
  const readNavigatorLanguageProp = safeDeps
    ? readOwnPropChecked(safeDeps, 'readNavigatorLanguage')
    : { ok: true as const, value: undefined };
  const readStorageProp = safeDeps
    ? readOwnPropChecked(safeDeps, 'readStorage')
    : { ok: true as const, value: undefined };
  const loadSupabaseProp = safeDeps
    ? readOwnPropChecked(safeDeps, 'loadSupabase')
    : { ok: true as const, value: undefined };
  const memoryCacheProp = safeDeps
    ? readOwnPropChecked(safeDeps, 'memoryCache')
    : { ok: true as const, value: undefined };
  const fetchImplProp = safeDeps
    ? readOwnPropChecked(safeDeps, 'fetchImpl')
    : { ok: true as const, value: undefined };
  const timeoutMsProp = safeDeps
    ? readOwnPropChecked(safeDeps, 'timeoutMs')
    : { ok: true as const, value: undefined };

  if (
    !readCookieProp.ok ||
    !readHtmlLangProp.ok ||
    !readNavigatorLanguageProp.ok ||
    !readStorageProp.ok ||
    !loadSupabaseProp.ok ||
    !memoryCacheProp.ok ||
    !fetchImplProp.ok ||
    !timeoutMsProp.ok
  ) {
    return 'skipped';
  }

  try {
    const supabase =
      typeof loadSupabaseProp.value === 'function'
        ? await (loadSupabaseProp.value as () => Promise<unknown>)()
        : await (async () => {
            const mod = await import('@/lib/supabase/browser');
            if (typeof mod?.getBrowserSupabase !== 'function') return null;
            return mod.getBrowserSupabase();
          })();

    if (isSignalAbortedSafe(signal)) return 'skipped';
    if (!supabase || typeof supabase !== 'object') return 'skipped';

    let auth: unknown;
    try {
      auth = (supabase as { auth?: unknown }).auth;
    } catch {
      return 'skipped';
    }
    if (!auth || typeof auth !== 'object') return 'skipped';

    let getSession: unknown;
    try {
      getSession = (auth as { getSession?: unknown }).getSession;
    } catch {
      return 'skipped';
    }
    if (typeof getSession !== 'function') return 'skipped';

    const sessionEnvelope = await (
      getSession as (this: unknown) => Promise<unknown>
    ).call(auth);
    if (isSignalAbortedSafe(signal)) return 'skipped';

    const user = extractSessionUserFromEnvelope(sessionEnvelope);
    if (!user) return 'skipped';

    const cookieHeader =
      typeof readCookieProp.value === 'function'
        ? readSafeStringCallback(readCookieProp.value as () => unknown)
        : readDocumentCookieSafe();
    const htmlLang =
      typeof readHtmlLangProp.value === 'function'
        ? readSafeNullableStringCallback(
            readHtmlLangProp.value as () => unknown
          )
        : readDocumentHtmlLangSafe();
    const navigatorLanguage =
      typeof readNavigatorLanguageProp.value === 'function'
        ? readSafeNullableStringCallback(
            readNavigatorLanguageProp.value as () => unknown
          )
        : readNavigatorLanguageSafe();

    const locale = resolveClientOnboardingLocale({
      cookieHeader,
      htmlLang,
      navigatorLanguage,
    });

    let storage: OnboardingTriggerStorage | null = null;
    try {
      if (typeof readStorageProp.value === 'function') {
        const candidate = (readStorageProp.value as () => unknown)();
        storage =
          candidate !== null && typeof candidate === 'object'
            ? (candidate as OnboardingTriggerStorage)
            : null;
      } else if (typeof window !== 'undefined') {
        storage = window.sessionStorage;
      }
    } catch {
      storage = null;
    }

    return await triggerOnboardingEmailOnce({
      user,
      locale,
      storage,
      ...(memoryCacheProp.value !== undefined
        ? { memoryCache: memoryCacheProp.value as Set<string> }
        : {}),
      ...(fetchImplProp.value !== undefined
        ? { fetchImpl: fetchImplProp.value as typeof fetch }
        : {}),
      ...(timeoutMsProp.value !== undefined
        ? { timeoutMs: timeoutMsProp.value as number }
        : {}),
      signal,
    });
  } catch {
    // Swallow all errors so auth/navigation is never affected.
    return 'skipped';
  }
}

function scheduleNonBlocking(task: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  const win = window as Window & {
    requestIdleCallback?: (
      cb: () => void,
      opts?: { timeout: number }
    ) => number;
    cancelIdleCallback?: (id: number) => void;
  };

  if (typeof win.requestIdleCallback === 'function') {
    try {
      const id = win.requestIdleCallback(task, { timeout: 2_000 });
      return () => {
        try {
          win.cancelIdleCallback?.(id);
        } catch {
          // Ignore cleanup failures.
        }
      };
    } catch {
      // Fall through to setTimeout if requestIdleCallback throws.
    }
  }

  const timerId = window.setTimeout(task, 0);
  return () => {
    try {
      window.clearTimeout(timerId);
    } catch {
      // Ignore cleanup failures.
    }
  };
}

/**
 * Non-blocking first-login trigger for Rate standalone onboarding email
 * (DOS/Rate#4427). Only dynamically loads the Supabase browser client when an
 * auth cookie is present, and deduplicates per user in sessionStorage.
 */
export function OnboardingEmailTrigger() {
  const pathname = usePathname();

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (!hasSupabaseSessionCookie(readDocumentCookieSafe())) return;

    let cancelled = false;
    const abortController =
      typeof AbortController === 'function' ? new AbortController() : null;

    const cancelSchedule = scheduleNonBlocking(() => {
      if (cancelled || isSignalAbortedSafe(abortController?.signal ?? null)) {
        return;
      }
      void executeOnboardingEmailEffect(abortController?.signal ?? null).catch(
        noop
      );
    });

    return () => {
      cancelled = true;
      cancelSchedule();
      try {
        abortController?.abort();
      } catch {
        // Ignore abort cleanup failures.
      }
    };
  }, [pathname]);

  return null;
}
