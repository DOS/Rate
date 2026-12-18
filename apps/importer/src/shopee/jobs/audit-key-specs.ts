/**
 * `audit:key-specs` (DOS/Rate#3675): coverage of the required key specs per category, and the
 * pinned plan that fills what the importer can fill without guessing. Read-only (no write call)
 * and a report, not a gate: findings never change the exit code (0); only a failure to run
 * (missing env, failed read) exits 1. The rule is `REQUIRED_KEY_SPECS_BY_CATEGORY` in
 * `@repo/shared-data/rules`.
 *
 * The plan is `planBackfill` of `backfill-custom-fields` run in memory over the masters that miss
 * a custom-field key, so its count is the count `backfill-custom-fields --only <keys>
 * --include-non-thin --expect <n>` will see. Masters missing a `key_specs` key (the tech
 * categories) are listed as needing a sourced seed: a title does not state a chip or a battery.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/audit-key-specs.ts [--format markdown|json|only]
 * `only` prints the `--only` list of the fillable plan, one comma-separated line.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { REQUIRED_KEY_SPECS_BY_CATEGORY } from '@repo/shared-data/rules';
import {
  buildKeySpecReport,
  formatKeySpecMarkdown,
  type KeySpecMaster,
  type KeySpecReport,
} from '../key-spec-audit.js';
import type { GapListing } from '../custom-field-gap.js';
import { createImporterLogger } from '../logger.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';
import { planBackfill, type MasterRow } from './backfill-custom-fields.js';

const logger = createImporterLogger('AuditKeySpecsJob');

type Row = Record<string, unknown>;

const PAGE_SIZE = 1000;
const MAX_PAGES = 1000;
const ID_CHUNK = 100;

export type OutputFormat = 'markdown' | 'json' | 'only';

export function parseArgs(argv: readonly string[]): { format: OutputFormat } {
  let format: OutputFormat = 'markdown';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = arg.startsWith('--format=') ? arg.slice('--format='.length) : argv[i + 1];
    if (arg === '--format' || arg.startsWith('--format=')) {
      if (value !== 'markdown' && value !== 'json' && value !== 'only') {
        throw new Error(`--format must be markdown, json or only, got ${JSON.stringify(value)}`);
      }
      format = value;
      if (arg === '--format') i += 1;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return { format };
}

const str = (row: Row, key: string): string => {
  const v = row[key];
  return typeof v === 'string' ? v : '';
};

async function readAll(
  label: string,
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>
): Promise<Row[]> {
  const out: Row[] = [];
  for (let p = 0; p < MAX_PAGES; p += 1) {
    const { data, error } = await page(p * PAGE_SIZE, p * PAGE_SIZE + PAGE_SIZE - 1);
    if (error) {
      const message = (error as { message?: unknown }).message;
      throw new Error(
        `Failed to read ${label}: ${typeof message === 'string' ? message : 'error'}`
      );
    }
    const rows = Array.isArray(data) ? (data as Row[]) : [];
    out.push(...rows);
    if (rows.length < PAGE_SIZE) return out;
  }
  throw new Error(`Failed to read ${label}: more than ${MAX_PAGES} pages`);
}

interface ReadMaster extends KeySpecMaster {
  readonly name: string;
  readonly specifications: unknown;
  readonly metadata: unknown;
  readonly updatedAt: string | null;
}

/** Published product masters in the categories that have a rule, with the stores the rule reads. */
export async function readRuleMasters(supabase: RateSupabaseClient): Promise<ReadMaster[]> {
  const cats = await readAll('categories', (from, to) =>
    supabase
      .from('categories')
      .select('id, slug')
      .in('slug', Object.keys(REQUIRED_KEY_SPECS_BY_CATEGORY))
      .order('id')
      .range(from, to)
  );
  const slugById = new Map<string, string>();
  for (const c of cats) {
    const id = str(c, 'id');
    const slug = str(c, 'slug');
    if (id !== '' && slug !== '') slugById.set(id, slug);
  }
  if (slugById.size === 0) return [];
  const rows = await readAll('masters', (from, to) =>
    supabase
      .from('master_products')
      .select(
        'id, model_key, name, brand, category_id, key_specs, specifications, metadata, updated_at'
      )
      .eq('status', 'published')
      .eq('entity_type', 'product')
      .in('category_id', [...slugById.keys()])
      .order('id')
      .range(from, to)
  );
  const out: ReadMaster[] = [];
  for (const r of rows) {
    const id = str(r, 'id');
    const modelKey = str(r, 'model_key');
    const categorySlug = slugById.get(str(r, 'category_id'));
    if (id === '' || modelKey === '' || categorySlug === undefined) continue;
    const specifications = r.specifications;
    const customFields =
      typeof specifications === 'object' &&
      specifications !== null &&
      !Array.isArray(specifications)
        ? (specifications as Row).custom_fields
        : undefined;
    out.push({
      id,
      modelKey,
      name: str(r, 'name'),
      categorySlug,
      brand: str(r, 'brand') || null,
      keySpecs: r.key_specs,
      customFields,
      specifications,
      metadata: r.metadata,
      updatedAt: str(r, 'updated_at') || null,
    });
  }
  return out;
}

