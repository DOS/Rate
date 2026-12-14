'use client';

import { useEffect, useMemo, useState } from 'react';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  buildRadarIndex,
  unwrapRadarPayload,
  type CrossPlatformDealRadarResponse,
  type RadarIndex,
} from '@/lib/deal-radar-client';

const RADAR_ENDPOINT = '/api/v1/rate/deals?category=all&limit=50';
let radarRequest: Promise<CrossPlatformDealRadarResponse | null> | null = null;

function safeIsResponseOk(res: unknown): boolean {
  if (!res || typeof res !== 'object') return false;
  try {
    return (res as Response).ok === true;
  } catch {
    return false;
  }
}

function safeReadJson(res: unknown): Promise<unknown> {
  if (!res || typeof res !== 'object') return Promise.resolve(null);
  try {
    const jsonFn = (res as Response).json;
    if (typeof jsonFn !== 'function') return Promise.resolve(null);
    return Promise.resolve(jsonFn.call(res));
  } catch {
    return Promise.resolve(null);
  }
}

function safeCancelBody(res: Response): void {
  if (!res || typeof res !== 'object') return;
  try {
    cancelUnreadResponseBody(res);
  } catch {
    // Ignore body cancellation errors on malformed responses
  }
}

function normalizeInitialPayload(
  initial: unknown
): CrossPlatformDealRadarResponse | null {
  if (initial == null) return null;
  try {
    return unwrapRadarPayload(initial);
  } catch {
    return null;
  }
}

/** One network request per page load, shared by every client consumer. */
export function fetchDealRadar(): Promise<CrossPlatformDealRadarResponse | null> {
  if (typeof fetch !== 'function') {
    return Promise.resolve(null);
  }
  if (!radarRequest) {
    radarRequest = Promise.resolve()
      // Skip browser HTTP disk cache so full-page navigations never trigger
      // detached Chromium stale-while-revalidate background requests on
      // `s-maxage` responses; in-memory `radarRequest` deduplicates within a
      // page load and Vercel Edge still serves cached responses.
      .then(() =>
        fetch(RADAR_ENDPOINT, { redirect: 'error', cache: 'no-store' })
      )
      .then((res) => {
        if (!safeIsResponseOk(res)) {
          safeCancelBody(res);
          return null;
        }
        return safeReadJson(res);
      })
      .then((json) => unwrapRadarPayload(json))
      .catch(() => null)
      .then((payload) => {
        if (!payload) radarRequest = null;
        return payload;
      });
  }
  return radarRequest;
}

/**
 * Client hook returning the raw radar payload (null until loaded).
 * Pass `initial` when the server already resolved the payload.
 */
export function useDealRadarPayload(
  initial?: CrossPlatformDealRadarResponse | null
): CrossPlatformDealRadarResponse | null {
  const safeInitial = useMemo(
    () => normalizeInitialPayload(initial),
    [initial]
  );
  const [payload, setPayload] = useState<CrossPlatformDealRadarResponse | null>(
    safeInitial
  );
  useEffect(() => {
    if (safeInitial) {
      setPayload(safeInitial);
      return;
    }
    let active = true;
    void fetchDealRadar().then((p) => {
      if (active && p) setPayload(p);
    });
    return () => {
      active = false;
    };
  }, [safeInitial]);
  return payload;
}

/** Client hook returning the shared slug -> signal index. */
export function useDealRadarIndex(
  initial?: CrossPlatformDealRadarResponse | null
): RadarIndex {
  const payload = useDealRadarPayload(initial);
  return useMemo(() => {
    try {
      return buildRadarIndex(payload);
    } catch {
      return new Map();
    }
  }, [payload]);
}
