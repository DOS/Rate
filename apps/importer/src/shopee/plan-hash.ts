/**
 * Deterministic SHA-256 plan digest helper for guarded data-mode importer jobs (DOS/Rate#4564).
 *
 * `--expect <n>` pins the row count of an apply, not the exact set of rows and writes. A dry run
 * prints `plan_hash=<64-hex-sha256>` over canonically sorted planned entries (`id`, `action`,
 * `value`), and `--apply` accepts optional `--plan-hash <16..64-lowercase-hex>` to fail closed
 * before any snapshot or database write if the live plan drifted.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export const MIN_PLAN_HASH_LENGTH = 16;
export const MAX_PLAN_HASH_LENGTH = 64;

const PLAN_HASH_PATTERN = /^[0-9a-f]{16,64}$/;
const FULL_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CANONICAL_DEPTH = 16;

export interface PlanHashEntry {
  /** Stable target identifier (e.g. `table:id` or listing `id`). */
  readonly id: string;
  /** Operation or action name (e.g. `strip:source_url`, `clear-star`, `rewrite`). */
  readonly action: string;
  /** Canonical planned change payload for this target. */
  readonly value: unknown;
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function canonicalJson(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): string {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new Error('plan hash value exceeds maximum nesting depth');
  }
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('plan hash value cannot contain non-finite numbers');
    }
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value !== 'object') {
    throw new Error(`plan hash value cannot contain type ${typeof value}`);
  }
  if (seen.has(value)) {
    throw new Error('plan hash value cannot contain circular references');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (let i = 0; i < value.length; i += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, i)) {
          throw new Error('plan hash value cannot contain sparse arrays');
        }
        parts.push(canonicalJson(value[i], depth + 1, seen));
      }
      return `[${parts.join(',')}]`;
    }
    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto !== Object.prototype && proto !== null) {
      throw new Error('plan hash value objects must be plain records');
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter(k => !UNSAFE_KEYS.has(k) && record[k] !== undefined)
      .sort(compareCodeUnits);
    const parts = keys.map(
      k => `${JSON.stringify(k)}:${canonicalJson(record[k], depth + 1, seen)}`
    );
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Validates `--plan-hash <hex>` strictly as 16 to 64 lowercase hexadecimal characters.
 */
export function parsePlanHash(raw: unknown): string {
  if (typeof raw !== 'string' || !PLAN_HASH_PATTERN.test(raw)) {
    throw new Error(
      `--plan-hash needs ${MIN_PLAN_HASH_LENGTH} to ${MAX_PLAN_HASH_LENGTH} lowercase hex characters, got ${
        typeof raw === 'string' ? JSON.stringify(raw) : typeof raw
      }`
    );
  }
  return raw;
}

/**
 * Computes a deterministic 64-char lowercase hex SHA-256 digest over a job scope and canonically
 * sorted plan entries. Input entry ordering does not affect the digest.
 */
export function computePlanHash(scope: string, entries: readonly PlanHashEntry[]): string {
  if (typeof scope !== 'string' || scope.length === 0 || /\p{Cc}/u.test(scope)) {
    throw new Error('plan hash scope must be a non-empty string without control characters');
  }
  if (!Array.isArray(entries)) {
    throw new Error('plan hash entries must be an array');
  }
  const encodedEntries: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(entries, i)) {
      throw new Error('plan hash entries cannot be sparse');
    }
    const entry = entries[i];
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof entry.id !== 'string' ||
      typeof entry.action !== 'string'
    ) {
      throw new Error(`plan hash entry ${i} must have string id and action`);
    }
    encodedEntries.push(canonicalJson([entry.id, entry.action, entry.value]));
  }
  encodedEntries.sort(compareCodeUnits);
  const payload = `{"v":1,"scope":${JSON.stringify(scope)},"entries":[${encodedEntries.join(',')}]}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Constant-time prefix (or exact) comparison between a validated expected hash/prefix and a full
 * 64-character lowercase SHA-256 digest.
 */
export function planHashMatches(expected: string, actual: string): boolean {
  if (!PLAN_HASH_PATTERN.test(expected) || !FULL_SHA256_PATTERN.test(actual)) {
    return false;
  }
  const actualPrefix = actual.slice(0, expected.length);
  return timingSafeEqual(Buffer.from(actualPrefix, 'utf8'), Buffer.from(expected, 'utf8'));
}

/**
 * Enforces an optional `--plan-hash` guard. No-op when `expected` is omitted (backward-compatible);
 * throws before any write when malformed or mismatched.
 */
export function assertPlanHashMatch(expected: unknown, actual: string): void {
  if (expected === undefined) return;
  const validated = parsePlanHash(expected);
  if (!FULL_SHA256_PATTERN.test(actual)) {
    throw new Error('computed plan hash is not a valid SHA-256 digest: nothing written');
  }
  if (!planHashMatches(validated, actual)) {
    throw new Error(
      `--plan-hash ${validated} does not match the plan (${actual}): nothing written`
    );
  }
}
