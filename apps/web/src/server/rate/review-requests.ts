import 'server-only';
import { getRateClient } from '@/lib/rate-api';
import { createLogger } from '@/lib/logger';
import {
  isValidUuid,
  normalizeRequestSort,
  parseRequestSourceUrl,
  sanitizeRequestInput,
  type PublicReviewerProfileSummary,
  type ReviewRequestItem,
  type ReviewRequestSort,
  type ReviewRequestStatus,
} from '@/lib/review-requests-shared';

export {
  MAX_REQUEST_BOUNTY,
  MAX_REQUEST_NOTE_LENGTH,
  MAX_REQUEST_TITLE_LENGTH,
  MAX_REQUEST_URL_LENGTH,
  MIN_REQUEST_BOUNTY,
  MIN_REQUEST_TITLE_LENGTH,
  REVIEW_REQUEST_SORTS,
  isValidUuid,
  normalizeRequestSort,
  parseRequestSourceUrl,
  sanitizeRequestInput,
  type ParsedRequestSourceUrl,
  type PublicReviewerProfileSummary,
  type ReviewRequestItem,
  type ReviewRequestSort,
  type ReviewRequestStatus,
  type SanitizeRequestInputResult,
  type SanitizedCreateReviewRequestInput,
} from '@/lib/review-requests-shared';

const log = createLogger('server.rate.review-requests');

const REVIEW_REQUEST_PUBLIC_COLUMNS =
  'id, requester_profile_id, item_id, requested_title, source_url, category_slug, question_note, bounty_rate, watcher_count, status, fulfilled_review_id, created_at';

const REVIEWER_PROFILE_PUBLIC_COLUMNS =
  'id, slug, display_name, rank_tier, level, identity_level';

const MISSING_SCHEMA_CODES = new Set([
  'PGRST205',
  'PGRST204',
  'PGRST200',
  '42P01',
  '42703',
  '42501',
]);

interface PostgrestLikeError {
  code?: unknown;
  status?: unknown;
  message?: unknown;
}

interface PostgrestLikeResult<T = unknown> {
  data: T | null;
  error: PostgrestLikeError | null;
  count?: number | null;
}

interface PostgrestQueryBuilder {
  select: (
    columns: string,
    options?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }
  ) => PostgrestQueryBuilder;
  insert: (values: Record<string, unknown>) => PostgrestQueryBuilder;
  delete: () => PostgrestQueryBuilder;
  eq: (column: string, value: unknown) => PostgrestQueryBuilder;
  gt: (column: string, value: unknown) => PostgrestQueryBuilder;
  in: (column: string, values: readonly unknown[]) => PostgrestQueryBuilder;
  order: (
    column: string,
    options?: { ascending?: boolean }
  ) => PostgrestQueryBuilder;
  limit: (count: number) => PostgrestQueryBuilder;
  maybeSingle: () => Promise<PostgrestLikeResult>;
  single: () => Promise<PostgrestLikeResult>;
  then: <TResult1 = PostgrestLikeResult, TResult2 = never>(
    onfulfilled?:
      | ((value: PostgrestLikeResult) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ) => Promise<TResult1 | TResult2>;
}

export interface ReviewRequestsSchemaClient {
  from: (table: string) => PostgrestQueryBuilder;
}

export interface ReviewRequestCaller {
  readonly userId: string;
  readonly rateClient: unknown;
}

export interface ListReviewRequestsOptions {
  readonly sort?: unknown;
  readonly limit?: unknown;
  readonly client?: unknown;
}

export interface ListReviewRequestsResult {
  readonly ok: true;
  readonly requests: readonly ReviewRequestItem[];
  readonly totalOpenCount: number;
  readonly topRespondents: readonly PublicReviewerProfileSummary[];
  readonly schemaReady: boolean;
  readonly sort: ReviewRequestSort;
}

export type CreateReviewRequestResult =
  | { readonly ok: true; readonly request: ReviewRequestItem }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 503;
      readonly code: string;
      readonly error: string;
    };

export type ToggleReviewRequestWatchResult =
  | {
      readonly ok: true;
      readonly requestId: string;
      readonly watching: boolean;
      readonly watcherCount: number | null;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403 | 404 | 503;
      readonly code: string;
      readonly error: string;
    };

type ResolveCallerProfileResult =
  | { readonly ok: true; readonly profileId: string }
  | {
      readonly ok: false;
      readonly status: 403 | 503;
      readonly code: string;
      readonly error: string;
    };

