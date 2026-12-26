/**
 * Resolve each published place's Google place id, once (DOS/Rate#3575).
 *
 * The place page shows a temporary Google Places photo for a place with no photo of its own, live and
 * never stored. The only Google data Rate may keep is the place id, in
 * `rate.place_details.google_place_id` (the column is added by a DOS-Me migration; this job stops with a
 * clear message until it exists). The id comes from a Text Search (New) by the place's name and address,
 * biased to the place's coordinates, and is accepted only when the result is within `MAX_DISTANCE_M`
 * (250 m) of the place AND its name matches. An ambiguous result or one with no match is listed, never
 * guessed. Only the id is written: no name, address, location, photo or rating from Google.
 *
 * Cost: the field mask asks for `places.id,places.displayName,places.location`, which is the Text Search
 * Pro tier, not the IDs Only SKU (the name and the location are what make the 250 m and name check
 * possible; JOY and the PO kept Pro on 2026-12-11). One call per place: 1,679 places on Production on
 * 2026-12-11 (published, with coordinates, no id yet), inside Google's free 5,000 calls a month for that
 * tier and in any case under the Maps startup credit of the `rate-places` project.
 *
 * Credentials: Google's key in GOOGLE_PLACES_SERVER_KEY. The database is reached either with
 * SUPABASE_SECRET_KEY (a local run) or, as in DOS/Rate-Services Actions, with SUPABASE_PUBLISHABLE_KEY plus
 * the rate_worker sign-in (RATE_WORKER_EMAIL and RATE_WORKER_PASSWORD): that role reads the places and the job
 * only ever writes `place_details`, and it refuses to run as any other role.
 *
 * Usage (from apps/importer, with the target database's env and GOOGLE_PLACES_SERVER_KEY loaded):
 *   pnpm exec tsx src/shopee/jobs/resolve-google-place-ids.ts                       (dry run: counts, samples, the lists)
 *   pnpm exec tsx src/shopee/jobs/resolve-google-place-ids.ts --only <model_key,...>  (pin the places)
 *   pnpm exec tsx src/shopee/jobs/resolve-google-place-ids.ts --apply --expect <n>    (n = places to write)
 *       [--max-calls <n>]
 *
 * Every run searches Google again, so an apply can differ from the dry run: `--expect` must match the
 * plan it just made and the job stops before the first write when it does not. A write only touches a
 * row whose `google_place_id` is still empty. `--max-calls` (default 2000) caps the number of place
 * searches per run (each search is paced <= 500 QPM with up to 2 bounded HTTP 429 backoff retries);
 * a Google key/permission refusal or persistent 429 stops it at once. Unknown, repeated or
 * `--flag=value` arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import {
  isAbortError,
  isPlainRecord,
  readBoundedJsonValue,
  readBoundedResponseText,
  releaseBoundedResponseBody,
} from '../http-bounded-body.js';
import type { RateSupabaseClient } from '../types.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { scopeSupabaseToRate } from '../types.js';
import { createRateSupabaseClientFromEnv, describeDbError } from './rekey-previous-slugs.js';

const logger = createImporterLogger('ResolveGooglePlaceIdsJob');

export const MAX_DISTANCE_M = 250;
const PAGE_SIZE = 1000;
const DB_IN_CHUNK_SIZE = 100;
const MAX_CLI_ARG_LENGTH = 4096;
const MAX_SAMPLES = 10;
const DEFAULT_MAX_CALLS = 2000;
/** Minimum spacing between Google Text Search calls across concurrent workers (<= 500 QPM, under Google's 600 QPM burst cap; DOS/Rate#4531). */
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 120;
/** Bounded exponential backoff waits (ms) before retrying HTTP 429 responses; stops early if exhausted (DOS/Rate#4531). */
export const DEFAULT_RETRY_429_DELAYS_MS: readonly number[] = [2000, 5000];
export const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,255}$/;
const SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
const SEARCH_TIMEOUT_MS = 10_000;
export const MAX_GOOGLE_TEXT_SEARCH_BYTES = 512 * 1024;
export const MAX_GOOGLE_ERROR_BODY_BYTES = 64 * 1024;

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface ResolveArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly only?: readonly string[];
  readonly maxCalls: number;
}

