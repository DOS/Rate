'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  MAX_EXTERNAL_HTTP_URL_CODE_POINTS,
  isPlainRecord,
  readSafeOwnProp,
  safeExternalHttpUrl,
  sanitizeInlineText,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import { REVIEW_IMAGES_MAX } from '@/lib/review-constants';
import type { PlacePhotoItem } from '@/lib/place-photo-urls';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

const MAX_UPLOAD_BYTES = 5_242_880;
const ACCEPTED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const REPORT_REASONS = [
  'inappropriate',
  'wrong_place',
  'copyright',
  'privacy',
  'spam',
] as const;
type ReportReason = (typeof REPORT_REASONS)[number];

const CLAIM_METHODS = ['domain_email', 'dns_txt', 'manual_docs'] as const;
type ClaimMethod = (typeof CLAIM_METHODS)[number];

export interface PlaceClaimSummary {
  readonly id: string;
  readonly business_email: string | null;
  readonly verification_method: string;
  readonly status: 'pending' | 'verified' | 'rejected' | 'revoked';
  readonly created_at: string;
}

export interface PlaceClaimState {
  readonly has_verified_owner: boolean;
  readonly is_verified_owner: boolean;
  readonly website_host: string | null;
  readonly my_claim: PlaceClaimSummary | null;
}

export const MAX_PLACE_PHOTO_SERVER_ERROR_LENGTH = 240;
export const MAX_PLACE_CLAIM_DNS_TXT_LENGTH = 512;
export const MAX_PLACE_PHOTO_JSON_BYTES = 524_288;
export const MAX_PLACE_PHOTOS = 200;

const MAX_PLACE_PHOTO_CONTENT_TYPE_LENGTH = 512;
const ABORTED_PLACE_PHOTO_READ = Symbol('aborted_place_photo_read');
const PLACE_PHOTO_TEXT_ENCODER = new TextEncoder();

function noopPlacePhoto(): void {}

function hasOwnProtoKey(value: object): boolean {
  try {
    return Object.hasOwn(value, '__proto__');
  } catch {
    return true;
  }
}

const VALID_CLAIM_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'verified',
  'rejected',
  'revoked',
]);

export type PlacePhotoFetchResponseLike = Pick<
  Response,
  'ok' | 'status' | 'json'
> & {
  readonly headers?: Pick<Headers, 'get'> | null;
  readonly body?: {
    readonly cancel?: () => unknown;
    readonly getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
  } | null;
  readonly text?: () => Promise<string>;
};

function hasNonJsonContentType(res: PlacePhotoFetchResponseLike): boolean {
  let contentType: string | null | undefined;
  try {
    contentType = res.headers?.get?.('content-type');
  } catch {
    return true;
  }
  if (contentType === null || contentType === undefined) {
    return false;
  }
  if (typeof contentType !== 'string') {
    return true;
  }
  const trimmed = contentType.trim();
  if (trimmed === '') {
    return false;
  }
  if (
    trimmed.length > MAX_PLACE_PHOTO_CONTENT_TYPE_LENGTH ||
    trimmed.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed)
  ) {
    return true;
  }
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return !/^(?:application|text)\/(?:[a-z0-9.+-]+\+)?json$/i.test(mediaType);
}

function hasOversizedContentLength(
  res: PlacePhotoFetchResponseLike,
  maxBytes: number
): boolean {
  let rawContentLength: string | null | undefined;
  try {
    rawContentLength = res.headers?.get?.('content-length');
  } catch {
    return true;
  }
  if (rawContentLength === null || rawContentLength === undefined) {
    return false;
  }
  if (typeof rawContentLength !== 'string') {
    return true;
  }
  const trimmed = rawContentLength.trim();
  if (trimmed === '') {
    return false;
  }
  const parts = trimmed.split(',');
  for (const part of parts) {
    const value = part.trim();
    if (!/^\d+$/.test(value)) {
      return true;
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed > maxBytes) {
      return true;
    }
  }
  return false;
}

async function raceWithAbortSignal<T>(
  work: () => Promise<T>,
  signal?: AbortSignal
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (signal?.aborted) {
    return { aborted: true };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_PLACE_PHOTO_READ> | null = signal
    ? new Promise<typeof ABORTED_PLACE_PHOTO_READ>((resolve) => {
        if (signal.aborted) {
          resolve(ABORTED_PLACE_PHOTO_READ);
          return;
        }
        onAbort = () => {
          resolve(ABORTED_PLACE_PHOTO_READ);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  try {
    const workPromise = Promise.resolve(work());
    if (abortPromise) {
      workPromise.then(noopPlacePhoto, noopPlacePhoto);
      const raced = await Promise.race([workPromise, abortPromise]);
      if (raced === ABORTED_PLACE_PHOTO_READ || signal?.aborted) {
        return { aborted: true };
      }
      return { aborted: false, value: raced };
    }
    const value = await workPromise;
    if (signal?.aborted) {
      return { aborted: true };
    }
    return { aborted: false, value };
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export async function readPlacePhotoJsonRecord(
  res: PlacePhotoFetchResponseLike,
  signal?: AbortSignal
): Promise<Record<string, unknown> | null> {
  if (!res) return null;
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return null;
  }

  let status: unknown;
  try {
    status = res.status;
  } catch {
    cancelUnreadResponseBody(res);
    return null;
  }

  if (status === 204 || status === 205 || status === 304) {
    cancelUnreadResponseBody(res);
    return null;
  }
  if (hasNonJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return null;
  }
  if (hasOversizedContentLength(res, MAX_PLACE_PHOTO_JSON_BYTES)) {
    cancelUnreadResponseBody(res);
    return null;
  }

  let hasReadableStreamBody = false;
  try {
    const body = res.body;
    hasReadableStreamBody =
      body != null && typeof body.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return null;
  }

  let parsed: unknown;
  if (hasReadableStreamBody) {
    const bounded = await readBoundedJsonResponse(
      res as unknown as Response,
      MAX_PLACE_PHOTO_JSON_BYTES,
      signal
    );
    if (!bounded.ok) {
      cancelUnreadResponseBody(res);
      return null;
    }
    parsed = bounded.value;
  } else {
    let textFn: unknown;
    try {
      textFn = res.text;
    } catch {
      cancelUnreadResponseBody(res);
      return null;
    }

    if (typeof textFn === 'function') {
      try {
        const textResult = await raceWithAbortSignal(
          () => (textFn as (this: unknown) => Promise<string>).call(res),
          signal
        );
        if (textResult.aborted) {
          cancelUnreadResponseBody(res);
          return null;
        }
        const rawText = textResult.value;
        if (
          typeof rawText !== 'string' ||
          rawText.length === 0 ||
          rawText.length > MAX_PLACE_PHOTO_JSON_BYTES ||
          PLACE_PHOTO_TEXT_ENCODER.encode(rawText).byteLength >
            MAX_PLACE_PHOTO_JSON_BYTES
        ) {
          cancelUnreadResponseBody(res);
          return null;
        }
        parsed = JSON.parse(rawText);
      } catch {
        cancelUnreadResponseBody(res);
        return null;
      }
    } else {
      let jsonFn: unknown;
      try {
        jsonFn = res.json;
      } catch {
        cancelUnreadResponseBody(res);
        return null;
      }
      if (typeof jsonFn !== 'function') {
        cancelUnreadResponseBody(res);
        return null;
      }
      try {
        const jsonResult = await raceWithAbortSignal(
          () => (jsonFn as (this: unknown) => Promise<unknown>).call(res),
          signal
        );
        if (jsonResult.aborted) {
          cancelUnreadResponseBody(res);
          return null;
        }
        parsed = jsonResult.value;
      } catch {
        cancelUnreadResponseBody(res);
        return null;
      }
    }
  }

  if (signal?.aborted || !isPlainRecord(parsed) || hasOwnProtoKey(parsed)) {
    cancelUnreadResponseBody(res);
    return null;
  }
  return parsed;
}

export function extractPlacePhotoServerError(
  payload: Record<string, unknown> | null,
  fallback: string
): string {
  const rawError = readSafeOwnProp(payload, 'error');
  const cleaned = sanitizeInlineText(
    rawError,
    MAX_PLACE_PHOTO_SERVER_ERROR_LENGTH,
    true
  );
  return cleaned || fallback;
}

function isValidPlacePhotoRecord(entry: unknown): entry is PlacePhotoItem {
  if (!isPlainRecord(entry) || hasOwnProtoKey(entry)) return false;
  const id = readSafeOwnProp(entry, 'id');
  return typeof id === 'string' && id.trim().length > 0;
}

export function validatePlacePhotoArray(
  raw: unknown
): readonly PlacePhotoItem[] | null {
  if (!Array.isArray(raw)) return null;
  try {
    if (Object.getPrototypeOf(raw) !== Array.prototype) return null;
    if (Object.hasOwn(raw, '__proto__')) return null;
  } catch {
    return null;
  }
  const len = raw.length;
  if (
    typeof len !== 'number' ||
    !Number.isSafeInteger(len) ||
    len < 0 ||
    len > MAX_PLACE_PHOTOS
  ) {
    return null;
  }
  const items: PlacePhotoItem[] = [];
  for (let i = 0; i < len; i += 1) {
    if (!Object.hasOwn(raw, i)) return null;
    const entry = raw[i];
    if (!isValidPlacePhotoRecord(entry)) return null;
    items.push(entry);
  }
  return items;
}

function parsePlaceClaimSummary(raw: unknown): PlaceClaimSummary | null {
  if (!isPlainRecord(raw) || hasOwnProtoKey(raw)) return null;
  const rawId = readSafeOwnProp(raw, 'id');
  const rawMethod = readSafeOwnProp(raw, 'verification_method');
  const rawStatus = readSafeOwnProp(raw, 'status');
  const rawCreatedAt = readSafeOwnProp(raw, 'created_at');
  const rawEmail = readSafeOwnProp(raw, 'business_email');

  if (
    typeof rawId !== 'string' ||
    !rawId.trim() ||
    typeof rawMethod !== 'string' ||
    !rawMethod.trim() ||
    typeof rawStatus !== 'string' ||
    !VALID_CLAIM_STATUSES.has(rawStatus) ||
    typeof rawCreatedAt !== 'string'
  ) {
    return null;
  }

  return {
    id: rawId,
    business_email: typeof rawEmail === 'string' ? rawEmail : null,
    verification_method: rawMethod,
    status: rawStatus as PlaceClaimSummary['status'],
    created_at: rawCreatedAt,
  };
}

export type PlacePhotosListResponseOutcome =
  | {
      readonly kind: 'ok';
      readonly photos: readonly PlacePhotoItem[];
      readonly ownPhotoCount: number | null;
      readonly myPhotos: readonly PlacePhotoItem[] | null;
    }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly message: string;
    };

export async function parsePlacePhotosListResponse(
  res: PlacePhotoFetchResponseLike,
  genericError: string,
  signal?: AbortSignal
): Promise<PlacePhotosListResponseOutcome> {
  const payload = await readPlacePhotoJsonRecord(res, signal);
  if (!res.ok || readSafeOwnProp(payload, 'ok') !== true) {
    return {
      kind: 'error',
      status: res.status,
      message: extractPlacePhotoServerError(payload, genericError),
    };
  }

  const data = readSafeOwnProp(payload, 'data');
  if (!isPlainRecord(data) || hasOwnProtoKey(data)) {
    return {
      kind: 'error',
      status: res.status,
      message: genericError,
    };
  }

  const photos = validatePlacePhotoArray(readSafeOwnProp(data, 'photos'));
  if (photos === null) {
    return {
      kind: 'error',
      status: res.status,
      message: genericError,
    };
  }

  const rawOwnCount = readSafeOwnProp(data, 'own_photo_count');
  let ownPhotoCount: number | null = null;
  if (rawOwnCount !== undefined) {
    if (
      typeof rawOwnCount !== 'number' ||
      !Number.isFinite(rawOwnCount) ||
      rawOwnCount < 0
    ) {
      return {
        kind: 'error',
        status: res.status,
        message: genericError,
      };
    }
    ownPhotoCount = Math.trunc(rawOwnCount);
  }

  const rawMyPhotos = readSafeOwnProp(data, 'my_photos');
  let myPhotos: readonly PlacePhotoItem[] | null = null;
  if (rawMyPhotos !== undefined) {
    myPhotos = validatePlacePhotoArray(rawMyPhotos);
    if (myPhotos === null) {
      return {
        kind: 'error',
        status: res.status,
        message: genericError,
      };
    }
  }

  return {
    kind: 'ok',
    photos,
    ownPhotoCount,
    myPhotos,
  };
}

export type PlaceClaimStatusResponseOutcome =
  | {
      readonly kind: 'ok';
      readonly claimState: PlaceClaimState;
    }
  | { readonly kind: 'auth_expired' }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly message: string;
    };

export async function parsePlaceClaimStatusResponse(
  res: PlacePhotoFetchResponseLike,
  genericError: string,
  signal?: AbortSignal
): Promise<PlaceClaimStatusResponseOutcome> {
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth_expired' };
  }

  const payload = await readPlacePhotoJsonRecord(res, signal);
  if (!res.ok || readSafeOwnProp(payload, 'ok') !== true) {
    return {
      kind: 'error',
      status: res.status,
      message: extractPlacePhotoServerError(payload, genericError),
    };
  }

  const data = readSafeOwnProp(payload, 'data');
  if (!isPlainRecord(data) || hasOwnProtoKey(data)) {
    return {
      kind: 'error',
      status: res.status,
      message: genericError,
    };
  }

  const rawMyClaim = readSafeOwnProp(data, 'my_claim');
  let myClaim: PlaceClaimSummary | null = null;
  if (rawMyClaim !== null && rawMyClaim !== undefined) {
    myClaim = parsePlaceClaimSummary(rawMyClaim);
    if (myClaim === null) {
      return {
        kind: 'error',
        status: res.status,
        message: genericError,
      };
    }
  }

  const rawWebsiteHost = readSafeOwnProp(data, 'website_host');
  const websiteHost =
    typeof rawWebsiteHost === 'string'
      ? sanitizeInlineText(rawWebsiteHost, 255, true) || null
      : null;

  return {
    kind: 'ok',
    claimState: {
      has_verified_owner: readSafeOwnProp(data, 'has_verified_owner') === true,
      is_verified_owner: readSafeOwnProp(data, 'is_verified_owner') === true,
      website_host: websiteHost,
      my_claim: myClaim,
    },
  };
}

export type PlaceClaimSubmitResponseOutcome =
  | {
      readonly kind: 'ok';
      readonly dnsTxtRecord: string | null;
    }
  | { readonly kind: 'auth'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string };

export async function parsePlaceClaimSubmitResponse(
  res: PlacePhotoFetchResponseLike,
  messages: {
    readonly signInRequired: string;
    readonly genericError: string;
  },
  signal?: AbortSignal
): Promise<PlaceClaimSubmitResponseOutcome> {
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth', message: messages.signInRequired };
  }

  const payload = await readPlacePhotoJsonRecord(res, signal);
  if (!res.ok || readSafeOwnProp(payload, 'ok') !== true) {
    return {
      kind: 'error',
      message: extractPlacePhotoServerError(payload, messages.genericError),
    };
  }

  const data = readSafeOwnProp(payload, 'data');
  const rawDnsTxt =
    isPlainRecord(data) && !hasOwnProtoKey(data)
      ? readSafeOwnProp(data, 'dns_txt_record')
      : undefined;
  const dnsTxtRecord =
    typeof rawDnsTxt === 'string'
      ? sanitizeInlineText(rawDnsTxt, MAX_PLACE_CLAIM_DNS_TXT_LENGTH, true) ||
        null
      : null;

  return {
    kind: 'ok',
    dnsTxtRecord,
  };
}

export type PlacePhotoMutationResponseOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'auth'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string };