/** The listings of the given masters, in the shape the gap planner reads. */
export async function readGapListings(
  supabase: RateSupabaseClient,
  masterIds: readonly string[]
): Promise<Map<string, GapListing[]>> {
  const out = new Map<string, GapListing[]>();
  for (let i = 0; i < masterIds.length; i += ID_CHUNK) {
    const chunk = masterIds.slice(i, i + ID_CHUNK);
    const rows = await readAll('listings', (from, to) =>
      supabase
        .from('products')
        .select('id, cluster_id, title, metadata, attributes')
        .in('cluster_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of rows) {
      const clusterId = str(r, 'cluster_id');
      if (clusterId === '') continue;
      const list = out.get(clusterId) ?? [];
      list.push({
        title: typeof r.title === 'string' ? r.title : null,
        metadata: r.metadata ?? null,
        attributes: r.attributes ?? null,
      });
      out.set(clusterId, list);
    }
  }
  return out;
}

export interface KeySpecAudit {
  readonly report: KeySpecReport;
  /** `--expect` of the pinned plan: what `planBackfill` changes for `report.onlyKeys`. */
  readonly expect: number;
}

export async function runKeySpecAudit(
  supabase: RateSupabaseClient,
  now: Date = new Date()
): Promise<KeySpecAudit> {
  const masters = await readRuleMasters(supabase);
  // First pass: which custom-field masters miss a key at all (the cheap check, no listings;
  // with no plan yet every one of them reads as not fillable, so both lists are candidates).
  const firstPass = buildKeySpecReport({
    generatedAt: now.toISOString(),
    masters,
    plannedAdds: new Map(),
  });
  const candidates = new Set([
    ...firstPass.fillable.map(m => m.modelKey),
    ...firstPass.unfillable.map(m => m.modelKey),
  ]);
  const scoped = masters.filter(m => candidates.has(m.modelKey));
  const listings = await readGapListings(
    supabase,
    scoped.map(m => m.id)
  );
  const rows: MasterRow[] = scoped.map(m => ({
    id: m.id,
    model_key: m.modelKey,
    name: m.name,
    categorySlug: m.categorySlug,
    key_specs: m.keySpecs,
    specifications: m.specifications,
    metadata: m.metadata,
    updatedAt: m.updatedAt,
  }));
  const plan = planBackfill(rows, listings, [...candidates], { includeNonThin: true });
  const plannedAdds = new Map(plan.planned.map(p => [p.modelKey, Object.keys(p.plan.add)]));
  const report = buildKeySpecReport({ generatedAt: now.toISOString(), masters, plannedAdds });
  // The pinned plan is the masters that gain a required key; recount it the way the job will.
  const pinned = planBackfill(rows, listings, [...report.onlyKeys], { includeNonThin: true });
  logger.info(
    'audit_key_specs.done',
    `${report.totalMissing} of ${report.totalMasters} published master(s) miss a required key: ${report.fillable.length} fillable, ${report.unfillable.length} not fillable, ${report.needsSeed.length} need a sourced seed`
  );
  return { report, expect: pinned.planned.length };
}

async function createRateSupabaseClientFromEnv(): Promise<RateSupabaseClient> {
  const rawUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_KEY || '').trim();
  if (!rawUrl.trim() || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  const { url } = resolveBackfillSupabaseTarget(rawUrl);
  const { createClient } = await import('@supabase/supabase-js');
  return scopeSupabaseToRate(createClient(url, key, { auth: { persistSession: false } }));
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const { format } = parseArgs(process.argv.slice(2));
    const { report, expect } = await runKeySpecAudit(await createRateSupabaseClientFromEnv());
    const only = report.onlyKeys.join(',');
    const text =
      format === 'json'
        ? JSON.stringify({ ...report, pinnedPlan: { only, expect } }, null, 2)
        : format === 'only'
          ? only
          : formatKeySpecMarkdown(report);
    process.stdout.write(`${text}\n`);
  })().catch((err: unknown) => {
    logger.error(
      'audit_key_specs.fatal',
      `Key spec audit failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
