/**
 * Pure logic of `audit:listing-categories` (DOS/Rate#3658): a listing (`rate.products`) whose
 * category differs from the category of the master it is linked to (`cluster_id`). The listing
 * category comes from the crawl title, the master's from the matcher or a seed, and a title that
 * names no category defaults to smartphones, so a camera or a shampoo can sit under smartphones.
 */

export interface AuditListing {
  readonly id: string;
  readonly platform: string;
  readonly title: string;
  readonly masterId: string;
  readonly categoryId: string | null;
}

export interface AuditListingMaster {
  readonly id: string;
  readonly status: string;
  readonly categoryId: string | null;
}

export interface CategoryMismatch {
  readonly listingId: string;
  readonly platform: string;
  readonly title: string;
  readonly masterId: string;
  readonly masterStatus: string;
  readonly listingCategory: string;
  readonly masterCategory: string;
}

export interface ListingCategoryReport {
  readonly generatedAt: string;
  readonly listingsChecked: number;
  readonly mismatches: readonly CategoryMismatch[];
  /** `listing category -> master category`: how many listings. */
  readonly byPair: ReadonlyArray<{
    listingCategory: string;
    masterCategory: string;
    count: number;
  }>;
}

/**
 * Listings linked to a master whose category id differs. A listing with no master, a master with
 * no category, or a listing with no category is not a mismatch (nothing to compare).
 */
export function findCategoryMismatches(
  listings: readonly AuditListing[],
  masters: readonly AuditListingMaster[],
  categorySlugById: ReadonlyMap<string, string>
): CategoryMismatch[] {
  const masterById = new Map(masters.map(m => [m.id, m]));
  const slug = (id: string) => categorySlugById.get(id) ?? id;
  const out: CategoryMismatch[] = [];
  for (const l of listings) {
    const m = masterById.get(l.masterId);
    if (!m || !m.categoryId || !l.categoryId || m.categoryId === l.categoryId) continue;
    out.push({
      listingId: l.id,
      platform: l.platform,
      title: l.title,
      masterId: m.id,
      masterStatus: m.status,
      listingCategory: slug(l.categoryId),
      masterCategory: slug(m.categoryId),
    });
  }
  return out.sort(
    (a, b) =>
      a.listingCategory.localeCompare(b.listingCategory) ||
      a.masterCategory.localeCompare(b.masterCategory) ||
      a.platform.localeCompare(b.platform) ||
      a.listingId.localeCompare(b.listingId)
  );
}

export function buildListingCategoryReport(input: {
  generatedAt: string;
  listingsChecked: number;
  mismatches: readonly CategoryMismatch[];
}): ListingCategoryReport {
  const pairs = new Map<
    string,
    { listingCategory: string; masterCategory: string; count: number }
  >();
  for (const m of input.mismatches) {
    const key = `${m.listingCategory}\u0000${m.masterCategory}`;
    const entry = pairs.get(key) ?? {
      listingCategory: m.listingCategory,
      masterCategory: m.masterCategory,
      count: 0,
    };
    entry.count += 1;
    pairs.set(key, entry);
  }
  return {
    generatedAt: input.generatedAt,
    listingsChecked: input.listingsChecked,
    mismatches: input.mismatches,
    byPair: [...pairs.values()].sort((a, b) => b.count - a.count),
  };
}

const cell = (text: string, max: number) =>
  text
    .replace(/[|\r\n]+/g, ' ')
    .trim()
    .slice(0, max);

export function formatListingCategoryMarkdown(report: ListingCategoryReport): string {
  const lines = [
    `# Listing category audit (${report.generatedAt})`,
    '',
    `${report.listingsChecked} linked listing(s) checked; **${report.mismatches.length}** sit in a category that differs from their master's.`,
  ];
  if (report.mismatches.length === 0) return `${lines.join('\n')}\n`;
  lines.push('', '| listing category | master category | listings |', '|---|---|---|');
  for (const p of report.byPair) {
    lines.push(`| ${p.listingCategory} | ${p.masterCategory} | ${p.count} |`);
  }
  lines.push(
    '',
    '| listing id | platform | master category | master status | title |',
    '|---|---|---|---|---|'
  );
  for (const m of report.mismatches) {
    lines.push(
      `| ${m.listingId} | ${m.platform} | ${m.masterCategory} | ${m.masterStatus} | ${cell(m.title, 60)} |`
    );
  }
  lines.push(
    '',
    `Fix (data, applied by Rate-Services after owner approval; expect ${report.mismatches.length} rows): ` +
      '`update rate.products p set category_id = m.category_id from rate.master_products m ' +
      `where m.id = p.cluster_id and p.id in (<the ${report.mismatches.length} ids above>)\`.`
  );
  return `${lines.join('\n')}\n`;
}

/** One listing id per line, for a `--only` list. */
export function formatListingIds(report: ListingCategoryReport): string {
  return report.mismatches.map(m => m.listingId).join('\n');
}
