/**
 * Coverage of the required key specs per category (DOS/Rate#3675), and the plan that fills the
 * gaps the importer can fill without guessing. Pure: no I/O. `jobs/audit-key-specs.ts` reads the
 * rows. The rule lives in `@repo/shared-data/rules` (`REQUIRED_KEY_SPECS_BY_CATEGORY`); it is a
 * coverage report, never a publishing gate.
 */
import {
  REQUIRED_KEY_SPECS_BY_CATEGORY,
  missingRequiredKeySpecs,
  type RequiredKeySpec,
} from '@repo/shared-data/rules';

export interface KeySpecMaster {
  readonly id: string;
  readonly modelKey: string;
  readonly categorySlug: string;
  readonly brand: string | null;
  readonly keySpecs: unknown;
  readonly customFields: unknown;
}

export interface CategoryCoverage {
  readonly category: string;
  readonly store: 'key_specs' | 'custom_fields';
  readonly masters: number;
  /** Masters that carry every required key (or are exempt for it). */
  readonly complete: number;
  /** How many masters miss each required key, in the rule's order. */
  readonly missingByKey: Readonly<Record<string, number>>;
}

export interface MissingMaster {
  readonly modelKey: string;
  readonly categorySlug: string;
  readonly missing: readonly string[];
}

export interface KeySpecReport {
  readonly generatedAt: string;
  readonly coverage: readonly CategoryCoverage[];
  readonly totalMasters: number;
  readonly totalMissing: number;
  /** Masters missing a key the importer can fill from the master's own sources. */
  readonly fillable: readonly (MissingMaster & { readonly fills: readonly string[] })[];
  /** Custom-field masters missing a key no source of theirs states. */
  readonly unfillable: readonly MissingMaster[];
  /** key_specs masters missing a key: a sourced seed is needed (no title parsing). */
  readonly needsSeed: readonly MissingMaster[];
  /** The model keys of `fillable`, for `backfill-custom-fields --only`, sorted. */
  readonly onlyKeys: readonly string[];
}

/** Names that state `spec`'s fact, the key itself first. */
export const specNames = (spec: RequiredKeySpec): string[] => [spec.key, ...(spec.aliases ?? [])];

/** The required keys a plan that adds `addedKeys` would supply out of `missing`. */
export function requiredKeysFilledBy(
  categorySlug: string,
  missing: readonly string[],
  addedKeys: readonly string[]
): string[] {
  const rule = Object.hasOwn(REQUIRED_KEY_SPECS_BY_CATEGORY, categorySlug)
    ? REQUIRED_KEY_SPECS_BY_CATEGORY[categorySlug]
    : undefined;
  if (!rule) return [];
  const added = new Set(addedKeys);
  return rule.keys
    .filter(spec => missing.includes(spec.key) && specNames(spec).some(n => added.has(n)))
    .map(spec => spec.key);
}

export function buildKeySpecReport(input: {
  generatedAt: string;
  masters: readonly KeySpecMaster[];
  /** model key -> the custom-field keys the backfill plan would add to that master. */
  plannedAdds: ReadonlyMap<string, readonly string[]>;
}): KeySpecReport {
  const byCategory = new Map<
    string,
    { masters: number; complete: number; miss: Map<string, number> }
  >();
  const fillable: (MissingMaster & { fills: string[] })[] = [];
  const unfillable: MissingMaster[] = [];
  const needsSeed: MissingMaster[] = [];
  let totalMissing = 0;
  for (const m of input.masters) {
    const rule = Object.hasOwn(REQUIRED_KEY_SPECS_BY_CATEGORY, m.categorySlug)
      ? REQUIRED_KEY_SPECS_BY_CATEGORY[m.categorySlug]
      : undefined;
    if (!rule) continue;
    const cat = byCategory.get(m.categorySlug) ?? { masters: 0, complete: 0, miss: new Map() };
    byCategory.set(m.categorySlug, cat);
    cat.masters += 1;
    const missing = missingRequiredKeySpecs({
      categorySlug: m.categorySlug,
      brand: m.brand,
      modelKey: m.modelKey,
      keySpecs: m.keySpecs,
      customFields: m.customFields,
    });
    if (missing.length === 0) {
      cat.complete += 1;
      continue;
    }
    totalMissing += 1;
    for (const key of missing) cat.miss.set(key, (cat.miss.get(key) ?? 0) + 1);
    const row: MissingMaster = { modelKey: m.modelKey, categorySlug: m.categorySlug, missing };
    if (rule.store === 'key_specs') {
      needsSeed.push(row);
      continue;
    }
    const fills = requiredKeysFilledBy(
      m.categorySlug,
      missing,
      input.plannedAdds.get(m.modelKey) ?? []
    );
    if (fills.length > 0) fillable.push({ ...row, fills });
    else unfillable.push(row);
  }
  const order = (a: { modelKey: string }, b: { modelKey: string }) =>
    a.modelKey.localeCompare(b.modelKey);
  const coverage: CategoryCoverage[] = [...byCategory.entries()]
    .map(([category, c]) => {
      const rule = REQUIRED_KEY_SPECS_BY_CATEGORY[category]!;
      return {
        category,
        store: rule.store,
        masters: c.masters,
        complete: c.complete,
        missingByKey: Object.fromEntries(rule.keys.map(k => [k.key, c.miss.get(k.key) ?? 0])),
      };
    })
    .sort((a, b) => a.category.localeCompare(b.category));
  fillable.sort(order);
  return {
    generatedAt: input.generatedAt,
    coverage,
    totalMasters: coverage.reduce((n, c) => n + c.masters, 0),
    totalMissing,
    fillable,
    unfillable: unfillable.sort(order),
    needsSeed: needsSeed.sort(order),
    onlyKeys: fillable.map(f => f.modelKey),
  };
}

