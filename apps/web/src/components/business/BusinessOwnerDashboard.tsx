'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  BUSINESS_TYPES,
  LISTING_KINDS,
  LISTING_RELATIONSHIP_ROLES,
  SELLER_REPLY_MIN,
  defaultRelationshipRoleForBusinessType,
  normalizeBusinessDomain,
  type BusinessListingStatus,
  type BusinessType,
  type ListingKind,
  type ListingRelationshipRole,
  type OwnerBusinessListing,
  type OwnerBusinessReviewItem,
  type OwnerBusinessSummary,
  type OwnerLegacyClaim,
} from '@/lib/business-directory';
import StarRating from '@/components/elementary/StarRating';
import {
  resolveEffectiveReviewCount,
  resolveMarketplaceAverageRating5,
} from '@/lib/rating-score-resolvers';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  readSafeOwnProp,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  BUSINESS_LABELS_BY_LOCALE,
  listingStatusBadgeVariant,
  normalizeBusinessUiLocale,
  verificationStatusBadgeVariant,
  type BusinessUiLocale,
} from './business-labels';
import { BusinessIcon } from './BusinessIcon';

export interface BusinessOwnerDashboardProps {
  readonly locale: string;
}

type DashboardTab = 'listings' | 'claims' | 'reviews';
export type ListingStatusFilter = 'all' | BusinessListingStatus;

export interface BusinessListingsScope {
  readonly businessId: string;
  readonly statusFilter: ListingStatusFilter;
}

const LISTING_STATUS_FILTERS: readonly ListingStatusFilter[] = [
  'all',
  'draft',
  'pending_review',
  'approved',
  'rejected',
  'archived',
];

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface ApiErrorPayload {
  readonly ok?: boolean;
  readonly error?: string;
  readonly code?: string;
}

export interface BusinessWorkspaceApiPayload extends ApiErrorPayload {
  readonly data?: {
    readonly businesses?: OwnerBusinessSummary[];
    readonly legacy_claims?: OwnerLegacyClaim[];
    readonly reviews?: OwnerBusinessReviewItem[];
    readonly reviews_degraded?: boolean;
  };
}

export interface BusinessListingsApiPayload extends ApiErrorPayload {
  readonly data?: {
    readonly listings?: OwnerBusinessListing[];
  };
}

export type BusinessDashboardAuthState =
  | 'loading'
  | 'unauthenticated'
  | 'schema_unavailable'
  | 'listings_truncated'
  | 'memberships_truncated'
  | 'load_error'
  | 'authenticated';

export interface BusinessDashboardNotice {
  readonly kind: 'success' | 'warning' | 'error' | 'info';
  readonly message: string;
  readonly retryAction?: 'workspace' | 'listings';
  readonly preservedSuccessMessage?: string;
}

export function isSameBusinessListingsScope(
  a: BusinessListingsScope | null,
  b: BusinessListingsScope | null
): boolean {
  if (!a || !b) return false;
  return a.businessId === b.businessId && a.statusFilter === b.statusFilter;
}

export function resolveNextSelectedBusinessId(params: {
  readonly businesses: readonly OwnerBusinessSummary[];
  readonly currentId: string | null;
  readonly preferBusinessId?: string | null;
}): string | null {
  const { businesses, currentId, preferBusinessId } = params;
  if (
    preferBusinessId &&
    businesses.some((business) => business.id === preferBusinessId)
  ) {
    return preferBusinessId;
  }
  if (currentId && businesses.some((business) => business.id === currentId)) {
    return currentId;
  }
  return businesses[0]?.id ?? null;
}

export async function executePostMutationListingsRefresh(params: {
  readonly getActiveScope: () => BusinessListingsScope | null;
  readonly fetchListings: (
    businessId: string,
    statusFilter: ListingStatusFilter,
    preservedSuccessMessage?: string | null
  ) => Promise<void>;
  readonly preservedSuccessMessage?: string | null;
}): Promise<BusinessListingsScope | null> {
  const currentScope = params.getActiveScope();
  if (!currentScope) {
    return null;
  }
  await params.fetchListings(
    currentScope.businessId,
    currentScope.statusFilter,
    params.preservedSuccessMessage
  );
  return currentScope;
}

export type VisibleBusinessListingsState =
  | {
      readonly kind: 'loading';
      readonly listings: readonly OwnerBusinessListing[];
      readonly errorMessage: null;
    }
  | {
      readonly kind: 'error';
      readonly listings: readonly [];
      readonly errorMessage: string;
    }
  | {
      readonly kind: 'empty';
      readonly listings: readonly [];
      readonly errorMessage: null;
    }
  | {
      readonly kind: 'list';
      readonly listings: readonly OwnerBusinessListing[];
      readonly errorMessage: string | null;
    };

export function resolveVisibleBusinessListingsState(params: {
  readonly activeScope: BusinessListingsScope | null;
  readonly listings: readonly OwnerBusinessListing[];
  readonly listingsScope: BusinessListingsScope | null;
  readonly loadingListings: boolean;
  readonly listingsError: string | null;
  readonly listingsErrorScope?: BusinessListingsScope | null;
}): VisibleBusinessListingsState {
  const {
    activeScope,
    listings,
    listingsScope,
    loadingListings,
    listingsError,
    listingsErrorScope,
  } = params;

  if (!activeScope) {
    return { kind: 'empty', listings: [], errorMessage: null };
  }

  const scopeMatches = isSameBusinessListingsScope(listingsScope, activeScope);
  const scopedListings = scopeMatches
    ? listings.filter(
        (listing) =>
          listing.business_id === activeScope.businessId &&
          (activeScope.statusFilter === 'all' ||
            listing.status === activeScope.statusFilter)
      )
    : [];

  const errorApplies =
    listingsError !== null &&
    (listingsErrorScope === undefined ||
      isSameBusinessListingsScope(listingsErrorScope, activeScope));
  const activeError = errorApplies ? listingsError : null;

  if (loadingListings) {
    return {
      kind: 'loading',
      listings: scopedListings,
      errorMessage: null,
    };
  }

  if (activeError !== null) {
    if (scopedListings.length > 0) {
      return {
        kind: 'list',
        listings: scopedListings,
        errorMessage: activeError,
      };
    }
    return {
      kind: 'error',
      listings: [],
      errorMessage: activeError,
    };
  }

  if (!scopeMatches) {
    return {
      kind: 'loading',
      listings: [],
      errorMessage: null,
    };
  }

  if (scopedListings.length === 0) {
    return {
      kind: 'empty',
      listings: [],
      errorMessage: null,
    };
  }

  return {
    kind: 'list',
    listings: scopedListings,
    errorMessage: null,
  };
}

export type BusinessWorkspaceResponseOutcome =
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'listings_truncated' }
  | { readonly kind: 'memberships_truncated' }
  | { readonly kind: 'schema_unavailable' }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly payload: ApiErrorPayload | null;
    }
  | {
      readonly kind: 'authenticated';
      readonly businesses: readonly OwnerBusinessSummary[];
      readonly legacyClaims: readonly OwnerLegacyClaim[];
      readonly reviews: readonly OwnerBusinessReviewItem[];
      readonly reviewsDegraded: boolean;
    };

export const MAX_BUSINESS_JSON_BYTES = 1_048_576;
const MAX_BUSINESS_CONTENT_TYPE_LENGTH = 512;
const ABORTED_BUSINESS_READ = Symbol('aborted_business_read');

function noopBusiness(): void {}

function hasOwnProtoKey(value: object): boolean {
  try {
    return Object.hasOwn(value, '__proto__');
  } catch {
    return true;
  }
}

function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && !hasOwnProtoKey(value);
}

export function createTrackedMutationController(
  registry: Set<AbortController>
): {
  readonly controller: AbortController;
  readonly release: () => void;
} {
  const controller = new AbortController();
  registry.add(controller);
  return {
    controller,
    release: () => {
      registry.delete(controller);
    },
  };
}

export function abortTrackedMutationControllers(
  registry: Set<AbortController>
): void {
  const pending = [...registry];
  registry.clear();
  for (const controller of pending) {
    try {
      controller.abort();
    } catch {
      // Ignore abort errors during teardown.
    }
  }
}

export function resolveBusinessWorkspaceResponse(
  status: number,
  ok: boolean,
  payload: BusinessWorkspaceApiPayload | null
): BusinessWorkspaceResponseOutcome {
  if (status === 401) {
    return { kind: 'unauthenticated' };
  }
  if (status === 204 || status === 205) {
    return { kind: 'error', status, payload: null };
  }
  const safePayload = isPlainJsonRecord(payload) ? payload : null;
  // Check BUSINESS_LISTINGS_TRUNCATED and WORKSPACE_MEMBERSHIPS_TRUNCATED
  // before the generic HTTP 503 schema-rollout fallback so owners hitting a
  // workspace pagination cap receive a clear, actionable error instead of a
  // misleading database rollout message.
  if (
    safePayload !== null &&
    Object.hasOwn(safePayload, 'code') &&
    payload?.code === 'BUSINESS_LISTINGS_TRUNCATED'
  ) {
    return { kind: 'listings_truncated' };
  }
  if (
    safePayload !== null &&
    Object.hasOwn(safePayload, 'code') &&
    payload?.code === 'WORKSPACE_MEMBERSHIPS_TRUNCATED'
  ) {
    return { kind: 'memberships_truncated' };
  }
  if (status === 503) {
    return { kind: 'schema_unavailable' };
  }
  if (
    !ok ||
    safePayload === null ||
    !Object.hasOwn(safePayload, 'ok') ||
    safePayload.ok !== true
  ) {
    return { kind: 'error', status, payload };
  }
  const data: unknown = Object.hasOwn(safePayload, 'data')
    ? safePayload.data
    : undefined;
  if (
    !isPlainJsonRecord(data) ||
    !Object.hasOwn(data, 'businesses') ||
    !Array.isArray(data.businesses) ||
    (Object.hasOwn(data, 'legacy_claims') &&
      data.legacy_claims !== undefined &&
      !Array.isArray(data.legacy_claims)) ||
    (Object.hasOwn(data, 'reviews') &&
      data.reviews !== undefined &&
      !Array.isArray(data.reviews))
  ) {
    return { kind: 'error', status, payload };
  }
  const legacyClaims =
    Object.hasOwn(data, 'legacy_claims') && Array.isArray(data.legacy_claims)
      ? (data.legacy_claims as readonly OwnerLegacyClaim[])
      : [];
  const reviews =
    Object.hasOwn(data, 'reviews') && Array.isArray(data.reviews)
      ? (data.reviews as readonly OwnerBusinessReviewItem[])
      : [];
  const reviewsDegraded =
    Object.hasOwn(data, 'reviews_degraded') && data.reviews_degraded === true;
  return {
    kind: 'authenticated',
    businesses: data.businesses as readonly OwnerBusinessSummary[],
    legacyClaims,
    reviews,
    reviewsDegraded,
  };
}

export type BusinessWorkspaceFetchEvent =
  | {
      readonly kind: 'response';
      readonly outcome: BusinessWorkspaceResponseOutcome;
      readonly errorMessage: string;
    }
  | {
      readonly kind: 'network_error';
      readonly errorMessage: string;
    };

export type BusinessWorkspaceTransitionResult =
  | {
      readonly nextAuthState: 'authenticated';
      readonly preserveWorkspaceData: false;
      readonly businesses: readonly OwnerBusinessSummary[];
      readonly legacyClaims: readonly OwnerLegacyClaim[];
      readonly reviews: readonly OwnerBusinessReviewItem[];
      readonly reviewsDegraded: boolean;
      readonly loadErrorMessage: null;
      readonly notice: null;
      readonly clearErrorNotice: true;
    }
  | {
      readonly nextAuthState: 'authenticated';
      readonly preserveWorkspaceData: true;
      readonly loadErrorMessage: null;
      readonly notice: BusinessDashboardNotice;
      readonly clearErrorNotice: false;
    }
  | {
      readonly nextAuthState: 'load_error';
      readonly preserveWorkspaceData: false;
      readonly reviewsDegraded: false;
      readonly loadErrorMessage: string;
      readonly notice: null;
      readonly clearErrorNotice: true;
    }
  | {
      readonly nextAuthState:
        | 'unauthenticated'
        | 'schema_unavailable'
        | 'listings_truncated'
        | 'memberships_truncated';
      readonly preserveWorkspaceData: false;
      readonly reviewsDegraded: false;
      readonly loadErrorMessage: null;
      readonly notice: null;
      readonly clearErrorNotice: true;
    };

export function resolveBusinessWorkspaceStateTransition(
  currentAuthState: BusinessDashboardAuthState,
  event: BusinessWorkspaceFetchEvent
): BusinessWorkspaceTransitionResult {
  if (event.kind === 'network_error') {
    if (currentAuthState === 'authenticated') {
      return {
        nextAuthState: 'authenticated',
        preserveWorkspaceData: true,
        loadErrorMessage: null,
        notice: {
          kind: 'error',
          message: event.errorMessage,
          retryAction: 'workspace',
        },
        clearErrorNotice: false,
      };
    }
    return {
      nextAuthState: 'load_error',
      preserveWorkspaceData: false,
      reviewsDegraded: false,
      loadErrorMessage: event.errorMessage,
      notice: null,
      clearErrorNotice: true,
    };
  }

  const { outcome } = event;

  if (outcome.kind === 'unauthenticated') {
    return {
      nextAuthState: 'unauthenticated',
      preserveWorkspaceData: false,
      reviewsDegraded: false,
      loadErrorMessage: null,
      notice: null,
      clearErrorNotice: true,
    };
  }
  if (outcome.kind === 'listings_truncated') {
    return {
      nextAuthState: 'listings_truncated',
      preserveWorkspaceData: false,
      reviewsDegraded: false,
      loadErrorMessage: null,
      notice: null,
      clearErrorNotice: true,
    };
  }
  if (outcome.kind === 'memberships_truncated') {
    return {
      nextAuthState: 'memberships_truncated',
      preserveWorkspaceData: false,
      reviewsDegraded: false,
      loadErrorMessage: null,
      notice: null,
      clearErrorNotice: true,
    };
  }
  if (outcome.kind === 'schema_unavailable') {
    if (currentAuthState === 'authenticated') {
      return {
        nextAuthState: 'authenticated',
        preserveWorkspaceData: true,
        loadErrorMessage: null,
        notice: {
          kind: 'error',
          message: event.errorMessage,
          retryAction: 'workspace',
        },
        clearErrorNotice: false,
      };
    }
    return {
      nextAuthState: 'schema_unavailable',
      preserveWorkspaceData: false,
      reviewsDegraded: false,
      loadErrorMessage: null,
      notice: null,
      clearErrorNotice: true,
    };
  }
  if (outcome.kind === 'error') {
    if (currentAuthState === 'authenticated') {
      return {
        nextAuthState: 'authenticated',
        preserveWorkspaceData: true,
        loadErrorMessage: null,
        notice: {
          kind: 'error',
          message: event.errorMessage,
          retryAction: 'workspace',
        },
        clearErrorNotice: false,
      };
    }
    return {
      nextAuthState: 'load_error',
      preserveWorkspaceData: false,
      reviewsDegraded: false,
      loadErrorMessage: event.errorMessage,
      notice: null,
      clearErrorNotice: true,
    };
  }

  return {
    nextAuthState: 'authenticated',
    preserveWorkspaceData: false,
    businesses: outcome.businesses,
    legacyClaims: outcome.legacyClaims,
    reviews: outcome.reviews,
    reviewsDegraded: outcome.reviewsDegraded,
    loadErrorMessage: null,
    notice: null,
    clearErrorNotice: true,
  };
}

type ReadableFetchResponse = Pick<Response, 'json'> & {
  readonly status?: number;
  readonly headers?: Pick<Headers, 'get'> | null;
  readonly body?: {
    readonly cancel?: () => unknown;
    readonly getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
  } | null;
  readonly text?: () => Promise<string>;
};

