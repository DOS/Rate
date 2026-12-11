/**
 * Read-only image health report per source host (DOS/Rate#3165, follow-up of DOS/Rate#3163).
 *
 * cdn2.cellphones.com.vn changed its image paths and nobody noticed until 12 published masters had no
 * picture. This job samples the image URLs stored in `master_products` (published products), `items`
 * and `products` (listings), probes each sampled URL with `probeImageUrlDetailed` (a ranged GET of one
 * byte: HTTP 200 and an image content type is `ok`; 404, 410 or a non-image answer is `dead`; anything
 * else, such as 403, 429, 5xx or a timeout, is `other`) and prints, per source host: sampled, ok, dead,
 * other failures and the failure rate. It also probes the pictures of a sample of published masters and
 * prints the share left with no working picture. It writes nothing.
 *
 * Each host also lists how many failing probes gave each reason (`statuses`, e.g. `http 403 x18,
 * timeout x2`, on its own `image.health.statuses` line and in `report.hosts[].statuses` of the summary),
 * so a host whose every probe is refused (a geo block) reads differently from one that is merely flaky.
 * The `image.health.host` line and the host alert keep their exact shape: Rate Services parses both
 * with regexes anchored at the end of the line (DOS/Rate#3599).
 *
 * - Sampling is deterministic: the distinct URLs of a host are sorted and `--per-host` of them taken at
 *   even steps, so two runs over the same data probe the same URLs and a change is a change in the CDN.
 * - Polite load, a hard bound per host: `--per-host` sampled URLs (default 20) plus at most
 *   `--master-per-host` extra URLs for the master check (default 20), so a host sees at most 40 requests
 *   a run by default; `--per-host-concurrency` requests in flight per host (default 2, enforced by a lane
 *   per host in both phases); `--host-concurrency` hosts at once (default 4). The master check reuses
 *   every verdict already known and picks at most 6 pictures per master.
 * - A master counts as blank only when every picture probed is proven dead (404, 410, not an image) or it
 *   has no https picture. A master whose pictures could not be proven either way (403, 429, 5xx, timeout,
 *   a host in `--ignore-hosts`, or a spent host budget) is reported as `unknown` and is left out of the
 *   share.
 * - Exit code: 0 healthy; 2 when a host's failure rate (dead plus other) is above `--max-failure-pct`
 *   (default 5) or the share of checked masters with no working picture is above `--max-blank-master-pct`
 *   (default 5); 1 for an error, including a run that read no pictures at all (a wrong key or RLS would
 *   otherwise look healthy). A host with fewer than `--min-sample` sampled URLs (default 3) is shown
 *   but cannot trip the exit code, and `--ignore-hosts` names hosts that are shown and never trip it (a
 *   host that blocks probes by policy).
 * - The last log line, event `image.health.summary`, carries the whole result as JSON for a scheduler.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/image-health-report.ts [--per-host 20] [--max-failure-pct 5]
 *     [--max-blank-master-pct 5] [--master-sample 100] [--master-per-host 20] [--min-sample 3] [--ignore-hosts h1,h2]
 *     [--per-host-concurrency 2] [--host-concurrency 4]
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { probeImageUrlDetailed, type ImageProbe, type ImageProbeDetail } from '../image-probe.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('ImageHealthReportJob');
const MAX_CLI_ARG_LENGTH = 4096;
const MAX_ARRAY_ITEMS = 200;
const MAX_ROWS = 200_000;
const MAX_URL_LENGTH = 2000;
const PAGE_SIZE = 500;
const MASTER_PICTURES_PROBED = 6;
const EXAMPLES_PER_HOST = 3;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_UNHEALTHY = 2;

/* -------------------------------------------------------------------------- */
/* Guards                                                                      */
/* -------------------------------------------------------------------------- */

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return undefined;
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' && !/\p{Cc}/u.test(value) ? value : null;
}

function readEnvString(env: unknown, key: string): string {
  const value = ownProp(env, key);
  return typeof value === 'string' ? value : '';
}

function denseArrayElements(value: unknown, maxItems = MAX_ARRAY_ITEMS): unknown[] {
  if (!Array.isArray(value)) return [];
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const limit = Number.isInteger(rawLength) && rawLength > 0 ? Math.min(rawLength, maxItems) : 0;
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) out.push(value[i]);
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function resolveMethod(obj: unknown, name: string): ((...a: unknown[]) => unknown) | null {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return null;
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, name)) {
        const desc = Object.getOwnPropertyDescriptor(cur, name);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...a: unknown[]) => unknown).bind(obj);
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function callClientMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveMethod(target, methodName);
  if (!fn) throw new Error(`Supabase client method "${methodName}" is not available`);
  return fn(...args);
}

