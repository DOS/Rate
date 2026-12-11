/**
 * Reads `rate.place_details.google_place_id` for the Google photo bridge (DOS/Rate#3575).
 *
 * The column is added by a DOS-Me migration, separately from this code. It is read on its own, not as
 * part of `PLACE_DETAIL_SELECT`, so a database without the column (a preview before the migration, a
 * rollback) costs the bridge only, never the place page: any error answers null and the page keeps its
 * logo or icon.
 */
import './server-only';
import { cache } from 'react';
import { getRateClient } from '@/lib/rate-api';
import { createLogger } from '@/lib/logger';
import { sanitizeGooglePlaceId } from '@/lib/place-photo-bridge';

const log = createLogger('place-google-id');
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PlaceGoogleIdClient {
  from(table: 'place_details'): {
    select(columns: 'google_place_id'): {
      eq(
        column: 'master_id',
        value: string
      ): {
        maybeSingle(): PromiseLike<{
          data: { google_place_id?: unknown } | null;
          error: { message?: string } | null;
        }>;
      };
    };
  };
}

export async function getPlaceGooglePlaceId(
  masterId: string,
  options?: { client?: PlaceGoogleIdClient }
): Promise<string | null> {
  if (typeof masterId !== 'string' || !UUID_RE.test(masterId)) return null;
  try {
    const client =
      options?.client ?? (getRateClient() as unknown as PlaceGoogleIdClient);
    const { data, error } = await client
      .from('place_details')
      .select('google_place_id')
      .eq('master_id', masterId)
      .maybeSingle();
    if (error) {
      log.warn('google place id read failed', { message: error.message });
      return null;
    }
    return sanitizeGooglePlaceId(data?.google_place_id);
  } catch (err) {
    log.warn('google place id read threw', {
      message: err instanceof Error ? err.message : 'unknown',
    });
    return null;
  }
}

/** One read per request for the page and its metadata. */
export const getCachedPlaceGooglePlaceId = cache((masterId: string) =>
  getPlaceGooglePlaceId(masterId)
);