export async function parsePlaceClaimVerifyDnsResponse(
  res: PlacePhotoFetchResponseLike,
  messages: {
    readonly authExpired: string;
    readonly dnsNotVerified: string;
    readonly genericError: string;
  },
  signal?: AbortSignal
): Promise<PlacePhotoMutationResponseOutcome> {
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth', message: messages.authExpired };
  }

  const payload = await readPlacePhotoJsonRecord(res, signal);
  if (!res.ok || readSafeOwnProp(payload, 'ok') !== true) {
    const code = readSafeOwnProp(payload, 'code');
    if (code === 'DNS_TXT_NOT_VERIFIED') {
      return { kind: 'error', message: messages.dnsNotVerified };
    }
    return {
      kind: 'error',
      message: extractPlacePhotoServerError(payload, messages.genericError),
    };
  }

  return { kind: 'ok' };
}

export async function parsePlacePhotoUploadResponse(
  res: PlacePhotoFetchResponseLike,
  messages: {
    readonly signInRequired: string;
    readonly genericError: string;
  },
  signal?: AbortSignal
): Promise<PlacePhotoMutationResponseOutcome> {
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth', message: messages.signInRequired };
  }

  const payload = await readPlacePhotoJsonRecord(res, signal);
  if (!res.ok || readSafeOwnProp(payload, 'ok') !== true) {
    return {
      kind: 'error',
      message: extractPlacePhotoServerError(payload, messages.genericError),
    };
  }

  return { kind: 'ok' };
}

export async function parsePlacePhotoSetPrimaryResponse(
  res: PlacePhotoFetchResponseLike,
  messages: {
    readonly signInRequired: string;
    readonly genericError: string;
  },
  signal?: AbortSignal
): Promise<PlacePhotoMutationResponseOutcome> {
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth', message: messages.signInRequired };
  }

  const payload = await readPlacePhotoJsonRecord(res, signal);
  if (!res.ok || readSafeOwnProp(payload, 'ok') !== true) {
    return {
      kind: 'error',
      message: extractPlacePhotoServerError(payload, messages.genericError),
    };
  }

  return { kind: 'ok' };
}

export async function parsePlacePhotoDeleteResponse(
  res: PlacePhotoFetchResponseLike,
  messages: {
    readonly signInRequired: string;
    readonly genericError: string;
  },
  signal?: AbortSignal
): Promise<PlacePhotoMutationResponseOutcome> {
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth', message: messages.signInRequired };
  }

  const payload = await readPlacePhotoJsonRecord(res, signal);
  if (!res.ok || readSafeOwnProp(payload, 'ok') !== true) {
    return {
      kind: 'error',
      message: extractPlacePhotoServerError(payload, messages.genericError),
    };
  }

  return { kind: 'ok' };
}

export async function parsePlacePhotoReportResponse(
  res: PlacePhotoFetchResponseLike,
  messages: {
    readonly signInRequired: string;
    readonly alreadyReported: string;
    readonly genericError: string;
  },
  signal?: AbortSignal
): Promise<PlacePhotoMutationResponseOutcome> {
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth', message: messages.signInRequired };
  }
  if (res.status === 409) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', message: messages.alreadyReported };
  }

  const payload = await readPlacePhotoJsonRecord(res, signal);
  if (!res.ok || readSafeOwnProp(payload, 'ok') !== true) {
    return {
      kind: 'error',
      message: extractPlacePhotoServerError(payload, messages.genericError),
    };
  }

  return { kind: 'ok' };
}

export type PlacePhotosRefreshResult =
  PlacePhotosListResponseOutcome | { readonly kind: 'stale' };

export async function executePlacePhotosRefresh(params: {
  readonly placeId: string;
  readonly controller: AbortController;
  readonly isStale: () => boolean;
  readonly genericError: string;
  readonly fetchFn?: typeof fetch;
}): Promise<PlacePhotosRefreshResult> {
  const url = `/api/v1/rate/places/${encodeURIComponent(params.placeId)}/photos`;
  const init: RequestInit = {
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    signal: params.controller.signal,
  };
  try {
    const res = params.fetchFn
      ? await params.fetchFn(url, init)
      : await fetch(url, init);
    if (params.isStale() || params.controller.signal.aborted) {
      cancelUnreadResponseBody(res);
      return { kind: 'stale' };
    }
    const outcome = await parsePlacePhotosListResponse(
      res,
      params.genericError,
      params.controller.signal
    );
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return outcome;
  } catch {
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return { kind: 'error', status: 0, message: params.genericError };
  }
}

export type PlaceClaimStatusRefreshResult =
  PlaceClaimStatusResponseOutcome | { readonly kind: 'stale' };

export interface PlaceClaimStatusViewState {
  readonly claimState: PlaceClaimState | null;
  readonly claimAuthExpired: boolean;
}

export function applyPlaceClaimStatusOutcome(
  current: PlaceClaimStatusViewState,
  outcome: PlaceClaimStatusRefreshResult
): PlaceClaimStatusViewState {
  if (outcome.kind === 'stale' || outcome.kind === 'error') {
    return current;
  }
  if (outcome.kind === 'auth_expired') {
    return {
      claimState: null,
      claimAuthExpired: true,
    };
  }
  return {
    claimState: outcome.claimState,
    claimAuthExpired: false,
  };
}

