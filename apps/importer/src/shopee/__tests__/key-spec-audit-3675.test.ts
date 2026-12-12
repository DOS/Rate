/**
 * `audit:key-specs` (DOS/Rate#3675): coverage of the required key specs per category and the
 * pinned deterministic backfill plan. Fixtures only; the database is a small in-memory double.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildKeySpecReport,
  formatKeySpecMarkdown,
  pinBatches,
  PIN_BATCH_SIZE,
  requiredKeysFilledBy,
  type KeySpecMaster,
} from '../key-spec-audit.js';
import { GAP_FILL_KEYS_BY_CATEGORY, GAP_KEY_ALIASES } from '../custom-field-gap.js';
import { REQUIRED_KEY_SPECS_BY_CATEGORY } from '@repo/shared-data/rules';
import { parseArgs, runKeySpecAudit } from '../jobs/audit-key-specs.js';
import {
  parseBackfillCustomFieldsArgs,
  planBackfill,
  type MasterRow,
} from '../jobs/backfill-custom-fields.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

function fakeClient(tables: Record<string, Row[]>, log: string[] = []): RateSupabaseClient {
  const from = (table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    let orderKey: string | null = null;
    let range: [number, number] | null = null;
    const exec = () => {
      let rows = (tables[table] ?? []).filter(r => filters.every(f => f(r)));
      if (orderKey) {
        const k = orderKey;
        rows = [...rows].sort((a, b) => String(a[k]).localeCompare(String(b[k])));
      }
      if (range) rows = rows.slice(range[0], range[1] + 1);
      return { data: rows, error: null };
    };
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (c: string, v: unknown) => (filters.push(r => r[c] === v), q),
      in: (c: string, vs: unknown[]) => (filters.push(r => vs.includes(r[c])), q),
      order: (c: string) => ((orderKey = c), q),
      range: (a: number, b: number) => ((range = [a, b]), q),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        log.push(table);
        return Promise.resolve(exec()).then(resolve, reject);
      },
    };
    for (const banned of ['insert', 'update', 'upsert', 'delete', 'rpc']) {
      q[banned] = () => {
        throw new Error(`write call ${banned} on ${table}`);
      };
    }
    return q;
  };
  return { from } as unknown as RateSupabaseClient;
}

const m = (
  over: Partial<KeySpecMaster> & { modelKey: string; categorySlug: string }
): KeySpecMaster => ({
  id: `id-${over.modelKey}`,
  brand: null,
  keySpecs: {},
  customFields: {},
  ...over,
});

describe('requiredKeysFilledBy', () => {
  it('maps the keys a plan adds onto the missing required keys, aliases included', () => {
    assert.deepEqual(
      requiredKeysFilledBy('air-conditioners', ['hp_rating', 'inverter'], ['capacity_btu']),
      ['hp_rating']
    );
    assert.deepEqual(requiredKeysFilledBy('refrigerators', ['door_style'], ['fridge_style']), [
      'door_style',
    ]);
    // A key the plan adds but the master does not miss, or an unrelated key, fills nothing.
    assert.deepEqual(requiredKeysFilledBy('refrigerators', ['inverter'], ['capacity_liters']), []);
    assert.deepEqual(requiredKeysFilledBy('places', ['x'], ['x']), []);
  });
});

describe('pinBatches', () => {
  it('splits a long plan so no --only argument exceeds the job limit', () => {
    const keys = Array.from({ length: PIN_BATCH_SIZE * 2 + 5 }, (_, i) => `brand:model-${i}:std`);
    const batches = pinBatches(keys);
    assert.deepEqual(
      batches.map(b => b.expect),
      [PIN_BATCH_SIZE, PIN_BATCH_SIZE, 5]
    );
    for (const b of batches) assert.ok(b.only.length < 65_536);
    assert.equal(
      batches
        .map(b => b.only)
        .join(',')
        .split(',').length,
      keys.length
    );
  });

  it('leaves out a key the job would reject', () => {
    assert.deepEqual(pinBatches(['a:b:c', 'has space', 'x,y', '']), [{ only: 'a:b:c', expect: 1 }]);
    assert.deepEqual(pinBatches([]), []);
  });
});

describe('the required keys stay in step with the gap-fill keys', () => {
  it('every custom_fields key is a gap-fill key of its category and aliases are known', () => {
    for (const [slug, rule] of Object.entries(REQUIRED_KEY_SPECS_BY_CATEGORY)) {
      if (rule.store !== 'custom_fields') continue;
      const allowed = GAP_FILL_KEYS_BY_CATEGORY[slug];
      assert.ok(allowed, `${slug} has gap-fill keys`);
      for (const spec of rule.keys) {
        assert.ok(allowed.includes(spec.key), `${slug}.${spec.key} is a gap-fill key`);
        for (const alias of spec.aliases ?? []) {
          // Either the alias pair is in GAP_KEY_ALIASES, or it is another gap-fill key of the
          // category (capacity_btu states the size hp_rating states).
          const paired =
            GAP_KEY_ALIASES[alias] === spec.key ||
            GAP_KEY_ALIASES[spec.key] === alias ||
            allowed.includes(alias) ||
            allowed.includes(GAP_KEY_ALIASES[alias] ?? '');
          assert.ok(paired, `${slug}.${spec.key} alias ${alias} is known`);
        }
      }
    }
  });
});

describe('buildKeySpecReport', () => {
  const masters: KeySpecMaster[] = [
    m({
      modelKey: 'fridge:full',
      categorySlug: 'refrigerators',
      customFields: { capacity_liters: 200, door_style: 'x', inverter: true },
    }),
    m({
      modelKey: 'fridge:fillable',
      categorySlug: 'refrigerators',
      customFields: { capacity_liters: 200 },
    }),
    m({
      modelKey: 'fridge:nosource',
      categorySlug: 'refrigerators',
      customFields: { capacity_liters: 200, door_style: 'x' },
    }),
    m({
      modelKey: 'phone:ok',
      categorySlug: 'smartphones',
      brand: 'Samsung',
      keySpecs: { chip: 'a', ram: '8GB', storage: '1', battery: 'b', price_spread_audit: {} },
    }),
    m({
      modelKey: 'tab:apple-ok',
      categorySlug: 'tablets',
      brand: 'Apple',
      keySpecs: { chip: 'M4', storage: '256GB', screen: '11"' },
    }),
    m({
      modelKey: 'tab:samsung-noram',
      categorySlug: 'tablets',
      brand: 'Samsung',
      keySpecs: { chip: 'x', storage: '256GB', screen: '11"' },
    }),
    m({ modelKey: 'place:ignored', categorySlug: 'places' }),
  ];
  const report = buildKeySpecReport({
    generatedAt: '2026-12-12T00:00:00Z',
    masters,
    plannedAdds: new Map([['fridge:fillable', ['door_style', 'inverter']]]),
  });

  it('counts coverage per category and ignores a category with no rule', () => {
    const fr = report.coverage.find(c => c.category === 'refrigerators')!;
    assert.deepEqual(
      { masters: fr.masters, complete: fr.complete, missing: fr.missingByKey },
      { masters: 3, complete: 1, missing: { capacity_liters: 0, door_style: 1, inverter: 2 } }
    );
    assert.equal(
      report.coverage.some(c => c.category === 'places'),
      false
    );
    assert.equal(report.totalMasters, 6);
    assert.equal(report.totalMissing, 3);
  });

  it('splits the missing masters into fillable, not fillable and needs-a-seed', () => {
    assert.deepEqual(
      report.fillable.map(f => `${f.modelKey}:${f.fills.join('+')}`),
      ['fridge:fillable:door_style+inverter']
    );
    assert.deepEqual(
      report.unfillable.map(f => f.modelKey),
      ['fridge:nosource']
    );
    // Apple is exempt from ram; a Samsung tablet without ram needs a sourced seed.
    assert.deepEqual(
      report.needsSeed.map(f => `${f.modelKey}:${f.missing.join('+')}`),
      ['tab:samsung-noram:ram']
    );
    assert.deepEqual(report.onlyKeys, ['fridge:fillable']);
  });

  it('renders the markdown with the pinned plan only when there is one', () => {
    const md = formatKeySpecMarkdown(report);
    assert.match(md, /3 miss a required key \(a report, not a publishing gate\)/);
    assert.match(md, /backfill-custom-fields --only fridge:fillable --include-non-thin --expect 1/);
    assert.match(md, /tab:samsung-noram \(tablets\): missing ram/);
    assert.doesNotMatch(formatKeySpecMarkdown({ ...report, onlyKeys: [] }), /Pinned backfill plan/);
  });
});

describe('planBackfill with includeNonThin', () => {
  const full = (over: Partial<MasterRow> = {}): MasterRow => ({
    id: 'a',
    model_key: 'ac:rich',
    name: 'Điều hòa Daikin Inverter 1.5HP 2 chiều',
    categorySlug: 'air-conditioners',
    // 4 spec rows already: not thin.
    specifications: { performance: { a: '1', b: '2', c: '3', d: '4' }, custom_fields: {} },
    metadata: {},
    ...over,
  });

  it('skips a master with 3+ spec rows unless it is named and the option is on', () => {
    assert.equal(planBackfill([full()], new Map()).planned.length, 0);
    assert.equal(planBackfill([full()], new Map(), ['ac:rich']).planned.length, 0);
    const named = planBackfill([full()], new Map(), ['ac:rich'], { includeNonThin: true });
    assert.equal(named.planned.length, 1);
    // The extractor states "2 chiều" as cooling_ways, the page's two_way (an alias).
    assert.deepEqual(Object.keys(named.planned[0]!.plan.add).sort(), [
      'cooling_ways',
      'hp_rating',
      'inverter',
    ]);
    // The option never widens an unscoped run.
    assert.equal(
      planBackfill([full()], new Map(), undefined, { includeNonThin: true }).planned.length,
      0
    );
  });
});

describe('backfill-custom-fields --include-non-thin', () => {
  it('needs --only and is never repeated', () => {
    assert.deepEqual(parseBackfillCustomFieldsArgs(['--only', 'a', '--include-non-thin']), {
      apply: false,
      only: ['a'],
      includeNonThin: true,
    });
    assert.throws(() => parseBackfillCustomFieldsArgs(['--include-non-thin']), /needs --only/);
    assert.throws(
      () =>
        parseBackfillCustomFieldsArgs(['--only', 'a', '--include-non-thin', '--include-non-thin']),
      /repeated/
    );
    assert.deepEqual(parseBackfillCustomFieldsArgs([]), { apply: false });
  });
});

describe('runKeySpecAudit', () => {
  const master = (id: string, modelKey: string, categoryId: string, over: Row = {}): Row => ({
    id,
    model_key: modelKey,
    name: modelKey,
    brand: null,
    category_id: categoryId,
    status: 'published',
    entity_type: 'product',
    key_specs: {},
    specifications: { custom_fields: {} },
    metadata: {},
    updated_at: '2026-12-01T00:00:00Z',
    ...over,
  });
  const tables: Record<string, Row[]> = {
    categories: [
      { id: 'c-ac', slug: 'air-conditioners' },
      { id: 'c-ph', slug: 'smartphones' },
      { id: 'c-pl', slug: 'places' },
    ],
    master_products: [
      master('1', 'ac:titled', 'c-ac', { name: 'Máy lạnh Daikin Inverter 1.5HP 1 chiều' }),
      master('2', 'ac:nothing', 'c-ac', { name: 'Máy lạnh' }),
      master('3', 'ph:empty', 'c-ph', {
        brand: 'Honor',
        key_specs: { price_spread_audit: { n: 1 } },
      }),
      master('4', 'ac:draft', 'c-ac', { status: 'draft' }),
      master('5', 'place:x', 'c-pl'),
      master('6', 'org:x', 'c-ac', { entity_type: 'organization' }),
    ],
    products: [
      {
        id: 'l1',
        cluster_id: '2',
        title: 'Điều hòa Casper Inverter 9000BTU 2 chiều',
        metadata: {},
        attributes: [],
      },
    ],
  };

  it('plans only from the masters own sources and pins the count', async () => {
    const log: string[] = [];
    const { report, expect } = await runKeySpecAudit(
      fakeClient(tables, log),
      new Date('2026-12-12T00:00:00Z')
    );
    // Published products of a rule category only: the draft, the place and the organization are out.
    assert.equal(report.totalMasters, 3);
    assert.deepEqual(report.onlyKeys, ['ac:nothing', 'ac:titled']);
    assert.equal(expect, 2);
    assert.deepEqual(
      report.needsSeed.map(r => r.modelKey),
      ['ph:empty']
    );
    assert.deepEqual(report.needsSeed[0]!.missing, ['chip', 'ram', 'storage', 'battery']);
    const titled = report.fillable.find(f => f.modelKey === 'ac:titled')!;
    assert.deepEqual(titled.fills, ['hp_rating', 'inverter', 'two_way']);
  });

  it('writes nothing and reads an empty database as a clean report', async () => {
    const empty = await runKeySpecAudit(fakeClient({}), new Date('2026-12-12T00:00:00Z'));
    assert.equal(empty.report.totalMasters, 0);
    assert.equal(empty.expect, 0);
    assert.deepEqual(empty.report.onlyKeys, []);
  });

  it('parses its arguments strictly', () => {
    assert.deepEqual(parseArgs([]), { format: 'markdown' });
    assert.deepEqual(parseArgs(['--format=only']), { format: 'only' });
    assert.throws(() => parseArgs(['--format', 'xml']), /--format must be/);
    assert.throws(() => parseArgs(['--apply']), /Unknown argument/);
  });
});
