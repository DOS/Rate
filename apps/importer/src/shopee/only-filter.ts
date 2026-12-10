/**
 * The `--only <key,...>` filter of the guarded importer jobs (DOS/Rate#3558).
 *
 * An approved count drifts when new rows qualify between the dry run and the apply, so the apply
 * refuses (`--expect`). `--only` pins the approved set: the dry run prints its keys in a form that
 * pastes into `--only`, and the apply plans only those. Parsing and errors follow
 * backfill-custom-fields: a comma-separated list, no blanks, no whitespace or control characters,
 * repeats collapsed, an unknown key an error.
 */

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
]);

const MAX_ONLY_KEYS = 20_000;
const MAX_ONLY_KEY_LENGTH = 300;

function isValidKey(key: string): boolean {
  return (
    key !== '' &&
    key.length <= MAX_ONLY_KEY_LENGTH &&
    !/[\s\p{Cc}]/u.test(key) &&
    !UNSAFE_KEYS.has(key.toLowerCase())
  );
}

/**
 * The keys of `--only a,b,c`, trimmed and without repeats. Throws `--only needs a comma-separated
 * list of <noun>` for an empty list, a blank entry or a key with whitespace.
 */
export function parseOnlyList(raw: string, noun = 'model_keys'): string[] {
  const keys = [...new Set(raw.split(',').map(k => k.trim()))];
  if (keys.length === 0 || keys.length > MAX_ONLY_KEYS || !keys.every(isValidKey)) {
    throw new Error(`--only needs a comma-separated list of ${noun}`);
  }
  return keys;
}

/** The same check for a list a caller passes in code (a test, another job). */
export function normalizeOnlyList(raw: unknown, noun = 'model_keys'): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`--only needs a comma-separated list of ${noun}`);
  }
  const keys: string[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'string') throw new Error(`--only needs a comma-separated list of ${noun}`);
    const trimmed = item.trim();
    if (!isValidKey(trimmed)) throw new Error(`--only needs a comma-separated list of ${noun}`);
    if (!keys.includes(trimmed)) keys.push(trimmed);
  }
  return keys;
}

/** Throws when a key of `only` is not among `known`: a typo or a stale key never narrows a run silently. */
export function assertOnlyKnown(
  only: readonly string[],
  known: Iterable<string>,
  scope: string
): void {
  const set = known instanceof Set ? (known as ReadonlySet<string>) : new Set(known);
  const missing = only.filter(k => !set.has(k));
  if (missing.length > 0) throw new Error(`--only names no ${scope}: ${missing.join(', ')}`);
}

/** The line a dry run prints so its plan can be pinned: `--only a,b,c`, or null for an empty plan. */
export function onlyHint(keys: readonly string[]): string | null {
  return keys.length === 0 ? null : `--only ${keys.join(',')}`;
}