export async function executePlaceClaimStatusRefresh(params: {
  readonly placeId: string;
  readonly controller: AbortController;
  readonly isStale: () => boolean;
  readonly genericError: string;
  readonly fetchFn?: typeof fetch;
}): Promise<PlaceClaimStatusRefreshResult> {
  const url = `/api/v1/rate/places/${encodeURIComponent(params.placeId)}/claim`;
  const init: RequestInit = {
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    signal: params.controller.signal,
  };
  try {
    const res = params.fetchFn
      ? await params.fetchFn(url, init)
      : await fetch(url, init);
    if (params.isStale() || params.controller.signal.aborted) {
      cancelUnreadResponseBody(res);
      return { kind: 'stale' };
    }
    const outcome = await parsePlaceClaimStatusResponse(
      res,
      params.genericError,
      params.controller.signal
    );
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return outcome;
  } catch {
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return { kind: 'error', status: 0, message: params.genericError };
  }
}

export interface PlacePhotoMutationSlot {
  inFlight: boolean;
  seq: number;
  controller: AbortController | null;
}

export interface PlacePhotoMutationAttempt {
  readonly seq: number;
  readonly controller: AbortController;
  readonly isStale: () => boolean;
  readonly release: () => void;
}

export function createPlacePhotoMutationSlot(): PlacePhotoMutationSlot {
  return {
    inFlight: false,
    seq: 0,
    controller: null,
  };
}

export function abortPlacePhotoMutationSlot(
  slot: PlacePhotoMutationSlot
): void {
  slot.seq += 1;
  slot.inFlight = false;
  const controller = slot.controller;
  slot.controller = null;
  controller?.abort();
}

export function acquirePlacePhotoMutationSlot(
  slot: PlacePhotoMutationSlot,
  isContextStale?: () => boolean
): PlacePhotoMutationAttempt | null {
  if (slot.inFlight) return null;
  if (isContextStale?.()) return null;
  slot.inFlight = true;
  const seq = ++slot.seq;
  const controller = new AbortController();
  slot.controller = controller;
  return {
    seq,
    controller,
    isStale: () =>
      slot.seq !== seq ||
      controller.signal.aborted ||
      Boolean(isContextStale?.()),
    release: () => {
      if (slot.controller === controller) {
        slot.controller = null;
      }
      if (slot.seq === seq) {
        slot.inFlight = false;
      }
    },
  };
}

export type PlaceClaimSubmitResult =
  PlaceClaimSubmitResponseOutcome | { readonly kind: 'stale' };

export type PlacePhotoMutationResult =
  PlacePhotoMutationResponseOutcome | { readonly kind: 'stale' };

export async function executePlaceClaimSubmit(params: {
  readonly placeId: string;
  readonly verificationMethod: ClaimMethod;
  readonly businessEmail: string;
  readonly evidenceNote?: string;
  readonly controller: AbortController;
  readonly isStale: () => boolean;
  readonly messages: {
    readonly signInRequired: string;
    readonly genericError: string;
  };
  readonly fetchFn?: typeof fetch;
}): Promise<PlaceClaimSubmitResult> {
  if (params.isStale() || params.controller.signal.aborted) {
    return { kind: 'stale' };
  }
  const url = `/api/v1/rate/places/${encodeURIComponent(params.placeId)}/claim`;
  const init: RequestInit = {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    signal: params.controller.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      verification_method: params.verificationMethod,
      business_email: params.businessEmail.trim(),
      evidence_note: params.evidenceNote?.trim() || undefined,
    }),
  };
  try {
    const res = params.fetchFn
      ? await params.fetchFn(url, init)
      : await fetch(url, init);
    if (params.isStale() || params.controller.signal.aborted) {
      cancelUnreadResponseBody(res);
      return { kind: 'stale' };
    }
    const outcome = await parsePlaceClaimSubmitResponse(
      res,
      params.messages,
      params.controller.signal
    );
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return outcome;
  } catch {
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return { kind: 'error', message: params.messages.genericError };
  }
}

export async function executePlaceClaimVerifyDns(params: {
  readonly placeId: string;
  readonly controller: AbortController;
  readonly isStale: () => boolean;
  readonly messages: {
    readonly authExpired: string;
    readonly dnsNotVerified: string;
    readonly genericError: string;
  };
  readonly fetchFn?: typeof fetch;
}): Promise<PlacePhotoMutationResult> {
  if (params.isStale() || params.controller.signal.aborted) {
    return { kind: 'stale' };
  }
  const url = `/api/v1/rate/places/${encodeURIComponent(params.placeId)}/claim`;
  const init: RequestInit = {
    method: 'PATCH',
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    signal: params.controller.signal,
  };
  try {
    const res = params.fetchFn
      ? await params.fetchFn(url, init)
      : await fetch(url, init);
    if (params.isStale() || params.controller.signal.aborted) {
      cancelUnreadResponseBody(res);
      return { kind: 'stale' };
    }
    const outcome = await parsePlaceClaimVerifyDnsResponse(
      res,
      params.messages,
      params.controller.signal
    );
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return outcome;
  } catch {
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return { kind: 'error', message: params.messages.genericError };
  }
}

export async function executePlacePhotoSetPrimary(params: {
  readonly placeId: string;
  readonly photoId: string;
  readonly controller: AbortController;
  readonly isStale: () => boolean;
  readonly messages: {
    readonly signInRequired: string;
    readonly genericError: string;
  };
  readonly fetchFn?: typeof fetch;
}): Promise<PlacePhotoMutationResult> {
  if (params.isStale() || params.controller.signal.aborted) {
    return { kind: 'stale' };
  }
  const url = `/api/v1/rate/places/${encodeURIComponent(params.placeId)}/photos/${encodeURIComponent(params.photoId)}`;
  const init: RequestInit = {
    method: 'PATCH',
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    signal: params.controller.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_primary: true }),
  };
  try {
    const res = params.fetchFn
      ? await params.fetchFn(url, init)
      : await fetch(url, init);
    if (params.isStale() || params.controller.signal.aborted) {
      cancelUnreadResponseBody(res);
      return { kind: 'stale' };
    }
    const outcome = await parsePlacePhotoSetPrimaryResponse(
      res,
      params.messages,
      params.controller.signal
    );
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return outcome;
  } catch {
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return { kind: 'error', message: params.messages.genericError };
  }
}

export async function executePlacePhotoDelete(params: {
  readonly placeId: string;
  readonly photoId: string;
  readonly controller: AbortController;
  readonly isStale: () => boolean;
  readonly messages: {
    readonly signInRequired: string;
    readonly genericError: string;
  };
  readonly fetchFn?: typeof fetch;
}): Promise<PlacePhotoMutationResult> {
  if (params.isStale() || params.controller.signal.aborted) {
    return { kind: 'stale' };
  }
  const url = `/api/v1/rate/places/${encodeURIComponent(params.placeId)}/photos/${encodeURIComponent(params.photoId)}`;
  const init: RequestInit = {
    method: 'DELETE',
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    signal: params.controller.signal,
  };
  try {
    const res = params.fetchFn
      ? await params.fetchFn(url, init)
      : await fetch(url, init);
    if (params.isStale() || params.controller.signal.aborted) {
      cancelUnreadResponseBody(res);
      return { kind: 'stale' };
    }
    const outcome = await parsePlacePhotoDeleteResponse(
      res,
      params.messages,
      params.controller.signal
    );
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return outcome;
  } catch {
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return { kind: 'error', message: params.messages.genericError };
  }
}

export async function executePlacePhotoReport(params: {
  readonly placeId: string;
  readonly photoId: string;
  readonly reason: ReportReason;
  readonly note?: string;
  readonly controller: AbortController;
  readonly isStale: () => boolean;
  readonly messages: {
    readonly signInRequired: string;
    readonly alreadyReported: string;
    readonly genericError: string;
  };
  readonly fetchFn?: typeof fetch;
}): Promise<PlacePhotoMutationResult> {
  if (params.isStale() || params.controller.signal.aborted) {
    return { kind: 'stale' };
  }
  const url = `/api/v1/rate/places/${encodeURIComponent(params.placeId)}/photos/${encodeURIComponent(params.photoId)}/report`;
  const init: RequestInit = {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    signal: params.controller.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reason: params.reason,
      note: params.note?.trim() || undefined,
    }),
  };
  try {
    const res = params.fetchFn
      ? await params.fetchFn(url, init)
      : await fetch(url, init);
    if (params.isStale() || params.controller.signal.aborted) {
      cancelUnreadResponseBody(res);
      return { kind: 'stale' };
    }
    const outcome = await parsePlacePhotoReportResponse(
      res,
      params.messages,
      params.controller.signal
    );
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return outcome;
  } catch {
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return { kind: 'error', message: params.messages.genericError };
  }
}

export interface PlacePhotoUploadBatchResult {
  readonly uploadedCount: number;
  readonly completedAll: boolean;
  readonly shouldRefreshPhotos: boolean;
  readonly remainingFiles: readonly File[];
  readonly stale?: boolean;
  readonly feedback: {
    readonly kind: 'success' | 'error' | 'auth';
    readonly message: string;
  };
}