/**
 * Server-only helper for authenticated write mutations (`createReviewRequest`,
 * `toggleReviewRequestWatch`). Never called from public GET/SSR reads, and
 * `user_id` / `reviewer_profile_bindings` are never returned to callers.
 */
async function resolveCallerProfileId(
  client: ReviewRequestsSchemaClient,
  userId: string
): Promise<ResolveCallerProfileResult> {
  if (!userId || !userId.trim()) {
    return {
      ok: false,
      status: 403,
      code: 'PROFILE_REQUIRED',
      error: 'A reviewer profile is required to perform this action.',
    };
  }
  const bindingRes = await client
    .from('reviewer_profile_bindings')
    .select('profile_id')
    .eq('user_id', userId.trim())
    .maybeSingle();

  if (bindingRes.error) {
    if (isMissingReviewRequestsSchemaError(bindingRes.error)) {
      return {
        ok: false,
        status: 503,
        code: 'SCHEMA_NOT_READY',
        error:
          'Review requests are temporarily unavailable while database migration is rolling out.',
      };
    }
    log.warn('resolveCallerProfileId lookup error', {
      code: bindingRes.error.code,
    });
    return {
      ok: false,
      status: 503,
      code: 'WRITE_UNAVAILABLE',
      error: 'Unable to verify reviewer profile right now. Please try again.',
    };
  }

  const rawProfileId =
    bindingRes.data &&
    typeof bindingRes.data === 'object' &&
    'profile_id' in bindingRes.data
      ? (bindingRes.data as Record<string, unknown>).profile_id
      : null;

  const profileId =
    typeof rawProfileId === 'string' ? rawProfileId.trim() : '';

  if (!profileId) {
    return {
      ok: false,
      status: 403,
      code: 'PROFILE_REQUIRED',
      error: 'A reviewer profile is required to perform this action.',
    };
  }

  return { ok: true, profileId };
}

function asSchemaClient(raw: unknown): ReviewRequestsSchemaClient | null {
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'from' in raw &&
    typeof (raw as { from?: unknown }).from === 'function'
  ) {
    return raw as ReviewRequestsSchemaClient;
  }
  return null;
}

function getSafePublicClient(override?: unknown): ReviewRequestsSchemaClient | null {
  if (override !== undefined) {
    return asSchemaClient(override);
  }
  try {
    return asSchemaClient(getRateClient());
  } catch {
    return null;
  }
}

export function isMissingReviewRequestsSchemaError(
  error: unknown,
  httpStatus?: unknown
): boolean {
  if (httpStatus === 404) return true;
  if (typeof error !== 'object' || error === null) return false;
  const err = error as PostgrestLikeError;
  if (err.status === 404) return true;
  if (typeof err.code === 'string' && MISSING_SCHEMA_CODES.has(err.code.toUpperCase())) {
    return true;
  }
  if (typeof err.message === 'string') {
    const lower = err.message.toLowerCase();
    if (
      lower.includes('could not find the table') ||
      lower.includes('does not exist') ||
      lower.includes('schema cache') ||
      lower.includes('pgrst205') ||
      lower.includes('42p01')
    ) {
      return true;
    }
  }
  return false;
}

function clampLimit(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : 24;
  if (!Number.isFinite(num) || !Number.isInteger(num)) return 24;
  return Math.max(1, Math.min(50, num));
}

function toSafeInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Math.max(0, Math.trunc(Number(value.trim())));
  }
  return fallback;
}

function normalizeStatus(raw: unknown): ReviewRequestStatus {
  if (raw === 'fulfilled' || raw === 'closed') return raw;
  return 'open';
}

function normalizeProfileRow(raw: unknown): PublicReviewerProfileSummary | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  const slug = typeof row.slug === 'string' ? row.slug.trim() : '';
  const displayName =
    typeof row.display_name === 'string' ? row.display_name.trim() : '';
  if (!id || !slug || !displayName) return null;
  const rankTier =
    typeof row.rank_tier === 'string' && row.rank_tier.trim()
      ? row.rank_tier.trim().toLowerCase()
      : 'bronze';
  const level = Math.max(1, toSafeInt(row.level, 1));
  const identityLevel =
    typeof row.identity_level === 'string' && row.identity_level.trim()
      ? row.identity_level.trim().toLowerCase()
      : 'basic';

  return {
    id,
    slug,
    display_name: displayName,
    rank_tier: rankTier,
    level,
    identity_level: identityLevel,
  };
}

