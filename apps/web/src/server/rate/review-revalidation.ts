import 'server-only';
import { revalidateTag } from 'next/cache';
import {
  isItemRelationsMissingSchemaError,
  sanitizeRelationUuid,
} from '@/lib/item-relations';
import { BoundedSlidingWindowRateLimiter } from './api-handler';
import { masterReviewsCacheTag, productCacheTag } from './cache-tags';
import type { AuthenticatedRateRequest } from './request-auth';

// Cache flushes per reviewer (DOS/Rate#1962): an accepted review revalidates
// its product's review caches and page, at most this often per account on one
// instance (the same limit as a vote, DOS/Rate#1306). Reviews past it still
// count; the caches catch up at their own revalidate interval.
const reviewSubmissionRevalidationLimiter = new BoundedSlidingWindowRateLimiter(
  {
    windowMs: 60_000,
    maxRequests: 6,
    maxBuckets: 5_000,
  }
);

/**
 * The cache tags of one product (variant master) and/or its parent Item a new,
 * edited, or deleted review changes: its reviews and review summary, and its
 * page(s). Supports item-direct community reviews (`product_id IS NULL,
 * item_id = item.id`) where only `itemId` may be returned by the RPC (#2082).
 */
export async function masterReviewCacheTags(
  rateClient: AuthenticatedRateRequest['rateClient'],
  masterProductId: string | null | undefined,
  itemId?: string | null
): Promise<string[]> {
  const cleanMasterId = sanitizeRelationUuid(masterProductId);
  let resolvedItemId = sanitizeRelationUuid(itemId);
  const tags = new Set<string>();
  if (cleanMasterId) {
    tags.add(masterReviewsCacheTag(cleanMasterId));
  }
  try {
    if (cleanMasterId) {
      const { data: master, error: masterErr } = await rateClient
        .from('master_products')
        .select('slug, item_id')
        .eq('id', cleanMasterId)
        .maybeSingle();
      if (masterErr && isItemRelationsMissingSchemaError(masterErr)) {
        const { data: fallbackMaster } = await rateClient
          .from('master_products')
          .select('slug')
          .eq('id', cleanMasterId)
          .maybeSingle();
        if (fallbackMaster?.slug)
          tags.add(productCacheTag(fallbackMaster.slug));
      } else if (master) {
        if (master.slug) tags.add(productCacheTag(master.slug));
        if (!resolvedItemId && master.item_id) {
          resolvedItemId = sanitizeRelationUuid(master.item_id);
        }
      }
    }

    if (resolvedItemId) {
      const untypedClient = rateClient as unknown as {
        from: (t: string) => {
          select: (c: string) => {
            eq: (
              col: string,
              val: string
            ) => {
              maybeSingle: () => PromiseLike<{
                data: { slug?: string | null } | null;
                error: { code?: string; message: string } | null;
              }>;
              then: PromiseLike<{
                data: Array<{
                  id?: string | null;
                  slug?: string | null;
                }> | null;
                error: { code?: string; message: string } | null;
              }>['then'];
            };
          };
        };
      };

      const { data: itemRow, error: itemErr } = await untypedClient
        .from('items')
        .select('slug')
        .eq('id', resolvedItemId)
        .maybeSingle();
      if (!itemErr && itemRow?.slug) {
        tags.add(productCacheTag(itemRow.slug));
      }

      const { data: siblingMasters, error: siblingErr } = await untypedClient
        .from('master_products')
        .select('id, slug')
        .eq('item_id', resolvedItemId);
      if (!siblingErr && Array.isArray(siblingMasters)) {
        for (const row of siblingMasters) {
          const siblingId = sanitizeRelationUuid(row?.id);
          if (siblingId) tags.add(masterReviewsCacheTag(siblingId));
          if (typeof row?.slug === 'string' && row.slug.trim()) {
            tags.add(productCacheTag(row.slug));
          }
        }
      }
    }
  } catch {
    // Keep any resolved tags; the product page revalidates on its own.
  }
  return [...tags];
}

/**
 * Flushes this product's (and parent item's) review caches and page after an
 * accepted review mutation (DOS/Rate#1962, #2082), not the site-wide REVIEWS /
 * PRODUCTS / STATS tags: any signed-in account could otherwise keep the whole
 * catalogue's cache cold. Global lists and stats catch up on their own
 * interval, as after a vote. Returns the tags flushed (none when the reviewer
 * is past the flush limit).
 */
export async function revalidateSubmittedReview(
  rateClient: AuthenticatedRateRequest['rateClient'],
  userId: string,
  masterProductId: string | null | undefined,
  revalidate: (tag: string, profile: 'max') => void = revalidateTag,
  itemId?: string | null
): Promise<string[]> {
  if (!reviewSubmissionRevalidationLimiter.allow(userId)) return [];
  const tags = await masterReviewCacheTags(rateClient, masterProductId, itemId);
  for (const tag of tags) {
    try {
      revalidate(tag, 'max');
    } catch {
      // Ignore revalidateTag errors outside Next.js request context
    }
  }
  return tags;
}
