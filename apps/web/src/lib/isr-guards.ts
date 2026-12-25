import { RateDataUnavailableError } from '@/lib/rate-api';

const PHASE_PRODUCTION_BUILD = 'phase-production-build';

function safeOwnProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function safeErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  try {
    if (error instanceof Error) {
      return typeof error.message === 'string' ? error.message : '';
    }
  } catch {
    return '';
  }
  const ownMsg = safeOwnProp(error, 'message');
  if (typeof ownMsg === 'string') return ownMsg;
  try {
    return String(error);
  } catch {
    return 'unknown error';
  }
}

/**
 * Returns true while Next.js is executing static production build prerendering.
 */
export function isBuildPhase(): boolean {
  return process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD;
}

/**
 * Returns true when both Supabase URL and anon key are configured in the
 * runtime environment.
 */
export function isSupabaseEnvConfigured(): boolean {
  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim();
  const anonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
    process.env.SUPABASE_ANON_KEY?.trim();
  return Boolean(url && anonKey);
}

/**
 * Returns true when rendering during `next build` or in an environment without
 * Supabase credentials (e.g. unconfigured Preview deploys or offline tests).
 */
export function isBuildOrUnconfiguredRateEnv(): boolean {
  return isBuildPhase() || !isSupabaseEnvConfigured();
}

/**
 * Type guard for `RateDataUnavailableError` that also survives cross-realm or
 * mocked module boundaries.
 */
export function isRateDataUnavailableError(
  error: unknown
): error is RateDataUnavailableError {
  try {
    if (error instanceof RateDataUnavailableError) return true;
  } catch {
    return false;
  }
  if (error && typeof error === 'object') {
    try {
      return (error as { name?: unknown }).name === 'RateDataUnavailableError';
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Distinguishes pre-rollout missing-table schema errors (`PGRST205`, `42P01`,
 * HTTP 404 without a non-missing error code) from transient runtime DB outages
 * (`PGRST002` 503 schema-cache failures, `57014` statement timeouts, `26000`
 * prepared-statement errors, HTTP 5xx, network failures).
 */
export function isMissingSchemaTableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rawCode = safeOwnProp(error, 'code');
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  if (code === 'PGRST205' || code === '42P01' || code === '404') {
    return true;
  }
  // Any other explicit Postgres/PostgREST error code (e.g. PGRST002 503 outage,
  // 26000 prepared statement missing, 42703 column drift, 57014 timeout) is a
  // runtime failure, not a pre-rollout missing table.
  if (code) {
    return false;
  }
  const rawStatus = safeOwnProp(error, 'status');
  const status = typeof rawStatus === 'number' ? rawStatus : 0;
  if (status === 404) return true;
  if (status >= 500) return false;
  const message = safeErrorMessage(error).toLowerCase();
  return (
    message.includes('could not find the table') ||
    ((message.includes('relation') || message.includes('table')) &&
      message.includes('does not exist'))
  );
}

/**
 * Returns true when an error during ISR revalidation must propagate (fail
 * closed) so Next.js/Vercel retains the last known-good cached snapshot instead
 * of caching a degraded fallback.
 *
 * Build-time prerenders always fail open. Unconfigured environments fail open
 * unless an explicit `RateDataUnavailableError` was raised.
 */
export function shouldRethrowRuntimeRateDataError(error: unknown): boolean {
  if (isBuildPhase()) return false;
  if (isRateDataUnavailableError(error)) return true;
  return isSupabaseEnvConfigured();
}

/**
 * Preserves an existing `RateDataUnavailableError` or wraps a runtime error in
 * `RateDataUnavailableError` with a bounded label.
 */
export function toRuntimeRateDataUnavailableError(
  label: string,
  error: unknown
): RateDataUnavailableError {
  if (isRateDataUnavailableError(error)) {
    return error;
  }
  return new RateDataUnavailableError(label, {
    message: safeErrorMessage(error),
  });
}

/**
 * Handles `getCachedRatePlatformStats()` rejections on ISR pages:
 * - Fail open during `next build` or in unconfigured Preview/test environments.
 * - Rethrow `RateDataUnavailableError` on runtime DB outages so Next.js ISR
 *   retains the previous healthy page instead of caching zero-count fallbacks.
 */
export function handleIsrPlatformStatsError<T>(
  label: string,
  error: unknown,
  fallback: T
): T {
  if (shouldRethrowRuntimeRateDataError(error)) {
    throw toRuntimeRateDataUnavailableError(label, error);
  }
  return fallback;
}