export function parseResolveArgs(argv: readonly string[]): ResolveArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const valued = new Set(['--expect', '--only', '--max-calls']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--apply') {
      if (flags.has(arg)) throw new Error(`${arg} is repeated`);
      flags.add(arg);
    } else if (valued.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (value.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(value)) {
        throw new Error(`${arg} has a value that is too long or holds a control character`);
      }
      if (values.has(arg)) throw new Error(`${arg} is repeated`);
      values.set(arg, value);
      i++;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }
  const whole = (flag: string, raw: string): number => {
    if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(Number(raw))) {
      throw new Error(`${flag} needs a whole number, got ${JSON.stringify(raw)}`);
    }
    return Number(raw);
  };
  const apply = flags.has('--apply');
  const expect = values.has('--expect') ? whole('--expect', values.get('--expect')!) : undefined;
  if (apply && expect === undefined) throw new Error('--apply needs --expect <places>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  const maxCalls = values.has('--max-calls')
    ? whole('--max-calls', values.get('--max-calls')!)
    : DEFAULT_MAX_CALLS;
  if (maxCalls < 1) throw new Error('--max-calls needs at least 1');
  const onlyRaw = values.get('--only');
  const only =
    onlyRaw === undefined
      ? undefined
      : [
          ...new Set(
            onlyRaw
              .split(',')
              .map(key => key.trim())
              .filter(Boolean)
          ),
        ];
  if (only !== undefined && only.length === 0) throw new Error('--only names no place');
  return {
    apply,
    maxCalls,
    ...(expect !== undefined ? { expect } : {}),
    ...(only !== undefined ? { only } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Matching                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface PlaceRow {
  readonly masterId: string;
  readonly modelKey: string;
  readonly name: string;
  readonly address: string | null;
  readonly lat: number;
  readonly lng: number;
}

export interface SearchCandidate {
  readonly id: string;
  readonly name: string;
  readonly lat: number;
  readonly lng: number;
}

export type MatchOutcome =
  | { readonly kind: 'matched'; readonly candidate: SearchCandidate; readonly distanceM: number }
  | { readonly kind: 'no-match' }
  | { readonly kind: 'ambiguous'; readonly ids: readonly string[] };

export function distanceMeters(
  a: { readonly lat: number; readonly lng: number },
  b: { readonly lat: number; readonly lng: number }
): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Lower-case, no diacritics, only letters and digits, in tokens. */
export function nameTokens(value: string): string[] {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter(Boolean);
}

/**
 * The names agree when the shorter one's tokens are almost all in the longer one: a branch suffix or a
 * brand prefix on one side does not break the match, a different business does.
 */
export function namesAgree(ours: string, theirs: string): boolean {
  const a = new Set(nameTokens(ours));
  const b = new Set(nameTokens(theirs));
  if (a.size === 0 || b.size === 0) return false;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const token of small) if (large.has(token)) shared++;
  return shared / small.size >= 0.75 && shared >= Math.min(2, small.size);
}

export function pickCandidate(
  place: Pick<PlaceRow, 'name' | 'lat' | 'lng'>,
  candidates: readonly SearchCandidate[]
): MatchOutcome {
  const fits = candidates
    .map(candidate => ({ candidate, distanceM: distanceMeters(place, candidate) }))
    .filter(
      ({ candidate, distanceM }) =>
        PLACE_ID_RE.test(candidate.id) &&
        distanceM <= MAX_DISTANCE_M &&
        namesAgree(place.name, candidate.name)
    )
    .sort((x, y) => x.distanceM - y.distanceM);
  const distinct = [...new Set(fits.map(f => f.candidate.id))];
  if (distinct.length === 0) return { kind: 'no-match' };
  if (distinct.length > 1) return { kind: 'ambiguous', ids: distinct };
  const best = fits[0]!;
  return { kind: 'matched', candidate: best.candidate, distanceM: Math.round(best.distanceM) };
}

/* ------------------------------------------------------------------------------------------ */
/* Google Text Search (New)                                                                   */
/* ------------------------------------------------------------------------------------------ */

export class GoogleStopError extends Error {}

export type SearchFn = (place: PlaceRow) => Promise<readonly SearchCandidate[]>;

export interface GoogleSearchOptions {
  /** Minimum spacing in ms between outgoing Google requests (default 120 ms, <= 500 QPM). */
  readonly minIntervalMs?: number;
  /** Backoff waits in ms before retrying HTTP 429 (default [2000, 5000]); throws GoogleStopError once exhausted. */
  readonly retry429DelaysMs?: readonly number[];
  /** Per-request timeout in ms covering headers and body read (default 10_000). */
  readonly timeoutMs?: number;
  /** Clock override for deterministic tests. */
  readonly now?: () => number;
  /** Sleep override for deterministic tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Text Search by name and address, biased to the place; only id, name and location are asked for. */
export function createGoogleSearch(
  key: string,
  fetchImpl: typeof fetch = fetch,
  options: GoogleSearchOptions = {}
): SearchFn {
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS;
  const retry429DelaysMs = options.retry429DelaysMs ?? DEFAULT_RETRY_429_DELAYS_MS;
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.max(1, Math.min(Math.trunc(options.timeoutMs), SEARCH_TIMEOUT_MS))
      : SEARCH_TIMEOUT_MS;
  const nowFn = options.now ?? (() => Date.now());
  const sleepFn = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let nextAllowedAt = 0;

  const waitForSlot = async (minDelayMs = 0): Promise<void> => {
    const now = nowFn();
    const earliest = now + Math.max(0, minDelayMs);
    const scheduledAt = minIntervalMs > 0 ? Math.max(earliest, nextAllowedAt) : earliest;
    if (minIntervalMs > 0) {
      nextAllowedAt = scheduledAt + minIntervalMs;
    }
    const waitMs = scheduledAt - now;
    if (waitMs > 0) await sleepFn(waitMs);
  };

  return async place => {
    const requestBody = JSON.stringify({
      textQuery: [place.name, place.address].filter(Boolean).join(', '),
      languageCode: 'vi',
      regionCode: 'VN',
      maxResultCount: 5,
      locationBias: {
        circle: { center: { latitude: place.lat, longitude: place.lng }, radius: MAX_DISTANCE_M },
      },
    });
    for (let attempt = 0; ; attempt++) {
      if (attempt === 0) {
        await waitForSlot();
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let retryDelayMs: number | undefined;
      try {
        const response = await fetchImpl(SEARCH_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': key,
            'X-Goog-FieldMask': 'places.id,places.displayName,places.location',
          },
          body: requestBody,
          redirect: 'error',
          signal: controller.signal,
        });
        if (response.status === 429) {
          releaseBoundedResponseBody(response);
          retryDelayMs = retry429DelaysMs[attempt];
          if (retryDelayMs === undefined) {
            throw new GoogleStopError('Google answered 429: quota, key or permission');
          }
        } else if (response.status === 401 || response.status === 403) {
          releaseBoundedResponseBody(response);
          throw new GoogleStopError(`Google answered ${response.status}: quota, key or permission`);
        } else if (response.status === 400) {
          // A deleted, expired or restricted key is answered with 400 (INVALID_ARGUMENT, reason API_KEY_INVALID or
          // API_KEY_EXPIRED), not 401: stop at once too, so such a run cannot end as a green list of failures.
          let detail = '';
          try {
            detail = await readBoundedResponseText(response, {
              maxBytes: MAX_GOOGLE_ERROR_BODY_BYTES,
              signal: controller.signal,
              truncateOnLimit: true,
            });
          } catch (err) {
            if (isAbortError(err) || controller.signal.aborted) {
              throw err;
            }
            detail = '';
          }
          if (/API_KEY_[A-Z_]+|API key (not valid|expired)/i.test(detail)) {
            throw new GoogleStopError('Google answered 400: the API key is invalid or expired');
          }
          throw new Error('Google answered 400');
        } else if (!response.ok) {
          releaseBoundedResponseBody(response);
          throw new Error(`Google answered ${response.status}`);
        } else {
          const body = await readBoundedJsonValue(response, {
            maxBytes: MAX_GOOGLE_TEXT_SEARCH_BYTES,
            signal: controller.signal,
          });
          if (!isPlainRecord(body)) {
            throw new Error('Google Places Text Search returned non-object JSON payload');
          }
          if (Object.hasOwn(body, 'places') && !Array.isArray(body.places)) {
            throw new Error('Google Places Text Search returned non-array places field');
          }
          const places = Object.hasOwn(body, 'places') ? (body.places as unknown[]) : [];
          const out: SearchCandidate[] = [];
          for (const raw of places) {
            if (!isPlainRecord(raw)) continue;
            const rawId = Object.hasOwn(raw, 'id') ? raw.id : undefined;
            const displayName =
              Object.hasOwn(raw, 'displayName') && isPlainRecord(raw.displayName)
                ? raw.displayName
                : null;
            const location =
              Object.hasOwn(raw, 'location') && isPlainRecord(raw.location) ? raw.location : null;
            const nameText =
              displayName && Object.hasOwn(displayName, 'text') ? displayName.text : undefined;
            const latitude =
              location && Object.hasOwn(location, 'latitude') ? location.latitude : undefined;
            const longitude =
              location && Object.hasOwn(location, 'longitude') ? location.longitude : undefined;
            if (
              typeof rawId === 'string' &&
              typeof nameText === 'string' &&
              typeof latitude === 'number' &&
              typeof longitude === 'number'
            ) {
              out.push({
                id: rawId,
                name: nameText,
                lat: latitude,
                lng: longitude,
              });
            }
          }
          return out;
        }
      } finally {
        clearTimeout(timer);
      }
      await waitForSlot(retryDelayMs);
    }
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Store                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface PlaceIdStore {
  /** Published places with coordinates and no Google place id yet; throws when the column is missing. */
  listUnresolved(only?: readonly string[]): Promise<readonly PlaceRow[]>;
  /** Sets the id only where it is still empty; true when a row changed. */
  setPlaceId(masterId: string, googlePlaceId: string): Promise<boolean>;
}

export function createSupabasePlaceIdStore(client: RateSupabaseClient): PlaceIdStore {
  return {
    async listUnresolved(only) {
      if (only && only.length === 0) return [];
      const keyChunks: ReadonlyArray<readonly string[] | undefined> = only
        ? (() => {
            const uniqueKeys = [...new Set(only)];
            const chunks: string[][] = [];
            for (let i = 0; i < uniqueKeys.length; i += DB_IN_CHUNK_SIZE) {
              chunks.push(uniqueKeys.slice(i, i + DB_IN_CHUNK_SIZE));
            }
            return chunks;
          })()
        : [undefined];
      const byMasterId = new Map<string, PlaceRow>();
      for (const keyChunk of keyChunks) {
        for (let from = 0; ; from += PAGE_SIZE) {
          let query = client
            .from('place_details')
            .select(
              'master_id, address, geo_lat, geo_lng, google_place_id, master_products!inner(model_key, name, status, entity_type)'
            )
            .is('google_place_id', null)
            .not('geo_lat', 'is', null)
            .not('geo_lng', 'is', null)
            .eq('master_products.status', 'published')
            .eq('master_products.entity_type', 'place')
            .order('master_id')
            .range(from, from + PAGE_SIZE - 1);
          if (keyChunk) query = query.in('master_products.model_key', [...keyChunk]);
          const { data, error } = await query;
          if (error) {
            if (
              /google_place_id/.test(error.message ?? '') &&
              /exist|column/i.test(error.message ?? '')
            ) {
              throw new Error(
                'rate.place_details.google_place_id does not exist: the DOS-Me migration is not applied here'
              );
            }
            throw new Error(`place read failed: ${describeDbError(error)}`);
          }
          const page = (data ?? []) as unknown as Array<{
            master_id: string;
            address: string | null;
            geo_lat: number;
            geo_lng: number;
            master_products:
              { model_key: string; name: string } | { model_key: string; name: string }[];
          }>;
          for (const r of page) {
            const m = Array.isArray(r.master_products) ? r.master_products[0] : r.master_products;
            if (!m) continue;
            if (!byMasterId.has(r.master_id)) {
              byMasterId.set(r.master_id, {
                masterId: r.master_id,
                modelKey: m.model_key,
                name: m.name,
                address: r.address,
                lat: r.geo_lat,
                lng: r.geo_lng,
              });
            }
          }
          if (page.length < PAGE_SIZE) break;
        }
      }
      const rows = [...byMasterId.values()];
      if (keyChunks.length > 1) {
        rows.sort((a, b) => (a.masterId < b.masterId ? -1 : a.masterId > b.masterId ? 1 : 0));
      }
      return rows;
    },
    async setPlaceId(masterId, googlePlaceId) {
      const { data, error } = await client
        .from('place_details')
        .update({ google_place_id: googlePlaceId })
        .eq('master_id', masterId)
        .is('google_place_id', null)
        .select('master_id');
      if (error) throw new Error(`place id write failed: ${describeDbError(error)}`);
      return (data ?? []).length === 1;
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* The run                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export interface ResolvePlan {
  readonly considered: number;
  readonly searched: number;
  readonly writes: readonly {
    readonly place: PlaceRow;
    readonly googlePlaceId: string;
    readonly distanceM: number;
  }[];
  readonly noMatch: readonly PlaceRow[];
  readonly ambiguous: readonly { readonly place: PlaceRow; readonly ids: readonly string[] }[];
  readonly failed: readonly { readonly place: PlaceRow; readonly reason: string }[];
  readonly stoppedEarly: string | null;
}

export interface ResolveResult {
  readonly dryRun: boolean;
  readonly plan: ResolvePlan;
  readonly written: number;
  readonly skipped: readonly string[];
}

const CONCURRENCY = 4;

export async function planResolve(
  store: PlaceIdStore,
  search: SearchFn,
  args: ResolveArgs
): Promise<ResolvePlan> {
  const places = await store.listUnresolved(args.only);
  if (args.only) {
    const found = new Set(places.map(p => p.modelKey));
    const unknown = args.only.filter(key => !found.has(key));
    if (unknown.length > 0) {
      throw new Error(
        `--only names no unresolved published place with coordinates: ${unknown.join(', ')}`
      );
    }
  }
  const writes: Array<ResolvePlan['writes'][number]> = [];
  const noMatch: PlaceRow[] = [];
  const ambiguous: Array<ResolvePlan['ambiguous'][number]> = [];
  const failed: Array<ResolvePlan['failed'][number]> = [];
  let searched = 0;
  let stoppedEarly: string | null = null;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (stoppedEarly === null) {
      const index = next++;
      const place = places[index];
      if (!place) return;
      if (searched >= args.maxCalls) {
        stoppedEarly = `--max-calls ${args.maxCalls} reached`;
        return;
      }
      searched++;
      try {
        const outcome = pickCandidate(place, await search(place));
        if (outcome.kind === 'matched') {
          writes.push({ place, googlePlaceId: outcome.candidate.id, distanceM: outcome.distanceM });
        } else if (outcome.kind === 'ambiguous') {
          ambiguous.push({ place, ids: outcome.ids });
        } else {
          noMatch.push(place);
        }
      } catch (err) {
        if (err instanceof GoogleStopError) {
          stoppedEarly = err.message;
          return;
        }
        failed.push({ place, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const byKey = <T extends { place: PlaceRow }>(a: T, b: T) =>
    a.place.modelKey.localeCompare(b.place.modelKey);
  return {
    considered: places.length,
    searched,
    writes: writes.sort(byKey),
    noMatch: noMatch.sort((a, b) => a.modelKey.localeCompare(b.modelKey)),
    ambiguous: ambiguous.sort(byKey),
    failed: failed.sort(byKey),
    stoppedEarly,
  };
}

export async function runResolve(
  store: PlaceIdStore,
  search: SearchFn,
  args: ResolveArgs
): Promise<ResolveResult> {
  const plan = await planResolve(store, search, args);
  if (!args.apply) return { dryRun: true, plan, written: 0, skipped: [] };
  if (plan.stoppedEarly) {
    throw new Error(`the run stopped early (${plan.stoppedEarly}): nothing written`);
  }
  if (args.expect !== plan.writes.length) {
    throw new Error(
      `--expect ${args.expect} does not match the ${plan.writes.length} place(s) this run would write: nothing written`
    );
  }
  let written = 0;
  const skipped: string[] = [];
  for (const w of plan.writes) {
    if (await store.setPlaceId(w.place.masterId, w.googlePlaceId)) written++;
    else skipped.push(`${w.place.modelKey} (changed since the plan)`);
  }
  // Every write refused (for example row-level security stopping the role) must not end as a green
  // "applied: 0": the run did not do what --expect promised.
  if (written === 0 && plan.writes.length > 0) {
    throw new Error(
      `0 of ${plan.writes.length} place(s) were written: every update was refused or the rows changed since the plan`
    );
  }
  return { dryRun: false, plan, written, skipped };
}

/** Every search of a run failed: no verdict on the places, so the run must not look green. */
export function assertSomeSearchSucceeded(plan: ResolvePlan): void {
  if (plan.searched > 0 && plan.failed.length === plan.searched) {
    throw new Error(`all ${plan.searched} search(es) failed: see the failed lines above`);
  }
}

export function formatResolvePlan(plan: ResolvePlan): string {
  const lines = [
    `places without a Google place id: ${plan.considered}; searched: ${plan.searched}`,
    `to write: ${plan.writes.length}; no match: ${plan.noMatch.length}; ambiguous: ${plan.ambiguous.length}; failed: ${plan.failed.length}`,
  ];
  if (plan.stoppedEarly) lines.push(`STOPPED EARLY: ${plan.stoppedEarly}`);
  for (const w of plan.writes.slice(0, MAX_SAMPLES)) {
    lines.push(`  + ${w.place.modelKey}  ${w.place.name}  ${w.distanceM} m`);
  }
  for (const p of plan.noMatch.slice(0, MAX_SAMPLES))
    lines.push(`  - no match: ${p.modelKey}  ${p.name}`);
  for (const a of plan.ambiguous.slice(0, MAX_SAMPLES)) {
    lines.push(`  ? ambiguous: ${a.place.modelKey}  ${a.place.name}  (${a.ids.length} candidates)`);
  }
  for (const f of plan.failed.slice(0, MAX_SAMPLES)) {
    lines.push(`  ! failed: ${f.place.modelKey}  ${f.reason}`);
  }
  if (plan.writes.length > 0) {
    lines.push(`pin these with --only: ${plan.writes.map(w => w.place.modelKey).join(',')}`);
  }
  return lines.join('\n');
}

/**
 * The database client: the secret key when the environment has one, else the rate_worker sign-in of
 * the scheduled workflows (publishable key, worker email and password). `signOut` is a no-op for the
 * secret key.
 */
export async function createResolveClient(
  env: NodeJS.ProcessEnv = process.env
): Promise<{ client: RateSupabaseClient; signOut: () => Promise<void> }> {
  if ((env.SUPABASE_SECRET_KEY || env.SUPABASE_KEY || '').trim()) {
    return { client: await createRateSupabaseClientFromEnv(), signOut: async () => undefined };
  }
  const rawUrl = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = (env.SUPABASE_PUBLISHABLE_KEY || env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();
  const email = (env.RATE_WORKER_EMAIL || '').trim();
  const password = env.RATE_WORKER_PASSWORD || '';
  if (!rawUrl.trim() || !key || !email || !password) {
    throw new Error(
      'Missing SUPABASE_URL and SUPABASE_SECRET_KEY, or SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, RATE_WORKER_EMAIL and RATE_WORKER_PASSWORD, in environment.'
    );
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const { createClient } = await import('@supabase/supabase-js');
  const raw = createClient(url, key, { auth: { persistSession: false } });
  const { data: auth, error } = await raw.auth.signInWithPassword({ email, password });
  if (error || !auth.session) {
    throw new Error(`Sign-in as the rate_worker user failed: ${error?.message ?? 'no session'}`);
  }
  const role = (auth.user?.role ?? '').trim();
  if (role !== 'rate_worker') {
    await raw.auth.signOut().catch(() => undefined);
    throw new Error(`The signed-in user has role '${role}', not rate_worker; refusing to run.`);
  }
  return {
    client: scopeSupabaseToRate(raw),
    signOut: async () => {
      await raw.auth.signOut().catch(() => undefined);
    },
  };
}

export async function resolveGooglePlaceIds(args: ResolveArgs): Promise<ResolveResult> {
  const key = (process.env.GOOGLE_PLACES_SERVER_KEY ?? '').trim();
  if (!key) throw new Error('GOOGLE_PLACES_SERVER_KEY is not set in the environment.');
  const { client, signOut } = await createResolveClient();
  try {
    return await runResolve(createSupabasePlaceIdStore(client), createGoogleSearch(key), args);
  } finally {
    await signOut();
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  (async () => {
    dotenv.config({ quiet: true });
    dotenv.config({ path: '../../.env', quiet: true });
    const args = parseResolveArgs(process.argv.slice(2));
    const result = await resolveGooglePlaceIds(args);
    process.stdout.write(`${formatResolvePlan(result.plan)}\n`);
    assertSomeSearchSucceeded(result.plan);
    if (result.dryRun) {
      process.stdout.write(
        `dry run: nothing written; to apply: --apply --expect ${result.plan.writes.length}\n`
      );
    } else {
      process.stdout.write(
        `applied: ${result.written} place(s) changed${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
    }
  })().catch((err: unknown) => {
    logger.error(
      'resolve-google-place-ids.fatal',
      `Run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
