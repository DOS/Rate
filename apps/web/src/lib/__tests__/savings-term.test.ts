import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MasterProduct } from '@repo/shared-data';
import {
  groupRowsByItem,
  sortItemRows,
  type ItemLinkInput,
} from '../item-directory';
import { freshItemFromStats } from '../item-page';
import {
  isCloserSavingsTerm,
  savingsItemName,
  savingsTermLabel,
  savingsTermMonths,
  withSavingsTerm,
} from '../savings-term';
import en from '../../../locales/en.json';
import vi from '../../../locales/vi.json';

// Savings cards show one labelled common term, never the lowest rate
// (DOS/Rate#7223).

const savingsRow = (
  bank: string,
  label: string,
  rate: number,
  months?: number
): MasterProduct => {
  const custom_fields = {
    tenor_label: label,
    ...(months ? { tenor_months: months } : {}),
  };
  return {
    id: `${bank}-${label}`,
    slug: `${bank}-${label}`.toLowerCase().replace(/\s+/g, '-'),
    name: `${bank} Tiết kiệm VND ${label}`,
    brand: bank,
    min_price: rate,
    max_price: rate,
    merchant_count: 1,
    metadata: { category_slug: 'bank-savings', custom_fields },
    specifications: { category_slug: 'bank-savings', custom_fields },
  } as unknown as MasterProduct;
};

const linksFor = (
  itemName: string,
  rows: readonly MasterProduct[]
): Array<[string, ItemLinkInput]> => {
  const link = {
    item: {
      id: `item-${rows[0]!.brand}`,
      slug: `item-${rows[0]!.brand}`,
      name: itemName,
      merchant_count: 1,
    },
    variants: rows.map((r) => ({
      id: r.id,
      variant_key: r.slug,
      storage_gb: null,
      min_price: r.min_price,
    })),
  } as ItemLinkInput;
  return rows.map((r) => [r.id, link]);
};

const acb = [
  savingsRow('ACB', 'Không kỳ hạn', 0.01),
  savingsRow('ACB', '1-3 tuần', 0.5),
  savingsRow('ACB', '12 tháng', 4.8, 12),
  savingsRow('ACB', '36 tháng', 4.9, 36),
];
const vib = [
  savingsRow('VIB', '7 ngày', 0.25),
  savingsRow('VIB', '12 tháng', 6.5, 12),
  savingsRow('VIB', '24 tháng', 5.3, 24),
];

test('a savings card stands for the 12-month term, whatever the row order', () => {
  const links = new Map([
    ...linksFor('ACB Tiết kiệm VND', acb),
    ...linksFor('VIB Tiết kiệm VND 7 ngày', vib),
  ]);
  for (const rows of [[...acb, ...vib], [...vib, ...acb].reverse()]) {
    const cards = groupRowsByItem(rows, links);
    assert.equal(cards.length, 2);
    const card = cards.find((c) => c.brand === 'ACB')!;
    assert.equal(card.min_price, 4.8);
    assert.equal(card.max_price, 4.8, 'no range across terms');
    assert.equal(savingsTermLabel(card, 'vi'), '12 tháng');
    assert.equal(savingsTermLabel(card, 'en'), '12 months');
    const renamed = cards.find((c) => c.brand === 'VIB')!;
    assert.equal(renamed.min_price, 6.5);
    assert.equal(renamed.name, 'VIB Tiết kiệm VND');
    assert.deepEqual(
      sortItemRows(cards, 'price_desc').map((c) => c.brand),
      ['VIB', 'ACB'],
      'sorted on the same term'
    );
  }
});

test('without a 12-month term the nearest one is shown', () => {
  const rows = [
    savingsRow('X', 'Không kỳ hạn', 0.1),
    savingsRow('X', '6 tháng', 3, 6),
    savingsRow('X', '13 tháng', 5, 13),
  ];
  const [card] = groupRowsByItem(rows, new Map(linksFor('X', rows)));
  assert.equal(card!.min_price, 5);
  assert.equal(isCloserSavingsTerm(24, 0), true, 'a tie takes the longer term');
  assert.equal(isCloserSavingsTerm(null, 0), false);
});

test('the item page stats use the same term as the card', () => {
  const sizes = acb.map((product) => ({ product, offers: [] }));
  const stats = freshItemFromStats(
    sizes as unknown as Parameters<typeof freshItemFromStats>[0]
  );
  assert.equal(stats.minPrice, 4.8);
  assert.equal(stats.maxPrice, 4.8);
});

test('terms are read from fields, names and variant keys', () => {
  assert.equal(savingsTermMonths({ variant_key: '12-thang' }), 12);
  assert.equal(savingsTermMonths({ variant_key: 'khong-ky-han' }), 0);
  assert.equal(savingsTermMonths({ variant_name: '1 năm' }), 12);
  assert.equal(savingsTermMonths({ variant_key: '13-18-thang' }), null);
  assert.equal(savingsTermMonths({ variant_key: '256gb' }), null);
});

test('a term is printed on savings rows only', () => {
  assert.equal(
    withSavingsTerm('4,8%/năm', acb[2], 'vi'),
    '4,8%/năm · 12 tháng'
  );
  assert.equal(withSavingsTerm('9 ₫', { variant_name: '256GB' }, 'vi'), '9 ₫');
  assert.equal(
    savingsItemName('VIB Tiết kiệm VND 12 tháng', vib[1]),
    'VIB Tiết kiệm VND 12 tháng'
  );
  for (const label of ['Trên 36 tháng', 'Trên 13 đến dưới 18 tháng']) {
    const row = savingsRow('VietinBank', label, 5.5);
    assert.equal(savingsItemName(row.name, row), row.name);
    assert.equal(savingsItemName(row.name, acb[2]), 'VietinBank Tiết kiệm VND');
  }
});

test('savings copy overrides existing keys and never speaks of cheap prices', () => {
  for (const messages of [vi, en]) {
    const detail = messages.productDetail as Record<string, unknown>;
    for (const [key, text] of Object.entries(messages.savingsDetail)) {
      assert.equal(typeof detail[key], 'string', key);
      assert.doesNotMatch(
        text.replace(/\{[a-zA-Z]+\}/g, ''),
        /rẻ nhất|giảm giá|giá từ|đáy|cheapest|discount|price/i,
        key
      );
    }
  }
});