function hasNonJsonContentType(res: ReadableFetchResponse): boolean {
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
    trimmed.length > MAX_BUSINESS_CONTENT_TYPE_LENGTH ||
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
  res: ReadableFetchResponse,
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
  const abortPromise: Promise<typeof ABORTED_BUSINESS_READ> | null = signal
    ? new Promise<typeof ABORTED_BUSINESS_READ>((resolve) => {
        if (signal.aborted) {
          resolve(ABORTED_BUSINESS_READ);
          return;
        }
        onAbort = () => {
          resolve(ABORTED_BUSINESS_READ);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  try {
    const workPromise = Promise.resolve(work());
    if (abortPromise) {
      workPromise.then(noopBusiness, noopBusiness);
      const raced = await Promise.race([workPromise, abortPromise]);
      if (raced === ABORTED_BUSINESS_READ || signal?.aborted) {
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

export async function readJsonPayloadSafely<T>(
  res: ReadableFetchResponse,
  signal?: AbortSignal,
  maxBytes: number = MAX_BUSINESS_JSON_BYTES
): Promise<T | null> {
  if (!res) {
    return null;
  }
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return null;
  }
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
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
  if (hasOversizedContentLength(res, maxBytes)) {
    cancelUnreadResponseBody(res);
    return null;
  }

  let hasStreamBody = false;
  let bodyIsNullish = false;
  try {
    const body = res.body;
    bodyIsNullish = body == null;
    hasStreamBody = !bodyIsNullish && typeof body?.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return null;
  }

  let hasTextMethod = false;
  if (bodyIsNullish) {
    try {
      hasTextMethod = typeof res.text === 'function';
    } catch {
      cancelUnreadResponseBody(res);
      return null;
    }
  }

  let parsed: unknown;
  if (hasStreamBody || (bodyIsNullish && hasTextMethod)) {
    const bounded = await readBoundedJsonResponse(
      res as unknown as Response,
      maxBytes,
      signal
    );
    if (!bounded.ok) {
      cancelUnreadResponseBody(res);
      return null;
    }
    parsed = bounded.value;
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
      const raced = await raceWithAbortSignal(
        () => (jsonFn as (this: unknown) => Promise<unknown>).call(res),
        signal
      );
      if (raced.aborted) {
        cancelUnreadResponseBody(res);
        return null;
      }
      parsed = raced.value;
    } catch {
      cancelUnreadResponseBody(res);
      return null;
    }
  }

  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return null;
  }
  if (!isPlainJsonRecord(parsed)) {
    return null;
  }
  return parsed as T;
}

export type BusinessListingsFetchOutcome =
  | { readonly kind: 'ok'; readonly listings: readonly OwnerBusinessListing[] }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'stale' }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly payload: ApiErrorPayload | null;
      readonly preserveListings: true;
    };

export async function executeBusinessListingsFetch(params: {
  readonly businessId: string;
  readonly statusFilter: ListingStatusFilter;
  readonly controller: AbortController;
  readonly isStale: () => boolean;
  readonly fetchFn?: typeof fetch;
}): Promise<BusinessListingsFetchOutcome> {
  const searchParams = new URLSearchParams();
  searchParams.set('business_id', params.businessId);
  if (params.statusFilter !== 'all') {
    searchParams.set('status', params.statusFilter);
  }
  const url = `/api/v1/rate/business/listings?${searchParams.toString()}`;

  try {
    const res = params.fetchFn
      ? await params.fetchFn(url, {
          method: 'GET',
          cache: 'no-store',
          redirect: 'error',
          signal: params.controller.signal,
        })
      : await fetch(url, {
          method: 'GET',
          cache: 'no-store',
          redirect: 'error',
          signal: params.controller.signal,
        });

    if (params.isStale() || params.controller.signal.aborted) {
      cancelUnreadResponseBody(res);
      return { kind: 'stale' };
    }

    if (res.status === 401) {
      cancelUnreadResponseBody(res);
      return { kind: 'unauthenticated' };
    }

    if (res.status === 204 || res.status === 205) {
      cancelUnreadResponseBody(res);
      return {
        kind: 'error',
        status: res.status,
        payload: null,
        preserveListings: true,
      };
    }

    const json = await readJsonPayloadSafely<BusinessListingsApiPayload>(
      res,
      params.controller.signal
    );

    if (params.isStale() || params.controller.signal.aborted) {
      cancelUnreadResponseBody(res);
      return { kind: 'stale' };
    }

    const listingsData =
      isPlainJsonRecord(json) &&
      Object.hasOwn(json, 'ok') &&
      json.ok === true &&
      Object.hasOwn(json, 'data') &&
      isPlainJsonRecord(json.data) &&
      Object.hasOwn(json.data, 'listings') &&
      Array.isArray(json.data.listings)
        ? (json.data.listings as readonly OwnerBusinessListing[])
        : null;

    if (!res.ok || listingsData === null) {
      cancelUnreadResponseBody(res);
      return {
        kind: 'error',
        status: res.status,
        payload: json,
        preserveListings: true,
      };
    }

    return {
      kind: 'ok',
      listings: listingsData,
    };
  } catch {
    if (params.isStale() || params.controller.signal.aborted) {
      return { kind: 'stale' };
    }
    return {
      kind: 'error',
      status: 0,
      payload: null,
      preserveListings: true,
    };
  }
}

export type BusinessMutationResponseOutcome<T extends ApiErrorPayload> =
  | { readonly kind: 'aborted' }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'ok'; readonly payload: T }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly payload: T | null;
    };

export async function parseBusinessMutationResponse<
  T extends ApiErrorPayload = ApiErrorPayload,
>(
  res: Pick<Response, 'ok' | 'status' | 'json'> & {
    readonly headers?: Pick<Headers, 'get'> | null;
    readonly body?: {
      readonly cancel?: () => unknown;
      readonly getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
    } | null;
    readonly text?: () => Promise<string>;
  },
  signal?: AbortSignal
): Promise<BusinessMutationResponseOutcome<T>> {
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return { kind: 'aborted' };
  }
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'unauthenticated' };
  }
  if (res.status === 204 || res.status === 205) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', status: res.status, payload: null };
  }
  const json = await readJsonPayloadSafely<T>(res, signal);
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return { kind: 'aborted' };
  }
  if (
    !res.ok ||
    !isPlainJsonRecord(json) ||
    !Object.hasOwn(json, 'ok') ||
    json.ok !== true
  ) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', status: res.status, payload: json };
  }
  return { kind: 'ok', payload: json };
}

interface DashboardCopy {
  readonly eyebrow: string;
  readonly pageTitle: string;
  readonly pageSubtitle: string;
  readonly refreshButton: string;
  readonly retryButton: string;
  readonly loadingWorkspace: string;
  readonly unauthTitle: string;
  readonly unauthSubtitle: string;
  readonly unauthBenefits: readonly {
    readonly title: string;
    readonly description: string;
  }[];
  readonly loginCta: string;
  readonly registerCta: string;
  readonly directoryCta: string;
  readonly schemaUnavailableTitle: string;
  readonly schemaUnavailableDescription: string;
  readonly loadErrorTitle: string;
  readonly loadErrorDescription: string;
  readonly listingsTruncatedTitle: string;
  readonly listingsTruncatedDescription: string;
  readonly membershipsTruncatedTitle: string;
  readonly membershipsTruncatedDescription: string;
  readonly reviewsDegradedWarning: string;
  readonly emptyWorkspaceTitle: string;
  readonly emptyWorkspaceDescription: string;
  readonly createBusinessButton: string;
  readonly editBusinessButton: string;
  readonly viewPublicProfile: string;
  readonly domainVerifiedBadge: string;
  readonly switcherLabel: string;
  readonly statTotal: string;
  readonly statApproved: string;
  readonly statPending: string;
  readonly statDraft: string;
  readonly tabListings: string;
  readonly tabClaims: string;
  readonly tabReviews: string;
  readonly allStatusesLabel: string;
  readonly createListingButton: string;
  readonly linkExistingButton: string;
  readonly loadingListings: string;
  readonly emptyListings: string;
  readonly listingsLoadErrorTitle: string;
  readonly listingsLoadErrorDescription: string;
  readonly refreshAfterSaveFailedSuffix: (detail?: string | null) => string;
  readonly submitForReviewButton: string;
  readonly editDraftButton: string;
  readonly archiveButton: string;
  readonly viewLivePageButton: string;
  readonly managePhotosButton: string;
  readonly moderationNoteLabel: string;
  readonly linkedItemLabel: string;
  readonly priceLabel: string;
  readonly emptyClaims: string;
  readonly linkClaimToBusinessButton: string;
  readonly claimLinkedBadge: string;
  readonly claimEmailLabel: string;
  readonly claimMethodLabel: string;
  readonly emptyReviews: string;
  readonly verifyBeforeReplyHint: string;
  readonly officialReplyLabel: string;
  readonly replyPlaceholder: string;
  readonly sendReplyButton: string;
  readonly updateReplyButton: string;
  readonly replySavedSuccess: string;
  readonly replyTooShortError: string;
  readonly createBusinessDialogTitle: string;
  readonly editBusinessDialogTitle: string;
  readonly businessDialogDescription: string;
  readonly websiteUrlLabel: string;
  readonly websiteUrlPlaceholder: string;
  readonly normalizedDomainPreview: (domain: string) => string;
  readonly invalidDomainPreview: string;
  readonly businessNameLabel: string;
  readonly businessNamePlaceholder: string;
  readonly legalNameLabel: string;
  readonly legalNamePlaceholder: string;
  readonly primaryTypeLabel: string;
  readonly hybridRolesLegend: string;
  readonly hybridRolesHint: string;
  readonly contactEmailLabel: string;
  readonly contactPhoneLabel: string;
  readonly taxIdLabel: string;
  readonly descriptionLabel: string;
  readonly descriptionPlaceholder: string;
  readonly saveBusinessButton: string;
  readonly savingButton: string;
  readonly closeLabel: string;
  readonly cancelLabel: string;
  readonly createListingDialogTitle: string;
  readonly editListingDialogTitle: string;
  readonly listingDialogDescription: string;
  readonly listingKindLabel: string;
  readonly relationshipRoleLabel: string;
  readonly listingTitleLabel: string;
  readonly listingTitlePlaceholder: string;
  readonly categorySlugLabel: string;
  readonly categorySlugPlaceholder: string;
  readonly summaryLabel: string;
  readonly summaryPlaceholder: string;
  readonly listingWebsiteLabel: string;
  readonly addressLabel: string;
  readonly provinceLabel: string;
  readonly priceVndLabel: string;
  readonly saveDraftButton: string;
  readonly submitListingButton: string;
  readonly saveChangesButton: string;
  readonly linkItemDialogTitle: string;
  readonly linkItemDialogDescription: string;
  readonly itemSlugOrIdLabel: string;
  readonly itemSlugOrIdPlaceholder: string;
  readonly optionalTitleLabel: string;
  readonly confirmLinkButton: string;
  readonly businessCreatedSuccess: string;
  readonly businessUpdatedSuccess: string;
  readonly listingCreatedSuccess: string;
  readonly listingUpdatedSuccess: string;
  readonly listingSubmittedSuccess: string;
  readonly listingArchivedSuccess: string;
  readonly domainConflictError: string;
  readonly exclusiveRoleConflictError: string;
  readonly listingExistsError: string;
  readonly itemNotFoundError: string;
  readonly genericError: string;
  readonly roleReadOnlyHint: string;
}

