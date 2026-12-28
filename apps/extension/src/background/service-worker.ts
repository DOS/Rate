import { RATE_API_V1_ENDPOINTS } from '@repo/shared-data';
import { EXTENSION_MARKETPLACES } from '@repo/shared-data/rules';
import type {
  ExtensionLookupData,
  ExtensionSettings,
  ExtractedPageProductSignal,
  SupportedEcommercePlatform,
} from '../types.js';
import {
  detectEcommercePlatform,
  extractIdsFromUrl,
  sanitizeProductUrl,
} from '../extractors/ecommerce-detector.js';
import {
  buildCartItemLookupSignal,
  buildCartLookupCacheKey,
  CheckoutLookupCoordinator,
  detectCheckoutPlatform,
  evaluateCheckoutItemTrap,
  sanitizeCartLineItems,
} from '../extractors/checkout-detector.js';
import {
  buildExtensionObservationV1,
  buildLookupParams,
  DEFAULT_API_BASE_URL,
  isOnboardingSender,
  isPrivilegedExtensionSender,
  normalizeAllowedApiBaseUrl,
  ONBOARDING_PAGE_PATH,
  parseLookupJsonPayload,
  resolveLookupPriceCurrency,
  sanitizeExtensionProductSignal,
  selectFreshestSessionSignal,
  sliceCodePoints,
  stripLoneSurrogates,
} from '../security-guards.js';
import {
  createBoundedTimeoutSignal,
  readBoundedJsonResponse,
  releaseResponseBody,
} from '../bounded-json.js';
import { LookupCooldown } from '../rate-limit.js';
import {
  ObservationClient,
  PENDING_ERASURE_KEY,
} from './observation-client.js';
import {
  hydrateUiLocale,
  parseUiLocale,
  setUiLocale,
  t,
  UI_LOCALE_STORAGE_KEY,
} from '../i18n.js';
import { resolveActionBadge } from '../verdict-display.js';
import {
  getBuyOrWaitHandoffCopy,
  isSmartTargetReached,
  sanitizeCompareSlug,
  SMART_TARGET_HIT_BADGE_COLOR,
  SMART_TARGET_HIT_BADGE_TEXT,
} from '../sidepanel/buy-or-wait-handoff.js';
import {
  resolveLookupBestPriceVnd,
  resolvePinEligibleProductSlug,
} from '../sidepanel/panel-view.js';

const MAX_QUICK_QUERY_LENGTH = 500;
const MAX_VARIANT_LENGTH = 200;
const MAX_ENDPOINT_URL_LENGTH = 8192;
const MAX_BARE_URL_LENGTH = 2048;
const MAX_SUBMIT_RESPONSE_BYTES = 64 * 1024;
const MAX_LOOKUP_RESPONSE_BYTES = 256 * 1024;
const LOOKUP_TIMEOUT_MS = 10_000;
const SUBMIT_TIMEOUT_MS = 8_000;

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

function safeTimestampMs(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < 0
  ) {
    return null;
  }
  return value;
}