async function awaitQueryResult(value: unknown): Promise<unknown> {
  if (value instanceof Promise) return await value;
  const thenFn = resolveMethod(value, 'then');
  if (!thenFn) return value;
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
}

function readSupabaseResponse(raw: unknown): { data: unknown; errorMessage: string | null } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { data: null, errorMessage: null };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  let errorMessage: string | null = null;
  if (rawError !== undefined && rawError !== null && rawError !== false) {
    const msg = rawError === OWN_PROP_THREW ? undefined : ownProp(rawError, 'message');
    errorMessage =
      (typeof msg === 'string' ? msg : 'unknown error')
        .replace(/\p{Cc}+/gu, ' ')
        .trim()
        .slice(0, 500) || 'unknown error';
  }
  const data = ownProp(raw, 'data');
  return { data: data === undefined ? null : data, errorMessage };
}

/* -------------------------------------------------------------------------- */
/* Arguments                                                                   */
/* -------------------------------------------------------------------------- */

export interface HealthArgs {
  readonly perHost: number;
  readonly maxFailurePct: number;
  readonly maxBlankMasterPct: number;
  readonly masterSample: number;
  readonly masterPerHost: number;
  readonly minSample: number;
  readonly ignoreHosts: readonly string[];
  readonly perHostConcurrency: number;
  readonly hostConcurrency: number;
}

export const DEFAULT_ARGS: HealthArgs = Object.freeze({
  perHost: 20,
  maxFailurePct: 5,
  maxBlankMasterPct: 5,
  masterSample: 100,
  masterPerHost: 20,
  minSample: 3,
  ignoreHosts: Object.freeze([] as string[]),
  perHostConcurrency: 2,
  hostConcurrency: 4,
});

function parseIntegerFlag(flag: string, raw: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw))
    throw new Error(`${flag} must be a whole number, got ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flag} must be between ${min} and ${max}, got ${raw}`);
  }
  return n;
}

