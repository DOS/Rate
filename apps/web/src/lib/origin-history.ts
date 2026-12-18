/**
 * Privacy-safe client-side verification history (`localStorage`) for `/inspect`
 * Product Origin Verification (Phase 1.5, DOS/Rate#4332).
 *
 * STRICT PRIVACY INVARIANT:
 * - NEVER stores IMEI / IMEISV numbers.
 * - NEVER stores raw serial numbers or non-URL `qr_text` payloads (which can
 *   hold device serials, Wi-Fi passwords, personal contacts, or unsafe schemes).
 * - NEVER stores any GS1 Digital Link URL containing AI `21` (serial) or any
 *   URL with embedded credentials, sensitive path/query/fragment tokens, or
 *   oversized/encoded bypass patterns.
 * - Allowlist-first:
 *   - Public retail barcodes (`ean13`, `ean8`, `upca`).
 *   - Clean GS1 Digital Link URLs keeping only public GS1 AIs (`01`, `10`, `11`,
 *     `17`) with fragment stripped.
 *   - Clean non-GS1 public `http(s)` URLs stored as `origin + pathname` only
 *     (query string and fragment stripped so one-time tokens/order IDs are
 *     never persisted).
 */

import {
  isSensitiveSerialOrImei,
  sanitizeOriginInput,
  verifyOriginCode,
  type OriginVerificationResult,
} from './origin-code-verify';
import {
  MAX_GS1_PATH_SEGMENTS,
  MAX_GS1_QUERY_ENTRIES,
  hasGs1DigitalLinkSerial,
  parseGs1DigitalLink,
  safeDecodeIterative,
  sanitizeOriginQrUrl,
  type Gs1DigitalLinkResult,
} from './origin-gs1-digital-link';

export const ORIGIN_HISTORY_STORAGE_KEY = 'rate:origin-verify-history:v1';
export const MAX_ORIGIN_HISTORY_ITEMS = 8;
const MAX_STORED_JSON_LENGTH = 16_384;
const MAX_HISTORY_URL_LENGTH = 512;
const MAX_DISPLAY_LABEL_LENGTH = 64;

export type OriginHistoryKind =
  'ean13' | 'ean8' | 'upca' | 'qr_url' | 'gs1_digital_link';

export interface OriginHistoryEntry {
  readonly code: string;
  readonly displayLabel: string;
  readonly kind: OriginHistoryKind;
  readonly checkedAt: number;
}

export interface OriginHistoryStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

function getDefaultStorage(): OriginHistoryStorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isUrlSafeForHistory(rawUrl: string): boolean {
  const clean = sanitizeOriginInput(rawUrl);
  if (!clean || clean.length > MAX_HISTORY_URL_LENGTH) return false;
  if (hasGs1DigitalLinkSerial(clean)) return false;

  const sanitized = sanitizeOriginQrUrl(clean);
  if (sanitized.hasSerial || sanitized.hasSensitiveData) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }

  const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
  if (segments.length > MAX_GS1_PATH_SEGMENTS) {
    return false;
  }
  for (const seg of segments) {
    const decoded = sanitizeOriginInput(safeDecodeIterative(seg));
    if (decoded && isSensitiveSerialOrImei(decoded)) {
      return false;
    }
  }

  let queryCount = 0;
  for (const [, val] of parsed.searchParams.entries()) {
    queryCount += 1;
    if (queryCount > MAX_GS1_QUERY_ENTRIES) {
      return false;
    }
    const decoded = sanitizeOriginInput(safeDecodeIterative(val));
    if (decoded && isSensitiveSerialOrImei(decoded)) {
      return false;
    }
  }

  return true;
}

/**
 * Rebuilds a privacy-safe URL before persisting into `localStorage`:
 * - For GS1 Digital Link URLs, keeps ONLY canonical allowlisted AIs (`01`,
 *   `10`, `11`, `17`) on the origin so arbitrary path/query/fragment tokens
 *   are never persisted.
 * - For clean non-GS1 public URLs, keeps `origin + pathname` only (query
 *   string and fragment stripped).
 */