function normalizeRequestRow(
  raw: unknown,
  profilesById: ReadonlyMap<string, PublicReviewerProfileSummary>
): ReviewRequestItem | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  const title =
    typeof row.requested_title === 'string' ? row.requested_title.trim() : '';
  if (!id || !title) return null;

  const rawSourceUrl =
    typeof row.source_url === 'string' ? row.source_url.trim() : '';
  const parsedUrl = rawSourceUrl ? parseRequestSourceUrl(rawSourceUrl) : null;

  const requesterProfileId =
    typeof row.requester_profile_id === 'string' &&
    row.requester_profile_id.trim()
      ? row.requester_profile_id.trim()
      : null;

  return {
    id,
    requester_profile_id: requesterProfileId,
    item_id:
      typeof row.item_id === 'string' && row.item_id.trim()
        ? row.item_id.trim()
        : null,
    requested_title: title,
    source_url: parsedUrl ? parsedUrl.url : null,
    source_hostname: parsedUrl ? parsedUrl.hostname : null,
    category_slug:
      typeof row.category_slug === 'string' && row.category_slug.trim()
        ? row.category_slug.trim()
        : null,
    question_note:
      typeof row.question_note === 'string' && row.question_note.trim()
        ? row.question_note.trim()
        : null,
    bounty_rate: toSafeInt(row.bounty_rate, 0),
    watcher_count: toSafeInt(row.watcher_count, 0),
    status: normalizeStatus(row.status),
    fulfilled_review_id:
      typeof row.fulfilled_review_id === 'string' &&
      row.fulfilled_review_id.trim()
        ? row.fulfilled_review_id.trim()
        : null,
    created_at:
      typeof row.created_at === 'string' && row.created_at.trim()
        ? row.created_at.trim()
        : new Date().toISOString(),
    requester: requesterProfileId
      ? (profilesById.get(requesterProfileId) ?? null)
      : null,
  };
}

/**
 * Lists public review requests enriched with public reviewer profile metadata.
 * Fails open cleanly when Wave EO migration tables are not yet deployed.
 */
export async function listReviewRequests(
  options: ListReviewRequestsOptions = {}
): Promise<ListReviewRequestsResult> {
  const sort = normalizeRequestSort(options.sort);
  const limit = clampLimit(options.limit);
  const client = getSafePublicClient(options.client);

  if (!client) {
    return {
      ok: true,
      requests: [],
      totalOpenCount: 0,
      topRespondents: [],
      schemaReady: false,
      sort,
    };
  }

  try {
    let query = client
      .from('review_requests')
      .select(REVIEW_REQUEST_PUBLIC_COLUMNS, { count: 'exact' });

    if (sort === 'hot') {
      query = query
        .eq('status', 'open')
        .order('watcher_count', { ascending: false })
        .order('created_at', { ascending: false });
    } else if (sort === 'bounty') {
      query = query
        .eq('status', 'open')
        .gt('bounty_rate', 0)
        .order('bounty_rate', { ascending: false })
        .order('watcher_count', { ascending: false });
    } else if (sort === 'newest') {
      query = query
        .eq('status', 'open')
        .order('created_at', { ascending: false });
    } else {
      query = query
        .eq('status', 'fulfilled')
        .order('created_at', { ascending: false });
    }

    const [listRes, openCountRes, topRes] = await Promise.all([
      query.limit(limit),
      client
        .from('review_requests')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'open'),
      client
        .from('reviewer_profiles')
        .select(REVIEWER_PROFILE_PUBLIC_COLUMNS)
        .order('level', { ascending: false })
        .limit(5),
    ]);

    if (listRes.error) {
      if (isMissingReviewRequestsSchemaError(listRes.error)) {
        return {
          ok: true,
          requests: [],
          totalOpenCount: 0,
          topRespondents: [],
          schemaReady: false,
          sort,
        };
      }
      log.warn('listReviewRequests query error', {
        code: listRes.error.code,
      });
      return {
        ok: true,
        requests: [],
        totalOpenCount: 0,
        topRespondents: [],
        schemaReady: false,
        sort,
      };
    }

    const rawRows = Array.isArray(listRes.data) ? listRes.data : [];
    const profileIds = Array.from(
      new Set(
        rawRows
          .map((row) =>
            typeof row === 'object' &&
            row !== null &&
            typeof (row as Record<string, unknown>).requester_profile_id ===
              'string'
              ? ((row as Record<string, unknown>).requester_profile_id as string).trim()
              : ''
          )
          .filter(Boolean)
      )
    );

    const profilesById = new Map<string, PublicReviewerProfileSummary>();

    const topRespondents: PublicReviewerProfileSummary[] = [];
    if (!topRes.error && Array.isArray(topRes.data)) {
      for (const rawProfile of topRes.data) {
        const prof = normalizeProfileRow(rawProfile);
        if (prof) {
          topRespondents.push(prof);
          profilesById.set(prof.id, prof);
        }
      }
    }

    const missingProfileIds = profileIds.filter((id) => !profilesById.has(id));
    if (missingProfileIds.length > 0) {
      const profRes = await client
        .from('reviewer_profiles')
        .select(REVIEWER_PROFILE_PUBLIC_COLUMNS)
        .in('id', missingProfileIds);
      if (!profRes.error && Array.isArray(profRes.data)) {
        for (const rawProfile of profRes.data) {
          const prof = normalizeProfileRow(rawProfile);
          if (prof) {
            profilesById.set(prof.id, prof);
          }
        }
      }
    }

    const requests: ReviewRequestItem[] = [];
    for (const rawRow of rawRows) {
      const item = normalizeRequestRow(rawRow, profilesById);
      if (item) requests.push(item);
    }

    const totalOpenCount =
      !openCountRes.error && typeof openCountRes.count === 'number'
        ? Math.max(0, openCountRes.count)
        : requests.filter((r) => r.status === 'open').length;

    return {
      ok: true,
      requests,
      totalOpenCount,
      topRespondents,
      schemaReady: true,
      sort,
    };
  } catch (err) {
    if (!isMissingReviewRequestsSchemaError(err)) {
      log.warn('listReviewRequests failed open', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      ok: true,
      requests: [],
      totalOpenCount: 0,
      topRespondents: [],
      schemaReady: false,
      sort,
    };
  }
}