const mdRow = (cells: ReadonlyArray<string | number>) => `| ${cells.join(' | ')} |`;

/** Most keys in one pinned `--only` (the job rejects an argument over 65,536 characters). */
export const PIN_BATCH_SIZE = 400;

/**
 * The pinned plan as batches of at most `PIN_BATCH_SIZE` model keys. Each fillable master gains
 * at least one required key, so a batch changes exactly as many masters as it names: that is its
 * `--expect`. A key with whitespace would be rejected by the job and is left out.
 */
export function pinBatches(onlyKeys: readonly string[]): { only: string; expect: number }[] {
  const keys = onlyKeys.filter(k => k !== '' && !/[\s,]/u.test(k));
  const out: { only: string; expect: number }[] = [];
  for (let i = 0; i < keys.length; i += PIN_BATCH_SIZE) {
    const batch = keys.slice(i, i + PIN_BATCH_SIZE);
    out.push({ only: batch.join(','), expect: batch.length });
  }
  return out;
}

export function formatKeySpecMarkdown(report: KeySpecReport): string {
  const lines: string[] = [];
  lines.push(`# Required key specs coverage (${report.generatedAt.slice(0, 10)})`, '');
  lines.push(
    `${report.totalMasters} published masters in ${report.coverage.length} categories; ${report.totalMissing} miss a required key (a report, not a publishing gate).`,
    ''
  );
  lines.push(mdRow(['category', 'store', 'masters', 'complete', 'missing by key']));
  lines.push(mdRow(['---', '---', '---', '---', '---']));
  for (const c of report.coverage) {
    const miss =
      Object.entries(c.missingByKey)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${k} ${n}`)
        .join(', ') || '-';
    lines.push(mdRow([c.category, c.store, c.masters, c.complete, miss]));
  }
  lines.push('');
  lines.push(
    `Fillable now from the masters' own sources (titles, listing metadata, \`custom:*\` attributes): ${report.fillable.length}. Not fillable (no source states it): ${report.unfillable.length}. Need a sourced seed (key_specs): ${report.needsSeed.length}.`,
    ''
  );
  const batches = pinBatches(report.onlyKeys);
  if (batches.length > 0) {
    lines.push(
      '## Pinned backfill plan (Rate-Services: dry run first, then apply with the same --expect)',
      ''
    );
    batches.forEach((b, i) => {
      if (batches.length > 1) lines.push(`Batch ${i + 1} of ${batches.length}:`);
      lines.push(
        '```',
        `backfill-custom-fields --only ${b.only} --include-non-thin --expect ${b.expect}`,
        '```',
        ''
      );
    });
  }
  const section = (
    title: string,
    rows: readonly (MissingMaster & { fills?: readonly string[] })[]
  ) => {
    if (rows.length === 0) return;
    lines.push(`## ${title} (${rows.length})`, '');
    for (const r of rows) {
      const fills = r.fills ? ` -> fills ${r.fills.join(', ')}` : '';
      lines.push(`- ${r.modelKey} (${r.categorySlug}): missing ${r.missing.join(', ')}${fills}`);
    }
    lines.push('');
  };
  section('Fillable by the deterministic backfill', report.fillable);
  section('No source states it (needs a sourced value or stays missing)', report.unfillable);
  section('Needs a sourced seed (key_specs; the maker page, not a title)', report.needsSeed);
  return lines.join('\n');
}