const COPY_BY_LOCALE: Record<BusinessUiLocale, DashboardCopy> = {
  vi: {
    eyebrow: 'Cổng Doanh nghiệp Rate',
    pageTitle: 'Bảng điều khiển Chủ doanh nghiệp',
    pageSubtitle:
      'Một doanh nghiệp có thể sở hữu và liên kết nhiều sản phẩm, dịch vụ, địa điểm với nhiều vai trò linh hoạt (hãng sản xuất, đại lý, nhà phân phối, đơn vị vận hành).',
    refreshButton: 'Làm mới',
    retryButton: 'Thử lại',
    loadingWorkspace: 'Đang tải không gian làm việc doanh nghiệp...',
    unauthTitle: 'Đăng nhập để quản trị hồ sơ doanh nghiệp trên Rate',
    unauthSubtitle:
      'Xác minh thương hiệu qua tên miền website chính thức theo chuẩn Trustpilot, quản lý danh mục mục liên kết và phản hồi trực tiếp khách hàng.',
    unauthBenefits: [
      {
        title: 'Định danh chính thức qua Website',
        description:
          'Tên miền website là điểm nhận diện minh bạch giúp khách hàng phân biệt doanh nghiệp thật và trang giả mạo.',
      },
      {
        title: '1 Doanh nghiệp - Nhiều mục & Đa vai trò',
        description:
          'Đăng mới hoặc liên kết nhiều sản phẩm, dịch vụ, địa điểm dưới nhiều vai trò: hãng sản xuất, đại lý ủy quyền, nhà phân phối hay đơn vị vận hành.',
      },
      {
        title: 'Phản hồi đánh giá chính thức',
        description:
          'Trả lời công khai các đánh giá của khách hàng dưới danh nghĩa doanh nghiệp đã xác minh và quản lý hình ảnh địa điểm.',
      },
    ],
    loginCta: 'Đăng nhập tài khoản',
    registerCta: 'Tạo tài khoản mới',
    directoryCta: 'Xem Danh bạ Doanh nghiệp',
    schemaUnavailableTitle: 'Dịch vụ Cổng Doanh nghiệp đang được đồng bộ',
    schemaUnavailableDescription:
      'Cơ sở dữ liệu doanh nghiệp đang hoàn tất triển khai. Vui lòng thử lại sau ít phút.',
    loadErrorTitle: 'Không thể tải không gian làm việc doanh nghiệp',
    loadErrorDescription:
      'Đã xảy ra lỗi tạm thời khi kết nối tới máy chủ Rate. Hồ sơ doanh nghiệp của bạn không bị ảnh hưởng. Vui lòng thử lại.',
    listingsTruncatedTitle:
      'Số lượng mục vượt quá giới hạn tải của bảng điều khiển',
    listingsTruncatedDescription:
      'Không gian làm việc doanh nghiệp hiện vượt quá giới hạn phân trang của bảng điều khiển nên hệ thống tạm ngừng hiển thị số liệu chưa đầy đủ. Vui lòng thử làm mới hoặc liên hệ đội ngũ hỗ trợ Rate để được hỗ trợ tài khoản quy mô lớn.',
    membershipsTruncatedTitle:
      'Số lượng doanh nghiệp vượt quá giới hạn tải của bảng điều khiển',
    membershipsTruncatedDescription:
      'Tài khoản hiện quản lý số lượng doanh nghiệp vượt quá giới hạn phân trang của bảng điều khiển nên hệ thống tạm ngừng tải danh sách chưa đầy đủ. Vui lòng thử làm mới hoặc liên hệ đội ngũ hỗ trợ Rate để được hỗ trợ tài khoản quy mô lớn.',
    reviewsDegradedWarning:
      'Một phần đánh giá khách hàng chưa thể tải đầy đủ do lỗi truy vấn tạm thời hoặc vượt giới hạn hộp thư. Nhấn Làm mới để thử lại.',
    emptyWorkspaceTitle: 'Bạn chưa có hồ sơ doanh nghiệp nào',
    emptyWorkspaceDescription:
      'Tạo hồ sơ doanh nghiệp đầu tiên với tên miền website chính thức để bắt đầu đăng tải hoặc liên kết sản phẩm, dịch vụ và địa điểm.',
    createBusinessButton: 'Tạo hồ sơ doanh nghiệp',
    editBusinessButton: 'Sửa hồ sơ',
    viewPublicProfile: 'Trang công khai',
    domainVerifiedBadge: 'Tên miền đã xác thực',
    switcherLabel: 'Chọn doanh nghiệp đang quản lý',
    statTotal: 'Tổng mục',
    statApproved: 'Đã duyệt',
    statPending: 'Chờ duyệt',
    statDraft: 'Bản nháp',
    tabListings: 'Mục & Danh sách liên kết',
    tabClaims: 'Xác minh cũ (Claims)',
    tabReviews: 'Phản hồi đánh giá',
    allStatusesLabel: 'Tất cả',
    createListingButton: 'Tạo mục mới',
    linkExistingButton: 'Liên kết mục có sẵn',
    loadingListings: 'Đang tải danh sách mục liên kết...',
    emptyListings:
      'Chưa có mục nào trong bộ lọc này. Bạn có thể tạo mục mới hoặc liên kết mục đã có trên Rate.',
    listingsLoadErrorTitle: 'Không thể tải danh sách mục liên kết',
    listingsLoadErrorDescription:
      'Đã xảy ra lỗi tạm thời khi tải các mục cho bộ lọc hiện tại. Dữ liệu của bạn không bị ảnh hưởng. Vui lòng thử lại.',
    refreshAfterSaveFailedSuffix: (detail) =>
      detail
        ? `Tuy nhiên, không thể làm mới dữ liệu hiển thị (${detail}). Nhấn Thử lại để đồng bộ.`
        : 'Tuy nhiên, không thể làm mới dữ liệu hiển thị lúc này. Nhấn Thử lại để đồng bộ.',
    submitForReviewButton: 'Gửi duyệt',
    editDraftButton: 'Chỉnh sửa',
    archiveButton: 'Lưu trữ',
    viewLivePageButton: 'Xem trang công khai',
    managePhotosButton: 'Quản lý ảnh',
    moderationNoteLabel: 'Ghi chú kiểm duyệt',
    linkedItemLabel: 'Mục danh mục',
    priceLabel: 'Giá tham khảo',
    emptyClaims:
      'Bạn chưa có yêu cầu xác minh địa điểm cũ nào. Nếu đã xác minh trước đây, bạn có thể liên kết ngay vào doanh nghiệp tại đây.',
    linkClaimToBusinessButton: 'Liên kết vào doanh nghiệp này',
    claimLinkedBadge: 'Đã liên kết doanh nghiệp',
    claimEmailLabel: 'Email doanh nghiệp',
    claimMethodLabel: 'Phương thức',
    emptyReviews:
      'Chưa có đánh giá khách hàng nào trên các mục đã duyệt của doanh nghiệp này.',
    verifyBeforeReplyHint:
      'Doanh nghiệp cần ở trạng thái Đã xác minh để gửi phản hồi chính thức tới khách hàng.',
    officialReplyLabel: 'Phản hồi chính thức từ doanh nghiệp',
    replyPlaceholder: 'Nhập phản hồi chuyên nghiệp gửi khách hàng...',
    sendReplyButton: 'Gửi phản hồi',
    updateReplyButton: 'Cập nhật phản hồi',
    replySavedSuccess: 'Đã lưu phản hồi chính thức của doanh nghiệp.',
    replyTooShortError: `Phản hồi cần tối thiểu ${SELLER_REPLY_MIN} ký tự.`,
    createBusinessDialogTitle: 'Đăng ký hồ sơ doanh nghiệp mới',
    editBusinessDialogTitle: 'Cập nhật hồ sơ doanh nghiệp',
    businessDialogDescription:
      'Nhập tên miền website chính thức và chọn các vai trò hoạt động thực tế của doanh nghiệp.',
    websiteUrlLabel: 'Website chính thức',
    websiteUrlPlaceholder: 'https://congtycuaban.vn',
    normalizedDomainPreview: (domain) => `Tên miền định danh: ${domain}`,
    invalidDomainPreview:
      'Vui lòng nhập tên miền công khai hợp lệ (không dùng localhost hoặc địa chỉ IP).',
    businessNameLabel: 'Tên doanh nghiệp / Thương hiệu',
    businessNamePlaceholder: 'Ví dụ: CellphoneS, Tập đoàn Hòa Phát...',
    legalNameLabel: 'Tên pháp lý (tùy chọn)',
    legalNamePlaceholder: 'Công ty TNHH / Cổ phần...',
    primaryTypeLabel: 'Loại hình chính',
    hybridRolesLegend: 'Các vai trò hoạt động (chọn nhiều)',
    hybridRolesHint:
      'Loại hình chính luôn được giữ trong danh sách vai trò hoạt động.',
    contactEmailLabel: 'Email liên hệ (tùy chọn)',
    contactPhoneLabel: 'Số điện thoại (tùy chọn)',
    taxIdLabel: 'Mã số thuế (tùy chọn)',
    descriptionLabel: 'Giới thiệu ngắn về doanh nghiệp',
    descriptionPlaceholder:
      'Mô tả lĩnh vực kinh doanh, dòng sản phẩm, dịch vụ hoặc chuỗi địa điểm chính...',
    saveBusinessButton: 'Lưu hồ sơ doanh nghiệp',
    savingButton: 'Đang lưu...',
    closeLabel: 'Đóng',
    cancelLabel: 'Hủy',
    createListingDialogTitle: 'Tạo mục mới cho doanh nghiệp',
    editListingDialogTitle: 'Chỉnh sửa mục doanh nghiệp',
    listingDialogDescription:
      'Tạo bản nháp hoặc gửi duyệt một sản phẩm, dịch vụ, địa điểm mới thuộc doanh nghiệp của bạn.',
    listingKindLabel: 'Phân loại mục',
    relationshipRoleLabel: 'Vai trò của doanh nghiệp với mục này',
    listingTitleLabel: 'Tên sản phẩm / dịch vụ / địa điểm',
    listingTitlePlaceholder: 'Ví dụ: Dịch vụ bảo hành chính hãng 24h...',
    categorySlugLabel: 'Slug danh mục (tùy chọn)',
    categorySlugPlaceholder: 'smartphones, cafes, restaurants...',
    summaryLabel: 'Mô tả ngắn',
    summaryPlaceholder: 'Thông tin nổi bật, phạm vi phục vụ hoặc chính sách...',
    listingWebsiteLabel: 'URL chi tiết (tùy chọn)',
    addressLabel: 'Địa chỉ (tùy chọn)',
    provinceLabel: 'Tỉnh / Thành phố (tùy chọn)',
    priceVndLabel: 'Giá tham khảo (VND, tùy chọn)',
    saveDraftButton: 'Lưu nháp',
    submitListingButton: 'Gửi kiểm duyệt',
    saveChangesButton: 'Lưu thay đổi',
    linkItemDialogTitle: 'Liên kết mục đã có trên Rate',
    linkItemDialogDescription:
      'Nhập slug hoặc mã UUID của sản phẩm, dịch vụ, địa điểm hiện có để gắn vai trò doanh nghiệp.',
    itemSlugOrIdLabel: 'Slug hoặc UUID của mục',
    itemSlugOrIdPlaceholder: 'iphone-16-pro-max hoặc UUID...',
    optionalTitleLabel: 'Tên hiển thị tùy chỉnh (tùy chọn)',
    confirmLinkButton: 'Liên kết mục',
    businessCreatedSuccess:
      'Đã tạo hồ sơ doanh nghiệp ở trạng thái Chờ duyệt. Quản trị viên sẽ xác minh sớm.',
    businessUpdatedSuccess: 'Đã cập nhật thông tin doanh nghiệp thành công.',
    listingCreatedSuccess: 'Đã tạo mục mới cho doanh nghiệp.',
    listingUpdatedSuccess: 'Đã cập nhật mục thành công.',
    listingSubmittedSuccess: 'Đã gửi mục lên hàng đợi kiểm duyệt.',
    listingArchivedSuccess: 'Đã lưu trữ mục khỏi danh sách hoạt động.',
    domainConflictError:
      'Tên miền website này đã được xác minh cho một doanh nghiệp khác (409).',
    exclusiveRoleConflictError:
      'Vai trò độc quyền này đã thuộc về một doanh nghiệp đã duyệt khác trên cùng mục (409).',
    listingExistsError:
      'Doanh nghiệp đã có liên kết với cùng mục và vai trò này (409).',
    itemNotFoundError: 'Không tìm thấy mục tương ứng trong danh mục Rate.',
    genericError: 'Không thể thực hiện thao tác. Vui lòng thử lại.',
    roleReadOnlyHint:
      'Vai trò thành viên hiện tại của bạn chỉ hỗ trợ xem hoặc phản hồi đánh giá.',
  },
  en: {
    eyebrow: 'Rate Business Portal',
    pageTitle: 'Business Owner Dashboard',
    pageSubtitle:
      'One business workspace can own and link multiple products, services, and places across hybrid roles (manufacturer, brand, authorized seller, distributor, operator).',
    refreshButton: 'Refresh',
    retryButton: 'Try again',
    loadingWorkspace: 'Loading your business workspace...',
    unauthTitle: 'Sign in to manage your business profile on Rate',
    unauthSubtitle:
      'Anchor your Trustpilot-style identity with your official website domain, manage related listings, and reply officially to customer reviews.',
    unauthBenefits: [
      {
        title: 'Official Website Domain Identity',
        description:
          'Your website domain serves as the primary trust anchor so customers immediately recognize the verified organization.',
      },
      {
        title: '1 Business - Many Listings & Hybrid Roles',
        description:
          'Submit new entries or link existing products, services, and places with distinct roles such as manufacturer, authorized seller, distributor, or operator.',
      },
      {
        title: 'Official Customer Review Replies',
        description:
          'Respond publicly to customer feedback as a verified business and keep your place gallery up to date.',
      },
    ],
    loginCta: 'Sign in',
    registerCta: 'Create account',
    directoryCta: 'Browse Business Directory',
    schemaUnavailableTitle: 'Business Portal is being synced',
    schemaUnavailableDescription:
      'The business directory database schema is still rolling out. Please try again in a few minutes.',
    loadErrorTitle: 'Could not load your business workspace',
    loadErrorDescription:
      'A temporary error occurred while connecting to Rate. Your business profile is unaffected. Please try again.',
    listingsTruncatedTitle: 'Workspace listing limit reached',
    listingsTruncatedDescription:
      'This business workspace exceeds the current dashboard pagination cap, so partial listing counts were withheld. Try refreshing or contact Rate support for high-volume workspace assistance.',
    membershipsTruncatedTitle: 'Workspace business membership limit reached',
    membershipsTruncatedDescription:
      'This account exceeds the current dashboard pagination cap for business memberships, so a partial workspace list was withheld. Try refreshing or contact Rate support for high-volume workspace assistance.',
    reviewsDegradedWarning:
      'Some customer reviews could not be loaded due to a temporary query error or inbox cap. Select Refresh to try again.',
    emptyWorkspaceTitle: 'You do not have a business profile yet',
    emptyWorkspaceDescription:
      'Create your first business profile with your official website domain to start submitting or linking products, services, and places.',
    createBusinessButton: 'Create Business Profile',
    editBusinessButton: 'Edit Profile',
    viewPublicProfile: 'Public Profile',
    domainVerifiedBadge: 'Domain Verified',
    switcherLabel: 'Select active business',
    statTotal: 'Total listings',
    statApproved: 'Approved',
    statPending: 'Pending review',
    statDraft: 'Drafts',
    tabListings: 'Listings & Related Items',
    tabClaims: 'Legacy Claims',
    tabReviews: 'Customer Review Replies',
    allStatusesLabel: 'All',
    createListingButton: 'Create New Listing',
    linkExistingButton: 'Link Existing Item',
    loadingListings: 'Loading business listings...',
    emptyListings:
      'No listings match this status filter. Create a new listing or link an existing catalog item.',
    listingsLoadErrorTitle: 'Could not load business listings',
    listingsLoadErrorDescription:
      'A temporary error occurred while loading listings for this filter. Your data is unaffected. Please try again.',
    refreshAfterSaveFailedSuffix: (detail) =>
      detail
        ? `However, refreshing the view failed (${detail}). Select Try again to sync.`
        : 'However, refreshing the view failed right now. Select Try again to sync.',
    submitForReviewButton: 'Submit for Review',
    editDraftButton: 'Edit',
    archiveButton: 'Archive',
    viewLivePageButton: 'View Live Page',
    managePhotosButton: 'Manage Photos',
    moderationNoteLabel: 'Moderation note',
    linkedItemLabel: 'Catalog item',
    priceLabel: 'Reference price',
    emptyClaims:
      'You have no legacy place claims yet. Existing verified claims appear here for one-click business linking.',
    linkClaimToBusinessButton: 'Link to this Business',
    claimLinkedBadge: 'Linked to business',
    claimEmailLabel: 'Business email',
    claimMethodLabel: 'Method',
    emptyReviews:
      'No customer reviews found on approved listings for this business yet.',
    verifyBeforeReplyHint:
      'Your business profile must be Verified before posting official customer review replies.',
    officialReplyLabel: 'Official business reply',
    replyPlaceholder: 'Write an official, helpful reply to this customer...',
    sendReplyButton: 'Post Reply',
    updateReplyButton: 'Update Reply',
    replySavedSuccess: 'Official business reply saved.',
    replyTooShortError: `Reply must be at least ${SELLER_REPLY_MIN} characters.`,
    createBusinessDialogTitle: 'Register New Business Profile',
    editBusinessDialogTitle: 'Update Business Profile',
    businessDialogDescription:
      'Provide your official website domain and select every business role your organization holds.',
    websiteUrlLabel: 'Official Website URL',
    websiteUrlPlaceholder: 'https://yourcompany.com',
    normalizedDomainPreview: (domain) => `Normalized domain: ${domain}`,
    invalidDomainPreview:
      'Please enter a valid public domain (localhost and IP addresses are not allowed).',
    businessNameLabel: 'Business / Brand Name',
    businessNamePlaceholder: 'e.g. CellphoneS, Hoa Phat Group...',
    legalNameLabel: 'Legal Name (optional)',
    legalNamePlaceholder: 'Registered legal entity name...',
    primaryTypeLabel: 'Primary Business Type',
    hybridRolesLegend: 'Business Roles (select all that apply)',
    hybridRolesHint:
      'Your primary business type is always included in the selected roles.',
    contactEmailLabel: 'Contact Email (optional)',
    contactPhoneLabel: 'Contact Phone (optional)',
    taxIdLabel: 'Tax ID (optional)',
    descriptionLabel: 'Business Description',
    descriptionPlaceholder:
      'Describe your products, services, or operated locations...',
    saveBusinessButton: 'Save Business Profile',
    savingButton: 'Saving...',
    closeLabel: 'Close',
    cancelLabel: 'Cancel',
    createListingDialogTitle: 'Create New Business Listing',
    editListingDialogTitle: 'Edit Business Listing',
    listingDialogDescription:
      'Save a draft or submit a new product, service, or place under this business.',
    listingKindLabel: 'Listing Kind',
    relationshipRoleLabel: 'Relationship Role',
    listingTitleLabel: 'Listing Title',
    listingTitlePlaceholder: 'e.g. Official 24h Warranty Service...',
    categorySlugLabel: 'Category Slug (optional)',
    categorySlugPlaceholder: 'smartphones, cafes, restaurants...',
    summaryLabel: 'Summary',
    summaryPlaceholder: 'Key highlights, service coverage, or offering...',
    listingWebsiteLabel: 'Listing URL (optional)',
    addressLabel: 'Address (optional)',
    provinceLabel: 'Province / City (optional)',
    priceVndLabel: 'Reference Price (VND, optional)',
    saveDraftButton: 'Save Draft',
    submitListingButton: 'Submit for Review',
    saveChangesButton: 'Save Changes',
    linkItemDialogTitle: 'Link Existing Catalog Item',
    linkItemDialogDescription:
      'Enter the slug or UUID of an existing product, service, or place to attach your business role.',
    itemSlugOrIdLabel: 'Item Slug or UUID',
    itemSlugOrIdPlaceholder: 'iphone-16-pro-max or UUID...',
    optionalTitleLabel: 'Custom Display Title (optional)',
    confirmLinkButton: 'Link Item',
    businessCreatedSuccess:
      'Business profile created with Pending Review status. Moderators will review it shortly.',
    businessUpdatedSuccess: 'Business profile updated successfully.',
    listingCreatedSuccess: 'Business listing created.',
    listingUpdatedSuccess: 'Business listing updated.',
    listingSubmittedSuccess: 'Listing submitted for moderation review.',
    listingArchivedSuccess: 'Listing archived.',
    domainConflictError:
      'This website domain is already verified for another business (409).',
    exclusiveRoleConflictError:
      'This exclusive role is already approved for another business on the same item (409).',
    listingExistsError:
      'This business already has a listing with the same item and relationship role (409).',
    itemNotFoundError: 'No matching catalog item was found on Rate.',
    genericError: 'Could not complete the request. Please try again.',
    roleReadOnlyHint:
      'Your current member role has read or review-reply access only.',
  },
};

function formatPriceVnd(
  price: number | null,
  locale: BusinessUiLocale
): string {
  if (price === null || !Number.isFinite(price)) return '-';
  const tag = locale === 'en' ? 'en-US' : 'vi-VN';
  try {
    return `${new Intl.NumberFormat(tag).format(price)} VND`;
  } catch {
    return `${price} VND`;
  }
}

