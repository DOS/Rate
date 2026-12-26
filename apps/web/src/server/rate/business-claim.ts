import { cache } from 'react';
import { isPlainRecord, safeIsArray } from '@/lib/client-guards';
import { getRateClient, RateDataUnavailableError } from '@/lib/rate-api';
import {
  RATE_CACHE_TAGS,
  merchantCacheTag,
  withRateDataCache,
} from './cache-tags';

export interface MerchantBusinessClaimStatus {
  readonly claimed: boolean;
  readonly tier: string | null;
  readonly updatedAt: string | null;
}

export interface MerchantBusinessClaimDeps {
  readonly client?: unknown;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeReadOwnEnvelopeProp(
  record: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (!isPlainRecord(record)) {
    return { ok: false };
  }
  try {
    const present = Object.prototype.hasOwnProperty.call(record, key);
    return {
      ok: true,
      present,
      value: present ? record[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parseEnvelopeHttpStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{3}$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (parsed >= 100 && parsed < 600) {
        return { ok: true, status: parsed };
      }
    }
    return { ok: false, status: null };
  }
  return { ok: false, status: null };
}

export async function readMerchantBusinessClaimUncached(
  cleanId: string,
  deps?: MerchantBusinessClaimDeps
): Promise<MerchantBusinessClaimStatus | null> {
  const depsClientProp = isPlainRecord(deps)
    ? safeReadOwnEnvelopeProp(deps, 'client')
    : null;
  const injectedClient =
    depsClientProp && depsClientProp.ok && depsClientProp.present
      ? depsClientProp.value
      : undefined;
  if (
    !injectedClient &&
    !process.env.NEXT_PUBLIC_SUPABASE_URL &&
    !process.env.SUPABASE_URL
  ) {
    return null;
  }
  const client = (injectedClient ?? getRateClient()) as unknown as {
    from: (table: string) => {
      select: (cols: string) => {
        eq: (
          col: string,
          val: string
        ) => {
          in: (
            col: string,
            vals: readonly string[]
          ) => {
            limit: (n: number) => Promise<unknown>;
          };
        };
      };
    };
  };
  const rawRes = await client
    .from('business_subscriptions')
    .select('status, plan_tier, updated_at')
    .eq('merchant_id', cleanId)
    .in('status', ['active', 'verified', 'trialing'])
    .limit(1);
  if (!isPlainRecord(rawRes)) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Malformed database response envelope',
    });
  }
  const statusProp = safeReadOwnEnvelopeProp(rawRes, 'status');
  const errorProp = safeReadOwnEnvelopeProp(rawRes, 'error');
  const dataProp = safeReadOwnEnvelopeProp(rawRes, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Unreadable database response envelope',
    });
  }
  if (!dataProp.present && !errorProp.present) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Empty database response envelope',
    });
  }
  const rawError = errorProp.present ? errorProp.value : null;
  const rawStatus = statusProp.present ? statusProp.value : undefined;
  if (rawStatus === 0) {
    throw new RateDataUnavailableError(
      'business_subscriptions',
      rawError !== null && rawError !== undefined
        ? (rawError as { message?: string })
        : { message: 'PostgREST transport failure (HTTP 0).' }
    );
  }
  const parsedStatus = parseEnvelopeHttpStatus(rawStatus);
  if (!parsedStatus.ok) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Invalid database HTTP status',
    });
  }
  const status = parsedStatus.status;
  if (status === 204 || (status !== null && status >= 500)) {
    throw new RateDataUnavailableError(
      'business_subscriptions',
      rawError !== null && rawError !== undefined
        ? (rawError as { message?: string })
        : { message: `HTTP ${status}` }
    );
  }
  if (rawError !== null && rawError !== undefined) {
    // Throw on transient DB/network errors so withRateDataCache does not
    // negative-cache the Data Cache entry; the outer caller still fails open.
    throw new RateDataUnavailableError(
      'business_subscriptions',
      rawError as { message?: string } | null
    );
  }
  if (status !== null && status >= 400) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: `HTTP ${status}`,
    });
  }
  const data = dataProp.present ? dataProp.value : undefined;
  if (!safeIsArray(data)) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Malformed database response data',
    });
  }
  let rowCount = 0;
  try {
    rowCount = data.length;
  } catch {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Unreadable database response data',
    });
  }
  if (rowCount === 0) {
    return null;
  }
  let row: unknown;
  try {
    row = Object.prototype.hasOwnProperty.call(data, 0) ? data[0] : undefined;
  } catch {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Malformed database response row',
    });
  }
  if (!isPlainRecord(row)) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Malformed database response row',
    });
  }
  const planTierProp = safeReadOwnEnvelopeProp(row, 'plan_tier');
  const updatedAtProp = safeReadOwnEnvelopeProp(row, 'updated_at');
  const planTier =
    planTierProp.ok && planTierProp.present ? planTierProp.value : undefined;
  const updatedAt =
    updatedAtProp.ok && updatedAtProp.present ? updatedAtProp.value : undefined;
  return {
    claimed: true,
    tier: typeof planTier === 'string' ? planTier : null,
    updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
  };
}

async function _readMerchantBusinessClaim(
  cleanId: string
): Promise<MerchantBusinessClaimStatus | null> {
  return readMerchantBusinessClaimUncached(cleanId);
}

const _getCachedBusinessClaimById = cache(async (cleanId: string) =>
  withRateDataCache(
    _readMerchantBusinessClaim,
    ['rate-merchant-business-claim', cleanId],
    {
      revalidate: 1800,
      tags: [RATE_CACHE_TAGS.MERCHANTS, merchantCacheTag(cleanId)],
    }
  )(cleanId)
);

/**
 * Queries `rate.business_subscriptions` fail-open and cached (`revalidate: 1800`)
 * for verified business claim status on `/merchants/[id]` (DOS/Rate#3466).
 */
export async function getMerchantBusinessClaimStatus(
  merchantId: string
): Promise<MerchantBusinessClaimStatus | null> {
  const cleanId = typeof merchantId === 'string' ? merchantId.trim() : '';
  if (!UUID_RE.test(cleanId)) return null;
  try {
    return await _getCachedBusinessClaimById(cleanId);
  } catch {
    return null;
  }
}