export async function executePlacePhotoUploadBatch(params: {
  readonly placeId: string;
  readonly files: readonly File[];
  readonly source: 'review' | 'owner';
  readonly messages: {
    readonly signInRequired: string;
    readonly genericError: string;
    readonly uploadSuccess: (count: number) => string;
    readonly ownerUploadSuccess: (count: number) => string;
  };
  readonly signal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly fetchFn?: typeof fetch;
}): Promise<PlacePhotoUploadBatchResult> {
  const checkStale = () =>
    Boolean(params.signal?.aborted || params.isStale?.());
  let uploadedCount = 0;

  if (checkStale()) {
    return {
      uploadedCount: 0,
      completedAll: false,
      shouldRefreshPhotos: false,
      remainingFiles: params.files,
      stale: true,
      feedback: { kind: 'error', message: params.messages.genericError },
    };
  }

  try {
    for (const file of params.files) {
      if (checkStale()) {
        return {
          uploadedCount,
          completedAll: false,
          shouldRefreshPhotos: false,
          remainingFiles: params.files.slice(uploadedCount),
          stale: true,
          feedback: { kind: 'error', message: params.messages.genericError },
        };
      }

      const formData = new FormData();
      formData.set('file', file);
      formData.set('rights_granted', 'true');
      formData.set('source', params.source);

      const url = `/api/v1/rate/places/${encodeURIComponent(params.placeId)}/photos`;
      const init: RequestInit = {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        body: formData,
        ...(params.signal ? { signal: params.signal } : {}),
      };
      const res = params.fetchFn
        ? await params.fetchFn(url, init)
        : await fetch(url, init);

      if (checkStale()) {
        cancelUnreadResponseBody(res);
        return {
          uploadedCount,
          completedAll: false,
          shouldRefreshPhotos: false,
          remainingFiles: params.files.slice(uploadedCount),
          stale: true,
          feedback: { kind: 'error', message: params.messages.genericError },
        };
      }

      const outcome = await parsePlacePhotoUploadResponse(
        res,
        {
          signInRequired: params.messages.signInRequired,
          genericError: params.messages.genericError,
        },
        params.signal
      );

      if (checkStale()) {
        return {
          uploadedCount,
          completedAll: false,
          shouldRefreshPhotos: false,
          remainingFiles: params.files.slice(uploadedCount),
          stale: true,
          feedback: { kind: 'error', message: params.messages.genericError },
        };
      }

      if (outcome.kind === 'auth') {
        return {
          uploadedCount,
          completedAll: false,
          shouldRefreshPhotos: uploadedCount > 0,
          remainingFiles: params.files.slice(uploadedCount),
          feedback: { kind: 'auth', message: outcome.message },
        };
      }

      if (outcome.kind === 'error') {
        return {
          uploadedCount,
          completedAll: false,
          shouldRefreshPhotos: uploadedCount > 0,
          remainingFiles: params.files.slice(uploadedCount),
          feedback: { kind: 'error', message: outcome.message },
        };
      }

      uploadedCount += 1;
    }

    if (checkStale()) {
      return {
        uploadedCount,
        completedAll: false,
        shouldRefreshPhotos: false,
        remainingFiles: params.files.slice(uploadedCount),
        stale: true,
        feedback: { kind: 'error', message: params.messages.genericError },
      };
    }

    return {
      uploadedCount,
      completedAll: true,
      shouldRefreshPhotos: uploadedCount > 0,
      remainingFiles: [],
      feedback: {
        kind: 'success',
        message:
          params.source === 'owner'
            ? params.messages.ownerUploadSuccess(uploadedCount)
            : params.messages.uploadSuccess(uploadedCount),
      },
    };
  } catch {
    if (checkStale()) {
      return {
        uploadedCount,
        completedAll: false,
        shouldRefreshPhotos: false,
        remainingFiles: params.files.slice(uploadedCount),
        stale: true,
        feedback: { kind: 'error', message: params.messages.genericError },
      };
    }
    return {
      uploadedCount,
      completedAll: false,
      shouldRefreshPhotos: uploadedCount > 0,
      remainingFiles: params.files.slice(uploadedCount),
      feedback: { kind: 'error', message: params.messages.genericError },
    };
  }
}

export interface PlacePhotoGallerySectionProps {
  readonly placeId: string;
  readonly placeName: string;
  readonly locale: string;
  readonly initialPhotos: readonly PlacePhotoItem[];
  readonly initialOwnPhotoCount: number;
}

interface GalleryCopy {
  eyebrow: string;
  heading: string;
  photoCount: (n: number) => string;
  emptyState: string;
  ownerBadge: string;
  primaryBadge: string;
  photoBy: (name: string) => string;
  reportButton: string;
  deleteButton: string;
  deletingButton: string;
  setPrimaryButton: string;
  settingPrimaryButton: string;
  myPendingHeading: string;
  statusPending: string;
  statusRejected: string;
  uploadHeading: string;
  uploadHint: string;
  selectFilesLabel: string;
  selectedCount: (n: number) => string;
  uploadSourceLegend: string;
  uploadSourceOwner: string;
  uploadSourceReview: string;
  rightsLabel: string;
  moderationNote: string;
  ownerModerationNote: string;
  uploadSubmit: string;
  uploadingSubmit: string;
  uploadSuccess: (n: number) => string;
  ownerUploadSuccess: (n: number) => string;
  signInRequired: string;
  signInLink: string;
  maxFilesError: string;
  invalidFileError: string;
  genericError: string;
  reportModalTitle: string;
  reportModalDescription: string;
  reportReasonLegend: string;
  reportNoteLabel: string;
  reportNotePlaceholder: string;
  reportSubmit: string;
  reportSubmitting: string;
  reportSuccess: string;
  reportAlreadyReported: string;
  closeLabel: string;
  reasons: Record<ReportReason, string>;
  claimTrigger: string;
  claimVerifiedPill: string;
  claimPendingPill: string;
  claimModalTitle: string;
  claimModalDescription: string;
  claimMethodLegend: string;
  claimMethodLabels: Record<ClaimMethod, string>;
  claimMethodHints: Record<ClaimMethod, (host: string | null) => string>;
  claimEmailLabel: string;
  claimEmailPlaceholder: (host: string | null) => string;
  claimNoteLabel: string;
  claimNotePlaceholder: string;
  claimSubmit: string;
  claimSubmitting: string;
  claimSuccess: string;
  claimSignInRequired: string;
  claimDnsHeading: string;
  claimDnsInstructions: (host: string | null) => string;
  claimAuthExpiredNotice: string;
  claimVerifyDnsButton: string;
  claimVerifyingDnsButton: string;
  claimDnsVerifiedSuccess: string;
  claimDnsNotVerified: string;
}