function parsePercentFlag(flag: string, raw: string): number {
  if (!/^\d+(\.\d+)?$/.test(raw))
    throw new Error(`${flag} must be a number, got ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100)
    throw new Error(`${flag} must be between 0 and 100, got ${raw}`);
  return n;
}

export function parseHealthArgs(argv: readonly string[]): HealthArgs {
  if (!Array.isArray(argv)) throw new Error('CLI arguments must be an array.');
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > 40) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }
  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(argv, i)) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    let item: unknown;
    try {
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') throw new Error('CLI argument must be a string.');
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    args.push(item);
  }
  const seen = new Set<string>();
  const out: {
    -readonly [K in keyof HealthArgs]: HealthArgs[K];
  } = { ...DEFAULT_ARGS, ignoreHosts: [] };
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i]!;
    if (!flag.startsWith('--') || flag.includes('=')) {
      throw new Error(`Unknown argument ${JSON.stringify(flag)}`);
    }
    if (seen.has(flag)) throw new Error(`${flag} is repeated`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    switch (flag) {
      case '--per-host':
        out.perHost = parseIntegerFlag(flag, value, 1, 200);
        break;
      case '--max-failure-pct':
        out.maxFailurePct = parsePercentFlag(flag, value);
        break;
      case '--max-blank-master-pct':
        out.maxBlankMasterPct = parsePercentFlag(flag, value);
        break;
      case '--master-sample':
        out.masterSample = parseIntegerFlag(flag, value, 0, 500);
        break;
      case '--master-per-host':
        out.masterPerHost = parseIntegerFlag(flag, value, 0, 200);
        break;
      case '--min-sample':
        out.minSample = parseIntegerFlag(flag, value, 1, 200);
        break;
      case '--per-host-concurrency':
        out.perHostConcurrency = parseIntegerFlag(flag, value, 1, 8);
        break;
      case '--host-concurrency':
        out.hostConcurrency = parseIntegerFlag(flag, value, 1, 16);
        break;
      case '--ignore-hosts': {
        const hosts = value.split(',').map(h => h.trim().toLowerCase());
        if (hosts.length > 50 || hosts.some(h => !HOST_PATTERN.test(h) || h.length > 253)) {
          throw new Error('--ignore-hosts takes up to 50 host names');
        }
        out.ignoreHosts = [...new Set(hosts)];
        break;
      }
      default:
        throw new Error(`Unknown argument ${JSON.stringify(flag)}`);
    }
    seen.add(flag);
    i += 1;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Sampling                                                                    */
/* -------------------------------------------------------------------------- */

/** The lower-case host of an https URL, or null for anything else (relative paths, http, odd URLs). */
export function hostOf(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) return null;
  if (/[\p{Cc}\s]/u.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname === '') return null;
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** `n` items of a list at even steps (the first and the last included when n >= 2); all of it when n >= length. */
export function takeEvenly<T>(items: readonly T[], n: number): T[] {
  if (!Number.isInteger(n) || n <= 0) return [];
  if (items.length <= n) return [...items];
  if (n === 1) return [items[0]!];
  const out: T[] = [];
  for (let i = 0; i < n; i += 1) out.push(items[Math.round((i * (items.length - 1)) / (n - 1))]!);
  return out;
}

export interface UrlPool {
  /** Distinct https URLs per host. */
  readonly byHost: Map<string, Set<string>>;
  /** URLs that are not https (relative paths, http): shown, never probed. */
  readonly skipped: number;
}

export function buildPool(urls: Iterable<string>): UrlPool {
  const byHost = new Map<string, Set<string>>();
  let skipped = 0;
  for (const url of urls) {
    const host = hostOf(url);
    if (host === null) {
      skipped += 1;
      continue;
    }
    const set = byHost.get(host) ?? new Set<string>();
    set.add(url);
    byHost.set(host, set);
  }
  return { byHost, skipped };
}

/** The sample of every host: sorted distinct URLs, `perHost` of them at even steps. */
export function sampleHosts(pool: UrlPool, perHost: number): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const host of [...pool.byHost.keys()].sort()) {
    out.set(host, takeEvenly([...pool.byHost.get(host)!].sort(), perHost));
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Probing                                                                     */
/* -------------------------------------------------------------------------- */

export type Kind = 'ok' | 'dead' | 'other';

export interface Verdict {
  readonly kind: Kind;
  readonly reason: string;
}

const toKind = (d: ImageProbeDetail): Kind =>
  d.verdict === 'ok' ? 'ok' : d.verdict === 'dead' ? 'dead' : 'other';

/** Runs `fn` over `items` with at most `limit` in flight. */
async function pool<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

/** Most distinct failure reasons one host lists; a hostile content type cannot grow the report. */
export const MAX_STATUS_KEYS = 12;
const MAX_STATUS_KEY_LENGTH = 80;

/** Failure counts per reason, most frequent first, bounded in keys and key length. */
export function countStatuses(reasons: readonly string[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const reason of reasons) {
    const key =
      reason.length > MAX_STATUS_KEY_LENGTH ? reason.slice(0, MAX_STATUS_KEY_LENGTH) : reason;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const kept = new Map(sorted.slice(0, MAX_STATUS_KEYS));
  const rest = sorted.slice(MAX_STATUS_KEYS).reduce((sum, [, n]) => sum + n, 0);
  // A reason literally named "more" adds to the overflow count instead of being overwritten.
  if (rest > 0) kept.set('more', (kept.get('more') ?? 0) + rest);
  // fromEntries defines own properties, so a key such as "__proto__" stays plain data.
  return Object.fromEntries(kept);
}

/** ` http 403 x18, timeout x2`, or an empty string when nothing failed. */
export function formatStatuses(statuses: Readonly<Record<string, number>>): string {
  const parts = Object.entries(statuses).map(([reason, n]) => `${reason} x${n}`);
  return parts.length === 0 ? '' : ` ${parts.join(', ')}`;
}

export interface HostReport {
  readonly host: string;
  /** Distinct URLs stored for the host. */
  readonly stored: number;
  readonly sampled: number;
  readonly ok: number;
  readonly dead: number;
  readonly other: number;
  /**
   * How many failing probes gave each reason (`http 403`, `timeout`, `request failed (ECONNRESET)`),
   * most frequent first; reasons beyond `MAX_STATUS_KEYS` are counted under `more` (DOS/Rate#3599).
   */
  readonly statuses: Readonly<Record<string, number>>;
  /** (dead + other) / sampled, in percent. */
  readonly failurePct: number;
  /** A few failing URLs with the reason, for the alert. */
  readonly examples: readonly string[];
}

export interface MasterReport {
  /** Published masters picked for the check. */
  readonly sampled: number;
  /** Of those, the ones proven one way or the other (working or blank). */
  readonly checked: number;
  /** Every picture proven dead, or no https picture at all. */
  readonly blank: number;
  /** Not proven either way (403, 429, 5xx, timeout, ignored host, host budget spent). */
  readonly unknown: number;
  /** blank / checked, in percent. */
  readonly blankPct: number;
  readonly examples: readonly string[];
}

export interface HealthReport {
  readonly hosts: HostReport[];
  readonly masters: MasterReport;
  readonly skippedUrls: number;
  readonly probed: number;
}

/** At most `limit` jobs at once; a finished job hands its slot straight to the next waiter. */
class Lane {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active += 1;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

/** Probes each URL once (in-flight probes are shared), counts requests per host, one lane per host. */
class VerdictCache {
  private readonly map = new Map<string, Promise<Verdict>>();
  private readonly requests = new Map<string, number>();
  private readonly lanes = new Map<string, Lane>();
  probed = 0;
  constructor(
    private readonly probe: ImageProbe,
    private readonly perHostConcurrency: number
  ) {}

  private async run(url: string): Promise<Verdict> {
    try {
      const answer = await this.probe(url);
      const d: ImageProbeDetail = typeof answer === 'string' ? { verdict: answer } : answer;
      return { kind: toKind(d), reason: d.reason ?? d.verdict };
    } catch {
      return { kind: 'other', reason: 'probe threw' };
    }
  }

  /** The verdict of a URL, or null when its host has already had `budget` requests and this is a new URL. */
  async getWithin(url: string, budget: number): Promise<Verdict | null> {
    const known = this.map.get(url);
    if (known) return known;
    const host = hostOf(url) ?? '';
    const spent = this.requests.get(host) ?? 0;
    if (spent >= budget) return null;
    this.requests.set(host, spent + 1);
    this.probed += 1;
    let lane = this.lanes.get(host);
    if (!lane) {
      lane = new Lane(this.perHostConcurrency);
      this.lanes.set(host, lane);
    }
    const pending = lane.run(() => this.run(url));
    this.map.set(url, pending);
    return pending;
  }

  async get(url: string): Promise<Verdict> {
    return (await this.getWithin(url, Infinity))!;
  }
}

export interface PictureSource {
  /** Every stored image URL (published masters, Items, listings). */
  readonly urls: readonly string[];
  /** The published product masters: slug and their pictures, thumbnail first. */
  readonly masters: ReadonlyArray<{ readonly slug: string; readonly pictures: readonly string[] }>;
}

const pct = (part: number, whole: number): number =>
  whole === 0 ? 0 : Math.round((part / whole) * 10_000) / 100;

export async function buildReport(
  source: PictureSource,
  args: HealthArgs,
  probe: ImageProbe
): Promise<HealthReport> {
  const cache = new VerdictCache(probe, args.perHostConcurrency);
  const urlPool = buildPool(source.urls);
  const samples = sampleHosts(urlPool, args.perHost);
  const hosts: HostReport[] = [];
  await pool([...samples.keys()], args.hostConcurrency, async host => {
    const urls = samples.get(host)!;
    let ok = 0;
    let dead = 0;
    let other = 0;
    const failing: { url: string; reason: string }[] = [];
    await pool(urls, args.perHostConcurrency, async url => {
      const v = await cache.get(url);
      if (v.kind === 'ok') ok += 1;
      else {
        if (v.kind === 'dead') dead += 1;
        else other += 1;
        failing.push({ url, reason: v.reason });
      }
    });
    failing.sort((a, b) => a.url.localeCompare(b.url));
    hosts.push({
      host,
      stored: urlPool.byHost.get(host)!.size,
      sampled: urls.length,
      ok,
      dead,
      other,
      statuses: countStatuses(failing.map(f => f.reason)),
      failurePct: pct(dead + other, urls.length),
      examples: failing
        .slice(0, EXAMPLES_PER_HOST)
        .map(e => `${e.url.slice(0, 300)} (${e.reason})`),
    });
  });
  hosts.sort((a, b) => a.host.localeCompare(b.host));

  const sampledMasters = takeEvenly(
    [...source.masters].sort((a, b) => a.slug.localeCompare(b.slug)),
    args.masterSample
  );
  let blank = 0;
  let unknown = 0;
  let checked = 0;
  const blankSlugs: string[] = [];
  const ignored = new Set(args.ignoreHosts);
  const masterBudget = args.perHost + args.masterPerHost;
  await pool(sampledMasters, args.hostConcurrency, async m => {
    const pictures = [...new Set(m.pictures.filter(u => hostOf(u) !== null))].slice(
      0,
      MASTER_PICTURES_PROBED
    );
    let working = false;
    let proven = true;
    for (const url of pictures) {
      const v = await cache.getWithin(url, masterBudget);
      if (v?.kind === 'ok') {
        working = true;
        break;
      }
      // Only a dead answer from a host that is not ignored proves a picture broken.
      if (v?.kind !== 'dead' || ignored.has(hostOf(url) ?? '')) proven = false;
    }
    if (working) checked += 1;
    else if (proven) {
      checked += 1;
      blank += 1;
      blankSlugs.push(m.slug);
    } else unknown += 1;
  });
  blankSlugs.sort();
  return {
    hosts,
    masters: {
      sampled: sampledMasters.length,
      checked,
      blank,
      unknown,
      blankPct: pct(blank, checked),
      examples: blankSlugs.slice(0, 10),
    },
    skippedUrls: urlPool.skipped,
    probed: cache.probed,
  };
}

/** The exit code of a report: 2 when a host that counts, or the master share, is above its threshold. */
export function evaluate(
  report: HealthReport,
  args: HealthArgs
): { code: number; reasons: string[] } {
  const reasons: string[] = [];
  if (report.hosts.length === 0 && report.masters.sampled === 0) {
    return {
      code: EXIT_ERROR,
      reasons: [
        'no stored image URLs were read (wrong key, empty scope or RLS?), nothing was checked',
      ],
    };
  }
  const ignored = new Set(args.ignoreHosts);
  for (const h of report.hosts) {
    if (ignored.has(h.host) || h.sampled < args.minSample) continue;
    if (h.failurePct > args.maxFailurePct) {
      reasons.push(
        `${h.host}: ${h.failurePct}% of ${h.sampled} sampled URLs fail (${h.dead} dead, ${h.other} other), limit ${args.maxFailurePct}%`
      );
    }
  }
  if (report.masters.checked > 0 && report.masters.blankPct > args.maxBlankMasterPct) {
    reasons.push(
      `${report.masters.blankPct}% of ${report.masters.checked} checked published masters have no working picture, limit ${args.maxBlankMasterPct}%`
    );
  }
  return { code: reasons.length > 0 ? EXIT_UNHEALTHY : EXIT_OK, reasons };
}

/* -------------------------------------------------------------------------- */
/* Reading                                                                     */
/* -------------------------------------------------------------------------- */

async function readAll(
  supabase: unknown,
  table: 'master_products' | 'items' | 'products',
  columns: string,
  filters: ReadonlyArray<readonly [string, string]>
): Promise<unknown[]> {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (let from = 0; ; from += PAGE_SIZE) {
    let q: unknown = callClientMethod(callClientMethod(supabase, 'from', table), 'select', columns);
    for (const [c, v] of filters) q = callClientMethod(q, 'eq', c, v);
    q = callClientMethod(q, 'order', 'id');
    q = callClientMethod(q, 'range', from, from + PAGE_SIZE - 1);
    const { data, errorMessage } = readSupabaseResponse(await awaitQueryResult(q));
    if (errorMessage !== null) throw new Error(`Failed to read ${table}: ${errorMessage}`);
    const rows = denseArrayElements(data, PAGE_SIZE);
    for (const raw of rows) {
      const id = readOwnString(raw, 'id');
      if (id === null || seen.has(id)) continue;
      seen.add(id);
      out.push(raw);
    }
    if (out.length > MAX_ROWS) throw new Error(`${table} has more than ${MAX_ROWS} rows`);
    if (rows.length < PAGE_SIZE) return out;
  }
}

function picturesOf(row: unknown, withThumbnail: boolean): string[] {
  const urls: string[] = [];
  const thumb = withThumbnail ? ownProp(row, 'thumbnail') : null;
  if (typeof thumb === 'string' && thumb.length > 0) urls.push(thumb);
  for (const u of denseArrayElements(ownProp(row, 'images'))) {
    if (typeof u === 'string' && u.length > 0) urls.push(u);
  }
  return urls;
}

/** Reads the stored pictures. Selects only. */
export async function readPictureSource(supabase: RateSupabaseClient): Promise<PictureSource> {
  const masterRows = await readAll(supabase, 'master_products', 'id, slug, thumbnail, images', [
    ['status', 'published'],
    ['entity_type', 'product'],
  ]);
  const itemRows = await readAll(supabase, 'items', 'id, thumbnail, images', []);
  const listingRows = await readAll(supabase, 'products', 'id, images', []);
  const urls: string[] = [];
  const masters: Array<{ slug: string; pictures: string[] }> = [];
  for (const m of masterRows) {
    const pictures = picturesOf(m, true);
    urls.push(...pictures);
    masters.push({ slug: readOwnString(m, 'slug') ?? readOwnString(m, 'id') ?? '?', pictures });
  }
  for (const i of itemRows) urls.push(...picturesOf(i, true));
  for (const p of listingRows) urls.push(...picturesOf(p, false));
  return { urls, masters };
}

/* -------------------------------------------------------------------------- */
/* Run                                                                         */
/* -------------------------------------------------------------------------- */

export interface HealthResult {
  readonly report: HealthReport;
  readonly code: number;
  readonly reasons: string[];
}

export async function imageHealthReportWith(
  supabase: RateSupabaseClient,
  args: HealthArgs = DEFAULT_ARGS,
  probe: ImageProbe = url => probeImageUrlDetailed(url)
): Promise<HealthResult> {
  if (typeof probe !== 'function')
    throw new Error('imageHealthReportWith requires a probe function');
  const source = await readPictureSource(supabase);
  const report = await buildReport(source, args, probe);
  const { code, reasons } = evaluate(report, args);
  for (const h of report.hosts) {
    const line = `${h.host}: sampled ${h.sampled} of ${h.stored}, ok ${h.ok}, dead ${h.dead}, other ${h.other}, failing ${h.failurePct}%`;
    const failing = h.failurePct > args.maxFailurePct && h.sampled >= args.minSample;
    if (failing && !args.ignoreHosts.includes(h.host)) logger.warn('image.health.host', line);
    else logger.info('image.health.host', line);
    // A line of its own: the host line and the alert keep their exact shape for the parsers in
    // Rate Services, which anchor on the end of those lines (DOS/Rate#3599).
    const counts = formatStatuses(h.statuses);
    if (counts !== '') logger.info('image.health.statuses', `${h.host}:${counts}`);
    for (const e of h.examples) {
      logger.info('image.health.example', `${h.host}: ${e}`);
    }
  }
  logger.info(
    'image.health.masters',
    `${report.masters.blank} of ${report.masters.checked} checked published masters have no working picture (${report.masters.blankPct}%), ${report.masters.unknown} unknown, ${report.masters.sampled} sampled${report.masters.examples.length > 0 ? `: ${report.masters.examples.join(', ')}` : ''}`
  );
  for (const r of reasons) logger.warn('image.health.alert', r);
  logger.info(
    'image.health.summary',
    `${code === EXIT_OK ? 'healthy' : code === EXIT_ERROR ? 'NOTHING CHECKED' : 'UNHEALTHY'}: ${report.hosts.length} host(s), ${report.probed} URL(s) probed, ${reasons.length} alert(s)`,
    {
      code,
      reasons,
      thresholds: { maxFailurePct: args.maxFailurePct, maxBlankMasterPct: args.maxBlankMasterPct },
      report,
    }
  );
  return { report, code, reasons };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env
): Promise<RateSupabaseClient> {
  const rawUrl =
    readEnvString(env, 'SUPABASE_URL') || readEnvString(env, 'NEXT_PUBLIC_SUPABASE_URL');
  const key = (
    readEnvString(env, 'SUPABASE_SECRET_KEY') ||
    readEnvString(env, 'SUPABASE_KEY') ||
    readEnvString(env, 'SUPABASE_PUBLISHABLE_KEY')
  ).trim();
  if (!rawUrl.trim() || !key || /\p{Cc}/u.test(key)) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url, host } = resolveBackfillSupabaseTarget(rawUrl);
  logger.info('image.health.target', `Database host: ${host}`);
  const { createClient } = await import('@supabase/supabase-js');
  return scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
}

const entryArg =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Object.prototype.hasOwnProperty.call(process.argv, 1)
    ? process.argv[1]
    : undefined;
const isDirectExecution =
  typeof entryArg === 'string' &&
  entryArg.length > 0 &&
  import.meta.url === pathToFileURL(entryArg).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const rawArgv =
      typeof process !== 'undefined' && Array.isArray(process.argv) ? process.argv : [];
    const args = parseHealthArgs(rawArgv.slice(2));
    const { code } = await imageHealthReportWith(
      await createRateSupabaseClientFromEnv(process.env),
      args
    );
    process.exit(code);
  })().catch((err: unknown) => {
    logger.error(
      'image.health.fatal',
      `Image health report failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(EXIT_ERROR);
  });
}
