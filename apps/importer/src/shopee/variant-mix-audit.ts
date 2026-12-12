/**
 * Pure logic of `audit:variant-mix` (DOS/Rate#3670): a master whose linked listings, keyed again
 * from their titles with today's normalizer, land on 2 or more distinct keys. It is the general
 * form of the #3608 MacBook case (4 of 7 published masters held listings of another RAM): a
 * laptop with mixed RAM, a phone with mixed storage, a watch with mixed size, a tablet with mixed
 * Wi-Fi/LTE. A key is "stated" unless the title names no model (empty or `:unkeyed:`) or no
 * variant (`:unknown`): an unstated listing never forms a group and is never a move target.
 */

export interface MixListing {
  readonly id: string;
  readonly platform: string;
  readonly title: string;
  readonly masterId: string;
  /** `rate.products.variant_source`; `manual` is a human pin: never counted, never moved. */
  readonly variantSource?: string | null;
}

export interface MixMaster {
  readonly id: string;
  readonly modelKey: string;
  readonly name: string;
  readonly status: string;
  readonly categorySlug: string;
}

/** What the normalizer makes of a title for the master's category; '' when it makes no key. */
export type MixKeyOf = (title: string, categorySlug: string) => string;

export type MixDimension = 'ram' | 'storage' | 'connectivity' | 'size' | 'chip' | 'model';

export interface MixGroup {
  readonly key: string;
  /** The master's own key. */
  readonly isMasterKey: boolean;
  readonly listings: ReadonlyArray<{ id: string; platform: string; title: string }>;
}

export interface VariantMix {
  readonly master: MixMaster;
  /** Largest group first, then the master's own key, then by key. */
  readonly groups: readonly MixGroup[];
  readonly dimensions: readonly MixDimension[];
  /** Listings whose key is not the master's: what a split would move. */
  readonly moves: ReadonlyArray<{ listingId: string; newKey: string }>;
  /** True when no listing keys as the master itself: a rekey of the master may fit better. */
  readonly ownKeyEmpty: boolean;
  /** Listings with no stated key (unkeyed, or storage unknown). */
  readonly unstated: number;
  /** Listings pinned by hand (`variant_source = manual`): left out of the groups and the moves. */
  readonly pinned: number;
  readonly listingCount: number;
}

export interface VariantMixReport {
  readonly generatedAt: string;
  readonly mastersChecked: number;
  readonly listingsChecked: number;
  readonly mixes: readonly VariantMix[];
  readonly byDimension: ReadonlyArray<{
    dimension: MixDimension;
    masters: number;
    listings: number;
  }>;
  readonly byCategory: ReadonlyArray<{ category: string; masters: number; listings: number }>;
}

const MAX_GROUPS_SHOWN = 12;

/** A key states a variant when it has a model and a variant that is not `unknown`. */
export function isStatedKey(key: string): boolean {
  if (!key || key.includes(':unkeyed:')) return false;
  const parts = key.split(':');
  if (parts.length < 3) return false;
  return parts[2] !== '' && parts[2] !== 'unknown';
}

const DIMENSION_ORDER: readonly MixDimension[] = [
  'ram',
  'storage',
  'connectivity',
  'size',
  'chip',
  'model',
];

/** The model segment of a key with the parts that carry one dimension taken out. */
function strip(model: string, pattern: RegExp): string {
  return model.replace(pattern, '');
}

const RAM_PART = /-\d+gb(?:-ram)?(?=-|$)/g;
const CONNECT_PART = /-(?:wi-?fi|wifi|5g|4g|lte|cellular|gps)(?=-|$)/g;
const SIZE_PART = /-\d+(?:\.\d+)?(?:mm|inch|in)(?=-|$)/g;
const CHIP_PART = /-(?:\d+cpu|\d+gpu|\d+core)(?=-|$)/g;

