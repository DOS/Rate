import assert from 'node:assert/strict';
import {
  detectProductCondition,
  isActivatedListingTitle,
  isNonNewListingTitle,
} from '../rules/index.js';

function testActivatedAndNonNewListingCondition(): void {
  const activatedTitles = [
    '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
    '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng'.normalize(
      'NFD'
    ),
    'Samsung Galaxy S25 Ultra 256GB kích hoạt t10',
    'Samsung Galaxy S25 Ultra 256GB đã kích hoạt',
    'Samsung Galaxy S25 Ultra 256GB máy kích',
    'iPhone 16 128GB máy kích hoạt',
    'iPhone 16 128GB (máy kích)',
    'iPhone 16 128GB máy kích online',
    'Samsung Galaxy S25 Ultra 256GB active online',
    'iPhone 16 128GB Active Online',
    'iPhone 16 128GB đã kích hoạt tặng ốp lưng',
    'iPhone 16 128GB đã kích hoạt nhận quà',
    'iPhone 16 128GB đã kích hoạt, tặng ốp lưng',
    'iPhone 16 128GB đã kích hoạt giảm 500K',
    '(kích t12), tặng ốp lưng Điện thoại Samsung Galaxy S25 Ultra 256GB',
    '(kích t12) giảm 500K Điện thoại Samsung Galaxy S25 Ultra 256GB',
    'Samsung Galaxy S25 Ultra 256GB kích BH, giảm 500K',
    '(kích BH) tặng cường lực iPhone 16 128GB',
    'iPhone 16 128GB máy kích, tặng sạc',
    'iPhone 16 128GB máy kích tặng ốp lưng',
    'iPhone 16 128GB máy kích giảm 500K',
    '(máy kích) tặng ốp lưng iPhone 16 128GB',
    'Samsung Galaxy S25 Ultra 256GB active online, tặng ốp',
    'Samsung Galaxy S25 Ultra 256GB active online giảm 500K',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (kích t12)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (kích BH)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (đã kích BH)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (máy kích)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (máy kích online)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (active online)',
    'MacBook Air M1 256GB (đã kích hoạt)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền, máy (đã kích hoạt)',
    'iPhone 16 128GB 2 SIM (đã kích hoạt)',
    'iPhone 16 128GB Dual SIM (đã kích hoạt)',
    'iPhone 16 128GB bản eSIM Mỹ LL/A (đã kích hoạt)',
    'Samsung Galaxy A16 2 nano SIM 4G (đã kích hoạt)',
    'iPhone 14 Pro Max eSIM 5G (đã kích hoạt)',
    'Samsung Galaxy S25 Ultra Nano SIM + eSIM 5G (đã kích hoạt)',
    'iPhone 16 tặng SIM 4G (kích t12)',
  ];

  for (const title of activatedTitles) {
    assert.equal(
      isActivatedListingTitle(title),
      true,
      `expected activated title: ${title}`
    );
    assert.equal(
      isNonNewListingTitle(title),
      true,
      `expected non-new title: ${title}`
    );
    assert.equal(
      detectProductCondition(title),
      'like_new_99',
      `expected like_new_99: ${title}`
    );
  }

  const newTitles = [
    'Samsung Galaxy S25 Ultra 12GB/256GB Chính Hãng',
    'iPhone 16 128GB - Kích hoạt tháng 12, tặng Care+',
    'iPhone 16 128GB - Máy kích hoạt tháng 12, tặng Care+',
    'iPhone 16 128GB - Kích hoạt tháng 12 giảm 500K',
    'iPhone 16 128GB - Kích hoạt tháng 12, giảm 500K',
    'iPhone 16 128GB - Kích hoạt tháng 12 - Nhận quà 2 triệu',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (đã kích hoạt)',
    'MacBook Air M4 cài sẵn Office 365 (đã kích hoạt sẵn)',
    'MacBook Pro M3 512GB cài sẵn Windows 11 bản quyền [đã active]',
    'iPhone 16 128GB hỗ trợ active online',
    'iPhone 16 128GB chưa active online',
    'iPhone 16 128GB không bán máy kích',
    'Tivi Samsung 55 inch kích thước 1230 x 707 mm',
    'Máy kích điện 12V 1000W',
    'Máy kích wifi Xiaomi AC1200',
    'Máy tính bảng Samsung Galaxy Tab, máy kích cỡ 11 inch',
    'Samsung Galaxy A16 máy kích hoạt bảo hành điện tử 12 tháng',
    'iPhone 16 Mới 100%, máy kích hoạt khi nhận hàng',
    'iPhone 16 Pro - Máy kích hoạt lần đầu khi mở hộp',
    'iPhone 16 tặng SIM 4G (đã kích hoạt)',
    'iPhone 16 kèm eSIM data (đã kích hoạt)',
    'Điện thoại Samsung Galaxy S25 Ultra thu cũ đổi mới',
  ];

  for (const title of newTitles) {
    assert.equal(
      isActivatedListingTitle(title),
      false,
      `expected non-activated title: ${title}`
    );
    assert.equal(
      isNonNewListingTitle(title),
      false,
      `expected new title: ${title}`
    );
    assert.equal(
      detectProductCondition(title),
      'new',
      `expected new: ${title}`
    );
  }

  // Non-string and empty inputs fail safely to false.
  for (const bad of [null, undefined, 123, {}, [], '', '   ']) {
    assert.equal(isActivatedListingTitle(bad), false);
    assert.equal(isNonNewListingTitle(bad), false);
  }
}

testActivatedAndNonNewListingCondition();
console.log('listing-condition tests passed');
