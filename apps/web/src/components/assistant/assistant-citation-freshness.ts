import { formatDate } from '@/lib/locale-format';

export type AssistantFreshnessLocale = 'vi' | 'en' | 'cs';

export interface AssistantCitationFreshnessBadge {
  readonly iso: string;
  readonly label: string;
  readonly ariaLabel: string;
}

const MAX_OBSERVED_AT_CHARS = 64;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const STRICT_ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):?(\d{2}))$/i;

const MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1);
const MAX_VALID_EPOCH_MS = Date.UTC(2100, 0, 1);
const MAX_CLOCK_SKEW_FUTURE_MS = 5 * 60 * 1_000;
const TWO_MINUTES_MS = 2 * 60 * 1_000;
const ONE_HOUR_MS = 60 * 60 * 1_000;
const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
const SEVEN_DAYS_MS = 7 * ONE_DAY_MS;

function daysInMonthUtc(year: number, month: number): number {
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

export function normalizeAssistantFreshnessLocale(
  locale: unknown
): AssistantFreshnessLocale {
  if (typeof locale !== 'string') return 'vi';
  const base = locale.trim().toLowerCase().split(/[-_]/, 1)[0];
  if (base === 'en' || base === 'cs' || base === 'vi') return base;
  return 'vi';
}

/**
 * Strictly validates an ISO-8601 date-time string with an explicit timezone
 * (`Z` or `+/-HH:MM`) and real calendar bounds, returning canonical UTC ISO
 * output or `null` when missing, `'unknown'`, malformed, or out of range.
 * Never fabricates a timestamp.
 */
export function parseVerifiedObservedAtIso(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_OBSERVED_AT_CHARS ||
    CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'unknown' || lower === 'null' || lower === 'n/a') {
    return null;
  }

  const match = STRICT_ISO_DATETIME_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const fracRaw = match[7] ?? '';
  const tzToken = match[8] ?? 'Z';
  const tzSign = match[9];
  const tzHours = match[10] ? Number(match[10]) : 0;
  const tzMinutes = match[11] ? Number(match[11]) : 0;

  if (
    !Number.isInteger(year) ||
    year < 2020 ||
    year > 2100 ||
    !Number.isInteger(month) ||
    month < 1 ||
    month > 12 ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > daysInMonthUtc(year, month) ||
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59 ||
    !Number.isInteger(second) ||
    second < 0 ||
    second > 59 ||
    tzHours < 0 ||
    tzHours > 23 ||
    tzMinutes < 0 ||
    tzMinutes > 59
  ) {
    return null;
  }

  const millis = fracRaw ? Number(fracRaw.slice(0, 3).padEnd(3, '0')) : 0;
  let offsetMs = 0;
  if (tzToken.toUpperCase() !== 'Z') {
    const absOffsetMs = (tzHours * 60 + tzMinutes) * 60 * 1_000;
    offsetMs = tzSign === '-' ? -absOffsetMs : absOffsetMs;
  }

  const epochMs =
    Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMs;
  if (
    !Number.isFinite(epochMs) ||
    epochMs < MIN_VALID_EPOCH_MS ||
    epochMs > MAX_VALID_EPOCH_MS
  ) {
    return null;
  }

  return new Date(epochMs).toISOString();
}

/**
 * Formats a verified `observed_at` ISO timestamp into a subtle, accessible
 * localized freshness badge (`vi`, `en`, `cs`) for Ask Rate AI citation cards.
 * Returns `null` when `observedAt` is missing, `'unknown'`, invalid, or more
 * than 5 minutes in the future relative to `nowMs`.
 */
export function formatCitationFreshnessBadge(
  observedAt: unknown,
  locale: unknown,
  nowMs?: number
): AssistantCitationFreshnessBadge | null {
  const iso = parseVerifiedObservedAtIso(observedAt);
  if (!iso) return null;

  const lang = normalizeAssistantFreshnessLocale(locale);
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) return null;

  const effectiveNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const diffMs = effectiveNowMs - parsedMs;
  if (diffMs < -MAX_CLOCK_SKEW_FUTURE_MS) return null;
  const dateStr = formatDate(iso, lang);

  if (diffMs >= -MAX_CLOCK_SKEW_FUTURE_MS && diffMs < TWO_MINUTES_MS) {
    const label =
      lang === 'en'
        ? 'Price checked just now'
        : lang === 'cs'
          ? 'Cena ověřena právě teď'
          : 'Giá kiểm tra vừa xong';
    return {
      iso,
      label,
      ariaLabel: `${label} (${dateStr})`,
    };
  }

  if (diffMs >= TWO_MINUTES_MS && diffMs < ONE_HOUR_MS) {
    const mins = Math.max(1, Math.floor(diffMs / 60_000));
    const label =
      lang === 'en'
        ? `Price checked ${mins}m ago`
        : lang === 'cs'
          ? `Cena ověřena před ${mins} min`
          : `Giá kiểm tra ${mins} phút trước`;
    return {
      iso,
      label,
      ariaLabel: `${label} (${dateStr})`,
    };
  }

  if (diffMs >= ONE_HOUR_MS && diffMs < ONE_DAY_MS) {
    const hours = Math.max(1, Math.floor(diffMs / ONE_HOUR_MS));
    const label =
      lang === 'en'
        ? `Price checked ${hours}h ago`
        : lang === 'cs'
          ? `Cena ověřena před ${hours} h`
          : `Giá kiểm tra ${hours} giờ trước`;
    return {
      iso,
      label,
      ariaLabel: `${label} (${dateStr})`,
    };
  }

  if (diffMs >= ONE_DAY_MS && diffMs < SEVEN_DAYS_MS) {
    const days = Math.max(1, Math.floor(diffMs / ONE_DAY_MS));
    const label =
      lang === 'en'
        ? `Price checked ${days}d ago`
        : lang === 'cs'
          ? `Cena ověřena před ${days} d`
          : `Giá kiểm tra ${days} ngày trước`;
    return {
      iso,
      label,
      ariaLabel: `${label} (${dateStr})`,
    };
  }

  const label =
    lang === 'en'
      ? `Price checked ${dateStr}`
      : lang === 'cs'
        ? `Cena ověřena ${dateStr}`
        : `Giá kiểm tra ${dateStr}`;
  return {
    iso,
    label,
    ariaLabel: label,
  };
}
