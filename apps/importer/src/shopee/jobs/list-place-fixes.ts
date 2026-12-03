/**
 * Lists the published places that need a reviewed fix (DOS/Rate#2534). READ-ONLY: it never writes.
 *
 * - province: `province_code = 'vn'` (unresolved). The proposal is the province the stored
 *   address names (`resolveProvinceCodeFromAddress`), or none when the address names no
 *   province or two (the source must be checked).
 * - name: a name with no Latin letter (Japanese, Chinese, Korean, Thai, Cyrillic or Arabic only; a name that mixes in a Latin part passes). The proposal is
 *   to take the master out of publication (back to review) until a Vietnamese or English name
 *   is set; this job never invents a name.
 *
 * The PO reviews the list; a fix is applied only after that, never in bulk from this job.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/list-place-fixes.ts
 *
 * Unknown arguments fail.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import {
  hasLatinLetters,
  resolveProvinceCodeFromAddress,
  UNRESOLVED_PLACE_PROVINCE,
} from '../place-province.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('ListPlaceFixesJob');
const PAGE_SIZE = 1000;

export interface PlaceFixInput {
  readonly slug: string;
  readonly name: string;
  readonly provinceCode: string;
  readonly address: string | null;
}

export interface PlaceFixProposal {
  readonly slug: string;
  readonly name: string;
  readonly currentProvince: string;
  /** The province the address names; null when the province is fine or cannot be resolved. */
  readonly proposedProvince: string | null;
  readonly provinceProblem: boolean;
  readonly nameProblem: boolean;
  readonly action: string;
}

export function proposePlaceFixes(rows: readonly PlaceFixInput[]): PlaceFixProposal[] {
  const out: PlaceFixProposal[] = [];
  for (const row of rows) {
    const provinceProblem =
      row.provinceCode.trim() === '' || row.provinceCode === UNRESOLVED_PLACE_PROVINCE;
    const nameProblem = !hasLatinLetters(row.name);
    if (!provinceProblem && !nameProblem) continue;
    const proposedProvince = provinceProblem ? resolveProvinceCodeFromAddress(row.address) : null;
    const actions: string[] = [];
    if (provinceProblem) {
      actions.push(
        proposedProvince
          ? `set province_code ${proposedProvince}`
          : 'province not in the address: check the source'
      );
    }
    if (nameProblem)
      actions.push('name with no Latin letters: back to review until a vi/en name is set');
    out.push({
      slug: row.slug,
      name: row.name,
      currentProvince: row.provinceCode,
      proposedProvince,
      provinceProblem,
      nameProblem,
      action: actions.join('; '),
    });
  }
  return out.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

type Row = Record<string, unknown>;

async function readAll(
  label: string,
  page: (
    from: number,
    to: number
  ) => PromiseLike<{ data: Row[] | null; error: { message: string } | null }>
): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Failed to read ${label}: ${error.message}`);
    const rows = data ?? [];
    out.push(...rows);
    if (rows.length < PAGE_SIZE) return out;
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export async function listPlaceFixesWith(
  supabase: RateSupabaseClient
): Promise<{ scanned: number; proposals: PlaceFixProposal[] }> {
  const masters = await readAll('place masters', (from, to) =>
    supabase
      .from('master_products')
      .select('id, slug, name')
      .eq('status', 'published')
      .eq('entity_type', 'place')
      .order('id')
      .range(from, to)
  );
  const details = await readAll('place_details', (from, to) =>
    supabase
      .from('place_details')
      .select('master_id, province_code, address')
      .order('master_id')
      .range(from, to)
  );
  const detailByMaster = new Map(details.map(d => [str(d.master_id), d]));
  const inputs: PlaceFixInput[] = [];
  for (const m of masters) {
    const d = detailByMaster.get(str(m.id));
    inputs.push({
      slug: str(m.slug),
      name: str(m.name),
      provinceCode: str(d?.province_code),
      address: typeof d?.address === 'string' ? d.address : null,
    });
  }
  const proposals = proposePlaceFixes(inputs);
  for (const p of proposals) {
    logger.info(
      'place_fix.proposal',
      `${p.slug} | province ${p.currentProvince || '(none)'} | ${p.action} | name ${JSON.stringify(p.name)}`,
      { slug: p.slug, proposedProvince: p.proposedProvince }
    );
  }
  const resolvable = proposals.filter(p => p.proposedProvince).length;
  logger.info(
    'place_fix.plan',
    `${proposals.length} of ${inputs.length} published place(s) need a fix: ${proposals.filter(p => p.provinceProblem).length} with an unresolved province (${resolvable} resolvable from the address), ${proposals.filter(p => p.nameProblem).length} with a non-Latin name`,
    { total: proposals.length, scanned: inputs.length, resolvable }
  );
  return { scanned: inputs.length, proposals };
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
    const extra = process.argv.slice(2);
    if (extra.length > 0) throw new Error(`Unknown argument ${JSON.stringify(extra[0])}`);
    await listPlaceFixesWith(await createRateSupabaseClientFromEnv());
  })().catch((err: unknown) => {
    logger.error(
      'place_fix.fatal',
      `Place fix list failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
