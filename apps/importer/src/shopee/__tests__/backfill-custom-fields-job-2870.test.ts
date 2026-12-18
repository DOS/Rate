import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyPlanned,
  countSpecRows,
  updateMasterIfUnchanged,
  type MasterWriter,
  parseBackfillCustomFieldsArgs,
  planBackfill,
  summarizeByCategory,
  type MasterRow,
} from '../jobs/backfill-custom-fields.js';
import type { GapListing } from '../custom-field-gap.js';

const master = (over: Partial<MasterRow> & Pick<MasterRow, 'id' | 'model_key'>): MasterRow => ({
  name: over.model_key,
  categorySlug: 'cosmetics',
  specifications: {},
  metadata: {},
  ...over,
});

describe('parseBackfillCustomFieldsArgs', () => {
  it('defaults to a dry run', () => {
    assert.deepEqual(parseBackfillCustomFieldsArgs([]), { apply: false });
  });

  it('parses --apply with --expect and --only', () => {
    assert.deepEqual(
      parseBackfillCustomFieldsArgs(['--apply', '--expect', '42', '--only', 'a,b,a']),
      { apply: true, only: ['a', 'b'], expect: 42 }
    );
  });

  it('refuses --apply without --expect', () => {
    assert.throws(() => parseBackfillCustomFieldsArgs(['--apply']), /--expect/);
  });

  it('refuses unknown, repeated and malformed arguments', () => {
    assert.throws(() => parseBackfillCustomFieldsArgs(['--all']), /unknown argument/);
    assert.throws(() => parseBackfillCustomFieldsArgs(['--apply', '--apply']), /repeated/);
    assert.throws(() => parseBackfillCustomFieldsArgs(['--expect']), /needs a value/);
    assert.throws(() => parseBackfillCustomFieldsArgs(['--expect', '-1']), /needs a value|whole/);
    assert.throws(() => parseBackfillCustomFieldsArgs(['--expect', '4x']), /whole number/);
    assert.throws(() => parseBackfillCustomFieldsArgs(['--only', 'a,,b']), /model_keys/);
  });
});

describe('planBackfill', () => {
  const listings = new Map<string, GapListing[]>([
    [
      'acnes',
      [
        {
          title: 'Acnes ngăn ngừa mụn dạng gel Gentle Wash 100g',
          attributes: [{ name: 'Xuất xứ (Made in)', value: 'Việt Nam' }],
        },
      ],
    ],
    ['nobody', [{ title: 'Sản phẩm', attributes: [] }]],
  ]);
  const masters = [
    master({
      id: 'acnes',
      model_key: 'acnes-gel',
      name: 'Acnes ngăn ngừa mụn dạng gel Gentle Wash 100g',
      specifications: { custom_fields: { product_form: 'cleanser' } },
    }),
    master({ id: 'nobody', model_key: 'nobody', specifications: {} }),
    master({
      id: 'full',
      model_key: 'full',
      specifications: {
        custom_fields: { product_form: 'a', volume_ml_g: '1g', skin_type: 'oily' },
      },
    }),
    master({ id: 'tv', model_key: 'phone', categorySlug: 'smartphones' }),
  ];

  it('plans only thin masters in a gap-fill category', () => {
    const { planned, thin } = planBackfill(masters, listings);
    assert.deepEqual(
      thin.map(t => t.modelKey),
      ['acnes-gel', 'nobody']
    );
    assert.deepEqual(
      planned.map(t => t.modelKey),
      ['acnes-gel']
    );
    const acnes = planned[0]!;
    assert.equal(acnes.rowsBefore, 1);
    assert.equal(acnes.rowsAfter, 3);
    assert.deepEqual(acnes.specifications.custom_fields, {
      product_form: 'cleanser',
      volume_ml_g: '100g',
      origin_country: 'Vietnam',
    });
  });

  it('keeps every other group of the specs untouched', () => {
    const { planned } = planBackfill(
      [
        master({
          id: 'acnes',
          model_key: 'acnes-gel',
          name: 'Acnes gel 100g',
          specifications: { general: { brand: 'Acnes' }, custom_fields: {} },
        }),
      ],
      listings
    );
    assert.deepEqual(planned[0]!.specifications.general, { brand: 'Acnes' });
  });

  it('honours --only', () => {
    const { thin } = planBackfill(masters, listings, ['nobody']);
    assert.deepEqual(
      thin.map(t => t.modelKey),
      ['nobody']
    );
  });

  it('summarizes per category with the masters still thin', () => {
    const { thin } = planBackfill(masters, listings);
    assert.deepEqual(summarizeByCategory(thin), [
      { category: 'cosmetics', thin: 2, changed: 1, reach3: 1, stillThin: 1 },
    ]);
  });

  it('counts rows the way the audit does', () => {
    assert.equal(countSpecRows({ category_slug: 'x', availability: { a: 1 } }), 0);
  });
});

