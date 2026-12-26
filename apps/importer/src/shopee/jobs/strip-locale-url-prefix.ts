/**
 * Strips the locale prefix from own-site URLs stored in two tables (DOS/Rate#3114, tooling for
 * DOS/Rate#2392). rate.vn keeps one URL per page and the locale in a cookie, so a stored
 * `https://rate.vn/vi/chains/starbucks` should read `https://rate.vn/chains/starbucks`. Rate
 * Services runs no ad-hoc SQL; every Production write goes through a guarded job like this one.
 *
 * What it reads: `expert_citations.source_url` (unique) and `item_relations.source_url`. A row
 * is affected only when its URL starts with `http://` or `https://`, then exactly the host
 * `rate.vn` or `www.rate.vn`, then a leading path segment that is `/vi`, `/en` or `/cs`
 * (lower case, ending at `/`, `?`, `#` or the end). Only that one segment goes: `/vi/x?y#z`
 * becomes `/x?y#z`, `/cs#z` becomes `/#z`, scheme, host, query and fragment stay as they are.
 * Any other host (`rate.vn.example.com`, `rate.vn@host`, another site) and any other path is
 * never read as affected and never written.
 *
 * - Dry run is the default: one line per affected row (table, id, column, old, new) and a total.
 *   A row whose new URL would break the table's unique key (an `expert_citations` row whose new
 *   `source_url` another row already holds, or that another planned row also produces) is
 *   BLOCKED with the reason and never written.
 * - `--apply --expect <n>`: n is the number of rows the plan changes; the job stops before any
 *   write unless it matches and nothing is blocked. Every update repeats `id` and the old URL as
 *   conditions, so a row that changed since the read is skipped and reported (never overwritten);
 *   the run then fails after the other rows with the skipped ids listed.
 * - Before the first write a JSON snapshot (`strip-locale-url-prefix-<timestamp>.json` in
 *   `--snapshot-dir`, default `purge-backup`, never overwritten, read back and compared) holds
 *   every planned row with its old and new URL. When it cannot be written and verified nothing
 *   is changed.
 * - `--revert <snapshot>` prints the reverse plan (nothing written). `--revert <snapshot> --apply
 *   --expect <n>` restores the old URLs, each row only while it still holds the new URL, with the
 *   same unique-key check. A snapshot whose new URL is not exactly the old URL with its prefix
 *   stripped is refused, so an edited snapshot cannot write an arbitrary URL.
 *
 * It writes one column of one row per statement (the URL column), nothing else, and creates or
 * deletes no row. Database triggers still run on that update: updated_at moves, and
 * expert_citations_before_write re-checks item_id against the master product (an inconsistent
 * row raises and the run stops, reporting how far it got).
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts --apply --expect <n> [--plan-hash <sha256-hex>] [--snapshot-dir <dir>]
 *   ... --only <table:id,...>   Plans only these rows (the dry run prints the list to paste); a row that does not exist fails. Not with --revert.
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts --revert <snapshot.json>
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts --revert <snapshot.json> --apply --expect <n> [--plan-hash <sha256-hex>]
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import { assertOnlyKnown, normalizeOnlyList, onlyHint, parseOnlyList } from '../only-filter.js';
import { assertPlanHashMatch, computePlanHash, parsePlanHash } from '../plan-hash.js';
import type { RateSupabaseClient } from '../types.js';
import {
  DEFAULT_SNAPSHOT_DIR,
  createRateSupabaseClientFromEnv,
  describeDbError,
} from './rekey-previous-slugs.js';

const logger = createImporterLogger('StripLocaleUrlPrefixJob');
const MAX_CLI_ARG_LENGTH = 65_536;
const PAGE_SIZE = 500;
/** Rows read per table; more than this and the job stops instead of planning on a partial read. */
const MAX_ROWS_PER_TABLE = 20_000;
/** Hard upper bound on PostgREST pages per table (MAX_ROWS_PER_TABLE plus a terminating page). */
export const MAX_STRIP_PAGES = Math.ceil(MAX_ROWS_PER_TABLE / PAGE_SIZE) + 1;
const MAX_SNAPSHOT_ROWS = 5_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The columns the job may read and write: an allow list, never taken from input. */
export const URL_TARGETS = [
  { table: 'expert_citations', column: 'source_url', uniqueUrl: true },
  { table: 'item_relations', column: 'source_url', uniqueUrl: false },
] as const;
export type UrlTarget = (typeof URL_TARGETS)[number];
export type UrlTable = UrlTarget['table'];