const COPY_BY_LOCALE: Record<'vi' | 'en', GalleryCopy> = {
  vi: {
    eyebrow: 'Hình ảnh thực tế',
    heading: 'Ảnh từ người dùng và chủ địa điểm',
    photoCount: (n) => `${n} ảnh`,
    emptyState:
      'Chưa có ảnh nào được duyệt cho địa điểm này. Hãy là người đầu tiên chia sẻ ảnh thực tế.',
    ownerBadge: 'Chủ địa điểm',
    primaryBadge: 'Ảnh chính',
    photoBy: (name) => `Ảnh bởi ${name}`,
    reportButton: 'Báo cáo',
    deleteButton: 'Xóa',
    deletingButton: 'Đang xóa...',
    setPrimaryButton: 'Đặt làm ảnh đại diện',
    settingPrimaryButton: 'Đang cập nhật...',
    myPendingHeading: 'Ảnh của bạn đang chờ duyệt',
    statusPending: 'Chờ duyệt',
    statusRejected: 'Từ chối',
    uploadHeading: 'Thêm ảnh thực tế',
    uploadHint:
      'Tối đa 6 ảnh mỗi lần (JPEG, PNG, WebP, tối đa 5 MB/ảnh). Dữ liệu vị trí GPS và EXIF sẽ được xóa tự động.',
    selectFilesLabel: 'Chọn ảnh (JPEG, PNG, WebP)',
    selectedCount: (n) => `Đã chọn ${n} ảnh`,
    uploadSourceLegend: 'Vai trò tải ảnh',
    uploadSourceOwner: 'Chủ địa điểm (hiển thị ngay)',
    uploadSourceReview: 'Người đánh giá (chờ duyệt)',
    rightsLabel:
      'Tôi xác nhận mình là tác giả hoặc có quyền sử dụng các ảnh này và đồng ý cho Rate hiển thị công khai.',
    moderationNote:
      'Ảnh từ người đánh giá sẽ ở trạng thái chờ kiểm duyệt trước khi hiển thị công khai.',
    ownerModerationNote:
      'Ảnh do chủ địa điểm đã xác minh tải lên sẽ được hiển thị công khai ngay lập tức.',
    uploadSubmit: 'Tải ảnh lên',
    uploadingSubmit: 'Đang tải lên...',
    uploadSuccess: (n) =>
      `Đã tải lên ${n} ảnh thành công. Ảnh đang chờ kiểm duyệt trước khi hiển thị công khai.`,
    ownerUploadSuccess: (n) =>
      `Đã tải lên ${n} ảnh chủ địa điểm thành công và hiển thị công khai ngay.`,
    signInRequired: 'Vui lòng đăng nhập để tải ảnh lên hoặc báo cáo ảnh.',
    signInLink: 'Đăng nhập',
    maxFilesError: `Chỉ được chọn tối đa ${REVIEW_IMAGES_MAX} ảnh mỗi lần.`,
    invalidFileError:
      'Chỉ chấp nhận ảnh JPEG, PNG hoặc WebP với dung lượng tối đa 5 MB.',
    genericError: 'Không thể hoàn tất yêu cầu. Vui lòng thử lại.',
    reportModalTitle: 'Báo cáo ảnh địa điểm',
    reportModalDescription:
      'Cho chúng tôi biết lý do ảnh này không phù hợp với địa điểm.',
    reportReasonLegend: 'Chọn lý do báo cáo',
    reportNoteLabel: 'Ghi chú thêm (không bắt buộc, tối đa 280 ký tự)',
    reportNotePlaceholder: 'Mô tả ngắn gọn vấn đề...',
    reportSubmit: 'Gửi báo cáo',
    reportSubmitting: 'Đang gửi...',
    reportSuccess: 'Đã gửi báo cáo. Cảm ơn bạn đã đóng góp.',
    reportAlreadyReported: 'Bạn đã báo cáo ảnh này trước đó.',
    closeLabel: 'Đóng',
    reasons: {
      inappropriate: 'Nội dung không phù hợp',
      wrong_place: 'Không đúng địa điểm này',
      copyright: 'Vi phạm bản quyền',
      privacy: 'Lộ thông tin cá nhân / quyền riêng tư',
      spam: 'Quảng cáo / spam',
    },
    claimTrigger: 'Chủ địa điểm? Xác minh quyền sở hữu',
    claimVerifiedPill: 'Chủ địa điểm đã xác minh',
    claimPendingPill: 'Yêu cầu xác minh đang chờ duyệt',
    claimModalTitle: 'Xác minh quyền sở hữu địa điểm',
    claimModalDescription:
      'Gửi yêu cầu xác minh để đăng ảnh chính thức và chọn ảnh đại diện cho địa điểm này.',
    claimMethodLegend: 'Phương thức xác minh',
    claimMethodLabels: {
      domain_email: 'Email theo tên miền website',
      dns_txt: 'Bản ghi DNS TXT',
      manual_docs: 'Hồ sơ xác minh thủ công',
    },
    claimMethodHints: {
      domain_email: (host) =>
        host
          ? `Sử dụng email thuộc tên miền ${host}.`
          : 'Địa điểm chưa có website, hãy chọn DNS TXT hoặc hồ sơ thủ công.',
      dns_txt: (host) =>
        host
          ? `Thêm bản ghi TXT được cấp vào DNS của tên miền ${host}.`
          : 'Thêm bản ghi TXT được cấp vào DNS tên miền doanh nghiệp của bạn.',
      manual_docs: () =>
        'Đội ngũ kiểm duyệt sẽ liên hệ qua email doanh nghiệp để xác nhận giấy tờ.',
    },
    claimEmailLabel: 'Email doanh nghiệp',
    claimEmailPlaceholder: (host) =>
      host ? `owner@${host}` : 'owner@domain.vn',
    claimNoteLabel: 'Ghi chú bổ sung (không bắt buộc, tối đa 500 ký tự)',
    claimNotePlaceholder:
      'Ví dụ: vai trò của bạn, số điện thoại liên hệ hoặc đường dẫn trang chính thức...',
    claimSubmit: 'Gửi yêu cầu xác minh',
    claimSubmitting: 'Đang gửi...',
    claimSuccess:
      'Đã gửi yêu cầu xác minh quyền sở hữu. Yêu cầu của bạn đang chờ xét duyệt.',
    claimSignInRequired:
      'Vui lòng đăng nhập để gửi yêu cầu xác minh quyền sở hữu địa điểm.',
    claimDnsHeading: 'Bản ghi DNS TXT của bạn (chỉ hiển thị một lần)',
    claimDnsInstructions: (host) =>
      host
        ? `Hãy thêm bản ghi TXT dưới đây vào cấu hình DNS của ${host} và giữ nguyên cho đến khi quá trình xác minh hoàn tất.`
        : 'Hãy thêm bản ghi TXT dưới đây vào cấu hình DNS tên miền của bạn và giữ nguyên cho đến khi quá trình xác minh hoàn tất.',
    claimAuthExpiredNotice:
      'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại để xem trạng thái quyền sở hữu địa điểm.',
    claimVerifyDnsButton: 'Kiểm tra DNS TXT ngay',
    claimVerifyingDnsButton: 'Đang kiểm tra DNS...',
    claimDnsVerifiedSuccess:
      'Đã xác minh bản ghi DNS TXT thành công! Bạn đã là chủ địa điểm được xác minh.',
    claimDnsNotVerified:
      'Chưa tìm thấy bản ghi DNS TXT khớp. Vui lòng kiểm tra lại cấu hình DNS và thử lại sau vài phút.',
  },
  en: {
    eyebrow: 'Community & owner photos',
    heading: 'Photos for this place',
    photoCount: (n) => `${n} ${n === 1 ? 'photo' : 'photos'}`,
    emptyState:
      'No approved photos yet for this place. Be the first to share a real photo.',
    ownerBadge: 'Verified owner',
    primaryBadge: 'Primary',
    photoBy: (name) => `Photo by ${name}`,
    reportButton: 'Report',
    deleteButton: 'Delete',
    deletingButton: 'Deleting...',
    setPrimaryButton: 'Set as primary',
    settingPrimaryButton: 'Updating...',
    myPendingHeading: 'Your pending or rejected uploads',
    statusPending: 'Pending review',
    statusRejected: 'Rejected',
    uploadHeading: 'Upload photos',
    uploadHint:
      'Up to 6 photos at once (JPEG, PNG, or WebP, max 5 MB each). EXIF and GPS metadata are stripped automatically.',
    selectFilesLabel: 'Choose photos (JPEG, PNG, WebP)',
    selectedCount: (n) => `${n} ${n === 1 ? 'file' : 'files'} selected`,
    uploadSourceLegend: 'Upload as',
    uploadSourceOwner: 'Verified owner (published immediately)',
    uploadSourceReview: 'Reviewer (pending moderation)',
    rightsLabel:
      'I confirm that I hold the rights to these photos and grant Rate permission to display them publicly.',
    moderationNote:
      'Reviewer uploads enter a pending moderation queue before appearing publicly.',
    ownerModerationNote:
      'Verified owner uploads are published immediately without waiting for moderation.',
    uploadSubmit: 'Upload photos',
    uploadingSubmit: 'Uploading...',
    uploadSuccess: (n) =>
      `Uploaded ${n} ${n === 1 ? 'photo' : 'photos'}. Reviewer uploads will appear publicly after moderation.`,
    ownerUploadSuccess: (n) =>
      `Uploaded ${n} owner ${n === 1 ? 'photo' : 'photos'} and published immediately.`,
    signInRequired: 'Please sign in to upload or report place photos.',
    signInLink: 'Sign in',
    maxFilesError: `You can upload at most ${REVIEW_IMAGES_MAX} photos at a time.`,
    invalidFileError:
      'Only JPEG, PNG, or WebP images up to 5 MB each are accepted.',
    genericError: 'Could not complete your request. Please try again.',
    reportModalTitle: 'Report place photo',
    reportModalDescription:
      'Tell us why this photo does not belong on this place page.',
    reportReasonLegend: 'Select a reason',
    reportNoteLabel: 'Additional note (optional, max 280 characters)',
    reportNotePlaceholder: 'Briefly describe the issue...',
    reportSubmit: 'Submit report',
    reportSubmitting: 'Submitting...',
    reportSuccess:
      'Report submitted. Thank you for helping keep Rate accurate.',
    reportAlreadyReported: 'You have already reported this photo.',
    closeLabel: 'Close',
    reasons: {
      inappropriate: 'Inappropriate content',
      wrong_place: 'Wrong place or location',
      copyright: 'Copyright infringement',
      privacy: 'Privacy concern',
      spam: 'Spam or promotion',
    },
    claimTrigger: 'Own this place? Verify ownership',
    claimVerifiedPill: 'Verified owner',
    claimPendingPill: 'Ownership claim pending',
    claimModalTitle: 'Verify place ownership',
    claimModalDescription:
      'Submit an ownership claim to upload official owner photos and choose the primary cover photo.',
    claimMethodLegend: 'Verification method',
    claimMethodLabels: {
      domain_email: 'Domain email',
      dns_txt: 'DNS TXT record',
      manual_docs: 'Manual documents',
    },
    claimMethodHints: {
      domain_email: (host) =>
        host
          ? `Use an email address on ${host}.`
          : 'No website is on file for this place; choose DNS TXT or manual documents.',
      dns_txt: (host) =>
        host
          ? `Add the generated TXT record to DNS for ${host}.`
          : 'Add the generated TXT record to your business domain DNS.',
      manual_docs: () =>
        'Our review team will follow up via your business email to verify documentation.',
    },
    claimEmailLabel: 'Business email',
    claimEmailPlaceholder: (host) =>
      host ? `owner@${host}` : 'owner@example.com',
    claimNoteLabel: 'Evidence note (optional, max 500 characters)',
    claimNotePlaceholder:
      'Share your role, contact phone, or link to an official business listing...',
    claimSubmit: 'Submit claim',
    claimSubmitting: 'Submitting...',
    claimSuccess:
      'Ownership claim submitted. Your request is now pending review.',
    claimSignInRequired: 'Please sign in to submit a place ownership claim.',
    claimDnsHeading: 'Your DNS TXT record (shown once)',
    claimDnsInstructions: (host) =>
      host
        ? `Add the TXT record below to DNS for ${host} and keep it in place until verification completes.`
        : 'Add the TXT record below to your domain DNS and keep it in place until verification completes.',
    claimAuthExpiredNotice:
      'Your session has expired. Please sign in again to check your place ownership status.',
    claimVerifyDnsButton: 'Verify DNS TXT now',
    claimVerifyingDnsButton: 'Checking DNS...',
    claimDnsVerifiedSuccess:
      'DNS TXT record verified! You are now the verified owner of this place.',
    claimDnsNotVerified:
      'Matching DNS TXT record was not found yet. Confirm your DNS record is published and try again shortly.',
  },
};

function resolveCopy(locale: string): GalleryCopy {
  if (locale === 'en') return COPY_BY_LOCALE.en;
  return COPY_BY_LOCALE.vi;
}

const SAFE_RELATIVE_PHOTO_PATH_RE = /^\/(?!\/)[^\s\\]+$/;

function safePlacePhotoUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    trimmed.startsWith('/') &&
    trimmed.length <= MAX_EXTERNAL_HTTP_URL_CODE_POINTS &&
    SAFE_RELATIVE_PHOTO_PATH_RE.test(trimmed)
  ) {
    return trimmed;
  }
  return safeExternalHttpUrl(raw);
}