/**
 * Creates a review request using the authenticated caller's RLS-scoped client.
 * Returns a clean 503 when migration tables are not yet deployed.
 */
export async function createReviewRequest(
  caller: ReviewRequestCaller,
  rawInput: unknown
): Promise<CreateReviewRequestResult> {
  const validated = sanitizeRequestInput(rawInput);
  if (!validated.ok) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_INPUT',
      error: validated.error,
    };
  }

  const client = asSchemaClient(caller.rateClient);
  if (!client) {
    return {
      ok: false,
      status: 503,
      code: 'SCHEMA_NOT_READY',
      error: 'Review requests are temporarily unavailable.',
    };
  }

  try {
    const resolvedProfile = await resolveCallerProfileId(client, caller.userId);
    if (!resolvedProfile.ok) {
      return resolvedProfile;
    }
    const { profileId } = resolvedProfile;

    const insertRes = await client
      .from('review_requests')
      .insert({
        requester_profile_id: profileId,
        requested_title: validated.data.requested_title,
        source_url: validated.data.source_url,
        item_id: validated.data.item_id,
        category_slug: validated.data.category_slug,
        question_note: validated.data.question_note,
        bounty_rate: validated.data.bounty_rate,
      })
      .select(REVIEW_REQUEST_PUBLIC_COLUMNS)
      .single();

    if (insertRes.error) {
      if (isMissingReviewRequestsSchemaError(insertRes.error)) {
        return {
          ok: false,
          status: 503,
          code: 'SCHEMA_NOT_READY',
          error:
            'Review requests are temporarily unavailable while database migration is rolling out.',
        };
      }
      log.warn('createReviewRequest insert error', {
        code: insertRes.error.code,
      });
      return {
        ok: false,
        status: 503,
        code: 'WRITE_UNAVAILABLE',
        error: 'Unable to submit review request right now. Please try again.',
      };
    }

    const profilesById = new Map<string, PublicReviewerProfileSummary>();
    const profileRes = await client
      .from('reviewer_profiles')
      .select(REVIEWER_PROFILE_PUBLIC_COLUMNS)
      .eq('id', profileId)
      .maybeSingle();
    if (!profileRes.error && profileRes.data) {
      const normalizedProfile = normalizeProfileRow(profileRes.data);
      if (normalizedProfile) {
        profilesById.set(normalizedProfile.id, normalizedProfile);
      }
    }

    const normalized = normalizeRequestRow(insertRes.data, profilesById);
    if (!normalized) {
      return {
        ok: false,
        status: 503,
        code: 'WRITE_UNAVAILABLE',
        error: 'Unable to read created review request.',
      };
    }

    return { ok: true, request: normalized };
  } catch (err) {
    if (!isMissingReviewRequestsSchemaError(err)) {
      log.warn('createReviewRequest exception', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      ok: false,
      status: 503,
      code: 'SCHEMA_NOT_READY',
      error:
        'Review requests are temporarily unavailable while database migration is rolling out.',
    };
  }
}