/* ------------------------------------------------------------------------------------------ */
/* The URL rule                                                                               */
/* ------------------------------------------------------------------------------------------ */

const OWN_URL = /^(https?:\/\/(?:www\.)?rate\.vn)\/([a-z]{2})(?=[/?#]|$)([\s\S]*)$/i;
const LOCALES: ReadonlySet<string> = new Set(['vi', 'en', 'cs']);

/**
 * The URL without its leading locale segment, or null when it is not an own-site URL with one.
 * The host is matched in full (`rate.vn.evil.com` and `rate.vn@evil.com` never match: a `/` must
 * follow the host) and the locale must be exactly `vi`, `en` or `cs`.
 */
export function stripLocalePrefix(url: string): string | null {
  const match = OWN_URL.exec(url);
  if (!match || !LOCALES.has(match[2]!)) return null;
  const rest = match[3]!;
  return `${match[1]}${rest.startsWith('/') ? rest : `/${rest}`}`;
}

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface StripArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly planHash?: string;
  /**
   * Plans only these rows, each named `<table>:<id>` (`expert_citations:…`, `item_relations:…`)
   * exactly as the dry run printed them; these rows carry no model_key. Not with `--revert`.
   */
  readonly only?: readonly string[];
  readonly snapshotDir?: string;
  readonly revert?: string;
}

export function parseStripArgs(argv: readonly string[]): StripArgs {
  let apply = false;
  const values = new Map<string, string>();
  const valued = new Set(['--expect', '--plan-hash', '--snapshot-dir', '--revert', '--only']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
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
  const expectRaw = values.get('--expect');
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw.trim()) || !Number.isSafeInteger(Number(expectRaw))) {
      throw new Error(`--expect needs a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = Number(expectRaw);
  }
  const planHashRaw = values.get('--plan-hash');
  const planHash = planHashRaw === undefined ? undefined : parsePlanHash(planHashRaw);
  if (apply && expect === undefined) throw new Error('--apply needs --expect <rows>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  if (!apply && planHash !== undefined) throw new Error('--plan-hash only goes with --apply');
  const snapshotDir = values.get('--snapshot-dir');
  const revert = values.get('--revert');
  const onlyRaw = values.get('--only');
  if (onlyRaw !== undefined && revert !== undefined) {
    throw new Error('--only and --revert cannot be used together');
  }
  const only =
    onlyRaw === undefined ? undefined : parseOnlyList(onlyRaw, 'row keys (<table>:<id>)');
  if (revert !== undefined && snapshotDir !== undefined) {
    throw new Error('--revert reads a snapshot: it takes no --snapshot-dir');
  }
  if (!apply && snapshotDir !== undefined) throw new Error('--snapshot-dir only goes with --apply');
  return {
    apply,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(planHash !== undefined ? { planHash } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    ...(revert !== undefined ? { revert } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Store                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface UrlRow {
  readonly table: UrlTable;
  readonly id: string;
  readonly url: string;
}

export interface StripStore {
  /** Every row of the table whose URL mentions rate.vn, by id; more than the cap throws. */
  listCandidateRows(target: UrlTarget): Promise<UrlRow[]>;
  /** The id of a row of the table whose URL is exactly `url`, or null. */
  findIdByUrl(target: UrlTarget, url: string): Promise<string | null>;
  /** The current URL of one row, or null when the row does not exist or has no URL. */
  readUrl(target: UrlTarget, id: string): Promise<string | null>;
  /** Sets the URL while the row still holds `oldUrl`; true when exactly that row changed. */
  updateUrl(target: UrlTarget, id: string, oldUrl: string, newUrl: string): Promise<boolean>;
}

const TARGET_BY_TABLE: ReadonlyMap<string, UrlTarget> = new Map(URL_TARGETS.map(t => [t.table, t]));

/* ------------------------------------------------------------------------------------------ */
/* Plan                                                                                       */
/* ------------------------------------------------------------------------------------------ */

export interface StripRowPlan {
  readonly table: UrlTable;
  readonly column: string;
  readonly id: string;
  readonly oldUrl: string;
  readonly newUrl: string;
  readonly blocked?: string;
}

export interface StripPlan {
  readonly rows: readonly StripRowPlan[];
  readonly changes: readonly StripRowPlan[];
  readonly blocked: readonly StripRowPlan[];
}

/** The name a row goes by in `--only`. */
export const rowKey = (table: string, id: string): string => `${table}:${id}`;

export async function planStrip(store: StripStore, only?: readonly string[]): Promise<StripPlan> {
  const rows: StripRowPlan[] = [];
  const onlySet = only === undefined ? undefined : new Set(only);
  const seen = new Set<string>();
  for (const target of URL_TARGETS) {
    const candidates = await store.listCandidateRows(target);
    for (const row of candidates) seen.add(rowKey(target.table, row.id));
    const mine: StripRowPlan[] = [];
    for (const row of candidates) {
      const newUrl = stripLocalePrefix(row.url);
      if (newUrl === null) continue;
      mine.push({
        table: target.table,
        column: target.column,
        id: row.id,
        oldUrl: row.url,
        newUrl,
      });
    }
    // A unique URL column: the new URL must be free, and no two planned rows may produce it.
    const producedBy = new Map<string, number>();
    for (const row of mine) producedBy.set(row.newUrl, (producedBy.get(row.newUrl) ?? 0) + 1);
    for (const row of mine) {
      // Pinned run: rows outside the approved set are not planned. The collision count above
      // still sees every affected row, so a pinned row that clashes with an unpinned one blocks.
      if (onlySet !== undefined && !onlySet.has(rowKey(target.table, row.id))) continue;
      let blocked: string | undefined;
      if (target.uniqueUrl) {
        if ((producedBy.get(row.newUrl) ?? 0) > 1) {
          blocked = `another planned row of ${target.table} produces the same new URL`;
        } else {
          const holder = await store.findIdByUrl(target, row.newUrl);
          if (holder !== null && holder !== row.id) {
            blocked = `${target.table}.${target.column} is unique and row ${holder} already holds the new URL`;
          }
        }
      }
      rows.push(blocked ? { ...row, blocked } : row);
    }
  }
  if (only !== undefined) assertOnlyKnown(only, seen, 'row of expert_citations or item_relations');
  return {
    rows,
    changes: rows.filter(r => !r.blocked),
    blocked: rows.filter(r => r.blocked),
  };
}

function printable(value: string): string {
  return JSON.stringify(value);
}

export function stripPlanHash(plan: StripPlan): string {
  return computePlanHash(
    'strip-locale-url-prefix:apply',
    plan.changes.map(r => ({
      id: rowKey(r.table, r.id),
      action: `strip:${r.column}`,
      value: { oldUrl: r.oldUrl, newUrl: r.newUrl },
    }))
  );
}

export function formatStripPlan(plan: StripPlan): string {
  const lines = [`${plan.rows.length} own-site URL row(s) carry a locale prefix:`];
  for (const r of plan.rows) {
    lines.push(
      `${r.blocked ? 'BLOCKED' : 'strip  '} ${r.table} ${r.id} ${r.column}: ${printable(r.oldUrl)} -> ${printable(r.newUrl)}${r.blocked ? ` (${r.blocked})` : ''}`
    );
  }
  const perTable = URL_TARGETS.map(
    t => `${t.table}: ${plan.rows.filter(r => r.table === t.table).length}`
  ).join(', ');
  lines.push(
    `total: ${plan.changes.length} to change, ${plan.blocked.length} blocked (${perTable})`
  );
  lines.push(`plan_hash=${stripPlanHash(plan)}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Snapshot                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface StripSnapshotRow {
  readonly table: UrlTable;
  readonly column: string;
  readonly id: string;
  readonly old_url: string;
  readonly new_url: string;
}

export interface StripSnapshot {
  readonly kind: 'strip-locale-url-prefix';
  readonly createdAt: string;
  readonly rows: readonly StripSnapshotRow[];
}

export function buildStripSnapshot(plan: StripPlan, now: Date = new Date()): StripSnapshot {
  return {
    kind: 'strip-locale-url-prefix',
    createdAt: now.toISOString(),
    rows: plan.changes.map(r => ({
      table: r.table,
      column: r.column,
      id: r.id,
      old_url: r.oldUrl,
      new_url: r.newUrl,
    })),
  };
}

export type StripSnapshotWriter = (snapshot: StripSnapshot) => Promise<string>;

export function createStripSnapshotWriter(dir: string = DEFAULT_SNAPSHOT_DIR): StripSnapshotWriter {
  return async snapshot => {
    const file = path.resolve(
      dir,
      `strip-locale-url-prefix-${snapshot.createdAt.replace(/[:.]/g, '-')}.json`
    );
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text, { flag: 'wx', encoding: 'utf8' });
    const back = await readFile(file, 'utf8');
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

/** Validates a snapshot read from disk; throws on anything that is not exactly what the job wrote. */
export function parseStripSnapshot(raw: unknown): StripSnapshot {
  const fail = (why: string): never => {
    throw new Error(`not a strip-locale-url-prefix snapshot: ${why}`);
  };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('not an object');
  const rec = raw as Record<string, unknown>;
  if (rec.kind !== 'strip-locale-url-prefix') return fail('wrong kind');
  if (typeof rec.createdAt !== 'string' || Number.isNaN(Date.parse(rec.createdAt))) {
    return fail('bad createdAt');
  }
  if (!Array.isArray(rec.rows)) return fail('rows is not a list');
  if (rec.rows.length > MAX_SNAPSHOT_ROWS) return fail('too many rows');
  const seen = new Set<string>();
  const rows: StripSnapshotRow[] = rec.rows.map((item: unknown, i: number) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return fail(`row ${i} is not an object`);
    }
    const r = item as Record<string, unknown>;
    const target = typeof r.table === 'string' ? TARGET_BY_TABLE.get(r.table) : undefined;
    if (!target) return fail(`row ${i} names a table the job does not write`);
    if (r.column !== target.column) return fail(`row ${i} names a column the job does not write`);
    if (typeof r.id !== 'string' || !UUID_PATTERN.test(r.id)) return fail(`row ${i} has a bad id`);
    if (typeof r.old_url !== 'string' || typeof r.new_url !== 'string') {
      return fail(`row ${i} has a non-text URL`);
    }
    // The new URL must be exactly the old one without its locale segment: an edited snapshot
    // cannot make a revert (or anything) write another URL.
    if (stripLocalePrefix(r.old_url) !== r.new_url) {
      return fail(`row ${i} new_url is not old_url without its locale prefix`);
    }
    const id = r.id.toLowerCase();
    const key = `${target.table}:${id}`;
    if (seen.has(key)) return fail(`row ${i} repeats ${key}`);
    seen.add(key);
    return {
      table: target.table,
      column: target.column,
      id,
      old_url: r.old_url,
      new_url: r.new_url,
    };
  });
  return { kind: 'strip-locale-url-prefix', createdAt: rec.createdAt, rows };
}

/* ------------------------------------------------------------------------------------------ */
/* Run                                                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface StripDeps {
  readonly writeSnapshot?: StripSnapshotWriter;
  /** Told the plan and the snapshot path before the first write. */
  readonly announce?: (line: string) => void;
}

export interface StripResult {
  readonly dryRun: boolean;
  readonly plan: StripPlan;
  readonly written: number;
  readonly snapshotPath?: string;
}

export async function runStrip(
  store: StripStore,
  args: StripArgs,
  deps: StripDeps = {}
): Promise<StripResult> {
  if (args.planHash !== undefined) parsePlanHash(args.planHash);
  const plan = await planStrip(store, normalizeOnlyList(args.only, 'row keys (<table>:<id>)'));
  if (!args.apply) return { dryRun: true, plan, written: 0 };
  if (args.expect === undefined) {
    throw new Error('apply needs expect (the number of rows the plan changes): nothing written');
  }
  deps.announce?.(formatStripPlan(plan));
  if (args.expect !== plan.changes.length) {
    throw new Error(
      `--expect ${args.expect} does not match the plan (${plan.changes.length} row(s)): nothing written`
    );
  }
  assertPlanHashMatch(args.planHash, stripPlanHash(plan));
  if (plan.blocked.length > 0) {
    throw new Error(
      `${plan.blocked.length} row(s) blocked, nothing written: ${plan.blocked
        .map(b => `${b.table} ${b.id} (${b.blocked})`)
        .join('; ')}`
    );
  }
  if (plan.changes.length > MAX_SNAPSHOT_ROWS) {
    throw new Error(
      `${plan.changes.length} rows exceed the ${MAX_SNAPSHOT_ROWS} a snapshot can hold (revert would refuse it): nothing written`
    );
  }
  let snapshotPath: string | undefined;
  if (plan.changes.length > 0) {
    if (!deps.writeSnapshot) throw new Error('apply needs a snapshot writer: nothing written');
    try {
      snapshotPath = await deps.writeSnapshot(buildStripSnapshot(plan));
    } catch (err) {
      throw new Error(
        `snapshot could not be written, nothing changed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    logger.info('strip.snapshot', `snapshot written: ${snapshotPath}`);
    deps.announce?.(`snapshot: ${snapshotPath}`);
  }
  let written = 0;
  const changedSince: string[] = [];
  let failure: Error | undefined;
  for (const row of plan.changes) {
    const target = TARGET_BY_TABLE.get(row.table)!;
    try {
      if (await store.updateUrl(target, row.id, row.oldUrl, row.newUrl)) {
        written += 1;
      } else {
        changedSince.push(`${row.table} ${row.id}`);
      }
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
      break;
    }
  }
  const problems = [
    ...(failure ? [`${failure.message}`] : []),
    ...(changedSince.length > 0
      ? [
          `${changedSince.length} row(s) changed after the plan and were skipped: ${changedSince.join(', ')}`,
        ]
      : []),
  ];
  if (problems.length > 0) {
    throw new Error(
      `${problems.join(' | ')} (changed so far: ${written}; snapshot ${snapshotPath ?? 'none'}; re-run to re-plan)`
    );
  }
  logger.info('strip.applied', `${written} row(s) stripped`);
  return { dryRun: false, plan, written, ...(snapshotPath ? { snapshotPath } : {}) };
}

/* ------------------------------------------------------------------------------------------ */
/* Revert                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export type RevertVerdict = 'revert' | 'skipped' | 'blocked';

export interface RevertRowPlan {
  readonly row: StripSnapshotRow;
  readonly verdict: RevertVerdict;
  readonly reason?: string;
}

export interface RevertPlan {
  readonly rows: readonly RevertRowPlan[];
  readonly reverts: readonly RevertRowPlan[];
}

/** What a revert would do now: a row goes back only while it still holds the new URL. */
export async function planRevert(store: StripStore, snapshot: StripSnapshot): Promise<RevertPlan> {
  const rows: RevertRowPlan[] = [];
  for (const row of snapshot.rows) {
    const target = TARGET_BY_TABLE.get(row.table)!;
    const current = await store.readUrl(target, row.id);
    if (current === null) {
      rows.push({ row, verdict: 'skipped', reason: 'the row no longer exists' });
    } else if (current === row.old_url) {
      rows.push({ row, verdict: 'skipped', reason: 'already holds the old URL' });
    } else if (current !== row.new_url) {
      rows.push({ row, verdict: 'skipped', reason: 'the URL changed since the strip' });
    } else if (target.uniqueUrl) {
      const holder = await store.findIdByUrl(target, row.old_url);
      rows.push(
        holder !== null && holder !== row.id
          ? {
              row,
              verdict: 'blocked',
              reason: `${target.table}.${target.column} is unique and row ${holder} holds the old URL`,
            }
          : { row, verdict: 'revert' }
      );
    } else {
      rows.push({ row, verdict: 'revert' });
    }
  }
  return { rows, reverts: rows.filter(r => r.verdict === 'revert') };
}

export function stripRevertPlanHash(plan: RevertPlan): string {
  return computePlanHash(
    'strip-locale-url-prefix:revert',
    plan.reverts.map(r => ({
      id: rowKey(r.row.table, r.row.id),
      action: `revert:${r.row.column}`,
      value: { oldUrl: r.row.new_url, newUrl: r.row.old_url },
    }))
  );
}

export function formatRevertPlan(plan: RevertPlan): string {
  const lines = [`revert plan for ${plan.rows.length} row(s):`];
  for (const r of plan.rows) {
    lines.push(
      `${r.verdict.padEnd(7)} ${r.row.table} ${r.row.id} ${r.row.column}: ${printable(r.row.new_url)} -> ${printable(r.row.old_url)}${r.reason ? ` (${r.reason})` : ''}`
    );
  }
  lines.push(`total: ${plan.reverts.length} to restore`);
  lines.push(`plan_hash=${stripRevertPlanHash(plan)}`);
  return lines.join('\n');
}

export async function runRevert(
  store: StripStore,
  snapshot: StripSnapshot,
  args: StripArgs,
  deps: Pick<StripDeps, 'announce'> = {}
): Promise<{ dryRun: boolean; plan: RevertPlan; written: number }> {
  if (args.planHash !== undefined) parsePlanHash(args.planHash);
  const plan = await planRevert(store, snapshot);
  if (!args.apply) return { dryRun: true, plan, written: 0 };
  if (args.expect === undefined) {
    throw new Error('revert apply needs expect (the number of rows to restore): nothing written');
  }
  deps.announce?.(formatRevertPlan(plan));
  if (args.expect !== plan.reverts.length) {
    throw new Error(
      `--expect ${args.expect} does not match the revert plan (${plan.reverts.length} row(s)): nothing written`
    );
  }
  assertPlanHashMatch(args.planHash, stripRevertPlanHash(plan));
  const blocked = plan.rows.filter(r => r.verdict === 'blocked');
  if (blocked.length > 0) {
    throw new Error(
      `${blocked.length} row(s) blocked, nothing written: ${blocked
        .map(b => `${b.row.table} ${b.row.id} (${b.reason})`)
        .join('; ')}`
    );
  }
  let written = 0;
  const changedSince: string[] = [];
  let failure: Error | undefined;
  for (const { row } of plan.reverts) {
    const target = TARGET_BY_TABLE.get(row.table)!;
    try {
      if (await store.updateUrl(target, row.id, row.new_url, row.old_url)) {
        written += 1;
      } else {
        changedSince.push(`${row.table} ${row.id}`);
      }
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
      break;
    }
  }
  const problems = [
    ...(failure ? [failure.message] : []),
    ...(changedSince.length > 0
      ? [
          `${changedSince.length} row(s) changed after the plan and were skipped: ${changedSince.join(', ')}`,
        ]
      : []),
  ];
  if (problems.length > 0) {
    throw new Error(`${problems.join(' | ')} (restored so far: ${written}; re-run to re-plan)`);
  }
  logger.info('strip.reverted', `${written} row(s) restored`);
  return { dryRun: false, plan, written };
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

const OWN_PROP_THREW = Symbol('strip-locale-own-prop-threw');

function safeIsArray(value: unknown): value is unknown[] {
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
    if (proto !== Object.prototype && proto !== null) {
      return false;
    }
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function readOwnPropStrict(record: object, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function snapshotPlainRow(row: Record<string, unknown>): Record<string, unknown> | null {
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(row);
  } catch {
    return null;
  }
  const copy = Object.create(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const value = readOwnPropStrict(row, key);
    if (value === OWN_PROP_THREW) {
      return null;
    }
    copy[key] = value;
  }
  return copy;
}

function formatStripDbError(rawError: unknown): string {
  if (rawError === OWN_PROP_THREW) {
    return 'PostgREST response error getter threw';
  }
  if (typeof rawError === 'string') {
    const clean = rawError
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return clean || 'no error detail returned by the API';
  }
  if (typeof rawError === 'object' && rawError !== null && !safeIsArray(rawError)) {
    try {
      const described = describeDbError(rawError as Parameters<typeof describeDbError>[0]);
      if (described !== 'no error detail returned by the API') {
        return described;
      }
      if (rawError instanceof Error && typeof rawError.message === 'string') {
        const clean = rawError.message
          .replace(/\p{Cc}+/gu, ' ')
          .trim()
          .slice(0, 500);
        if (clean) return clean;
      }
      return described;
    } catch {
      return 'no error detail returned by the API';
    }
  }
  return 'no error detail returned by the API';
}

type StripPostgrestStatusResult =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validateStripPostgrestStatus(
  envelope: Record<string, unknown>
): StripPostgrestStatusResult {
  const hasStatus = hasOwnStrict(envelope, 'status');
  if (hasStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) return { ok: true, status: undefined };
  const status = readOwnPropStrict(envelope, 'status');
  if (status === undefined) return { ok: true, status: undefined };
  if (status === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (typeof status !== 'number' || !Number.isInteger(status) || Object.is(status, -0)) {
    const described = Object.is(status, -0)
      ? '-0'
      : typeof status === 'number'
        ? String(status)
        : typeof status;
    return { ok: false, problem: `PostgREST returned invalid HTTP status (${described})` };
  }
  if (status === 0 || status < 200 || status === 204 || status === 205 || status >= 300) {
    return { ok: false, problem: `PostgREST returned HTTP status ${status}` };
  }
  return { ok: true, status };
}

function validateStripPostgrestEnvelope(
  raw: unknown,
  action: string
): { readonly data: unknown; readonly status: number | undefined } {
  if (!isPlainRecord(raw)) {
    throw new Error(`${action}: PostgREST returned a malformed response envelope`);
  }
  const hasData = hasOwnStrict(raw, 'data');
  const hasError = hasOwnStrict(raw, 'error');
  if (hasData === OWN_PROP_THREW || hasError === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST returned an unreadable response envelope`);
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError !== null && rawError !== undefined) {
    throw new Error(`${action}: ${formatStripDbError(rawError)}`);
  }
  const statusResult = validateStripPostgrestStatus(raw);
  if (!statusResult.ok) {
    throw new Error(`${action}: ${statusResult.problem}`);
  }
  if (!hasData && !hasError) {
    throw new Error(`${action}: PostgREST returned an empty response envelope`);
  }
  const data = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (data === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST response data getter threw`);
  }
  if (!hasData || data === undefined) {
    throw new Error(`${action}: PostgREST returned a response without data`);
  }
  return { data, status: statusResult.status };
}

/**
 * Validates a PostgREST array-returning envelope (DOS/Rate#5247): fails closed on non-plain
 * envelopes, throwing getters / revoked proxies, own `__proto__`, missing data/error, non-null
 * errors, invalid/0/1xx/204/205/3xx/4xx/5xx HTTP statuses, non-array or sparse `data`, and
 * malformed/throwing rows.
 */
function readStripPostgrestArray(raw: unknown, action: string): Record<string, unknown>[] {
  const { data } = validateStripPostgrestEnvelope(raw, action);
  if (!safeIsArray(data)) {
    throw new Error(`${action}: PostgREST returned non-array data`);
  }
  let len: unknown;
  try {
    len = data.length;
  } catch {
    throw new Error(`${action}: PostgREST returned unreadable array data`);
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error(`${action}: PostgREST returned unreadable array data`);
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(data, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    if (!present) {
      throw new Error(`${action}: PostgREST returned a malformed row at index ${i}`);
    }
    const row = readOwnPropStrict(data, indexKey);
    if (row === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    if (!isPlainRecord(row)) {
      throw new Error(`${action}: PostgREST returned a malformed row at index ${i}`);
    }
    const safeRow = snapshotPlainRow(row);
    if (!safeRow) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    rows.push(safeRow);
  }
  return rows;
}

function readRequiredId(
  row: Record<string, unknown>,
  field: string,
  action: string,
  index: number
): string {
  const value = readOwnPropStrict(row, field);
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      `${action}: PostgREST returned a malformed row at index ${index} (missing ${field})`
    );
  }
  return value;
}

export function createSupabaseStripStore(supabase: RateSupabaseClient): StripStore {
  return {
    async listCandidateRows(target) {
      const action = `read ${target.table}`;
      const out: UrlRow[] = [];
      const seenIds = new Set<string>();
      let after: string | null = null;
      for (let pageIndex = 0; ; pageIndex += 1) {
        if (pageIndex >= MAX_STRIP_PAGES) {
          throw new Error(
            `${action}: exceeded maximum pagination limit (${MAX_STRIP_PAGES} pages)`
          );
        }
        let query = supabase
          .from(target.table)
          .select(`id, ${target.column}`)
          .ilike(target.column, '%rate.vn%')
          .order('id')
          .limit(PAGE_SIZE);
        if (after !== null) query = query.gt('id', after);
        const raw = await query;
        const page = readStripPostgrestArray(raw, action);
        if (page.length > PAGE_SIZE) {
          throw new Error(
            `${action}: PostgREST returned oversized page (${page.length} rows, max ${PAGE_SIZE})`
          );
        }
        for (let i = 0; i < page.length; i += 1) {
          const row = page[i]!;
          const id = readRequiredId(row, 'id', action, i);
          const url = readOwnPropStrict(row, target.column);
          if (typeof url !== 'string') {
            throw new Error(
              `${action}: PostgREST returned a malformed row at index ${i} (invalid ${target.column})`
            );
          }
          if (after !== null && id <= after) {
            throw new Error(
              `${action}: PostgREST pagination stalled with non-advancing cursor id ${id} (after ${after})`
            );
          }
          if (seenIds.has(id)) {
            throw new Error(
              `${action}: PostgREST returned duplicate row id ${id} on page ${pageIndex}`
            );
          }
          seenIds.add(id);
          out.push({ table: target.table, id, url });
        }
        if (out.length > MAX_ROWS_PER_TABLE) {
          throw new Error(
            `${target.table} has more than ${MAX_ROWS_PER_TABLE} rows mentioning rate.vn: refusing to plan on a partial read`
          );
        }
        if (page.length < PAGE_SIZE) return out;
        const nextAfter = out[out.length - 1]!.id;
        if (after !== null && nextAfter <= after) {
          throw new Error(
            `${action}: PostgREST pagination stalled with non-advancing cursor id ${nextAfter} (after ${after})`
          );
        }
        after = nextAfter;
      }
    },
    async findIdByUrl(target, url) {
      const action = `read ${target.table}`;
      const raw = await supabase.from(target.table).select('id').eq(target.column, url).limit(2);
      const rows = readStripPostgrestArray(raw, action);
      if (rows.length > 1) {
        throw new Error(`${target.table} has more than one row with the URL ${printable(url)}`);
      }
      if (rows.length === 0) {
        return null;
      }
      return readRequiredId(rows[0]!, 'id', action, 0);
    },
    async readUrl(target, id) {
      const action = `read ${target.table}`;
      const raw = await supabase.from(target.table).select(target.column).eq('id', id).limit(1);
      const rows = readStripPostgrestArray(raw, action);
      if (rows.length > 1) {
        throw new Error(`${action}: PostgREST returned ${rows.length} rows for single id ${id}`);
      }
      if (rows.length === 0) {
        return null;
      }
      const row = rows[0]!;
      const hasUrl = hasOwnStrict(row, target.column);
      if (hasUrl === OWN_PROP_THREW || !hasUrl) {
        throw new Error(
          `${action}: PostgREST returned a malformed row at index 0 (missing ${target.column})`
        );
      }
      const url = readOwnPropStrict(row, target.column);
      if (url === null) {
        return null;
      }
      if (typeof url !== 'string') {
        throw new Error(
          `${action}: PostgREST returned a malformed row at index 0 (invalid ${target.column})`
        );
      }
      return url;
    },
    async updateUrl(target, id, oldUrl, newUrl) {
      const action = `update ${target.table} ${id}`;
      const raw = await supabase
        .from(target.table)
        .update({ [target.column]: newUrl })
        .eq('id', id)
        .eq(target.column, oldUrl)
        .select('id');
      const rows = readStripPostgrestArray(raw, action);
      if (rows.length === 0) {
        return false;
      }
      if (rows.length > 1) {
        throw new Error(`${action}: PostgREST updated ${rows.length} rows for single id ${id}`);
      }
      const actualId = readRequiredId(rows[0]!, 'id', action, 0);
      if (actualId !== id) {
        throw new Error(
          `${action}: PostgREST updated unexpected row id ${actualId} (expected ${id})`
        );
      }
      return true;
    },
  };
}

/** The job against the database the environment names. */
export async function stripLocaleUrlPrefix(args: StripArgs): Promise<StripResult> {
  const store = createSupabaseStripStore(await createRateSupabaseClientFromEnv());
  return runStrip(store, args, {
    writeSnapshot: createStripSnapshotWriter(args.snapshotDir ?? DEFAULT_SNAPSHOT_DIR),
    announce: line => process.stdout.write(`${line}\n`),
  });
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
    const args = parseStripArgs(process.argv.slice(2));
    if (args.revert) {
      const snapshot = parseStripSnapshot(JSON.parse(await readFile(args.revert, 'utf8')));
      const store = createSupabaseStripStore(await createRateSupabaseClientFromEnv());
      const result = await runRevert(store, snapshot, args, {
        announce: line => process.stdout.write(`${line}\n`),
      });
      if (result.dryRun) {
        process.stdout.write(
          `${formatRevertPlan(result.plan)}\ndry run: nothing written; to restore: --revert ${args.revert} --apply --expect ${result.plan.reverts.length} --plan-hash ${stripRevertPlanHash(result.plan)}\n`
        );
      } else {
        process.stdout.write(`restored: ${result.written} row(s)\n`);
      }
      return;
    }
    const result = await stripLocaleUrlPrefix(args);
    if (result.dryRun) {
      process.stdout.write(`${formatStripPlan(result.plan)}\n`);
      process.stdout.write(
        result.plan.blocked.length > 0
          ? `dry run: nothing written; ${result.plan.blocked.length} row(s) are blocked: fix them before an apply\n`
          : `dry run: nothing written; to apply: --apply --expect ${result.plan.changes.length} --plan-hash ${stripPlanHash(result.plan)}\n`
      );
      const pin = onlyHint(result.plan.changes.map(c => rowKey(c.table, c.id)));
      if (pin !== null) process.stdout.write(`to pin this plan: ${pin}\n`);
    } else {
      process.stdout.write(`applied: ${result.written} row(s) stripped\n`);
    }
  })().catch((err: unknown) => {
    logger.error(
      'strip.fatal',
      `Strip run failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
