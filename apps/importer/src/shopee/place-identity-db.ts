/**
 * Database reads for place identity (DOS/Rate#2533). Read-only: nothing here writes.
 */
import { createImporterLogger } from './logger.js';
import { findPlaceIdentityMatches, type PlaceIdentityRow } from './place-identity.js';
import type { RateSupabaseClient } from './types.js';

const logger = createImporterLogger('PlaceIdentity');
const PAGE_SIZE = 1000;
const ID_BATCH = 100;

type Row = Record<string, unknown>;
type Page = PromiseLike<{ data: Row[] | null; error: { message: string } | null }>;

async function readAll(label: string, page: (from: number, to: number) => Page): Promise<Row[]> {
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
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function toIdentityRow(master: Row, detail: Row): PlaceIdentityRow {
  return {
    id: str(master.id),
    modelKey: str(master.model_key),
    slug: str(master.slug),
    name: str(master.name),
    categoryId: str(master.category_id),
    provinceCode: str(detail.province_code),
    address: strOrNull(detail.address),
    geohash7: strOrNull(detail.geohash7),
    createdAt: str(master.created_at),
  };
}

const MASTER_COLUMNS = 'id, model_key, slug, name, category_id, created_at';
const DETAIL_COLUMNS = 'master_id, province_code, address, geohash7';

/** Every published place master with its place_details row (masters without details are left out). */
export async function readPublishedPlaceIdentityRows(
  supabase: RateSupabaseClient
): Promise<PlaceIdentityRow[]> {
  const masters = await readAll('place masters', (from, to) =>
    supabase
      .from('master_products')
      .select(MASTER_COLUMNS)
      .eq('status', 'published')
      .eq('entity_type', 'place')
      .order('id')
      .range(from, to)
  );
  const details = await readAll('place_details', (from, to) =>
    supabase.from('place_details').select(DETAIL_COLUMNS).order('master_id').range(from, to)
  );
  const detailByMaster = new Map(details.map(d => [str(d.master_id), d]));
  const rows: PlaceIdentityRow[] = [];
  for (const m of masters) {
    const d = detailByMaster.get(str(m.id));
    if (d) rows.push(toIdentityRow(m, d));
  }
  return rows;
}

/**
 * After a place_details upsert: warns when another published place with the same name and
 * address (a different master) exists. Best effort: a failed lookup is logged, never thrown,
 * so it cannot fail the ingest. Returns the matching masters' slugs.
 */
export async function warnPlaceIdentityDuplicates(
  supabase: RateSupabaseClient,
  masterId: string,
  address: string | null | undefined
): Promise<string[]> {
  if (!address || address.trim() === '') return [];
  try {
    const siblings = await readAll('place_details by address', (from, to) =>
      supabase
        .from('place_details')
        .select(DETAIL_COLUMNS)
        .eq('address', address)
        .order('master_id')
        .range(from, to)
    );
    const ids = [...new Set(siblings.map(s => str(s.master_id)))];
    if (!ids.includes(masterId) || ids.length < 2) return [];
    const masters: Row[] = [];
    for (let i = 0; i < ids.length; i += ID_BATCH) {
      const batch = ids.slice(i, i + ID_BATCH);
      const { data, error } = await supabase
        .from('master_products')
        .select(`${MASTER_COLUMNS}, status`)
        .in('id', batch);
      if (error) throw new Error(error.message);
      masters.push(...((data ?? []) as Row[]));
    }
    const detailByMaster = new Map(siblings.map(d => [str(d.master_id), d]));
    const rows = masters
      .filter(m => str(m.status) === 'published' || str(m.id) === masterId)
      .map(m => toIdentityRow(m, detailByMaster.get(str(m.id)) ?? {}));
    const subject = rows.find(r => r.id === masterId);
    if (!subject) return [];
    const matches = findPlaceIdentityMatches(subject, rows);
    if (matches.length > 0) {
      logger.warn(
        'place.duplicate_identity',
        `${subject.slug} has the same name and address as ${matches.map(m => m.slug).join(', ')}: plan a merge with jobs/plan-place-merges.ts`,
        { masterId, siblings: matches.map(m => m.id) }
      );
    }
    return matches.map(m => m.slug);
  } catch (err) {
    logger.warn(
      'place.duplicate_check_failed',
      `Place duplicate check skipped for master ${masterId}: ${err instanceof Error ? err.message : String(err)}`,
      { masterId }
    );
    return [];
  }
}