function safeNowMs(): number {
  try {
    const ts = Date.now();
    return safeTimestampMs(ts) ?? 0;
  } catch {
    return 0;
  }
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

function sanitizeBoundedText(value: unknown, maxCodePoints: number): string {
  if (
    typeof value !== 'string' ||
    typeof maxCodePoints !== 'number' ||
    !Number.isSafeInteger(maxCodePoints) ||
    Object.is(maxCodePoints, -0) ||
    maxCodePoints <= 0
  ) {
    return '';
  }
  const cleaned = stripLoneSurrogates(value)
    .replace(/\p{Cc}+/gu, ' ')
    .trim();
  if (!cleaned) return '';
  return sliceCodePoints(cleaned, maxCodePoints).trim();
}

function sanitizeExtensionVersion(rawVersion: unknown): string {
  if (typeof rawVersion !== 'string') return '0.0.0';
  const cleaned = sliceCodePoints(
    stripLoneSurrogates(rawVersion)
      .replace(/\p{Cc}+/gu, '')
      .trim(),
    64
  ).trim();
  return cleaned || '0.0.0';
}

function sanitizeErrorMessage(err: unknown, fallback: string): string {
  try {
    if (err instanceof Error) {
      const cleaned = sanitizeBoundedText(err.message, 300);
      if (cleaned) return cleaned;
    }
  } catch {
    // Fall back to static error message
  }
  return fallback;
}

function safeGetFirstArrayItem(raw: unknown): unknown {
  if (!safeIsArray(raw)) return undefined;
  try {
    const rawLen = raw.length;
    if (!Number.isSafeInteger(rawLen) || rawLen <= 0) return undefined;
    return Object.hasOwn(raw, '0') ? raw[0] : undefined;
  } catch {
    return undefined;
  }
}

function safeSendResponse(
  sendResponse: unknown,
  payload: Record<string, unknown>
): void {
  if (typeof sendResponse !== 'function') return;
  try {
    (sendResponse as (response: unknown) => void)(payload);
  } catch {
    // Ignore closed message channel errors
  }
}

function hasAnyOwnArrayItem(raw: unknown): boolean {
  if (!safeIsArray(raw)) return false;
  let length = 0;
  try {
    const rawLen = raw.length;
    length = Number.isSafeInteger(rawLen) && rawLen >= 0 ? rawLen : 0;
  } catch {
    return false;
  }
  if (length === 0) return false;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return false;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length) continue;
    try {
      if (Object.hasOwn(raw, key)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

function isSafeHttpOrHttpsUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  if (stripLoneSurrogates(rawUrl) !== rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_ENDPOINT_URL_LENGTH ||
    /[\s\p{Cc}]/u.test(trimmed)
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      !parsed.username &&
      !parsed.password &&
      Boolean(host) &&
      !host.startsWith('.') &&
      !host.endsWith('.') &&
      !host.includes('..')
    );
  } catch {
    return false;
  }
}

function parseSafeSocialReviewUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  if (stripLoneSurrogates(rawUrl) !== rawUrl) return null;
  if (/\p{Cc}/u.test(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  if (
    trimmed.length < 12 ||
    trimmed.length > 1000 ||
    /\s/.test(trimmed) ||
    !/^https:\/\//i.test(trimmed)
  ) {
    return null;
  }
  const authority = trimmed.slice(8).split(/[/?#\\]/, 1)[0] ?? '';
  if (!authority || authority.includes('@')) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..') ||
      !host.includes('.')
    ) {
      return null;
    }
    const normalized = parsed.toString();
    if (normalized.length < 12 || normalized.length > 1000) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

const DEFAULT_SETTINGS: ExtensionSettings = {
  apiBaseUrl: DEFAULT_API_BASE_URL,
  crowdContributeOptIn: false,
  checkoutGuardEnabled: true,
};

/**
 * The consent the opt-in was given under. Version 2 is ExtensionObservation
 * v1 with its submitter id (DOS/Rate#1606); an opt-in given to the older
 * crowd signal counts as off until the user says yes again.
 */
const OPT_IN_CONSENT_VERSION = 2;
let lastSeenPendingErasure = false;

async function getSettings(): Promise<ExtensionSettings> {
  try {
    const rawStored: unknown = await chrome.storage.local.get([
      'apiBaseUrl',
      'crowdContributeOptIn',
      'crowdConsentVersion',
      'checkoutGuardEnabled',
      PENDING_ERASURE_KEY,
    ]);
    const stored = Object.create(null) as {
      apiBaseUrl: unknown;
      crowdContributeOptIn: unknown;
      crowdConsentVersion: unknown;
      checkoutGuardEnabled: unknown;
    };
    setOwnProperty(stored, 'apiBaseUrl', safeGetOwn(rawStored, 'apiBaseUrl'));
    setOwnProperty(
      stored,
      'crowdContributeOptIn',
      safeGetOwn(rawStored, 'crowdContributeOptIn')
    );
    setOwnProperty(
      stored,
      'crowdConsentVersion',
      safeGetOwn(rawStored, 'crowdConsentVersion')
    );
    setOwnProperty(
      stored,
      'checkoutGuardEnabled',
      safeGetOwn(rawStored, 'checkoutGuardEnabled')
    );
    lastSeenPendingErasure = hasAnyOwnArrayItem(
      safeGetOwn(rawStored, PENDING_ERASURE_KEY)
    );
    return {
      apiBaseUrl: normalizeAllowedApiBaseUrl(
        typeof stored.apiBaseUrl === 'string' ? stored.apiBaseUrl : null
      ),
      crowdContributeOptIn:
        stored.crowdContributeOptIn === true &&
        stored.crowdConsentVersion === OPT_IN_CONSENT_VERSION,
      checkoutGuardEnabled: stored.checkoutGuardEnabled !== false,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/**
 * A lookup either answers (data may be null: nothing matched) or fails with
 * the HTTP status, `null` for a network error or timeout, so the panel can
 * say which (DOS/Rate#1300).
 */
type LookupOutcome =
  | { ok: true; data: ExtensionLookupData | null }
  | {
      ok: false;
      status: number | null;
      /** Seconds until lookups resume after a 429 (DOS/Rate#1466). */
      retryAfterSeconds?: number;
    };

// The version the API sees, from the manifest, so a release bump reaches the header
// (DOS/Rate#1466).
const EXTENSION_VERSION: string = (() => {
  try {
    const rawVersion: unknown = chrome.runtime.getManifest().version;
    return sanitizeExtensionVersion(rawVersion);
  } catch {
    return '0.0.0';
  }
})();

// After a 429 no lookup is sent until the server's Retry-After has passed: kept in memory
// and in session storage, so a restarted worker keeps waiting (DOS/Rate#1466).
const RATE_LIMIT_KEY = 'lookup_rate_limited_until';
const lookupCooldown = new LookupCooldown({
  get: async () => {
    const rawStored: unknown = await chrome.storage.session.get(RATE_LIMIT_KEY);
    return safeGetOwn(rawStored, RATE_LIMIT_KEY);
  },
  set: async (untilMs) => {
    const payload: Record<string, unknown> = {};
    setOwnProperty(payload, RATE_LIMIT_KEY, untilMs);
    await chrome.storage.session.set(payload);
  },
});

function isAbortSignalAborted(signal: AbortSignal | undefined): boolean {
  if (!signal) return false;
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

function safeAbortReason(signal: AbortSignal | undefined): unknown {
  if (!signal) return undefined;
  try {
    return signal.reason;
  } catch {
    return undefined;
  }
}

async function requestLookup(endpoint: string): Promise<LookupOutcome> {
  if (!isSafeHttpOrHttpsUrl(endpoint)) {
    return { ok: false, status: null };
  }
  const waitSeconds = await lookupCooldown.secondsLeft();
  if (waitSeconds > 0) {
    return { ok: false, status: 429, retryAfterSeconds: waitSeconds };
  }
  const { signal, cleanup } = createBoundedTimeoutSignal(LOOKUP_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Extension-Version': EXTENSION_VERSION,
        },
        redirect: 'error',
        ...(signal ? { signal } : {}),
      });
    } catch {
      return { ok: false, status: null };
    }
    let status: number | null = null;
    let responseOk = false;
    try {
      status = safeHttpStatus(response.status);
      responseOk = response.ok === true;
    } catch {
      releaseResponseBody(response);
      return { ok: false, status: null };
    }
    if (status === 429) {
      try {
        let retryAfterHeader: string | null = null;
        try {
          const rawHeader: unknown = response.headers.get('Retry-After');
          retryAfterHeader = typeof rawHeader === 'string' ? rawHeader : null;
        } catch {
          retryAfterHeader = null;
        }
        const heldSeconds = await lookupCooldown.hold(retryAfterHeader);
        return {
          ok: false,
          status: 429,
          retryAfterSeconds: safeNonNegativeSafeNumber(heldSeconds) ?? 0,
        };
      } finally {
        releaseResponseBody(response);
      }
    }
    if (!responseOk) {
      releaseResponseBody(response);
      return {
        ok: false,
        status: isAbortSignalAborted(signal) ? null : status,
      };
    }
    if (isAbortSignalAborted(signal)) {
      releaseResponseBody(response);
      return { ok: false, status: null };
    }
    try {
      const rawJson = await readBoundedJsonResponse(
        response,
        MAX_LOOKUP_RESPONSE_BYTES,
        signal ? { signal } : undefined
      );
      if (isAbortSignalAborted(signal)) {
        releaseResponseBody(response);
        return { ok: false, status: null };
      }
      if (rawJson === null) return { ok: false, status };
      const parsed = parseLookupJsonPayload(rawJson);
      if (!parsed.ok) return { ok: false, status };
      return { ok: true, data: parsed.data };
    } catch {
      releaseResponseBody(response);
      return {
        ok: false,
        status: isAbortSignalAborted(signal) ? null : status,
      };
    }
  } finally {
    cleanup();
  }
}

async function fetchExtensionLookup(
  rawSignal: ExtractedPageProductSignal,
  mode: 'pill' | 'full'
): Promise<LookupOutcome> {
  const settings = await getSettings();
  const params = buildLookupParams(rawSignal, mode);

  return requestLookup(
    `${settings.apiBaseUrl}${RATE_API_V1_ENDPOINTS.EXTENSION_LOOKUP}?${params.toString()}`
  );
}

// Opt-in ExtensionObservation v1 quarantine accepts all 22 SQL-checked
// marketplaces (`EXTENSION_MARKETPLACES`) aligned with `DOS-Me` migration
// `20261201130000` (`DOS/Rate#1762`, `DOS/Rate#1850`).
const SUPPORTED_CROWD_PLATFORMS: ReadonlySet<string> = new Set<string>(
  EXTENSION_MARKETPLACES
);

const QUICK_QUERY_BARE_MARKETPLACE_DOMAINS = [
  'shopee.vn',
  'lazada.vn',
  'tiki.vn',
  'tiktok.com',
  'cellphones.com.vn',
  'thegioididong.com',
  'topzone.vn',
  'dienmayxanh.com',
  'fptshop.com.vn',
  'hoanghamobile.com',
  'didongviet.vn',
  'phongvu.vn',
  'gearvn.com',
  'nguyenkim.com',
  'shopdunk.com',
  'hacom.vn',
  'clickbuy.com.vn',
  'viettelstore.vn',
  'pico.vn',
  'mediamart.vn',
  'memoryzone.com.vn',
  'anphatpc.com.vn',
] as const;

function normalizeQuickQueryBareMarketplaceUrl(
  rawQuery: string
): string | null {
  if (typeof rawQuery !== 'string') return null;
  const cleanedQuery = stripLoneSurrogates(rawQuery).trim();
  if (!cleanedQuery || cleanedQuery.length > MAX_BARE_URL_LENGTH) {
    return null;
  }
  const hostAndPath =
    cleanedQuery.startsWith('//') && !cleanedQuery.startsWith('///')
      ? cleanedQuery.slice(2)
      : cleanedQuery;
  if (
    !hostAndPath ||
    /[\s\p{Cc}]/u.test(hostAndPath) ||
    hostAndPath.startsWith('/') ||
    /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(hostAndPath)
  ) {
    return null;
  }
  const rawAuthority = hostAndPath.split(/[/?#]/, 1)[0] ?? '';
  if (rawAuthority.includes('@')) {
    return null;
  }
  const rawHost = rawAuthority.replace(/:\d+$/, '').toLowerCase();
  if (
    !rawHost ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(rawHost) ||
    !QUICK_QUERY_BARE_MARKETPLACE_DOMAINS.some(
      (domain) => rawHost === domain || rawHost.endsWith(`.${domain}`)
    )
  ) {
    return null;
  }
  return sanitizeProductUrl(`https://${hostAndPath}`);
}

// The latest product lookup per tab (DOS/Rate#1300, #1664, #1809).
let detectRequestCounter = 0;
const latestDetectByTab = new Map<number, number>();
let fullLookupRequestCounter = 0;
const latestFullLookupByTab = new Map<number, number>();
let latestSelectionCounter = 0;
let latestPageSelectionCounter = 0;
let settingsUpdateChain: Promise<void> = Promise.resolve();
let checkoutRequestCounter = 0;
const latestCheckoutByTab = new Map<number, number>();
const checkoutLookupCoordinator = new CheckoutLookupCoordinator({
  ttlMs: 5 * 60_000,
  maxEntries: 100,
  maxConcurrency: 3,
});
let pendingQuickQueryReceipt: {
  updatedAt: number;
  apiBaseUrl: string;
  data: ExtensionLookupData | null;
} | null = null;

interface VerifiedMarketplaceUrl {
  marketplace: SupportedEcommercePlatform;
  origin: string;
}

/**
 * Exact store hosts permitted by `manifest.json` `host_permissions` across all
 * 22 supported Vietnamese stores. A leading `.` allows valid `[a-z0-9-]+`
 * subdomains as well as the bare base domain.
 */
const ALLOWED_EXTENSION_STORE_HOSTS: Readonly<
  Record<SupportedEcommercePlatform, readonly string[]>
> = {
  shopee: ['shopee.vn'],
  lazada: ['lazada.vn', '.lazada.vn'],
  tiki: ['tiki.vn'],
  tiktok: ['www.tiktok.com', 'shop.tiktok.com'],
  cellphones: ['cellphones.com.vn'],
  tgdd: ['thegioididong.com', '.thegioididong.com'],
  dienmayxanh: ['dienmayxanh.com', '.dienmayxanh.com'],
  topzone: ['topzone.vn', '.topzone.vn'],
  fptshop: ['fptshop.com.vn'],
  hoangha: ['hoanghamobile.com'],
  didongviet: ['didongviet.vn'],
  phongvu: ['phongvu.vn'],
  gearvn: ['gearvn.com', '.gearvn.com'],
  nguyenkim: ['nguyenkim.com', '.nguyenkim.com'],
  shopdunk: ['shopdunk.com', '.shopdunk.com'],
  hacom: ['hacom.vn', '.hacom.vn'],
  clickbuy: ['clickbuy.com.vn', '.clickbuy.com.vn'],
  viettelstore: ['viettelstore.vn', '.viettelstore.vn'],
  pico: ['pico.vn', '.pico.vn'],
  mediamart: ['mediamart.vn', '.mediamart.vn'],
  memoryzone: ['memoryzone.com.vn', '.memoryzone.com.vn'],
  anphatpc: ['anphatpc.com.vn', '.anphatpc.com.vn'],
};

function isAllowedExtensionStoreHost(
  platform: SupportedEcommercePlatform,
  host: string
): boolean {
  if (
    typeof platform !== 'string' ||
    typeof host !== 'string' ||
    UNSAFE_OBJECT_KEYS.has(platform) ||
    !Object.hasOwn(ALLOWED_EXTENSION_STORE_HOSTS, platform)
  ) {
    return false;
  }
  const h = host.toLowerCase();
  return ALLOWED_EXTENSION_STORE_HOSTS[platform].some((allowed) => {
    if (!allowed.startsWith('.')) return h === allowed;
    if (h === allowed.slice(1)) return true;
    if (!h.endsWith(allowed)) return false;
    return /^(?:[a-z0-9-]+\.)+$/.test(
      h.slice(0, h.length - allowed.length + 1)
    );
  });
}

function resolvePositiveIntId(value: unknown): number | undefined {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value <= 0
  ) {
    return undefined;
  }
  return value;
}

function resolveMarketplaceFromHttpsUrl(
  rawUrl: unknown
): VerifiedMarketplaceUrl | null {
  if (typeof rawUrl !== 'string') return null;
  if (stripLoneSurrogates(rawUrl) !== rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_ENDPOINT_URL_LENGTH ||
    /[\s\p{Cc}]/u.test(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port !== ''
    ) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..')
    ) {
      return null;
    }
    for (const marketplace of Object.keys(
      ALLOWED_EXTENSION_STORE_HOSTS
    ) as SupportedEcommercePlatform[]) {
      if (isAllowedExtensionStoreHost(marketplace, host)) {
        return { marketplace, origin: parsed.origin.toLowerCase() };
      }
    }
    return null;
  } catch {
    return null;
  }
}

interface ContentScriptMessageSender {
  id?: string;
  frameId?: number;
  documentLifecycle?: string;
  origin?: string;
  tab?: unknown;
  url?: string;
}

function readExtensionRuntimeId(): string | undefined {
  try {
    if (typeof chrome === 'undefined' || !chrome) return undefined;
    const rawId = chrome.runtime?.id;
    if (
      typeof rawId === 'string' &&
      rawId.length > 0 &&
      rawId.length <= 128 &&
      stripLoneSurrogates(rawId) === rawId &&
      !/[\s\p{Cc}/?#@]/u.test(rawId)
    ) {
      return rawId;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function validateContentScriptSender(
  sender: ContentScriptMessageSender | null | undefined,
  options?: { requireSignal?: boolean; rawSignal?: unknown }
): { ok: true } | { ok: false; error: string } {
  if (!isPlainRecord(sender)) {
    return { ok: false, error: 'Invalid message sender' };
  }
  const runtimeId = readExtensionRuntimeId();
  const senderId = safeGetOwn(sender, 'id');
  if (senderId !== undefined && senderId !== null) {
    if (
      typeof senderId !== 'string' ||
      stripLoneSurrogates(senderId) !== senderId ||
      /[\s\p{Cc}]/u.test(senderId) ||
      (runtimeId && senderId.length > 0 && senderId !== runtimeId)
    ) {
      return { ok: false, error: 'Untrusted extension sender' };
    }
  }
  const senderFrameId = safeGetOwn(sender, 'frameId');
  if (
    senderFrameId !== undefined &&
    senderFrameId !== null &&
    (typeof senderFrameId !== 'number' ||
      senderFrameId !== 0 ||
      Object.is(senderFrameId, -0))
  ) {
    return {
      ok: false,
      error: 'Subframe content-script messages are not allowed',
    };
  }
  const senderLifecycle = safeGetOwn(sender, 'documentLifecycle');
  if (
    senderLifecycle !== undefined &&
    senderLifecycle !== null &&
    senderLifecycle !== 'active'
  ) {
    return {
      ok: false,
      error: 'Inactive document lifecycle messages are not allowed',
    };
  }
  const rawSenderTab = safeGetOwn(sender, 'tab');
  if (!isPlainRecord(rawSenderTab)) {
    return {
      ok: false,
      error: 'Content-script messages must originate from a browser tab',
    };
  }
  if (
    resolvePositiveIntId(safeGetOwn(rawSenderTab, 'id')) === undefined &&
    resolvePositiveIntId(safeGetOwn(rawSenderTab, 'windowId')) === undefined
  ) {
    return {
      ok: false,
      error: 'Content-script sender tab lacks a valid positive identifier',
    };
  }
  let senderIdentity: VerifiedMarketplaceUrl | null = null;
  const senderUrl = safeGetOwn(sender, 'url');
  if (senderUrl !== undefined && senderUrl !== null) {
    senderIdentity = resolveMarketplaceFromHttpsUrl(senderUrl);
    if (!senderIdentity) {
      return {
        ok: false,
        error: 'Sender URL is not an allowed marketplace origin',
      };
    }
  }
  const senderOrigin = safeGetOwn(sender, 'origin');
  if (senderOrigin !== undefined && senderOrigin !== null) {
    const originIdentity = resolveMarketplaceFromHttpsUrl(senderOrigin);
    if (
      !originIdentity ||
      (senderIdentity !== null &&
        (originIdentity.marketplace !== senderIdentity.marketplace ||
          originIdentity.origin !== senderIdentity.origin))
    ) {
      return {
        ok: false,
        error: 'Sender origin is not an allowed marketplace origin',
      };
    }
    senderIdentity ??= originIdentity;
  }
  const senderTabUrl = safeGetOwn(rawSenderTab, 'url');
  if (
    senderIdentity === null &&
    senderTabUrl !== undefined &&
    senderTabUrl !== null
  ) {
    senderIdentity = resolveMarketplaceFromHttpsUrl(senderTabUrl);
    if (!senderIdentity) {
      return {
        ok: false,
        error: 'Sender tab URL is not an allowed marketplace origin',
      };
    }
  }
  if (options?.requireSignal) {
    const rawSignal = options.rawSignal;
    if (!isPlainRecord(rawSignal)) {
      return { ok: false, error: 'Invalid product signal' };
    }
    const rawPlatform = safeGetOwn(rawSignal, 'platform');
    const declaredPlatform =
      typeof rawPlatform === 'string' &&
      stripLoneSurrogates(rawPlatform) === rawPlatform &&
      !/\p{Cc}/u.test(rawPlatform)
        ? rawPlatform.trim().toLowerCase()
        : '';
    const canonicalIdentity = resolveMarketplaceFromHttpsUrl(
      safeGetOwn(rawSignal, 'canonicalUrl')
    );
    if (
      !canonicalIdentity ||
      declaredPlatform !== canonicalIdentity.marketplace
    ) {
      return {
        ok: false,
        error:
          'Signal platform and canonicalUrl must match an allowed marketplace',
      };
    }
    if (
      senderIdentity !== null &&
      (declaredPlatform !== senderIdentity.marketplace ||
        canonicalIdentity.origin !== senderIdentity.origin)
    ) {
      return {
        ok: false,
        error: 'Sender URL origin or platform does not match product signal',
      };
    }
  }
  return { ok: true };
}
async function maybeSendOptInCrowdSignal(
  rawSignal: ExtractedPageProductSignal
): Promise<void> {
  // Nothing is sent while lookups are rate-limited, even after a lookup that left before
  // the 429 (DOS/Rate#1466).
  if ((await lookupCooldown.secondsLeft()) > 0) return;
  const signal = sanitizeExtensionProductSignal(rawSignal);
  const settings = await getSettings();
  // Strict Privacy Gate: Only send crowd verification observation if user
  // explicitly opted in and platform is in the 22 SQL-checked marketplaces.
  if (!settings.crowdContributeOptIn) {
    if (lastSeenPendingErasure) {
      await observationClient.retryErasures();
    }
    return;
  }
  if (!SUPPORTED_CROWD_PLATFORMS.has(signal.platform)) return;
  if (!signal.externalItemId || !signal.price || signal.price <= 0) return;
  // A 429 may have come back while the settings were read.
  if ((await lookupCooldown.secondsLeft()) > 0) return;

  // ExtensionObservation v1 into the quarantine (DOS/Rate#1606): only the
  // fields v1 names, under this install's random submitter id.
  const observation = buildExtensionObservationV1(
    signal,
    new Date(),
    EXTENSION_VERSION
  );
  if (!observation) return;
  await observationClient.send(settings.apiBaseUrl, observation);
}

const observationClient = new ObservationClient({
  storage: {
    get: (key) => chrome.storage.local.get(key),
    set: (items) => chrome.storage.local.set(items),
    remove: (key) => chrome.storage.local.remove(key),
  },
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  extensionVersion: EXTENSION_VERSION,
  optedIn: async () => (await getSettings()).crowdContributeOptIn,
  submitterPath: RATE_API_V1_ENDPOINTS.EXTENSION_SUBMITTER,
  observationPath: RATE_API_V1_ENDPOINTS.EXTENSION_OBSERVATION,
});

const MAX_BADGE_TRACKED_TABS = 200;
const SMART_TARGET_HIT_STORAGE_KEY = 'smart_target_hit_by_tab';
const SMART_TARGET_PINNED_PRICE_META_KEY = 'smart_target_pinned_price_meta';
const PINNED_ALERTS_KEY = 'pinnedAlerts';
const TAB_LOOKUP_KEY_RE = /^lookup_tab_([1-9]\d*)$/;
const POSITIVE_INT_KEY_RE = /^[1-9]\d*$/;
let badgeWriteCounter = 0;
const latestBadgeWriteByTab = new Map<number, number>();
const lastBadgeByTab = new Map<
  number,
  { text: string; color: string | null }
>();
let smartTargetHitPersistChain: Promise<void> = Promise.resolve();
let smartTargetStatusChain: Promise<void> = Promise.resolve();
const tabSessionWriteChains = new Map<number, Promise<void>>();

interface PinnedTargetEntry {
  targetPriceVnd: number;
  currentPriceVnd: number | null;
  explicitlyUnavailable: boolean;
  pinnedAt: string;
}

interface PinnedPriceMetaEntry {
  unavailable?: true;
  supersededByTab?: Record<string, number>;
}

function enqueueSmartTargetStatus<T>(task: () => Promise<T>): Promise<T> {
  const next = smartTargetStatusChain.then(task, task);
  smartTargetStatusChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Serializes per-tab session writes and stale-tab cleanup.
 * Lock order: enqueueSmartTargetStatus (outer) -> enqueueTabSessionWrite (inner).
 */
function enqueueTabSessionWrite<T>(
  tabId: number,
  task: () => Promise<T>
): Promise<T> {
  const prev = tabSessionWriteChains.get(tabId) ?? Promise.resolve();
  const next = prev.then(task, task);
  const marker = next.then(
    () => undefined,
    () => undefined
  );
  tabSessionWriteChains.set(tabId, marker);
  void marker.finally(() => {
    if (tabSessionWriteChains.get(tabId) === marker) {
      tabSessionWriteChains.delete(tabId);
    }
  });
  return next;
}

function readLookupCurrencyCode(lookup: unknown): string {
  if (!isPlainRecord(lookup)) return 'VND';
  try {
    return resolveLookupPriceCurrency(lookup as unknown as ExtensionLookupData);
  } catch {
    return 'VND';
  }
}

function readTabSignalFromSessionEntry(
  tabEntry: unknown
): Pick<ExtractedPageProductSignal, 'price' | 'canonicalUrl'> | null {
  const signal = safeGetOwn(tabEntry, 'signal');
  if (!isPlainRecord(signal)) return null;
  const price = safeNonNegativeSafeNumber(safeGetOwn(signal, 'price'));
  const rawUrl = safeGetOwn(signal, 'canonicalUrl');
  const canonicalUrl = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  return { price, canonicalUrl };
}

function normalizeProductPageKey(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = stripLoneSurrogates(rawUrl).trim();
  if (!trimmed || /[\s\p{Cc}]/u.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return null;
  }
}

async function isTabStillOnProductUrl(
  tabId: number,
  tabEntry: unknown
): Promise<boolean> {
  const signal = readTabSignalFromSessionEntry(tabEntry);
  const expectedKey = normalizeProductPageKey(signal?.canonicalUrl);
  if (!expectedKey) return false;
  const tabsApi = chrome.tabs as typeof chrome.tabs & {
    get?: (id: number) => Promise<{ id?: number; url?: string }>;
  };
  if (typeof tabsApi?.get !== 'function') {
    return false;
  }
  try {
    const liveTab = await tabsApi.get(tabId);
    const liveKey = normalizeProductPageKey(safeGetOwn(liveTab, 'url'));
    return liveKey !== null && liveKey === expectedKey;
  } catch {
    return false;
  }
}

async function resolveTabBestPriceVnd(
  tabId: number,
  lookup: unknown,
  tabEntryOverride?: unknown
): Promise<number | null> {
  let tabEntry = tabEntryOverride;
  if (tabEntry === undefined) {
    try {
      const tabKey = `tab_${tabId}`;
      const rawSession: unknown = await chrome.storage.session.get(tabKey);
      tabEntry = safeGetOwn(rawSession, tabKey);
    } catch {
      tabEntry = null;
    }
  }
  const signal = readTabSignalFromSessionEntry(tabEntry);
  return resolveLookupBestPriceVnd(
    isPlainRecord(lookup) ? (lookup as unknown as ExtensionLookupData) : null,
    signal
  );
}

async function readAllPinnedTargetsFromLocal(): Promise<
  Map<string, PinnedTargetEntry>
> {
  try {
    const rawLocal: unknown = await chrome.storage.local.get(PINNED_ALERTS_KEY);
    return buildPinnedTargetMap(safeGetOwn(rawLocal, PINNED_ALERTS_KEY));
  } catch {
    return new Map();
  }
}

function parsePinnedPriceMeta(raw: unknown): Map<string, PinnedPriceMetaEntry> {
  const out = new Map<string, PinnedPriceMetaEntry>();
  if (!isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.size < 100; i += 1) {
    const key = keys[i]!;
    const slug = sanitizeCompareSlug(key);
    if (!slug) continue;
    const entry = safeGetOwn(raw, key);
    if (!isPlainRecord(entry)) continue;
    const parsed: PinnedPriceMetaEntry = {};
    if (safeGetOwn(entry, 'unavailable') === true) {
      parsed.unavailable = true;
    }
    const rawSupersededByTab = safeGetOwn(entry, 'supersededByTab');
    if (isPlainRecord(rawSupersededByTab)) {
      let tabKeys: string[] = [];
      try {
        tabKeys = Object.keys(rawSupersededByTab);
      } catch {
        tabKeys = [];
      }
      const cleanByTab: Record<string, number> = {};
      let tabCount = 0;
      for (
        let j = 0;
        j < tabKeys.length && tabCount < MAX_BADGE_TRACKED_TABS;
        j += 1
      ) {
        const tabKey = tabKeys[j]!;
        if (!POSITIVE_INT_KEY_RE.test(tabKey)) continue;
        const price = safeNonNegativeSafeNumber(
          safeGetOwn(rawSupersededByTab, tabKey)
        );
        if (price !== null && price > 0) {
          setOwnProperty(cleanByTab, tabKey, price);
          tabCount += 1;
        }
      }
      if (tabCount > 0) {
        parsed.supersededByTab = cleanByTab;
      }
    }
    if (parsed.unavailable || parsed.supersededByTab !== undefined) {
      out.set(slug.toLowerCase(), parsed);
    }
  }
  return out;
}

function serializePinnedPriceMeta(
  meta: Map<string, PinnedPriceMetaEntry>
): Record<string, PinnedPriceMetaEntry> {
  const out: Record<string, PinnedPriceMetaEntry> = {};
  for (const [slugLower, entry] of meta) {
    const clean: PinnedPriceMetaEntry = {};
    if (entry.unavailable === true) clean.unavailable = true;
    if (entry.supersededByTab !== undefined) {
      const cleanByTab: Record<string, number> = {};
      let tabCount = 0;
      const tabKeys = Object.keys(entry.supersededByTab);
      for (
        let j = 0;
        j < tabKeys.length && tabCount < MAX_BADGE_TRACKED_TABS;
        j += 1
      ) {
        const tabKey = tabKeys[j]!;
        if (!POSITIVE_INT_KEY_RE.test(tabKey)) continue;
        const price = safeNonNegativeSafeNumber(
          safeGetOwn(entry.supersededByTab, tabKey)
        );
        if (price !== null && price > 0) {
          setOwnProperty(cleanByTab, tabKey, price);
          tabCount += 1;
        }
      }
      if (tabCount > 0) {
        clean.supersededByTab = cleanByTab;
      }
    }
    if (clean.unavailable || clean.supersededByTab !== undefined) {
      setOwnProperty(out, slugLower, clean);
    }
  }
  return out;
}

async function readPinnedPriceMeta(): Promise<
  Map<string, PinnedPriceMetaEntry>
> {
  try {
    const rawSession: unknown = await chrome.storage.session.get(
      SMART_TARGET_PINNED_PRICE_META_KEY
    );
    return parsePinnedPriceMeta(
      safeGetOwn(rawSession, SMART_TARGET_PINNED_PRICE_META_KEY)
    );
  } catch {
    return new Map();
  }
}

async function writePinnedPriceMeta(
  meta: Map<string, PinnedPriceMetaEntry>
): Promise<void> {
  try {
    const payload: Record<string, unknown> = {};
    setOwnProperty(
      payload,
      SMART_TARGET_PINNED_PRICE_META_KEY,
      serializePinnedPriceMeta(meta)
    );
    await chrome.storage.session.set(payload);
  } catch {
    // Ignore session storage errors during worker shutdown.
  }
}

async function applyHitBadgeToTab(
  tabId: number,
  hitTitle: string
): Promise<boolean> {
  try {
    const writeSeq = ++badgeWriteCounter;
    latestBadgeWriteByTab.set(tabId, writeSeq);
    await chrome.action.setBadgeText({
      text: SMART_TARGET_HIT_BADGE_TEXT,
      tabId,
    });
    if (latestBadgeWriteByTab.get(tabId) === writeSeq) {
      await chrome.action.setBadgeBackgroundColor({
        color: SMART_TARGET_HIT_BADGE_COLOR,
        tabId,
      });
    }
    if (latestBadgeWriteByTab.get(tabId) === writeSeq) {
      await setActionTitleSafely(tabId, hitTitle);
    }
    return true;
  } catch {
    return false;
  }
}

function buildPinnedTargetMap(raw: unknown): Map<string, PinnedTargetEntry> {
  const out = new Map<string, PinnedTargetEntry>();
  if (!safeIsArray(raw)) return out;
  let length = 0;
  try {
    length =
      Number.isSafeInteger(raw.length) && raw.length >= 0 ? raw.length : 0;
  } catch {
    return out;
  }
  for (let i = 0; i < length && out.size < 100; i += 1) {
    let item: unknown;
    try {
      if (!Object.hasOwn(raw, String(i))) continue;
      item = raw[i];
    } catch {
      continue;
    }
    if (!isPlainRecord(item)) continue;
    const slug = sanitizeCompareSlug(safeGetOwn(item, 'slug'));
    const target = safeNonNegativeSafeNumber(
      safeGetOwn(item, 'targetPriceVnd')
    );
    if (!slug || target === null || target <= 0) continue;
    const rawCurrent = safeGetOwn(item, 'currentPriceVnd');
    const currentNum = safeNonNegativeSafeNumber(rawCurrent);
    const currentPriceVnd =
      currentNum !== null && currentNum > 0 ? currentNum : null;
    let hasCurrentPriceField = false;
    try {
      hasCurrentPriceField = Object.hasOwn(item, 'currentPriceVnd');
    } catch {
      hasCurrentPriceField = false;
    }
    const explicitlyUnavailable = hasCurrentPriceField && rawCurrent === null;
    const rawPinnedAt = safeGetOwn(item, 'pinnedAt');
    const pinnedAt =
      typeof rawPinnedAt === 'string' && rawPinnedAt.length <= 64
        ? rawPinnedAt.trim()
        : '';
    out.set(slug.toLowerCase(), {
      targetPriceVnd: target,
      currentPriceVnd,
      explicitlyUnavailable,
      pinnedAt,
    });
  }
  return out;
}

async function readPinnedTargetForSlug(
  slugLower: string
): Promise<PinnedTargetEntry | null> {
  try {
    const rawLocal: unknown = await chrome.storage.local.get(PINNED_ALERTS_KEY);
    const map = buildPinnedTargetMap(safeGetOwn(rawLocal, PINNED_ALERTS_KEY));
    return map.get(slugLower) ?? null;
  } catch {
    return null;
  }
}

async function restoreTabBadgeAfterHit(
  tabId: number,
  expectedSlugLower: string,
  defaultTitle: string
): Promise<{ applied: boolean; badgeText: string }> {
  try {
    const detectSeq = latestDetectByTab.get(tabId);
    const tabLookupKey = `lookup_tab_${tabId}`;
    const tabEntryKey = `tab_${tabId}`;
    const rawSession: unknown = await chrome.storage.session.get([
      tabLookupKey,
      tabEntryKey,
    ]);
    if (latestDetectByTab.get(tabId) !== detectSeq) {
      return { applied: false, badgeText: '' };
    }
    const tabEntry = safeGetOwn(rawSession, tabEntryKey);
    const onProductUrl = await isTabStillOnProductUrl(tabId, tabEntry);
    if (!onProductUrl) {
      await removeStaleTabStateIfUnchanged(tabId, tabEntry, detectSeq);
      return { applied: false, badgeText: '' };
    }
    if (latestDetectByTab.get(tabId) !== detectSeq) {
      return { applied: false, badgeText: '' };
    }
    const tabLookup = safeGetOwn(rawSession, tabLookupKey);
    const tabSlugLower = readLookupSlugLower(tabLookup);
    const restored =
      tabSlugLower === expectedSlugLower && isPlainRecord(tabLookup)
        ? resolveActionBadge(tabLookup as unknown as ExtensionLookupData)
        : (lastBadgeByTab.get(tabId) ?? { text: '', color: null });
    const writeSeq = ++badgeWriteCounter;
    latestBadgeWriteByTab.set(tabId, writeSeq);
    await chrome.action.setBadgeText({
      text: restored.text,
      tabId,
    });
    if (restored.color && latestBadgeWriteByTab.get(tabId) === writeSeq) {
      await chrome.action.setBadgeBackgroundColor({
        color: restored.color,
        tabId,
      });
    }
    if (latestBadgeWriteByTab.get(tabId) === writeSeq) {
      await setActionTitleSafely(tabId, defaultTitle);
    }
    return { applied: true, badgeText: restored.text };
  } catch {
    // Tab may have been closed; caller already pruned its hit entry.
    return { applied: false, badgeText: '' };
  }
}

let uiLocaleHydratePromise: Promise<void> | null = null;
let uiLocaleHydrateChromeRef: unknown = null;

function currentChromeRef(): unknown {
  try {
    return typeof chrome !== 'undefined' ? chrome : null;
  } catch {
    return null;
  }
}

function ensureUiLocaleHydrated(): Promise<void> {
  const ref = currentChromeRef();
  if (uiLocaleHydratePromise && uiLocaleHydrateChromeRef === ref) {
    return uiLocaleHydratePromise;
  }
  uiLocaleHydrateChromeRef = ref;
  const pending = hydrateUiLocale('vi').then(
    () => undefined,
    () => undefined
  );
  uiLocaleHydratePromise = pending;
  return pending;
}

async function pruneTabFromPinnedPriceMeta(tabId: number): Promise<void> {
  const tabKeyStr = String(tabId);
  const pinnedPriceMeta = await readPinnedPriceMeta();
  if (pinnedPriceMeta.size === 0) return;
  let metaChanged = false;
  for (const [slugLower, entry] of [...pinnedPriceMeta.entries()]) {
    const prevSuperseded = entry.supersededByTab;
    if (
      !prevSuperseded ||
      safeGetOwn(prevSuperseded, tabKeyStr) === undefined
    ) {
      continue;
    }
    const nextSuperseded: Record<string, number> = {};
    for (const key of Object.keys(prevSuperseded)) {
      if (key === tabKeyStr || !POSITIVE_INT_KEY_RE.test(key)) continue;
      const val = safeNonNegativeSafeNumber(safeGetOwn(prevSuperseded, key));
      if (val !== null && val > 0) {
        setOwnProperty(nextSuperseded, key, val);
      }
    }
    if (Object.keys(nextSuperseded).length > 0) {
      const nextEntry: PinnedPriceMetaEntry = {};
      if (entry.unavailable === true) nextEntry.unavailable = true;
      nextEntry.supersededByTab = nextSuperseded;
      pinnedPriceMeta.set(slugLower, nextEntry);
    } else if (entry.unavailable === true) {
      pinnedPriceMeta.set(slugLower, { unavailable: true });
    } else {
      pinnedPriceMeta.delete(slugLower);
    }
    metaChanged = true;
  }
  if (metaChanged) {
    await writePinnedPriceMeta(pinnedPriceMeta);
  }
}

async function removeClosedTabState(rawTabId: number): Promise<void> {
  const tabId = resolvePositiveIntId(rawTabId);
  if (!tabId) return;
  await enqueueTabSessionWrite(tabId, async () => {
    lastBadgeByTab.delete(tabId);
    latestBadgeWriteByTab.delete(tabId);
    await mutatePersistedHitMap((map) => map.delete(tabId));
    await pruneTabFromPinnedPriceMeta(tabId);
    try {
      const sessionApi = chrome.storage
        .session as typeof chrome.storage.session & {
        remove?: (keys: string | string[]) => Promise<void>;
      };
      const keys = [`tab_${tabId}`, `lookup_tab_${tabId}`];
      if (typeof sessionApi.remove === 'function') {
        await sessionApi.remove(keys);
      } else {
        const nullPayload: Record<string, unknown> = {};
        for (const key of keys) {
          setOwnProperty(nullPayload, key, null);
        }
        await sessionApi.set(nullPayload);
      }
    } catch {
      // Ignore session cleanup errors during worker shutdown.
    }
  });
}

function getDefaultActionTitle(): string {
  try {
    const localized = t('actionTitle');
    if (typeof localized === 'string' && localized.trim()) {
      return localized.trim();
    }
  } catch {
    // Fall back to static brand title.
  }
  return 'Rate';
}

function setBoundedTabMap<V>(
  map: Map<number, V>,
  tabId: number,
  value: V
): void {
  if (map.has(tabId)) {
    map.delete(tabId);
  } else if (map.size >= MAX_BADGE_TRACKED_TABS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(tabId, value);
}

function parsePersistedHitMap(raw: unknown): Map<number, string> {
  const out = new Map<number, string>();
  if (!isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!POSITIVE_INT_KEY_RE.test(key)) continue;
    const tabId = resolvePositiveIntId(Number(key));
    if (!tabId) continue;
    const slug = sanitizeCompareSlug(safeGetOwn(raw, key));
    if (!slug) continue;
    setBoundedTabMap(out, tabId, slug.toLowerCase());
  }
  return out;
}

function serializePersistedHitMap(
  map: Map<number, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [tabId, slugLower] of map) {
    setOwnProperty(out, String(tabId), slugLower);
  }
  return out;
}

async function readPersistedHitMap(): Promise<Map<number, string>> {
  try {
    const rawSession: unknown = await chrome.storage.session.get(
      SMART_TARGET_HIT_STORAGE_KEY
    );
    return parsePersistedHitMap(
      safeGetOwn(rawSession, SMART_TARGET_HIT_STORAGE_KEY)
    );
  } catch {
    return new Map();
  }
}

function mutatePersistedHitMap(
  updater: (map: Map<number, string>) => boolean
): Promise<Map<number, string>> {
  const run = async (): Promise<Map<number, string>> => {
    const map = await readPersistedHitMap();
    if (!updater(map)) {
      return map;
    }
    const payload: Record<string, unknown> = {};
    setOwnProperty(
      payload,
      SMART_TARGET_HIT_STORAGE_KEY,
      serializePersistedHitMap(map)
    );
    await chrome.storage.session.set(payload);
    return map;
  };
  const next = smartTargetHitPersistChain.then(run, run);
  smartTargetHitPersistChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function readLookupSlugLower(lookup: unknown): string {
  if (!isPlainRecord(lookup)) return '';
  const eligible = resolvePinEligibleProductSlug(
    lookup as unknown as ExtensionLookupData
  );
  const slug = sanitizeCompareSlug(eligible);
  return slug ? slug.toLowerCase() : '';
}

async function findMatchingTabIdsInSession(
  slugLower: string
): Promise<number[]> {
  try {
    const rawAll: unknown = await chrome.storage.session.get();
    if (!isPlainRecord(rawAll)) return [];
    const matches: number[] = [];
    const keys = Object.keys(rawAll);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      const m = TAB_LOOKUP_KEY_RE.exec(key);
      if (!m?.[1]) continue;
      const tabId = resolvePositiveIntId(Number(m[1]));
      if (!tabId) continue;
      if (readLookupSlugLower(safeGetOwn(rawAll, key)) === slugLower) {
        matches.push(tabId);
      }
    }
    return matches;
  } catch {
    return [];
  }
}

async function setActionTitleSafely(
  tabId: number,
  title: string
): Promise<void> {
  const actionApi = chrome.action as typeof chrome.action & {
    setTitle?: (details: { title: string; tabId?: number }) => Promise<void>;
  };
  if (typeof actionApi?.setTitle !== 'function') return;
  try {
    await actionApi.setTitle({ title, tabId });
  } catch {
    // Ignore title errors if tab closed or API unavailable
  }
}

function readTabSnapshotIdentity(tabEntry: unknown): {
  updatedAt: number | null;
  canonicalUrl: string;
} {
  const updatedAt = safeTimestampMs(safeGetOwn(tabEntry, 'updatedAt'));
  const signal = readTabSignalFromSessionEntry(tabEntry);
  return {
    updatedAt,
    canonicalUrl: signal?.canonicalUrl ?? '',
  };
}

async function removeStaleTabStateIfUnchanged(
  rawTabId: number,
  expectedTabEntry: unknown,
  expectedDetectSeq?: number
): Promise<boolean> {
  const tabId = resolvePositiveIntId(rawTabId);
  if (!tabId) return false;
  const detectSeq =
    expectedDetectSeq !== undefined
      ? expectedDetectSeq
      : latestDetectByTab.get(tabId);
  const isSameDetection = () => latestDetectByTab.get(tabId) === detectSeq;
  const expected = readTabSnapshotIdentity(expectedTabEntry);
  return enqueueTabSessionWrite(tabId, async () => {
    if (!isSameDetection()) return false;
    try {
      const tabKey = `tab_${tabId}`;
      const rawSession: unknown = await chrome.storage.session.get(tabKey);
      if (!isSameDetection()) return false;
      const currentEntry = safeGetOwn(rawSession, tabKey);
      const current = readTabSnapshotIdentity(currentEntry);
      if (
        current.updatedAt !== expected.updatedAt ||
        current.canonicalUrl !== expected.canonicalUrl
      ) {
        return false;
      }
    } catch {
      return false;
    }
    let aborted = false;
    await mutatePersistedHitMap((map) => {
      if (!isSameDetection()) {
        aborted = true;
        return false;
      }
      return map.delete(tabId);
    });
    if (aborted || !isSameDetection()) {
      return false;
    }
    lastBadgeByTab.delete(tabId);
    latestBadgeWriteByTab.delete(tabId);
    try {
      const sessionApi = chrome.storage
        .session as typeof chrome.storage.session & {
        remove?: (keys: string | string[]) => Promise<void>;
      };
      const keys = [`tab_${tabId}`, `lookup_tab_${tabId}`];
      if (typeof sessionApi.remove === 'function') {
        await sessionApi.remove(keys);
      } else {
        const nullPayload: Record<string, unknown> = {};
        for (const key of keys) {
          setOwnProperty(nullPayload, key, null);
        }
        await sessionApi.set(nullPayload);
      }
    } catch {
      // Ignore session cleanup errors during worker shutdown.
    }
    return true;
  });
}

async function updateActionBadge(
  rawTabId: number | undefined,
  lookup: ExtensionLookupData | null,
  isStillCurrent: () => boolean = () => true
): Promise<'applied' | 'navigated' | 'skipped'> {
  const tabId = resolvePositiveIntId(rawTabId);
  if (!tabId || !isStillCurrent()) return 'skipped';
  let result: 'applied' | 'navigated' | 'skipped' = 'skipped';
  await enqueueSmartTargetStatus(async () => {
    if (!isStillCurrent()) return;
    const writeSeq = ++badgeWriteCounter;
    latestBadgeWriteByTab.set(tabId, writeSeq);
    const canContinue = () =>
      isStillCurrent() && latestBadgeWriteByTab.get(tabId) === writeSeq;
    try {
      const badge = resolveActionBadge(lookup);
      setBoundedTabMap(lastBadgeByTab, tabId, badge);
      await ensureUiLocaleHydrated();
      if (!canContinue()) return;
      const lookupSlugLower = readLookupSlugLower(lookup);
      const hitMap = await readPersistedHitMap();
      if (!canContinue()) return;
      const activeHitSlugLower = hitMap.get(tabId);
      const pinnedEntry = lookupSlugLower
        ? await readPinnedTargetForSlug(lookupSlugLower)
        : null;
      if (!canContinue()) return;
      const pinnedTargetVnd = pinnedEntry?.targetPriceVnd ?? null;
      const livePriceVnd =
        pinnedTargetVnd !== null
          ? await resolveTabBestPriceVnd(tabId, lookup)
          : null;
      if (!canContinue()) return;
      if (
        lookupSlugLower !== '' &&
        pinnedEntry !== null &&
        livePriceVnd !== null
      ) {
        const pinnedPriceMeta = await readPinnedPriceMeta();
        if (!canContinue()) return;
        const tabKeyStr = String(tabId);
        const existingMeta = pinnedPriceMeta.get(lookupSlugLower);
        const prevSuperseded = existingMeta?.supersededByTab;
        const nextSuperseded: Record<string, number> = {};
        if (prevSuperseded) {
          for (const k of Object.keys(prevSuperseded)) {
            if (k === tabKeyStr || !POSITIVE_INT_KEY_RE.test(k)) continue;
            const v = safeNonNegativeSafeNumber(safeGetOwn(prevSuperseded, k));
            if (v !== null && v > 0) {
              setOwnProperty(nextSuperseded, k, v);
            }
          }
        }
        const differsFromPinned =
          pinnedEntry.currentPriceVnd !== null &&
          livePriceVnd !== pinnedEntry.currentPriceVnd;
        if (differsFromPinned && pinnedEntry.currentPriceVnd !== null) {
          setOwnProperty(
            nextSuperseded,
            tabKeyStr,
            pinnedEntry.currentPriceVnd
          );
        }
        const hadTabKey =
          prevSuperseded !== undefined &&
          safeGetOwn(prevSuperseded, tabKeyStr) !== undefined;
        const prevTabVal = hadTabKey
          ? safeNonNegativeSafeNumber(safeGetOwn(prevSuperseded, tabKeyStr))
          : null;
        const nextTabVal = differsFromPinned
          ? pinnedEntry.currentPriceVnd
          : null;
        const needsWrite =
          existingMeta?.unavailable === true || prevTabVal !== nextTabVal;
        if (needsWrite) {
          if (Object.keys(nextSuperseded).length > 0) {
            pinnedPriceMeta.set(lookupSlugLower, {
              supersededByTab: nextSuperseded,
            });
          } else {
            pinnedPriceMeta.delete(lookupSlugLower);
          }
          await writePinnedPriceMeta(pinnedPriceMeta);
          if (!canContinue()) return;
        }
      }
      const isReached =
        lookupSlugLower !== '' &&
        pinnedTargetVnd !== null &&
        isSmartTargetReached({
          livePriceVnd,
          pinnedTargetVnd,
          currency: readLookupCurrencyCode(lookup),
        });
      if (isReached) {
        const tabsApi = chrome.tabs as typeof chrome.tabs & {
          get?: (id: number) => Promise<{ id?: number; url?: string }>;
        };
        if (typeof tabsApi?.get === 'function') {
          let tabEntryForUrl: unknown = undefined;
          try {
            const rawSession: unknown = await chrome.storage.session.get(
              `tab_${tabId}`
            );
            tabEntryForUrl = safeGetOwn(rawSession, `tab_${tabId}`);
          } catch {
            tabEntryForUrl = undefined;
          }
          if (!canContinue()) return;
          if (!(await isTabStillOnProductUrl(tabId, tabEntryForUrl))) {
            if (!canContinue()) return;
            if (activeHitSlugLower) {
              await mutatePersistedHitMap((map) => map.delete(tabId));
              if (!canContinue()) return;
              await chrome.action.setBadgeText({ text: '', tabId });
              if (canContinue()) {
                await setActionTitleSafely(tabId, getDefaultActionTitle());
              }
            }
            result = 'navigated';
            return;
          }
          if (!canContinue()) return;
        }
        if (activeHitSlugLower !== lookupSlugLower) {
          await mutatePersistedHitMap((map) => {
            if (map.get(tabId) === lookupSlugLower) return false;
            setBoundedTabMap(map, tabId, lookupSlugLower);
            return true;
          });
          if (!canContinue()) return;
        }
        await chrome.action.setBadgeText({
          text: SMART_TARGET_HIT_BADGE_TEXT,
          tabId,
        });
        if (canContinue()) {
          await chrome.action.setBadgeBackgroundColor({
            color: SMART_TARGET_HIT_BADGE_COLOR,
            tabId,
          });
        }
        if (canContinue()) {
          await setActionTitleSafely(
            tabId,
            getBuyOrWaitHandoffCopy().hitBadgeTitle
          );
        }
        result = 'applied';
        return;
      }
      if (activeHitSlugLower) {
        await mutatePersistedHitMap((map) => map.delete(tabId));
        if (!canContinue()) return;
      }
      await setActionTitleSafely(tabId, getDefaultActionTitle());
      if (!canContinue()) return;
      await chrome.action.setBadgeText({ text: badge.text, tabId });
      if (badge.color && canContinue()) {
        await chrome.action.setBadgeBackgroundColor({
          color: badge.color,
          tabId,
        });
      }
      result = 'applied';
    } catch {
      // Ignore badge errors if tab closed
    }
  });
  return result;
}

if (typeof chrome !== 'undefined' && chrome.runtime) {
  void ensureUiLocaleHydrated();

  chrome.runtime.onStartup?.addListener(() => {
    uiLocaleHydratePromise = null;
    void ensureUiLocaleHydrated();
    void observationClient.retryErasures();
  });

  const tabsApi = chrome.tabs as typeof chrome.tabs & {
    onRemoved?: { addListener: (cb: (tabId: number) => void) => void };
  };
  tabsApi?.onRemoved?.addListener((tabId) => {
    void enqueueSmartTargetStatus(() => removeClosedTabState(tabId));
  });

  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName !== 'local' || !isPlainRecord(changes)) return;
    const localeChange = safeGetOwn(changes, UI_LOCALE_STORAGE_KEY);
    if (isPlainRecord(localeChange)) {
      const nextLocale = parseUiLocale(safeGetOwn(localeChange, 'newValue'));
      if (nextLocale) {
        setUiLocale(nextLocale);
        void enqueueSmartTargetStatus(async () => {
          const hitMap = await readPersistedHitMap();
          if (hitMap.size === 0) return;
          const hitTitle = getBuyOrWaitHandoffCopy().hitBadgeTitle;
          for (const tabId of hitMap.keys()) {
            await setActionTitleSafely(tabId, hitTitle);
          }
        });
      }
    }
    if (safeGetOwn(changes, PINNED_ALERTS_KEY) === undefined) return;
    void enqueueSmartTargetStatus(async () => {
      await ensureUiLocaleHydrated();
      // Read the latest persisted pins instead of changes.newValue so an
      // out-of-order older save event cannot clear a newer HIT badge.
      const latestPinMap = await readAllPinnedTargetsFromLocal();
      const pinnedPriceMeta = await readPinnedPriceMeta();
      const pinnedAlertsChange = safeGetOwn(changes, PINNED_ALERTS_KEY);
      const oldPinMap = buildPinnedTargetMap(
        safeGetOwn(pinnedAlertsChange, 'oldValue')
      );
      const newPinMap = buildPinnedTargetMap(
        safeGetOwn(pinnedAlertsChange, 'newValue')
      );
      let metaChanged = false;
      for (const slugLower of [...pinnedPriceMeta.keys()]) {
        if (!latestPinMap.has(slugLower)) {
          pinnedPriceMeta.delete(slugLower);
          metaChanged = true;
        }
      }
      for (const [slugLower, latestPin] of latestPinMap) {
        const oldPin = oldPinMap.get(slugLower);
        const newPin = newPinMap.get(slugLower);
        const existingMeta = pinnedPriceMeta.get(slugLower);
        const becameUnavailable =
          latestPin.explicitlyUnavailable ||
          (latestPin.currentPriceVnd === null &&
            oldPin !== undefined &&
            oldPin.currentPriceVnd !== null &&
            newPin !== undefined &&
            newPin.currentPriceVnd === null &&
            newPin.pinnedAt === oldPin.pinnedAt &&
            latestPin.pinnedAt === oldPin.pinnedAt);
        if (latestPin.currentPriceVnd !== null) {
          const transitionedToCurrent =
            oldPin !== undefined &&
            newPin !== undefined &&
            newPin.currentPriceVnd === latestPin.currentPriceVnd &&
            oldPin.currentPriceVnd !== latestPin.currentPriceVnd;
          if (existingMeta?.unavailable) {
            pinnedPriceMeta.delete(slugLower);
            metaChanged = true;
          } else if (existingMeta?.supersededByTab !== undefined) {
            if (transitionedToCurrent) {
              pinnedPriceMeta.delete(slugLower);
              metaChanged = true;
            } else {
              const retained: Record<string, number> = {};
              let droppedAny = false;
              for (const tabKey of Object.keys(existingMeta.supersededByTab)) {
                const supersededVal = safeNonNegativeSafeNumber(
                  safeGetOwn(existingMeta.supersededByTab, tabKey)
                );
                if (supersededVal === latestPin.currentPriceVnd) {
                  setOwnProperty(retained, tabKey, supersededVal);
                } else {
                  droppedAny = true;
                }
              }
              if (droppedAny) {
                if (Object.keys(retained).length > 0) {
                  pinnedPriceMeta.set(slugLower, {
                    supersededByTab: retained,
                  });
                } else {
                  pinnedPriceMeta.delete(slugLower);
                }
                metaChanged = true;
              }
            }
          }
        } else if (becameUnavailable) {
          if (
            !existingMeta?.unavailable ||
            existingMeta.supersededByTab !== undefined
          ) {
            pinnedPriceMeta.set(slugLower, { unavailable: true });
            metaChanged = true;
          }
        }
      }
      if (metaChanged) {
        await writePinnedPriceMeta(pinnedPriceMeta);
      }

      const hitMap = await readPersistedHitMap();
      const detectSeqByTab = new Map(latestDetectByTab);
      let rawAllSession: unknown = null;
      try {
        rawAllSession = await chrome.storage.session.get();
      } catch {
        return;
      }
      if (!isPlainRecord(rawAllSession)) return;

      const toSet: Array<{ tabId: number; slugLower: string }> = [];
      const toClear: Array<{ tabId: number; slugLower: string }> = [];
      const staleEntries: Array<{
        tabId: number;
        tabEntry: unknown;
        detectSeq: number | undefined;
      }> = [];
      const seenTabs = new Set<number>();

      const sessionKeys = Object.keys(rawAllSession);
      for (let i = 0; i < sessionKeys.length; i += 1) {
        const key = sessionKeys[i]!;
        const m = TAB_LOOKUP_KEY_RE.exec(key);
        if (!m?.[1]) continue;
        const tabId = resolvePositiveIntId(Number(m[1]));
        if (!tabId) continue;
        seenTabs.add(tabId);
        const tabLookup = safeGetOwn(rawAllSession, key);
        const tabEntry = safeGetOwn(rawAllSession, `tab_${tabId}`);
        const slugLower = readLookupSlugLower(tabLookup);
        const currentHitSlug = hitMap.get(tabId);
        if (!slugLower) {
          if (currentHitSlug) {
            toClear.push({ tabId, slugLower: currentHitSlug });
          }
          continue;
        }
        const pinEntry = latestPinMap.get(slugLower);
        if (pinEntry === undefined) {
          if (currentHitSlug) {
            toClear.push({ tabId, slugLower: currentHitSlug });
          }
          continue;
        }
        const metaEntry = pinnedPriceMeta.get(slugLower);
        const isPinnedUnavailable = metaEntry?.unavailable === true;
        const tabSupersededPrice = safeNonNegativeSafeNumber(
          safeGetOwn(metaEntry?.supersededByTab, String(tabId))
        );
        const usePinnedCurrent =
          pinEntry.currentPriceVnd !== null &&
          tabSupersededPrice !== pinEntry.currentPriceVnd;
        const livePriceVnd = isPinnedUnavailable
          ? null
          : usePinnedCurrent
            ? pinEntry.currentPriceVnd
            : resolveLookupBestPriceVnd(
                isPlainRecord(tabLookup)
                  ? (tabLookup as unknown as ExtensionLookupData)
                  : null,
                readTabSignalFromSessionEntry(tabEntry)
              );
        if (livePriceVnd === null) {
          if (isPinnedUnavailable && currentHitSlug) {
            toClear.push({ tabId, slugLower: currentHitSlug });
          }
          // Do not clear when live price cannot be determined.
          continue;
        }
        const reached = isSmartTargetReached({
          livePriceVnd,
          pinnedTargetVnd: pinEntry.targetPriceVnd,
          currency: readLookupCurrencyCode(tabLookup),
        });
        if (reached) {
          const onProductUrl = await isTabStillOnProductUrl(tabId, tabEntry);
          if (detectSeqByTab.get(tabId) !== latestDetectByTab.get(tabId)) {
            continue;
          }
          if (onProductUrl) {
            toSet.push({ tabId, slugLower });
          } else {
            staleEntries.push({
              tabId,
              tabEntry,
              detectSeq: detectSeqByTab.get(tabId),
            });
            if (currentHitSlug) {
              toClear.push({ tabId, slugLower: currentHitSlug });
            }
          }
        } else if (currentHitSlug) {
          toClear.push({ tabId, slugLower: currentHitSlug });
        }
      }

      for (const [tabId, slugLower] of hitMap) {
        if (!seenTabs.has(tabId)) {
          toClear.push({ tabId, slugLower });
        }
      }

      const removedStaleTabIds = new Set<number>();
      const supersededStaleTabIds = new Set<number>();
      for (const stale of staleEntries) {
        if (
          await removeStaleTabStateIfUnchanged(
            stale.tabId,
            stale.tabEntry,
            stale.detectSeq
          )
        ) {
          removedStaleTabIds.add(stale.tabId);
        } else if (stale.detectSeq !== latestDetectByTab.get(stale.tabId)) {
          supersededStaleTabIds.add(stale.tabId);
        }
      }

      const appliedSets: Array<{ tabId: number; slugLower: string }> = [];
      const failedSetTabIds: number[] = [];
      if (toSet.length > 0) {
        const hitTitle = getBuyOrWaitHandoffCopy().hitBadgeTitle;
        for (const entry of toSet) {
          if (
            detectSeqByTab.get(entry.tabId) !==
            latestDetectByTab.get(entry.tabId)
          ) {
            continue;
          }
          const ok = await applyHitBadgeToTab(entry.tabId, hitTitle);
          if (ok) {
            appliedSets.push(entry);
          } else {
            failedSetTabIds.push(entry.tabId);
          }
        }
      }

      if (
        appliedSets.length > 0 ||
        failedSetTabIds.length > 0 ||
        toClear.length > 0
      ) {
        await mutatePersistedHitMap((map) => {
          let changed = false;
          for (const entry of toClear) {
            if (supersededStaleTabIds.has(entry.tabId)) continue;
            if (map.get(entry.tabId) === entry.slugLower) {
              map.delete(entry.tabId);
              changed = true;
            }
          }
          for (const tabId of failedSetTabIds) {
            if (map.delete(tabId)) changed = true;
          }
          for (const entry of appliedSets) {
            if (map.get(entry.tabId) !== entry.slugLower) {
              setBoundedTabMap(map, entry.tabId, entry.slugLower);
              changed = true;
            }
          }
          return changed;
        });
      }

      if (toClear.length > 0) {
        const defaultTitle = getDefaultActionTitle();
        for (const entry of toClear) {
          if (removedStaleTabIds.has(entry.tabId)) continue;
          if (staleEntries.some((s) => s.tabId === entry.tabId)) continue;
          await restoreTabBadgeAfterHit(
            entry.tabId,
            entry.slugLower,
            defaultTitle
          );
        }
      }
    });
  });

  chrome.runtime.onInstalled?.addListener(async (details) => {
    void observationClient.retryErasures();
    const installReason = safeGetOwn(details, 'reason');
    // An opt-in given to the older crowd signal is not consent to v1: it is
    // off, and the consent page asks again (DOS/Rate#1606).
    if (installReason === 'update') {
      try {
        const rawStored: unknown = await chrome.storage.local.get([
          'crowdContributeOptIn',
          'crowdConsentVersion',
        ]);
        const stored = isPlainRecord(rawStored) ? rawStored : null;
        if (
          safeGetOwn(stored, 'crowdContributeOptIn') === true &&
          safeGetOwn(stored, 'crowdConsentVersion') !== OPT_IN_CONSENT_VERSION
        ) {
          await chrome.storage.local.set({ crowdContributeOptIn: false });
          await chrome.tabs.create({
            url: chrome.runtime.getURL(ONBOARDING_PAGE_PATH),
          });
        }
      } catch {
        // The side panel toggle still offers the choice.
      }
    }
    try {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
      // Each missing setting gets its default; a stored choice is kept.
      const rawExisting: unknown = await chrome.storage.local.get([
        'apiBaseUrl',
        'crowdContributeOptIn',
        'checkoutGuardEnabled',
      ]);
      const existing = isPlainRecord(rawExisting) ? rawExisting : null;
      const defaults: Record<string, unknown> = {};
      if (typeof safeGetOwn(existing, 'apiBaseUrl') !== 'string') {
        setOwnProperty(defaults, 'apiBaseUrl', DEFAULT_SETTINGS.apiBaseUrl);
      }
      if (typeof safeGetOwn(existing, 'crowdContributeOptIn') !== 'boolean') {
        setOwnProperty(
          defaults,
          'crowdContributeOptIn',
          DEFAULT_SETTINGS.crowdContributeOptIn
        );
      }
      if (typeof safeGetOwn(existing, 'checkoutGuardEnabled') !== 'boolean') {
        setOwnProperty(
          defaults,
          'checkoutGuardEnabled',
          DEFAULT_SETTINGS.checkoutGuardEnabled
        );
      }
      if (Object.keys(defaults).length > 0) {
        await chrome.storage.local.set(defaults);
      }
    } catch {
      // Ignore sidePanel or storage init errors during extension reload
    }
    // On a first install only, after the defaults, ask about the opt-in
    // (DOS/Rate#1603). The default stays off, so closing the page sends
    // nothing extra.
    if (installReason === 'install') {
      try {
        await chrome.tabs.create({
          url: chrome.runtime.getURL(ONBOARDING_PAGE_PATH),
        });
      } catch {
        // The side panel toggle still offers the choice.
      }
    }
  });

  chrome.runtime.onMessage?.addListener((message, sender, sendResponse) => {
    if (!isPlainRecord(message)) {
      return false;
    }
    const reply = (payload: Record<string, unknown>) =>
      safeSendResponse(sendResponse, payload);
    const msgType = safeGetOwn(message, 'type');

    // CRITICAL MV3 Rule: Call chrome.sidePanel.open synchronously in the first turn
    // before any await so the user gesture from clicking the Shadow DOM Pill is preserved!
    if (msgType === 'RATE_OPEN_SIDE_PANEL') {
      const senderCheck = validateContentScriptSender(sender);
      if (!senderCheck.ok) {
        reply({ ok: false, error: senderCheck.error });
        return false;
      }
      const senderTab = safeGetOwn(sender, 'tab');
      const tabId = resolvePositiveIntId(safeGetOwn(senderTab, 'id'));
      const windowId = resolvePositiveIntId(safeGetOwn(senderTab, 'windowId'));
      try {
        if (tabId) {
          void Promise.resolve(chrome.sidePanel.open({ tabId })).catch(() => {
            // Ignore rejections when user gesture expired or tab closed
          });
        } else if (windowId) {
          void Promise.resolve(chrome.sidePanel.open({ windowId })).catch(
            () => {
              // Ignore rejections when user gesture expired or window closed
            }
          );
        }
      } catch {
        // Ignore synchronous errors if sidePanel API is unavailable
      }
      reply({ ok: true });
      return false;
    }

    if (msgType === 'RATE_PRODUCT_CLEARED') {
      const senderCheck = validateContentScriptSender(sender);
      if (!senderCheck.ok) {
        reply({ ok: false, error: senderCheck.error });
        return false;
      }
      const clearId = ++detectRequestCounter;
      const senderTab = safeGetOwn(sender, 'tab');
      const tabId = resolvePositiveIntId(safeGetOwn(senderTab, 'id'));
      const isBackgroundTab = Boolean(
        isPlainRecord(senderTab) && safeGetOwn(senderTab, 'active') === false
      );
      const clearPageSeq = !isBackgroundTab
        ? ++latestPageSelectionCounter
        : null;
      const selectionAtClearEntry = latestSelectionCounter;
      if (tabId) latestDetectByTab.set(tabId, clearId);
      const isLatestClear = () =>
        tabId
          ? latestDetectByTab.get(tabId) === clearId
          : clearPageSeq !== null &&
            latestPageSelectionCounter === clearPageSeq &&
            latestSelectionCounter === selectionAtClearEntry;
      (async () => {
        try {
          await updateActionBadge(tabId, null, isLatestClear);
          if (!isLatestClear()) {
            reply({ ok: true, stale: true });
            return;
          }
          const readKeys = tabId
            ? [`tab_${tabId}`, 'tab_latest', 'lookup_tab_latest']
            : ['tab_latest', 'lookup_tab_latest'];
          const rawSessionData: unknown =
            await chrome.storage.session.get(readKeys);
          const sessionData = isPlainRecord(rawSessionData)
            ? rawSessionData
            : null;
          if (!isLatestClear()) {
            reply({ ok: true, stale: true });
            return;
          }
          const rawTabEntry = tabId
            ? safeGetOwn(sessionData, `tab_${tabId}`)
            : undefined;
          const tabEntry = isPlainRecord(rawTabEntry) ? rawTabEntry : undefined;
          const rawLatestEntry = safeGetOwn(sessionData, 'tab_latest');
          const latestEntry = isPlainRecord(rawLatestEntry)
            ? rawLatestEntry
            : undefined;
          const tabUpdatedAt = safeTimestampMs(
            safeGetOwn(tabEntry, 'updatedAt')
          );
          const latestUpdatedAt = safeTimestampMs(
            safeGetOwn(latestEntry, 'updatedAt')
          );
          const tabSignal = safeGetOwn(tabEntry, 'signal');
          const latestSignal = safeGetOwn(latestEntry, 'signal');
          const hasNewerQuickQuery =
            safeGetOwn(latestEntry, 'source') === 'quick_query' &&
            isPlainRecord(latestSignal) &&
            (latestUpdatedAt === null ||
              tabUpdatedAt === null ||
              latestUpdatedAt >= tabUpdatedAt);
          const canClearLatestNow = () =>
            !hasNewerQuickQuery &&
            latestSelectionCounter === selectionAtClearEntry &&
            (clearPageSeq !== null
              ? latestPageSelectionCounter === clearPageSeq
              : Boolean(
                  isPlainRecord(tabSignal) &&
                  isPlainRecord(latestSignal) &&
                  tabUpdatedAt !== null &&
                  tabUpdatedAt === latestUpdatedAt &&
                  safeGetOwn(tabSignal, 'canonicalUrl') ===
                    safeGetOwn(latestSignal, 'canonicalUrl')
                ));

          const ownsCurrentLatest = canClearLatestNow();
          if (ownsCurrentLatest) {
            pendingQuickQueryReceipt = null;
          }
          const sessionStorage = chrome.storage
            .session as typeof chrome.storage.session & {
            remove?: (keys: string | string[]) => Promise<void>;
          };
          const currentLookupLatest = safeGetOwn(
            sessionData,
            'lookup_tab_latest'
          );
          if (typeof sessionStorage.remove === 'function') {
            if (ownsCurrentLatest && currentLookupLatest === undefined) {
              await sessionStorage.set({ lookup_tab_latest: null });
              if (!isLatestClear()) {
                reply({ ok: true, stale: true });
                return;
              }
            }
            const finalKeysToClear: string[] = [];
            if (tabId) {
              finalKeysToClear.push(`tab_${tabId}`, `lookup_tab_${tabId}`);
            }
            if (canClearLatestNow()) {
              pendingQuickQueryReceipt = null;
              finalKeysToClear.push('tab_latest', 'lookup_tab_latest');
            }
            if (finalKeysToClear.length > 0) {
              await sessionStorage.remove(finalKeysToClear);
            }
          } else {
            if (ownsCurrentLatest && currentLookupLatest === null) {
              await sessionStorage.set({ lookup_tab_latest: false });
              if (!isLatestClear()) {
                reply({ ok: true, stale: true });
                return;
              }
            }
            const keysToNull: string[] = [];
            if (tabId) {
              keysToNull.push(`tab_${tabId}`, `lookup_tab_${tabId}`);
            }
            if (canClearLatestNow()) {
              pendingQuickQueryReceipt = null;
              keysToNull.push('tab_latest', 'lookup_tab_latest');
            }
            if (keysToNull.length > 0) {
              const nullPayload: Record<string, unknown> = {};
              for (const key of keysToNull) {
                setOwnProperty(nullPayload, key, null);
              }
              await sessionStorage.set(nullPayload);
            }
          }
          reply({ ok: true });
        } catch (err) {
          reply({
            ok: false,
            error: sanitizeErrorMessage(err, 'Product state clear failed'),
          });
        }
      })();
      return true;
    }

    if (msgType === 'RATE_PRODUCT_DETECTED') {
      const rawMsgSignal = safeGetOwn(message, 'signal');
      const senderCheck = validateContentScriptSender(sender, {
        requireSignal: true,
        rawSignal: rawMsgSignal,
      });
      if (!senderCheck.ok) {
        reply({ ok: false, error: senderCheck.error });
        return false;
      }
      const requestId = ++detectRequestCounter;
      const senderTab = safeGetOwn(sender, 'tab');
      const tabId = resolvePositiveIntId(safeGetOwn(senderTab, 'id'));
      const isBackgroundTab = Boolean(
        isPlainRecord(senderTab) && safeGetOwn(senderTab, 'active') === false
      );
      const latestOwnerSeq = !isBackgroundTab ? ++latestSelectionCounter : null;
      const pageOwnerSeq = !isBackgroundTab
        ? ++latestPageSelectionCounter
        : null;
      if (tabId) latestDetectByTab.set(tabId, requestId);
      const ownsTabLatest = () =>
        latestOwnerSeq !== null &&
        latestSelectionCounter === latestOwnerSeq &&
        latestPageSelectionCounter === pageOwnerSeq;
      // Only the tab's latest lookup may set its badge, stored lookup or
      // panel: an earlier one can answer after a later one (DOS/Rate#1300).
      const isLatest = () =>
        tabId ? latestDetectByTab.get(tabId) === requestId : ownsTabLatest();
      (async () => {
        try {
          const signal = sanitizeExtensionProductSignal(
            rawMsgSignal as ExtractedPageProductSignal
          );
          const cacheKey = tabId ? `tab_${tabId}` : 'tab_latest';
          const now = safeNowMs();
          const detectedTabEntry = {
            signal,
            updatedAt: now,
            source: 'page' as const,
          };

          // Store latest extracted signal in session storage (ephemeral SW safe).
          // Background tabs only write their own `tab_<id>` slot so they never hijack
          // `tab_latest` or trigger sidepanel reloads on the active tab (#531).
          const writeInitialSignal = async (): Promise<void> => {
            if (!isLatest()) return;
            const signalPayload: Record<string, unknown> = {};
            if (tabId) {
              setOwnProperty(signalPayload, cacheKey, detectedTabEntry);
              setOwnProperty(signalPayload, `lookup_${cacheKey}`, null);
            }
            if (ownsTabLatest()) {
              pendingQuickQueryReceipt = null;
              setOwnProperty(signalPayload, 'tab_latest', detectedTabEntry);
            }
            if (Object.keys(signalPayload).length > 0) {
              await chrome.storage.session.set(signalPayload);
            }
          };
          if (tabId) {
            await enqueueTabSessionWrite(tabId, writeInitialSignal);
          } else {
            await writeInitialSignal();
          }

          const outcome = await fetchExtensionLookup(signal, 'pill');
          // Fire-and-forget Opt-In Quarantine Crowd Signal if user enabled it.
          // Sent whenever the server answered, as before (#1175): a network
          // error threw before it then, so it still sends nothing (#1300).
          // Never while lookups are rate-limited (DOS/Rate#1466).
          if (
            outcome.ok ||
            (outcome.status !== null && outcome.status !== 429)
          ) {
            void maybeSendOptInCrowdSignal(signal);
          }
          // A failed lookup clears the previous product's badge (#1300).
          const lookup = outcome.ok ? outcome.data : null;
          if (!isLatest()) {
            reply({ ok: outcome.ok, data: lookup, stale: true });
            return;
          }
          if (tabId !== undefined) {
            const tabsApi = chrome.tabs as typeof chrome.tabs & {
              get?: (id: number) => Promise<{ id?: number; url?: string }>;
            };
            const onProductUrl =
              typeof tabsApi?.get === 'function'
                ? await isTabStillOnProductUrl(tabId, detectedTabEntry)
                : true;
            if (!onProductUrl) {
              await enqueueSmartTargetStatus(() =>
                removeStaleTabStateIfUnchanged(
                  tabId,
                  detectedTabEntry,
                  requestId
                )
              );
              reply({ ok: outcome.ok, data: lookup, stale: true });
              return;
            }
            if (!isLatest()) {
              reply({ ok: outcome.ok, data: lookup, stale: true });
              return;
            }
          }
          const badgeOutcome = await updateActionBadge(tabId, lookup, isLatest);
          if (badgeOutcome === 'navigated') {
            if (tabId !== undefined) {
              await enqueueSmartTargetStatus(() =>
                removeStaleTabStateIfUnchanged(
                  tabId,
                  detectedTabEntry,
                  requestId
                )
              );
            }
            reply({ ok: outcome.ok, data: lookup, stale: true });
            return;
          }
          if (!isLatest()) {
            reply({ ok: outcome.ok, data: lookup, stale: true });
            return;
          }
          // Always persist or clear `lookup_tab_<id>` (and `lookup_tab_latest`
          // while this lookup still owns `tab_latest`) so stale product state
          // never lingers after a lookup error or null/unmatched response
          // without clobbering a newer quick-query selection (DOS/Rate#1664, #1734).
          const writeLookupResult = async (): Promise<void> => {
            if (!isLatest()) return;
            const lookupPayload: Record<string, unknown> = {};
            if (tabId) {
              setOwnProperty(lookupPayload, `lookup_${cacheKey}`, lookup);
            }
            if (ownsTabLatest()) {
              setOwnProperty(lookupPayload, 'lookup_tab_latest', lookup);
            }
            if (Object.keys(lookupPayload).length > 0) {
              await chrome.storage.session.set(lookupPayload);
            }
          };
          if (tabId) {
            await enqueueTabSessionWrite(tabId, writeLookupResult);
          } else {
            await writeLookupResult();
          }
          if (!isLatest()) {
            reply({ ok: outcome.ok, data: lookup, stale: true });
            return;
          }
          if (!outcome.ok) {
            reply({
              ok: false,
              status: outcome.status,
              retryAfterSeconds: outcome.retryAfterSeconds,
              error: 'Lookup failed',
            });
            return;
          }

          reply({ ok: true, data: lookup });
        } catch (err) {
          if (isLatest()) {
            await updateActionBadge(tabId, null, isLatest);
          }
          if (isLatest()) {
            const writeErrorNull = async (): Promise<void> => {
              if (!isLatest()) return;
              const errPayload: Record<string, unknown> = {};
              if (tabId) {
                setOwnProperty(errPayload, `lookup_tab_${tabId}`, null);
              }
              if (ownsTabLatest()) {
                setOwnProperty(errPayload, 'lookup_tab_latest', null);
              }
              if (Object.keys(errPayload).length > 0) {
                try {
                  await chrome.storage.session.set(errPayload);
                } catch {
                  // Ignore session storage errors during worker shutdown
                }
              }
            };
            if (tabId) {
              await enqueueTabSessionWrite(tabId, writeErrorNull);
            } else {
              await writeErrorNull();
            }
          }
          reply({
            ok: false,
            status: null,
            error: sanitizeErrorMessage(err, 'Lookup failed'),
          });
        }
      })();
      return true;
    }

    if (msgType === 'RATE_SIDEPANEL_FETCH_FULL') {
      if (!isPrivilegedExtensionSender(sender)) {
        reply({
          ok: false,
          error:
            'Full lookup can only be requested from the Rate extension sidepanel',
        });
        return false;
      }
      const fullSeq = ++fullLookupRequestCounter;
      const detectSnapshotAtEntry = new Map(latestDetectByTab);
      const selectionAtEntry = latestSelectionCounter;
      const pageSelectionAtEntry = latestPageSelectionCounter;
      const rawSelectedVariant = safeGetOwn(message, 'selectedVariant');
      (async () => {
        try {
          const cleanedVariant = sanitizeBoundedText(
            rawSelectedVariant,
            MAX_VARIANT_LENGTH
          );
          const overrideVariant = cleanedVariant || null;
          const queriedTabs: unknown = await chrome.tabs.query({
            active: true,
            currentWindow: true,
          });
          const firstTab = safeGetFirstArrayItem(queriedTabs);
          const activeTabId = resolvePositiveIntId(safeGetOwn(firstTab, 'id'));
          const tabKey = activeTabId ? `tab_${activeTabId}` : 'tab_latest';
          const detectSeqAtEntry =
            activeTabId !== undefined
              ? detectSnapshotAtEntry.get(activeTabId)
              : undefined;
          const rawSessionData: unknown = await chrome.storage.session.get([
            tabKey,
            'tab_latest',
          ]);
          const sessionData = isPlainRecord(rawSessionData)
            ? rawSessionData
            : null;
          const rawTabEntry = safeGetOwn(sessionData, tabKey);
          const tabEntry = isPlainRecord(rawTabEntry)
            ? (rawTabEntry as {
                signal?: ExtractedPageProductSignal;
                updatedAt?: number;
                source?: 'page' | 'quick_query';
              })
            : undefined;
          const rawLatestEntry = safeGetOwn(sessionData, 'tab_latest');
          const latestEntry = isPlainRecord(rawLatestEntry)
            ? (rawLatestEntry as {
                signal?: ExtractedPageProductSignal;
                updatedAt?: number;
                source?: 'page' | 'quick_query';
              })
            : undefined;
          const baseSignal = selectFreshestSessionSignal(tabEntry, latestEntry);

          const settings = await getSettings();

          if (!baseSignal) {
            reply({
              ok: true,
              settings,
              signal: null,
              data: null,
            });
            return;
          }

          const tabEntrySignal = safeGetOwn(tabEntry, 'signal');
          const latestEntrySignal = safeGetOwn(latestEntry, 'signal');
          const isQuickQuerySelected =
            Boolean(latestEntrySignal) &&
            baseSignal === latestEntrySignal &&
            safeGetOwn(latestEntry, 'source') === 'quick_query';
          const isActiveTabPageSignal =
            Boolean(activeTabId && tabEntrySignal) &&
            baseSignal === tabEntrySignal &&
            safeGetOwn(tabEntry, 'source') !== 'quick_query' &&
            !isQuickQuerySelected;

          const trackedTabId = isActiveTabPageSignal ? activeTabId : undefined;
          if (
            trackedTabId !== undefined &&
            (latestFullLookupByTab.get(trackedTabId) ?? 0) < fullSeq
          ) {
            latestFullLookupByTab.set(trackedTabId, fullSeq);
          }
          const isCurrentTabLookup = () =>
            trackedTabId !== undefined &&
            latestDetectByTab.get(trackedTabId) === detectSeqAtEntry &&
            latestFullLookupByTab.get(trackedTabId) === fullSeq;
          const isCurrentFallbackLookup = () =>
            fullSeq === fullLookupRequestCounter &&
            latestSelectionCounter === selectionAtEntry &&
            (isQuickQuerySelected ||
              latestPageSelectionCounter === pageSelectionAtEntry);

          const effectiveSignal: ExtractedPageProductSignal = overrideVariant
            ? { ...baseSignal, selectedVariant: overrideVariant }
            : baseSignal;

          if (overrideVariant) {
            const now = safeNowMs();
            if (isActiveTabPageSignal) {
              if (isCurrentTabLookup()) {
                const variantPayload: Record<string, unknown> = {};
                setOwnProperty(variantPayload, tabKey, {
                  signal: effectiveSignal,
                  updatedAt: now,
                  source: 'page',
                });
                setOwnProperty(variantPayload, 'tab_latest', {
                  signal: effectiveSignal,
                  updatedAt: now,
                  source: 'page',
                });
                await chrome.storage.session.set(variantPayload);
              }
            } else if (isCurrentFallbackLookup()) {
              const fallbackPayload: Record<string, unknown> = {};
              setOwnProperty(fallbackPayload, 'tab_latest', {
                signal: effectiveSignal,
                updatedAt: now,
                source: isQuickQuerySelected ? 'quick_query' : 'page',
              });
              await chrome.storage.session.set(fallbackPayload);
            }
          }

          if (
            isQuickQuerySelected &&
            !overrideVariant &&
            pendingQuickQueryReceipt &&
            safeTimestampMs(safeGetOwn(latestEntry, 'updatedAt')) ===
              pendingQuickQueryReceipt.updatedAt &&
            settings.apiBaseUrl === pendingQuickQueryReceipt.apiBaseUrl
          ) {
            if (!isCurrentFallbackLookup()) {
              reply({
                ok: true,
                settings,
                signal: effectiveSignal,
                data: pendingQuickQueryReceipt.data,
                stale: true,
              });
              return;
            }
            const receipt = pendingQuickQueryReceipt;
            pendingQuickQueryReceipt = null;
            reply({
              ok: true,
              settings,
              signal: effectiveSignal,
              data: receipt.data,
            });
            return;
          }

          const outcome = await fetchExtensionLookup(effectiveSignal, 'full');
          let navigatedAwayDuringBadge = false;
          if (isCurrentTabLookup() && trackedTabId !== undefined) {
            const tabsApi = chrome.tabs as typeof chrome.tabs & {
              get?: (id: number) => Promise<{ id?: number; url?: string }>;
            };
            const onProductUrl =
              typeof tabsApi?.get === 'function'
                ? await isTabStillOnProductUrl(trackedTabId, tabEntry)
                : true;
            if (onProductUrl && isCurrentTabLookup()) {
              const resolvedLookup = outcome.ok ? outcome.data : null;
              const badgeOutcome = await updateActionBadge(
                trackedTabId,
                resolvedLookup,
                isCurrentTabLookup
              );
              if (badgeOutcome === 'navigated') {
                navigatedAwayDuringBadge = true;
              } else if (isCurrentTabLookup()) {
                const lookupStorePayload: Record<string, unknown> = {};
                setOwnProperty(
                  lookupStorePayload,
                  `lookup_${tabKey}`,
                  resolvedLookup
                );
                await chrome.storage.session.set(lookupStorePayload);
              }
            }
          }
          const stale =
            navigatedAwayDuringBadge ||
            (isActiveTabPageSignal
              ? !isCurrentTabLookup()
              : !isCurrentFallbackLookup());
          reply(
            outcome.ok
              ? {
                  ok: true,
                  settings,
                  signal: effectiveSignal,
                  data: outcome.data,
                  ...(stale ? { stale: true } : {}),
                }
              : {
                  ok: false,
                  status: outcome.status,
                  retryAfterSeconds: outcome.retryAfterSeconds,
                  settings,
                  signal: effectiveSignal,
                  ...(stale ? { stale: true } : {}),
                }
          );
        } catch (err) {
          reply({
            ok: false,
            status: null,
            error: sanitizeErrorMessage(err, 'Full lookup failed'),
          });
        }
      })();
      return true;
    }

    if (msgType === 'RATE_SIDEPANEL_QUICK_QUERY') {
      if (!isPrivilegedExtensionSender(sender)) {
        reply({
          ok: false,
          error:
            'Quick query can only be requested from the Rate extension sidepanel',
        });
        return false;
      }
      const quickSeq = ++fullLookupRequestCounter;
      const selectionAtQuickEntry = latestSelectionCounter;
      pendingQuickQueryReceipt = null;
      const rawMsgQuery = safeGetOwn(message, 'query');
      (async () => {
        try {
          const rawQuery = sanitizeBoundedText(
            rawMsgQuery,
            MAX_QUICK_QUERY_LENGTH
          );
          const settings = await getSettings();
          if (!rawQuery) {
            reply({
              ok: false,
              error: t('quickQueryEmpty'),
            });
            return;
          }

          const hasHttpScheme = /^https?:\/\//i.test(rawQuery);
          const sanitizedCandidate = hasHttpScheme
            ? sanitizeProductUrl(rawQuery)
            : normalizeQuickQueryBareMarketplaceUrl(rawQuery);
          const detectedPlatform = sanitizedCandidate
            ? detectEcommercePlatform(sanitizedCandidate)
            : null;
          const canonicalUrl =
            sanitizedCandidate && (hasHttpScheme || detectedPlatform)
              ? sanitizedCandidate
              : '';
          const extractedIds =
            detectedPlatform && canonicalUrl
              ? extractIdsFromUrl(detectedPlatform, canonicalUrl)
              : { externalItemId: null, externalShopId: null };

          const syntheticSignal: ExtractedPageProductSignal = {
            platform: detectedPlatform || 'shopee',
            canonicalUrl,
            externalItemId: extractedIds.externalItemId,
            externalShopId: extractedIds.externalShopId,
            title: rawQuery,
            selectedVariant: null,
            price: null,
            originalPrice: null,
            ratingStar: null,
            ratingCount: null,
          };

          const params = new URLSearchParams();
          params.set('mode', 'full');
          if (detectedPlatform) {
            params.set('platform', detectedPlatform);
          }
          if (canonicalUrl) {
            params.set('url', canonicalUrl);
          }
          if (extractedIds.externalItemId) {
            params.set('externalId', extractedIds.externalItemId);
          }
          if (extractedIds.externalShopId) {
            params.set('shopId', extractedIds.externalShopId);
          }
          params.set('title', rawQuery);

          const outcome = await requestLookup(
            `${settings.apiBaseUrl}${RATE_API_V1_ENDPOINTS.EXTENSION_LOOKUP}?${params.toString()}`
          );
          if (!outcome.ok) {
            // The panel tells a rate limit, a server error and a network
            // error apart (DOS/Rate#1300).
            reply({
              ok: false,
              status: outcome.status,
              retryAfterSeconds: outcome.retryAfterSeconds,
              settings,
              signal: syntheticSignal,
            });
            return;
          }
          const fullLookup = outcome.data;
          const resolvedPlatform = safeGetOwn(fullLookup, 'platform');
          if (
            typeof resolvedPlatform === 'string' &&
            SUPPORTED_CROWD_PLATFORMS.has(resolvedPlatform)
          ) {
            syntheticSignal.platform =
              resolvedPlatform as SupportedEcommercePlatform;
          }

          if (
            quickSeq === fullLookupRequestCounter &&
            latestSelectionCounter === selectionAtQuickEntry
          ) {
            ++latestSelectionCounter;
            const now = safeNowMs();
            pendingQuickQueryReceipt = {
              updatedAt: now,
              apiBaseUrl: settings.apiBaseUrl,
              data: fullLookup,
            };
            const quickPayload: Record<string, unknown> = {};
            setOwnProperty(quickPayload, 'tab_latest', {
              signal: syntheticSignal,
              updatedAt: now,
              source: 'quick_query',
            });
            setOwnProperty(quickPayload, 'lookup_tab_latest', fullLookup);
            await chrome.storage.session.set(quickPayload);
          }

          reply({
            ok: true,
            settings,
            signal: syntheticSignal,
            data: fullLookup,
          });
        } catch (err) {
          reply({
            ok: false,
            status: null,
            error: sanitizeErrorMessage(err, 'Quick query lookup failed'),
          });
        }
      })();
      return true;
    }

    if (msgType === 'RATE_SMART_TARGET_STATUS') {
      if (!isPrivilegedExtensionSender(sender)) {
        reply({
          ok: false,
          error:
            'Smart target status can only be updated from the Rate extension sidepanel',
        });
        return false;
      }
      const rawReached = safeGetOwn(message, 'reached');
      if (typeof rawReached !== 'boolean') {
        reply({ ok: false, error: 'Invalid reached flag' });
        return false;
      }
      const cleanSlug = sanitizeCompareSlug(safeGetOwn(message, 'slug'));
      if (!cleanSlug) {
        reply({ ok: false, error: 'Invalid product slug' });
        return false;
      }
      const cleanSlugLower = cleanSlug.toLowerCase();

      void enqueueSmartTargetStatus(async () => {
        try {
          await ensureUiLocaleHydrated();
          if (rawReached) {
            const candidateTabIds =
              await findMatchingTabIdsInSession(cleanSlugLower);
            if (candidateTabIds.length === 0) {
              reply({
                ok: true,
                applied: false,
                reason: 'tab_mismatch',
              });
              return;
            }
            const hitTitle = getBuyOrWaitHandoffCopy().hitBadgeTitle;
            const appliedTabIds: number[] = [];
            const failedTabIds: number[] = [];
            const staleEntries: Array<{
              tabId: number;
              tabEntry: unknown;
              detectSeq: number | undefined;
            }> = [];
            for (const tabId of candidateTabIds) {
              const detectSeq = latestDetectByTab.get(tabId);
              let tabEntry: unknown = null;
              try {
                const rawTabSession: unknown = await chrome.storage.session.get(
                  `tab_${tabId}`
                );
                tabEntry = safeGetOwn(rawTabSession, `tab_${tabId}`);
              } catch {
                tabEntry = null;
              }
              if (latestDetectByTab.get(tabId) !== detectSeq) {
                continue;
              }
              const onProductUrl = await isTabStillOnProductUrl(
                tabId,
                tabEntry
              );
              if (latestDetectByTab.get(tabId) !== detectSeq) {
                continue;
              }
              if (!onProductUrl) {
                staleEntries.push({ tabId, tabEntry, detectSeq });
                continue;
              }
              const ok = await applyHitBadgeToTab(tabId, hitTitle);
              if (ok) {
                appliedTabIds.push(tabId);
              } else {
                failedTabIds.push(tabId);
              }
            }
            for (const stale of staleEntries) {
              await removeStaleTabStateIfUnchanged(
                stale.tabId,
                stale.tabEntry,
                stale.detectSeq
              );
            }
            await mutatePersistedHitMap((map) => {
              let changed = false;
              for (const tabId of appliedTabIds) {
                if (map.get(tabId) !== cleanSlugLower) {
                  setBoundedTabMap(map, tabId, cleanSlugLower);
                  changed = true;
                }
              }
              for (const tabId of failedTabIds) {
                if (map.delete(tabId)) {
                  changed = true;
                }
              }
              return changed;
            });
            if (appliedTabIds.length === 0) {
              reply({
                ok: true,
                applied: false,
                reason:
                  staleEntries.length > 0
                    ? 'tab_navigated'
                    : 'tabs_unavailable',
              });
              return;
            }
            reply({
              ok: true,
              applied: true,
              tabId: appliedTabIds[0],
              tabIds: appliedTabIds,
              badgeText: SMART_TARGET_HIT_BADGE_TEXT,
            });
            return;
          }

          // Clear HIT badge across every tab whose persisted hit slug matches.
          const clearedTabIds: number[] = [];
          await mutatePersistedHitMap((map) => {
            for (const [tabId, slugLower] of map) {
              if (slugLower === cleanSlugLower) {
                clearedTabIds.push(tabId);
              }
            }
            for (const tabId of clearedTabIds) {
              map.delete(tabId);
            }
            return clearedTabIds.length > 0;
          });
          if (clearedTabIds.length === 0) {
            reply({ ok: true, applied: false });
            return;
          }

          const defaultTitle = getDefaultActionTitle();
          const appliedTabIds: number[] = [];
          let lastBadgeText = '';
          for (const tabId of clearedTabIds) {
            const res = await restoreTabBadgeAfterHit(
              tabId,
              cleanSlugLower,
              defaultTitle
            );
            if (res.applied) {
              appliedTabIds.push(tabId);
              lastBadgeText = res.badgeText;
            }
          }
          reply({
            ok: true,
            applied: appliedTabIds.length > 0,
            tabId: appliedTabIds[0] ?? clearedTabIds[0],
            tabIds: appliedTabIds,
            badgeText: lastBadgeText,
          });
        } catch (err) {
          reply({
            ok: false,
            error: sanitizeErrorMessage(
              err,
              'Smart target badge update failed'
            ),
          });
        }
      });
      return true;
    }

    if (msgType === 'RATE_UPDATE_SETTINGS') {
      // The install consent page may set the opt-in and nothing else.
      const fromOnboarding = isOnboardingSender(sender);
      if (!fromOnboarding && !isPrivilegedExtensionSender(sender)) {
        reply({
          ok: false,
          error:
            'Settings can only be updated from the Rate extension sidepanel',
        });
        return false;
      }
      const rawMsgApiBase = safeGetOwn(message, 'apiBaseUrl');
      const rawMsgCheckoutGuard = safeGetOwn(message, 'checkoutGuardEnabled');
      const rawMsgOptIn = safeGetOwn(message, 'crowdContributeOptIn');
      const runSettingsUpdate = async (): Promise<void> => {
        try {
          const nextSettings: Partial<ExtensionSettings> = {};
          const storageUpdate: Record<string, unknown> = {};
          let serverChanged = false;
          if (
            !fromOnboarding &&
            typeof rawMsgApiBase === 'string' &&
            rawMsgApiBase.trim()
          ) {
            const normalizedApiBase = normalizeAllowedApiBaseUrl(rawMsgApiBase);
            setOwnProperty(nextSettings, 'apiBaseUrl', normalizedApiBase);
            setOwnProperty(storageUpdate, 'apiBaseUrl', normalizedApiBase);
            // The cooldown was another server's (DOS/Rate#1466); saving the same one keeps it.
            if (nextSettings.apiBaseUrl !== (await getSettings()).apiBaseUrl) {
              await lookupCooldown.clear();
              checkoutLookupCoordinator.clear();
              serverChanged = true;
            }
          }
          if (!fromOnboarding && typeof rawMsgCheckoutGuard === 'boolean') {
            setOwnProperty(
              nextSettings,
              'checkoutGuardEnabled',
              rawMsgCheckoutGuard
            );
            setOwnProperty(
              storageUpdate,
              'checkoutGuardEnabled',
              rawMsgCheckoutGuard
            );
          }
          if (typeof rawMsgOptIn === 'boolean') {
            setOwnProperty(nextSettings, 'crowdContributeOptIn', rawMsgOptIn);
            setOwnProperty(storageUpdate, 'crowdContributeOptIn', rawMsgOptIn);
            setOwnProperty(
              storageUpdate,
              'crowdConsentVersion',
              rawMsgOptIn ? OPT_IN_CONSENT_VERSION : null
            );
          }
          if (Object.keys(storageUpdate).length > 0) {
            await chrome.storage.local.set(storageUpdate);
          }
          // Turning it off erases this install's contributions (DOS/Rate#1606);
          // switching servers rotates and queues erasure of the previous server's
          // submitter id immediately even if that server is held (DOS/Rate#1682).
          if (nextSettings.crowdContributeOptIn === false) {
            void observationClient.forget();
          } else if (serverChanged && nextSettings.apiBaseUrl) {
            void observationClient.syncServer(nextSettings.apiBaseUrl);
          }
          const updated = await getSettings();
          reply({ ok: true, settings: updated });
        } catch (err) {
          reply({
            ok: false,
            error: sanitizeErrorMessage(err, 'Settings update failed'),
          });
        }
      };
      settingsUpdateChain = settingsUpdateChain.then(
        runSettingsUpdate,
        runSettingsUpdate
      );
      return true;
    }

    if (msgType === 'RATE_CHECKOUT_GUARD_LOOKUP') {
      const senderCheck = validateContentScriptSender(sender);
      if (!senderCheck.ok) {
        reply({ ok: false, error: senderCheck.error });
        return false;
      }
      const rawMsgPageUrl = safeGetOwn(message, 'pageUrl');
      const rawPageUrl =
        typeof rawMsgPageUrl === 'string' ? rawMsgPageUrl.trim() : '';
      const pagePlatform = detectCheckoutPlatform(rawPageUrl);
      if (!pagePlatform) {
        reply({
          ok: false,
          error: 'Page URL is not an allowed cart or checkout route',
        });
        return false;
      }
      const rawSenderUrl = safeGetOwn(sender, 'url');
      const senderTab = safeGetOwn(sender, 'tab');
      const rawSenderTabUrl = safeGetOwn(senderTab, 'url');
      const senderUrlCandidate =
        typeof rawSenderUrl === 'string' && rawSenderUrl.trim()
          ? rawSenderUrl.trim()
          : typeof rawSenderTabUrl === 'string' && rawSenderTabUrl.trim()
            ? rawSenderTabUrl.trim()
            : '';
      if (!senderUrlCandidate) {
        reply({
          ok: false,
          error: 'Sender URL is required for checkout lookup',
        });
        return false;
      }
      const senderCheckoutPlatform = detectCheckoutPlatform(senderUrlCandidate);
      const pageIdentity = resolveMarketplaceFromHttpsUrl(rawPageUrl);
      const senderIdentity = resolveMarketplaceFromHttpsUrl(senderUrlCandidate);
      const rawSenderOriginVal = safeGetOwn(sender, 'origin');
      const rawSenderOrigin =
        typeof rawSenderOriginVal === 'string' ? rawSenderOriginVal.trim() : '';
      const senderOriginIdentity = rawSenderOrigin
        ? resolveMarketplaceFromHttpsUrl(rawSenderOrigin)
        : null;
      if (
        !senderCheckoutPlatform ||
        senderCheckoutPlatform !== pagePlatform ||
        !pageIdentity ||
        !senderIdentity ||
        pageIdentity.origin !== senderIdentity.origin ||
        (rawSenderOrigin !== '' &&
          senderOriginIdentity?.origin !== pageIdentity.origin)
      ) {
        reply({
          ok: false,
          error: 'Sender URL does not match declared checkout page',
        });
        return false;
      }

      const reqSeq = ++checkoutRequestCounter;
      const tabId = resolvePositiveIntId(safeGetOwn(senderTab, 'id'));
      if (tabId) latestCheckoutByTab.set(tabId, reqSeq);
      const isLatestCheckout = () =>
        tabId ? latestCheckoutByTab.get(tabId) === reqSeq : true;
      const rawMsgItems = safeGetOwn(message, 'items');

      (async () => {
        try {
          const settings = await getSettings();
          if (settings.checkoutGuardEnabled === false) {
            reply({ ok: true, enabled: false, warnings: [] });
            return;
          }
          const initialWait = await lookupCooldown.secondsLeft();
          if (initialWait > 0) {
            reply({
              ok: false,
              status: 429,
              retryAfterSeconds: initialWait,
              warnings: [],
            });
            return;
          }
          const items = sanitizeCartLineItems(rawMsgItems, rawPageUrl);
          if (items.length === 0) {
            reply({ ok: true, enabled: true, warnings: [] });
            return;
          }

          // Read-only GET /api/v1/rate/extension/lookup only (TTL-cached, <= 3
          // concurrent requests). Cart items are NEVER sent to M2 observation ingest.
          let anyLookupFailed = false;
          const evaluated = await Promise.all(
            items.map(async (item) => {
              const cacheKey = buildCartLookupCacheKey(
                settings.apiBaseUrl,
                pagePlatform,
                item
              );
              const cartSignal = buildCartItemLookupSignal(pagePlatform, item);
              const res = await checkoutLookupCoordinator.lookupItem(
                cacheKey,
                async () => {
                  if ((await lookupCooldown.secondsLeft()) > 0) {
                    return { ok: false, data: null };
                  }
                  const outcome = await fetchExtensionLookup(
                    cartSignal,
                    'full'
                  );
                  return outcome.ok
                    ? { ok: true, data: outcome.data }
                    : { ok: false, data: null };
                }
              );
              if (!res.ok) {
                anyLookupFailed = true;
                return null;
              }
              if (!res.data) return null;
              return evaluateCheckoutItemTrap(item, res.data, {
                currentPlatform: pagePlatform,
                apiBaseUrl: settings.apiBaseUrl,
              });
            })
          );

          if (!isLatestCheckout()) {
            reply({ ok: true, stale: true, warnings: [] });
            return;
          }

          const warnings = evaluated
            .filter((w): w is NonNullable<typeof w> => isPlainRecord(w))
            .sort((a, b) => {
              const aSavings =
                safeNonNegativeSafeNumber(safeGetOwn(a, 'savingsVnd')) ?? 0;
              const bSavings =
                safeNonNegativeSafeNumber(safeGetOwn(b, 'savingsVnd')) ?? 0;
              if (bSavings !== aSavings) return bSavings - aSavings;
              const aMarkup =
                safeNonNegativeSafeNumber(safeGetOwn(a, 'markupPct')) ?? 0;
              const bMarkup =
                safeNonNegativeSafeNumber(safeGetOwn(b, 'markupPct')) ?? 0;
              return bMarkup - aMarkup;
            });

          if (warnings.length === 0 && anyLookupFailed) {
            const cooldownWait = await lookupCooldown.secondsLeft();
            reply({
              ok: false,
              status: cooldownWait > 0 ? 429 : 503,
              ...(cooldownWait > 0 ? { retryAfterSeconds: cooldownWait } : {}),
              warnings: [],
            });
            return;
          }

          reply({
            ok: true,
            enabled: true,
            warnings,
          });
        } catch (err) {
          reply({
            ok: false,
            warnings: [],
            error: sanitizeErrorMessage(err, 'Checkout guard lookup failed'),
          });
        }
      })();
      return true;
    }

    if (msgType === 'RATE_SUBMIT_BAIT_REPORT') {
      if (!isPrivilegedExtensionSender(sender)) {
        reply({ ok: false, status: 403, error: 'Unauthorized sender' });
        return false;
      }
      const UUID_RE =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const VALID_REASONS = new Set([
        'messaged_out_of_stock',
        'quoted_higher_price',
        'bait_switch_model',
      ]);
      const rawMerchantId = safeGetOwn(message, 'merchantId');
      const merchantId =
        typeof rawMerchantId === 'string'
          ? stripLoneSurrogates(rawMerchantId).trim()
          : '';
      if (!UUID_RE.test(merchantId)) {
        reply({ ok: false, status: 400, error: 'Invalid merchantId' });
        return false;
      }
      const rawProductId = safeGetOwn(message, 'productId');
      const productId =
        typeof rawProductId === 'string' &&
        UUID_RE.test(stripLoneSurrogates(rawProductId).trim())
          ? stripLoneSurrogates(rawProductId).trim()
          : null;
      const rawAction = safeGetOwn(message, 'action');
      const action = rawAction === 'retract' ? 'retract' : 'report';
      const rawReason = safeGetOwn(message, 'reason');
      if (
        action === 'report' &&
        (typeof rawReason !== 'string' || !VALID_REASONS.has(rawReason))
      ) {
        reply({ ok: false, status: 400, error: 'Invalid reason' });
        return false;
      }
      const listedPriceVnd = safeNonNegativeSafeNumber(
        safeGetOwn(message, 'listedPriceVnd')
      );
      const quotedPriceVnd = safeNonNegativeSafeNumber(
        safeGetOwn(message, 'quotedPriceVnd')
      );

      void (async () => {
        let cleanup: () => void = () => {};
        let res: Response | undefined;
        let responded = false;
        const sendOnce = (responsePayload: Record<string, unknown>) => {
          if (responded) return;
          responded = true;
          reply(responsePayload);
        };
        try {
          const settings = await getSettings();
          const apiBaseUrl = normalizeAllowedApiBaseUrl(settings.apiBaseUrl);
          if (!apiBaseUrl) {
            sendOnce({
              ok: false,
              status: 400,
              error: 'Invalid API base URL',
            });
            return;
          }
          const endpoint = `${apiBaseUrl}/api/v1/rate/merchants/${encodeURIComponent(merchantId)}/bait-report`;
          if (!isSafeHttpOrHttpsUrl(endpoint)) {
            sendOnce({
              ok: false,
              status: 400,
              error: 'Invalid API endpoint URL',
            });
            return;
          }
          const payload: Record<string, unknown> = {
            action,
            productId,
          };
          if (action === 'report') {
            payload.reason = rawReason;
            if (listedPriceVnd !== null && listedPriceVnd > 0) {
              payload.listedPriceVnd = Math.round(listedPriceVnd);
            }
            if (
              rawReason === 'quoted_higher_price' &&
              quotedPriceVnd !== null &&
              quotedPriceVnd > 0
            ) {
              payload.quotedPriceVnd = Math.round(quotedPriceVnd);
            }
          }
          const timeout = createBoundedTimeoutSignal(SUBMIT_TIMEOUT_MS);
          const signal = timeout.signal;
          cleanup = timeout.cleanup;
          res = await fetch(endpoint, {
            method: 'POST',
            credentials: 'include',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Extension-Version': EXTENSION_VERSION,
            },
            body: JSON.stringify(payload),
            ...(signal ? { signal } : {}),
          });
          if (!res) {
            sendOnce({
              ok: false,
              status: 0,
              error: 'Bait report request failed',
            });
            return;
          }
          if (isAbortSignalAborted(signal)) {
            releaseResponseBody(res);
            sendOnce({
              ok: false,
              status: 0,
              error: sanitizeErrorMessage(
                safeAbortReason(signal),
                'Bait report request timed out'
              ),
            });
            return;
          }
          const rawResponseOk = res.ok === true;
          const responseStatus = safeHttpStatus(res.status) ?? 0;
          const responseOk =
            rawResponseOk && responseStatus >= 200 && responseStatus < 300;
          const rawJson = await readBoundedJsonResponse(
            res,
            MAX_SUBMIT_RESPONSE_BYTES,
            signal ? { signal } : undefined
          );
          if (isAbortSignalAborted(signal)) {
            releaseResponseBody(res);
            sendOnce({
              ok: false,
              status: 0,
              error: sanitizeErrorMessage(
                safeAbortReason(signal),
                'Bait report request timed out'
              ),
            });
            return;
          }
          const parsed = isPlainRecord(rawJson) ? rawJson : null;
          const rawCode = parsed ? safeGetOwn(parsed, 'code') : undefined;
          const code = sanitizeBoundedText(rawCode, 100);
          const envelopeOk =
            responseOk && parsed !== null && safeGetOwn(parsed, 'ok') === true;
          if (responseOk && !envelopeOk) {
            const rawError = parsed ? safeGetOwn(parsed, 'error') : undefined;
            sendOnce({
              ok: false,
              status: responseStatus,
              code: code || 'INVALID_RESPONSE',
              error:
                sanitizeBoundedText(rawError, 300) ||
                'Invalid bait report response',
              data: null,
            });
            return;
          }
          sendOnce({
            ok: envelopeOk,
            status: responseStatus,
            code,
            data: parsed ? (safeGetOwn(parsed, 'data') ?? null) : null,
          });
        } catch (err) {
          if (res) {
            releaseResponseBody(res);
          }
          sendOnce({
            ok: false,
            status: 0,
            error: sanitizeErrorMessage(err, 'Bait report request failed'),
          });
        } finally {
          try {
            cleanup();
          } catch {
            // Ignore timeout cleanup errors.
          }
          sendOnce({
            ok: false,
            status: 0,
            error: 'Bait report request failed',
          });
        }
      })();
      return true;
    }

    if (msgType === 'RATE_SUBMIT_SOCIAL_LINK') {
      if (!isPrivilegedExtensionSender(sender)) {
        reply({ ok: false, status: 403, error: 'Unauthorized sender' });
        return false;
      }
      const UUID_RE =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const rawMasterId = safeGetOwn(message, 'masterProductId');
      const rawUrl = safeGetOwn(message, 'url');
      if (
        typeof rawMasterId !== 'string' ||
        !UUID_RE.test(rawMasterId.trim())
      ) {
        reply({ ok: false, status: 400, error: 'Invalid masterProductId' });
        return false;
      }
      const targetUrl = parseSafeSocialReviewUrl(rawUrl);
      if (!targetUrl) {
        reply({ ok: false, status: 400, error: 'Invalid social review URL' });
        return false;
      }

      const masterId = rawMasterId.trim();
      void (async () => {
        let cleanup: () => void = () => {};
        let res: Response | undefined;
        let responded = false;
        const sendOnce = (responsePayload: Record<string, unknown>) => {
          if (responded) return;
          responded = true;
          reply(responsePayload);
        };
        try {
          const settings = await getSettings();
          const apiBaseUrl = normalizeAllowedApiBaseUrl(settings.apiBaseUrl);
          if (!apiBaseUrl) {
            sendOnce({
              ok: false,
              status: 400,
              error: 'Invalid API base URL',
            });
            return;
          }
          const endpoint = `${apiBaseUrl}/api/v1/rate/products/${encodeURIComponent(masterId)}/social-link`;
          if (!isSafeHttpOrHttpsUrl(endpoint)) {
            sendOnce({
              ok: false,
              status: 400,
              error: 'Invalid API endpoint URL',
            });
            return;
          }
          const timeout = createBoundedTimeoutSignal(SUBMIT_TIMEOUT_MS);
          const signal = timeout.signal;
          cleanup = timeout.cleanup;
          res = await fetch(endpoint, {
            method: 'POST',
            credentials: 'include',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Extension-Version': EXTENSION_VERSION,
            },
            body: JSON.stringify({ url: targetUrl }),
            ...(signal ? { signal } : {}),
          });
          if (!res) {
            sendOnce({
              ok: false,
              status: 0,
              error: 'Social link submit failed',
            });
            return;
          }
          if (isAbortSignalAborted(signal)) {
            releaseResponseBody(res);
            sendOnce({
              ok: false,
              status: 0,
              error: sanitizeErrorMessage(
                safeAbortReason(signal),
                'Social link submit timed out'
              ),
            });
            return;
          }
          const rawResponseOk = res.ok === true;
          const responseStatus = safeHttpStatus(res.status) ?? 0;
          const responseOk =
            rawResponseOk && responseStatus >= 200 && responseStatus < 300;
          const rawJson = await readBoundedJsonResponse(
            res,
            MAX_SUBMIT_RESPONSE_BYTES,
            signal ? { signal } : undefined
          );
          if (isAbortSignalAborted(signal)) {
            releaseResponseBody(res);
            sendOnce({
              ok: false,
              status: 0,
              error: sanitizeErrorMessage(
                safeAbortReason(signal),
                'Social link submit timed out'
              ),
            });
            return;
          }
          const parsed = isPlainRecord(rawJson) ? rawJson : null;
          const rawCode = parsed ? safeGetOwn(parsed, 'code') : undefined;
          const code = sanitizeBoundedText(rawCode, 100);
          const envelopeOk =
            responseOk && parsed !== null && safeGetOwn(parsed, 'ok') === true;
          if (responseOk && !envelopeOk) {
            const rawError = parsed ? safeGetOwn(parsed, 'error') : undefined;
            sendOnce({
              ok: false,
              status: responseStatus,
              code: code || 'INVALID_RESPONSE',
              error:
                sanitizeBoundedText(rawError, 300) ||
                'Invalid social link response',
              data: null,
            });
            return;
          }
          sendOnce({
            ok: envelopeOk,
            status: responseStatus,
            code,
            data: parsed ? (safeGetOwn(parsed, 'data') ?? null) : null,
          });
        } catch (err) {
          if (res) {
            releaseResponseBody(res);
          }
          sendOnce({
            ok: false,
            status: 0,
            error: sanitizeErrorMessage(err, 'Social link submit failed'),
          });
        } finally {
          try {
            cleanup();
          } catch {
            // Ignore timeout cleanup errors.
          }
          sendOnce({
            ok: false,
            status: 0,
            error: 'Social link submit failed',
          });
        }
      })();
      return true;
    }

    return false;
  });
}
