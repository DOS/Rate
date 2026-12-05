import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  countSpecRows,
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
