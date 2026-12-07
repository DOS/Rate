import { createLogger } from '@/lib/logger';

const log = createLogger('render-timing');

const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_LABEL_LENGTH = 256;
const MAX_STEP_NAME_LENGTH = 128;
const MAX_TRACKED_READS = 200;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function truncateUtf16Safe(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const cut =
    maxLength > 0 &&
    value.charCodeAt(maxLength - 1) >= 0xd800 &&
    value.charCodeAt(maxLength - 1) <= 0xdbff
      ? maxLength - 1
      : maxLength;
  return value.slice(0, cut);
}

function sanitizeLabel(value: unknown, maxLength = MAX_LABEL_LENGTH): string {
  if (typeof value !== 'string') return '';
  const rawLimit = maxLength * 4;
  const bounded =
    value.length > rawLimit ? truncateUtf16Safe(value, rawLimit) : value;
  const cleaned = sanitizeLoneSurrogates(
    bounded.replace(CONTROL_CHARS_GLOBAL_RE, '')
  ).trim();
  return truncateUtf16Safe(cleaned, maxLength);
}

function sanitizeStepName(name: unknown): string | null {
  const cleaned = sanitizeLabel(name, MAX_STEP_NAME_LENGTH);
  if (!cleaned || UNSAFE_KEYS.has(cleaned)) return null;
  return cleaned;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function readNow(): number {
  try {
    if (
      typeof performance !== 'object' ||
      performance === null ||
      typeof performance.now !== 'function'
    ) {
      return Number.NaN;
    }
    const value = performance.now();
    return typeof value === 'number' && Number.isFinite(value)
      ? normalizeZero(value)
      : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function computeDurationMs(started: number, ended: number): number {
  const delta = ended - started;
  if (!Number.isFinite(delta) || delta <= 0) return 0;
  const rounded = Math.round(delta);
  if (!Number.isFinite(rounded) || rounded <= 0) return 0;
  return normalizeZero(rounded);
}

function readProcessUptimeMs(): number | null {
  try {
    if (
      typeof process === 'undefined' ||
      process === null ||
      typeof process.uptime !== 'function'
    ) {
      return null;
    }
    const raw = process.uptime();
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      return null;
    }
    const ms = Math.round(raw * 1000);
    if (!Number.isFinite(ms) || ms < 0) return null;
    return normalizeZero(ms);
  } catch {
    return null;
  }
}

function safeIsThenable(value: unknown): value is PromiseLike<unknown> {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return false;
  }
  try {
    return typeof (value as PromiseLike<unknown>).then === 'function';
  } catch {
    return false;
  }
}

export interface RenderTiming {
  /** Records how long `read` takes under `name`, and returns it unchanged. */
  time<T>(name: string, read: Promise<T>): Promise<T>;
  /**
   * Writes the one log line of the render: the total, every read settled so
   * far, the reads that failed and those still running. Only the first call
   * writes; a failed read writes it at once. Call it before a notFound() or
   * redirect too.
   */
  done(): void;
}

interface RenderTimingState {
  route: string;
  key: string;
  start: number;
  processUptimeMs: number | null;
  readsMap: Map<string, number>;
  failed: string[];
  pending: Set<string>;
  logged: boolean;
}

function flushRenderTiming(state: RenderTimingState): void {
  if (state.logged) return;
  state.logged = true;
  const reads: Record<string, number> = {};
  for (const [stepName, ms] of state.readsMap) {
    if (UNSAFE_KEYS.has(stepName)) continue;
    setOwnProperty(reads, stepName, ms);
  }
  const pendingList: string[] = [];
  for (const stepName of state.pending) {
    appendItem(pendingList, stepName);
  }
  const payload: Record<string, unknown> = {};
  setOwnProperty(payload, 'route', state.route);
  setOwnProperty(payload, 'key', state.key);
  setOwnProperty(payload, 'totalMs', computeDurationMs(state.start, readNow()));
  setOwnProperty(payload, 'processUptimeMs', state.processUptimeMs);
  setOwnProperty(payload, 'reads', reads);
  setOwnProperty(payload, 'failed', state.failed);
  setOwnProperty(payload, 'pending', pendingList);
  try {
    log.info('render reads', payload);
  } catch {
    // Never let a logging error disrupt server rendering.
  }
}

function settleRenderRead(
  state: RenderTimingState,
  safeName: string,
  begun: number,
  ok: boolean
): void {
  try {
    state.pending.delete(safeName);
    if (state.logged) return;
    if (
      state.readsMap.has(safeName) ||
      state.readsMap.size < MAX_TRACKED_READS
    ) {
      state.readsMap.set(safeName, computeDurationMs(begun, readNow()));
    }
    if (ok) return;
    // A failed read fails the render, which then never reaches done().
    if (state.failed.length < MAX_TRACKED_READS) {
      appendItem(state.failed, safeName);
    }
    flushRenderTiming(state);
  } catch {
    // Ignore unexpected settlement errors so the caller's read is unaffected.
  }
}

function timeRenderRead<T>(
  state: RenderTimingState,
  name: string,
  read: Promise<T>
): Promise<T> {
  const safeName = sanitizeStepName(name);
  if (!safeName || !safeIsThenable(read)) {
    return read;
  }
  const begun = readNow();
  if (state.pending.size < MAX_TRACKED_READS) {
    state.pending.add(safeName);
  }
  try {
    read.then(
      settleRenderRead.bind(null, state, safeName, begun, true),
      settleRenderRead.bind(null, state, safeName, begun, false)
    );
  } catch {
    state.pending.delete(safeName);
  }
  return read;
}

/**
 * Per-read timings of one server render, logged as a single line. A cached
 * page is served without running its render, so only a cache miss or a
 * revalidation writes one (DOS/Rate#1344). `key` must be a public identifier
 * such as a product slug: nothing about the visitor is logged.
 */
export function startRenderTiming(route: string, key: string): RenderTiming {
  const state = Object.create(null) as RenderTimingState;
  state.route = sanitizeLabel(route);
  state.key = sanitizeLabel(key);
  state.start = readNow();
  // How long this server process had been up when the render began: a small
  // value is a cold start, which the reads do not show (DOS/Rate#1344).
  state.processUptimeMs = readProcessUptimeMs();
  state.readsMap = new Map<string, number>();
  state.failed = [];
  state.pending = new Set<string>();
  state.logged = false;

  const timing = {} as RenderTiming;
  setOwnProperty(timing, 'time', timeRenderRead.bind(null, state));
  setOwnProperty(timing, 'done', flushRenderTiming.bind(null, state));
  return timing;
}