function buildStoredSafeUrl(
  normalizedUrl: string,
  gs1: Gs1DigitalLinkResult | null
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(normalizedUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const cleanObj = new URL(parsed.origin);
  cleanObj.hash = '';

  if (gs1) {
    const pathParts = ['01', encodeURIComponent(gs1.gtin.rawValue)];
    if (gs1.lot) {
      pathParts.push('10', encodeURIComponent(gs1.lot));
    }
    if (gs1.productionDate) {
      pathParts.push('11', encodeURIComponent(gs1.productionDate.raw));
    }
    if (gs1.expiryDate) {
      pathParts.push('17', encodeURIComponent(gs1.expiryDate.raw));
    }
    cleanObj.pathname = `/${pathParts.join('/')}`;
    return cleanObj.toString();
  }

  cleanObj.pathname = parsed.pathname;
  return cleanObj.toString();
}

/**
 * Returns `true` only when a verification result is strictly non-sensitive and
 * safe to save into `localStorage`.
 */
export function isEligibleForOriginHistory(
  result: OriginVerificationResult | null | undefined
): boolean {
  if (!result) return false;

  if (
    result.kind === 'ean13' ||
    result.kind === 'ean8' ||
    result.kind === 'upca'
  ) {
    return !isSensitiveSerialOrImei(result.normalizedCode);
  }

  if (result.kind === 'qr_url') {
    if (!result.safeToInspect || result.hasSuspiciousCredentials) {
      return false;
    }
    if (!isUrlSafeForHistory(result.rawInput)) {
      return false;
    }
    if (!isUrlSafeForHistory(result.normalizedUrl)) {
      return false;
    }
    const gs1 = parseGs1DigitalLink(result.normalizedUrl);
    if (gs1?.hasSerial) {
      return false;
    }
    return true;
  }

  // Strictly reject `imei` and `qr_text` (raw serials, Wi-Fi passwords, vCards, unsafe schemes).
  return false;
}

function truncateLabel(value: string): string {
  const clean = sanitizeOriginInput(value);
  if (clean.length <= MAX_DISPLAY_LABEL_LENGTH) return clean;
  return `${clean.slice(0, MAX_DISPLAY_LABEL_LENGTH - 3)}...`;
}

/**
 * Converts a non-sensitive verification result into a normalized history entry,
 * or returns `null` if the result is sensitive or ineligible.
 */
export function buildOriginHistoryEntry(
  result: OriginVerificationResult | null | undefined,
  nowMs: number = Date.now()
): OriginHistoryEntry | null {
  if (!result || !isEligibleForOriginHistory(result)) return null;
  const safeNow =
    typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0
      ? Math.floor(nowMs)
      : Date.now();

  if (
    result.kind === 'ean13' ||
    result.kind === 'ean8' ||
    result.kind === 'upca'
  ) {
    return {
      code: result.normalizedCode,
      displayLabel: truncateLabel(result.formattedCode),
      kind: result.kind,
      checkedAt: safeNow,
    };
  }

  if (result.kind === 'qr_url') {
    const gs1 = parseGs1DigitalLink(result.normalizedUrl);
    if (gs1) {
      if (gs1.hasSerial) return null;
      const storedUrl = buildStoredSafeUrl(result.normalizedUrl, gs1);
      if (!storedUrl) return null;
      return {
        code: storedUrl,
        displayLabel: truncateLabel(`GS1 ${gs1.gtin.formattedCode}`),
        kind: 'gs1_digital_link',
        checkedAt: safeNow,
      };
    }
    const storedUrl = buildStoredSafeUrl(result.normalizedUrl, null);
    if (!storedUrl) return null;
    return {
      code: storedUrl,
      displayLabel: truncateLabel(result.hostname || storedUrl),
      kind: 'qr_url',
      checkedAt: safeNow,
    };
  }

  return null;
}

/**
 * Reads and re-validates persisted origin verification history entries from
 * `localStorage`, discarding any corrupted or privacy-ineligible records.
 */
export function readOriginHistory(
  storage: OriginHistoryStorageLike | null | undefined = getDefaultStorage()
): readonly OriginHistoryEntry[] {
  if (!storage) return [];

  let raw: string | null = null;
  try {
    raw = storage.getItem(ORIGIN_HISTORY_STORAGE_KEY);
  } catch {
    return [];
  }
  if (!raw || raw.length > MAX_STORED_JSON_LENGTH) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const entries: OriginHistoryEntry[] = [];
  const seen = new Set<string>();

  for (const item of parsed) {
    if (entries.length >= MAX_ORIGIN_HISTORY_ITEMS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const rawCode = typeof record.code === 'string' ? record.code : '';
    const checkedAt =
      typeof record.checkedAt === 'number' &&
      Number.isFinite(record.checkedAt) &&
      record.checkedAt > 0
        ? Math.floor(record.checkedAt)
        : 0;
    if (!rawCode || checkedAt <= 0) continue;

    // Re-verify through the allowlist privacy guard on every read.
    const verified = verifyOriginCode(rawCode);
    const rebuilt = buildOriginHistoryEntry(verified, checkedAt);
    if (!rebuilt || seen.has(rebuilt.code)) continue;
    seen.add(rebuilt.code);
    entries.push(rebuilt);
  }

  return entries;
}

function writeOriginHistory(
  entries: readonly OriginHistoryEntry[],
  storage: OriginHistoryStorageLike | null
): void {
  if (!storage) return;
  try {
    storage.setItem(ORIGIN_HISTORY_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage quota or private-browsing SecurityError.
  }
}

/**
 * Records a non-sensitive verification result at the top of local history (max
 * 8 entries, deduplicated). Sensitive items (IMEI, raw serials, GS1 AI `21`
 * URLs) are strictly ignored without modifying `localStorage`.
 */
export function recordOriginHistory(
  result: OriginVerificationResult | null | undefined,
  storage: OriginHistoryStorageLike | null | undefined = getDefaultStorage(),
  nowMs: number = Date.now()
): readonly OriginHistoryEntry[] {
  const existing = readOriginHistory(storage);
  const nextEntry = buildOriginHistoryEntry(result, nowMs);
  if (!nextEntry) {
    return existing;
  }

  const merged = [
    nextEntry,
    ...existing.filter((item) => item.code !== nextEntry.code),
  ].slice(0, MAX_ORIGIN_HISTORY_ITEMS);

  writeOriginHistory(merged, storage ?? null);
  return merged;
}

/**
 * Clears all locally persisted origin verification history.
 */
export function clearOriginHistory(
  storage: OriginHistoryStorageLike | null | undefined = getDefaultStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(ORIGIN_HISTORY_STORAGE_KEY);
  } catch {
    // Ignore restricted storage environments.
  }
}
