import assert from 'node:assert/strict';
import { localizeSpecValue, localizedSpecValue } from '../spec-localizer';

// The launch MSRP is stored as text in Vietnamese grouping; the English page
// shows it in the same format as every computed price (DOS/Rate#2636).
function main() {
  console.warn('🧪 Stored MSRP number format suite');

  // en: the number is regrouped, the sign gets its space, the suffix stays.
  assert.equal(
    localizeSpecValue('22.990.000₫ (VN/A)', 'en'),
    '22,990,000 ₫ (VN/A)'
  );
  assert.equal(localizeSpecValue('37.499.000₫', 'en'), '37,499,000 ₫');
  assert.equal(localizeSpecValue('37.499.000 ₫', 'en'), '37,499,000 ₫');
  assert.equal(localizeSpecValue('15.990.000 VND', 'en'), '15,990,000 ₫');
  assert.equal(
    localizeSpecValue('From 8.490.000₫ to 9.990.000₫', 'en'),
    'From 8,490,000 ₫ to 9,990,000 ₫'
  );

  // vi: the stored text stays as it is.
  assert.equal(
    localizeSpecValue('22.990.000₫ (VN/A)', 'vi'),
    '22.990.000₫ (VN/A)'
  );
  assert.equal(localizeSpecValue('37.499.000₫', 'vi'), '37.499.000₫');

  // cs: same grouping rule as the prices, non-breaking spaces.
  assert.equal(
    localizeSpecValue('22.990.000₫ (VN/A)', 'cs'),
    '22 990 000 ₫ (VN/A)'
  );

  // Already in en format, other currencies, other numbers and text with no
  // sign after its digits stay as they are.
  assert.equal(localizeSpecValue('22,990,000 ₫', 'en'), '22,990,000 ₫');
  assert.equal(localizeSpecValue('$999', 'en'), '$999');
  assert.equal(localizeSpecValue('5.000 mAh', 'en'), '5.000 mAh');
  assert.equal(
    localizeSpecValue('Price to be announced', 'en'),
    'Price to be announced'
  );

  // A sign that starts a longer word is not a sign: nothing is rewritten.
  for (const lang of ['en', 'cs']) {
    assert.equal(
      localizeSpecValue('22.990.000 đồng (VN/A)', lang).includes('₫'),
      false
    );
  }
  assert.equal(
    localizeSpecValue('22.990.000 đồng (VN/A)', 'en').includes('22,990,000'),
    false
  );
  assert.equal(localizeSpecValue('1.000 điểm', 'en').includes('₫'), false);
  assert.equal(localizeSpecValue('1.000 điểm', 'en').includes('1,000'), false);
  assert.equal(localizeSpecValue('15.990.000 VNDx', 'en').includes('₫'), false);
  // A sign before punctuation or the end still counts.
  assert.equal(localizeSpecValue('15.990.000đ.', 'en'), '15,990,000 ₫.');

  // The row value carries no language mark: it is the page's language.
  assert.deepEqual(localizedSpecValue('37.499.000₫', 'en'), {
    text: '37,499,000 ₫',
  });

  console.warn('✅ Stored MSRP number format suite passed');
}

main();