describe('planBackfill only adds keys (no stored entry is dropped)', () => {
  const acnesListing = new Map<string, GapListing[]>([
    [
      'm',
      [
        {
          title: 'Acnes ngăn ngừa mụn dạng gel Gentle Wash 100g',
          attributes: [{ name: 'Xuất xứ (Made in)', value: 'Việt Nam' }],
        },
      ],
    ],
  ]);

  it('keeps stored entries the sanitizer would drop, and reports them', () => {
    // Two filled rows, so the master is thin; the sanitizer drops a nested object.
    const stored = { product_form: 'cleanser', nested: { a: { b: 1 } } };
    const { planned } = planBackfill(
      [
        master({
          id: 'm',
          model_key: 'acnes',
          name: 'Acnes gel 100g',
          specifications: { custom_fields: stored },
        }),
      ],
      acnesListing
    );
    const row = planned[0]!;
    const written = row.specifications.custom_fields as Record<string, unknown>;
    for (const [k, v] of Object.entries(stored)) assert.deepEqual(written[k], v, k);
    assert.equal(written.volume_ml_g, '100g');
    assert.equal(written.origin_country, 'Vietnam');
    assert.deepEqual([...row.keptUnsanitized], ['nested']);
    assert.deepEqual(Object.keys(written).slice(0, 2), Object.keys(stored));
  });

  it('never offers a value for a key whose stored value the sanitizer would drop', () => {
    const { planned } = planBackfill(
      [
        master({
          id: 'm',
          model_key: 'acnes',
          name: 'Acnes gel 100g',
          specifications: { custom_fields: { volume_ml_g: 'y'.repeat(600), Origin_Country: {} } },
        }),
      ],
      acnesListing
    );
    const written = (planned[0]?.specifications.custom_fields ?? {}) as Record<string, unknown>;
    assert.equal(written.volume_ml_g, 'y'.repeat(600));
    assert.deepEqual(written.Origin_Country, {});
    assert.equal(Object.hasOwn(written, 'origin_country'), false);
  });

  it('leaves a master alone whose custom_fields is not an object', () => {
    const { planned, thin } = planBackfill(
      [
        master({
          id: 'm',
          model_key: 'acnes',
          name: 'Acnes gel 100g',
          specifications: { custom_fields: 'oops' },
        }),
      ],
      acnesListing
    );
    assert.equal(planned.length, 0);
    assert.match(thin[0]!.note ?? '', /not an object/);
  });

  it('never grows a record past the 64-entry bound', () => {
    const stored = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`k${i}`, i]));
    const { planned } = planBackfill(
      [
        master({
          id: 'm',
          model_key: 'acnes',
          name: 'Acnes gel 100g',
          specifications: { custom_fields: stored },
        }),
      ],
      acnesListing
    );
    assert.equal(planned.length, 0);
  });
});

