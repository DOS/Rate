/**
 * Refresh the stored Google place ids (DOS/Rate#3606, follow-up of DOS/Rate#3575).
 *
 * Google asks that a saved place id be refreshed at least every 12 months: an id can go stale (the place
 * moved or was merged and Google answers with a new id) or be gone (404 NOT_FOUND), and the photo bridge
 * treats a 404 as "no photo" without saying so. `rate.place_details.google_place_id` has no timestamp, so
 * this job does not try to age an id: a Place Details call with the field mask `id` only is the free
 * IDs-only tier, so every stored id is simply checked on each run. Run it about every 11 months.
 *
 * For each stored id (one Place Details call, field mask `id`):
 *   - Google answers the same id: nothing to do.
 *   - Google answers a different id: the place moved or was merged; the stored id is replaced.
 *   - Google answers 404 NOT_FOUND: the name and address Text Search of `resolve-google-place-ids` runs
 *     again (accepted only within 250 m and with a matching name). A match replaces the id; no match
 *     clears it, so the resolver picks the place up again later; an ambiguous result is listed and left
 *     alone. A place Google no longer knows is never guessed.
 * Only the id is written: no name, address, location, photo or rating from Google. Only published places
 * with coordinates are checked, the same set the resolver fills. The re-search is the billed Text Search
 * (Pro) tier, for the few places that answer 404; a run over about 2,000 gone places needs a higher
 * `--max-calls` before an apply is allowed. After an apply the old ids are printed, one line per change,
 * and are written nowhere else.
 *
 * Usage (from apps/importer, with the target database's env and GOOGLE_PLACES_SERVER_KEY loaded):
 *   pnpm exec tsx src/shopee/jobs/refresh-google-place-ids.ts                       (dry run: counts, the lists)
 *   pnpm exec tsx src/shopee/jobs/refresh-google-place-ids.ts --only <model_key,...>  (pin the places)
 *   pnpm exec tsx src/shopee/jobs/refresh-google-place-ids.ts --apply --expect <n>    (n = ids to change)
 *       [--max-calls <n>]
 *
 * Every run asks Google again, so an apply can differ from the dry run: `--expect` must match the plan it
 * just made (replaced plus cleared) and the job stops before the first write when it does not. A write only
 * touches a row whose `google_place_id` is still the id the plan read. `--max-calls` (default 4000, counting
 * logical Details and Text Search operations; each operation is paced <= 500 QPM with up to 2 bounded HTTP
 * 429 backoff retries) stops the run before it starts more operations than that; a Google key/permission
 * refusal (401, 403) or persistent 429 stops it at once and nothing is written. Unknown, repeated or
 * `--flag=value` arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import {
  BoundedBodyLimitError,
  isAbortError,
  isPlainRecord,
  readBoundedJsonValue,
  releaseBoundedResponseBody,
} from '../http-bounded-body.js';
import type { RateSupabaseClient } from '../types.js';
import { createRateSupabaseClientFromEnv, describeDbError } from './rekey-previous-slugs.js';
import {
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  DEFAULT_RETRY_429_DELAYS_MS,
  GoogleStopError,
  PLACE_ID_RE,
  createGoogleSearch,
  pickCandidate,
  type GoogleSearchOptions,
  type PlaceRow,
  type SearchFn,
} from './resolve-google-place-ids.js';

const logger = createImporterLogger('RefreshGooglePlaceIdsJob');

const PAGE_SIZE = 1000;
const DB_IN_CHUNK_SIZE = 100;
const MAX_CLI_ARG_LENGTH = 4096;
const MAX_SAMPLES = 10;
const DEFAULT_MAX_CALLS = 4000;
const DETAILS_URL = 'https://places.googleapis.com/v1/places/';
const DETAILS_TIMEOUT_MS = 10_000;
export const MAX_GOOGLE_PLACE_DETAILS_BYTES = 256 * 1024;
const CONCURRENCY = 4;

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface RefreshArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly only?: readonly string[];
  readonly maxCalls: number;
}

export function parseRefreshArgs(argv: readonly string[]): RefreshArgs {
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
  if (apply && expect === undefined) throw new Error('--apply needs --expect <ids to change>');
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
/* Google Place Details (New), id only                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface StoredPlace extends PlaceRow {
  readonly googlePlaceId: string;
}

export type IdCheck =
  | { readonly kind: 'same' }
  | { readonly kind: 'moved'; readonly id: string }
  | { readonly kind: 'gone' };

export type CheckFn = (googlePlaceId: string) => Promise<IdCheck>;

export type GoogleIdCheckOptions = GoogleSearchOptions;

/** A Place Details call that asks for the `id` field only, the free IDs-only tier. */
export function createGoogleIdCheck(
  key: string,
  fetchImpl: typeof fetch = fetch,
  options: GoogleIdCheckOptions = {}
): CheckFn {
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS;
  const retry429DelaysMs = options.retry429DelaysMs ?? DEFAULT_RETRY_429_DELAYS_MS;
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.max(1, Math.min(Math.trunc(options.timeoutMs), DETAILS_TIMEOUT_MS))
      : DETAILS_TIMEOUT_MS;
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

  return async googlePlaceId => {
    const url = `${DETAILS_URL}${encodeURIComponent(googlePlaceId)}`;
    for (let attempt = 0; ; attempt++) {
      if (attempt === 0) {
        await waitForSlot();
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let retryDelayMs: number | undefined;
      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'id' },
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
        } else if (response.status === 404) {
          // Only Google's own NOT_FOUND counts as gone: a proxy or edge 404 must not trigger a re-search.
          let body: unknown = null;
          try {
            body = await readBoundedJsonValue(response, {
              maxBytes: MAX_GOOGLE_PLACE_DETAILS_BYTES,
              signal: controller.signal,
            });
          } catch (err) {
            if (
              err instanceof BoundedBodyLimitError ||
              isAbortError(err) ||
              controller.signal.aborted
            ) {
              throw err;
            }
            body = null;
          }
          const errObj =
            isPlainRecord(body) && Object.hasOwn(body, 'error') && isPlainRecord(body.error)
              ? body.error
              : null;
          if (errObj && Object.hasOwn(errObj, 'status') && errObj.status === 'NOT_FOUND') {
            return { kind: 'gone' };
          }
          throw new Error('Google answered 404 without NOT_FOUND');
        } else if (!response.ok) {
          releaseBoundedResponseBody(response);
          throw new Error(`Google answered ${response.status}`);
        } else {
          const body = await readBoundedJsonValue(response, {
            maxBytes: MAX_GOOGLE_PLACE_DETAILS_BYTES,
            signal: controller.signal,
          });
          const rawId = isPlainRecord(body) && Object.hasOwn(body, 'id') ? body.id : undefined;
          if (typeof rawId !== 'string' || !PLACE_ID_RE.test(rawId)) {
            throw new Error('Google answered without a usable id');
          }
          return rawId === googlePlaceId ? { kind: 'same' } : { kind: 'moved', id: rawId };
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

export interface PlaceIdRefreshStore {
  /** Published places that hold a Google place id; throws when the column is missing. */
  listResolved(only?: readonly string[]): Promise<readonly StoredPlace[]>;
  /** Sets `next` where the row still holds `previous`; true when a row changed. `null` clears it. */
  swapPlaceId(masterId: string, previous: string, next: string | null): Promise<boolean>;
}

export function createSupabaseRefreshStore(client: RateSupabaseClient): PlaceIdRefreshStore {
  return {
    async listResolved(only) {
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
      const byMasterId = new Map<string, StoredPlace>();
      for (const keyChunk of keyChunks) {
        for (let from = 0; ; from += PAGE_SIZE) {
          let query = client
            .from('place_details')
            .select(
              'master_id, address, geo_lat, geo_lng, google_place_id, master_products!inner(model_key, name, status, entity_type)'
            )
            .not('google_place_id', 'is', null)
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
            google_place_id: string | null;
            master_products:
              { model_key: string; name: string } | { model_key: string; name: string }[];
          }>;
          for (const r of page) {
            const m = Array.isArray(r.master_products) ? r.master_products[0] : r.master_products;
            if (!m || typeof r.google_place_id !== 'string' || r.google_place_id === '') continue;
            if (!byMasterId.has(r.master_id)) {
              byMasterId.set(r.master_id, {
                masterId: r.master_id,
                modelKey: m.model_key,
                name: m.name,
                address: r.address,
                lat: r.geo_lat,
                lng: r.geo_lng,
                googlePlaceId: r.google_place_id,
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
    async swapPlaceId(masterId, previous, next) {
      const { data, error } = await client
        .from('place_details')
        .update({ google_place_id: next })
        .eq('master_id', masterId)
        .eq('google_place_id', previous)
        .select('master_id');
      if (error) throw new Error(`place id write failed: ${describeDbError(error)}`);
      return (data ?? []).length === 1;
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* The run                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export interface RefreshChange {
  readonly place: StoredPlace;
  /** The new id, or null to clear a place Google no longer knows. */
  readonly next: string | null;
  readonly why: 'moved' | 'gone-rematched' | 'gone-cleared';
}

export interface RefreshPlan {
  readonly considered: number;
  readonly calls: number;
  readonly unchanged: number;
  readonly changes: readonly RefreshChange[];
  readonly ambiguous: readonly { readonly place: StoredPlace; readonly ids: readonly string[] }[];
  readonly failed: readonly { readonly place: StoredPlace; readonly reason: string }[];
  readonly stoppedEarly: string | null;
}

export interface RefreshResult {
  readonly dryRun: boolean;
  readonly plan: RefreshPlan;
  readonly written: number;
  readonly skipped: readonly string[];
}

export async function planRefresh(
  store: PlaceIdRefreshStore,
  check: CheckFn,
  search: SearchFn,
  args: RefreshArgs
): Promise<RefreshPlan> {
  const places = await store.listResolved(args.only);
  if (args.only) {
    const found = new Set(places.map(p => p.modelKey));
    const unknown = args.only.filter(key => !found.has(key));
    if (unknown.length > 0) {
      throw new Error(
        `--only names no published place with a Google place id: ${unknown.join(', ')}`
      );
    }
  }
  const changes: RefreshChange[] = [];
  const ambiguous: Array<RefreshPlan['ambiguous'][number]> = [];
  const failed: Array<RefreshPlan['failed'][number]> = [];
  let unchanged = 0;
  let calls = 0;
  let stoppedEarly: string | null = null;
  let next = 0;
  /** Counts one Google call, or stops the run when the cap is spent. */
  const spend = (): boolean => {
    if (stoppedEarly !== null) return false;
    if (calls >= args.maxCalls) {
      stoppedEarly = `--max-calls ${args.maxCalls} reached`;
      return false;
    }
    calls++;
    return true;
  };
  const worker = async (): Promise<void> => {
    while (stoppedEarly === null) {
      const index = next++;
      const place = places[index];
      if (!place) return;
      try {
        if (!spend()) return;
        const result = await check(place.googlePlaceId);
        if (result.kind === 'same') {
          unchanged++;
        } else if (result.kind === 'moved') {
          changes.push({ place, next: result.id, why: 'moved' });
        } else {
          if (!spend()) return;
          const outcome = pickCandidate(place, await search(place));
          if (outcome.kind === 'matched') {
            if (outcome.candidate.id === place.googlePlaceId) unchanged++;
            else changes.push({ place, next: outcome.candidate.id, why: 'gone-rematched' });
          } else if (outcome.kind === 'ambiguous') {
            ambiguous.push({ place, ids: outcome.ids });
          } else {
            changes.push({ place, next: null, why: 'gone-cleared' });
          }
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
  const byKey = <T extends { place: StoredPlace }>(a: T, b: T) =>
    a.place.modelKey.localeCompare(b.place.modelKey);
  return {
    considered: places.length,
    calls,
    unchanged,
    changes: changes.sort(byKey),
    ambiguous: ambiguous.sort(byKey),
    failed: failed.sort(byKey),
    stoppedEarly,
  };
}

export async function runRefresh(
  store: PlaceIdRefreshStore,
  check: CheckFn,
  search: SearchFn,
  args: RefreshArgs
): Promise<RefreshResult> {
  const plan = await planRefresh(store, check, search, args);
  if (!args.apply) return { dryRun: true, plan, written: 0, skipped: [] };
  if (plan.stoppedEarly) {
    throw new Error(`the run stopped early (${plan.stoppedEarly}): nothing written`);
  }
  if (args.expect !== plan.changes.length) {
    throw new Error(
      `--expect ${args.expect} does not match the ${plan.changes.length} id(s) this run would change: nothing written`
    );
  }
  let written = 0;
  const skipped: string[] = [];
  const done: string[] = [];
  for (const c of plan.changes) {
    try {
      if (await store.swapPlaceId(c.place.masterId, c.place.googlePlaceId, c.next)) {
        written++;
        done.push(`${c.place.modelKey}  ${c.place.googlePlaceId} -> ${c.next ?? '(cleared)'}`);
      } else skipped.push(`${c.place.modelKey} (changed since the plan)`);
    } catch (err) {
      // The old ids of the rows already written exist nowhere else: keep them in the error.
      throw new Error(
        `${err instanceof Error ? err.message : String(err)} (after ${written} id(s) written; stopped at ${c.place.modelKey})` +
          (done.length > 0 ? `\nwritten so far:\n  ${done.join('\n  ')}` : '')
      );
    }
  }
  return { dryRun: false, plan, written, skipped };
}

/** One line per change with the old and the new id: the only record once an apply has run. */
export function formatChangeAudit(plan: RefreshPlan): string[] {
  return plan.changes.map(
    c => `${c.place.modelKey}  ${c.place.googlePlaceId} -> ${c.next ?? '(cleared)'}  ${c.why}`
  );
}

export function formatRefreshPlan(plan: RefreshPlan): string {
  const replaced = plan.changes.filter(c => c.next !== null).length;
  const cleared = plan.changes.length - replaced;
  const lines = [
    `places with a Google place id: ${plan.considered}; Google calls: ${plan.calls}`,
    `unchanged: ${plan.unchanged}; to replace: ${replaced}; to clear: ${cleared}; ambiguous: ${plan.ambiguous.length}; failed: ${plan.failed.length}`,
  ];
  if (plan.stoppedEarly) lines.push(`STOPPED EARLY: ${plan.stoppedEarly}`);
  for (const c of plan.changes.slice(0, MAX_SAMPLES)) {
    lines.push(
      `  ${c.next === null ? '-' : '~'} ${c.place.modelKey}  ${c.place.name}  ${c.place.googlePlaceId} -> ${c.next ?? '(cleared)'}  ${c.why}`
    );
  }
  for (const a of plan.ambiguous.slice(0, MAX_SAMPLES)) {
    lines.push(`  ? ambiguous: ${a.place.modelKey}  ${a.place.name}  (${a.ids.length} candidates)`);
  }
  for (const f of plan.failed.slice(0, MAX_SAMPLES)) {
    lines.push(`  ! failed: ${f.place.modelKey}  ${f.reason}`);
  }
  if (plan.changes.length > 0) {
    lines.push(`pin these with --only: ${plan.changes.map(c => c.place.modelKey).join(',')}`);
  }
  return lines.join('\n');
}

export async function refreshGooglePlaceIds(args: RefreshArgs): Promise<RefreshResult> {
  const key = (process.env.GOOGLE_PLACES_SERVER_KEY ?? '').trim();
  if (!key) throw new Error('GOOGLE_PLACES_SERVER_KEY is not set in the environment.');
  const store = createSupabaseRefreshStore(await createRateSupabaseClientFromEnv());
  return runRefresh(store, createGoogleIdCheck(key), createGoogleSearch(key), args);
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
    const args = parseRefreshArgs(process.argv.slice(2));
    const result = await refreshGooglePlaceIds(args);
    process.stdout.write(`${formatRefreshPlan(result.plan)}\n`);
    if (result.dryRun && result.plan.stoppedEarly) {
      process.stdout.write('dry run stopped early: not a complete plan, nothing to apply\n');
      process.exitCode = 1;
    } else if (result.dryRun) {
      process.stdout.write(
        `dry run: nothing written; to apply: --apply --expect ${result.plan.changes.length}\n`
      );
    } else {
      // The old ids are written nowhere else once the rows change.
      for (const line of formatChangeAudit(result.plan))
        process.stdout.write(`  changed: ${line}\n`);
      process.stdout.write(
        `applied: ${result.written} id(s) changed${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
    }
  })().catch((err: unknown) => {
    logger.error(
      'refresh-google-place-ids.fatal',
      `Run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
