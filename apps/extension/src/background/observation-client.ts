/**
 * The opt-in observation client (DOS/Rate#1606): this install's
 * pseudonymous submitter id, ExtensionObservation v1 sends, and the erasure
 * that turning the opt-in off promises. Storage and fetch are injected so
 * the behaviour is tested without a browser.
 *
 * Every operation runs one after another on one chain, so an opt-out waits
 * for a send in flight, and two product pages never register two ids.
 */
import type { ExtensionObservationV1 } from '@repo/shared-data/rules';
import { parseRetryAfterSeconds } from '../rate-limit.js';
import { sliceCodePoints, stripLoneSurrogates } from '../surrogate-safe.js';

export interface ObservationStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface ObservationClientDeps {
  storage: ObservationStorage;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  extensionVersion: string;
  /** Read at send time and again after a registration. */
  optedIn: () => Promise<boolean>;
  submitterPath: string;
  observationPath: string;
}

/** The stored id, with the server that issued it. */
export const SUBMITTER_KEY = 'observationSubmitter';
/** Ids whose erasure the server has not confirmed yet. */
export const PENDING_ERASURE_KEY = 'observationPendingErasure';
/** Per-origin hold-until timestamps in ms (`Record<apiBaseUrl, number>`). */
export const HOLD_UNTIL_KEY = 'observationHoldUntil';

/** How long to wait after a 429 without Retry-After, or while the routes are off. */
export const OBSERVATION_DEFAULT_HOLD_SECONDS = 60;
export const OBSERVATION_OFF_HOLD_SECONDS = 3600;
const MAX_HOLD_SECONDS = 3600;
const OBSERVATION_RETRY_AFTER_OPTIONS = {
  minSeconds: 1,
  maxSeconds: MAX_HOLD_SECONDS,
  maxLength: 128,
} as const;
const MAX_PENDING_ERASURES = 20;
const MAX_PENDING_SCAN = 200;
const MAX_HOLD_ENTRIES_SCAN = 200;
const MAX_OBSERVATION_RESPONSE_BYTES = 64 * 1024;
const TIMEOUT_MS = 8_000;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Cancels an unread Response stream so aborted/non-OK fetches do not leak sockets. */
export function releaseResponseBody(
  res: { body?: { cancel?: () => unknown } | null } | null | undefined
): void {
  try {
    const result = res?.body?.cancel?.();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Ignore stream cleanup failures on unread responses.
  }
}

/**
 * Reads and parses a JSON Response up to `maxBytes`, cancelling and releasing
 * the response body whenever the payload is malformed, oversized, or unreadable.
 */
export async function readBoundedJsonResponse(
  res: Response,
  maxBytes: number
): Promise<unknown> {
  if (!res || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    releaseResponseBody(res);
    return null;
  }
  try {
    const rawContentLength = res.headers?.get?.('content-length');
    if (typeof rawContentLength === 'string') {
      const trimmedLen = rawContentLength.trim();
      if (/^\d+$/.test(trimmedLen)) {
        const declaredBytes = Number(trimmedLen);
        if (!Number.isSafeInteger(declaredBytes) || declaredBytes > maxBytes) {
          releaseResponseBody(res);
          return null;
        }
      }
    }
  } catch {
    // Ignore throwing headers getters; fall through to bounded body read.
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const body = res.body as
      | { getReader?: () => ReadableStreamDefaultReader<Uint8Array> }
      | null
      | undefined;
    if (body && typeof body.getReader === 'function') {
      reader = body.getReader();
    }
  } catch {
    releaseResponseBody(res);
    return null;
  }

  if (reader) {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const step = await reader.read();
        if (step.done) break;
        const rawChunk: unknown = step.value;
        let bytes: Uint8Array;
        if (rawChunk instanceof Uint8Array) {
          bytes = rawChunk;
        } else if (ArrayBuffer.isView(rawChunk)) {
          bytes = new Uint8Array(
            rawChunk.buffer,
            rawChunk.byteOffset,
            rawChunk.byteLength
          );
        } else {
          try {
            await reader.cancel();
          } catch {
            // Ignore reader cancel errors.
          }
          try {
            reader.releaseLock();
          } catch {
            // Ignore lock release errors.
          }
          releaseResponseBody(res);
          return null;
        }
        totalBytes += bytes.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore reader cancel errors.
          }
          try {
            reader.releaseLock();
          } catch {
            // Ignore lock release errors.
          }
          releaseResponseBody(res);
          return null;
        }
        if (bytes.byteLength > 0) {
          chunks.push(bytes);
        }
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors after EOF.
      }
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const text = new TextDecoder('utf-8').decode(merged);
      if (!text.trim()) {
        releaseResponseBody(res);
        return null;
      }
      return JSON.parse(text) as unknown;
    } catch {
      try {
        await reader.cancel();
      } catch {
        // Ignore reader cancel errors.
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors.
      }
      releaseResponseBody(res);
      return null;
    }
  }

  try {
    if (typeof res.text === 'function') {
      const text = await res.text();
      if (typeof text !== 'string' || !text.trim()) {
        releaseResponseBody(res);
        return null;
      }
      if (
        text.length > maxBytes ||
        new TextEncoder().encode(text).byteLength > maxBytes
      ) {
        releaseResponseBody(res);
        return null;
      }
      return JSON.parse(text) as unknown;
    }
    if (typeof res.json === 'function') {
      return (await res.json()) as unknown;
    }
  } catch {
    releaseResponseBody(res);
    return null;
  }

  releaseResponseBody(res);
  return null;
}

