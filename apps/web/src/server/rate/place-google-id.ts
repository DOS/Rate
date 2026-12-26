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
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsError,
  sanitizeInlineText,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import { getRateClient } from '@/lib/rate-api';
import { createLogger } from '@/lib/logger';
import { sanitizeGooglePlaceId } from '@/lib/place-photo-bridge';

const log = createLogger('place-google-id');
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSTGREST_STATUS_STR_RE = /^(?:0|[1-5]\d{2})$/;

type SafeOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function safeIsAccessiblePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function safeReadOwnProp(
  obj: Record<string, unknown>,
  key: string
): SafeOwnPropRead {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? obj[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parsePostgrestStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || Object.is(raw, -0)) {
      return { ok: false, status: null };
    }
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > 16 ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false, status: null };
    }
    const trimmed = raw.trim();
    if (!POSTGREST_STATUS_STR_RE.test(trimmed)) {
      return { ok: false, status: null };
    }
    return { ok: true, status: Number(trimmed) };
  }
  return { ok: false, status: null };
}

function isValidPostgrestDataStatus(status: number | null): boolean {
  if (status === null) return true;
  return status >= 200 && status <= 299 && status !== 204 && status !== 205;
}

function sanitizeErrorMessage(raw: unknown): string {
  if (typeof raw === 'string') {
    return sanitizeInlineText(raw, 200, true) || 'unknown';
  }
  if (safeIsError(raw)) {
    try {
      return sanitizeInlineText(raw.message, 200, true) || 'unknown';
    } catch {
      return 'unknown';
    }
  }
  if (safeIsAccessiblePlainRecord(raw)) {
    const msgProp = safeReadOwnProp(raw, 'message');
    if (msgProp.ok && msgProp.present && typeof msgProp.value === 'string') {
      return sanitizeInlineText(msgProp.value, 200, true) || 'unknown';
    }
  }
  return 'unknown';
}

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
          status?: number | string | null;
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
    const rawResponse: unknown = await client
      .from('place_details')
      .select('google_place_id')
      .eq('master_id', masterId)
      .maybeSingle();

    if (!safeIsAccessiblePlainRecord(rawResponse)) {
      log.warn('google place id read returned malformed envelope');
      return null;
    }

    const statusProp = safeReadOwnProp(rawResponse, 'status');
    const errorProp = safeReadOwnProp(rawResponse, 'error');
    const dataProp = safeReadOwnProp(rawResponse, 'data');
    if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
      log.warn('google place id read returned unreadable envelope');
      return null;
    }

    if (!dataProp.present && !errorProp.present) {
      log.warn('google place id read returned empty envelope');
      return null;
    }

    const parsedStatus = parsePostgrestStatus(
      statusProp.present ? statusProp.value : undefined
    );
    if (!parsedStatus.ok || !isValidPostgrestDataStatus(parsedStatus.status)) {
      log.warn('google place id read returned failure status', {
        status: parsedStatus.ok ? parsedStatus.status : 'invalid',
      });
      return null;
    }

    const rawError = errorProp.present ? errorProp.value : null;
    if (rawError !== null && rawError !== undefined) {
      log.warn('google place id read failed', {
        message: sanitizeErrorMessage(rawError),
        status: parsedStatus.status,
      });
      return null;
    }

    if (!dataProp.present) {
      log.warn('google place id read missing data property');
      return null;
    }

    if (dataProp.value === null) {
      return null;
    }

    if (!safeIsAccessiblePlainRecord(dataProp.value)) {
      log.warn('google place id read returned malformed row');
      return null;
    }

    const placeIdProp = safeReadOwnProp(dataProp.value, 'google_place_id');
    if (!placeIdProp.ok) {
      log.warn('google place id row property unreadable');
      return null;
    }
    if (!placeIdProp.present) {
      return null;
    }

    return sanitizeGooglePlaceId(placeIdProp.value);
  } catch (err) {
    log.warn('google place id read threw', {
      message: sanitizeErrorMessage(err),
    });
    return null;
  }
}

/** One read per request for the page and its metadata. */
export const getCachedPlaceGooglePlaceId = cache((masterId: string) =>
  getPlaceGooglePlaceId(masterId)
);
