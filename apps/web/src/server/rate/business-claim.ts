import { cache } from 'react';
import { isPlainRecord } from '@/lib/client-guards';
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

export async function readMerchantBusinessClaimUncached(
  cleanId: string,
  deps?: MerchantBusinessClaimDeps
): Promise<MerchantBusinessClaimStatus | null> {
  const injectedClient =
    isPlainRecord(deps) && Object.hasOwn(deps, 'client')
      ? deps.client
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
  const error = Object.hasOwn(rawRes, 'error') ? rawRes.error : undefined;
  const rawStatus = Object.hasOwn(rawRes, 'status') ? rawRes.status : undefined;
  const status =
    typeof rawStatus === 'number' && Number.isFinite(rawStatus)
      ? rawStatus
      : undefined;
  if (error) {
    // Throw on transient DB/network errors so withRateDataCache does not
    // negative-cache the Data Cache entry; the outer caller still fails open.
    throw error;
  }
  if (status !== undefined && status >= 500) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: `HTTP ${status}`,
    });
  }
  const data = Object.hasOwn(rawRes, 'data') ? rawRes.data : undefined;
  if (!Array.isArray(data)) {
    throw new RateDataUnavailableError('business_subscriptions', {
      message: 'Malformed database response data',
    });
  }
  if (data.length === 0) {
    return null;
  }
  const row = data[0];
  if (!isPlainRecord(row)) {
    return null;
  }
  const planTier = Object.hasOwn(row, 'plan_tier') ? row.plan_tier : undefined;
  const updatedAt = Object.hasOwn(row, 'updated_at')
    ? row.updated_at
    : undefined;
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
