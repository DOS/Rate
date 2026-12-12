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
const MAX_KEYS = 2_000;
/** Keys the `in (...)` list can carry unquoted: no comma, parenthesis, quote or whitespace. */
const SIMPLE_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,299}(?::[a-z0-9][a-z0-9._-]{0,299}){0,2}$/;

function ownString(row: unknown, key: string): string | null {
  if (typeof row !== 'object' || row === null || !Object.hasOwn(row, key)) return null;
  const value = (row as Record<string, unknown>)[key];
  return typeof value === 'string' && value !== '' ? value : null;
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
      const { data, error } = await supabase
        .from('master_products')
        .select('model_key')
        .in('model_key', wanted.slice(i, i + CHUNK));
      if (error) return new Map();
      for (const row of Array.isArray(data) ? (data as unknown[]) : []) {
        const key = ownString(row, 'model_key');
        if (key !== null) held.add(key);
      }
    }
    const open = new Set(wanted.filter(k => !held.has(k)));
    for (let i = 0; i < wanted.length; i += CHUNK) {
      const chunk = wanted.slice(i, i + CHUNK).filter(k => open.has(k));
      if (chunk.length === 0) continue;
      const { data, error } = await supabase
        .from('master_products')
        .select('model_key, rekeyed_from:metadata->>rekeyed_from')
        .in('metadata->>rekeyed_from', chunk);
      if (error) return new Map();
      for (const row of Array.isArray(data) ? (data as unknown[]) : []) {
        const live = ownString(row, 'model_key');
        const old = ownString(row, 'rekeyed_from');
        // Only what was asked for: a client that ignored the filter must not invent a rename.
        if (live === null || old === null || !open.has(old) || live === old) continue;
        const list = out.get(old) ?? [];
        if (!list.includes(live)) list.push(live);
        out.set(old, list.sort());
      }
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
