import assert from 'node:assert/strict';
import { formatCustomFieldEntry } from '../custom-fields-display';
import {
  localizeBankSavingsText,
  localizeBankTenorLabel,
} from '../bank-savings-locale';
import { formatProductDisplayTitle } from '../product-display-title';
import { localizeVariantLabel } from '../variant-label-locale';

// Bank savings tenor, channel and names in the page language, from one
// formatter (DOS/Rate#2635). The stored data is Vietnamese; vi is unchanged.
const VI_LETTER_RE =
  /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;

function main() {
  console.warn('🧪 Bank savings locale suite');

  // Tenor labels, en
  const en = (label: string) => localizeBankTenorLabel(label, 'en');
  assert.equal(en('Không kỳ hạn'), 'No term');
  assert.equal(en('1 tháng'), '1 month');
  assert.equal(en('36 tháng'), '36 months');
  assert.equal(en('7 ngày'), '7 days');
  assert.equal(en('14 ngày'), '14 days');
  assert.equal(en('1 ngày'), '1 day');
  assert.equal(en('Dưới 1 tháng'), 'Under 1 month');
  assert.equal(en('1-3 tuần'), '1-3 weeks');
  assert.equal(en('12 months'), '12 months');
  assert.equal(en('2 năm'), '2 years');
  // cs
  assert.equal(localizeBankTenorLabel('1 tháng', 'cs'), '1 měsíc');
  assert.equal(localizeBankTenorLabel('3 tháng', 'cs'), '3 měsíce');
  assert.equal(localizeBankTenorLabel('12 tháng', 'cs'), '12 měsíců');
  // vi keeps the stored text, and a label that is not a tenor is not touched
  assert.equal(localizeBankTenorLabel('12 tháng', 'vi'), null);
  assert.equal(en('12 tháng bảo hành'), null);
  assert.equal(en('Giga'), null);

  // Names and the product line
  assert.equal(
    localizeBankSavingsText(
      'BIDV Tiết kiệm VND 12 tháng Over-the-counter',
      'en'
    ),
    'BIDV VND Savings 12 months Over-the-counter'
  );
  assert.equal(
    localizeBankSavingsText('Tiết kiệm tại quầy', 'en'),
    'Over-the-counter savings'
  );
  assert.equal(
    localizeBankSavingsText('BIDV VND Savings (12 tháng)', 'en'),
    'BIDV VND Savings (12 months)'
  );
  assert.equal(
    localizeBankSavingsText('BIDV Tiết kiệm VND 12 tháng', 'vi'),
    'BIDV Tiết kiệm VND 12 tháng'
  );
  // A phrase inside a longer word is not cut, a month name is not a tenor
  assert.equal(
    localizeBankSavingsText('tháng 12 khuyến mại', 'en'),
    'tháng 12 khuyến mại'
  );

  // A name with words the phrases do not cover stays whole as stored
  assert.equal(
    localizeBankSavingsText('Tiết kiệm Phát Lộc 12 tháng', 'en'),
    'Tiết kiệm Phát Lộc 12 tháng'
  );
  assert.equal(
    localizeBankSavingsText('Tiết kiệm An Sinh', 'en'),
    'Tiết kiệm An Sinh'
  );

  // Cards and the Item page: the variant chips
  assert.equal(localizeVariantLabel('Không kỳ hạn', 'en'), 'No term');
  assert.equal(localizeVariantLabel('12 tháng', 'en'), '12 months');
  assert.equal(localizeVariantLabel('12 tháng', 'vi'), '12 tháng');

  // The product line and the tenor field, as rows
  const line = formatCustomFieldEntry(
    'product_line',
    'Tiết kiệm tại quầy',
    'en'
  );
  assert.equal(line?.value, 'Over-the-counter savings');
  assert.equal(line?.lang, undefined);
  assert.equal(
    formatCustomFieldEntry('product_line', 'Tiết kiệm tại quầy', 'vi')?.value,
    'Tiết kiệm tại quầy'
  );
  assert.equal(
    formatCustomFieldEntry('tenor_label', 'Không kỳ hạn', 'en')?.value,
    'No term'
  );
  assert.equal(
    formatCustomFieldEntry('tenor_label', 'Không kỳ hạn', 'vi')?.value,
    'Không kỳ hạn'
  );

  // One name per Item in a locale: the Item and versus names are the same
  // string, with no Vietnamese letter in en. The Item reads its tenor from the
  // custom field, the versus row has it inside the stored name.
  const item = {
    name: 'Tiết kiệm VND',
    brand: 'BIDV',
    category_slug: 'bank-savings',
    specifications: {
      custom_fields: { tenor_months: 12, account_type: 'counter' },
    },
  };
  const versus = {
    name: 'Tiết kiệm VND 12 tháng',
    brand: 'BIDV',
    category_slug: 'bank-savings',
    specifications: { custom_fields: { account_type: 'counter' } },
  };
  const itemEn = formatProductDisplayTitle(item, 'en');
  const versusEn = formatProductDisplayTitle(versus, 'en');
  assert.equal(itemEn, 'BIDV VND Savings 12 months Over-the-counter');
  assert.equal(versusEn, itemEn);
  assert.equal(VI_LETTER_RE.test(itemEn), false);
  assert.equal(
    formatProductDisplayTitle(versus, 'vi'),
    'BIDV Tiết kiệm VND 12 tháng Tại quầy'
  );

  console.warn('✅ Bank savings locale suite passed');
}

main();