export default function PlacePhotoGallerySection({
  placeId,
  placeName,
  locale,
  initialPhotos,
  initialOwnPhotoCount,
}: PlacePhotoGallerySectionProps) {
  const copy = resolveCopy(locale);
  const formId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [photos, setPhotos] =
    useState<readonly PlacePhotoItem[]>(initialPhotos);
  const [ownPhotoCount, setOwnPhotoCount] =
    useState<number>(initialOwnPhotoCount);
  const [myPhotos, setMyPhotos] = useState<readonly PlacePhotoItem[]>([]);

  const [claimStatusView, setClaimStatusView] =
    useState<PlaceClaimStatusViewState>({
      claimState: null,
      claimAuthExpired: false,
    });
  const { claimState, claimAuthExpired } = claimStatusView;
  const [verifyingDns, setVerifyingDns] = useState(false);
  const [dnsVerifyFeedback, setDnsVerifyFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);
  const [uploadSource, setUploadSource] = useState<'review' | 'owner'>(
    'review'
  );
  const [settingPrimaryId, setSettingPrimaryId] = useState<string | null>(null);

  const [claimModalOpen, setClaimModalOpen] = useState(false);
  const [claimMethod, setClaimMethod] = useState<ClaimMethod>('domain_email');
  const [claimEmail, setClaimEmail] = useState('');
  const [claimNote, setClaimNote] = useState('');
  const [claimSubmitting, setClaimSubmitting] = useState(false);
  const [claimDnsRecord, setClaimDnsRecord] = useState<string | null>(null);
  const [claimFeedback, setClaimFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);

  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [rightsGranted, setRightsGranted] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);

  const [reportingPhoto, setReportingPhoto] = useState<PlacePhotoItem | null>(
    null
  );
  const [reportReason, setReportReason] = useState<ReportReason>('wrong_place');
  const [reportNote, setReportNote] = useState('');
  const [reportSubmitting, setReportSubmitting] = useState(false);
  const [reportFeedback, setReportFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);

  const isVerifiedOwner = claimState?.is_verified_owner === true;
  const mountedRef = useRef(true);
  const placeEpochRef = useRef(0);
  const prevPlaceIdRef = useRef(placeId);
  const reportingPhotoIdRef = useRef<string | null>(null);

  const photosRequestSeqRef = useRef(0);
  const photosAbortRef = useRef<AbortController | null>(null);
  const claimRequestSeqRef = useRef(0);
  const claimAbortRef = useRef<AbortController | null>(null);

  const claimSubmitSlotRef = useRef<PlacePhotoMutationSlot>(
    createPlacePhotoMutationSlot()
  );
  const dnsVerifySlotRef = useRef<PlacePhotoMutationSlot>(
    createPlacePhotoMutationSlot()
  );
  const uploadSlotRef = useRef<PlacePhotoMutationSlot>(
    createPlacePhotoMutationSlot()
  );
  const setPrimarySlotRef = useRef<PlacePhotoMutationSlot>(
    createPlacePhotoMutationSlot()
  );
  const deleteSlotRef = useRef<PlacePhotoMutationSlot>(
    createPlacePhotoMutationSlot()
  );
  const reportSlotRef = useRef<PlacePhotoMutationSlot>(
    createPlacePhotoMutationSlot()
  );

  const abortAllMutations = useCallback(() => {
    abortPlacePhotoMutationSlot(claimSubmitSlotRef.current);
    abortPlacePhotoMutationSlot(dnsVerifySlotRef.current);
    abortPlacePhotoMutationSlot(uploadSlotRef.current);
    abortPlacePhotoMutationSlot(setPrimarySlotRef.current);
    abortPlacePhotoMutationSlot(deleteSlotRef.current);
    abortPlacePhotoMutationSlot(reportSlotRef.current);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const isPlaceSwitch = prevPlaceIdRef.current !== placeId;
    prevPlaceIdRef.current = placeId;
    if (isPlaceSwitch) {
      reportingPhotoIdRef.current = null;
      setClaimSubmitting(false);
      setVerifyingDns(false);
      setUploading(false);
      setSettingPrimaryId(null);
      setDeletingId(null);
      setReportSubmitting(false);
      setReportingPhoto(null);
      setReportFeedback(null);
      setClaimModalOpen(false);
      setClaimFeedback(null);
      setClaimDnsRecord(null);
      setDnsVerifyFeedback(null);
      setFeedback(null);
      setSelectedFiles([]);
      setRightsGranted(false);
      setMyPhotos([]);
      setClaimStatusView((prev) => ({
        claimState: null,
        claimAuthExpired: prev.claimAuthExpired,
      }));
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }

    return () => {
      placeEpochRef.current += 1;
      abortAllMutations();
    };
  }, [placeId, abortAllMutations]);

  const refreshPhotos = useCallback(async () => {
    photosAbortRef.current?.abort();
    const controller = new AbortController();
    photosAbortRef.current = controller;
    const reqSeq = ++photosRequestSeqRef.current;

    try {
      const outcome = await executePlacePhotosRefresh({
        placeId,
        controller,
        isStale: () =>
          !mountedRef.current || reqSeq !== photosRequestSeqRef.current,
        genericError: copy.genericError,
      });
      if (
        outcome.kind !== 'ok' ||
        !mountedRef.current ||
        reqSeq !== photosRequestSeqRef.current ||
        controller.signal.aborted
      ) {
        return;
      }
      setPhotos(outcome.photos);
      if (outcome.ownPhotoCount !== null) {
        setOwnPhotoCount(outcome.ownPhotoCount);
      }
      if (outcome.myPhotos !== null) {
        setMyPhotos(outcome.myPhotos);
      }
    } finally {
      if (photosAbortRef.current === controller) {
        photosAbortRef.current = null;
      }
    }
  }, [placeId, copy.genericError]);

  const refreshClaimStatus = useCallback(async () => {
    claimAbortRef.current?.abort();
    const controller = new AbortController();
    claimAbortRef.current = controller;
    const reqSeq = ++claimRequestSeqRef.current;

    try {
      const outcome = await executePlaceClaimStatusRefresh({
        placeId,
        controller,
        isStale: () =>
          !mountedRef.current || reqSeq !== claimRequestSeqRef.current,
        genericError: copy.genericError,
      });
      if (
        outcome.kind === 'stale' ||
        !mountedRef.current ||
        reqSeq !== claimRequestSeqRef.current ||
        controller.signal.aborted
      ) {
        return;
      }
      setClaimStatusView((prev) => applyPlaceClaimStatusOutcome(prev, outcome));
      if (outcome.kind === 'ok' && outcome.claimState.is_verified_owner) {
        setUploadSource('owner');
      }
    } finally {
      if (claimAbortRef.current === controller) {
        claimAbortRef.current = null;
      }
    }
  }, [placeId, copy.genericError]);

  useEffect(() => {
    void refreshPhotos();
    void refreshClaimStatus();
    return () => {
      photosRequestSeqRef.current += 1;
      photosAbortRef.current?.abort();
      photosAbortRef.current = null;
      claimRequestSeqRef.current += 1;
      claimAbortRef.current?.abort();
      claimAbortRef.current = null;
    };
  }, [refreshPhotos, refreshClaimStatus]);

  const handleOpenClaimModal = () => {
    const defaultMethod: ClaimMethod = claimState?.website_host
      ? 'domain_email'
      : 'manual_docs';
    setClaimMethod(defaultMethod);
    setClaimEmail('');
    setClaimNote('');
    setClaimDnsRecord(null);
    setClaimFeedback(null);
    setClaimModalOpen(true);
  };

  const handleSubmitClaim = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const epoch = placeEpochRef.current;
    const attempt = acquirePlacePhotoMutationSlot(
      claimSubmitSlotRef.current,
      () => !mountedRef.current || placeEpochRef.current !== epoch
    );
    if (!attempt) return;

    setClaimSubmitting(true);
    setClaimFeedback(null);
    setClaimDnsRecord(null);

    try {
      const outcome = await executePlaceClaimSubmit({
        placeId,
        verificationMethod: claimMethod,
        businessEmail: claimEmail,
        evidenceNote: claimNote,
        controller: attempt.controller,
        isStale: attempt.isStale,
        messages: {
          signInRequired: copy.claimSignInRequired,
          genericError: copy.genericError,
        },
      });

      if (outcome.kind === 'stale' || attempt.isStale()) {
        return;
      }

      if (outcome.kind === 'auth') {
        setClaimFeedback({ kind: 'auth', message: outcome.message });
        return;
      }

      if (outcome.kind === 'error') {
        setClaimFeedback({ kind: 'error', message: outcome.message });
        return;
      }

      if (outcome.dnsTxtRecord) {
        setClaimDnsRecord(outcome.dnsTxtRecord);
      }
      setClaimFeedback({ kind: 'success', message: copy.claimSuccess });
      await refreshClaimStatus();
    } catch {
      if (!attempt.isStale()) {
        setClaimFeedback({ kind: 'error', message: copy.genericError });
      }
    } finally {
      attempt.release();
      if (!attempt.isStale()) {
        setClaimSubmitting(false);
      }
    }
  };

  const handleVerifyDnsTxt = async () => {
    const epoch = placeEpochRef.current;
    const attempt = acquirePlacePhotoMutationSlot(
      dnsVerifySlotRef.current,
      () => !mountedRef.current || placeEpochRef.current !== epoch
    );
    if (!attempt) return;

    setVerifyingDns(true);
    setDnsVerifyFeedback(null);

    try {
      const outcome = await executePlaceClaimVerifyDns({
        placeId,
        controller: attempt.controller,
        isStale: attempt.isStale,
        messages: {
          authExpired: copy.claimAuthExpiredNotice,
          dnsNotVerified: copy.claimDnsNotVerified,
          genericError: copy.genericError,
        },
      });

      if (outcome.kind === 'stale' || attempt.isStale()) {
        return;
      }

      if (outcome.kind === 'auth') {
        setClaimStatusView((prev) => ({ ...prev, claimAuthExpired: true }));
        setDnsVerifyFeedback({
          kind: 'auth',
          message: outcome.message,
        });
        return;
      }

      if (outcome.kind === 'error') {
        setDnsVerifyFeedback({
          kind: 'error',
          message: outcome.message,
        });
        return;
      }

      setDnsVerifyFeedback({
        kind: 'success',
        message: copy.claimDnsVerifiedSuccess,
      });
      await refreshClaimStatus();
    } catch {
      if (!attempt.isStale()) {
        setDnsVerifyFeedback({ kind: 'error', message: copy.genericError });
      }
    } finally {
      attempt.release();
      if (!attempt.isStale()) {
        setVerifyingDns(false);
      }
    }
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    setFeedback(null);
    const list = event.target.files ? Array.from(event.target.files) : [];
    if (list.length > REVIEW_IMAGES_MAX) {
      setFeedback({ kind: 'error', message: copy.maxFilesError });
      setSelectedFiles(list.slice(0, REVIEW_IMAGES_MAX));
      return;
    }
    const invalid = list.find(
      (f) =>
        (f.type && !ACCEPTED_TYPES.has(f.type)) ||
        f.size === 0 ||
        f.size > MAX_UPLOAD_BYTES
    );
    if (invalid) {
      setFeedback({ kind: 'error', message: copy.invalidFileError });
      setSelectedFiles([]);
      return;
    }
    setSelectedFiles(list);
  };

  const handleUploadSubmit = async (
    event: React.FormEvent<HTMLFormElement>
  ) => {
    event.preventDefault();
    if (selectedFiles.length === 0 || !rightsGranted) return;

    const epoch = placeEpochRef.current;
    const attempt = acquirePlacePhotoMutationSlot(
      uploadSlotRef.current,
      () => !mountedRef.current || placeEpochRef.current !== epoch
    );
    if (!attempt) return;

    const effectiveSource: 'review' | 'owner' = isVerifiedOwner
      ? uploadSource
      : 'review';
    setUploading(true);
    setFeedback(null);

    let uploadedCount = 0;
    try {
      const result = await executePlacePhotoUploadBatch({
        placeId,
        files: selectedFiles,
        source: effectiveSource,
        messages: {
          signInRequired: copy.signInRequired,
          genericError: copy.genericError,
          uploadSuccess: copy.uploadSuccess,
          ownerUploadSuccess: copy.ownerUploadSuccess,
        },
        signal: attempt.controller.signal,
        isStale: attempt.isStale,
      });

      if (result.stale || attempt.isStale()) {
        return;
      }

      uploadedCount = result.uploadedCount;

      if (result.completedAll) {
        setSelectedFiles([]);
        setRightsGranted(false);
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
      } else if (uploadedCount > 0) {
        setSelectedFiles([...result.remainingFiles]);
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
      }
      setFeedback(result.feedback);
    } catch {
      if (!attempt.isStale()) {
        setFeedback({ kind: 'error', message: copy.genericError });
      }
    } finally {
      try {
        if (!attempt.isStale()) {
          if (uploadedCount > 0) {
            await refreshPhotos();
          }
        }
      } finally {
        attempt.release();
        if (!attempt.isStale()) {
          setUploading(false);
        }
      }
    }
  };

  const handleSetPrimaryPhoto = async (photoId: string) => {
    if (!isVerifiedOwner) return;
    const epoch = placeEpochRef.current;
    const attempt = acquirePlacePhotoMutationSlot(
      setPrimarySlotRef.current,
      () => !mountedRef.current || placeEpochRef.current !== epoch
    );
    if (!attempt) return;

    setSettingPrimaryId(photoId);
    setFeedback(null);
    try {
      const outcome = await executePlacePhotoSetPrimary({
        placeId,
        photoId,
        controller: attempt.controller,
        isStale: attempt.isStale,
        messages: {
          signInRequired: copy.signInRequired,
          genericError: copy.genericError,
        },
      });
      if (outcome.kind === 'stale' || attempt.isStale()) {
        return;
      }
      if (outcome.kind === 'auth') {
        setFeedback({ kind: 'auth', message: outcome.message });
        return;
      }
      if (outcome.kind === 'error') {
        setFeedback({ kind: 'error', message: outcome.message });
        return;
      }
      await refreshPhotos();
    } catch {
      if (!attempt.isStale()) {
        setFeedback({ kind: 'error', message: copy.genericError });
      }
    } finally {
      attempt.release();
      if (!attempt.isStale()) {
        setSettingPrimaryId(null);
      }
    }
  };

  const handleDeletePhoto = async (photoId: string) => {
    const epoch = placeEpochRef.current;
    const attempt = acquirePlacePhotoMutationSlot(
      deleteSlotRef.current,
      () => !mountedRef.current || placeEpochRef.current !== epoch
    );
    if (!attempt) return;

    setDeletingId(photoId);
    setFeedback(null);
    try {
      const outcome = await executePlacePhotoDelete({
        placeId,
        photoId,
        controller: attempt.controller,
        isStale: attempt.isStale,
        messages: {
          signInRequired: copy.signInRequired,
          genericError: copy.genericError,
        },
      });
      if (outcome.kind === 'stale' || attempt.isStale()) {
        return;
      }
      if (outcome.kind === 'auth') {
        setFeedback({ kind: 'auth', message: outcome.message });
        return;
      }
      if (outcome.kind === 'error') {
        setFeedback({ kind: 'error', message: outcome.message });
        return;
      }
      await refreshPhotos();
    } catch {
      if (!attempt.isStale()) {
        setFeedback({ kind: 'error', message: copy.genericError });
      }
    } finally {
      attempt.release();
      if (!attempt.isStale()) {
        setDeletingId(null);
      }
    }
  };

  const handleCloseReport = () => {
    abortPlacePhotoMutationSlot(reportSlotRef.current);
    reportingPhotoIdRef.current = null;
    setReportSubmitting(false);
    setReportingPhoto(null);
    setReportFeedback(null);
  };

  const handleOpenReport = (photo: PlacePhotoItem) => {
    abortPlacePhotoMutationSlot(reportSlotRef.current);
    reportingPhotoIdRef.current = photo.id;
    setReportSubmitting(false);
    setReportingPhoto(photo);
    setReportReason('wrong_place');
    setReportNote('');
    setReportFeedback(null);
  };

  const handleSubmitReport = async () => {
    if (!reportingPhoto) return;
    const targetPhotoId = reportingPhoto.id;
    const epoch = placeEpochRef.current;
    const attempt = acquirePlacePhotoMutationSlot(
      reportSlotRef.current,
      () =>
        !mountedRef.current ||
        placeEpochRef.current !== epoch ||
        reportingPhotoIdRef.current !== targetPhotoId
    );
    if (!attempt) return;

    setReportSubmitting(true);
    setReportFeedback(null);
    try {
      const outcome = await executePlacePhotoReport({
        placeId,
        photoId: targetPhotoId,
        reason: reportReason,
        note: reportNote,
        controller: attempt.controller,
        isStale: attempt.isStale,
        messages: {
          signInRequired: copy.signInRequired,
          alreadyReported: copy.reportAlreadyReported,
          genericError: copy.genericError,
        },
      });
      if (outcome.kind === 'stale' || attempt.isStale()) {
        return;
      }
      if (outcome.kind === 'auth') {
        setReportFeedback({ kind: 'auth', message: outcome.message });
        return;
      }
      if (outcome.kind === 'error') {
        setReportFeedback({ kind: 'error', message: outcome.message });
        return;
      }
      setReportFeedback({ kind: 'success', message: copy.reportSuccess });
    } catch {
      if (!attempt.isStale()) {
        setReportFeedback({ kind: 'error', message: copy.genericError });
      }
    } finally {
      attempt.release();
      if (!attempt.isStale()) {
        setReportSubmitting(false);
      }
    }
  };

  const showClaimTrigger =
    !claimAuthExpired &&
    claimState !== null &&
    !claimState.is_verified_owner &&
    !claimState.has_verified_owner &&
    claimState.my_claim?.status !== 'pending';

  const showVerifyDnsButton =
    !claimAuthExpired &&
    !isVerifiedOwner &&
    claimState?.my_claim?.status === 'pending' &&
    claimState.my_claim.verification_method === 'dns_txt';

  return (
    <Card
      id="place-photos-section"
      data-testid="place-photos-section"
      data-own-photo-count={ownPhotoCount}
      className="mb-[32px] p-[20px] shadow-xs md:p-[32px]"
    >
      <div className="mb-[20px] flex flex-wrap items-center justify-between gap-[12px]">
        <div>
          <span className="rate-eyebrow mb-[4px] inline-block! w-fit text-fg-secondary!">
            {copy.eyebrow}
          </span>
          <h2 className="m-[0px]! text-[22px]! leading-[1.3]! font-bold! text-fg-primary! sm:text-[24px]!">
            {copy.heading}
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-[8px]">
          {isVerifiedOwner && (
            <Badge variant="default" data-testid="place-claim-verified-pill">
              {copy.claimVerifiedPill}
            </Badge>
          )}
          {!isVerifiedOwner && claimState?.my_claim?.status === 'pending' && (
            <Badge variant="secondary" data-testid="place-claim-pending-pill">
              {copy.claimPendingPill}
            </Badge>
          )}
          {showVerifyDnsButton && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="place-claim-verify-dns"
              disabled={verifyingDns}
              onClick={() => void handleVerifyDnsTxt()}
            >
              {verifyingDns
                ? copy.claimVerifyingDnsButton
                : copy.claimVerifyDnsButton}
            </Button>
          )}
          {showClaimTrigger && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="place-claim-trigger"
              onClick={handleOpenClaimModal}
            >
              {copy.claimTrigger}
            </Button>
          )}
          <Badge variant="secondary">{copy.photoCount(ownPhotoCount)}</Badge>
        </div>
      </div>

      {claimAuthExpired && (
        <div
          role="status"
          data-testid="place-claim-auth-expired"
          className="mb-[16px] rounded-[10px] border-[1px] border-solid border-border-default bg-bg-elevated px-[14px] py-[10px] text-[13px] text-fg-primary"
        >
          <span>{copy.claimAuthExpiredNotice}</span>{' '}
          <IntentLink href="/login" className="font-semibold underline">
            {copy.signInLink}
          </IntentLink>
        </div>
      )}

      {dnsVerifyFeedback && (
        <div
          role="status"
          data-testid="place-claim-dns-feedback"
          className="mb-[16px] rounded-[10px] border-[1px] border-solid border-border-default bg-bg-elevated px-[14px] py-[10px] text-[13px] text-fg-primary"
        >
          <span>{dnsVerifyFeedback.message}</span>
          {dnsVerifyFeedback.kind === 'auth' && (
            <>
              {' '}
              <IntentLink href="/login" className="font-semibold underline">
                {copy.signInLink}
              </IntentLink>
            </>
          )}
        </div>
      )}

      {photos.length === 0 ? (
        <p className="mb-[20px] rounded-[10px] border-[1px] border-solid border-border-default bg-bg-elevated px-[14px] py-[12px] text-[14px] text-fg-secondary">
          {copy.emptyState}
        </p>
      ) : (
        <div className="mb-[24px] grid grid-cols-1 gap-[14px] sm:grid-cols-2 lg:grid-cols-3">
          {photos.map((photo) => {
            const safeUrl = safePlacePhotoUrl(photo.url);
            const safeThumbUrl = safePlacePhotoUrl(photo.thumb_url);
            const imageEl = safeThumbUrl ? (
              <img
                src={safeThumbUrl}
                alt={`${placeName} - ${copy.photoBy(photo.uploader_display_name)}`}
                width={photo.width || 480}
                height={photo.height || 360}
                loading="lazy"
                decoding="async"
                className="h-full w-full object-cover"
              />
            ) : null;
            return (
              <figure
                key={photo.id}
                className="m-0 flex flex-col overflow-hidden rounded-[12px] border-[1px] border-solid border-border-default bg-bg-elevated"
              >
                {safeUrl && imageEl ? (
                  <a
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="block aspect-[4/3] w-full overflow-hidden bg-bg-subtle"
                  >
                    {imageEl}
                  </a>
                ) : imageEl ? (
                  <div className="block aspect-[4/3] w-full overflow-hidden bg-bg-subtle">
                    {imageEl}
                  </div>
                ) : null}
                <figcaption className="flex flex-wrap items-center justify-between gap-[8px] px-[12px] py-[10px] text-[12px] text-fg-secondary">
                  <div className="flex min-w-0 flex-wrap items-center gap-[6px]">
                    <span className="truncate font-medium text-fg-primary">
                      {copy.photoBy(photo.uploader_display_name)}
                    </span>
                    {photo.is_primary && (
                      <Badge variant="default">{copy.primaryBadge}</Badge>
                    )}
                    {photo.source === 'owner' && (
                      <Badge variant="secondary">{copy.ownerBadge}</Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-[6px]">
                    {isVerifiedOwner && !photo.is_primary && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="place-photo-set-primary"
                        disabled={settingPrimaryId === photo.id}
                        onClick={() => void handleSetPrimaryPhoto(photo.id)}
                      >
                        {settingPrimaryId === photo.id
                          ? copy.settingPrimaryButton
                          : copy.setPrimaryButton}
                      </Button>
                    )}
                    {photo.is_own && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={deletingId === photo.id}
                        onClick={() => void handleDeletePhoto(photo.id)}
                      >
                        {deletingId === photo.id
                          ? copy.deletingButton
                          : copy.deleteButton}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => handleOpenReport(photo)}
                    >
                      {copy.reportButton}
                    </Button>
                  </div>
                </figcaption>
              </figure>
            );
          })}
        </div>
      )}

      {myPhotos.length > 0 && (
        <div className="mb-[24px] rounded-[10px] border-[1px] border-solid border-border-default bg-bg-elevated p-[14px]">
          <h3 className="mt-0 mb-[10px] text-[14px] font-semibold text-fg-primary">
            {copy.myPendingHeading}
          </h3>
          <div className="flex flex-col gap-[10px]">
            {myPhotos.map((photo) => {
              const safeThumbUrl = safePlacePhotoUrl(photo.thumb_url);
              return (
                <div
                  key={photo.id}
                  className="flex flex-wrap items-center justify-between gap-[10px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-surface px-[10px] py-[8px]"
                >
                  <div className="flex items-center gap-[10px]">
                    {safeThumbUrl ? (
                      <img
                        src={safeThumbUrl}
                        alt={placeName}
                        width={64}
                        height={48}
                        loading="lazy"
                        decoding="async"
                        className="aspect-[4/3] h-[48px] w-[64px] rounded-[6px] object-cover"
                      />
                    ) : null}
                    <div className="flex flex-col gap-[2px] text-[12px]">
                      <Badge variant="secondary">
                        {photo.status === 'rejected'
                          ? copy.statusRejected
                          : copy.statusPending}
                      </Badge>
                      {photo.moderation_reason && (
                        <span className="text-fg-secondary">
                          {photo.moderation_reason}
                        </span>
                      )}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={deletingId === photo.id}
                    onClick={() => void handleDeletePhoto(photo.id)}
                  >
                    {deletingId === photo.id
                      ? copy.deletingButton
                      : copy.deleteButton}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <form
        onSubmit={(e) => void handleUploadSubmit(e)}
        className="rounded-[12px] border-[1px] border-solid border-border-default bg-bg-elevated p-[16px]"
      >
        <h3 className="mt-0 mb-[6px] text-[16px] font-semibold text-fg-primary">
          {copy.uploadHeading}
        </h3>
        <p className="mt-0 mb-[12px] text-[13px] text-fg-secondary">
          {copy.uploadHint}
        </p>

        {isVerifiedOwner && (
          <fieldset className="mb-[12px] border-0 p-0">
            <legend className="mb-[6px] text-[13px] font-medium text-fg-primary">
              {copy.uploadSourceLegend}
            </legend>
            <div className="flex flex-wrap gap-[10px]">
              <label className="flex cursor-pointer items-center gap-[6px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-surface px-[10px] py-[6px] text-[13px] text-fg-primary">
                <input
                  type="radio"
                  name={`${formId}-upload-source`}
                  value="owner"
                  checked={uploadSource === 'owner'}
                  onChange={() => setUploadSource('owner')}
                />
                <span>{copy.uploadSourceOwner}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-[6px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-surface px-[10px] py-[6px] text-[13px] text-fg-primary">
                <input
                  type="radio"
                  name={`${formId}-upload-source`}
                  value="review"
                  checked={uploadSource === 'review'}
                  onChange={() => setUploadSource('review')}
                />
                <span>{copy.uploadSourceReview}</span>
              </label>
            </div>
          </fieldset>
        )}

        <div className="mb-[12px]">
          <label
            htmlFor={`${formId}-files`}
            className="mb-[6px] block text-[13px] font-medium text-fg-primary"
          >
            {copy.selectFilesLabel}
          </label>
          <input
            ref={fileInputRef}
            id={`${formId}-files`}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            onChange={handleFileChange}
            className="block w-full text-[13px] text-fg-primary"
          />
          {selectedFiles.length > 0 && (
            <p className="mt-[6px] mb-0 text-[12px] text-fg-secondary">
              {copy.selectedCount(selectedFiles.length)}
            </p>
          )}
        </div>

        <label className="mb-[10px] flex cursor-pointer items-start gap-[8px] text-[13px] text-fg-primary">
          <input
            type="checkbox"
            checked={rightsGranted}
            onChange={(e) => setRightsGranted(e.target.checked)}
            className="mt-[3px]"
          />
          <span>{copy.rightsLabel}</span>
        </label>

        <p className="mt-0 mb-[12px] text-[12px] text-fg-secondary">
          {isVerifiedOwner && uploadSource === 'owner'
            ? copy.ownerModerationNote
            : copy.moderationNote}
        </p>

        {feedback && (
          <div
            role="status"
            className="mb-[12px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-surface px-[12px] py-[8px] text-[13px] text-fg-primary"
          >
            <span>{feedback.message}</span>
            {feedback.kind === 'auth' && (
              <>
                {' '}
                <IntentLink href="/login" className="font-semibold underline">
                  {copy.signInLink}
                </IntentLink>
              </>
            )}
          </div>
        )}

        <Button
          type="submit"
          disabled={uploading || selectedFiles.length === 0 || !rightsGranted}
        >
          {uploading ? copy.uploadingSubmit : copy.uploadSubmit}
        </Button>
      </form>

      <Dialog
        open={claimModalOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setClaimModalOpen(false);
        }}
        data-testid="place-claim-modal"
        className="w-[min(500px,calc(100vw-2rem))]"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div>
            <DialogTitle className="text-[16px]">
              {copy.claimModalTitle}
            </DialogTitle>
            <DialogDescription className="mt-[4px] text-[13px]">
              {copy.claimModalDescription}
            </DialogDescription>
          </div>
          <DialogClose
            aria-label={copy.closeLabel}
            className="h-auto w-auto rounded-[6px] border-[1px] border-solid border-border-default px-[8px] py-[4px] text-[12px]"
          >
            X
          </DialogClose>
        </DialogHeader>

        <form
          onSubmit={(e) => void handleSubmitClaim(e)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
            <fieldset className="mb-[14px] border-0 p-0">
              <legend className="mb-[8px] text-[13px] font-semibold text-fg-primary">
                {copy.claimMethodLegend}
              </legend>
              <div className="flex flex-col gap-[8px]">
                {CLAIM_METHODS.map((method) => {
                  const methodInputId = `${formId}-claim-method-${method}`;
                  return (
                    <div
                      key={method}
                      className="flex items-start gap-[8px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
                    >
                      <input
                        id={methodInputId}
                        type="radio"
                        name={`${formId}-claim-method`}
                        value={method}
                        checked={claimMethod === method}
                        onChange={() => setClaimMethod(method)}
                        className="mt-[3px]"
                      />
                      <div className="flex flex-col gap-[2px]">
                        <label
                          htmlFor={methodInputId}
                          className="cursor-pointer font-medium text-fg-primary"
                        >
                          {copy.claimMethodLabels[method]}
                        </label>
                        <span className="text-[12px] text-fg-secondary">
                          {copy.claimMethodHints[method](
                            claimState?.website_host ?? null
                          )}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </fieldset>

            <div className="mb-[12px]">
              <label
                htmlFor={`${formId}-claim-email`}
                className="mb-[6px] block text-[13px] font-medium text-fg-primary"
              >
                {copy.claimEmailLabel}
              </label>
              <input
                id={`${formId}-claim-email`}
                type="email"
                required
                value={claimEmail}
                onChange={(e) => setClaimEmail(e.target.value)}
                placeholder={copy.claimEmailPlaceholder(
                  claimState?.website_host ?? null
                )}
                className="w-full rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
              />
            </div>

            <div className="mb-[12px]">
              <label
                htmlFor={`${formId}-claim-note`}
                className="mb-[6px] block text-[13px] font-medium text-fg-primary"
              >
                {copy.claimNoteLabel}
              </label>
              <textarea
                id={`${formId}-claim-note`}
                value={claimNote}
                onChange={(e) => setClaimNote(e.target.value.slice(0, 500))}
                maxLength={500}
                rows={3}
                placeholder={copy.claimNotePlaceholder}
                className="w-full rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
              />
            </div>

            {claimDnsRecord && (
              <div
                data-testid="place-claim-dns-record"
                className="mb-[12px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated p-[12px] text-[13px] text-fg-primary"
              >
                <p className="mt-0 mb-[6px] font-semibold">
                  {copy.claimDnsHeading}
                </p>
                <p className="mt-0 mb-[8px] text-[12px] text-fg-secondary">
                  {copy.claimDnsInstructions(claimState?.website_host ?? null)}
                </p>
                <code className="block break-all rounded-[6px] border-[1px] border-solid border-border-default bg-bg-surface px-[10px] py-[8px] font-mono text-[12px] text-fg-primary">
                  {claimDnsRecord}
                </code>
              </div>
            )}

            {claimFeedback && (
              <div
                role="status"
                className="rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
              >
                <span>{claimFeedback.message}</span>
                {claimFeedback.kind === 'auth' && (
                  <>
                    {' '}
                    <IntentLink
                      href="/login"
                      className="font-semibold underline"
                    >
                      {copy.signInLink}
                    </IntentLink>
                  </>
                )}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setClaimModalOpen(false)}
            >
              {copy.closeLabel}
            </Button>
            <Button
              type="submit"
              data-testid="place-claim-submit"
              disabled={claimSubmitting || !claimEmail.trim()}
            >
              {claimSubmitting ? copy.claimSubmitting : copy.claimSubmit}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      <Dialog
        open={reportingPhoto !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) handleCloseReport();
        }}
        data-testid="place-photo-report-modal"
        className="w-[min(460px,calc(100vw-2rem))]"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div>
            <DialogTitle className="text-[16px]">
              {copy.reportModalTitle}
            </DialogTitle>
            <DialogDescription className="mt-[4px] text-[13px]">
              {copy.reportModalDescription}
            </DialogDescription>
          </div>
          <DialogClose
            aria-label={copy.closeLabel}
            className="h-auto w-auto rounded-[6px] border-[1px] border-solid border-border-default px-[8px] py-[4px] text-[12px]"
          >
            X
          </DialogClose>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
          <fieldset className="mb-[12px] border-0 p-0">
            <legend className="mb-[8px] text-[13px] font-semibold text-fg-primary">
              {copy.reportReasonLegend}
            </legend>
            <div className="flex flex-col gap-[8px]">
              {REPORT_REASONS.map((reason) => (
                <label
                  key={reason}
                  className="flex cursor-pointer items-center gap-[8px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
                >
                  <input
                    type="radio"
                    name={`${formId}-report-reason`}
                    value={reason}
                    checked={reportReason === reason}
                    onChange={() => setReportReason(reason)}
                  />
                  <span>{copy.reasons[reason]}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="mb-[12px]">
            <label
              htmlFor={`${formId}-report-note`}
              className="mb-[6px] block text-[13px] font-medium text-fg-primary"
            >
              {copy.reportNoteLabel}
            </label>
            <textarea
              id={`${formId}-report-note`}
              value={reportNote}
              onChange={(e) => setReportNote(e.target.value.slice(0, 280))}
              maxLength={280}
              rows={3}
              placeholder={copy.reportNotePlaceholder}
              className="w-full rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
            />
          </div>

          {reportFeedback && (
            <div
              role="status"
              className="rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
            >
              <span>{reportFeedback.message}</span>
              {reportFeedback.kind === 'auth' && (
                <>
                  {' '}
                  <IntentLink href="/login" className="font-semibold underline">
                    {copy.signInLink}
                  </IntentLink>
                </>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={handleCloseReport}>
            {copy.closeLabel}
          </Button>
          <Button
            type="button"
            disabled={reportSubmitting}
            onClick={() => void handleSubmitReport()}
          >
            {reportSubmitting ? copy.reportSubmitting : copy.reportSubmit}
          </Button>
        </DialogFooter>
      </Dialog>
    </Card>
  );
}
