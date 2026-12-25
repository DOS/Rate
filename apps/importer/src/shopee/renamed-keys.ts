/**
 * A stale model key says what it became (DOS/Rate#3652).
 *
 * A re-key writes the old key to `master_products.metadata.rekeyed_from` and gives the master a
 * new `model_key`, so a key pasted from before the re-key matches no master. The key-input jobs
 * (`--only`, `--keys`) then said "no master" or, in `set-names-from-seeds --clean-names`, the
 * misleading "not a place or product master". `findRenamedKeys` looks the key up the other way:
 * the live key of the master whose `rekeyed_from` is the key, and only for a key no master holds.
 *
 * The lookup is best effort. A read that fails or answers something else leaves the job's own
 * message as it was; a hint never stops a run. A master keeps only its last `rekeyed_from`, so a
 * key that was renamed twice is not found.
 */
import type { RateSupabaseClient } from './types.js';

const CHUNK = 100;
const PAGE_SIZE = 1_000;
const MAX_PAGES = 500;
const MAX_KEYS = 2_000;
/** Keys the `in (...)` list can carry unquoted: no comma, parenthesis, quote or whitespace. */
const SIMPLE_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,299}(?::[a-z0-9][a-z0-9._-]{0,299}){0,2}$/;

function ownString(row: unknown, key: string): string | null {
  if (typeof row !== 'object' || row === null || !Object.hasOwn(row, key)) return null;
  const value = (row as Record<string, unknown>)[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

interface PagedMasterQueryBuilder {
  order: (col: string, opts?: { ascending?: boolean }) => PagedMasterQueryBuilder;
  range: (start: number, end: number) => unknown;
}

function isPagedMasterQueryBuilder(value: unknown): value is PagedMasterQueryBuilder {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { order?: unknown }).order === 'function' &&
    typeof (value as { range?: unknown }).range === 'function'
  );
}

/**
 * Paginates a chunked `master_products` `.in()` query deterministically beyond PostgREST's
 * 1,000-row ceiling. Returns `null` on error or pagination overflow so callers stay fail-soft.
 */
async function readMasterChunkPages(buildQuery: () => unknown): Promise<unknown[] | null> {
  const rows: unknown[] = [];
  for (let from = 0, pages = 0; ;) {
    const baseQuery = buildQuery();
    if (!baseQuery || typeof baseQuery !== 'object') return null;
    const supportsPaging = isPagedMasterQueryBuilder(baseQuery);
    const pagedQuery = supportsPaging
      ? baseQuery
          .order('model_key', { ascending: true })
          .order('id', { ascending: true })
          .range(from, from + PAGE_SIZE - 1)
      : baseQuery;
    const res = (await (pagedQuery as PromiseLike<{
      data?: unknown;
      error?: unknown;
      count?: unknown;
    }>)) as { data?: unknown; error?: unknown; count?: unknown } | null;
    if (!res || typeof res !== 'object') return null;
    const resError = Object.hasOwn(res, 'error') ? res.error : null;
    if (resError) {
      if (ownString(resError, 'code') === 'PGRST103' && from > 0) return rows;
      return null;
    }
    const rawData = Object.hasOwn(res, 'data') ? res.data : null;
    const rawCount = Object.hasOwn(res, 'count') ? res.count : null;
    const exactCount =
      typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : null;
    const page = Array.isArray(rawData) ? (rawData as unknown[]) : [];
    if (page.length === 0) return rows;
    if (++pages > MAX_PAGES) return null;
    for (const row of page) {
      rows.push(row);
    }
    if (!supportsPaging) return rows;
    if (exactCount !== null && rows.length >= exactCount) return rows;
    from += page.length;
  }
}

/** For each key that no master holds, the live key(s) of the master(s) it was renamed to. */
export async function findRenamedKeys(
  supabase: RateSupabaseClient,
  keys: Iterable<string>
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  try {
    const wanted = [...new Set(keys)].filter(k => SIMPLE_KEY_RE.test(k)).slice(0, MAX_KEYS);
    if (wanted.length === 0) return out;
    const held = new Set<string>();
    for (let i = 0; i < wanted.length; i += CHUNK) {
      const chunk = wanted.slice(i, i + CHUNK);
      const pageRows = await readMasterChunkPages(() =>
        supabase
          .from('master_products')
          .select('model_key', { count: 'exact' })
          .in('model_key', chunk)
      );
      if (pageRows === null) return new Map();
      for (const row of pageRows) {
        const key = ownString(row, 'model_key');
        if (key !== null) held.add(key);
      }
    }
    const openKeys = wanted.filter(k => !held.has(k));
    const open = new Set(openKeys);
    const grouped = new Map<string, Set<string>>();
    for (let i = 0; i < openKeys.length; i += CHUNK) {
      const chunk = openKeys.slice(i, i + CHUNK);
      const pageRows = await readMasterChunkPages(() =>
        supabase
          .from('master_products')
          .select('model_key, rekeyed_from:metadata->>rekeyed_from', { count: 'exact' })
          .in('metadata->>rekeyed_from', chunk)
      );
      if (pageRows === null) return new Map();
      for (const row of pageRows) {
        const live = ownString(row, 'model_key');
        const old = ownString(row, 'rekeyed_from');
        // Only what was asked for: a client that ignored the filter must not invent a rename.
        if (live === null || old === null || !open.has(old) || live === old) continue;
        let targets = grouped.get(old);
        if (!targets) {
          targets = new Set<string>();
          grouped.set(old, targets);
        }
        targets.add(live);
      }
    }
    for (const [old, targets] of grouped) {
      out.set(old, [...targets].sort());
    }
    return out;
  } catch {
    return new Map();
  }
}

/** ` (renamed to x)` for a key `findRenamedKeys` found, else the empty string. */
export function renamedNote(renamed: ReadonlyMap<string, readonly string[]>, key: string): string {
  const live = renamed.get(key);
  return live && live.length > 0 ? ` (renamed to ${live.join(', ')})` : '';
}

/** `a (renamed to x), b`: the keys as an error message lists them. */
export async function listKeysWithRenames(
  supabase: RateSupabaseClient,
  keys: readonly string[]
): Promise<string> {
  const renamed = await findRenamedKeys(supabase, keys);
  return keys.map(k => `${k}${renamedNote(renamed, k)}`).join(', ');
}

/**
 * `assertOnlyKnown` that also says what a renamed key became: the same
 * `--only names no <scope>: a, b` message, each renamed key followed by ` (renamed to x)`.
 */
export async function assertOnlyKnownWithRenames(
  supabase: RateSupabaseClient,
  only: readonly string[],
  known: Iterable<string>,
  scope: string
): Promise<void> {
  const set = known instanceof Set ? (known as ReadonlySet<string>) : new Set(known);
  const missing = only.filter(k => !set.has(k));
  if (missing.length > 0) {
    throw new Error(`--only names no ${scope}: ${await listKeysWithRenames(supabase, missing)}`);
  }
}