describe('write only while the row is unchanged', () => {
  function fakeWriter(rowsReturned: readonly unknown[], error: string | null = null) {
    const calls: Array<[string, ...unknown[]]> = [];
    const chain = {
      eq(c: string, v: string) {
        calls.push(['eq', c, v]);
        return chain;
      },
      is(c: string, v: null) {
        calls.push(['is', c, v]);
        return chain;
      },
      select(c: string) {
        calls.push(['select', c]);
        return Promise.resolve({ data: rowsReturned, error: error ? { message: error } : null });
      },
    };
    const writer: MasterWriter = {
      from: () => ({
        update: values => {
          calls.push(['update', values]);
          return chain;
        },
      }),
    };
    return { writer, calls };
  }
  const row = {
    id: 'm1',
    modelKey: 'acnes',
    updatedAt: '2026-12-05T10:00:00.123456+00:00',
    specifications: { custom_fields: { a: 1 } },
  };

  it('matches on id and the updated_at it read', async () => {
    const { writer, calls } = fakeWriter([{ id: 'm1' }]);
    assert.equal(await updateMasterIfUnchanged(writer, row), 'updated');
    assert.deepEqual(calls, [
      ['update', { specifications: row.specifications }],
      ['eq', 'id', 'm1'],
      ['eq', 'updated_at', row.updatedAt],
      ['select', 'id'],
    ]);
  });

  it('matches a null updated_at with IS NULL', async () => {
    const { writer, calls } = fakeWriter([{ id: 'm1' }]);
    await updateMasterIfUnchanged(writer, { ...row, updatedAt: null });
    assert.deepEqual(calls.slice(1, 3), [
      ['eq', 'id', 'm1'],
      ['is', 'updated_at', null],
    ]);
  });

  it('reports a row that changed since the read instead of writing it', async () => {
    const { writer } = fakeWriter([]);
    assert.equal(await updateMasterIfUnchanged(writer, row), 'changed');
  });

  it('throws on a database error', async () => {
    const { writer } = fakeWriter([], 'boom');
    await assert.rejects(updateMasterIfUnchanged(writer, row), /acnes.*boom/);
  });

  it('applyPlanned counts updated rows and names the skipped ones', async () => {
    let n = 0;
    const writer: MasterWriter = {
      from: () => ({
        update: () => {
          const i = n++;
          const chain = {
            eq: () => chain,
            is: () => chain,
            select: () => Promise.resolve({ data: i === 1 ? [] : [{ id: 'x' }], error: null }),
          };
          return chain;
        },
      }),
    };
    const planned = ['a', 'b', 'c'].map(k => ({ ...row, id: k, modelKey: k })) as never;
    assert.deepEqual(await applyPlanned(writer, planned), { updated: 2, changed: ['b'] });
  });

  it('forwards master.key_specs for TV screen_size_inch fallback in planBackfill (DOS/Rate#4286)', () => {
    const tvMaster: MasterRow = {
      id: 'm-tv-4286',
      model_key: 'samsung:ua65du7700',
      name: 'Smart Tivi Samsung Crystal UHD',
      categorySlug: 'tvs',
      key_specs: { screen: '65"' },
      specifications: { custom_fields: { panel_tech: 'LED', resolution: '4K' } },
      metadata: {},
      updatedAt: '2026-12-18T00:00:00Z',
    };
    const throwingKeySpecsMaster = {
      id: 'm-tv-bad',
      model_key: 'samsung:bad',
      name: 'Smart Tivi Samsung',
      categorySlug: 'tvs',
      get key_specs() {
        throw new Error('key_specs getter failed');
      },
      specifications: { custom_fields: { panel_tech: 'LED' } },
      metadata: {},
      updatedAt: '2026-12-18T00:00:00Z',
    } as unknown as MasterRow;

    const { planned } = planBackfill([tvMaster, throwingKeySpecsMaster], new Map());
    assert.equal(planned.length, 1);
    assert.equal(planned[0]!.id, 'm-tv-4286');
    assert.deepEqual(planned[0]!.plan.add, { screen_size_inch: 65 });
    assert.equal(planned[0]!.plan.sources.screen_size_inch, 'master-key-specs');
  });
});