/** Which dimensions differ between two keys of one master. */
export function dimensionsBetween(a: string, b: string): MixDimension[] {
  const pa = a.split(':');
  const pb = b.split(':');
  const out = new Set<MixDimension>();
  if ((pa[2] ?? '') !== (pb[2] ?? '')) out.add('storage');
  const ma = pa[1] ?? '';
  const mb = pb[1] ?? '';
  if (ma !== mb) {
    let rest = [ma, mb];
    const differs = (pattern: RegExp): boolean => {
      const [sa, sb] = rest as [string, string];
      const ta = sa.match(pattern)?.join('') ?? '';
      const tb = sb.match(pattern)?.join('') ?? '';
      if (ta === tb) return false;
      rest = [strip(sa, pattern), strip(sb, pattern)];
      return true;
    };
    if (differs(RAM_PART)) out.add('ram');
    if (differs(CONNECT_PART)) out.add('connectivity');
    if (differs(SIZE_PART)) out.add('size');
    if (differs(CHIP_PART)) out.add('chip');
    if (rest[0] !== rest[1]) out.add('model');
  }
  return DIMENSION_ORDER.filter(d => out.has(d));
}

export function findVariantMixes(
  listings: readonly MixListing[],
  masters: readonly MixMaster[],
  keyOf: MixKeyOf
): VariantMix[] {
  const masterById = new Map(masters.map(m => [m.id, m]));
  const byMaster = new Map<string, MixListing[]>();
  for (const l of listings) {
    if (!masterById.has(l.masterId)) continue;
    const bucket = byMaster.get(l.masterId);
    if (bucket) bucket.push(l);
    else byMaster.set(l.masterId, [l]);
  }

  const out: VariantMix[] = [];
  for (const [masterId, rows] of byMaster) {
    const master = masterById.get(masterId)!;
    const byKey = new Map<string, MixGroup['listings'][number][]>();
    let unstated = 0;
    let pinned = 0;
    for (const row of rows) {
      if (row.variantSource === 'manual') {
        pinned += 1;
        continue;
      }
      let key = '';
      try {
        key = row.title ? keyOf(row.title, master.categorySlug) : '';
      } catch {
        key = '';
      }
      if (!isStatedKey(key)) {
        unstated += 1;
        continue;
      }
      const entry = { id: row.id, platform: row.platform, title: row.title };
      const bucket = byKey.get(key);
      if (bucket) bucket.push(entry);
      else byKey.set(key, [entry]);
    }
    if (byKey.size < 2) continue;

    const groups: MixGroup[] = [...byKey.entries()]
      .map(([key, items]) => ({
        key,
        isMasterKey: key === master.modelKey,
        listings: items.sort((a, b) => a.id.localeCompare(b.id)),
      }))
      .sort(
        (a, b) =>
          b.listings.length - a.listings.length ||
          Number(b.isMasterKey) - Number(a.isMasterKey) ||
          a.key.localeCompare(b.key)
      );
    const ownKeyEmpty = !groups.some(g => g.isMasterKey);
    const dims = new Set<MixDimension>();
    for (let i = 0; i < groups.length; i += 1) {
      for (let j = i + 1; j < groups.length; j += 1) {
        for (const d of dimensionsBetween(groups[i]!.key, groups[j]!.key)) dims.add(d);
      }
    }
    const moves = groups
      .filter(g => !g.isMasterKey)
      .flatMap(g => g.listings.map(l => ({ listingId: l.id, newKey: g.key })));
    out.push({
      master,
      groups,
      dimensions: DIMENSION_ORDER.filter(d => dims.has(d)),
      moves,
      ownKeyEmpty,
      unstated,
      pinned,
      listingCount: rows.length,
    });
  }
  return out.sort(
    (a, b) =>
      b.moves.length - a.moves.length ||
      a.master.categorySlug.localeCompare(b.master.categorySlug) ||
      a.master.modelKey.localeCompare(b.master.modelKey)
  );
}

export function buildVariantMixReport(input: {
  generatedAt: string;
  mastersChecked: number;
  listingsChecked: number;
  mixes: readonly VariantMix[];
}): VariantMixReport {
  const dims = new Map<MixDimension, { masters: number; listings: number }>();
  const cats = new Map<string, { masters: number; listings: number }>();
  for (const mix of input.mixes) {
    for (const d of mix.dimensions) {
      const e = dims.get(d) ?? { masters: 0, listings: 0 };
      e.masters += 1;
      e.listings += mix.moves.length;
      dims.set(d, e);
    }
    const c = cats.get(mix.master.categorySlug) ?? { masters: 0, listings: 0 };
    c.masters += 1;
    c.listings += mix.moves.length;
    cats.set(mix.master.categorySlug, c);
  }
  return {
    generatedAt: input.generatedAt,
    mastersChecked: input.mastersChecked,
    listingsChecked: input.listingsChecked,
    mixes: input.mixes,
    byDimension: DIMENSION_ORDER.filter(d => dims.has(d)).map(d => ({
      dimension: d,
      ...dims.get(d)!,
    })),
    byCategory: [...cats.entries()]
      .map(([category, v]) => ({ category, ...v }))
      .sort((a, b) => b.listings - a.listings || a.category.localeCompare(b.category)),
  };
}