/**
 * Toggles the authenticated caller's watch (+1) on a review request.
 * Returns a clean 503 when migration tables are not yet deployed.
 */
export async function toggleReviewRequestWatch(
  caller: ReviewRequestCaller,
  requestId: string
): Promise<ToggleReviewRequestWatchResult> {
  if (!isValidUuid(requestId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REQUEST_ID',
      error: 'Invalid review request ID.',
    };
  }

  const client = asSchemaClient(caller.rateClient);
  if (!client) {
    return {
      ok: false,
      status: 503,
      code: 'SCHEMA_NOT_READY',
      error: 'Review request watching is temporarily unavailable.',
    };
  }

  const normalizedId = requestId.trim().toLowerCase();

  try {
    const resolvedProfile = await resolveCallerProfileId(client, caller.userId);
    if (!resolvedProfile.ok) {
      return resolvedProfile;
    }
    const { profileId } = resolvedProfile;

    const existingRes = await client
      .from('review_request_watchers')
      .select('request_id')
      .eq('request_id', normalizedId)
      .eq('profile_id', profileId)
      .maybeSingle();

    if (existingRes.error) {
      if (isMissingReviewRequestsSchemaError(existingRes.error)) {
        return {
          ok: false,
          status: 503,
          code: 'SCHEMA_NOT_READY',
          error:
            'Review request watching is temporarily unavailable while database migration is rolling out.',
        };
      }
      log.warn('toggleReviewRequestWatch lookup error', {
        code: existingRes.error.code,
      });
      return {
        ok: false,
        status: 503,
        code: 'WATCH_UNAVAILABLE',
        error: 'Unable to update watch status right now.',
      };
    }

    let watching: boolean;
    if (existingRes.data) {
      const delRes = await client
        .from('review_request_watchers')
        .delete()
        .eq('request_id', normalizedId)
        .eq('profile_id', profileId);
      if (delRes.error) {
        if (isMissingReviewRequestsSchemaError(delRes.error)) {
          return {
            ok: false,
            status: 503,
            code: 'SCHEMA_NOT_READY',
            error:
              'Review request watching is temporarily unavailable while database migration is rolling out.',
          };
        }
        return {
          ok: false,
          status: 503,
          code: 'WATCH_UNAVAILABLE',
          error: 'Unable to update watch status right now.',
        };
      }
      watching = false;
    } else {
      const insRes = await client.from('review_request_watchers').insert({
        request_id: normalizedId,
        profile_id: profileId,
      });
      if (insRes.error) {
        if (isMissingReviewRequestsSchemaError(insRes.error)) {
          return {
            ok: false,
            status: 503,
            code: 'SCHEMA_NOT_READY',
            error:
              'Review request watching is temporarily unavailable while database migration is rolling out.',
          };
        }
        return {
          ok: false,
          status: 503,
          code: 'WATCH_UNAVAILABLE',
          error: 'Unable to update watch status right now.',
        };
      }
      watching = true;
    }

    const countRes = await client
      .from('review_requests')
      .select('watcher_count')
      .eq('id', normalizedId)
      .maybeSingle();

    const watcherCount =
      !countRes.error &&
      countRes.data &&
      typeof countRes.data === 'object' &&
      'watcher_count' in countRes.data
        ? toSafeInt((countRes.data as Record<string, unknown>).watcher_count, 0)
        : null;

    return {
      ok: true,
      requestId: normalizedId,
      watching,
      watcherCount,
    };
  } catch (err) {
    if (!isMissingReviewRequestsSchemaError(err)) {
      log.warn('toggleReviewRequestWatch exception', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      ok: false,
      status: 503,
      code: 'SCHEMA_NOT_READY',
      error:
        'Review request watching is temporarily unavailable while database migration is rolling out.',
    };
  }
}