function formatDate(iso: string | null, locale: BusinessUiLocale): string {
  if (!iso) return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const tag = locale === 'en' ? 'en-US' : 'vi-VN';
  try {
    return new Intl.DateTimeFormat(tag, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return iso;
  }
}

function isSafeExternalHttpUrl(url: string | null): url is string {
  if (!url) return false;
  const trimmed = url.trim();
  return trimmed.startsWith('https://') || trimmed.startsWith('http://');
}

export interface BusinessWorkspaceRecoveryCardProps {
  readonly locale: string;
  readonly kind: 'schema_unavailable' | 'load_error';
  readonly detailMessage?: string | null;
  readonly onRetry: () => void;
}

export function BusinessWorkspaceRecoveryCard({
  locale,
  kind,
  detailMessage,
  onRetry,
}: BusinessWorkspaceRecoveryCardProps) {
  const uiLocale = normalizeBusinessUiLocale(locale);
  const copy = COPY_BY_LOCALE[uiLocale];
  const isSchemaUnavailable = kind === 'schema_unavailable';
  const title = isSchemaUnavailable
    ? copy.schemaUnavailableTitle
    : copy.loadErrorTitle;
  const description = isSchemaUnavailable
    ? copy.schemaUnavailableDescription
    : detailMessage && detailMessage !== copy.genericError
      ? detailMessage
      : copy.loadErrorDescription;
  const buttonLabel = isSchemaUnavailable
    ? copy.refreshButton
    : copy.retryButton;

  return (
    <Card
      role="alert"
      data-testid={
        isSchemaUnavailable
          ? 'business-schema-unavailable-card'
          : 'business-load-error-card'
      }
    >
      <CardContent className="flex flex-col items-center gap-[12px] py-[40px] text-center">
        <BusinessIcon
          name="exclamationTriangle"
          aria-hidden="true"
          size={28}
          className={
            isSchemaUnavailable ? 'text-status-warn-fg' : 'text-status-bad-fg'
          }
        />
        <h2 className="m-[0px]! text-[18px]! font-bold! text-fg-primary!">
          {title}
        </h2>
        <p className="m-[0px]! max-w-[540px] text-[14px]! leading-[1.55]! text-fg-secondary!">
          {description}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
          data-testid={
            isSchemaUnavailable
              ? 'business-schema-unavailable-retry-btn'
              : 'business-load-error-retry-btn'
          }
        >
          <BusinessIcon name="arrowClockwise" aria-hidden="true" />
          <span>{buttonLabel}</span>
        </Button>
      </CardContent>
    </Card>
  );
}

export function resolveRefreshFailureNotice(params: {
  readonly prevNotice: BusinessDashboardNotice | null;
  readonly errorMessage: string;
  readonly retryAction: 'workspace' | 'listings';
  readonly locale: string;
  readonly preservedSuccessMessage?: string | null;
}): BusinessDashboardNotice {
  const uiLocale = normalizeBusinessUiLocale(params.locale);
  const copy = COPY_BY_LOCALE[uiLocale];
  const explicitSuccess = params.preservedSuccessMessage?.trim() || null;
  const activeSuccess =
    explicitSuccess ??
    (params.prevNotice?.kind === 'success'
      ? params.prevNotice.message.trim() || null
      : params.prevNotice?.kind === 'warning'
        ? params.prevNotice.preservedSuccessMessage?.trim() || null
        : null);

  if (!activeSuccess) {
    return {
      kind: 'error',
      message: params.errorMessage,
      retryAction: params.retryAction,
    };
  }

  const keepWorkspaceRetry =
    params.prevNotice?.kind === 'warning' &&
    params.prevNotice.retryAction === 'workspace' &&
    params.retryAction === 'listings' &&
    params.prevNotice.preservedSuccessMessage?.trim() === activeSuccess;

  const trimmedError = params.errorMessage.trim();
  const detail =
    trimmedError.length > 0 && trimmedError !== copy.genericError
      ? trimmedError
      : null;

  return {
    kind: 'warning',
    message: `${activeSuccess} ${copy.refreshAfterSaveFailedSuffix(detail)}`,
    retryAction: keepWorkspaceRetry ? 'workspace' : params.retryAction,
    preservedSuccessMessage: activeSuccess,
  };
}

export interface BusinessListingsErrorCardProps {
  readonly locale: string;
  readonly detailMessage?: string | null;
  readonly onRetry: () => void;
}

export function BusinessListingsErrorCard({
  locale,
  detailMessage,
  onRetry,
}: BusinessListingsErrorCardProps) {
  const uiLocale = normalizeBusinessUiLocale(locale);
  const copy = COPY_BY_LOCALE[uiLocale];
  const description =
    detailMessage && detailMessage !== copy.genericError
      ? detailMessage
      : copy.listingsLoadErrorDescription;

  return (
    <Card role="alert" data-testid="business-listings-error-card">
      <CardContent className="flex flex-col items-center gap-[12px] py-[36px] text-center">
        <BusinessIcon
          name="exclamationTriangle"
          aria-hidden="true"
          size={24}
          className="text-status-bad-fg"
        />
        <h3 className="m-[0px]! text-[16px]! font-bold! text-fg-primary!">
          {copy.listingsLoadErrorTitle}
        </h3>
        <p className="m-[0px]! max-w-[540px] text-[13px]! leading-[1.55]! text-fg-secondary!">
          {description}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
          data-testid="business-listings-error-retry-btn"
        >
          <BusinessIcon name="arrowClockwise" aria-hidden="true" />
          <span>{copy.retryButton}</span>
        </Button>
      </CardContent>
    </Card>
  );
}

export interface BusinessStatusNoticeBannerProps {
  readonly locale: string;
  readonly notice: BusinessDashboardNotice;
  readonly onRetry: () => void;
}

export function BusinessStatusNoticeBanner({
  locale,
  notice,
  onRetry,
}: BusinessStatusNoticeBannerProps) {
  const uiLocale = normalizeBusinessUiLocale(locale);
  const copy = COPY_BY_LOCALE[uiLocale];
  const isRetryable =
    (notice.kind === 'error' || notice.kind === 'warning') &&
    Boolean(notice.retryAction);

  return (
    <div
      role={
        notice.kind === 'error' || notice.kind === 'warning'
          ? 'alert'
          : 'status'
      }
      data-testid="business-status-notice"
      data-notice-kind={notice.kind}
      className={
        notice.kind === 'error'
          ? 'mb-[16px] flex flex-wrap items-center justify-between gap-[10px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[14px] py-[10px] text-[13px] font-medium text-status-bad-fg'
          : notice.kind === 'warning'
            ? 'mb-[16px] flex flex-wrap items-center justify-between gap-[10px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg px-[14px] py-[10px] text-[13px] font-medium text-status-warn-fg'
            : notice.kind === 'success'
              ? 'mb-[16px] rounded-[10px] border-[1px] border-solid border-status-good-fg/35 bg-status-good-bg px-[14px] py-[10px] text-[13px] font-medium text-status-good-fg'
              : 'mb-[16px] rounded-[10px] border-[1px] border-solid border-status-info-fg/35 bg-status-info-bg px-[14px] py-[10px] text-[13px] font-medium text-status-info-fg'
      }
    >
      <span>{notice.message}</span>
      {isRetryable && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
          data-testid="business-notice-retry-btn"
        >
          <BusinessIcon name="arrowClockwise" aria-hidden="true" />
          <span>{copy.retryButton}</span>
        </Button>
      )}
    </div>
  );
}

