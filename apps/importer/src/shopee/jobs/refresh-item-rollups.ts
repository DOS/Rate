/**
 * Repairs the price roll-up of published Items (DOS/Rate#2530).
 *
 * `rate.refresh_item_stats` prices an Item from its PUBLISHED variants with a price. A master
 * published before the publish job called that function (publish-masters.ts) left its Item at
 * `min_price = 0`, `max_price = 0`, `price_variant_count = 0`. This job finds every published
 * Item whose stored price roll-up differs from the one its published variants give, and calls
 * `refresh_item_stats` for each. It reads `rate.items` and `rate.master_products` and writes
 * nothing itself: the roll-up is written by the database function, as the ingest does.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/refresh-item-rollups.ts                       (dry run: the count and the Items)
 *   pnpm exec tsx src/shopee/jobs/refresh-item-rollups.ts --apply --expect <n>  (stops before the first write unless n matches)
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('RefreshItemRollupsJob');
const PAGE_SIZE = 1000;

export interface ItemRollupRepairArgs {
  apply: boolean;
  expect?: number;
}

export interface StaleItemRollup {
  id: string;
  slug: string;
  stored: { min: number; max: number; variants: number };
  expected: { min: number; max: number; variants: number };
}

export interface ItemRollupRepairResult {
  scanned: number;
  stale: StaleItemRollup[];
  refreshed: number;
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function parseItemRollupArgs(argv: readonly string[]): ItemRollupRepairArgs {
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

/** The published Items whose price roll-up differs from their published variants'. */
export async function findStaleItemRollups(
  supabase: RateSupabaseClient
): Promise<{ scanned: number; stale: StaleItemRollup[] }> {
  const items = await readAll<Record<string, unknown>>('items', (from, to) =>
    supabase
      .from('items')
      .select('id, slug, min_price, max_price, price_variant_count')
      .eq('status', 'published')
      .order('id')
      .range(from, to)
  );
  const variants = await readAll<Record<string, unknown>>('variants', (from, to) =>
    supabase
      .from('master_products')
      .select('id, item_id, min_price, max_price')
      .eq('status', 'published')
      .gt('min_price', 0)
      .not('item_id', 'is', null)
      .order('id')
      .range(from, to)
  );
  const byItem = new Map<string, { min: number; max: number; variants: number }>();
  for (const v of variants) {
    const itemId = String(v.item_id);
    const min = num(v.min_price);
    const max = num(v.max_price);
    const at = byItem.get(itemId);
    if (!at) byItem.set(itemId, { min, max, variants: 1 });
    else {
      at.min = Math.min(at.min, min);
      at.max = Math.max(at.max, max);
      at.variants++;
    }
  }
  const stale: StaleItemRollup[] = [];
  for (const item of items) {
    const id = String(item.id);
    const expected = byItem.get(id) ?? { min: 0, max: 0, variants: 0 };
    const stored = {
      min: num(item.min_price),
      max: num(item.max_price),
      variants: num(item.price_variant_count),
    };
    if (
      stored.min !== expected.min ||
      stored.max !== expected.max ||
      stored.variants !== expected.variants
    ) {
      stale.push({ id, slug: String(item.slug), stored, expected });
    }
  }
  return { scanned: items.length, stale };
}

export async function repairItemRollupsWith(
  supabase: RateSupabaseClient,
  args: ItemRollupRepairArgs
): Promise<ItemRollupRepairResult> {
  const { scanned, stale } = await findStaleItemRollups(supabase);
  for (const item of stale) {
    logger.info(
      'rollup.stale',
      `${item.slug}: stored ${JSON.stringify(item.stored)}, variants give ${JSON.stringify(item.expected)}`,
      { itemId: item.id }
    );
  }
  const matches = args.expect === undefined ? undefined : stale.length === args.expect;
  logger.info(
    'rollup.plan',
    `Plan [mode=${args.apply ? 'APPLY' : 'DRY-RUN'}]: ${stale.length} of ${scanned} published Item(s) have a stale price roll-up${args.expect === undefined ? '' : `, expected ${args.expect}${matches ? '' : ' (MISMATCH)'}`}`,
    { stale: stale.length, scanned, expect: args.expect }
  );
  if (matches === false) {
    throw new Error(
      `--expect ${String(args.expect)} does not match the plan (${stale.length} stale Item(s)): nothing written`
    );
  }
  if (!args.apply) return { scanned, stale, refreshed: 0 };

  let refreshed = 0;
  for (const item of stale) {
    const { error } = await supabase.rpc('refresh_item_stats', { p_item_id: item.id });
    if (error) {
      throw new Error(
        `refresh_item_stats failed for ${item.slug}: ${error.message} (${refreshed} refreshed before it)`
      );
    }
    refreshed++;
    logger.info('rollup.refreshed', `${item.slug}: refresh_item_stats done`, { itemId: item.id });
  }
  return { scanned, stale, refreshed };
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
    const args = parseItemRollupArgs(process.argv.slice(2));
    await repairItemRollupsWith(await createRateSupabaseClientFromEnv(), args);
  })().catch((err: unknown) => {
    logger.error(
      'rollup.fatal',
      `Item roll-up repair failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
