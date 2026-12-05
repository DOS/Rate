/**
 * Replaces dead pictures of published product masters (DOS/Rate#2868).
 *
 * The importer hotlinks marketplace CDN images. A file the CDN drops leaves a published master with
 * a broken thumbnail. This job probes the thumbnail and gallery of every published product master
 * (image-probe.ts). A master with a dead picture keeps its working ones; one with none takes the
 * first working pictures of its other listings. A master with no working picture anywhere is listed:
 * it needs a picture sourced by hand. It writes only `images` and `thumbnail` of `rate.master_products`.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/repair-dead-images.ts                       (dry run: the plan)
 *   pnpm exec tsx src/shopee/jobs/repair-dead-images.ts --apply --expect <n>  (n = masters to change; stops before the first write unless it matches)
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import {
  probeImageUrl,
  planMasterImages,
  type ImageProbe,
  type MasterImagePlan,
} from '../image-probe.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('RepairDeadImagesJob');
const PAGE_SIZE = 1000;
const LISTING_CHUNK = 100;

export interface DeadImageRepairArgs {
  apply: boolean;
  expect?: number;
}

export interface MasterImageRepair {
  id: string;
  slug: string;
  plan: MasterImagePlan;
}

export interface DeadImageRepairResult {
  scanned: number;
  replace: MasterImageRepair[];
  none: MasterImageRepair[];
  written: number;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];

export function parseDeadImageArgs(argv: readonly string[]): DeadImageRepairArgs {
  let apply = false;
  let expectRaw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (arg === '--expect') {
      if (expectRaw !== undefined) throw new Error('--expect is repeated');
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error('--expect needs a value');
      expectRaw = next;
      i++;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw)) {
      throw new Error(`--expect must be a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = Number(expectRaw);
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect');
  return { apply, ...(expect !== undefined ? { expect } : {}) };
}

async function readAll<T>(
  label: string,
  page: (
    from: number,
    to: number
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Failed to read ${label}: ${error.message}`);
    const rows = data ?? [];
    out.push(...rows);
    if (rows.length < PAGE_SIZE) return out;
  }
}

/** Probes every published product master and plans its pictures. Reads only. */
export async function planDeadImageRepairs(
  supabase: RateSupabaseClient,
  probe: ImageProbe
): Promise<{ scanned: number; replace: MasterImageRepair[]; none: MasterImageRepair[] }> {
  const masters = await readAll<Record<string, unknown>>('master_products', (from, to) =>
    supabase
      .from('master_products')
      .select('id, slug, images, thumbnail')
      .eq('status', 'published')
      .eq('entity_type', 'product')
      .order('id')
      .range(from, to)
  );
  const replace: MasterImageRepair[] = [];
  const none: MasterImageRepair[] = [];
  for (const m of masters) {
    const id = String(m.id);
    const state = {
      images: strings(m.images),
      thumbnail: typeof m.thumbnail === 'string' && m.thumbnail ? m.thumbnail : null,
    };
    // A master whose own pictures all work needs no listing lookup: plan with none first.
    let plan = await planMasterImages(state, [], probe);
    if (plan.action === 'none') {
      const listingImages: string[][] = [];
      for (let from = 0; ; from += LISTING_CHUNK) {
        const { data, error } = await supabase
          .from('products')
          .select('images')
          .eq('cluster_id', id)
          .order('last_crawled_at', { ascending: false, nullsFirst: false })
          .range(from, from + LISTING_CHUNK - 1);
        if (error)
          throw new Error(`Failed to read listings of ${String(m.slug)}: ${error.message}`);
        const rows = data ?? [];
        for (const r of rows) listingImages.push(strings((r as Record<string, unknown>).images));
        if (rows.length < LISTING_CHUNK) break;
      }
      plan = await planMasterImages(state, listingImages, probe);
    }
    const repair = { id, slug: String(m.slug), plan };
    if (plan.action === 'replace') replace.push(repair);
    else if (plan.action === 'none') none.push(repair);
  }
  return { scanned: masters.length, replace, none };
}

export async function repairDeadImagesWith(
  supabase: RateSupabaseClient,
  args: DeadImageRepairArgs,
  probe: ImageProbe = url => probeImageUrl(url)
): Promise<DeadImageRepairResult> {
  const { scanned, replace, none } = await planDeadImageRepairs(supabase, probe);
  for (const r of replace) {
    logger.info(
      'images.replace',
      `${r.slug}: ${r.plan.dead.length} dead, thumbnail -> ${String(r.plan.thumbnail)}${r.plan.fromListing ? ' (from another listing)' : ''}`,
      { masterId: r.id }
    );
  }
  for (const r of none) {
    logger.warn(
      'images.none',
      `${r.slug}: no working picture in the gallery or the listings (${r.plan.dead.length} dead): source one by hand`,
      { masterId: r.id }
    );
  }
  const matches = args.expect === undefined ? undefined : replace.length === args.expect;
  logger.info(
    'images.plan',
    `Plan [mode=${args.apply ? 'APPLY' : 'DRY-RUN'}]: ${replace.length} of ${scanned} published master(s) get new pictures, ${none.length} have no working picture${args.expect === undefined ? '' : `, expected ${args.expect}${matches ? '' : ' (MISMATCH)'}`}`,
    { replace: replace.length, none: none.length, scanned, expect: args.expect }
  );
  if (matches === false) {
    throw new Error(
      `--expect ${String(args.expect)} does not match the plan (${replace.length} master(s)): nothing written`
    );
  }
  if (!args.apply) return { scanned, replace, none, written: 0 };

  let written = 0;
  for (const r of replace) {
    const { error } = await supabase
      .from('master_products')
      .update({ images: r.plan.images, thumbnail: r.plan.thumbnail })
      .eq('id', r.id)
      .eq('status', 'published');
    if (error) {
      throw new Error(`Updating ${r.slug} failed: ${error.message} (${written} written before it)`);
    }
    written++;
    logger.info('images.written', `${r.slug}: pictures replaced`, { masterId: r.id });
  }
  return { scanned, replace, none, written };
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
    const args = parseDeadImageArgs(process.argv.slice(2));
    await repairDeadImagesWith(await createRateSupabaseClientFromEnv(), args);
  })().catch((err: unknown) => {
    logger.error(
      'images.fatal',
      `Dead image repair failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