const cell = (text: string, max: number) =>
  text
    .replace(/[|\r\n]+/g, ' ')
    .trim()
    .slice(0, max);

/** `split-listings` takes at most this many `--moves` per run (MAX_MOVES in the job). */
export const MOVES_PER_COMMAND = 500;

/** The `split-listings` dry-run commands for a master: one per 500 listings that disagree. */
export function splitCommandsOf(mix: VariantMix): string[] {
  const out: string[] = [];
  for (let i = 0; i < mix.moves.length; i += MOVES_PER_COMMAND) {
    const moves = mix.moves
      .slice(i, i + MOVES_PER_COMMAND)
      .map(m => `${m.listingId}=${m.newKey}`)
      .join(',');
    out.push(`pnpm run split:listings --from ${mix.master.modelKey} --moves ${moves}`);
  }
  return out;
}

/** The first (usually only) command of {@link splitCommandsOf}. */
export function splitCommandOf(mix: VariantMix): string {
  return splitCommandsOf(mix)[0] ?? '';
}

export function formatVariantMixMarkdown(report: VariantMixReport): string {
  const lines = [
    `# Variant mix audit (${report.generatedAt})`,
    '',
    `${report.mastersChecked} master(s) and ${report.listingsChecked} linked listing(s) checked; ` +
      `**${report.mixes.length}** master(s) hold listings that key to 2 or more variants.`,
  ];
  if (report.mixes.length === 0) return `${lines.join('\n')}\n`;
  lines.push(
    '',
    '| dimension | masters | listings to move |',
    '|---|---|---|',
    ...report.byDimension.map(d => `| ${d.dimension} | ${d.masters} | ${d.listings} |`),
    '',
    '| category | masters | listings to move |',
    '|---|---|---|',
    ...report.byCategory.map(c => `| ${c.category} | ${c.masters} | ${c.listings} |`),
    '',
    '| master | status | listings | to move | differs by | keys (listings) |',
    '|---|---|---|---|---|---|'
  );
  for (const mix of report.mixes) {
    const keys = mix.groups
      .slice(0, MAX_GROUPS_SHOWN)
      .map(
        g =>
          `${g.isMasterKey ? '**' : ''}${g.key}${g.isMasterKey ? '**' : ''} (${g.listings.length})`
      )
      .join('<br>');
    lines.push(
      `| \`${mix.master.modelKey}\` | ${mix.master.status} | ${mix.listingCount} | ${mix.moves.length} | ` +
        `${mix.dimensions.join(', ')} | ${keys} |`
    );
  }
  lines.push(
    '',
    'The master own key is in bold. Suggested split per master (dry run first; the target masters must exist, see split-listings `--create-targets` or the sourced-seed route for core devices):',
    ''
  );
  for (const mix of report.mixes) {
    lines.push(
      `- \`${mix.master.modelKey}\` (${cell(mix.master.name, 60)}): ${mix.moves.length} of ${mix.listingCount} listing(s) move` +
        `${mix.ownKeyEmpty ? '; **no listing keys as the master itself, consider a rekey of the master instead**' : ''}` +
        `${mix.unstated > 0 ? `; ${mix.unstated} listing(s) state no variant and stay` : ''}` +
        `${mix.pinned > 0 ? `; ${mix.pinned} listing(s) pinned by hand (variant_source manual) stay` : ''}`,
      '  ```',
      ...splitCommandsOf(mix).map(c => `  ${c}`),
      '  ```'
    );
  }
  lines.push(
    '',
    'Titles are keyed alone (no marketplace SKUs), with the category of the master, as `split-listings --create-targets` does: read each split against the titles before applying. A master whose listings all key to an unknown variant of its own model is never reported.'
  );
  return `${lines.join('\n')}\n`;
}

/** `<id>=<key>` pairs, one master per line, for a `--moves` list. */
export function formatVariantMixMoves(report: VariantMixReport): string {
  return report.mixes.flatMap(splitCommandsOf).join('\n');
}