export default function BusinessOwnerDashboard({
  locale,
}: BusinessOwnerDashboardProps) {
  const uiLocale = normalizeBusinessUiLocale(locale);
  const copy = COPY_BY_LOCALE[uiLocale];
  const labels = BUSINESS_LABELS_BY_LOCALE[uiLocale];
  const idPrefix = useId();

  const listingsTabRef = useRef<HTMLButtonElement | null>(null);
  const claimsTabRef = useRef<HTMLButtonElement | null>(null);
  const reviewsTabRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const authStateRef = useRef<BusinessDashboardAuthState>('loading');
  const workspaceReqSeqRef = useRef(0);
  const workspaceAbortRef = useRef<AbortController | null>(null);
  const listingsReqSeqRef = useRef(0);
  const listingsAbortRef = useRef<AbortController | null>(null);
  const activeListingsScopeRef = useRef<BusinessListingsScope | null>(null);
  const mutationAbortControllersRef = useRef<Set<AbortController>>(new Set());
  const bizSubmittingRef = useRef(false);
  const listingSubmittingRef = useRef(false);
  const linkSubmittingRef = useRef(false);
  const listingActionBusyRef = useRef(false);
  const replySubmittingRef = useRef(false);

  const [authState, setAuthState] =
    useState<BusinessDashboardAuthState>('loading');
  const [loadErrorMessage, setLoadErrorMessage] = useState<string | null>(null);
  const [businesses, setBusinesses] = useState<readonly OwnerBusinessSummary[]>(
    []
  );
  const [legacyClaims, setLegacyClaims] = useState<readonly OwnerLegacyClaim[]>(
    []
  );
  const [reviews, setReviews] = useState<readonly OwnerBusinessReviewItem[]>(
    []
  );
  const [reviewsDegraded, setReviewsDegraded] = useState(false);
  const [selectedBusinessId, setSelectedBusinessId] = useState<string | null>(
    null
  );
  const [activeTab, setActiveTab] = useState<DashboardTab>('listings');

  const [listings, setListings] = useState<readonly OwnerBusinessListing[]>([]);
  const [listingsScope, setListingsScope] =
    useState<BusinessListingsScope | null>(null);
  const [listingsError, setListingsError] = useState<string | null>(null);
  const [listingsErrorScope, setListingsErrorScope] =
    useState<BusinessListingsScope | null>(null);
  const [loadingListings, setLoadingListings] = useState(false);
  const [listingStatusFilter, setListingStatusFilter] =
    useState<ListingStatusFilter>('all');
  const [listingBusyId, setListingBusyId] = useState<string | null>(null);

  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [replyBusyId, setReplyBusyId] = useState<string | null>(null);

  const [notice, setNotice] = useState<BusinessDashboardNotice | null>(null);

  // Business Create/Edit Dialog state
  const [businessDialogMode, setBusinessDialogMode] = useState<
    'create' | 'edit' | null
  >(null);
  const [businessDialogTargetId, setBusinessDialogTargetId] = useState<
    string | null
  >(null);
  const [bizName, setBizName] = useState('');
  const [bizLegalName, setBizLegalName] = useState('');
  const [bizWebsiteUrl, setBizWebsiteUrl] = useState('');
  const [bizPrimaryType, setBizPrimaryType] = useState<BusinessType>('seller');
  const [bizRoles, setBizRoles] = useState<readonly BusinessType[]>(['seller']);
  const [bizContactEmail, setBizContactEmail] = useState('');
  const [bizContactPhone, setBizContactPhone] = useState('');
  const [bizTaxId, setBizTaxId] = useState('');
  const [bizDescription, setBizDescription] = useState('');
  const [bizSubmitting, setBizSubmitting] = useState(false);
  const [bizDialogError, setBizDialogError] = useState<string | null>(null);

  // Listing Create/Edit Dialog state
  const [listingDialogMode, setListingDialogMode] = useState<
    'create' | 'edit' | null
  >(null);
  const [listingDialogBusinessId, setListingDialogBusinessId] = useState<
    string | null
  >(null);
  const [editingListingId, setEditingListingId] = useState<string | null>(null);
  const [listingKind, setListingKind] = useState<ListingKind>('product');
  const [listingRole, setListingRole] =
    useState<ListingRelationshipRole>('seller');
  const [listingTitle, setListingTitle] = useState('');
  const [listingCategorySlug, setListingCategorySlug] = useState('');
  const [listingSummary, setListingSummary] = useState('');
  const [listingWebsiteUrl, setListingWebsiteUrl] = useState('');
  const [listingAddress, setListingAddress] = useState('');
  const [listingProvince, setListingProvince] = useState('');
  const [listingPriceVnd, setListingPriceVnd] = useState('');
  const [listingSubmitting, setListingSubmitting] = useState(false);
  const [listingDialogError, setListingDialogError] = useState<string | null>(
    null
  );

  // Link Existing Item Dialog state
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [linkDialogBusinessId, setLinkDialogBusinessId] = useState<
    string | null
  >(null);
  const [linkItemInput, setLinkItemInput] = useState('');
  const [linkRole, setLinkRole] = useState<ListingRelationshipRole>('seller');
  const [linkTitle, setLinkTitle] = useState('');
  const [linkSubmitting, setLinkSubmitting] = useState(false);
  const [linkDialogError, setLinkDialogError] = useState<string | null>(null);

  const selectedBusiness = useMemo(
    () =>
      businesses.find((item) => item.id === selectedBusinessId) ??
      businesses[0] ??
      null,
    [businesses, selectedBusinessId]
  );

  const selectedBusinessReviews = useMemo(() => {
    if (!selectedBusiness) return [];
    return reviews.filter((rev) => rev.business_id === selectedBusiness.id);
  }, [reviews, selectedBusiness]);

  const activeListingsScope = useMemo<BusinessListingsScope | null>(
    () =>
      selectedBusiness
        ? {
            businessId: selectedBusiness.id,
            statusFilter: listingStatusFilter,
          }
        : null,
    [listingStatusFilter, selectedBusiness]
  );

  const visibleListingsState = useMemo(
    () =>
      resolveVisibleBusinessListingsState({
        activeScope: activeListingsScope,
        listings,
        listingsScope,
        loadingListings,
        listingsError,
        listingsErrorScope,
      }),
    [
      activeListingsScope,
      listings,
      listingsError,
      listingsErrorScope,
      listingsScope,
      loadingListings,
    ]
  );

  const selectedBusinessListings = visibleListingsState.listings;

  const updateAuthState = useCallback((next: BusinessDashboardAuthState) => {
    authStateRef.current = next;
    setAuthState(next);
  }, []);

  const handleSessionExpired = useCallback(() => {
    workspaceAbortRef.current?.abort();
    workspaceAbortRef.current = null;
    workspaceReqSeqRef.current += 1;
    listingsAbortRef.current?.abort();
    listingsAbortRef.current = null;
    listingsReqSeqRef.current += 1;
    abortTrackedMutationControllers(mutationAbortControllersRef.current);
    activeListingsScopeRef.current = null;
    if (!mountedRef.current) return;
    setBusinesses([]);
    setLegacyClaims([]);
    setReviews([]);
    setListings([]);
    setListingsScope(null);
    setListingsError(null);
    setListingsErrorScope(null);
    setSelectedBusinessId(null);
    setReplyDrafts({});
    setLoadingListings(false);
    setBusinessDialogMode(null);
    setBusinessDialogTargetId(null);
    setListingDialogMode(null);
    setListingDialogBusinessId(null);
    setLinkDialogOpen(false);
    setLinkDialogBusinessId(null);
    setBizDialogError(null);
    setListingDialogError(null);
    setLinkDialogError(null);
    setReviewsDegraded(false);
    setLoadErrorMessage(null);
    setNotice(null);
    updateAuthState('unauthenticated');
  }, [updateAuthState]);

  const canManageBusiness =
    selectedBusiness !== null &&
    (selectedBusiness.member_role === 'owner' ||
      selectedBusiness.member_role === 'admin');

  const canManageListings =
    selectedBusiness !== null &&
    (selectedBusiness.member_role === 'owner' ||
      selectedBusiness.member_role === 'admin' ||
      selectedBusiness.member_role === 'manager');

  const previewDomain = useMemo(() => {
    if (!bizWebsiteUrl.trim()) return null;
    return normalizeBusinessDomain(bizWebsiteUrl);
  }, [bizWebsiteUrl]);

  const mapApiError = useCallback(
    (status: number, payload: ApiErrorPayload | null): string => {
      const safePayload = isPlainJsonRecord(payload) ? payload : null;
      const rawCode = safePayload
        ? readSafeOwnProp(safePayload, 'code')
        : undefined;
      const code = typeof rawCode === 'string' ? rawCode : undefined;
      if (status === 409) {
        if (code === 'DOMAIN_ALREADY_VERIFIED') {
          return copy.domainConflictError;
        }
        if (code === 'EXCLUSIVE_ROLE_CONFLICT') {
          return copy.exclusiveRoleConflictError;
        }
        if (code === 'LISTING_ALREADY_EXISTS') {
          return copy.listingExistsError;
        }
      }
      if (code === 'BUSINESS_LISTINGS_TRUNCATED') {
        return copy.listingsTruncatedDescription;
      }
      if (code === 'WORKSPACE_MEMBERSHIPS_TRUNCATED') {
        return copy.membershipsTruncatedDescription;
      }
      if (status === 404 && code === 'ITEM_NOT_FOUND') {
        return copy.itemNotFoundError;
      }
      const rawError = safePayload
        ? readSafeOwnProp(safePayload, 'error')
        : undefined;
      const errorText =
        typeof rawError === 'string' && rawError.trim().length > 0
          ? rawError
          : '';
      return errorText || copy.genericError;
    },
    [
      copy.domainConflictError,
      copy.exclusiveRoleConflictError,
      copy.genericError,
      copy.itemNotFoundError,
      copy.listingExistsError,
      copy.listingsTruncatedDescription,
      copy.membershipsTruncatedDescription,
    ]
  );

  const fetchWorkspace = useCallback(
    async (
      preferBusinessId?: string | null,
      preservedSuccessMessage?: string | null
    ) => {
      if (!mountedRef.current) return;
      workspaceAbortRef.current?.abort();
      const controller = new AbortController();
      workspaceAbortRef.current = controller;
      const seq = (workspaceReqSeqRef.current += 1);

      try {
        const res = await fetch('/api/v1/rate/business', {
          method: 'GET',
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal,
        });

        if (
          !mountedRef.current ||
          workspaceReqSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          cancelUnreadResponseBody(res);
          return;
        }

        if (res.status === 401) {
          cancelUnreadResponseBody(res);
          handleSessionExpired();
          return;
        }

        let json: BusinessWorkspaceApiPayload | null = null;
        if (res.status === 204 || res.status === 205) {
          cancelUnreadResponseBody(res);
        } else {
          json = await readJsonPayloadSafely<BusinessWorkspaceApiPayload>(
            res,
            controller.signal
          );
        }

        if (
          !mountedRef.current ||
          workspaceReqSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          cancelUnreadResponseBody(res);
          return;
        }

        const outcome = resolveBusinessWorkspaceResponse(
          res.status,
          res.ok,
          json
        );

        if (outcome.kind === 'unauthenticated') {
          handleSessionExpired();
          return;
        }

        const rawSchemaError = isPlainJsonRecord(json)
          ? readSafeOwnProp(json, 'error')
          : undefined;
        const schemaErrorMessage =
          typeof rawSchemaError === 'string' && rawSchemaError.trim().length > 0
            ? rawSchemaError
            : copy.schemaUnavailableDescription;
        const errorMessage =
          outcome.kind === 'schema_unavailable'
            ? schemaErrorMessage
            : outcome.kind === 'error'
              ? mapApiError(outcome.status, outcome.payload)
              : copy.genericError;

        const transition = resolveBusinessWorkspaceStateTransition(
          authStateRef.current,
          {
            kind: 'response',
            outcome,
            errorMessage,
          }
        );

        if (transition.nextAuthState === 'unauthenticated') {
          handleSessionExpired();
          return;
        }

        if (transition.nextAuthState === 'authenticated') {
          if (transition.preserveWorkspaceData) {
            setNotice((prev) =>
              resolveRefreshFailureNotice({
                prevNotice: prev,
                errorMessage: transition.notice.message,
                retryAction: transition.notice.retryAction ?? 'workspace',
                locale: uiLocale,
                preservedSuccessMessage,
              })
            );
            return;
          }

          setBusinesses(transition.businesses);
          setLegacyClaims(transition.legacyClaims);
          setReviews(transition.reviews);
          setReviewsDegraded(transition.reviewsDegraded);
          setLoadErrorMessage(null);
          setNotice((prev) =>
            prev &&
            (prev.kind === 'error' || prev.kind === 'warning') &&
            prev.retryAction !== 'listings'
              ? prev.preservedSuccessMessage
                ? { kind: 'success', message: prev.preservedSuccessMessage }
                : null
              : prev
          );
          updateAuthState('authenticated');

          setSelectedBusinessId((current) =>
            resolveNextSelectedBusinessId({
              businesses: transition.businesses,
              currentId: current,
              preferBusinessId,
            })
          );
          return;
        }

        if (transition.nextAuthState === 'load_error') {
          setReviewsDegraded(false);
          setLoadErrorMessage(transition.loadErrorMessage);
          setNotice((prev) =>
            prev?.kind === 'error' || prev?.kind === 'warning' ? null : prev
          );
          updateAuthState('load_error');
          return;
        }

        setReviewsDegraded(false);
        setLoadErrorMessage(null);
        setNotice((prev) =>
          prev?.kind === 'error' || prev?.kind === 'warning' ? null : prev
        );
        updateAuthState(transition.nextAuthState);
      } catch {
        if (
          !mountedRef.current ||
          workspaceReqSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }
        const transition = resolveBusinessWorkspaceStateTransition(
          authStateRef.current,
          {
            kind: 'network_error',
            errorMessage: copy.genericError,
          }
        );
        if (
          transition.nextAuthState === 'authenticated' &&
          transition.preserveWorkspaceData
        ) {
          setNotice((prev) =>
            resolveRefreshFailureNotice({
              prevNotice: prev,
              errorMessage: transition.notice.message,
              retryAction: transition.notice.retryAction ?? 'workspace',
              locale: uiLocale,
              preservedSuccessMessage,
            })
          );
          return;
        }
        if (transition.nextAuthState === 'load_error') {
          setReviewsDegraded(false);
          setLoadErrorMessage(transition.loadErrorMessage);
          setNotice((prev) =>
            prev?.kind === 'error' || prev?.kind === 'warning' ? null : prev
          );
          updateAuthState('load_error');
        }
      } finally {
        if (workspaceAbortRef.current === controller) {
          workspaceAbortRef.current = null;
        }
      }
    },
    [
      copy.genericError,
      copy.schemaUnavailableDescription,
      handleSessionExpired,
      mapApiError,
      uiLocale,
      updateAuthState,
    ]
  );

  const fetchListingsForBusiness = useCallback(
    async (
      businessId: string,
      statusFilter: ListingStatusFilter,
      preservedSuccessMessage?: string | null
    ) => {
      if (!mountedRef.current) return;
      listingsAbortRef.current?.abort();
      const controller = new AbortController();
      listingsAbortRef.current = controller;
      const seq = (listingsReqSeqRef.current += 1);
      setLoadingListings(true);
      setListingsError(null);
      setListingsErrorScope(null);

      try {
        const outcome = await executeBusinessListingsFetch({
          businessId,
          statusFilter,
          controller,
          isStale: () =>
            !mountedRef.current || listingsReqSeqRef.current !== seq,
        });

        if (!mountedRef.current || outcome.kind === 'stale') {
          return;
        }
        if (outcome.kind === 'unauthenticated') {
          handleSessionExpired();
          return;
        }
        if (outcome.kind === 'error') {
          const errorMessage =
            outcome.status === 0
              ? copy.genericError
              : mapApiError(outcome.status, outcome.payload);
          setListingsError(errorMessage);
          setListingsErrorScope({ businessId, statusFilter });
          setNotice((prev) =>
            resolveRefreshFailureNotice({
              prevNotice: prev,
              errorMessage,
              retryAction: 'listings',
              locale: uiLocale,
              preservedSuccessMessage,
            })
          );
          return;
        }

        setListings(outcome.listings);
        setListingsScope({ businessId, statusFilter });
        setListingsError(null);
        setListingsErrorScope(null);
        setNotice((prev) =>
          prev &&
          (prev.kind === 'error' || prev.kind === 'warning') &&
          prev.retryAction === 'listings'
            ? prev.preservedSuccessMessage
              ? { kind: 'success', message: prev.preservedSuccessMessage }
              : null
            : prev
        );
      } finally {
        if (listingsAbortRef.current === controller) {
          listingsAbortRef.current = null;
        }
        if (mountedRef.current && listingsReqSeqRef.current === seq) {
          setLoadingListings(false);
        }
      }
    },
    [copy.genericError, handleSessionExpired, mapApiError, uiLocale]
  );

  const refetchActiveListings = useCallback(
    async (preservedSuccessMessage?: string | null) => {
      if (!mountedRef.current) return;
      await executePostMutationListingsRefresh({
        getActiveScope: () => activeListingsScopeRef.current,
        fetchListings: fetchListingsForBusiness,
        preservedSuccessMessage,
      });
    },
    [fetchListingsForBusiness]
  );

  useEffect(() => {
    activeListingsScopeRef.current = activeListingsScope;
  }, [activeListingsScope]);

  useEffect(() => {
    mountedRef.current = true;
    const trackedMutations = mutationAbortControllersRef.current;
    return () => {
      mountedRef.current = false;
      workspaceAbortRef.current?.abort();
      listingsAbortRef.current?.abort();
      abortTrackedMutationControllers(trackedMutations);
    };
  }, []);

  useEffect(() => {
    void fetchWorkspace();
    return () => {
      workspaceAbortRef.current?.abort();
    };
  }, [fetchWorkspace]);

  useEffect(() => {
    if (authState !== 'authenticated') {
      listingsAbortRef.current?.abort();
      listingsAbortRef.current = null;
      listingsReqSeqRef.current += 1;
      setListingsError(null);
      setListingsErrorScope(null);
      setLoadingListings(false);
      return;
    }
    if (!selectedBusiness) {
      listingsAbortRef.current?.abort();
      listingsAbortRef.current = null;
      listingsReqSeqRef.current += 1;
      setListings([]);
      setListingsScope(null);
      setListingsError(null);
      setListingsErrorScope(null);
      setLoadingListings(false);
      return;
    }
    void fetchListingsForBusiness(selectedBusiness.id, listingStatusFilter);
    return () => {
      listingsAbortRef.current?.abort();
    };
  }, [
    authState,
    fetchListingsForBusiness,
    listingStatusFilter,
    selectedBusiness,
  ]);

  const openCreateBusinessDialog = () => {
    setBusinessDialogTargetId(null);
    setBizName('');
    setBizLegalName('');
    setBizWebsiteUrl('');
    setBizPrimaryType('seller');
    setBizRoles(['seller']);
    setBizContactEmail('');
    setBizContactPhone('');
    setBizTaxId('');
    setBizDescription('');
    setBizDialogError(null);
    setBusinessDialogMode('create');
  };

  const openEditBusinessDialog = () => {
    if (!selectedBusiness) return;
    setBusinessDialogTargetId(selectedBusiness.id);
    setBizName(selectedBusiness.name);
    setBizLegalName(selectedBusiness.legal_name ?? '');
    setBizWebsiteUrl(
      selectedBusiness.website_url ??
        (selectedBusiness.primary_domain
          ? `https://${selectedBusiness.primary_domain}`
          : '')
    );
    setBizPrimaryType(selectedBusiness.primary_type);
    setBizRoles(
      selectedBusiness.business_roles.length > 0
        ? selectedBusiness.business_roles
        : [selectedBusiness.primary_type]
    );
    setBizContactEmail(selectedBusiness.contact_email ?? '');
    setBizContactPhone(selectedBusiness.contact_phone ?? '');
    setBizTaxId(selectedBusiness.tax_id ?? '');
    setBizDescription(selectedBusiness.description ?? '');
    setBizDialogError(null);
    setBusinessDialogMode('edit');
  };

  const handleSelectPrimaryType = (nextType: BusinessType) => {
    setBizPrimaryType(nextType);
    setBizRoles((prev) =>
      prev.includes(nextType) ? prev : [...prev, nextType]
    );
  };

  const handleToggleHybridRole = (role: BusinessType) => {
    if (role === bizPrimaryType) return;
    setBizRoles((prev) =>
      prev.includes(role)
        ? prev.filter((item) => item !== role)
        : [...prev, role]
    );
  };

  const handleSubmitBusiness = async (
    event: React.FormEvent<HTMLFormElement>
  ) => {
    event.preventDefault();
    if (bizSubmittingRef.current || bizSubmitting || !businessDialogMode) {
      return;
    }
    bizSubmittingRef.current = true;
    setBizSubmitting(true);
    setBizDialogError(null);
    const { controller, release } = createTrackedMutationController(
      mutationAbortControllersRef.current
    );

    try {
      const normalizedRoles = bizRoles.includes(bizPrimaryType)
        ? bizRoles
        : [bizPrimaryType, ...bizRoles];

      const payload: Record<string, unknown> = {
        name: bizName.trim(),
        legal_name: bizLegalName.trim() || null,
        primary_type: bizPrimaryType,
        business_roles: normalizedRoles,
        website_url: bizWebsiteUrl.trim(),
        contact_email: bizContactEmail.trim() || null,
        contact_phone: bizContactPhone.trim() || null,
        tax_id: bizTaxId.trim() || null,
        description: bizDescription.trim() || null,
      };

      const isEdit =
        businessDialogMode === 'edit' && businessDialogTargetId !== null;
      if (isEdit) {
        payload.business_id = businessDialogTargetId;
      }

      const res = await fetch('/api/v1/rate/business', {
        method: isEdit ? 'PATCH' : 'POST',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (!mountedRef.current || controller.signal.aborted) {
        cancelUnreadResponseBody(res);
        return;
      }

      const outcome = await parseBusinessMutationResponse<
        {
          readonly ok?: boolean;
          readonly data?: { readonly business?: { readonly id?: string } };
        } & ApiErrorPayload
      >(res, controller.signal);

      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        outcome.kind === 'aborted'
      ) {
        return;
      }
      if (outcome.kind === 'unauthenticated') {
        handleSessionExpired();
        return;
      }
      if (outcome.kind === 'error') {
        setBizDialogError(mapApiError(outcome.status, outcome.payload));
        return;
      }

      const rawData = readSafeOwnProp(outcome.payload, 'data');
      const rawBusiness = isPlainJsonRecord(rawData)
        ? readSafeOwnProp(rawData, 'business')
        : undefined;
      const rawCreatedId = isPlainJsonRecord(rawBusiness)
        ? readSafeOwnProp(rawBusiness, 'id')
        : undefined;
      const createdBusinessId = isEdit
        ? null
        : typeof rawCreatedId === 'string' && rawCreatedId.length > 0
          ? rawCreatedId
          : null;
      const successMessage = isEdit
        ? copy.businessUpdatedSuccess
        : copy.businessCreatedSuccess;
      setBusinessDialogMode(null);
      setBusinessDialogTargetId(null);
      setNotice({
        kind: 'success',
        message: successMessage,
      });
      if (!mountedRef.current) return;
      await fetchWorkspace(createdBusinessId, successMessage);
    } catch {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }
      setBizDialogError(copy.genericError);
    } finally {
      release();
      bizSubmittingRef.current = false;
      if (mountedRef.current) {
        setBizSubmitting(false);
      }
    }
  };

  const openCreateListingDialog = () => {
    if (!selectedBusiness) return;
    setListingDialogBusinessId(selectedBusiness.id);
    setEditingListingId(null);
    setListingKind(
      selectedBusiness.primary_type === 'place_operator'
        ? 'place'
        : selectedBusiness.primary_type === 'service_provider'
          ? 'service'
          : 'product'
    );
    setListingRole(
      defaultRelationshipRoleForBusinessType(selectedBusiness.primary_type)
    );
    setListingTitle('');
    setListingCategorySlug('');
    setListingSummary('');
    setListingWebsiteUrl(selectedBusiness.website_url ?? '');
    setListingAddress('');
    setListingProvince('');
    setListingPriceVnd('');
    setListingDialogError(null);
    setListingDialogMode('create');
  };

  const openEditListingDialog = (listing: OwnerBusinessListing) => {
    setListingDialogBusinessId(listing.business_id);
    setEditingListingId(listing.id);
    setListingKind(listing.listing_kind);
    setListingRole(listing.relationship_role);
    setListingTitle(listing.title);
    setListingCategorySlug(listing.category_slug ?? '');
    setListingSummary(listing.summary ?? '');
    setListingWebsiteUrl(listing.website_url ?? '');
    setListingAddress(listing.address ?? '');
    setListingProvince(listing.province ?? '');
    setListingPriceVnd(
      listing.price_vnd !== null ? String(listing.price_vnd) : ''
    );
    setListingDialogError(null);
    setListingDialogMode('edit');
  };

  const submitListingModal = async (submitForReview: boolean) => {
    if (
      listingSubmittingRef.current ||
      listingSubmitting ||
      !listingDialogMode
    ) {
      return;
    }
    if (listingDialogMode === 'create' && !listingDialogBusinessId) return;
    if (listingDialogMode === 'edit' && !editingListingId) return;
    listingSubmittingRef.current = true;
    setListingSubmitting(true);
    setListingDialogError(null);
    const { controller, release } = createTrackedMutationController(
      mutationAbortControllersRef.current
    );

    try {
      const parsedPrice =
        listingPriceVnd.trim().length > 0
          ? Number.parseInt(listingPriceVnd.trim(), 10)
          : null;

      if (listingDialogMode === 'create') {
        const res = await fetch('/api/v1/rate/business/listings', {
          method: 'POST',
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            business_id: listingDialogBusinessId,
            listing_kind: listingKind,
            relationship_role: listingRole,
            title: listingTitle.trim(),
            category_slug: listingCategorySlug.trim() || null,
            summary: listingSummary.trim() || null,
            website_url: listingWebsiteUrl.trim() || null,
            address: listingAddress.trim() || null,
            province: listingProvince.trim() || null,
            price_vnd:
              parsedPrice !== null && Number.isFinite(parsedPrice)
                ? parsedPrice
                : null,
            submit_for_review: submitForReview,
          }),
        });

        if (!mountedRef.current || controller.signal.aborted) {
          cancelUnreadResponseBody(res);
          return;
        }

        const outcome = await parseBusinessMutationResponse(
          res,
          controller.signal
        );
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          outcome.kind === 'aborted'
        ) {
          return;
        }
        if (outcome.kind === 'unauthenticated') {
          handleSessionExpired();
          return;
        }
        if (outcome.kind === 'error') {
          setListingDialogError(mapApiError(outcome.status, outcome.payload));
          return;
        }

        setListingDialogMode(null);
        setListingDialogBusinessId(null);
        setNotice({ kind: 'success', message: copy.listingCreatedSuccess });
        if (!mountedRef.current) return;
        await Promise.all([
          fetchWorkspace(null, copy.listingCreatedSuccess),
          refetchActiveListings(copy.listingCreatedSuccess),
        ]);
        return;
      }

      const res = await fetch('/api/v1/rate/business/listings', {
        method: 'PATCH',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          listing_id: editingListingId,
          action: 'update',
          listing_kind: listingKind,
          relationship_role: listingRole,
          title: listingTitle.trim(),
          category_slug: listingCategorySlug.trim() || null,
          summary: listingSummary.trim() || null,
          website_url: listingWebsiteUrl.trim() || null,
          address: listingAddress.trim() || null,
          province: listingProvince.trim() || null,
          price_vnd:
            parsedPrice !== null && Number.isFinite(parsedPrice)
              ? parsedPrice
              : null,
        }),
      });

      if (!mountedRef.current || controller.signal.aborted) {
        cancelUnreadResponseBody(res);
        return;
      }

      const outcome = await parseBusinessMutationResponse(
        res,
        controller.signal
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        outcome.kind === 'aborted'
      ) {
        return;
      }
      if (outcome.kind === 'unauthenticated') {
        handleSessionExpired();
        return;
      }
      if (outcome.kind === 'error') {
        setListingDialogError(mapApiError(outcome.status, outcome.payload));
        return;
      }

      setListingDialogMode(null);
      setListingDialogBusinessId(null);
      setNotice({ kind: 'success', message: copy.listingUpdatedSuccess });
      if (!mountedRef.current) return;
      await refetchActiveListings(copy.listingUpdatedSuccess);
    } catch {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }
      setListingDialogError(copy.genericError);
    } finally {
      release();
      listingSubmittingRef.current = false;
      if (mountedRef.current) {
        setListingSubmitting(false);
      }
    }
  };

  const openLinkItemDialog = (prefillItemId?: string) => {
    if (!selectedBusiness) return;
    setLinkDialogBusinessId(selectedBusiness.id);
    setLinkItemInput(prefillItemId ?? '');
    setLinkRole(
      defaultRelationshipRoleForBusinessType(selectedBusiness.primary_type)
    );
    setLinkTitle('');
    setLinkDialogError(null);
    setLinkDialogOpen(true);
  };

  const handleSubmitLinkItem = async (
    event: React.FormEvent<HTMLFormElement>
  ) => {
    event.preventDefault();
    if (!linkDialogBusinessId || linkSubmittingRef.current || linkSubmitting) {
      return;
    }
    linkSubmittingRef.current = true;
    setLinkSubmitting(true);
    setLinkDialogError(null);
    const { controller, release } = createTrackedMutationController(
      mutationAbortControllersRef.current
    );

    try {
      const cleaned = linkItemInput.trim();
      const body: Record<string, unknown> = {
        business_id: linkDialogBusinessId,
        relationship_role: linkRole,
        submit_for_review: true,
      };
      if (UUID_RE.test(cleaned)) {
        body.item_id = cleaned;
      } else {
        body.item_slug = cleaned;
      }
      if (linkTitle.trim()) {
        body.title = linkTitle.trim();
      }

      const res = await fetch('/api/v1/rate/business/listings', {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

      if (!mountedRef.current || controller.signal.aborted) {
        cancelUnreadResponseBody(res);
        return;
      }

      const outcome = await parseBusinessMutationResponse(
        res,
        controller.signal
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        outcome.kind === 'aborted'
      ) {
        return;
      }
      if (outcome.kind === 'unauthenticated') {
        handleSessionExpired();
        return;
      }
      if (outcome.kind === 'error') {
        setLinkDialogError(mapApiError(outcome.status, outcome.payload));
        return;
      }

      setLinkDialogOpen(false);
      setLinkDialogBusinessId(null);
      setNotice({ kind: 'success', message: copy.listingCreatedSuccess });
      if (!mountedRef.current) return;
      await Promise.all([
        fetchWorkspace(null, copy.listingCreatedSuccess),
        refetchActiveListings(copy.listingCreatedSuccess),
      ]);
    } catch {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }
      setLinkDialogError(copy.genericError);
    } finally {
      release();
      linkSubmittingRef.current = false;
      if (mountedRef.current) {
        setLinkSubmitting(false);
      }
    }
  };

  const handleListingQuickAction = async (
    listing: OwnerBusinessListing,
    action: 'submit' | 'archive'
  ) => {
    if (!selectedBusiness || listingActionBusyRef.current || listingBusyId) {
      return;
    }
    listingActionBusyRef.current = true;
    setListingBusyId(listing.id);
    setNotice(null);
    const { controller, release } = createTrackedMutationController(
      mutationAbortControllersRef.current
    );

    try {
      const res = await fetch('/api/v1/rate/business/listings', {
        method: 'PATCH',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          listing_id: listing.id,
          action,
        }),
      });

      if (!mountedRef.current || controller.signal.aborted) {
        cancelUnreadResponseBody(res);
        return;
      }

      const outcome = await parseBusinessMutationResponse(
        res,
        controller.signal
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        outcome.kind === 'aborted'
      ) {
        return;
      }
      if (outcome.kind === 'unauthenticated') {
        handleSessionExpired();
        return;
      }
      if (outcome.kind === 'error') {
        setNotice({
          kind: 'error',
          message: mapApiError(outcome.status, outcome.payload),
        });
        return;
      }

      const successMessage =
        action === 'submit'
          ? copy.listingSubmittedSuccess
          : copy.listingArchivedSuccess;
      setNotice({
        kind: 'success',
        message: successMessage,
      });
      if (!mountedRef.current) return;
      await Promise.all([
        fetchWorkspace(null, successMessage),
        refetchActiveListings(successMessage),
      ]);
    } catch {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }
      setNotice({ kind: 'error', message: copy.genericError });
    } finally {
      release();
      listingActionBusyRef.current = false;
      if (mountedRef.current) {
        setListingBusyId(null);
      }
    }
  };

  const handleSubmitReviewReply = async (review: OwnerBusinessReviewItem) => {
    if (!selectedBusiness || replySubmittingRef.current || replyBusyId) return;
    const draft = (replyDrafts[review.id] ?? review.seller_reply ?? '').trim();
    if (draft.length < SELLER_REPLY_MIN) {
      setNotice({ kind: 'error', message: copy.replyTooShortError });
      return;
    }

    replySubmittingRef.current = true;
    setReplyBusyId(review.id);
    setNotice(null);
    const { controller, release } = createTrackedMutationController(
      mutationAbortControllersRef.current
    );

    try {
      const res = await fetch(
        `/api/v1/rate/business/reviews/${encodeURIComponent(review.id)}/reply`,
        {
          method: 'POST',
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            business_id: selectedBusiness.id,
            seller_reply: draft,
          }),
        }
      );

      if (!mountedRef.current || controller.signal.aborted) {
        cancelUnreadResponseBody(res);
        return;
      }

      const outcome = await parseBusinessMutationResponse(
        res,
        controller.signal
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        outcome.kind === 'aborted'
      ) {
        return;
      }
      if (outcome.kind === 'unauthenticated') {
        handleSessionExpired();
        return;
      }
      if (outcome.kind === 'error') {
        setNotice({
          kind: 'error',
          message: mapApiError(outcome.status, outcome.payload),
        });
        return;
      }

      setNotice({ kind: 'success', message: copy.replySavedSuccess });
      if (!mountedRef.current) return;
      await fetchWorkspace(null, copy.replySavedSuccess);
    } catch {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }
      setNotice({ kind: 'error', message: copy.genericError });
    } finally {
      release();
      replySubmittingRef.current = false;
      if (mountedRef.current) {
        setReplyBusyId(null);
      }
    }
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const order: readonly DashboardTab[] = ['listings', 'claims', 'reviews'];
    const idx = order.indexOf(activeTab);
    let nextTab: DashboardTab | null = null;
    if (event.key === 'ArrowRight') {
      nextTab = order[(idx + 1) % order.length] ?? 'listings';
    } else if (event.key === 'ArrowLeft') {
      nextTab = order[(idx - 1 + order.length) % order.length] ?? 'listings';
    } else if (event.key === 'Home') {
      nextTab = 'listings';
    } else if (event.key === 'End') {
      nextTab = 'reviews';
    }
    if (!nextTab) return;
    event.preventDefault();
    setActiveTab(nextTab);
    if (nextTab === 'listings') listingsTabRef.current?.focus();
    else if (nextTab === 'claims') claimsTabRef.current?.focus();
    else reviewsTabRef.current?.focus();
  };

  const listingsTabId = `${idPrefix}-tab-listings`;
  const claimsTabId = `${idPrefix}-tab-claims`;
  const reviewsTabId = `${idPrefix}-tab-reviews`;
  const listingsPanelId = `${idPrefix}-panel-listings`;
  const claimsPanelId = `${idPrefix}-panel-claims`;
  const reviewsPanelId = `${idPrefix}-panel-reviews`;

  return (
    <section
      className="mx-auto w-full max-w-[1200px] px-[16px] py-[28px]! sm:px-[24px] sm:py-[36px]!"
      data-testid="business-owner-dashboard"
    >
      <header className="mb-[24px] flex flex-wrap items-start justify-between gap-[16px]">
        <div className="min-w-0 flex-1">
          <div className="mb-[8px] flex items-center gap-[8px]">
            <Badge variant="brand">
              <BusinessIcon name="building" aria-hidden="true" />
              <span>{copy.eyebrow}</span>
            </Badge>
          </div>
          <h1 className="m-[0px]! text-[26px]! leading-[1.2]! font-bold! text-fg-primary! sm:text-[32px]!">
            {copy.pageTitle}
          </h1>
          <p className="mt-[8px]! mb-[0px]! max-w-[760px] text-[14px]! leading-[1.55]! text-fg-secondary!">
            {copy.pageSubtitle}
          </p>
        </div>

        {authState === 'authenticated' && (
          <div className="flex flex-wrap items-center gap-[8px]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setNotice(null);
                void fetchWorkspace(null);
              }}
              data-testid="business-refresh-btn"
            >
              <BusinessIcon name="arrowClockwise" aria-hidden="true" />
              <span>{copy.refreshButton}</span>
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={openCreateBusinessDialog}
              data-testid="business-create-btn"
            >
              <BusinessIcon name="plus" aria-hidden="true" />
              <span>{copy.createBusinessButton}</span>
            </Button>
          </div>
        )}
      </header>

      {notice && (
        <BusinessStatusNoticeBanner
          locale={uiLocale}
          notice={notice}
          onRetry={() => {
            if (notice.retryAction === 'listings') {
              void refetchActiveListings(notice.preservedSuccessMessage);
            } else {
              void fetchWorkspace(null, notice.preservedSuccessMessage);
            }
          }}
        />
      )}

      {authState === 'loading' && (
        <Card data-testid="business-loading-card">
          <CardContent className="py-[40px] text-center text-[14px] text-fg-secondary">
            {copy.loadingWorkspace}
          </CardContent>
        </Card>
      )}

      {authState === 'schema_unavailable' && (
        <BusinessWorkspaceRecoveryCard
          locale={uiLocale}
          kind="schema_unavailable"
          onRetry={() => void fetchWorkspace(null)}
        />
      )}

      {authState === 'load_error' && (
        <BusinessWorkspaceRecoveryCard
          locale={uiLocale}
          kind="load_error"
          detailMessage={loadErrorMessage}
          onRetry={() => void fetchWorkspace(null)}
        />
      )}

      {authState === 'listings_truncated' && (
        <Card role="alert" data-testid="business-listings-truncated-card">
          <CardContent className="flex flex-col items-center gap-[12px] py-[40px] text-center">
            <BusinessIcon
              name="exclamationTriangle"
              aria-hidden="true"
              size={28}
              className="text-status-bad-fg"
            />
            <h2 className="m-[0px]! text-[18px]! font-bold! text-fg-primary!">
              {copy.listingsTruncatedTitle}
            </h2>
            <p className="m-[0px]! max-w-[560px] text-[14px]! leading-[1.55]! text-fg-secondary!">
              {copy.listingsTruncatedDescription}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void fetchWorkspace(null)}
              data-testid="business-listings-truncated-retry-btn"
            >
              <BusinessIcon name="arrowClockwise" aria-hidden="true" />
              <span>{copy.refreshButton}</span>
            </Button>
          </CardContent>
        </Card>
      )}

      {authState === 'memberships_truncated' && (
        <Card role="alert" data-testid="business-memberships-truncated-card">
          <CardContent className="flex flex-col items-center gap-[12px] py-[40px] text-center">
            <BusinessIcon
              name="exclamationTriangle"
              aria-hidden="true"
              size={28}
              className="text-status-bad-fg"
            />
            <h2 className="m-[0px]! text-[18px]! font-bold! text-fg-primary!">
              {copy.membershipsTruncatedTitle}
            </h2>
            <p className="m-[0px]! max-w-[560px] text-[14px]! leading-[1.55]! text-fg-secondary!">
              {copy.membershipsTruncatedDescription}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void fetchWorkspace(null)}
              data-testid="business-memberships-truncated-retry-btn"
            >
              <BusinessIcon name="arrowClockwise" aria-hidden="true" />
              <span>{copy.refreshButton}</span>
            </Button>
          </CardContent>
        </Card>
      )}

      {authState === 'unauthenticated' && (
        <div
          className="flex flex-col gap-[20px]"
          data-testid="business-unauthenticated-state"
        >
          <Card>
            <CardContent className="flex flex-col gap-[16px] py-[28px]!">
              <div className="flex flex-col gap-[8px]">
                <h2 className="m-[0px]! text-[20px]! font-bold! text-fg-primary!">
                  {copy.unauthTitle}
                </h2>
                <p className="m-[0px]! max-w-[680px] text-[14px]! leading-[1.55]! text-fg-secondary!">
                  {copy.unauthSubtitle}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-[10px]">
                <Button asChild variant="primary" wrap>
                  <IntentLink href="/login">{copy.loginCta}</IntentLink>
                </Button>
                <Button asChild variant="outline" wrap>
                  <IntentLink href="/register">{copy.registerCta}</IntentLink>
                </Button>
                <Button asChild variant="ghost" wrap>
                  <IntentLink href="/businesses">
                    {copy.directoryCta}
                  </IntentLink>
                </Button>
              </div>
            </CardContent>
          </Card>

          <div className="grid grid-cols-1 gap-[14px] md:grid-cols-3">
            {copy.unauthBenefits.map((benefit) => (
              <Card key={benefit.title}>
                <CardContent className="flex flex-col gap-[8px]">
                  <div className="inline-flex h-9 w-9 items-center justify-center rounded-[8px] bg-elevated text-brand">
                    <BusinessIcon
                      name="shieldCheck"
                      aria-hidden="true"
                      size={18}
                    />
                  </div>
                  <h3 className="m-[0px]! text-[15px]! font-bold! text-fg-primary!">
                    {benefit.title}
                  </h3>
                  <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                    {benefit.description}
                  </p>
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      )}

      {authState === 'authenticated' && businesses.length === 0 && (
        <Card data-testid="business-empty-workspace">
          <CardContent className="flex flex-col items-center gap-[12px] py-[44px] text-center">
            <div className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-elevated text-brand">
              <BusinessIcon name="building" aria-hidden="true" size={22} />
            </div>
            <h2 className="m-[0px]! text-[20px]! font-bold! text-fg-primary!">
              {copy.emptyWorkspaceTitle}
            </h2>
            <p className="m-[0px]! max-w-[540px] text-[14px]! leading-[1.55]! text-fg-secondary!">
              {copy.emptyWorkspaceDescription}
            </p>
            <Button
              type="button"
              variant="primary"
              onClick={openCreateBusinessDialog}
            >
              <BusinessIcon name="plus" aria-hidden="true" />
              <span>{copy.createBusinessButton}</span>
            </Button>
          </CardContent>
        </Card>
      )}

      {authState === 'authenticated' && selectedBusiness && (
        <div className="flex flex-col gap-[20px]">
          {businesses.length > 1 && (
            <div
              className="flex flex-wrap items-center gap-[8px]"
              role="group"
              aria-label={copy.switcherLabel}
              data-testid="business-switcher"
            >
              {businesses.map((biz) => {
                const active = biz.id === selectedBusiness.id;
                return (
                  <Button
                    key={biz.id}
                    type="button"
                    size="sm"
                    variant={active ? 'primary' : 'outline'}
                    aria-pressed={active}
                    onClick={() => {
                      if (biz.id !== selectedBusiness.id) {
                        activeListingsScopeRef.current = {
                          businessId: biz.id,
                          statusFilter: listingStatusFilter,
                        };
                        setNotice(null);
                        setSelectedBusinessId(biz.id);
                      }
                    }}
                  >
                    <BusinessIcon name="globe" aria-hidden="true" />
                    <span>{biz.primary_domain ?? biz.name}</span>
                  </Button>
                );
              })}
            </div>
          )}

          {/* Selected Business Summary Card */}
          <Card data-testid="business-summary-card">
            <CardContent className="flex flex-col gap-[16px]">
              <div className="flex flex-wrap items-start justify-between gap-[12px]">
                <div className="flex min-w-0 flex-1 flex-col gap-[8px]">
                  <div className="flex flex-wrap items-center gap-[8px]">
                    <h2 className="m-[0px]! text-[22px]! font-bold! text-fg-primary!">
                      {selectedBusiness.name}
                    </h2>
                    <Badge
                      variant={verificationStatusBadgeVariant(
                        selectedBusiness.verification_status
                      )}
                    >
                      {
                        labels.verificationStatuses[
                          selectedBusiness.verification_status
                        ]
                      }
                    </Badge>
                    {selectedBusiness.domain_verified_at && (
                      <Badge variant="info">
                        <BusinessIcon
                          name="checkCircleFill"
                          aria-hidden="true"
                        />
                        <span>{copy.domainVerifiedBadge}</span>
                      </Badge>
                    )}
                    <Badge variant="secondary">
                      {labels.memberRoles[selectedBusiness.member_role]}
                    </Badge>
                  </div>

                  {selectedBusiness.primary_domain && (
                    <div className="flex flex-wrap items-center gap-[8px] text-[14px] font-semibold text-fg-primary">
                      <BusinessIcon
                        name="globe"
                        aria-hidden="true"
                        className="text-brand"
                      />
                      <span className="rate-mono">
                        {selectedBusiness.primary_domain}
                      </span>
                      {isSafeExternalHttpUrl(selectedBusiness.website_url) && (
                        <a
                          href={selectedBusiness.website_url}
                          target="_blank"
                          rel="noopener noreferrer nofollow"
                          className="inline-flex items-center gap-[4px] text-[12px] font-medium text-fg-secondary hover:text-brand"
                        >
                          <BusinessIcon
                            name="arrowUpRight"
                            aria-hidden="true"
                          />
                          <span>{selectedBusiness.website_url}</span>
                        </a>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-[6px]">
                    {selectedBusiness.business_roles.map((role) => (
                      <Badge key={role} variant="outline">
                        {labels.businessTypes[role]}
                      </Badge>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-[8px]">
                  {selectedBusiness.verification_status === 'verified' && (
                    <IntentLink
                      href={`/businesses/${selectedBusiness.slug}`}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-default bg-surface px-3 text-[12px] font-semibold text-fg-primary no-underline hover:bg-elevated"
                    >
                      <BusinessIcon name="patchCheck" aria-hidden="true" />
                      <span>{copy.viewPublicProfile}</span>
                    </IntentLink>
                  )}
                  {canManageBusiness && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={openEditBusinessDialog}
                      data-testid="business-edit-btn"
                    >
                      <BusinessIcon name="pencil" aria-hidden="true" />
                      <span>{copy.editBusinessButton}</span>
                    </Button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-[10px] sm:grid-cols-4">
                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                  <div className="text-[12px] text-fg-secondary">
                    {copy.statTotal}
                  </div>
                  <div className="rate-tabular text-[20px] font-bold text-fg-primary">
                    {selectedBusiness.listing_counts.total}
                  </div>
                </div>
                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                  <div className="text-[12px] text-fg-secondary">
                    {copy.statApproved}
                  </div>
                  <div className="rate-tabular text-[20px] font-bold text-status-good-fg">
                    {selectedBusiness.listing_counts.approved}
                  </div>
                </div>
                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                  <div className="text-[12px] text-fg-secondary">
                    {copy.statPending}
                  </div>
                  <div className="rate-tabular text-[20px] font-bold text-status-warn-fg">
                    {selectedBusiness.listing_counts.pending_review}
                  </div>
                </div>
                <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                  <div className="text-[12px] text-fg-secondary">
                    {copy.statDraft}
                  </div>
                  <div className="rate-tabular text-[20px] font-bold text-fg-primary">
                    {selectedBusiness.listing_counts.draft}
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Workspace Tabs */}
          <TabsList
            aria-label={copy.pageTitle}
            onKeyDown={handleTabKeyDown}
            data-testid="business-workspace-tabs"
          >
            <TabsTrigger
              ref={listingsTabRef}
              id={listingsTabId}
              aria-controls={listingsPanelId}
              active={activeTab === 'listings'}
              onClick={() => setActiveTab('listings')}
              data-testid="business-tab-listings"
            >
              <BusinessIcon name="layers" aria-hidden="true" />
              <span>{copy.tabListings}</span>
              <Badge variant="secondary">
                {selectedBusinessListings.length}
              </Badge>
            </TabsTrigger>
            <TabsTrigger
              ref={claimsTabRef}
              id={claimsTabId}
              aria-controls={claimsPanelId}
              active={activeTab === 'claims'}
              onClick={() => setActiveTab('claims')}
              data-testid="business-tab-claims"
            >
              <BusinessIcon name="link45Deg" aria-hidden="true" />
              <span>{copy.tabClaims}</span>
              <Badge variant="secondary">{legacyClaims.length}</Badge>
            </TabsTrigger>
            <TabsTrigger
              ref={reviewsTabRef}
              id={reviewsTabId}
              aria-controls={reviewsPanelId}
              active={activeTab === 'reviews'}
              onClick={() => setActiveTab('reviews')}
              data-testid="business-tab-reviews"
            >
              <BusinessIcon name="chatSquareText" aria-hidden="true" />
              <span>{copy.tabReviews}</span>
              <Badge variant="secondary">
                {selectedBusinessReviews.length}
              </Badge>
            </TabsTrigger>
          </TabsList>

          {/* Tab 1: Listings & Related Items */}
          <TabsContent
            id={listingsPanelId}
            aria-labelledby={listingsTabId}
            active={activeTab === 'listings'}
          >
            <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[10px]">
              <div
                className="flex flex-wrap items-center gap-[6px]"
                data-testid="business-listing-status-filters"
              >
                {LISTING_STATUS_FILTERS.map((statusKey) => (
                  <Button
                    key={statusKey}
                    type="button"
                    size="sm"
                    variant={
                      listingStatusFilter === statusKey ? 'primary' : 'outline'
                    }
                    aria-pressed={listingStatusFilter === statusKey}
                    onClick={() => {
                      if (statusKey !== listingStatusFilter) {
                        activeListingsScopeRef.current = {
                          businessId: selectedBusiness.id,
                          statusFilter: statusKey,
                        };
                        setNotice(null);
                        setListingStatusFilter(statusKey);
                      }
                    }}
                  >
                    {statusKey === 'all'
                      ? copy.allStatusesLabel
                      : labels.listingStatuses[statusKey]}
                  </Button>
                ))}
              </div>

              {canManageListings ? (
                <div className="flex flex-wrap items-center gap-[8px]">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => openLinkItemDialog()}
                    data-testid="business-link-item-btn"
                  >
                    <BusinessIcon name="link45Deg" aria-hidden="true" />
                    <span>{copy.linkExistingButton}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    onClick={openCreateListingDialog}
                    data-testid="business-create-listing-btn"
                  >
                    <BusinessIcon name="plus" aria-hidden="true" />
                    <span>{copy.createListingButton}</span>
                  </Button>
                </div>
              ) : (
                <span className="text-[12px] text-fg-secondary">
                  {copy.roleReadOnlyHint}
                </span>
              )}
            </div>

            {visibleListingsState.kind === 'loading' ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.loadingListings}
                </CardContent>
              </Card>
            ) : visibleListingsState.kind === 'error' ? (
              <BusinessListingsErrorCard
                locale={uiLocale}
                detailMessage={visibleListingsState.errorMessage}
                onRetry={() =>
                  void fetchListingsForBusiness(
                    selectedBusiness.id,
                    listingStatusFilter
                  )
                }
              />
            ) : visibleListingsState.kind === 'empty' ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.emptyListings}
                </CardContent>
              </Card>
            ) : (
              <div className="flex flex-col gap-[12px]">
                {selectedBusinessListings.map((listing) => {
                  const isBusy = listingBusyId === listing.id;
                  const canEdit =
                    canManageListings &&
                    (listing.status === 'draft' ||
                      listing.status === 'rejected');
                  const canArchive =
                    canManageListings && listing.status !== 'archived';
                  return (
                    <Card
                      key={listing.id}
                      data-testid={`business-listing-row-${listing.id}`}
                    >
                      <CardContent className="flex flex-col gap-[12px]">
                        <div className="flex flex-wrap items-start justify-between gap-[10px]">
                          <div className="flex min-w-0 flex-1 flex-col gap-[6px]">
                            <div className="flex flex-wrap items-center gap-[6px]">
                              <Badge
                                variant={listingStatusBadgeVariant(
                                  listing.status
                                )}
                              >
                                {labels.listingStatuses[listing.status]}
                              </Badge>
                              <Badge variant="brand">
                                {
                                  labels.relationshipRoles[
                                    listing.relationship_role
                                  ]
                                }
                              </Badge>
                              <Badge variant="secondary">
                                {labels.listingKinds[listing.listing_kind]}
                              </Badge>
                            </div>
                            <h3 className="m-[0px]! text-[16px]! font-bold! text-fg-primary!">
                              {listing.title}
                            </h3>
                            {listing.summary && (
                              <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                                {listing.summary}
                              </p>
                            )}
                          </div>

                          {(() => {
                            const weighted =
                              typeof listing.user_rating_weighted ===
                                'number' &&
                              Number.isFinite(listing.user_rating_weighted) &&
                              listing.user_rating_weighted > 0
                                ? listing.user_rating_weighted
                                : null;
                            const fallbackAvg =
                              resolveMarketplaceAverageRating5(listing);
                            const effectiveRating =
                              weighted ??
                              (fallbackAvg > 0 ? fallbackAvg : null);
                            if (effectiveRating === null) return null;
                            return (
                              <StarRating
                                value={effectiveRating}
                                count={resolveEffectiveReviewCount(listing)}
                                size="sm"
                              />
                            );
                          })()}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px] text-[12px] text-fg-secondary">
                          {listing.item_slug && (
                            <span>
                              {copy.linkedItemLabel}:{' '}
                              <span className="rate-mono text-fg-primary">
                                {listing.item_slug}
                              </span>
                            </span>
                          )}
                          {listing.price_vnd !== null && (
                            <span className="rate-tabular">
                              {copy.priceLabel}:{' '}
                              <strong className="text-fg-primary">
                                {formatPriceVnd(listing.price_vnd, uiLocale)}
                              </strong>
                            </span>
                          )}
                          {listing.province && <span>{listing.province}</span>}
                        </div>

                        {listing.moderation_note && (
                          <p className="m-[0px]! rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[10px] py-[6px] text-[12px]! text-fg-secondary!">
                            <strong className="text-fg-primary">
                              {copy.moderationNoteLabel}:{' '}
                            </strong>
                            {listing.moderation_note}
                          </p>
                        )}

                        <div className="flex flex-wrap items-center gap-[8px]">
                          {canEdit && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={isBusy}
                                onClick={() =>
                                  void handleListingQuickAction(
                                    listing,
                                    'submit'
                                  )
                                }
                              >
                                <BusinessIcon
                                  name="checkCircle"
                                  aria-hidden="true"
                                />
                                <span>{copy.submitForReviewButton}</span>
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={isBusy}
                                onClick={() => openEditListingDialog(listing)}
                              >
                                <BusinessIcon
                                  name="pencil"
                                  aria-hidden="true"
                                />
                                <span>{copy.editDraftButton}</span>
                              </Button>
                            </>
                          )}
                          {listing.public_href && (
                            <>
                              <IntentLink
                                href={listing.public_href}
                                className="inline-flex h-8 items-center gap-1.5 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-default bg-surface px-3 text-[12px] font-semibold text-fg-primary no-underline hover:bg-elevated"
                              >
                                <BusinessIcon
                                  name="arrowUpRight"
                                  aria-hidden="true"
                                />
                                <span>{copy.viewLivePageButton}</span>
                              </IntentLink>
                              {listing.listing_kind === 'place' && (
                                <IntentLink
                                  href={`${listing.public_href}#photos`}
                                  className="inline-flex h-8 items-center gap-1.5 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-default bg-surface px-3 text-[12px] font-semibold text-fg-primary no-underline hover:bg-elevated"
                                >
                                  <BusinessIcon
                                    name="image"
                                    aria-hidden="true"
                                  />
                                  <span>{copy.managePhotosButton}</span>
                                </IntentLink>
                              )}
                            </>
                          )}
                          {canArchive && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline-primary"
                              disabled={isBusy}
                              onClick={() =>
                                void handleListingQuickAction(
                                  listing,
                                  'archive'
                                )
                              }
                            >
                              {copy.archiveButton}
                            </Button>
                          )}
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </TabsContent>

          {/* Tab 2: Legacy Claims */}
          <TabsContent
            id={claimsPanelId}
            aria-labelledby={claimsTabId}
            active={activeTab === 'claims'}
          >
            {legacyClaims.length === 0 ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.emptyClaims}
                </CardContent>
              </Card>
            ) : (
              <div className="flex flex-col gap-[12px]">
                {legacyClaims.map((claim) => (
                  <Card key={claim.id} data-testid={`legacy-claim-${claim.id}`}>
                    <CardContent className="flex flex-wrap items-center justify-between gap-[12px]">
                      <div className="flex min-w-0 flex-1 flex-col gap-[6px]">
                        <div className="flex flex-wrap items-center gap-[6px]">
                          <Badge
                            variant={
                              claim.status === 'verified'
                                ? 'success'
                                : claim.status === 'pending'
                                  ? 'warning'
                                  : 'danger'
                            }
                          >
                            {claim.status}
                          </Badge>
                          {claim.business_id && (
                            <Badge variant="info">
                              {copy.claimLinkedBadge}
                            </Badge>
                          )}
                        </div>
                        <div className="text-[15px] font-bold text-fg-primary">
                          {claim.item_name ?? claim.item_slug ?? claim.item_id}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px] text-[12px] text-fg-secondary">
                          {claim.business_email && (
                            <span>
                              {copy.claimEmailLabel}: {claim.business_email}
                            </span>
                          )}
                          <span>
                            {copy.claimMethodLabel}: {claim.verification_method}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-[8px]">
                        {claim.public_href && (
                          <IntentLink
                            href={claim.public_href}
                            className="inline-flex h-8 items-center gap-1.5 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-default bg-surface px-3 text-[12px] font-semibold text-fg-primary no-underline hover:bg-elevated"
                          >
                            {copy.viewLivePageButton}
                          </IntentLink>
                        )}
                        {canManageListings && (
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            onClick={() => openLinkItemDialog(claim.item_id)}
                          >
                            <BusinessIcon name="link45Deg" aria-hidden="true" />
                            <span>{copy.linkClaimToBusinessButton}</span>
                          </Button>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}
          </TabsContent>

          {/* Tab 3: Customer Review Replies */}
          <TabsContent
            id={reviewsPanelId}
            aria-labelledby={reviewsTabId}
            active={activeTab === 'reviews'}
          >
            {selectedBusiness.verification_status !== 'verified' && (
              <div className="mb-[14px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg px-[14px] py-[10px] text-[13px] font-medium text-status-warn-fg">
                {copy.verifyBeforeReplyHint}
              </div>
            )}

            {reviewsDegraded && (
              <div
                role="status"
                data-testid="business-reviews-degraded-warning"
                className="mb-[14px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg px-[14px] py-[10px] text-[13px] font-medium text-status-warn-fg"
              >
                {copy.reviewsDegradedWarning}
              </div>
            )}

            {selectedBusinessReviews.length === 0 ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.emptyReviews}
                </CardContent>
              </Card>
            ) : (
              <div className="flex flex-col gap-[12px]">
                {selectedBusinessReviews.map((review) => {
                  const isBusy = replyBusyId === review.id;
                  const draftValue =
                    replyDrafts[review.id] ?? review.seller_reply ?? '';
                  const canReply =
                    selectedBusiness.verification_status === 'verified';
                  return (
                    <Card
                      key={review.id}
                      data-testid={`business-review-row-${review.id}`}
                    >
                      <CardHeader className="border-b-[1px] border-solid border-border-subtle pb-[12px]">
                        <div className="flex flex-wrap items-center justify-between gap-[8px]">
                          <div className="flex flex-wrap items-center gap-[8px]">
                            <span className="text-[14px] font-bold text-fg-primary">
                              {review.author_name}
                            </span>
                            <StarRating value={review.rating_star} size="sm" />
                          </div>
                          <span className="text-[12px] text-fg-secondary">
                            {formatDate(review.created_at, uiLocale)}
                          </span>
                        </div>
                        {review.item_name && (
                          <div className="text-[12px] text-fg-secondary">
                            {review.public_href ? (
                              <IntentLink
                                href={review.public_href}
                                className="font-medium text-fg-primary hover:text-brand"
                              >
                                {review.item_name}
                              </IntentLink>
                            ) : (
                              review.item_name
                            )}
                          </div>
                        )}
                      </CardHeader>
                      <CardContent className="flex flex-col gap-[12px]">
                        {review.comment && (
                          <p className="m-[0px]! text-[14px]! leading-[1.55]! text-fg-primary!">
                            {review.comment}
                          </p>
                        )}

                        {review.seller_reply && (
                          <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                            <div className="mb-[4px] flex flex-wrap items-center justify-between gap-[6px] text-[12px]">
                              <span className="font-semibold text-fg-primary">
                                {copy.officialReplyLabel}
                              </span>
                              <span className="text-fg-secondary">
                                {formatDate(review.seller_reply_at, uiLocale)}
                              </span>
                            </div>
                            <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                              {review.seller_reply}
                            </p>
                          </div>
                        )}

                        <div className="flex flex-col gap-[8px]">
                          <textarea
                            rows={3}
                            maxLength={5000}
                            aria-label={copy.officialReplyLabel}
                            placeholder={copy.replyPlaceholder}
                            disabled={!canReply || isBusy}
                            value={draftValue}
                            onChange={(event) =>
                              setReplyDrafts((prev) => ({
                                ...prev,
                                [review.id]: event.target.value,
                              }))
                            }
                            className="w-full rounded-[var(--rate-radius-input)] border-[1px] border-solid border-border-default bg-surface px-[12px] py-[8px] text-[13px] text-fg-primary placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:opacity-50"
                          />
                          <div className="flex justify-end">
                            <Button
                              type="button"
                              size="sm"
                              variant="primary"
                              disabled={!canReply || isBusy}
                              onClick={() =>
                                void handleSubmitReviewReply(review)
                              }
                            >
                              <BusinessIcon
                                name="sendFill"
                                aria-hidden="true"
                              />
                              <span>
                                {isBusy
                                  ? copy.savingButton
                                  : review.seller_reply
                                    ? copy.updateReplyButton
                                    : copy.sendReplyButton}
                              </span>
                            </Button>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </TabsContent>
        </div>
      )}

      {/* Create / Edit Business Profile Modal */}
      <Dialog
        open={businessDialogMode !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setBusinessDialogMode(null);
        }}
        className="w-[min(680px,calc(100vw-2rem))]"
        data-testid="business-profile-dialog"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div className="min-w-0">
            <DialogTitle>
              {businessDialogMode === 'edit'
                ? copy.editBusinessDialogTitle
                : copy.createBusinessDialogTitle}
            </DialogTitle>
            <DialogDescription>
              {copy.businessDialogDescription}
            </DialogDescription>
          </div>
          <DialogClose aria-label={copy.closeLabel}>
            <BusinessIcon name="x" aria-hidden="true" size={20} />
          </DialogClose>
        </DialogHeader>

        <form
          onSubmit={handleSubmitBusiness}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex min-h-0 flex-1 flex-col gap-[14px] overflow-y-auto px-[20px] py-[16px]">
            <div>
              <label
                htmlFor={`${idPrefix}-biz-website`}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.websiteUrlLabel} *
              </label>
              <Input
                id={`${idPrefix}-biz-website`}
                type="url"
                required
                value={bizWebsiteUrl}
                onChange={(event) => setBizWebsiteUrl(event.target.value)}
                placeholder={copy.websiteUrlPlaceholder}
                autoComplete="url"
                data-testid="business-website-input"
              />
              {bizWebsiteUrl.trim().length > 0 && (
                <p
                  className={
                    previewDomain
                      ? 'mt-[6px]! mb-[0px]! text-[12px]! font-medium text-status-good-fg!'
                      : 'mt-[6px]! mb-[0px]! text-[12px]! font-medium text-status-bad-fg!'
                  }
                  data-testid="business-domain-preview"
                >
                  {previewDomain
                    ? copy.normalizedDomainPreview(previewDomain)
                    : copy.invalidDomainPreview}
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
              <div>
                <label
                  htmlFor={`${idPrefix}-biz-name`}
                  className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
                >
                  {copy.businessNameLabel} *
                </label>
                <Input
                  id={`${idPrefix}-biz-name`}
                  type="text"
                  required
                  minLength={2}
                  maxLength={160}
                  value={bizName}
                  onChange={(event) => setBizName(event.target.value)}
                  placeholder={copy.businessNamePlaceholder}
                  autoComplete="organization"
                />
              </div>
              <div>
                <label
                  htmlFor={`${idPrefix}-biz-legal`}
                  className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
                >
                  {copy.legalNameLabel}
                </label>
                <Input
                  id={`${idPrefix}-biz-legal`}
                  type="text"
                  maxLength={200}
                  value={bizLegalName}
                  onChange={(event) => setBizLegalName(event.target.value)}
                  placeholder={copy.legalNamePlaceholder}
                />
              </div>
            </div>

            <div>
              <span className="mb-[6px] block text-[13px] font-semibold text-fg-primary">
                {copy.primaryTypeLabel} *
              </span>
              <div className="flex flex-wrap gap-[6px]">
                {BUSINESS_TYPES.map((typeOption) => (
                  <Button
                    key={typeOption}
                    type="button"
                    size="sm"
                    variant={
                      bizPrimaryType === typeOption ? 'primary' : 'outline'
                    }
                    aria-pressed={bizPrimaryType === typeOption}
                    onClick={() => handleSelectPrimaryType(typeOption)}
                  >
                    {labels.businessTypes[typeOption]}
                  </Button>
                ))}
              </div>
            </div>

            <fieldset className="m-[0px] rounded-[10px] border-[1px] border-solid border-border-subtle p-[12px]">
              <legend className="px-[4px] text-[13px] font-semibold text-fg-primary">
                {copy.hybridRolesLegend}
              </legend>
              <p className="mt-[0px]! mb-[8px]! text-[12px]! text-fg-secondary!">
                {copy.hybridRolesHint}
              </p>
              <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-2">
                {BUSINESS_TYPES.map((roleOption) => {
                  const checked =
                    roleOption === bizPrimaryType ||
                    bizRoles.includes(roleOption);
                  return (
                    <label
                      key={roleOption}
                      className="flex cursor-pointer items-center gap-[8px] text-[13px] text-fg-primary"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={roleOption === bizPrimaryType}
                        onChange={() => handleToggleHybridRole(roleOption)}
                      />
                      <span>{labels.businessTypes[roleOption]}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-3">
              <div>
                <label
                  htmlFor={`${idPrefix}-biz-email`}
                  className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
                >
                  {copy.contactEmailLabel}
                </label>
                <Input
                  id={`${idPrefix}-biz-email`}
                  type="email"
                  autoComplete="email"
                  value={bizContactEmail}
                  onChange={(event) => setBizContactEmail(event.target.value)}
                />
              </div>
              <div>
                <label
                  htmlFor={`${idPrefix}-biz-phone`}
                  className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
                >
                  {copy.contactPhoneLabel}
                </label>
                <Input
                  id={`${idPrefix}-biz-phone`}
                  type="tel"
                  autoComplete="tel"
                  value={bizContactPhone}
                  onChange={(event) => setBizContactPhone(event.target.value)}
                />
              </div>
              <div>
                <label
                  htmlFor={`${idPrefix}-biz-tax`}
                  className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
                >
                  {copy.taxIdLabel}
                </label>
                <Input
                  id={`${idPrefix}-biz-tax`}
                  type="text"
                  maxLength={64}
                  value={bizTaxId}
                  onChange={(event) => setBizTaxId(event.target.value)}
                />
              </div>
            </div>

            <div>
              <label
                htmlFor={`${idPrefix}-biz-desc`}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.descriptionLabel}
              </label>
              <textarea
                id={`${idPrefix}-biz-desc`}
                rows={3}
                maxLength={2000}
                value={bizDescription}
                onChange={(event) => setBizDescription(event.target.value)}
                placeholder={copy.descriptionPlaceholder}
                className="w-full rounded-[var(--rate-radius-input)] border-[1px] border-solid border-border-default bg-surface px-[12px] py-[8px] text-[13px] text-fg-primary placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
              />
            </div>

            {bizDialogError && (
              <div
                role="alert"
                className="rounded-[8px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[12px] py-[8px] text-[13px] font-medium text-status-bad-fg"
              >
                {bizDialogError}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setBusinessDialogMode(null)}
            >
              {copy.cancelLabel}
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={bizSubmitting || !previewDomain}
            >
              {bizSubmitting ? copy.savingButton : copy.saveBusinessButton}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* Create / Edit Listing Modal */}
      <Dialog
        open={listingDialogMode !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setListingDialogMode(null);
        }}
        className="w-[min(680px,calc(100vw-2rem))]"
        data-testid="business-listing-dialog"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div className="min-w-0">
            <DialogTitle>
              {listingDialogMode === 'edit'
                ? copy.editListingDialogTitle
                : copy.createListingDialogTitle}
            </DialogTitle>
            <DialogDescription>
              {copy.listingDialogDescription}
            </DialogDescription>
          </div>
          <DialogClose aria-label={copy.closeLabel}>
            <BusinessIcon name="x" aria-hidden="true" size={20} />
          </DialogClose>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-[14px] overflow-y-auto px-[20px] py-[16px]">
          <div>
            <span className="mb-[6px] block text-[13px] font-semibold text-fg-primary">
              {copy.listingKindLabel} *
            </span>
            <div className="flex flex-wrap gap-[6px]">
              {LISTING_KINDS.map((kindOption) => (
                <Button
                  key={kindOption}
                  type="button"
                  size="sm"
                  variant={listingKind === kindOption ? 'primary' : 'outline'}
                  aria-pressed={listingKind === kindOption}
                  onClick={() => setListingKind(kindOption)}
                >
                  {labels.listingKinds[kindOption]}
                </Button>
              ))}
            </div>
          </div>

          <div>
            <span className="mb-[6px] block text-[13px] font-semibold text-fg-primary">
              {copy.relationshipRoleLabel} *
            </span>
            <div className="flex flex-wrap gap-[6px]">
              {LISTING_RELATIONSHIP_ROLES.map((roleOption) => (
                <Button
                  key={roleOption}
                  type="button"
                  size="sm"
                  variant={listingRole === roleOption ? 'primary' : 'outline'}
                  aria-pressed={listingRole === roleOption}
                  onClick={() => setListingRole(roleOption)}
                >
                  {labels.relationshipRoles[roleOption]}
                </Button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
            <div>
              <label
                htmlFor={`${idPrefix}-listing-title`}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.listingTitleLabel} *
              </label>
              <Input
                id={`${idPrefix}-listing-title`}
                type="text"
                required
                minLength={2}
                maxLength={200}
                value={listingTitle}
                onChange={(event) => setListingTitle(event.target.value)}
                placeholder={copy.listingTitlePlaceholder}
              />
            </div>
            <div>
              <label
                htmlFor={`${idPrefix}-listing-cat`}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.categorySlugLabel}
              </label>
              <Input
                id={`${idPrefix}-listing-cat`}
                type="text"
                maxLength={100}
                value={listingCategorySlug}
                onChange={(event) => setListingCategorySlug(event.target.value)}
                placeholder={copy.categorySlugPlaceholder}
              />
            </div>
          </div>

          <div>
            <label
              htmlFor={`${idPrefix}-listing-summary`}
              className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
            >
              {copy.summaryLabel}
            </label>
            <textarea
              id={`${idPrefix}-listing-summary`}
              rows={3}
              maxLength={2000}
              value={listingSummary}
              onChange={(event) => setListingSummary(event.target.value)}
              placeholder={copy.summaryPlaceholder}
              className="w-full rounded-[var(--rate-radius-input)] border-[1px] border-solid border-border-default bg-surface px-[12px] py-[8px] text-[13px] text-fg-primary placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            />
          </div>

          <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
            <div>
              <label
                htmlFor={`${idPrefix}-listing-url`}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.listingWebsiteLabel}
              </label>
              <Input
                id={`${idPrefix}-listing-url`}
                type="url"
                value={listingWebsiteUrl}
                onChange={(event) => setListingWebsiteUrl(event.target.value)}
              />
            </div>
            <div>
              <label
                htmlFor={`${idPrefix}-listing-price`}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.priceVndLabel}
              </label>
              <Input
                id={`${idPrefix}-listing-price`}
                type="text"
                inputMode="numeric"
                value={listingPriceVnd}
                onChange={(event) => setListingPriceVnd(event.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
            <div>
              <label
                htmlFor={`${idPrefix}-listing-address`}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.addressLabel}
              </label>
              <Input
                id={`${idPrefix}-listing-address`}
                type="text"
                maxLength={500}
                value={listingAddress}
                onChange={(event) => setListingAddress(event.target.value)}
              />
            </div>
            <div>
              <label
                htmlFor={`${idPrefix}-listing-province`}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.provinceLabel}
              </label>
              <Input
                id={`${idPrefix}-listing-province`}
                type="text"
                maxLength={80}
                value={listingProvince}
                onChange={(event) => setListingProvince(event.target.value)}
              />
            </div>
          </div>

          {listingDialogError && (
            <div
              role="alert"
              className="rounded-[8px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[12px] py-[8px] text-[13px] font-medium text-status-bad-fg"
            >
              {listingDialogError}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setListingDialogMode(null)}
          >
            {copy.cancelLabel}
          </Button>
          {listingDialogMode === 'create' ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={listingSubmitting || !listingTitle.trim()}
                onClick={() => void submitListingModal(false)}
              >
                {copy.saveDraftButton}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={listingSubmitting || !listingTitle.trim()}
                onClick={() => void submitListingModal(true)}
              >
                {listingSubmitting
                  ? copy.savingButton
                  : copy.submitListingButton}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={listingSubmitting || !listingTitle.trim()}
              onClick={() => void submitListingModal(false)}
            >
              {listingSubmitting ? copy.savingButton : copy.saveChangesButton}
            </Button>
          )}
        </DialogFooter>
      </Dialog>

      {/* Link Existing Catalog Item Modal */}
      <Dialog
        open={linkDialogOpen}
        onOpenChange={setLinkDialogOpen}
        className="w-[min(600px,calc(100vw-2rem))]"
        data-testid="business-link-item-dialog"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div className="min-w-0">
            <DialogTitle>{copy.linkItemDialogTitle}</DialogTitle>
            <DialogDescription>
              {copy.linkItemDialogDescription}
            </DialogDescription>
          </div>
          <DialogClose aria-label={copy.closeLabel}>
            <BusinessIcon name="x" aria-hidden="true" size={20} />
          </DialogClose>
        </DialogHeader>

        <form
          onSubmit={handleSubmitLinkItem}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex min-h-0 flex-1 flex-col gap-[14px] overflow-y-auto px-[20px] py-[16px]">
            <div>
              <label
                htmlFor={`${idPrefix}-link-item`}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.itemSlugOrIdLabel} *
              </label>
              <Input
                id={`${idPrefix}-link-item`}
                type="text"
                required
                value={linkItemInput}
                onChange={(event) => setLinkItemInput(event.target.value)}
                placeholder={copy.itemSlugOrIdPlaceholder}
              />
            </div>

            <div>
              <span className="mb-[6px] block text-[13px] font-semibold text-fg-primary">
                {copy.relationshipRoleLabel} *
              </span>
              <div className="flex flex-wrap gap-[6px]">
                {LISTING_RELATIONSHIP_ROLES.map((roleOption) => (
                  <Button
                    key={roleOption}
                    type="button"
                    size="sm"
                    variant={linkRole === roleOption ? 'primary' : 'outline'}
                    aria-pressed={linkRole === roleOption}
                    onClick={() => setLinkRole(roleOption)}
                  >
                    {labels.relationshipRoles[roleOption]}
                  </Button>
                ))}
              </div>
            </div>

            <div>
              <label
                htmlFor={`${idPrefix}-link-title`}
                className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
              >
                {copy.optionalTitleLabel}
              </label>
              <Input
                id={`${idPrefix}-link-title`}
                type="text"
                maxLength={200}
                value={linkTitle}
                onChange={(event) => setLinkTitle(event.target.value)}
              />
            </div>

            {linkDialogError && (
              <div
                role="alert"
                className="rounded-[8px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[12px] py-[8px] text-[13px] font-medium text-status-bad-fg"
              >
                {linkDialogError}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setLinkDialogOpen(false)}
            >
              {copy.cancelLabel}
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={linkSubmitting || !linkItemInput.trim()}
            >
              {linkSubmitting ? copy.savingButton : copy.confirmLinkButton}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </section>
  );
}
