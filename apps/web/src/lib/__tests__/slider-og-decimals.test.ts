/**
 * DOS/Rate#2431: the price slider and the OG score text use the locale's
 * decimal sign (vi and cs a comma, en a dot).
 */
import assert from 'node:assert/strict';

import { formatOgScore5 } from '../og-truth-card';
import { formatSliderNumber, sliderValueText } from '../slider-value-text';

// Whole numbers stay as they are.
for (const locale of ['vi', 'en', 'cs'] as const) {
  assert.equal(formatSliderNumber(2, locale), '2');
  assert.equal(formatSliderNumber(0, locale), '0');
}
assert.equal(formatSliderNumber(15), '15');

// A fraction takes the locale's decimal sign, up to two digits.
assert.equal(formatSliderNumber(0.5, 'vi'), '0,5');
assert.equal(formatSliderNumber(0.5, 'cs'), '0,5');
assert.equal(formatSliderNumber(0.5, 'en'), '0.5');
assert.equal(formatSliderNumber(1.25, 'vi'), '1,25');
assert.equal(formatSliderNumber(1.25, 'en'), '1.25');

// The spoken value (aria-valuetext) matches the visible one.
assert.equal(sliderValueText(0.5, 'triệu đồng', 'vi'), '0,5 triệu đồng');
assert.equal(sliderValueText(0.5, 'milionů VND', 'cs'), '0,5 milionů VND');
assert.equal(sliderValueText(0.5, 'million VND', 'en'), '0.5 million VND');
assert.equal(sliderValueText(2, 'triệu đồng', 'vi'), '2 triệu đồng');
assert.equal(sliderValueText(15), '15');

// OG card scores.
assert.equal(formatOgScore5(4.5, 'vi'), '4,5');
assert.equal(formatOgScore5(4.5, 'en'), '4.5');
assert.equal(formatOgScore5(4.5, 'cs'), '4,5');
assert.equal(formatOgScore5(4.26, 'vi'), '4,3');
assert.equal(formatOgScore5(0, 'vi'), '');

console.log('slider-og-decimals tests passed');