interface SubmitterRecord {
  id: string;
  apiBaseUrl: string;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_OBJECT_KEYS.has(key)) return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? obj[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function safeGetHeader(res: Response, name: string): string | null {
  try {
    const val = res?.headers?.get?.(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function sanitizeRequestPath(rawPath: unknown): string {
  if (typeof rawPath !== 'string' || rawPath.length > 512) return '';
  const cleaned = stripLoneSurrogates(rawPath).trim();
  if (
    !cleaned ||
    /[\s\p{Cc}]/u.test(cleaned) ||
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    cleaned.startsWith('/\\')
  ) {
    return '';
  }
  return cleaned;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function normalizeObservationOrigin(raw: string): string {
  if (typeof raw !== 'string' || raw.length > 2048) return '';
  const cleaned = stripLoneSurrogates(raw);
  const trimmed = stripTrailingSlashes(cleaned.trim());
  if (!trimmed || /[\s\p{Cc}]/u.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return '';
    }
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..')
    ) {
      return '';
    }
    const pathname =
      parsed.pathname && parsed.pathname !== '/'
        ? stripTrailingSlashes(parsed.pathname)
        : '';
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return '';
  }
}

function asRecord(raw: unknown): SubmitterRecord | null {
  if (!isPlainRecord(raw)) return null;
  const id = ownProp(raw, 'id');
  const rawApiBaseUrl = ownProp(raw, 'apiBaseUrl');
  if (
    typeof id !== 'string' ||
    !ID_RE.test(id) ||
    typeof rawApiBaseUrl !== 'string'
  ) {
    return null;
  }
  const apiBaseUrl = normalizeObservationOrigin(rawApiBaseUrl);
  return apiBaseUrl.length > 0 ? { id, apiBaseUrl } : null;
}

export class ObservationClient {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: ObservationClientDeps) {}

  private run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.chain.then(task, task);
    this.chain = result.catch(() => undefined);
    return result;
  }

  private async read<T>(key: string, parse: (raw: unknown) => T): Promise<T> {
    const stored: unknown = await this.deps.storage.get(key);
    const value = isPlainRecord(stored) ? ownProp(stored, key) : undefined;
    return parse(value);
  }

  private safeNow(): number {
    try {
      const value = this.deps.now();
      if (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        Number.isSafeInteger(Math.trunc(value)) &&
        value >= 0
      ) {
        return value === 0 ? 0 : value;
      }
    } catch {
      // Fall back to Date.now() if custom clock throws.
    }
    return Date.now();
  }

  /**
   * Builds request headers (setting `'X-Rate-Extension-Version': this.deps.extensionVersion`
   * after reading it once and stripping control chars and lone surrogates).
   */
  private headers(json: boolean): Record<string, string> {
    let rawVersion: unknown;
    try {
      rawVersion = this.deps.extensionVersion;
    } catch {
      rawVersion = '';
    }
    const version =
      typeof rawVersion === 'string'
        ? /^[0-9A-Za-z._+-]{1,64}$/.test(rawVersion)
          ? rawVersion
          : sliceCodePoints(
              stripLoneSurrogates(rawVersion)
                .replace(/\p{Cc}+/gu, '')
                .trim(),
              64
            )
        : '';
    return json
      ? {
          'Content-Type': 'application/json',
          'X-Rate-Extension-Version': version,
        }
      : { 'X-Rate-Extension-Version': version };
  }

  private async readHolds(nowMs: number): Promise<Record<string, number>> {
    return this.read(HOLD_UNTIL_KEY, (raw) => {
      const out: Record<string, number> = Object.create(null) as Record<
        string,
        number
      >;
      if (!isPlainRecord(raw)) return out;
      let keys: string[];
      try {
        keys = Object.keys(raw);
      } catch {
        return out;
      }
      const limit = Math.min(keys.length, MAX_HOLD_ENTRIES_SCAN);
      for (let i = 0; i < limit; i += 1) {
        const key = keys[i]!;
        if (UNSAFE_OBJECT_KEYS.has(key)) continue;
        const val = ownProp(raw, key);
        const origin = normalizeObservationOrigin(key);
        if (
          origin.length > 0 &&
          typeof val === 'number' &&
          Number.isFinite(val) &&
          Number.isSafeInteger(Math.trunc(val)) &&
          val > nowMs &&
          val - nowMs <= MAX_HOLD_SECONDS * 1000
        ) {
          out[origin] = Math.max(out[origin] ?? 0, val);
        }
      }
      return out;
    });
  }

  private async hold(apiBaseUrl: string, seconds: number): Promise<void> {
    const origin = normalizeObservationOrigin(apiBaseUrl);
    if (!origin) return;
    const nowMs = this.safeNow();
    const safeSeconds =
      typeof seconds === 'number' && Number.isFinite(seconds)
        ? Math.min(Math.max(seconds === 0 ? 0 : seconds, 1), MAX_HOLD_SECONDS)
        : OBSERVATION_DEFAULT_HOLD_SECONDS;
    const ms = Math.round(safeSeconds * 1000);
    const holds = await this.readHolds(nowMs);
    const nextUntil = Math.max(holds[origin] ?? 0, nowMs + ms);
    delete holds[origin];
    const entries = [
      ...Object.entries(holds),
      [origin, nextUntil] as const,
    ].slice(-MAX_PENDING_ERASURES);
    const persisted: Record<string, number> = {};
    for (const [k, v] of entries) {
      if (UNSAFE_OBJECT_KEYS.has(k)) continue;
      Object.defineProperty(persisted, k, {
        value: v,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    await this.deps.storage.set({
      [HOLD_UNTIL_KEY]: persisted,
    });
  }

  private async holdFor(apiBaseUrl: string, res: Response): Promise<void> {
    const retryAfter = parseRetryAfterSeconds(
      safeGetHeader(res, 'Retry-After'),
      this.safeNow(),
      OBSERVATION_RETRY_AFTER_OPTIONS
    );
    if (res.status === 429) {
      await this.hold(
        apiBaseUrl,
        retryAfter ?? OBSERVATION_DEFAULT_HOLD_SECONDS
      );
    } else if (retryAfter !== null) {
      await this.hold(apiBaseUrl, retryAfter);
    } else if (res.status === 503) {
      await this.hold(apiBaseUrl, OBSERVATION_OFF_HOLD_SECONDS);
    }
  }

  private async held(apiBaseUrl: string): Promise<boolean> {
    const origin = normalizeObservationOrigin(apiBaseUrl);
    if (!origin) return false;
    const nowMs = this.safeNow();
    const holds = await this.readHolds(nowMs);
    return (holds[origin] ?? 0) > nowMs;
  }

  private async code(res: Response): Promise<string | null> {
    try {
      const body: unknown = await readBoundedJsonResponse(
        res,
        MAX_OBSERVATION_RESPONSE_BYTES
      );
      if (!isPlainRecord(body)) return null;
      const code = ownProp(body, 'code');
      return typeof code === 'string' ? code : null;
    } finally {
      releaseResponseBody(res);
    }
  }

  private async pending(): Promise<SubmitterRecord[]> {
    return this.read(PENDING_ERASURE_KEY, (v) => {
      if (!safeIsArray(v)) return [];
      let len = 0;
      let keys: string[] = [];
      try {
        len = Number.isSafeInteger(v.length) && v.length >= 0 ? v.length : 0;
        keys = Object.keys(v);
      } catch {
        return [];
      }
      const out: SubmitterRecord[] = [];
      let visited = 0;
      for (let i = 0; i < keys.length && visited < MAX_PENDING_SCAN; i += 1) {
        const key = keys[i]!;
        if (!ARRAY_INDEX_RE.test(key)) continue;
        const idx = Number(key);
        if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
        let item: unknown;
        try {
          if (!Object.prototype.hasOwnProperty.call(v, key)) continue;
          item = v[idx];
        } catch {
          continue;
        }
        visited += 1;
        const parsed = asRecord(item);
        if (parsed) out.push(parsed);
      }
      return out;
    });
  }

  private async queueErasure(record: SubmitterRecord): Promise<void> {
    const apiBaseUrl = normalizeObservationOrigin(record.apiBaseUrl);
    if (!apiBaseUrl) return;
    const normalized: SubmitterRecord = { id: record.id, apiBaseUrl };
    const list = (await this.pending()).filter((r) => r.id !== normalized.id);
    list.push(normalized);
    await this.deps.storage.set({
      [PENDING_ERASURE_KEY]: list.slice(-MAX_PENDING_ERASURES),
    });
  }

  /**
   * Sends every queued erasure whose origin is not currently held (plus any
   * newly forgotten `bypassHoldId`). One the server confirmed (200), or refused
   * as malformed (400), leaves the queue; 404/429/Retry-After sets a per-origin
   * hold while keeping the entry queued.
   */
  private async flushErasures(bypassHoldId?: string): Promise<void> {
    const list = await this.pending();
    if (list.length === 0) return;
    const submitterPath = sanitizeRequestPath(this.deps.submitterPath);
    if (!submitterPath) return;
    const left: SubmitterRecord[] = [];
    let attempted = false;
    for (const record of list) {
      const bypass = bypassHoldId !== undefined && record.id === bypassHoldId;
      if (!bypass && (await this.held(record.apiBaseUrl))) {
        left.push(record);
        continue;
      }
      attempted = true;
      try {
        const res = await this.deps.fetch(
          `${record.apiBaseUrl}${submitterPath}`,
          {
            method: 'DELETE',
            headers: this.headers(true),
            redirect: 'error',
            signal: AbortSignal.timeout(TIMEOUT_MS),
            body: JSON.stringify({ submitterId: record.id }),
          }
        );
        try {
          if (res.status === 200 || res.status === 400) continue;
          const retryAfter = parseRetryAfterSeconds(
            safeGetHeader(res, 'Retry-After'),
            this.safeNow(),
            OBSERVATION_RETRY_AFTER_OPTIONS
          );
          if (res.status === 404) {
            await this.hold(
              record.apiBaseUrl,
              retryAfter ?? OBSERVATION_OFF_HOLD_SECONDS
            );
          } else if (res.status === 429) {
            await this.hold(
              record.apiBaseUrl,
              retryAfter ?? OBSERVATION_DEFAULT_HOLD_SECONDS
            );
          } else if (!res.ok && retryAfter !== null) {
            await this.hold(record.apiBaseUrl, retryAfter);
          }
          left.push(record);
        } finally {
          releaseResponseBody(res);
        }
      } catch {
        left.push(record);
      }
    }
    if (!attempted) return;
    if (left.length > 0) {
      await this.deps.storage.set({ [PENDING_ERASURE_KEY]: left });
    } else {
      await this.deps.storage.remove(PENDING_ERASURE_KEY);
    }
  }

  /** The stored id for this server; an id from another server is queued for erasure there. */
  private async currentId(apiBaseUrl: string): Promise<string | null> {
    const record = await this.read(SUBMITTER_KEY, asRecord);
    if (!record) return null;
    if (record.apiBaseUrl === apiBaseUrl) return record.id;
    await this.queueErasure(record);
    await this.deps.storage.remove(SUBMITTER_KEY);
    return null;
  }

  private async register(apiBaseUrl: string): Promise<string | null> {
    const submitterPath = sanitizeRequestPath(this.deps.submitterPath);
    if (!submitterPath) return null;
    const res = await this.deps.fetch(`${apiBaseUrl}${submitterPath}`, {
      method: 'POST',
      headers: this.headers(false),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    try {
      if (!res.ok) {
        if (res.status === 404) {
          // NOT_ENABLED: the routes are off; ask again in an hour (or Retry-After).
          const retryAfter = parseRetryAfterSeconds(
            safeGetHeader(res, 'Retry-After'),
            this.safeNow(),
            OBSERVATION_RETRY_AFTER_OPTIONS
          );
          await this.hold(
            apiBaseUrl,
            retryAfter ?? OBSERVATION_OFF_HOLD_SECONDS
          );
        } else {
          await this.holdFor(apiBaseUrl, res);
        }
        return null;
      }
      const body: unknown = await readBoundedJsonResponse(
        res,
        MAX_OBSERVATION_RESPONSE_BYTES
      );
      if (!isPlainRecord(body)) return null;
      const id = ownProp(body, 'submitterId');
      return typeof id === 'string' && ID_RE.test(id) ? id : null;
    } finally {
      releaseResponseBody(res);
    }
  }

  /** Sends one observation for an opted-in install; never throws. */
  send(
    rawApiBaseUrl: string,
    observation: ExtensionObservationV1
  ): Promise<void> {
    const apiBaseUrl = normalizeObservationOrigin(rawApiBaseUrl);
    return this.run(async () => {
      try {
        if (!apiBaseUrl) return;
        const existingId = await this.currentId(apiBaseUrl);
        await this.flushErasures();
        if (!(await this.deps.optedIn()) || (await this.held(apiBaseUrl))) {
          return;
        }
        let id = existingId;
        if (!id) {
          id = await this.register(apiBaseUrl);
          if (!id) return;
          // Turned off while the id was being issued: erase it at once.
          if (!(await this.deps.optedIn())) {
            await this.queueErasure({ id, apiBaseUrl });
            await this.flushErasures(id);
            return;
          }
          await this.deps.storage.set({ [SUBMITTER_KEY]: { id, apiBaseUrl } });
        }
        const observationPath = sanitizeRequestPath(this.deps.observationPath);
        if (!observationPath) return;
        const res = await this.deps.fetch(`${apiBaseUrl}${observationPath}`, {
          method: 'POST',
          headers: this.headers(true),
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
          body: JSON.stringify({ submitterId: id, observation }),
        });
        if (res.status === 404) {
          try {
            const code = await this.code(res);
            if (code === 'UNKNOWN_SUBMITTER') {
              // Deleted or purged on the server: get a new id next time.
              await this.deps.storage.remove(SUBMITTER_KEY);
            } else if (code === 'NOT_ENABLED') {
              const retryAfter = parseRetryAfterSeconds(
                safeGetHeader(res, 'Retry-After'),
                this.safeNow(),
                OBSERVATION_RETRY_AFTER_OPTIONS
              );
              await this.hold(
                apiBaseUrl,
                retryAfter ?? OBSERVATION_OFF_HOLD_SECONDS
              );
            } else {
              await this.holdFor(apiBaseUrl, res);
            }
          } finally {
            releaseResponseBody(res);
          }
        } else if (!res.ok) {
          try {
            await this.holdFor(apiBaseUrl, res);
          } finally {
            releaseResponseBody(res);
          }
        } else {
          releaseResponseBody(res);
        }
      } catch {
        // Non-blocking: a lost observation is fine, a lost erasure is queued.
      }
    });
  }

  /**
   * The configured server changed: rotate out any submitter id from another
   * server and flush erasures for non-held origins immediately.
   */
  syncServer(rawApiBaseUrl: string): Promise<void> {
    const apiBaseUrl = normalizeObservationOrigin(rawApiBaseUrl);
    return this.run(async () => {
      try {
        if (!apiBaseUrl) return;
        const record = await this.read(SUBMITTER_KEY, asRecord);
        if (!record || record.apiBaseUrl === apiBaseUrl) return;
        await this.queueErasure(record);
        await this.deps.storage.remove(SUBMITTER_KEY);
        await this.flushErasures();
      } catch {
        // The queued erasure is retried on the next start or send.
      }
    });
  }

  /**
   * The opt-in was turned off: forget the id here and erase it on the server
   * that issued it, retrying until the server confirms.
   */
  forget(): Promise<void> {
    return this.run(async () => {
      try {
        const record = await this.read(SUBMITTER_KEY, asRecord);
        if (record) await this.queueErasure(record);
        await this.deps.storage.remove(SUBMITTER_KEY);
        await this.flushErasures(record?.id);
      } catch {
        // The queued erasure is retried on the next start or send.
      }
    });
  }

  /** Retries queued erasures (at start-up). */
  retryErasures(): Promise<void> {
    return this.run(async () => {
      try {
        await this.flushErasures();
      } catch {
        // Kept for the next try.
      }
    });
  }
}
