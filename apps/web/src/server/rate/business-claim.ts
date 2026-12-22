import { cache } from 'react';
import { getRateClient } from '@/lib/rate-api';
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

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface BusinessSubscriptionRow {
  readonly status?: string | null;
  readonly plan_tier?: string | null;
  readonly updated_at?: string | null;
}

async function _readMerchantBusinessClaim(
  cleanId: string
): Promise<MerchantBusinessClaimStatus | null> {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL && !process.env.SUPABASE_URL) {
    return null;
  }
  const client = getRateClient() as unknown as {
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
            limit: (n: number) => Promise<{
              data: readonly BusinessSubscriptionRow[] | null;
              error: unknown;
            }>;
          };
        };
      };
    };
  };
  const { data, error } = await client
    .from('business_subscriptions')
    .select('status, plan_tier, updated_at')
    .eq('merchant_id', cleanId)
    .in('status', ['active', 'verified', 'trialing'])
    .limit(1);
  if (error) {
    // Throw on transient DB/network errors so withRateDataCache does not
    // negative-cache the Data Cache entry; the outer caller still fails open.
    throw error;
  }
  if (!Array.isArray(data) || data.length === 0) {
    return null;
  }
  const row = data[0];
  return {
    claimed: true,
    tier: typeof row?.plan_tier === 'string' ? row.plan_tier : null,
    updatedAt: typeof row?.updated_at === 'string' ? row.updated_at : null,
  };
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
