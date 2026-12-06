/**
 * Plans the merge of duplicate place masters (DOS/Rate#2533). READ-ONLY: it never writes.
 *
 * One place that the crawl keyed twice (the province resolved differently, `vn` against a real
 * province) is two published masters with the same normalised name and address. This job finds
 * them, picks the survivor (a resolved province first, then the oldest) and prints the
 * `old_key=new_key` pairs for `rekey-previous-slugs.ts`, which does the merge with its own
 * safety: it adds the duplicate's slug to the survivor's `previous_slugs` (the old URL answers
 * 308), moves listings and alerts, archives the duplicate (never deletes) and refreshes stats.
 * Groups that are not provably one place (two resolved provinces, two geohashes, two Overture
 * source ids, coordinates over 50 m apart) are listed as
 * skipped and never paired. Places at different addresses, such as two branches of a chain,
 * never share an identity.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/plan-place-merges.ts
 * then, after review:
 *   pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts --place-duplicates --pairs <printed pairs>            (dry run)
 *   pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts --place-duplicates --pairs <printed pairs> --apply --expect <n>
 *
 * Unknown arguments fail. The rekey job takes at most 100 pairs per run.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { planPlaceDuplicateMerges, type PlaceMergePlan } from '../place-identity.js';
import { readPublishedPlaceIdentityRows } from '../place-identity-db.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';
import { MODEL_KEY_PATTERN, validateRekeyPairs } from './rekey-previous-slugs.js';

const logger = createImporterLogger('PlanPlaceMergesJob');
const MAX_PAIRS_PER_RUN = 100;

export interface PlacePlanReport extends PlaceMergePlan {
  scanned: number;
  /** Pairs whose keys the re-key job accepts, in chunks of at most 100. */
  rekeyArgs: string[];
  /** Pairs the re-key job would refuse (a key that is not brand:model:variant). */
  unkeyable: Array<{ oldKey: string; newKey: string }>;
}

export function assertNoArgs(argv: readonly string[]): void {
  if (argv.length > 0) throw new Error(`Unknown argument ${JSON.stringify(argv[0])}`);
}

export async function planPlaceMergesWith(supabase: RateSupabaseClient): Promise<PlacePlanReport> {
  const rows = await readPublishedPlaceIdentityRows(supabase);
  const plan = planPlaceDuplicateMerges(rows);
  const usable = plan.pairs.filter(
    p => MODEL_KEY_PATTERN.test(p.oldKey) && MODEL_KEY_PATTERN.test(p.newKey)
  );
  const unkeyable = plan.pairs
    .filter(p => !usable.includes(p))
    .map(p => ({ oldKey: p.oldKey, newKey: p.newKey }));
  const rekeyPairs = usable.map(p => ({ oldKey: p.oldKey, newKey: p.newKey }));
  const rekeyArgs: string[] = [];
  for (let i = 0; i < rekeyPairs.length; i += MAX_PAIRS_PER_RUN) {
    const chunk = validateRekeyPairs(rekeyPairs.slice(i, i + MAX_PAIRS_PER_RUN));
    rekeyArgs.push(chunk.map(p => `${p.oldKey}=${p.newKey}`).join(','));
  }
  for (const g of plan.groups) {
    logger.info(
      'place_merge.group',
      `keep ${g.survivor.slug} (${g.survivor.provinceCode}); merge ${g.duplicates.map(d => `${d.slug} (${d.provinceCode})`).join(', ')}`,
      { survivor: g.survivor.id }
    );
  }
  for (const s of plan.skipped) {
    logger.warn('place_merge.skipped', `${s.slugs.join(', ')}: ${s.reason}`);
  }
  logger.info(
    'place_merge.plan',
    `${plan.groups.length} duplicate group(s), ${plan.pairs.length} master(s) to merge, ${plan.skipped.length} group(s) skipped, ${unkeyable.length} unkeyable, from ${rows.length} published place(s)`,
    {
      groups: plan.groups.length,
      pairs: plan.pairs.length,
      skipped: plan.skipped.length,
      unkeyable: unkeyable.length,
    }
  );
  return { ...plan, scanned: rows.length, rekeyArgs, unkeyable };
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
    assertNoArgs(process.argv.slice(2));
    const report = await planPlaceMergesWith(await createRateSupabaseClientFromEnv());
    report.rekeyArgs.forEach((pairs, i) => {
      logger.info(
        'place_merge.rekey_command',
        `chunk ${i + 1}/${report.rekeyArgs.length}: pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts --place-duplicates --pairs ${pairs}`
      );
    });
  })().catch((err: unknown) => {
    logger.error(
      'place_merge.fatal',
      `Place merge plan failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
