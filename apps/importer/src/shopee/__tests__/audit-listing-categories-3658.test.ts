/**
 * DOS/Rate#3658: `audit:listing-categories` finds listings whose category differs from their
 * master's, reads only (the in-memory database throws on a write and on an unknown column).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildListingCategoryReport,
  findCategoryMismatches,
  formatListingCategoryMarkdown,
  formatListingIds,
} from '../listing-category-audit.js';
import { parseArgs, runListingCategoryAudit } from '../jobs/audit-listing-categories.js';
import type { RateSupabaseClient } from '../types.js';

type Row = Record<string, unknown>;

const SCHEMA: Record<string, string[]> = {
  categories: ['id', 'slug'],
  master_products: ['id', 'status', 'category_id'],
  products: ['id', 'platform', 'title', 'cluster_id', 'category_id'],
};

function fakeClient(tables: Record<string, Row[]>, failTable?: string): RateSupabaseClient {
  const from = (table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    const used: string[] = [];
    let range: [number, number] | null = null;
    const exec = () => {
      const known = SCHEMA[table];
      if (!known) return { data: null, error: { message: `relation ${table} does not exist` } };
      if (failTable === table) return { data: null, error: { message: 'boom' } };
      for (const c of used) {
        if (!known.includes(c)) {
          return { data: null, error: { message: `column ${table}.${c} does not exist` } };
        }
      }
      let rows = (tables[table] ?? []).filter(r => filters.every(f => f(r)));
      if (range) rows = rows.slice(range[0], range[1] + 1);
      return { data: rows, error: null };
    };
    const q: Record<string, unknown> = {
      select: (cols: string) => (used.push(...cols.split(',').map(c => c.trim())), q),
      not: (c: string, _op: string, v: unknown) => (
        used.push(c),
        filters.push(r => (r[c] ?? null) !== v),
        q
      ),
      order: (c: string) => (used.push(c), q),
      range: (a: number, b: number) => ((range = [a, b]), q),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(exec()).then(resolve, reject),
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

const slugs = new Map([
  ['c-phone', 'smartphones'],
  ['c-cam', 'cameras'],
]);

test('a listing under another category than its master is a mismatch; the rest are not', () => {
  const found = findCategoryMismatches(
    [
      { id: 'l1', platform: 'tgdd', title: 'Osmo', masterId: 'm1', categoryId: 'c-phone' },
      { id: 'l2', platform: 'tgdd', title: 'Same', masterId: 'm2', categoryId: 'c-phone' },
      { id: 'l3', platform: 'tgdd', title: 'No master row', masterId: 'm9', categoryId: 'c-phone' },
      { id: 'l4', platform: 'tgdd', title: 'No master cat', masterId: 'm3', categoryId: 'c-phone' },
      { id: 'l5', platform: 'tgdd', title: 'No listing cat', masterId: 'm1', categoryId: null },
    ],
    [
      { id: 'm1', status: 'published', categoryId: 'c-cam' },
      { id: 'm2', status: 'published', categoryId: 'c-phone' },
      { id: 'm3', status: 'draft', categoryId: null },
    ],
    slugs
  );
  assert.deepEqual(
    found.map(m => [m.listingId, m.listingCategory, m.masterCategory, m.masterStatus]),
    [['l1', 'smartphones', 'cameras', 'published']]
  );
});

test('the report groups by category pair and prints the ids and the fix', () => {
  const mismatches = findCategoryMismatches(
    [
      { id: 'b', platform: 'tiki', title: 'Camera | A', masterId: 'm1', categoryId: 'c-phone' },
      { id: 'a', platform: 'tgdd', title: 'Camera B', masterId: 'm1', categoryId: 'c-phone' },
    ],
    [{ id: 'm1', status: 'published', categoryId: 'c-cam' }],
    slugs
  );
  const report = buildListingCategoryReport({
    generatedAt: '2026-12-11T00:00:00.000Z',
    listingsChecked: 2,
    mismatches,
  });
  assert.deepEqual(report.byPair, [
    { listingCategory: 'smartphones', masterCategory: 'cameras', count: 2 },
  ]);
  assert.equal(formatListingIds(report), 'a\nb');
  const md = formatListingCategoryMarkdown(report);
  assert.match(md, /\*\*2\*\* sit in a category/);
  assert.match(md, /expect 2 rows/);
  assert.ok(!md.includes('Camera | A'), 'a pipe in a title cannot break the table');
  const clean = formatListingCategoryMarkdown(
    buildListingCategoryReport({ generatedAt: 'x', listingsChecked: 5, mismatches: [] })
  );
  assert.match(clean, /\*\*0\*\*/);
  assert.ok(!clean.includes('Fix'));
});

test('the reader runs against the schema, skips unlinked listings and writes nothing', async () => {
  const client = fakeClient({
    categories: [
      { id: 'c-phone', slug: 'smartphones' },
      { id: 'c-cam', slug: 'cameras' },
    ],
    master_products: [{ id: 'm1', status: 'published', category_id: 'c-cam' }],
    products: [
      { id: 'l1', platform: 'tgdd', title: 'Osmo', cluster_id: 'm1', category_id: 'c-phone' },
      { id: 'l2', platform: 'tgdd', title: 'Unlinked', cluster_id: null, category_id: 'c-phone' },
    ],
  });
  const report = await runListingCategoryAudit(client, new Date('2026-12-11T00:00:00Z'));
  assert.equal(report.listingsChecked, 1);
  assert.deepEqual(
    report.mismatches.map(m => m.listingId),
    ['l1']
  );
});

test('a failed read fails the run with the table named', async () => {
  await assert.rejects(
    runListingCategoryAudit(fakeClient({}, 'master_products')),
    /Failed to read master_products: boom/
  );
});

test('arguments: a format, a default, and nothing else', () => {
  assert.deepEqual(parseArgs([]), { format: 'markdown' });
  assert.deepEqual(parseArgs(['--format', 'ids']), { format: 'ids' });
  assert.deepEqual(parseArgs(['--format=json']), { format: 'json' });
  assert.throws(() => parseArgs(['--format', 'csv']), /--format must be/);
  assert.throws(() => parseArgs(['--write']), /Unknown argument/);
});

console.log('✅ audit-listing-categories-3658 tests passed');
