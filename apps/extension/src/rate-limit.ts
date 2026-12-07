/**
 * The lookup's rate-limit cooldown (DOS/Rate#1466). The API answers a lookup over its limit
 * with 429, `code: RATE_LIMIT_EXCEEDED` and `Retry-After` (seconds); the extension sends no
 * lookup until that time has passed, and tells the shopper how long to wait. Any 429 holds
 * lookups, with or without the code (a CDN's too), for its Retry-After or the default.
 */

const MAX_KEY_LENGTH = 256;
const MAX_STORED_KEYS = 256;

function normalizeZero(value: number): number {
  return Object.is(value, -0) || value === 0 ? 0 : value;
}

function isSafeTimestampMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  try {
    if (Array.isArray(value)) {
      return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function defineOwnDataProp(target: object, key: string, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.enumerable = true;
  desc.configurable = true;
  desc.writable = true;
  Object.defineProperty(target, key, desc);
}

/** A 429 that names no wait still holds lookups this long. */
export const DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS = 60;
/** A server can ask for no longer than this. */
export const MAX_RATE_LIMIT_COOLDOWN_SECONDS = 600;

export interface ParseRetryAfterOptions {
  minSeconds?: number;
  maxSeconds?: number;
  maxLength?: number;
}

/**
 * The seconds a `Retry-After` header asks to wait: delta-seconds ("60", any number of
 * digits) or an HTTP date, clamped to `[minSeconds, maxSeconds]` (defaulting to
 * `[0, MAX_RATE_LIMIT_COOLDOWN_SECONDS]`). Null when it is missing, exceeds
 * `maxLength` (after trimming), or is unreadable.
 */
export function parseRetryAfterSeconds(
  header: string | null | undefined,
  nowMs: number,
  options?: ParseRetryAfterOptions
): number | null {
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawMin = safeOptions ? ownProp(safeOptions, 'minSeconds') : undefined;
  const minSeconds = isSafeNonNegativeInt(rawMin) ? normalizeZero(rawMin) : 0;
  const rawMax = safeOptions ? ownProp(safeOptions, 'maxSeconds') : undefined;
  const maxSeconds = isSafeNonNegativeInt(rawMax)
    ? normalizeZero(Math.max(minSeconds, normalizeZero(rawMax)))
    : normalizeZero(Math.max(minSeconds, MAX_RATE_LIMIT_COOLDOWN_SECONDS));
  const rawMaxLength = safeOptions
    ? ownProp(safeOptions, 'maxLength')
    : undefined;
  const maxLength = isSafeNonNegativeInt(rawMaxLength)
    ? normalizeZero(rawMaxLength)
    : undefined;
  if (typeof header !== 'string') return null;
  const value = header.trim();
  if (
    !value ||
    (maxLength !== undefined && value.length > maxLength) ||
    /\p{Cc}/u.test(value)
  ) {
    return null;
  }
  if (/^\d+$/.test(value)) {
    return normalizeZero(
      Math.min(Math.max(Number(value), minSeconds), maxSeconds)
    );
  }
  // An HTTP date names its weekday and month; a bare "-5" or "1.5" is no date.
  if (!/[a-z]/i.test(value)) return null;
  if (!isSafeTimestampMs(nowMs)) return null;
  const safeNowMs = normalizeZero(nowMs);
  const dateMs = Date.parse(value);
  if (!Number.isFinite(dateMs)) return null;
  const seconds = Math.ceil((dateMs - safeNowMs) / 1000);
  return normalizeZero(Math.min(Math.max(seconds, minSeconds), maxSeconds));
}

/** When lookups may resume after a 429: now plus the asked (or default) wait. */
export function rateLimitedUntilMs(
  retryAfterHeader: string | null | undefined,
  nowMs: number
): number {
  if (!isSafeTimestampMs(nowMs)) {
    return 0;
  }
  const safeNowMs = normalizeZero(nowMs);
  const seconds =
    parseRetryAfterSeconds(retryAfterHeader, safeNowMs) ??
    DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS;
  const deltaMs = seconds * 1000;
  if (
    !Number.isSafeInteger(deltaMs) ||
    deltaMs < 0 ||
    deltaMs > Number.MAX_SAFE_INTEGER - safeNowMs
  ) {
    return Number.MAX_SAFE_INTEGER;
  }
  return normalizeZero(safeNowMs + deltaMs);
}

/** Whole seconds left before `untilMs`, or 0 once it has passed. */
export function cooldownSecondsLeft(untilMs: unknown, nowMs: number): number {
  if (!isSafeTimestampMs(untilMs) || !isSafeTimestampMs(nowMs)) {
    return 0;
  }
  const safeUntilMs = normalizeZero(untilMs);
  const safeNowMs = normalizeZero(nowMs);
  if (safeUntilMs <= safeNowMs) {
    return 0;
  }
  const left = Math.ceil((safeUntilMs - safeNowMs) / 1000);
  return left > 0
    ? normalizeZero(Math.min(left, MAX_RATE_LIMIT_COOLDOWN_SECONDS))
    : 0;
}

/** A product's pill retries on its own this many times in a row after a 429. */
export const MAX_RATE_LIMIT_AUTO_RETRIES = 3;

export interface RetryTimers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const DEFAULT_RETRY_TIMERS: RetryTimers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function resolveRetryTimers(timers: unknown): RetryTimers {
  if (!isPlainRecord(timers)) {
    return DEFAULT_RETRY_TIMERS;
  }
  const setFn = ownProp(timers, 'set');
  const clearFn = ownProp(timers, 'clear');
  if (typeof setFn !== 'function' || typeof clearFn !== 'function') {
    return DEFAULT_RETRY_TIMERS;
  }
  return {
    set: (run, ms) => (setFn as RetryTimers['set']).call(timers, run, ms),
    clear: (handle) => (clearFn as RetryTimers['clear']).call(timers, handle),
  };
}

/**
 * Looks the page's product up again once a 429's wait is over, so its pill comes back
 * without a navigation. The retry belongs to one product: a new product drops it, and
 * after MAX_RATE_LIMIT_AUTO_RETRIES 429s in a row the shopper retries by hand.
 */
export class RateLimitRetry {
  private readonly timers: RetryTimers;
  private handle: unknown = null;
  private signature = '';
  private attempts = 0;

  constructor(timers?: RetryTimers) {
    this.timers =
      timers === undefined ? DEFAULT_RETRY_TIMERS : resolveRetryTimers(timers);
  }

  /** The page now shows this product; a retry planned for another one is dropped. */
  track(signature: string): void {
    const nextSignature = typeof signature === 'string' ? signature : '';
    if (nextSignature === this.signature) return;
    this.cancel();
    this.signature = nextSignature;
    this.attempts = 0;
  }

  cancel(): void {
    if (this.handle != null) {
      try {
        this.timers.clear(this.handle);
      } catch {
        // Ignore timer cleanup failures on broken/revoked mocks.
      } finally {
        this.handle = null;
      }
    }
  }

  /**
   * After this product's lookup answered: plans a retry for a 429 and returns its delay
   * in ms, or null when none is planned.
   */
  after(
    signature: string,
    response: {
      ok?: boolean;
      status?: number | null;
      retryAfterSeconds?: number;
    },
    retry: () => void
  ): number | null {
    this.cancel();
    if (typeof signature !== 'string' || signature !== this.signature) {
      return null;
    }
    if (!isPlainRecord(response)) {
      this.attempts = 0;
      return null;
    }
    const ok = ownProp(response, 'ok');
    const status = ownProp(response, 'status');
    if (ok !== false || status !== 429) {
      this.attempts = 0;
      return null;
    }
    if (typeof retry !== 'function') {
      return null;
    }
    if (this.attempts >= MAX_RATE_LIMIT_AUTO_RETRIES) return null;
    this.attempts += 1;
    const wait = ownProp(response, 'retryAfterSeconds');
    const seconds = isSafeNonNegativeInt(wait)
      ? normalizeZero(
          Math.min(normalizeZero(wait), MAX_RATE_LIMIT_COOLDOWN_SECONDS)
        )
      : DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS;
    // One second past the wait, so a wait of 0 still retries.
    const delayMs = (seconds + 1) * 1000;
    try {
      this.handle = this.timers.set(() => {
        this.handle = null;
        if (this.signature === signature) retry();
      }, delayMs);
    } catch {
      this.handle = null;
      return null;
    }
    return delayMs;
  }
}

/** Where the cooldown deadline survives a restarted service worker. */
export interface CooldownStore {
  get(): Promise<unknown>;
  set(untilMs: number): Promise<void>;
}

/**
 * One cooldown deadline shared by every lookup. Deadlines only ever extend (the latest of
 * a stored one, an in-memory one and a new 429's), so a stale read or a later, shorter
 * Retry-After never shortens a wait; a deadline further away than the cap (a clock moved
 * back, a corrupt value) is dropped, so nothing waits longer than the cap.
 */
export class LookupCooldown {
  private untilMs = 0;
  private readonly keyUntilMs = new Map<string, number>();
  // Bumped by clear(), so a store read that began before it is ignored.
  private generation = 0;
  private readonly keyGenerations = new Map<string, number>();
  private readonly store: CooldownStore | null;
  private readonly now: () => number;

  constructor(store: CooldownStore, now: () => number = Date.now) {
    this.store = isPlainRecord(store) ? store : null;
    this.now = typeof now === 'function' ? now : Date.now;
  }

  private currentNowMs(): number {
    try {
      const value = this.now();
      return isSafeTimestampMs(value) ? normalizeZero(value) : Date.now();
    } catch {
      return Date.now();
    }
  }

  private normalizeKey(key: unknown): string | null {
    if (typeof key !== 'string') return null;
    const trimmed = key.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > MAX_KEY_LENGTH ||
      /\p{Cc}/u.test(trimmed)
    ) {
      return null;
    }
    return trimmed;
  }

  private sane(untilMs: number, nowMs: number): number {
    if (!isSafeTimestampMs(untilMs) || !isSafeTimestampMs(nowMs)) {
      return 0;
    }
    const safeUntil = normalizeZero(untilMs);
    const safeNow = normalizeZero(nowMs);
    if (safeUntil <= safeNow) return 0;
    return safeUntil - safeNow <= MAX_RATE_LIMIT_COOLDOWN_SECONDS * 1000
      ? safeUntil
      : 0;
  }

  private async readStore(): Promise<unknown> {
    if (!this.store || !isPlainRecord(this.store)) return undefined;
    const getFn = ownProp(this.store, 'get');
    if (typeof getFn !== 'function') return undefined;
    try {
      return await (getFn as () => Promise<unknown>).call(this.store);
    } catch {
      return undefined;
    }
  }

  private async writeStore(value: unknown): Promise<void> {
    if (!this.store || !isPlainRecord(this.store)) return;
    const setFn = ownProp(this.store, 'set');
    if (typeof setFn !== 'function') return;
    try {
      await (setFn as (v: unknown) => Promise<void>).call(this.store, value);
    } catch {
      // The in-memory deadline still holds this worker.
    }
  }

  private extractUnkeyedDeadline(stored: unknown, nowMs: number): number {
    if (typeof stored === 'number') {
      return this.sane(stored, nowMs);
    }
    if (isPlainRecord(stored)) {
      const val = ownProp(stored, 'untilMs');
      if (typeof val === 'number') {
        return this.sane(val, nowMs);
      }
    }
    return 0;
  }

  private extractKeyedDeadline(
    stored: unknown,
    key: string,
    nowMs: number
  ): number {
    if (!isPlainRecord(stored)) return 0;
    const direct = ownProp(stored, key);
    if (typeof direct === 'number') {
      return this.sane(direct, nowMs);
    }
    const nested = ownProp(stored, 'keys');
    if (isPlainRecord(nested)) {
      const nestedVal = ownProp(nested, key);
      if (typeof nestedVal === 'number') {
        return this.sane(nestedVal, nowMs);
      }
    }
    return 0;
  }

  private buildSerializedKeyedState(
    nowMs: number,
    stored: unknown,
    snapshotGenerations: Map<string, number>,
    excludeKey?: string
  ): Record<string, number> {
    const out = Object.create(null) as Record<string, number>;
    let count = 0;
    if (isPlainRecord(stored)) {
      let storedKeys: string[] = [];
      try {
        storedKeys = Object.keys(stored);
      } catch {
        storedKeys = [];
      }
      for (const rawKey of storedKeys) {
        if (count >= MAX_STORED_KEYS) break;
        const key = this.normalizeKey(rawKey);
        if (!key || key === excludeKey) continue;
        if (
          (this.keyGenerations.get(key) ?? 0) !==
          (snapshotGenerations.get(key) ?? 0)
        ) {
          continue;
        }
        const val = ownProp(stored, rawKey);
        if (typeof val === 'number') {
          const saneVal = this.sane(val, nowMs);
          if (saneVal > nowMs) {
            if (!Object.prototype.hasOwnProperty.call(out, key)) {
              count += 1;
            }
            defineOwnDataProp(out, key, saneVal);
          }
        }
      }
    }
    for (const [key, val] of this.keyUntilMs.entries()) {
      if (key === excludeKey) continue;
      const saneVal = this.sane(val, nowMs);
      if (saneVal > nowMs) {
        const existing = ownProp(out, key);
        if (existing === undefined && count >= MAX_STORED_KEYS) continue;
        if (existing === undefined) count += 1;
        const merged =
          typeof existing === 'number' ? Math.max(existing, saneVal) : saneVal;
        defineOwnDataProp(out, key, merged);
      }
    }
    return out;
  }

  /** Seconds before lookups may resume; 0 when they may go now. */
  async secondsLeft(key?: string): Promise<number> {
    if (key !== undefined) {
      const normalizedKey = this.normalizeKey(key);
      if (!normalizedKey) return 0;
      const generation = this.generation;
      const keyGeneration = this.keyGenerations.get(normalizedKey) ?? 0;
      let stored = await this.readStore();
      if (
        generation !== this.generation ||
        keyGeneration !== (this.keyGenerations.get(normalizedKey) ?? 0)
      ) {
        stored = undefined;
      }
      const nowMs = this.currentNowMs();
      const inMemory = this.sane(
        this.keyUntilMs.get(normalizedKey) ?? 0,
        nowMs
      );
      const fromStore = this.extractKeyedDeadline(stored, normalizedKey, nowMs);
      const nextUntil = Math.max(inMemory, fromStore);
      if (nextUntil > nowMs) {
        this.keyUntilMs.set(normalizedKey, nextUntil);
      } else {
        this.keyUntilMs.delete(normalizedKey);
      }
      return cooldownSecondsLeft(nextUntil, nowMs);
    }

    const generation = this.generation;
    let stored = await this.readStore();
    if (generation !== this.generation) stored = undefined;
    const nowMs = this.currentNowMs();
    this.untilMs = Math.max(
      this.sane(this.untilMs, nowMs),
      this.extractUnkeyedDeadline(stored, nowMs)
    );
    return cooldownSecondsLeft(this.untilMs, nowMs);
  }

  /** Holds lookups after a 429, per its Retry-After; returns the seconds to wait. */
  async hold(
    retryAfterHeader: string | null | undefined,
    key?: string
  ): Promise<number> {
    if (key !== undefined) {
      const normalizedKey = this.normalizeKey(key);
      if (!normalizedKey) return 0;
      const nowMs = this.currentNowMs();
      const nextUntil = Math.max(
        this.sane(this.keyUntilMs.get(normalizedKey) ?? 0, nowMs),
        rateLimitedUntilMs(retryAfterHeader, nowMs)
      );
      this.keyUntilMs.set(normalizedKey, nextUntil);
      const generation = this.generation;
      const keyGeneration = (this.keyGenerations.get(normalizedKey) ?? 0) + 1;
      this.keyGenerations.set(normalizedKey, keyGeneration);
      const snapshotGenerations = new Map(this.keyGenerations);
      const stored = await this.readStore();
      if (
        generation === this.generation &&
        keyGeneration === (this.keyGenerations.get(normalizedKey) ?? 0)
      ) {
        const serialized = this.buildSerializedKeyedState(
          nowMs,
          stored,
          snapshotGenerations
        );
        await this.writeStore(serialized);
      }
      return cooldownSecondsLeft(nextUntil, nowMs);
    }

    const nowMs = this.currentNowMs();
    this.untilMs = Math.max(
      this.sane(this.untilMs, nowMs),
      rateLimitedUntilMs(retryAfterHeader, nowMs)
    );
    await this.writeStore(this.untilMs);
    return cooldownSecondsLeft(this.untilMs, nowMs);
  }

  /** Lets lookups go at once (another server was chosen). */
  async clear(key?: string): Promise<void> {
    if (key !== undefined) {
      const normalizedKey = this.normalizeKey(key);
      if (!normalizedKey) return;
      const nextKeyGen = (this.keyGenerations.get(normalizedKey) ?? 0) + 1;
      this.keyGenerations.set(normalizedKey, nextKeyGen);
      this.keyUntilMs.delete(normalizedKey);
      const generation = this.generation;
      const snapshotGenerations = new Map(this.keyGenerations);
      const stored = await this.readStore();
      if (
        generation === this.generation &&
        nextKeyGen === this.keyGenerations.get(normalizedKey)
      ) {
        const nowMs = this.currentNowMs();
        const serialized = this.buildSerializedKeyedState(
          nowMs,
          stored,
          snapshotGenerations,
          normalizedKey
        );
        await this.writeStore(serialized);
      }
      return;
    }

    this.generation += 1;
    this.untilMs = 0;
    this.keyUntilMs.clear();
    this.keyGenerations.clear();
    await this.writeStore(0);
  }
}
