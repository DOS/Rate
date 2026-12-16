/**
 * Verification Suite for Open-Core Intelligence Layer (@repo/crawlers):
 * - Multi-Category Detection (smartphones, tablets, laptops, smartwatches, earbuds)
 * - RAM/ROM Disambiguation & Identity Safety (:unknown + needs_review)
 * - 10-Field-Groups Benchmark Enrichment & Zod Schema Conformance
 */
import { assertLinearTime, REDOS_LINEAR_OPTIONS } from './timing.js';
import assert from 'node:assert/strict';
import { ProductSpecificationsSchema } from '@repo/shared-data';
import { ProductNormalizer, detectCategorySlug } from '../product-normalizer.js';
import { FLAGSHIP_DEVICES_TO_SEED } from '../flagship-seed-data.js';
import type { ShopeeProduct } from '../types.js';

function createDummyShopeeProduct(title: string, priceMin = 25990000): ShopeeProduct {
  return {
    itemId: '10001',
    shopId: '20001',
    title,
    priceMin,
    priceMax: priceMin,
    priceBeforeDiscount: Math.round(priceMin * 1.1),
    currency: 'VND',
    stock: 20,
    historicalSold: 150,
    ratingStar: 4.9,
    ratingCount: 85,
    images: ['https://rate.vn/img/placeholder.png'],
    models: [{ modelId: 'm-1', name: 'Titan Tự Nhiên', price: priceMin, stock: 10 }],
    attributes: [],
    shop: {
      shopId: '20001',
      name: 'Official Flagship Store',
      isMall: true,
      ratingStar: 4.95,
      followerCount: 150000,
      location: 'TP. Hồ Chí Minh',
    },
    reviews: [],
    url: 'https://shopee.vn/product/20001/10001',
  };
}

async function runSuite() {
  console.log('🧪 Running @repo/crawlers Open-Core Multi-Category Normalizer Suite...');
  const normalizer = new ProductNormalizer();

  // 1. Canonical 5-Category Detection
  assert.equal(
    detectCategorySlug('Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng'),
    'smartphones'
  );
  assert.equal(detectCategorySlug('Máy tính bảng Apple iPad Pro M4 11 inch WiFi 256GB'), 'tablets');
  assert.equal(detectCategorySlug('Laptop Apple MacBook Air M3 13 inch 16GB RAM 512GB'), 'laptops');
  assert.equal(
    detectCategorySlug('Đồng hồ thông minh Apple Watch Ultra 2 49mm GPS + Cellular'),
    'smartwatches'
  );
  assert.equal(
    detectCategorySlug('Tai nghe Bluetooth Apple AirPods Pro 2 MagSafe USB-C'),
    'earbuds'
  );
  assert.equal(detectCategorySlug('Tai nghe chống ồn Sony WF-1000XM5 Chính hãng'), 'earbuds');
  console.log('  ✅ [1/5] 5-Category Canonical Detection passed');

  // 2. RAM/ROM Disambiguation & Ambiguity Safety
  const s24 = normalizer.normalize(
    createDummyShopeeProduct('Điện thoại Samsung Galaxy S24 Ultra 12GB RAM 512GB')
  );
  assert.equal(s24.category_slug, 'smartphones');
  assert.equal(s24.brand, 'Samsung');
  assert.equal(s24.storage_gb, 512);
  assert.equal(s24.ram_gb, 12);
  assert.equal(s24.model_key, 'samsung:galaxy-s24-ultra:512gb');
  assert.equal(s24.needs_review, false);
  assert.equal(s24.is_benchmark_enriched, true);

  const a55ExplicitRom = normalizer.normalize(
    createDummyShopeeProduct('Samsung Galaxy A55 ROM 256GB RAM 8GB Chính hãng')
  );
  assert.equal(a55ExplicitRom.storage_gb, 256);
  assert.equal(a55ExplicitRom.model_key, 'samsung:galaxy-a55:256gb');
  assert.equal(a55ExplicitRom.needs_review, false);

  const ambiguous = normalizer.normalize(
    createDummyShopeeProduct('Điện thoại Samsung Galaxy S24 Ultra 256GB / 512GB')
  );
  assert.equal(ambiguous.storage_gb, null);
  assert.equal(ambiguous.model_key, 'samsung:galaxy-s24-ultra:unknown');
  assert.equal(ambiguous.needs_review, true);

  // Laptop spec lists separate RAM and storage with commas (DOS/Rate#588).
  const zenbookSpecList = normalizer.normalize(
    createDummyShopeeProduct(
      'Laptop Asus Zenbook S 14 UX5406SA - PV140WS (Ultra 7 258V, 32GB, 1TB, 2.8K OLED Touch, Win11)'
    )
  );
  assert.equal(zenbookSpecList.storage_gb, 1024);
  assert.equal(zenbookSpecList.model_key, 'asus:zenbook-s-14:1024gb');
  assert.equal(
    normalizer.normalize(
      createDummyShopeeProduct('Asus Zenbook S 14 UX5406SA Ultra 7 258V 32GB 1TB')
    ).model_key,
    zenbookSpecList.model_key,
    'comma and space separated spec lists key the same'
  );
  assert.equal(
    normalizer.normalize(
      createDummyShopeeProduct('Điện thoại Samsung Galaxy S24 Ultra 256GB, 512GB')
    ).storage_gb,
    null,
    'two storage sizes separated by a comma stay ambiguous'
  );
  // Accepted trade-off: a small size before a large one reads as RAM + storage
  // whatever the separator, exactly as "32GB 64GB" already did.
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('Điện thoại Samsung Galaxy A15 4GB, 128GB'))
      .storage_gb,
    128
  );
  // Brand and model keys of the generic model fallback (DOS/Rate#761, #762).
  const keyOf = (title: string) => normalizer.normalize(createDummyShopeeProduct(title)).model_key;
  const brandOf = (title: string) => normalizer.normalize(createDummyShopeeProduct(title)).brand;
  const nameOf = (title: string) => normalizer.normalize(createDummyShopeeProduct(title)).name;
  // "Vivobook" / "Vivo Book" are Asus and Garmin's Vivo lines are Garmin; vivo phones stay vivo.
  assert.equal(
    keyOf('Laptop Asus Vivobook 14 X1407AA-LY360W (Ultra 5-325/ 16GB/ 512GB/ Windows 11 Home)'),
    'asus:vivobook-14-x1407aa-ly360w:512gb'
  );
  assert.equal(keyOf('ASUS Vivobook S 14 OLED S5406SA 512GB'), 'asus:vivobook-s-14:512gb');
  assert.equal(brandOf('Laptop ASUS Vivo Book 15 X1504 512GB'), 'Asus');
  assert.equal(brandOf('Laptop Vivo Book 15 X1504 512GB'), 'Asus');
  assert.equal(keyOf('Điện thoại vivo V40 5G 12GB/256GB'), 'vivo:v40:256gb');
  assert.equal(keyOf('Đồng hồ Vivoactive 5 GPS'), 'garmin:vivoactive-5:unknown');
  assert.equal(brandOf('Vòng đeo tay Vivosmart 5'), 'Garmin');
  // Every Garmin Vivo line is Garmin, and the "Vòng đeo tay" prefix is dropped (DOS/Rate#774).
  assert.equal(keyOf('Vòng đeo tay Vivosmart 5'), 'garmin:vivosmart-5:unknown');
  assert.equal(keyOf('Vòng đeo tay thông minh Garmin Vivosmart 5'), 'garmin:vivosmart-5:unknown');
  assert.equal(keyOf('Vòng đeo tay Vivofit 4'), 'garmin:vivofit-4:unknown');
  assert.equal(keyOf('Đồng hồ Vivosport'), 'garmin:vivosport:unknown');
  assert.equal(brandOf('Vivolife'), 'Garmin');
  // They are smartwatches, as smart bands are; "Vòng tay thông minh" is dropped too.
  const categoryOf = (title: string) =>
    normalizer.normalize(createDummyShopeeProduct(title)).category_slug;
  assert.equal(categoryOf('Vòng đeo tay Vivofit 4'), 'smartwatches');
  assert.equal(categoryOf('Đồng hồ Vivoactive 5 GPS'), 'smartwatches');
  assert.equal(categoryOf('Vòng tay thông minh Xiaomi Mi Band 8'), 'smartwatches');
  assert.equal(keyOf('Vòng tay thông minh Xiaomi Mi Band 8'), 'xiaomi:mi-band-8:unknown');
  assert.equal(categoryOf('Điện thoại vivo V40 5G 12GB/256GB'), 'smartphones');
  // "Vivo Book" with a space is a laptop like "Vivobook", "Laptop" in the title or not.
  assert.equal(categoryOf('ASUS Vivo Book 15 X1504 512GB'), 'laptops');
  assert.equal(categoryOf('ASUS Vivobook 15 X1504 512GB'), 'laptops');
  // "Vivo Book 15" keys like "Vivobook 15".
  assert.equal(keyOf('Laptop ASUS Vivo Book 15 X1504 512GB'), 'asus:vivobook-15-x1504:512gb');
  assert.equal(
    keyOf('Laptop ASUS Vivo Book 15 X1504 512GB'),
    keyOf('Laptop ASUS Vivobook 15 X1504 512GB')
  );
  // Xiaomi's "Mipad" and "Mi Pad" are no Apple iPad, and they are tablets (DOS/Rate#826).
  const mipad5 = 'Xiaomi Mipad 5 Pro 12.4 Tablet, 8G/256G Ram, Mi Pad 5 Pro 12.4 - Imported Goods';
  assert.equal(brandOf(mipad5), 'Xiaomi');
  assert.match(keyOf(mipad5), /^xiaomi:/);
  assert.equal(
    brandOf('Máy tính bảng Xiaomi Mi Pad 5 Mipad 5 Ram 6G /128Gb likenew Hàng Nhập khẩu'),
    'Xiaomi'
  );
  assert.equal(brandOf('Mipad 5 Pro 128GB'), 'Xiaomi');
  assert.equal(keyOf('Mi pad 6 8GB 256GB'), 'xiaomi:mi-pad-6:256gb');
  assert.equal(categoryOf('Mi pad 6 8GB 256GB'), 'tablets');
  assert.equal(categoryOf('Mipad 5 Pro 128GB'), 'tablets');
  // An iPad after a space or punctuation is still Apple; "Kami Pad" is no Xiaomi.
  assert.equal(keyOf('Apple iPad A16 11 inch 2025 Wifi 128GB'), 'apple:ipad-a16:128gb');
  assert.equal(brandOf('(iPad Air M4) 256GB'), 'Apple');
  assert.equal(brandOf('Ốp lưng cho iPad/Mipad 5'), 'Apple');
  assert.equal(brandOf('Kami Pad 5 128GB'), 'Khác');
  // A size written apart ends the model like one written together (DOS/Rate#815).
  assert.equal(
    keyOf('Samsung Galaxy S24 Ultra 256 GB Chính hãng'),
    keyOf('Samsung Galaxy S24 Ultra 256GB Chính hãng')
  );
  assert.equal(
    keyOf('Samsung Galaxy S24 Ultra 256 GB Chính hãng'),
    'samsung:galaxy-s24-ultra:256gb'
  );
  assert.equal(keyOf('Xiaomi 14 Ultra 1 TB'), 'xiaomi:14-ultra:1024gb');
  // Only the number right before the unit ends the model.
  assert.equal(keyOf('Xiaomi 14 Ultra 512 GB'), 'xiaomi:14-ultra:512gb');
  // "ProMax" written together is "Pro Max", for iPhones and the generic fallback.
  assert.equal(keyOf('iPhone 16 ProMax 256GB'), 'apple:iphone-16-pro-max:256gb');
  assert.equal(keyOf('iphone 16 promax 256gb'), 'apple:iphone-16-pro-max:256gb');
  assert.equal(keyOf('iPhone 16ProMax 256GB'), 'apple:iphone-16-pro-max:256gb');
  assert.equal(keyOf('iPhone 16Plus 128GB'), 'apple:iphone-16-plus:128gb');
  assert.equal(keyOf('iPhone 16e 128GB'), 'apple:iphone-16e:128gb');
  assert.equal(keyOf('Xiaomi 17 ProMax 512GB'), keyOf('Xiaomi 17 Pro Max 512GB'));
  // "Max" after "Pro" stays past the 4-token cap: the Pro Max is not the Pro.
  assert.equal(keyOf('Xiaomi Redmi Note 17 Pro Max 512GB'), 'xiaomi:redmi-note-17-pro-max:512gb');
  assert.equal(keyOf('Xiaomi Redmi Note 17 ProMax 512GB'), 'xiaomi:redmi-note-17-pro-max:512gb');
  assert.equal(keyOf('Xiaomi Redmi Note 17 Pro 512GB'), 'xiaomi:redmi-note-17-pro:512gb');
  // A tier word written apart from the model number, or behind a separator, stays part of
  // the model (DOS/Rate#1090). Labeled fixtures: title -> correct key.
  const tierWordSpellings: Array<[string, string]> = [
    ['Apple iPhone 15+ 128GB', 'apple:iphone-15-plus:128gb'],
    ['iPhone 15 + 128GB', 'apple:iphone-15-plus:128gb'],
    ['Samsung Galaxy S24 + 256GB', 'samsung:galaxy-s24-plus:256gb'],
    ['Samsung Galaxy S24 +', 'samsung:galaxy-s24-plus:unknown'],
    ['Samsung Galaxy Tab S 9 Ultra 256GB', 'samsung:galaxy-tab-s9-ultra:256gb'],
    ['Samsung Galaxy S 24 Ultra 512GB', 'samsung:galaxy-s24-ultra:512gb'],
    ['iPhone 15 - ProMax', 'apple:iphone-15-pro-max:unknown'],
    ['iPhone 15 (ProMax) 256GB', 'apple:iphone-15-pro-max:256gb'],
    ['iPhone 15 - Pro Max 256GB', 'apple:iphone-15-pro-max:256gb'],
    ['Samsung Galaxy S24 - Ultra 256GB', 'samsung:galaxy-s24-ultra:256gb'],
    ['Xiaomi Redmi Note 13 (Pro) 256GB', 'xiaomi:redmi-note-13-pro:256gb'],
    // Spellings that already keyed right keep their keys.
    ['Samsung Galaxy S24+ 256GB', 'samsung:galaxy-s24-plus:256gb'],
    ['Samsung Galaxy S24 Plus 256GB', 'samsung:galaxy-s24-plus:256gb'],
    ['iPhone 15 ProMax 256GB', 'apple:iphone-15-pro-max:256gb'],
    ['iPhone 15 Plus 128GB', 'apple:iphone-15-plus:128gb'],
    ['Samsung Galaxy Tab S9 Ultra 256GB', 'samsung:galaxy-tab-s9-ultra:256gb'],
    ['Samsung Galaxy S24 256GB', 'samsung:galaxy-s24:256gb'],
    ['iPhone 15 128GB', 'apple:iphone-15:128gb'],
    // A "+" before a gift or a word is not a Plus model (DOS/Rate#597).
    // The gift no longer joins the model either (DOS/Rate#1429).
    ['Samsung Galaxy A55 + Tặng ốp', 'samsung:galaxy-a55:unknown'],
    ['iPhone 15 128GB + Ốp lưng', 'apple:iphone-15:128gb'],
    ['iPhone 15 + Tặng sạc', 'apple:iphone-15:unknown'],
    ['Combo iPhone 15 + AirPods', 'apple:iphone-15:unknown'],
    ['Combo iPhone 15+AirPods', 'apple:iphone-15:unknown'],
    ['Samsung Galaxy Tab S9 - Ultra 2-in-1 case 256GB', 'samsung:galaxy-tab-s9:256gb'],
    ['iPhone 15 - Pro Max 8/256GB', 'apple:iphone-15-pro-max:256gb'],
    ['iPhone 15 + Ốp lưng 128GB', 'apple:iphone-15:128gb'],
    // A network after the "+" still ends the name; so does a "+" after "Pro".
    ['Samsung Galaxy S24 + 5G', 'samsung:galaxy-s24-plus:unknown'],
    ['Xiaomi Redmi Note 13 Pro + 5G 256GB', 'xiaomi:redmi-note-13-pro-plus:256gb'],
    ['Samsung Galaxy S24 + 5G 256GB', 'samsung:galaxy-s24-plus:256gb'],
    ['Samsung Galaxy S24 +256GB', 'samsung:galaxy-s24-plus:256gb'],
    ['Samsung Galaxy S24 (Ultra)256GB', 'samsung:galaxy-s24-ultra:256gb'],
    // A tier word that starts an accessory or gift phrase is not the model's.
    ['iPhone 15 + Free case 128GB', 'apple:iphone-15:128gb'],
    ['Samsung Galaxy S24 + (Free case) 256GB', 'samsung:galaxy-s24:256gb'],
    ['Samsung Galaxy Tab S9 - Ultra slim case 256GB', 'samsung:galaxy-tab-s9:256gb'],
  ];
  for (const [title, expectedKey] of tierWordSpellings) {
    assert.equal(keyOf(title), expectedKey, title);
  }
  // A RAM/ROM pair written "8 + 256GB" is not a Plus model.
  assert.doesNotMatch(keyOf('Samsung Galaxy A55 8 + 256GB'), /plus/);
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('Apple iPhone 15+ 128GB')).model,
    'iPhone 15 Plus'
  );
  // Sony's WF/WH-1000XM line with or without the hyphen.
  assert.equal(keyOf('Tai nghe TWS Sony WF1000XM5'), keyOf('Tai nghe TWS Sony WF-1000XM5'));
  assert.equal(keyOf('Tai nghe TWS Sony WF1000XM5'), 'sony:wf-1000xm5:unknown');
  assert.equal(keyOf('Sony WH1000XM6 Bluetooth'), 'sony:wh-1000xm6:unknown');
  assert.equal(brandOf('Tai nghe WF1000XM5'), 'Sony');
  assert.equal(categoryOf('Sony WF1000XM5'), 'earbuds');
  // Without the hyphen it needs the "XM": other "Wh1000" strings are not Sony.
  assert.equal(brandOf('Laptop Lenovo ThinkPad 50Wh1000 16 GB'), 'Lenovo');
  assert.equal(brandOf('Huawei FreeBuds WH1000'), 'Huawei');
  // Apple lines no pattern knew are not iPhones (DOS/Rate#817).
  assert.equal(
    keyOf('iPad A16 Wifi 128GB 2025 | Chính hãng Apple Việt Nam'),
    'apple:ipad-a16:128gb'
  );
  assert.equal(keyOf('Apple iPad (A16) Wi-Fi 128GB'), 'apple:ipad-a16:128gb');
  assert.equal(keyOf('Apple iPad Gen 10 64GB'), keyOf('Apple iPad 10 64GB'));
  assert.equal(
    keyOf('MacBook Neo 13 inch A18 Pro 2026 6CPU 5GPU 8GB 256GB'),
    'apple:macbook-neo:256gb'
  );
  assert.equal(categoryOf('MacBook Neo 13 inch A18 Pro 2026 6CPU 5GPU 8GB 256GB'), 'laptops');
  assert.equal(keyOf('iPhone Air 256GB'), 'apple:iphone-air:256gb');
  assert.equal(keyOf('iPhone Duo 512GB'), 'apple:iphone-duo:512gb');
  // An A16 or later chip after the screen size or generation names the base iPad; an
  // earlier chip leaves the generation.
  assert.equal(keyOf('Apple iPad 11 inch (A16) 128GB'), 'apple:ipad-a16:128gb');
  assert.equal(keyOf('iPad 11 (A16) WiFi 128GB - Hàng Chính Hãng'), 'apple:ipad-a16:128gb');
  assert.equal(keyOf('Apple iPad Gen 11 A16 128GB'), 'apple:ipad-a16:128gb');
  assert.equal(keyOf('iPad 11-inch (A16) 128GB'), 'apple:ipad-a16:128gb');
  assert.equal(keyOf('iPad Gen 10 (A14 Bionic) 64GB'), keyOf('Apple iPad 10 64GB'));
  assert.equal(keyOf('Apple iPad 10.9 inch (A14) 64GB'), keyOf('Apple iPad 10 64GB'));
  assert.equal(keyOf('MacBook Neoprene Sleeve 13 inch'), 'apple:macbook:unknown');
  // Apple keys still merged or split wrongly (DOS/Rate#819). Labeled fixtures: title -> key.
  const appleKeys819: Array<[string, string]> = [
    // iPad Air generations without a chip are separate models; the 6th and 7th are the
    // M2 and M3 Airs, keyed like the titles that name the chip.
    ['iPad Air 4 64GB', 'apple:ipad-air-4:64gb'],
    ['iPad Air 5 64GB', 'apple:ipad-air-5:64gb'],
    ['Apple iPad Air (5th generation) Wi-Fi 64GB', 'apple:ipad-air-5:64gb'],
    ['Apple iPad Air 6 128GB', 'apple:ipad-air-m2:128gb'],
    ['iPad Air 11 inch M2 128GB', 'apple:ipad-air-m2-11:128gb'],
    ['iPad Air 13 M3 256GB', 'apple:ipad-air-m3-13:256gb'],
    ['iPad Air 128GB', 'apple:ipad-air:128gb'],
    ['iPad Air 5 M1 64GB', 'apple:ipad-air-m1:64gb'],
    ['iPad Air M1 64GB', 'apple:ipad-air-m1:64gb'],
    ['iPad 10 64GB - Tặng bao da dùng chung iPad A16', 'apple:ipad-10:64gb'],
    ['Tai nghe Sony WH-1000XM5 cho Mac mini M4', 'sony:wh-1000xm5:unknown'],
    ['Mac mini 2018 256GB', 'apple:mac-mini-2018:256gb'],
    ['iPad Air 4G 64GB', 'apple:ipad-air:64gb'],
    // An A16 or later chip anywhere after the size or generation names the base iPad, and
    // the 11th generation is the iPad (A16).
    ['iPad 11 2025 A16 128GB', 'apple:ipad-a16:128gb'],
    ['iPad 11 inch Wifi A16 128GB', 'apple:ipad-a16:128gb'],
    ['iPad Gen 11 128GB', 'apple:ipad-a16:128gb'],
    ['iPad (11th generation) 128GB', 'apple:ipad-a16:128gb'],
    ['Apple iPad 10 64GB', 'apple:ipad-10:64gb'],
    // Only the first A-chip counts, and not past another iPad or a comparison.
    ['iPad 10 64GB so sánh với iPad A16', 'apple:ipad-10:64gb'],
    ['iPad 9 64GB chip A13 - A16 sắp về', 'apple:ipad-9:64gb'],
    // "iPad 11 Pro" is the 11-inch Pro, not the 11th generation.
    ['iPad 11 Pro M4 256GB', 'apple:ipad-pro-m4-11:256gb'],
    // Apple lines with no pattern of their own are not iPhones.
    ['Apple TV 4K (3rd generation) 128GB', 'apple:tv-4k-3:128gb'],
    ['Apple Vision Pro 256GB', 'apple:vision-pro:256gb'],
    ['Mac mini M4 256GB', 'apple:mac-mini-m4:256gb'],
    ['Apple iMac M4 24 inch 256GB', 'apple:imac-m4:256gb'],
    ['Mac Studio M4 Max 512GB', 'apple:mac-studio-m4-max:512gb'],
    ['Loa Apple HomePod mini', 'apple:homepod-mini:unknown'],
    // An app the product supports sets no brand: a TV naming "Apple TV" is the TV's
    // brand, never `apple:tv`; an Apple product naming Siri stays itself (DOS/Rate#1195),
    // and Wave E1 TVs extract LG and manufacturer SKU model keys (#1901).
    ['Smart Tivi Samsung 4K 55 inch UA55DU7000 hỗ trợ Apple TV', 'samsung:ua55du7000:unknown'],
    [
      'Smart Tivi Samsung QLED 4K 65 inch QA65Q60D tích hợp Apple TV, AirPlay 2',
      'samsung:qa65q60d:unknown',
    ],
    ['Google Tivi Sony 4K 55 inch K-55S30 có ứng dụng Apple TV', 'sony:k-55s30:unknown'],
    ['Smart Tivi Samsung 55 inch Apple TV Netflix YouTube', 'samsung:smart-tivi-55:unknown'],
    ['Tivi LG OLED 55 inch hỗ trợ Apple AirPlay', 'lg:tivi-oled-55:unknown'],
    ['Apple TV 4K hỗ trợ Siri 64GB', 'apple:tv-4k:64gb'],
    ['Loa Apple HomePod mini hỗ trợ Apple Music', 'apple:homepod-mini:unknown'],
    ['iPad Air M2 tặng Apple TV+', 'apple:ipad-air-m2:unknown'],
    // The "+" of "Apple TV+" goes with it, never a Plus model.
    ['iPhone 16 hỗ trợ Apple TV+ 128GB', 'apple:iphone-16:128gb'],
    ['Loa Samsung HW-Q990D hỗ trợ: Apple AirPlay 2', 'samsung:loa-samsung-hw-q990d:unknown'],
    // An Apple TV box sold as a "Smart TV" box names no other TV brand and stays the box.
    ['Apple TV 4K 64GB - Smart TV Box with Siri Remote', 'apple:tv-4k:64gb'],
    ['Smart TV Apple TV 4K 128GB bản Wifi', 'apple:tv-4k:128gb'],
    // A bundled Magic Keyboard after the name keeps the iMac.
    ['Apple iMac M4 24 inch 256GB kèm Magic Keyboard', 'apple:imac-m4:256gb'],
    ['iMac M4 24 inch 16GB 256GB Magic Keyboard Touch ID', 'apple:imac-m4:256gb'],
    // A generation or year after the line keeps generations apart.
    ['Apple HomePod 2', 'apple:homepod-2:unknown'],
    ['Apple HomePod (2nd generation)', 'apple:homepod-2:unknown'],
    ['Apple TV 4K 2022 128GB', 'apple:tv-4k-3:128gb'],
    ['Apple TV 4K (2022) 128GB', 'apple:tv-4k-3:128gb'],
    // Generation words, Roman numerals, chips and part numbers name the generation too
    // (DOS/Rate#1194).
    ['Apple TV 4K thế hệ 3 Wi-Fi 64GB', 'apple:tv-4k-3:64gb'],
    ['Apple TV 4K Gen 3 Wi-Fi + Ethernet 128GB', 'apple:tv-4k-3:128gb'],
    ['Apple TV 4K 3rd Gen 128GB', 'apple:tv-4k-3:128gb'],
    ['Apple TV 4K (A15) 64GB', 'apple:tv-4k-3:64gb'],
    ['Apple TV 4K chip A15 Bionic 128GB', 'apple:tv-4k-3:128gb'],
    ['Apple TV 4K MN873 64GB', 'apple:tv-4k-3:64gb'],
    ['Apple TV 4K Wi-Fi 64GB MN873SA/A', 'apple:tv-4k-3:64gb'],
    ['Apple MN873SA/A', 'apple:tv-4k-3:unknown'],
    ['Apple TV 4K II 32GB', 'apple:tv-4k-2:32gb'],
    ['Apple TV 4K (A12) 32GB', 'apple:tv-4k-2:32gb'],
    ['Apple TV 4K 64GB', 'apple:tv-4k:64gb'],
    // A stated generation wins over a chip or part number.
    ['Apple TV 4K 2022 Wi-Fi 64GB MXH02', 'apple:tv-4k-3:64gb'],
    ['AirPods Pro II', 'apple:airpods-pro-2:unknown'],
    // H2 is in the AirPods Pro 2 and 3 alike: it names no Pro generation.
    ['AirPods Pro (H2)', 'apple:airpods-pro:unknown'],
    ['AirPods Pro MTJV3', 'apple:airpods-pro-2:unknown'],
    ['Apple TV 4K MN873SA', 'apple:tv-4k-3:unknown'],
    // A parenthesised generation word reads like a bare one.
    ['AirPods (thế hệ thứ 3)', 'apple:airpods-3:unknown'],
    ['Apple Watch Ultra (thế hệ thứ 2)', 'apple:watch-ultra-2:64gb'],
    ['Apple Watch SE (thế hệ thứ 2) 40mm', 'apple:watch-se-2-40mm:unknown'],
    ['Apple TV 4K (Gen 3) 64GB', 'apple:tv-4k-3:64gb'],
    // A chip or part number of a bundled or fitted accessory names nothing.
    [
      'Tai nghe Apple AirPods Pro chip H1 + ốp silicon tương thích MTJV3',
      'apple:airpods-pro:unknown',
    ],
    ['Combo iPad Gen 10 + Apple Pencil 1 MQLY3', 'apple:ipad-10:unknown'],
    // A stylus that does not say "Apple Pencil" is not one; it is an accessory for the
    // iPad, so it gets no key (DOS/Rate#1505).
    ['Bút cảm ứng Stylus Pencil Gen 2 cho iPad Gen 9', 'apple:unkeyed:unknown'],
    ['AirPods (H2)', 'apple:airpods-4:unknown'],
    ['AirPods thế hệ 3', 'apple:airpods-3:unknown'],
    ['HomePod thế hệ 2', 'apple:homepod-2:unknown'],
    ['HomePod 2nd Gen', 'apple:homepod-2:unknown'],
    ['iPad thế hệ 10 64GB', 'apple:ipad-10:64gb'],
    ['iPad Air thế hệ 5 64GB', 'apple:ipad-air-5:64gb'],
    ['iPad mini thế hệ 6 64GB', 'apple:ipad-mini-6:64gb'],
    ['iPhone SE thế hệ 3 64GB', 'apple:iphone-se-3:64gb'],
    ['iPhone SE 3rd Gen 64GB', 'apple:iphone-se-3:64gb'],
    ['Apple Watch SE thế hệ 2 40mm', 'apple:watch-se-2-40mm:unknown'],
    ['Apple Watch Ultra II 49mm', 'apple:watch-ultra-2:64gb'],
    // An Apple Pencil is its own line, never the iPhone fallback, nor the iPad it fits.
    ['Apple Pencil 2', 'apple:pencil-2:unknown'],
    ['Apple Pencil thế hệ 2', 'apple:pencil-2:unknown'],
    ['Apple Pencil (2nd generation)', 'apple:pencil-2:unknown'],
    ['Apple Pencil MU8F2ZA/A', 'apple:pencil-2:unknown'],
    ['Apple Pencil 2 cho iPad Air M2', 'apple:pencil-2:unknown'],
    ['Apple Pencil Pro', 'apple:pencil-pro:unknown'],
    ['Apple Pencil (USB-C)', 'apple:pencil-usb-c:unknown'],
    ['Vision Pro 256GB', 'apple:vision-pro:256gb'],
    // A chip named for a bundled accessory is not the Air's.
    ['iPad Air 5 64GB + ốp lưng cho iPad Pro M4', 'apple:ipad-air-5:64gb'],
    // Another brand, or a title that only names what it fits, is not an Apple desktop.
    ['Ốp Samsung Galaxy S24 imac', 'samsung:unkeyed:unknown'],
    // An accessory gets no key (DOS/Rate#1505); the model it fits is checked by name below.
    ['Ốp lưng iPhone cho iPhone 15 Pro Max', 'apple:unkeyed:unknown'],
    ['Bao da iPad cho iPad Air 5', 'apple:unkeyed:unknown'],
    // An iPhone named only as what an accessory fits is not the product.
    ['Tai nghe AirPods Pro 2 cho iPhone Air', 'apple:airpods-pro-2:unknown'],
    ['Tai nghe AirPods Pro 2 cho iPhone 17', 'apple:airpods-pro-2:unknown'],
    ['iPhone 17 256GB', 'apple:iphone-17:256gb'],
    // A case size is no Watch Ultra generation.
    ['Apple Watch Ultra 49mm', 'apple:watch-ultra:unknown'],
    ['Apple Watch Ultra 49mm Titan', 'apple:watch-ultra:unknown'],
    ['Apple Watch Ultra', 'apple:watch-ultra:unknown'],
    ['Apple Watch Ultra 2 49mm', 'apple:watch-ultra-2:64gb'],
    ['Apple Watch Ultra 3 49mm', 'apple:watch-ultra-3:64gb'],
    // The 2020 and 2022 iPhone SE are the 2nd and 3rd generation.
    ['iPhone SE (2022) 64GB', 'apple:iphone-se-3:64gb'],
    ['iPhone SE 2022 64GB', 'apple:iphone-se-3:64gb'],
    ['iPhone SE 3 64GB', 'apple:iphone-se-3:64gb'],
    ['iPhone SE (3rd generation) 64GB', 'apple:iphone-se-3:64gb'],
    ['iPhone SE 2020 64GB', 'apple:iphone-se-2:64gb'],
    ['iPhone SE 2 64GB', 'apple:iphone-se-2:64gb'],
  ];
  for (const [title, expectedKey] of appleKeys819) {
    assert.equal(keyOf(title), expectedKey, title);
  }
  // An Apple line sold in more than one size keys each size apart (DOS/Rate#1113).
  // Labeled fixtures: title -> key.
  const appleSizeKeys1113: Array<[string, string]> = [
    // The names of the published masters key to their stored keys.
    ['Apple iPad Pro M5 11 inch 256GB', 'apple:ipad-pro-m5-11:256gb'],
    ['Apple MacBook Pro M4 Pro 14 inch 512GB', 'apple:macbook-pro-m4-pro-14:512gb'],
    ['Apple Watch Series 11 46mm GPS 64GB', 'apple:watch-series-11-46mm:64gb'],
    // The other size is another product.
    ['iPad Pro M4 13 inch 512GB', 'apple:ipad-pro-m4-13:512gb'],
    // A bundle word inside the product's own part keeps its size (DOS/Rate#1263).
    ['iPad Pro M4 kèm bút 13 inch WiFi 256GB', 'apple:ipad-pro-m4-13:256gb'],
    ['MacBook Air M3 kèm chuột 15 inch 16GB 512GB', 'apple:macbook-air-m3-15:512gb'],
    ['iPad Pro M4 | tặng bút 13 inch WiFi 256GB', 'apple:ipad-pro-m4-13:256gb'],
    ['MacBook Air M3, kèm chuột 15 inch 16GB 512GB', 'apple:macbook-air-m3-15:512gb'],
    ['iPad Pro M4 11 inch tặng bao da 13 inch 256GB', 'apple:ipad-pro-m4-11:256gb'],
    // "bao test" (guaranteed testing) is no accessory.
    ['iPad Pro M4 kèm bao test 13 inch WiFi 256GB', 'apple:ipad-pro-m4-13:256gb'],
    // A size only the gift names: an 11 inch case fits the 11 inch iPad (DOS/Rate#1277).
    ['iPad Pro M4 Wifi kèm bao da 11 inch 256GB', 'apple:ipad-pro-m4-11:256gb'],
    ['MacBook Air tặng ốp 13 inch M4 16GB 512GB', 'apple:macbook-air-m4-13:512gb'],
    // For an iPad or a MacBook, a "vỏ"/"hộp" gift is an accessory whatever its material.
    ['iPad Pro M4 13 kèm vỏ nhôm 11 inch 256GB', 'apple:ipad-pro-m4-13:256gb'],
    ['MacBook Air M4 13 kèm hộp 15 inch 16GB 512GB', 'apple:macbook-air-m4-13:512gb'],
    // A bare size before a Vietnamese word is still the product's, never the gift's
    // (DOS/Rate#1291).
    ['MacBook Air M3 13 tặng túi 15 inch', 'apple:macbook-air-m3-13:unknown'],
    ['MacBook Air M3 13 hãng tặng túi 15 inch', 'apple:macbook-air-m3-13:unknown'],
    ['iPad Pro M4 13 tặng ốp 11 inch', 'apple:ipad-pro-m4-13:unknown'],
    // A size the reader does not take ("10.9") or a gift listing several sizes: no size.
    ['iPad Air 10.9 tặng ốp 11 inch', 'apple:ipad-air:unknown'],
    ['iPad Pro M4 tặng ốp 11 inch/13 inch', 'apple:ipad-pro-m4:unknown'],
    ['iPad Pro M4 tặng ốp 11 inch / 11.0 inch', 'apple:ipad-pro-m4-11:unknown'],
    ['iPad Pro M4 tặng ốp 11 inch, 13 inch', 'apple:ipad-pro-m4:unknown'],
    ['MacBook Pro M4 512GB macOS 14 tặng túi 16 inch', 'apple:macbook-pro-m4-16:512gb'],
    // Warranty, return days, battery hours, a discount, RAM, an OS version or a charger's
    // watts are no screen size: the gift's size still stands in.
    ['iPad Air M2 128GB Chính hãng BH 12 tháng tặng ốp 11 inch', 'apple:ipad-air-m2-11:128gb'],
    ['iPad Air M2 128GB Đổi trả 15 ngày tặng ốp 11 inch', 'apple:ipad-air-m2-11:128gb'],
    ['iPad Pro M4 256GB Pin 10 giờ tặng bao da 13 inch', 'apple:ipad-pro-m4-13:256gb'],
    ['iPad Air M2 128GB giảm 10% tặng ốp 11 inch', 'apple:ipad-air-m2-11:128gb'],
    ['iPad Air M2 128GB hỗ trợ trả góp 12 kỳ tặng ốp 11 inch', 'apple:ipad-air-m2-11:128gb'],
    ['MacBook Air M3 RAM 16 tặng túi 13 inch', 'apple:macbook-air-m3-13:unknown'],
    ['MacBook Air M3 macOS 15 tặng túi 13 inch', 'apple:macbook-air-m3-13:unknown'],
    ['MacBook Air M3 15 W tặng túi 13 inch', 'apple:macbook-air-m3-13:unknown'],
    // ...and never a size of its own.
    ['MacBook Air M2 8GB 256GB bảo hành 15 tháng', 'apple:macbook-air-m2:256gb'],
    ['MacBook Pro M3 18GB 512GB bảo hành 14 tháng', 'apple:macbook-pro-m3:512gb'],
    ['MacBook Air M2 8GB 256GB 15 gói quà', 'apple:macbook-air-m2:256gb'],
    // A number right before "năm" is a duration or a shop's age, never a size
    // (DOS/Rate#1410): the gift's size stands in, or the title stays size-less.
    // The one exception is the release-year form: the size right after the line and a
    // four-digit year after "năm" (DOS/Rate#1317, #1333).
    ['Máy tính bảng Apple iPad Pro 11 năm 2022 M2 128GB Wifi', 'apple:ipad-pro-m2-11:128gb'],
    ['Laptop Apple MacBook Pro 14 năm 2023 M3 8GB 512GB', 'apple:macbook-pro-m3-14:512gb'],
    ['MacBook Air 13 năm 2022 M2 8GB 256GB', 'apple:macbook-air-m2-13:256gb'],
    ['MacBook Air 15 năm 2023 M2 8GB 256GB', 'apple:macbook-air-m2-15:256gb'],
    ['iPad Air 11 năm 2024 M2 128GB', 'apple:ipad-air-m2-11:128gb'],
    ['iPad Pro 12.9 năm 2022 M2 128GB', 'apple:ipad-pro-m2-129:128gb'],
    ['iPad Pro 11 năm sx 2022', 'apple:ipad-pro-11:unknown'],
    ['iPad Pro 12.9 năm sản xuất 2022', 'apple:ipad-pro-129:unknown'],
    ['MacBook Air 13 năm ra mắt 2022', 'apple:macbook-air-13:unknown'],
    ['iPad Pro 11 năm: 2022', 'apple:ipad-pro-11:unknown'],
    ['iPad Pro M4 13 năm-2024', 'apple:ipad-pro-m4-13:unknown'],
    ['Máy tính bảng Apple iPad Pro 11 năm-2022 M2 128GB Wifi', 'apple:ipad-pro-m2-11:128gb'],
    ['iPad Pro M4 13 năm.2024', 'apple:ipad-pro-m4-13:unknown'],
    ['iPad Pro M4 13 năm - 2024', 'apple:ipad-pro-m4-13:unknown'],
    ['iPad Pro M4 13 năm – 2024', 'apple:ipad-pro-m4-13:unknown'],
    ['iPad Pro M4 13 năm/2024', 'apple:ipad-pro-m4-13:unknown'],
    ['MacBook Pro M3 Max 16 năm 2023 1TB', 'apple:macbook-pro-m3-max-16:1024gb'],
    // Chip, storage, network or generation words may sit between the line and the size.
    ['iPad Pro M2 128GB 11 năm 2022 tặng ốp 13 inch', 'apple:ipad-pro-m2-11:128gb'],
    ['MacBook Air chip M2 13 năm 2022 256GB tặng túi 15 inch', 'apple:macbook-air-m2-13:256gb'],
    ['iPad Pro (M4) 11 năm 2024', 'apple:ipad-pro-m4-11:unknown'],
    ['iPad Pro Wifi 11 năm 2022', 'apple:ipad-pro-11:unknown'],
    ['iPad Pro 5G 11 năm 2022 M2', 'apple:ipad-pro-m2-11:unknown'],
    ['iPad Pro Gen 4 11 năm 2022', 'apple:ipad-pro-11:unknown'],
    ['iPad Air 5 11 năm 2022', 'apple:ipad-air-5-11:unknown'],
    ['MacBook Air 13 năm phát hành 2022', 'apple:macbook-air-13:unknown'],
    ['iPad Pro 11 năm 2022/2023', 'apple:ipad-pro-11:unknown'],
    // A count or a shop-age word after the year is no release year.
    ['iPad Pro M4 256GB 13 năm 2024 uy tín', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 Wifi 13 năm 2024 kinh nghiệm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:unknown'],
    ['iPad Pro M4 13 năm 2000 đơn 256GB tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['MacBook Air M2 15 năm 2000 khách 256GB tặng túi 13 inch', 'apple:macbook-air-m2-13:256gb'],
    ['MacBook Pro M3 14 năm 2000 đơn tặng túi 16 inch', 'apple:macbook-pro-m3-16:unknown'],
    // A two-digit year is too close to a count to count.
    ['iPad Pro 11 năm 22', 'apple:ipad-pro:unknown'],
    ['MacBook Air M2 13 năm', 'apple:macbook-air-m2:unknown'],
    ['iPad Pro M4 13 năm.', 'apple:ipad-pro-m4:unknown'],
    // A shop's age, whatever its form or what follows it.
    ['iPad Pro M4 256GB - Shop 13 năm kinh nghiệm - tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB - Shop 13 năm bán hàng - tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    [
      'MacBook Pro M3 512GB Shop 16 năm chuyên hàng Apple tặng túi 14 inch',
      'apple:macbook-pro-m3-14:512gb',
    ],
    ['MacBook Air M2 cửa hàng 15 năm uy tín 13 inch', 'apple:macbook-air-m2-13:unknown'],
    [
      'iPad Pro M4 256GB Shop 13 năm chăm sóc khách hàng tặng ốp 11 inch',
      'apple:ipad-pro-m4-11:256gb',
    ],
    ['iPad Pro M4 256GB Apple Store 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop: 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop:13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop : 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop 13+ năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop 13 + năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB 13+ năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop hơn 13 năm chăm sóc tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop trên 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop gần 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop đã 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop tròn 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop uy tín 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB iStore 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Macstore 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB TechStore 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB OneShop 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Phoneshop 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 workshop 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:unknown'],
    ['iPad Pro M4 appstore 13 năm tặng ốp 11 inch', 'apple:ipad-pro-m4-11:unknown'],
    // A year after a shop's age does not make it a size.
    ['iPad Pro M4 256GB Shop 13 năm 2024 tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['MacBook Air M2 Shop 13 năm 2022 tặng túi 15 inch', 'apple:macbook-air-m2-15:unknown'],
    ['iPad Pro M4 256GB Shop 13 năm 2023', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 Apple Store 13 năm.2024 256GB', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 Shop 13 năm/2024', 'apple:ipad-pro-m4:unknown'],
    ['iPad Pro M4 Shop 13 năm 2024 256GB', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 Shop 13 năm: 22', 'apple:ipad-pro-m4:unknown'],
    ['iPad Pro M4 Shop 13 năm 20', 'apple:ipad-pro-m4:unknown'],
    // Counts, dates and durations after "năm" are no year.
    ['iPad Pro M4 256GB Shop 13 năm - 12 tháng', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 256GB Shop 13 năm – 12 tháng', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 256GB 13 năm/24/7', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 256GB 13 năm 2000 đơn', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 256GB 13 năm - 24h', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 256GB 13 năm - 20 máy', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 256GB Shop 13 năm/11/11', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro M4 256GB Shop 13 năm 99% tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB Shop 13 năm 100 đánh giá tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB - 13 năm - 100 đánh giá tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB 13 năm/100 đánh giá tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB 13 năm 2000 đơn tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    // A duration with any mark or word after it.
    ['iPad Pro M4 256GB 13 năm phát triển tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB 13 năm. tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB 13 năm! tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB 13 năm- tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB [13 năm] tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB 13 năm: tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB 13 năm/ tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro M4 256GB 13 năm - tặng ốp 11 inch', 'apple:ipad-pro-m4-11:256gb'],
    // A real size before the shop's age stays the product's.
    ['iPad Pro M4 13 inch 256GB Shop 13 năm', 'apple:ipad-pro-m4-13:256gb'],
    // A screen size after "Shop" with no "năm" stays the product's.
    ['iPad Pro M4 Shop 11 inch', 'apple:ipad-pro-m4-11:unknown'],
    [
      'MacBook Air M2 256GB - Shop 14 năm kinh nghiệm - tặng túi 13 inch',
      'apple:macbook-air-m2-13:256gb',
    ],
    ['iPad Pro M4 256GB 11 năm bảo hành tặng ốp 13 inch', 'apple:ipad-pro-m4-13:256gb'],
    // A date ("11/11"), RAM or SSD, a macOS name, a duration or an amount is no
    // size, so the gift's size still stands in.
    ['iPad Pro M4 Sale 11/11 tặng ốp 13 inch', 'apple:ipad-pro-m4-13:unknown'],
    ['MacBook Pro M3 16 RAM 512 SSD tặng túi 14 inch', 'apple:macbook-pro-m3-14:unknown'],
    ['MacBook Air M3 macOS Sonoma 14 tặng túi 13 inch', 'apple:macbook-air-m3-13:unknown'],
    ['iPad Air M2 BH 12 months tặng ốp 11 inch', 'apple:ipad-air-m2-11:unknown'],
    // ...but a size before "RAM 8GB" (a RAM size follows), "SSD" or "ROM" is the
    // screen's, and short words like "Tr", "k", "đ" are no unit.
    ['iPad Pro M4 11 RAM 8GB ROM 256GB tặng ốp 13 inch', 'apple:ipad-pro-m4-11:256gb'],
    ['Macbook Air M2 13 RAM 8GB SSD 256GB', 'apple:macbook-air-m2-13:256gb'],
    ['MacBook Pro M3 14 RAM 18GB 512GB', 'apple:macbook-pro-m3-14:512gb'],
    ['MacBook Air M1 13 SSD 256GB', 'apple:macbook-air-m1-13:256gb'],
    ['iPad Pro M4 11 ROM 256GB', 'apple:ipad-pro-m4-11:256gb'],
    ['MacBook Pro 14 Tr M3 8GB 512GB', 'apple:macbook-pro-m3-14:512gb'],
    ['iPad Pro 11 k M4 256GB', 'apple:ipad-pro-m4-11:256gb'],
    // A bare gift number is the gift's: the product's own size after it wins.
    ['iPad Pro M4 tặng ốp 11 | 13 WiFi', 'apple:ipad-pro-m4-13:unknown'],
    ['iPad Pro M4 13 tặng ốp 11 tặng bút', 'apple:ipad-pro-m4-13:unknown'],
    ['iPad Pro M4 tặng ốp 11 tặng bút', 'apple:ipad-pro-m4-11:unknown'],
    // A number after "cho/for" (a school year, an age) is no size of the product.
    [
      'iPad Pro M4 Wifi 256GB tặng bao da 13 inch cho học sinh lớp 11',
      'apple:ipad-pro-m4-13:256gb',
    ],
    [
      'MacBook Air M4 16GB 512GB tặng ốp 13 inch for students from 15',
      'apple:macbook-air-m4-13:512gb',
    ],
    ['MacBook Air M3 kèm bao test 15 inch 16GB 512GB', 'apple:macbook-air-m3-15:512gb'],
    ['iPad Pro 13" M5 1TB', 'apple:ipad-pro-m5-13:1024gb'],
    ['iPad Pro 11 2024 M4 256GB', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Pro 12.9 inch M2 128GB', 'apple:ipad-pro-m2-129:128gb'],
    ['iPad Pro 12,9 M2 128GB', 'apple:ipad-pro-m2-129:128gb'],
    ['MacBook Air 15 M3 16GB 512GB', 'apple:macbook-air-m3-15:512gb'],
    ['MacBook Air M2 8GB/256GB 13.6 inch', 'apple:macbook-air-m2-13:256gb'],
    ['MacBook Pro M4 Max 16 inch 48GB 1TB', keyOf('MacBook Pro M4 Max 16" 48GB 1TB')],
    ['Apple Watch Series 10 42mm GPS 64GB', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 11 GPS + Cellular 42mm', 'apple:watch-series-11-42mm:64gb'],
    // A RAM size, a RAM/ROM pair or a core count is not a screen size, and a size with
    // "inch" wins over a bare number.
    ['MacBook Air M3 16GB 256GB', 'apple:macbook-air-m3:256gb'],
    ['MacBook Air M4 16/256', 'apple:macbook-air-m4:unknown'],
    ['MacBook Pro M4 16-core GPU 14 inch 512GB', 'apple:macbook-pro-m4-14:512gb'],
    ['iPad Pro M4 11-core 256GB', 'apple:ipad-pro-m4:256gb'],
    ['MacBook Pro M4 Max 16 nhân CPU 40 nhân GPU 48GB 1TB', keyOf('MacBook Pro M4 Max 48GB 1TB')],
    ['MacBook Pro M3 Pro 18GB 512GB - 14 lõi GPU', 'apple:macbook-pro-m3-pro:512gb'],
    ['MacBook Air M3 16G 512G', keyOf('MacBook Air M3 512G')],
    ['MacBook Air M3 RAM 16 SSD 512GB', keyOf('MacBook Air M3 RAM SSD 512GB')],
    // An Air comes in 13 and 15 inch; an OS version or a part code is no size.
    ['MacBook Air M2 8GB 256GB macOS 14 Sonoma', 'apple:macbook-air-m2:256gb'],
    ['MacBook Air M2 Z15S 8GB 256GB', 'apple:macbook-air-m2:256gb'],
    ['MacBook Air M3 256GB macOS 14', 'apple:macbook-air-m3:256gb'],
    ['HN Macbook Air M4 16 256 macbook', keyOf('Macbook Air M4 256')],
    [
      'MacBook Pro M4 Pro CPU 14 nhân GPU 20 nhân RAM 24GB SSD 512GB',
      'apple:macbook-pro-m4-pro:512gb',
    ],
    ['iPad Pro M4 13.0 inch 256GB', 'apple:ipad-pro-m4-13:256gb'],
    // A bundled accessory's size is not the product's; "GPS + Cellular" is the watch.
    ['iPad Pro M4 256GB + bàn phím 11 inch', 'apple:ipad-pro-m4:256gb'],
    ['iPad Pro 11 inch M4 + Magic Keyboard 256GB', 'apple:ipad-pro-m4-11:256gb'],
    ['MacBook Pro M4 Pro 16″ 24GB 512GB', 'apple:macbook-pro-m4-pro-16:512gb'],
    // A title without its size keeps the size-less key and goes to Tier 2.
    ['Máy tính bảng Apple iPad Pro M4 256GB WiFi', 'apple:ipad-pro-m4:256gb'],
    ['Apple Watch Series 11 64GB', 'apple:watch-series-11:64gb'],
    // One-size lines never carry a size.
    ['Apple Watch Ultra 3 49mm 64GB', 'apple:watch-ultra-3:64gb'],
    ['Apple Watch Ultra 2 49mm 64GB', 'apple:watch-ultra-2:64gb'],
    ['iPad Air 5 10.9 inch 64GB', 'apple:ipad-air-5:64gb'],
    ['iPad mini 7 8.3 inch 128GB', 'apple:ipad-mini-7:128gb'],
    ['MacBook Neo 13 inch 256GB', 'apple:macbook-neo:256gb'],
    ['Ốp lưng iPad Pro M4 13 inch cho iPad Pro 11', 'apple:unkeyed:unknown'],
  ];
  for (const [title, expectedKey] of appleSizeKeys1113) {
    assert.equal(keyOf(title), expectedKey, title);
  }
  // An accessory naming its own family before "cho" still reads the model it fits, and a
  // size after "cho" belongs to that model; only the key is withheld (DOS/Rate#1505).
  assert.equal(nameOf('Ốp lưng iPhone cho iPhone 15 Pro Max'), 'Apple iPhone 15 Pro Max');
  assert.equal(nameOf('Bao da iPad cho iPad Air 5'), 'Apple iPad Air 5');
  assert.equal(nameOf('Ốp lưng iPad Pro M4 13 inch cho iPad Pro 11'), 'Apple iPad Pro M4 13');

  // DOS/Rate#1505: a title that opens with an accessory sells the accessory, not the device
  // it fits. It gets no key, so it never joins the device's master or Item; a gift after
  // the device, a watch's own case and an Apple Pencil keep theirs.
  const accessoryTitles1505 = [
    'Ốp lưng iPad mini A20 Pro',
    'Bao da iPad mini A20 Pro',
    'Kính cường lực iPad mini A20 Pro',
    '[Chính hãng] Ốp lưng iPhone 16 Pro Max',
    'Miếng dán màn hình Apple Watch Ultra 49mm',
    'Ốp lưng Samsung Galaxy S25 Ultra',
    'Bao da Samsung Galaxy Tab S10 Ultra',
    'Bàn phím Bluetooth cho Samsung Galaxy Tab S10 Ultra',
    'Bút cảm ứng cho Xiaomi Pad 7 Pro',
    'Dây đeo Apple Watch S 16cm 42mm',
    'Củ sạc Apple 20W không kèm cáp sạc',
    'Tempered Glass Screen Protector for iPhone 16 Pro',
    'Clear Case for iPhone 16 Pro Max MagSafe',
    // A case or film made for the Apple Pencil is still a case (review of #1505).
    'Bao da iPad Pro M4 11 inch có khe đựng Apple Pencil',
    'Kính cường lực iPad Pro M4 13 inch dùng được Apple Pencil',
    'Ốp Apple Pencil 2 silicon',
    'Bút cảm ứng cho iPad thay thế Apple Pencil',
    'Cáp sạc Apple Pencil 1',
    'Vỏ ốp iPhone 16 Pro Max',
    'Bộ dán PPF iPhone 16 Pro',
    'Skin dán Galaxy Tab S10 Ultra',
    'Kính camera iPhone 16 Pro Max',
    'Op lung iPhone 15 Pro Max',
    'Combo ốp lưng và cường lực iPhone 16',
    'Cases for Galaxy S25 Ultra',
    'Magic Keyboard iPad Pro M4 11 inch',
    'Bút S Pen Galaxy Tab S10 Ultra',
    'Đế sạc Apple Watch Series 10',
    // Codex review of #1507.
    '[Ốp lưng iPhone 16 Pro Max] Trong suốt chống sốc',
    'Dây cao su Apple Watch Ultra 2 49mm',
    'Dây Apple Watch S/M 42mm',
    'Dây Apple Watch Series 10 46mm tặng ốp',
    '🔥 [Chính hãng] Ốp lưng iPhone 16 Pro Max',
    // DOS/Rate#1539: a folio case stays a case; only HP's Folio line is a device.
    'Folio case for iPad Pro 11',
    'Folio 11 inch cho iPad Pro',
    'Folio iPad 10',
    'Folio 13 cho HP Pavilion',
    'Folio 13 HP sleeve chống sốc',
    'Folio 13 Samsung Galaxy Tab S9',
    // Review of #1541: an accessory or fit word right after the brand, and a brand that is
    // not right after the model.
    'Folio 13 HP op lung',
    'Folio 13 HP tui chong soc',
    'Folio 13 HP cường lực',
    'Folio 13 HP adapter 65W',
    'Folio 13 HP tuong thich',
    'Folio 12 iPad Pro HP',
    // Codex round 2 on #1541.
    'Folio 13 HP sac 45W dau kim',
    'Folio 13 HP ban phim US thay the',
    'Folio 13 HP - sleeve da màu nâu',
  ];
  for (const title of accessoryTitles1505) {
    const accessory = normalizer.normalize(createDummyShopeeProduct(title));
    assert.equal(accessory.keyable, false, title);
    assert.match(accessory.model_key, /^[a-z0-9-]+:unkeyed:/, title);
  }
  for (const [title, expectedKey] of [
    ['iPad mini A20 Pro 256GB tặng ốp lưng', 'apple:ipad-mini-8:256gb'],
    ['iPad 10 64GB - Tặng bao da dùng chung iPad A16', 'apple:ipad-10:64gb'],
    ['Apple Watch Series 10 46mm Titanium Case', 'apple:watch-series-10-46mm:64gb'],
    ['Bút cảm ứng Apple Pencil Pro', 'apple:pencil-pro:unknown'],
    ['[Tặng ốp lưng] iPhone 16 Pro Max 256GB', 'apple:iphone-16-pro-max:256gb'],
    // A bundle with the device after a short accessory and a "+" sells the device.
    ['Sạc nhanh + iPhone 16 Pro Max 256GB', 'apple:iphone-16-pro-max:256gb'],
    ['Stylus Apple Pencil Pro', 'apple:pencil-pro:unknown'],
    ['Bút cảm ứng chính hãng Apple Pencil Pro', 'apple:pencil-pro:unknown'],
    ['Bút cảm ứng (chính hãng) Apple Pencil Pro', 'apple:pencil-pro:unknown'],
    ['Bút cảm ứng cao cấp chính hãng Apple Pencil Pro', 'apple:pencil-pro:unknown'],
    // A gift that opens the title is not what it sells.
    ['Ốp lưng tặng kèm khi mua iPhone 16 Pro Max 256GB', 'apple:iphone-16-pro-max:256gb'],
    // DOS/Rate#1539: HP's Folio laptops open with the line word and keep a key. The
    // brand after the model stays in it, as for any laptop line typed that way.
    ['Folio 13 HP Core i5 8GB 256GB', 'hp:folio-13-hp-core:256gb'],
    ['[Chính hãng] Folio 13 HP i5 8GB', 'hp:folio-13-hp-i5:8gb'],
    ['HP EliteBook Folio 1040 G3 i7 16GB', 'hp:elitebook-folio-1040-g3:unknown'],
  ] as const) {
    assert.equal(keyOf(title), expectedKey, title);
  }
  // Review of #1541: promo words before the line, older "G1" models, and the laptop's own
  // text later in the title ("bàn phím có đèn", "dùng cho văn phòng") keep the device.
  for (const title of [
    '[Hàng chính hãng] Folio 13 HP i5 8GB',
    'Combo Folio 13 HP i5 8GB',
    'Folio G1 HP Core m5 8GB',
    'Folio 1040 G3 HP i5 8GB',
    'Folio 13 (HP) i5 8GB',
    'Folio 13 HP Core i5 bàn phím có đèn',
    'Folio 13 HP i5 dùng cho văn phòng',
    'Folio 13 HP pin 8 tiếng',
    'Folio 13 HP cho sinh viên Core i5 4GB RAM SSD 128GB',
  ]) {
    assert.equal(normalizer.normalize(createDummyShopeeProduct(title)).keyable, true, title);
  }
  // DOS/Rate#1124: a size outside a band phrase is the case's; a band's size counts only
  // when the title names no other.
  const watchBandSizeKeys1124: Array<[string, string]> = [
    // Retailer titles: case size first, then the band.
    [
      'Apple Watch Series 11 - GPS, 46mm - Viền Nhôm Dây Cao Su S/M',
      'apple:watch-series-11-46mm:64gb',
    ],
    ['Apple Watch Series 11 GPS 46mm viền nhôm dây thể thao', 'apple:watch-series-11-46mm:64gb'],
    ['Apple Watch Series 10 42mm (GPS) Viền Nhôm - Dây Vải', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 11 42mm viền thép dây Link Bracelet', 'apple:watch-series-11-42mm:64gb'],
    // Two sizes, one of them the band's, leave the size-less key (Tier 2).
    ['Apple Watch Series 10 dây Sport Band 45mm cho mặt 42mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 Sport Loop 45mm cho mặt 46mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 Sport Band 45mm cho mặt 42mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch SE 3 GPS Strap 40mm for 44mm case', 'apple:watch-se-3:64gb'],
    ['Apple Watch Series 10 Bracelet 42mm | 46mm', 'apple:watch-series-10:64gb'],
    // A band is sold by the case it fits: a band's size alone is the case's.
    [
      'Apple Watch Series 10 GPS Dây Cao Su 46mm Chính Hãng VN/A',
      'apple:watch-series-10-46mm:64gb',
    ],
    ['Apple Watch Series 9 GPS Sport Loop 45mm', 'apple:watch-series-9-45mm:unknown'],
    ['Apple Watch Series 11 GPS Viền Nhôm Dây Silicone 42mm', 'apple:watch-series-11-42mm:64gb'],
    // The band phrase ends at ")", ",", "|", ";", an en dash or " - ": a case size after it
    // wins over the band's.
    ['Apple Watch Series 11 GPS (Viền nhôm, dây cao su) 46mm', 'apple:watch-series-11-46mm:64gb'],
    ['Apple Watch Series 10 dây Sport Band 45mm, mặt 42mm', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 10 Dây Vải 45mm - 46mm GPS', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 Dây Vải 45mm; 46mm GPS', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 Dây Vải 45mm \u2013 46mm GPS', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 (dây vải 45mm) 46mm', 'apple:watch-series-10-46mm:64gb'],
    // A glued "Sportband" is a band; "không dây" is wireless, no band.
    ['Apple Watch Series 10 Sportband 45mm cho mặt 42mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 sạc không dây 46mm cho dây 42mm', 'apple:watch-series-10-46mm:64gb'],
    [
      'Apple Watch Series 10 sạc kho\u0302ng dây 46mm cho dây 42mm',
      'apple:watch-series-10-46mm:64gb',
    ],
    // A size in brackets after the band is the case's when it is the only one.
    [
      'Apple Watch SE 2024 Viền nhôm dây cao su [40mm/GPS] - Mới',
      'apple:watch-se-2024-40mm:unknown',
    ],
    // A decomposed or upper-case "dây" is the same word, so "42mm" after its comma is a
    // second band size (DOS/Rate#1137); "Bandit" is no band.
    ['Apple Watch Series 10 da\u0302y vải 45mm, 42mm', 'apple:watch-series-10:64gb'],
    ['APPLE WATCH SERIES 10 DÂY VẢI 45MM, 42MM', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 Bandit 46mm cho mặt 42mm', 'apple:watch-series-10-46mm:64gb'],
  ];
  for (const [title, expectedKey] of watchBandSizeKeys1124) {
    assert.equal(keyOf(title), expectedKey, title);
  }
  // DOS/Rate#1137: a band phrase that ends in a size runs on over the sizes listed after
  // it with "," or "|"; only a size outside that list is the case's.
  const watchBandListKeys1137: Array<[string, string]> = [
    // The titles of the issue.
    [
      'Apple Watch Series 11 GPS (Sport Band 42mm, 46mm) Case 42mm',
      'apple:watch-series-11-42mm:64gb',
    ],
    ['Apple Watch Series 11 GPS Nhôm Dây Sport Loop 42mm | 46mm', 'apple:watch-series-11:64gb'],
    ['Apple Watch Series 11 Dây Vải 42mm 46mm', 'apple:watch-series-11:64gb'],
    // The list runs on over every listed size, and a pipe list keys like a comma list.
    ['Apple Watch Series 10 Sport Band 42mm, 46mm, 42mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 Dây Vải 42mm | 46mm | Chính Hãng', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 Sport Band 42mm, 46mm | mặt 46mm', 'apple:watch-series-10-46mm:64gb'],
    // A band phrase without a size starts no list: the size after its comma is the case's.
    ['Apple Watch Series 10 Dây Cao Su, 46mm', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 Dây Cao Su | 42mm GPS', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 10 Dây Cao Su S/M, 46mm', 'apple:watch-series-10-46mm:64gb'],
    // A listed size keeps its band's fit, a bracket or text after it.
    ['Apple Watch Series 10 Sport Band 45mm, 46mm GPS', 'apple:watch-series-10:64gb'],
    [
      'Apple Watch Series 10 GPS Dây Cao Su 42mm, 46mm Chính Hãng VN/A',
      'apple:watch-series-10:64gb',
    ],
    ['Apple Watch Series 10 Sport Band 42mm S/M, 46mm M/L', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 Sport Band 42mm | 46mm (S/M)', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 [Sport Band 42mm, 46mm] Mới 100%', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 Dây Sport Band 46mm, 42mm.', 'apple:watch-series-10:64gb'],
    // A case size before the band phrase still wins.
    ['Apple Watch Series 11 GPS 46mm, Dây Cao Su 46mm S/M', 'apple:watch-series-11-46mm:64gb'],
    // ")", ";", an en dash or " - " still end the band phrase and its list.
    ['Apple Watch Series 10 (Sport Band 45mm) 46mm, 42mm', 'apple:watch-series-10-46mm:64gb'],
    // A listed part that names the case ("case", "mặt", "vỏ") is the case's.
    [
      'Apple Watch Series 11 GPS Sport Band 46mm, 42mm Aluminum Case',
      'apple:watch-series-11-42mm:64gb',
    ],
    ['Apple Watch Series 11 GPS Sport Band 46mm | 42mm Case', 'apple:watch-series-11-42mm:64gb'],
    ['Apple Watch Series 10 Dây Vải 45mm, 42mm mặt nhôm', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 10 Dây Vải 45mm, 46mm vỏ nhôm', 'apple:watch-series-10-46mm:64gb'],
  ];
  for (const [title, expectedKey] of watchBandListKeys1137) {
    assert.equal(keyOf(title), expectedKey, title);
  }
  // DOS/Rate#1162: a range of bare band sizes, or two or more sizes listed right before a
  // band word, names no case.
  const watchBandRangeKeys1162: Array<[string, string]> = [
    // The titles of the issue.
    ['Apple Watch Series 10 Sport Loop 42mm - 46mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch SE 3 GPS 40mm, 44mm Dây Sport Band', 'apple:watch-se-3:64gb'],
    // An en dash range keys like " - "; a pipe or longer list keys like a comma list.
    ['Apple Watch Series 10 Sport Loop 42mm \u2013 46mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 GPS, 42mm, 46mm Dây Sport Loop', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 GPS 42mm | 46mm Dây Cao Su', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 GPS 46mm - 42mm Dây Sport Band', 'apple:watch-series-10:64gb'],
    // A size after the dash with more text, a single size before the band, a size the
    // case names or a size cut off by ")" is still the case's.
    ['Apple Watch Series 10 Sport Loop 42mm - 46mm GPS', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 GPS, 44mm Dây Sport Band', 'apple:watch-series-10-44mm:64gb'],
    ['Apple Watch Series 10 Vỏ nhôm 46mm, 42mm Dây Sport Band', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 (GPS 46mm) 42mm Dây Sport', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 GPS 46mm, 46mm Dây Cao Su', 'apple:watch-series-10-46mm:64gb'],
    [
      'Apple Watch Series 10 (Vỏ nhôm) 46mm, 42mm Dây Sport Band',
      'apple:watch-series-10-46mm:64gb',
    ],
    [
      'Apple Watch Series 10 GPS 46mm, 42mm Dây Sport Band mặt 46mm',
      'apple:watch-series-10-46mm:64gb',
    ],
    // A range runs on from a listed bare size, not from one with a fit after it.
    ['Apple Watch Series 10 Sport Band 42mm S/M, 44mm - 46mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 Sport Band 42mm, 44mm M/L - 46mm', 'apple:watch-series-10-46mm:64gb'],
    // A size with a band of its own is no list item: the size before it is the case's.
    [
      'Apple Watch Series 10 GPS 46mm Dây Sport Band, 42mm Dây Cao Su',
      'apple:watch-series-10-46mm:64gb',
    ],
  ];
  for (const [title, expectedKey] of watchBandRangeKeys1162) {
    assert.equal(keyOf(title), expectedKey, title);
  }
  // DOS/Rate#1223: a part that names the case with its size wins over a band size
  // written before it, in either order.
  const namedCaseKeys1223: Array<[string, string]> = [
    [
      'Apple Watch Series 11 GPS + Cellular 45mm Sport Band, 46mm Titanium Case',
      'apple:watch-series-11-46mm:64gb',
    ],
    [
      'Apple Watch Series 11 GPS + Cellular 46mm Titanium Case, 45mm Sport Band',
      'apple:watch-series-11-46mm:64gb',
    ],
    [
      'Apple Watch Series 10 42mm Sport Loop, 46mm Aluminium Case',
      'apple:watch-series-10-46mm:64gb',
    ],
    ['Apple Watch SE 3 44mm Sport Band, 40mm Case', 'apple:watch-se-3-40mm:64gb'],
    ['Apple Watch Series 11 45mm Sport Band | Case 42mm', 'apple:watch-series-11-42mm:64gb'],
    [
      'Apple Watch Series 11 GPS 45mm Sport Band, 46mm Viền Titanium',
      'apple:watch-series-11-46mm:64gb',
    ],
    // A box, a cover or a fit names no case of the watch itself.
    ['Apple Watch Series 10 GPS 46mm, kèm vỏ hộp 42mm', 'apple:watch-series-10-46mm:64gb'],
    [
      'Apple Watch Series 10 GPS 46mm (Sport Band 45mm, fits 42mm case)',
      'apple:watch-series-10-46mm:64gb',
    ],
    // A gifted or bundled case is not the watch's (DOS/Rate#1263).
    ['Apple Watch Series 10 42mm GPS | Case 46mm', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 10 42mm GPS, tặng Silicone Case 46mm', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 10 42mm GPS tặng ốp 46mm', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 10 42mm GPS | Ốp TPU Case 46mm', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 10 42mm GPS | Bao da Case 46mm', 'apple:watch-series-10-42mm:64gb'],
    // A size only the gift names is the best evidence left: a 46mm case fits the 46mm
    // watch (DOS/Rate#1277).
    ['Apple Watch Series 10 GPS, tặng Silicone Case 46mm', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 GPS | kèm ốp 46mm', 'apple:watch-series-10-46mm:64gb'],
    [
      'Apple Watch Series 10 GPS, tặng Silicone Case 46mm'.normalize('NFD'),
      'apple:watch-series-10-46mm:64gb',
    ],
    [
      'Apple Watch Series 10 GPS Silicone Band 42mm, tặng Silicone Case 46mm',
      'apple:watch-series-10-42mm:64gb',
    ],
    ['Apple Watch Series 10 GPS kèm ốp 46mm', 'apple:watch-series-10-46mm:64gb'],
    // "vỏ" with a material is the watch's own case, and "hộp" (box) no accessory size.
    ['Apple Watch Series 10 GPS kèm vỏ nhôm 46mm', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 42mm GPS kèm vỏ titan 42mm', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 10 GPS kèm hộp 42mm', 'apple:watch-series-10-42mm:64gb'],
    // A gifted size never overrides a size the watch names itself.
    ['Apple Watch Series 10 46mm GPS, tặng ốp 42mm', 'apple:watch-series-10-46mm:64gb'],
    // A size the rest names but leaves open is never replaced by the gift's.
    [
      'Apple Watch Series 10 GPS Sport Band 42mm mặt 46mm, tặng ốp 42mm',
      'apple:watch-series-10:64gb',
    ],
    // "size 46" is the watch's; a box or "vỏ nhôm" gift yields to a case the rest names;
    // a gift listing several sizes fits either, so no size (DOS/Rate#1291).
    ['Apple Watch Series 10 size 46 tặng ốp 42mm', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 kèm hộp 46mm, GPS 42mm', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 10 kèm vỏ nhôm 46mm, GPS 42mm', 'apple:watch-series-10-42mm:64gb'],
    ['Apple Watch Series 10 GPS tặng ốp 42mm / 46mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 GPS 46 tặng ốp 42mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 GPS giảm 40% tặng ốp 46mm', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 giảm 44 nghìn tặng ốp 46mm', 'apple:watch-series-10-46mm:64gb'],
    // A bare size equal to the gift's is the same size (DOS/Rate#1333).
    ['Apple Watch Series 10 tặng ốp 42mm 42 GPS', 'apple:watch-series-10-42mm:64gb'],
    // A size listed right after the box's is a list, not the watch's own case.
    ['Apple Watch Series 10 kèm hộp 46mm | 42mm', 'apple:watch-series-10-46mm:64gb'],
    // "size 46" beats a box's size; a band's "size 42" is not the watch's.
    ['Apple Watch Series 10 kèm hộp 42mm, size 46 GPS', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 kèm vỏ nhôm 42mm, size 46 GPS', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10 Sport Band size 42 cho mặt 46mm', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 GPS 46 tặng ốp size 42', 'apple:watch-series-10:64gb'],
    ['Apple Watch Series 10 GPS size 42/46', 'apple:watch-series-10:64gb'],
    // A bundle word before no sized accessory keeps the product's size.
    ['Apple Watch Series 10 kèm sạc 46mm GPS', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch Series 10, kèm sạc 46mm GPS', 'apple:watch-series-10-46mm:64gb'],
    // Still the watch's: a named case after a band size, or a lone "| 46mm" case.
    ['Apple Watch Series 10 GPS | Case 46mm', 'apple:watch-series-10-46mm:64gb'],
  ];
  for (const [title, expectedKey] of namedCaseKeys1223) {
    assert.equal(keyOf(title), expectedKey, title);
  }
  // The "| Case" check is linear in the parts: a 250-part title stays fast (it took
  // about 29 ms when it was cubic, DOS/Rate#1277).
  // Worst case: no sized part before the "|"s, so the old check rescanned them all.
  // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
  assertLinearTime(
    'a many-part "| Case" title',
    count => {
      const manyParts = `Apple Watch Series 10 GPS 42mm Sport Band${' | a'.repeat(count)}`;
      return () => keyOf(manyParts);
    },
    250,
    REDOS_LINEAR_OPTIONS
  );
  // The registry has one entry per line: a sized title keeps the line's benchmark, but
  // the entry's screen and battery describe only the size it was written for. A watch
  // entry pinned to one case (`case_mm`) does not describe another case at all: the
  // Series 11 entry is the 46mm, so a 42mm title is not benchmark-enriched and gets none
  // of its size specs (DOS/Rate#1211).
  const series11Small = normalizer.normalize(
    createDummyShopeeProduct('Apple Watch Series 11 GPS 42mm')
  );
  assert.equal(series11Small.model_key, 'apple:watch-series-11-42mm:64gb');
  assert.equal(series11Small.is_benchmark_enriched, false);
  assert.equal(series11Small.battery_mah, null);
  assert.notEqual(series11Small.screen_size_inch, 1.96);
  assert.equal(series11Small.specifications.design?.weight_g, undefined);
  assert.equal(series11Small.specifications.display?.resolution, undefined);
  assert.equal(series11Small.specifications.design?.dimensions, undefined);
  // A title with no case size keeps the entry as before.
  const series11Bare = normalizer.normalize(createDummyShopeeProduct('Apple Watch Series 11 GPS'));
  assert.equal(series11Bare.model_key, 'apple:watch-series-11:64gb');
  assert.equal(series11Bare.is_benchmark_enriched, true);
  const series11Big = normalizer.normalize(
    createDummyShopeeProduct('Apple Watch Series 11 GPS 46mm')
  );
  assert.equal(series11Big.is_benchmark_enriched, true);
  assert.equal(series11Big.screen_size_inch, 1.96);
  assert.equal(series11Big.battery_mah, 345);
  const ipadPro13 = normalizer.normalize(
    createDummyShopeeProduct('iPad Pro M4 13 inch WiFi 256GB')
  );
  assert.equal(ipadPro13.screen_size_inch, 13);
  assert.equal(ipadPro13.battery_mah, null);
  const ipadPro11 = normalizer.normalize(createDummyShopeeProduct('iPad Pro M4 11 inch 256GB'));
  assert.equal(ipadPro11.screen_size_inch, 11);
  assert.equal(ipadPro11.battery_mah, 8160);
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('MacBook Air M3 15 inch 256GB')).screen_size_inch,
    15
  );
  // iPad mini 6 and 7 are two models (DOS/Rate#819): "(A17 Pro)" is the 7th, "8.3 inch" is
  // its screen, and a size or a year after "mini" is no generation.
  assert.equal(keyOf('Apple iPad mini 6 Wi-Fi 64GB'), 'apple:ipad-mini-6:64gb');
  assert.equal(keyOf('Apple iPad mini 7 64GB'), 'apple:ipad-mini-7:64gb');
  assert.equal(keyOf('Apple iPad mini 8.3 inch (A17 Pro) Wi-Fi 128GB'), 'apple:ipad-mini-7:128gb');
  assert.equal(keyOf('Apple iPad mini 6, Wi-Fi 64GB'), 'apple:ipad-mini-6:64gb');
  assert.equal(keyOf('Apple iPad mini 8,3 inch Wi-Fi 64GB'), 'apple:ipad-mini:64gb');
  assert.equal(keyOf('iPad mini 7 (A17 Pro) Wifi 128GB'), 'apple:ipad-mini-7:128gb');
  assert.equal(keyOf('iPad mini (6th generation) 64GB'), 'apple:ipad-mini-6:64gb');
  assert.equal(keyOf('iPad mini 64GB'), 'apple:ipad-mini:64gb');
  assert.equal(keyOf('iPad mini 2024 128GB'), 'apple:ipad-mini:128gb');
  // A "5G" or "4G" network or a storage after "mini" is no generation: "mini 5G" is not the
  // 2019 iPad mini 5, and "mini 64 Wifi" is no "mini 64".
  assert.equal(keyOf('Apple iPad mini 5G 64GB'), 'apple:ipad-mini:64gb');
  assert.equal(keyOf('Apple iPad mini 4G 64GB'), 'apple:ipad-mini:64gb');
  assert.equal(keyOf('Apple iPad mini 64 Wifi'), 'apple:ipad-mini:unknown');
  assert.equal(keyOf('Apple iPad mini 64/256GB'), 'apple:ipad-mini:256gb');
  assert.equal(keyOf('Apple iPad mini 6 5G 64GB'), 'apple:ipad-mini-6:64gb');
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('iPad Mini 7 Wifi 128GB')).model,
    'iPad mini 7'
  );
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('MACBOOK NEO 13 INCH 256GB')).model,
    'MacBook Neo'
  );
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('iPhone Air 256GB')).model,
    'iPhone Air'
  );
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('iPhone Duo 512GB')).model,
    'iPhone Duo'
  );
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('iPad (a16) 128GB')).model,
    'iPad A16'
  );
  // "(2nd generation)" is the generation number, one or two digits, any ordinal.
  assert.equal(keyOf('Apple Watch Ultra (2nd generation) 49mm'), keyOf('Apple Watch Ultra 2 49mm'));
  assert.equal(keyOf('AirPods Pro (2nd generation)'), keyOf('AirPods Pro 2'));
  assert.equal(keyOf('AirPods Pro (2nd gen) USB-C'), keyOf('AirPods Pro 2 USB-C'));
  assert.equal(keyOf('AirPods (3rd generation)'), keyOf('AirPods 3'));
  assert.equal(keyOf('iPhone SE (3rd generation) 64GB'), keyOf('iPhone SE 3 64GB'));
  assert.equal(keyOf('iPad (10th generation) 64GB'), keyOf('Apple iPad 10 64GB'));
  assert.equal(
    keyOf('Apple Watch Series (10th generation) 46mm'),
    keyOf('Apple Watch Series 10 46mm')
  );
  // The persisted name keeps one space, and "Series" alone is not the SE.
  const ultra2 = normalizer.normalize(
    createDummyShopeeProduct('Apple Watch Ultra (2nd generation) 49mm')
  );
  assert.equal(ultra2.model, 'Watch Ultra 2');
  assert.ok(!/\s{2}/.test(ultra2.name), ultra2.name);
  assert.equal(keyOf('Apple Watch Series'), 'apple:watch:unknown');
  // A case size or storage after "SE" is not its generation: one SE, not "SE 40"; an
  // ordinal one is ("SE 2nd Gen"). The case size keys apart (DOS/Rate#1113).
  assert.equal(keyOf('Apple Watch SE 40mm'), 'apple:watch-se-40mm:unknown');
  assert.equal(keyOf('Apple Watch SE 44mm GPS'), 'apple:watch-se-44mm:unknown');
  assert.equal(keyOf('Apple Watch SE 44 mm GPS'), 'apple:watch-se-44mm:unknown');
  assert.equal(keyOf('Apple Watch SE 2nd Gen GPS 44mm'), 'apple:watch-se-2-44mm:unknown');
  assert.equal(keyOf('Apple Watch SE 3rd Gen 44mm'), 'apple:watch-se-3-44mm:64gb');
  assert.equal(keyOf('Apple Watch SE 2022 40mm'), 'apple:watch-se-2022-40mm:unknown');
  assert.equal(keyOf('Apple Watch SE 32GB'), 'apple:watch-se:32gb');
  // Stored SE keys stay as they are: re-keying "SE2" to "SE 2" needs a data step first.
  assert.equal(keyOf('Apple Watch SE2 40mm'), 'apple:watch-se2-40mm:unknown');
  assert.equal(keyOf('Apple Watch SE3 40mm GPS'), 'apple:watch-se3-40mm:unknown');
  // "S10" keys like "Series 10" (DOS/Rate#1402). A size ("S 42mm"), a band length ("S
  // 16cm"), a band size ("S/M") or another brand's S line is no Apple Watch series.
  assert.equal(keyOf('Apple Watch S8 45mm'), 'apple:watch-series-8-45mm:unknown');
  assert.equal(keyOf('Apple Watch S9 41mm GPS'), 'apple:watch-series-9-41mm:unknown');
  assert.equal(keyOf('Apple Watch S10 46mm'), 'apple:watch-series-10-46mm:64gb');
  assert.equal(keyOf('Apple Watch S10 46mm Shop 10+ năm'), 'apple:watch-series-10-46mm:64gb');
  assert.equal(keyOf('Apple Watch S 10 42mm GPS'), 'apple:watch-series-10-42mm:64gb');
  assert.equal(
    keyOf('Đồng hồ Apple Watch S10 GPS 46mm viền nhôm'),
    'apple:watch-series-10-46mm:64gb'
  );
  assert.equal(keyOf('Apple Watch S11 42mm GPS 64GB'), 'apple:watch-series-11-42mm:64gb');
  assert.equal(keyOf('Apple Watch S 42mm'), 'apple:watch:unknown');
  assert.equal(keyOf('Apple Watch S 16cm 42mm'), 'apple:watch:unknown');
  assert.equal(keyOf('Apple Watch S 16 cm 42mm'), 'apple:watch:unknown');
  assert.equal(keyOf('Apple Watch S 14-16cm 42mm'), 'apple:watch:unknown');
  assert.equal(keyOf('Apple Watch S 14 - 16 cm 42mm'), 'apple:watch:unknown');
  assert.equal(keyOf('Apple Watch S10 - 46mm GPS'), 'apple:watch-series-10-46mm:64gb');
  assert.equal(keyOf('Apple Watch S10x 46mm'), 'apple:watch:unknown');
  assert.equal(keyOf('Apple Watch S/M 42mm'), 'apple:watch:unknown');
  assert.equal(keyOf('Apple Watch S10.46mm'), 'apple:watch:unknown');
  assert.equal(keyOf('Samsung Galaxy S10 128GB'), 'samsung:galaxy-s10:128gb');
  assert.equal(keyOf('Xiaomi Watch S1 Active'), 'xiaomi:watch-s1-active:unknown');
  // A leading "{...}" promo group or a promo word before the brand is no model
  // (DOS/Rate#1421); "256GB/12GB" names the storage first.
  for (const title of [
    '{ Kích T10 } Điện Thoại Samsung Galaxy S26 Ultra 5G 12GB/256GB Chính Hãng',
    '{ Kích T10 - Full VAT } Điện Thoại Samsung Galaxy S26 Ultra 5G 12GB/256GB Chính Hãng',
    'Live Samsung Galaxy S26 Ultra 5G 256GB/12GB',
    'Hot Sale Samsung Galaxy S26 Ultra 12GB/256GB',
    'Flash Sale Điện thoại Samsung Galaxy S26 Ultra 12GB/256GB',
    'Sale Samsung Galaxy S26 Ultra 12GB 256GB',
    'Samsung Galaxy S26 Ultra 256GB / 12GB',
  ]) {
    assert.equal(keyOf(title), 'samsung:galaxy-s26-ultra:256gb', title);
  }
  assert.equal(keyOf('Live Xiaomi Redmi Note 14 8GB/256GB'), 'xiaomi:redmi-note-14:256gb');
  // A size, network or dash right after the brand does not end the model before it
  // begins; with no model left the title is unkeyable, never two phones on one key
  // (DOS/Rate#1429).
  for (const [title, key] of [
    ['Samsung 256GB Galaxy S24 Ultra', 'samsung:galaxy-s24-ultra:256gb'],
    ['Samsung 256GB Galaxy A55 5G', 'samsung:galaxy-a55:256gb'],
    ['Samsung - Galaxy A55 8GB 256GB', 'samsung:galaxy-a55:256gb'],
    ['Samsung - Galaxy S24 Ultra 12GB 256GB', 'samsung:galaxy-s24-ultra:256gb'],
    ['Samsung -Galaxy S24 Ultra 256GB', 'samsung:galaxy-s24-ultra:256gb'],
    ['Samsung 256 GB Galaxy S24', 'samsung:galaxy-s24:256gb'],
    ['Samsung 5G Galaxy A55 128GB', 'samsung:galaxy-a55:128gb'],
    ['Samsung 8/256GB Galaxy A55', 'samsung:galaxy-a55:256gb'],
    ['Xiaomi | Redmi Note 14 8GB/256GB', 'xiaomi:redmi-note-14:256gb'],
    ['Xiaomi 16GB/512GB 15 Ultra', 'xiaomi:15-ultra:512gb'],
    ['OPPO 8GB-256GB Reno12', 'oppo:reno12:256gb'],
    ['vivo 5G| Y29 128GB', 'vivo:y29:128gb'],
    ['Samsung 8GB RAM 256GB Galaxy A55', 'samsung:galaxy-a55:256gb'],
    ['Samsung 44mm Galaxy Watch7', 'samsung:galaxy-watch7-44mm:unknown'],
    ['Samsung Chính hãng Galaxy A55 256GB', 'samsung:galaxy-a55:256gb'],
    ['OnePlus Chính hãng 13 256GB', 'oneplus:13:256gb'],
    ['Samsung Mới 100% Galaxy S24', 'samsung:galaxy-s24:unknown'],
    // A gift ends the model; a stop word only counts whole as the first word.
    ['Xiaomi - 15T tặng ốp lưng 256GB', 'xiaomi:15t:256gb'],
    ['Samsung 256GB Galaxy S24 Ultra tặng ốp lưng', 'samsung:galaxy-s24-ultra:256gb'],
    ['JBL | Flip 6 tặng dây', 'jbl:flip-6:unknown'],
    ['Garmin GPSMAP 67', 'garmin:gpsmap-67:unknown'],
    ['Garmin GPSMAP 67 Máy định vị cầm tay', 'garmin:gpsmap-67:unknown'],
    // "GPS" before a model number is the model's own word (DOS/Rate#1457).
    ['Garmin GPS 73 Máy định vị cầm tay', 'garmin:gps-73:unknown'],
    ['Garmin GPS 64s', 'garmin:gps-64s:unknown'],
    ['Samsung GPS 44mm Galaxy Watch7', 'samsung:galaxy-watch7-44mm:unknown'],
    // Only Garmin's: a network after another brand's GPS is no model number.
    ['Xiaomi GPS 4G Redmi Watch 5', 'xiaomi:redmi-watch-5:unknown'],
    ['Samsung GPS 5G Galaxy Watch7 44mm', 'samsung:galaxy-watch7-44mm:unknown'],
    // Nor is a size or storage after Garmin's GPS.
    ['Garmin GPS 47mm Fenix 7', 'garmin:fenix-7:unknown'],
    // Only the handheld numbers count; a storage or a case size is skipped (DOS/Rate#1467).
    ['Garmin GPS 32 GB Fenix 7X Sapphire Solar', 'garmin:fenix-7x-sapphire-solar:32gb'],
    ['Garmin GPS 64 GB Edge 1040', 'garmin:edge-1040:64gb'],
    ['Garmin GPS 42 Venu 3S', 'garmin:venu-3s:unknown'],
    ['Garmin GPS 66sr', 'garmin:gps-66sr:unknown'],
    ['Garmin GPS 60 Black', 'garmin:gps-60:unknown'],
    ['Garmin GPS 18x LVC', 'garmin:gps-18x:unknown'],
    ['Garmin GPS 67i', 'garmin:gps-67i:unknown'],
    ['Garmin GPS 12 XL', 'garmin:gps-12:unknown'],
    ['Garmin GPS 64GB Edge 1040', 'garmin:edge-1040:64gb'],
    ['Garmin GPS 72mm Fenix', 'garmin:fenix:unknown'],
    ['Garmin GPS 42 Fenix 7', 'garmin:fenix-7:unknown'],
    // A comma after the number, or a "Máy định vị" prefix, keeps the GPS model.
    ['Garmin GPS 73, Máy định vị cầm tay', 'garmin:gps-73:unknown'],
    ['Máy định vị Garmin GPS 73', 'garmin:gps-73:unknown'],
    // A "GPS" between the prefix and the brand goes with the prefix (DOS/Rate#1481).
    ['Máy định vị GPS Garmin GPS 73', 'garmin:gps-73:unknown'],
    ['Máy định vị GPS Garmin eTrex 22x', 'garmin:etrex-22x:unknown'],
    ['Máy định vị cầm tay Garmin GPS 64s', 'garmin:gps-64s:unknown'],
    ['Samsung Galaxy S24 + Plus 256GB', 'samsung:galaxy-s24-plus:256gb'],
    ['Samsung (Hàng chính hãng) Galaxy A55 256GB', 'samsung:galaxy-a55:256gb'],
    ['Samsung 256GB', 'samsung:unkeyed:256gb'],
  ] as const) {
    assert.equal(keyOf(title), key, title);
  }
  // The brand's line stands for it; promo phrases with "Off", "Sốc" or a percentage.
  assert.equal(keyOf('Sale Galaxy S26 Ultra 12GB/256GB'), 'samsung:galaxy-s26-ultra:256gb');
  assert.equal(keyOf('Live Điện thoại Redmi Note 14 8GB/256GB'), 'xiaomi:redmi-note-14:256gb');
  assert.equal(keyOf('Sale Off Xiaomi 15T 12GB/512GB'), 'xiaomi:15t:512gb');
  assert.equal(keyOf('Sale Sốc Xiaomi 15T 12GB/512GB'), 'xiaomi:15t:512gb');
  assert.equal(
    keyOf('Sale off 50% Samsung Galaxy S26 Ultra 256GB'),
    'samsung:galaxy-s26-ultra:256gb'
  );
  // A promo word not right before the brand is part of the model: JBL's Live line.
  assert.equal(keyOf('Live Pro 2 - JBL chính hãng'), 'jbl:live-pro-2:unknown');
  assert.equal(keyOf('Live Beam 3 - JBL chính hãng'), 'jbl:live-beam-3:unknown');
  assert.equal(keyOf('Samsung Galaxy Buds Live'), 'samsung:galaxy-buds-live:unknown');
  // A two-digit storage first: "64GB/4GB" is 64GB with 4GB RAM.
  assert.equal(keyOf('Samsung Galaxy A05 64GB/4GB'), 'samsung:galaxy-a05:64gb');
  assert.equal(keyOf('Samsung Galaxy A05 64/4GB'), 'samsung:galaxy-a05:64gb');
  // A model number or screen size before a RAM/ROM pair is no storage: the pair is the
  // chain's last link, and only a GB-stated or 32+ first number is reversed (DOS/Rate#1438).
  for (const [title, storage] of [
    ['Xiaomi Redmi 13/8GB/256GB', ':256gb'],
    ['Asus Vivobook 14/8GB/512GB', ':512gb'],
    ['Samsung Galaxy Tab S9 11/8GB/128GB', ':128gb'],
    ['Xiaomi Pad 6 11/8GB/256GB', ':256gb'],
    ['MacBook Air M2 13/8GB/256GB', ':256gb'],
    ['Realme GT 6 16/12GB/512GB', ':512gb'],
    ['Samsung Galaxy S24 8/256GB', ':256gb'],
    ['Samsung Galaxy S24 12GB/1TB', ':1024gb'],
    // No storage after the pair: the 8GB is RAM and the storage stays unknown.
    ['Asus Vivobook 14/8GB', ':unknown'],
    // A RAM word after the pair names the RAM, so a small storage first still reads.
    ['Samsung Galaxy S5 16/2GB RAM', ':16gb'],
    ['Samsung Galaxy S3 mini 8/1GB RAM', ':8gb'],
    // A list of variants keys as its first, as before.
    ['Oppo A3 6GB/128GB/8GB/256GB', ':128gb'],
    ['Samsung A06 4/64GB/6/128GB', ':64gb'],
    // Storage first, the list still keys as its first variant (DOS/Rate#1457).
    ['Samsung Galaxy Tab A9 64GB/4GB/128GB/8GB', ':64gb'],
    // So does a three-digit storage first, but two storages list no pair (DOS/Rate#1467).
    ['Samsung Galaxy A16 128GB/4GB/256GB/8GB', ':128gb'],
    ['Samsung Galaxy Tab S9 FE 128GB/6GB/256GB/8GB', ':128gb'],
    ['Samsung Galaxy S24 128GB/256GB/512GB', ':unknown'],
  ] as const) {
    assert.ok(keyOf(title).endsWith(storage), `${title} -> ${keyOf(title)}`);
  }
  // A number glued to a RAM/ROM chain is the model's number when the model has none
  // yet, and a screen size after a numbered model (DOS/Rate#1448).
  for (const [title, key] of [
    ['Xiaomi Redmi 13/8GB/256GB', 'xiaomi:redmi-13:256gb'],
    ['Asus Vivobook 14/8GB/512GB', 'asus:vivobook-14-8gb-ram:512gb'],
    ['Lenovo LOQ 15/16GB/512GB/RTX 4050', 'lenovo:loq-15-16gb-ram:512gb'],
    ['Samsung Galaxy Tab S9 11/8GB/128GB', 'samsung:galaxy-tab-s9:128gb'],
    ['Xiaomi Pad 6 11/8GB/256GB', 'xiaomi:pad-6:256gb'],
    ['Realme GT 6 16/12GB/512GB', 'realme:gt-6:512gb'],
    ['Xiaomi Redmi 13/8/256GB', 'xiaomi:redmi-13:256gb'],
    // A lettered head is the model's too; a decimal head is a screen size.
    ['Xiaomi Redmi 13C/8GB/256GB', 'xiaomi:redmi-13c:256gb'],
    ['Xiaomi Redmi A3/4GB/64GB', 'xiaomi:redmi-a3:64gb'],
    ['Honor X9/8GB/256GB', 'honor:x9:256gb'],
    ['Asus Vivobook 15.6/8GB/512GB', 'asus:vivobook-8gb-ram:512gb'],
    // A RAM then a non-storage ("5G", mAh, inches) is no chain: no model number.
    ['Xiaomi Redmi 8/256GB/5G', 'xiaomi:redmi:256gb'],
    ['Oppo Reno 12/256GB/5G', 'oppo:reno:256gb'],
    ['Xiaomi Redmi Note 8/128GB/5000mAh', 'xiaomi:redmi-note:128gb'],
    ['Samsung Galaxy Fold 12/512GB/5G', 'samsung:galaxy-fold:512gb'],
    // Nor is a date.
    ['Samsung Galaxy Fold 11/11/2026 12GB 512GB', 'samsung:galaxy-fold:512gb'],
    // A bare number right after the brand names no model.
    ['Samsung 13/8GB/256GB', 'samsung:unkeyed:256gb'],
    // Nor is a network.
    ['Xiaomi 5G/8GB/256GB', 'xiaomi:unkeyed:256gb'],
    ['Samsung Galaxy A55 5G/8GB/256GB', 'samsung:galaxy-a55:256gb'],
    // A word glued to the chain is the model's last word (DOS/Rate#1457).
    ['Xiaomi Redmi Note 13 Pro/12GB/512GB', 'xiaomi:redmi-note-13-pro:512gb'],
    ['Xiaomi Redmi Note 13 Pro Plus/12GB/512GB', 'xiaomi:redmi-note-13-pro-plus:512gb'],
    // A stop word glued to the chain is no model word.
    ['Samsung Galaxy A55 RAM/8GB/256GB', 'samsung:galaxy-a55:256gb'],
    ['Samsung Galaxy A55 Mới/8GB/256GB', 'samsung:galaxy-a55:256gb'],
    // A RAM word before a storage-first pair names a RAM.
    ['Lenovo ThinkPad T14 RAM 32GB/16GB/512GB SSD', 'lenovo:thinkpad-t14:512gb'],
    ['Lenovo ThinkPad T14 RAM - 32GB/16GB/512GB SSD', 'lenovo:thinkpad-t14:512gb'],
    ['Lenovo ThinkPad T14 RAM-32GB/16GB/512GB SSD', 'lenovo:thinkpad-t14:512gb'],
    ['Samsung Galaxy Tab A9 64GB/4GB/128GB/8GB', 'samsung:galaxy-tab-a9:64gb'],
    // A memory type after the RAM word still names a RAM (DOS/Rate#1467).
    ['Lenovo ThinkPad T14 RAM DDR4 32GB/16GB/512GB SSD', 'lenovo:thinkpad-t14:512gb'],
    // A shop word glued to the run is no model word; a word glued to a storage alone,
    // or to a shop word, is; "S24+" keeps its plus.
    ['Samsung Galaxy A55 ChínhHãng/8GB/256GB', 'samsung:galaxy-a55:256gb'],
    ['Xiaomi Redmi Note 13 Pro Plus/256GB', 'xiaomi:redmi-note-13-pro-plus:256gb'],
    ['Xiaomi Redmi Note 13 Pro Plus/Mới 100%', 'xiaomi:redmi-note-13-pro-plus:unknown'],
    ['Samsung Galaxy S24+/12GB/256GB', 'samsung:galaxy-s24-plus:256gb'],
    ['Samsung Galaxy A55/256GB', 'samsung:galaxy-a55:256gb'],
    ['Samsung Galaxy A55 ROM128/256GB', 'samsung:galaxy-a55:256gb'],
    ['Samsung Galaxy A55 RAM8GB/256GB', 'samsung:galaxy-a55:256gb'],
    ['Samsung Galaxy A55 Quốctế/256GB', 'samsung:galaxy-a55:256gb'],
    // Nor is a colour (DOS/Rate#1481).
    ['Samsung Galaxy A55 Đen/256GB', 'samsung:galaxy-a55:256gb'],
    ['Samsung Galaxy A55 Xanh/8GB/128GB', 'samsung:galaxy-a55:128gb'],
    ['Samsung Galaxy A55 Trắng/256GB', 'samsung:galaxy-a55:256gb'],
    ['Apple iPhone 15 Black/128GB', 'apple:iphone-15:128gb'],
    ['Samsung Galaxy A55 Navy/256GB', 'samsung:galaxy-a55:256gb'],
    // A two-word colour leaves the model whole.
    ['Xiaomi 14T Titan Gray/256GB', 'xiaomi:14t:256gb'],
    ['Samsung Galaxy S24 Ultra Titan Gray/256GB', 'samsung:galaxy-s24-ultra:256gb'],
    ['Samsung Galaxy Z Flip6 Silver Shadow/256GB', 'samsung:galaxy-z-flip6:256gb'],
    ['Samsung Galaxy A55 Xanh Dương/256GB', 'samsung:galaxy-a55:256gb'],
    ['Oppo A58 Xanh Lá/128GB', 'oppo:a58:128gb'],
    // "Titan" alone is a model word.
    ['Laptop MSI GT77 Titan/32GB/1TB', 'msi:gt77-titan-32gb-ram:1024gb'],
    ['Laptop MSI GT77 Titan RAM/32GB/1TB', 'msi:gt77-titan-32gb-ram:1024gb'],
    // Two colours glued together are no glued run: the cap still holds.
    ['Samsung Galaxy Note 20 Ultra Black/White 12GB/256GB', 'samsung:galaxy-note-20-ultra:256gb'],
    ['Xiaomi Pad 6 WiFi6/8GB/256GB', 'xiaomi:pad-6:256gb'],
    ['Lenovo ThinkPad P16 RAM 128GB/16GB RAM SSD 1TB', 'lenovo:thinkpad-p16:1024gb'],
    ['Lenovo ThinkPad T14 RAM DDR 32GB/16GB/512GB SSD', 'lenovo:thinkpad-t14:512gb'],
    ['Lenovo ThinkPad T14 RAM DDR4 3200MHz 32GB/16GB/512GB', 'lenovo:thinkpad-t14:512gb'],
    // Two storages, largest first, form no pair: "128GB/64GB" lists two variants.
    ['Apple iPhone 11 128GB/64GB', 'apple:iphone-11:unknown'],
    ['Lenovo ThinkPad P16 RAM 128GB/32GB RAM SSD 1TB', 'lenovo:thinkpad-p16:1024gb'],
  ] as const) {
    assert.equal(keyOf(title), key, title);
  }
  // A spaced Fold or Flip number keys like the glued one, and keeps its "Ultra" or "FE";
  // the iPad mini's launch year names its generation (DOS/Rate#1491).
  for (const [title, key] of [
    ['Samsung Galaxy Z Fold 8 Ultra 5G 256GB', 'samsung:galaxy-z-fold8-ultra:256gb'],
    ['Samsung Galaxy Z Fold8 Ultra 256GB', 'samsung:galaxy-z-fold8-ultra:256gb'],
    ['Samsung Galaxy Fold8 Ultra 256GB', 'samsung:galaxy-z-fold8-ultra:256gb'],
    ['Samsung Galaxy Z Fold 8 256GB', 'samsung:galaxy-z-fold8:256gb'],
    ['Samsung Galaxy Z Flip 8 256GB', 'samsung:galaxy-z-flip8:256gb'],
    ['Samsung Galaxy Z Flip 7 FE 128GB', 'samsung:galaxy-z-flip7-fe:128gb'],
    ['Samsung Galaxy Z Fold Special Edition 512GB', 'samsung:galaxy-z-fold-special:512gb'],
    ['Apple iPad mini (2026) Wi-Fi 128GB', 'apple:ipad-mini-8:128gb'],
    ['iPad mini 2026 128GB', 'apple:ipad-mini-8:128gb'],
    ['Apple iPad mini 8 Wi-Fi 128GB', 'apple:ipad-mini-8:128gb'],
    // Another brand's "Flip 6" and a date after "Fold" are left alone, and so are the
    // older "Galaxy Fold 2" and "Galaxy Flip 3" keys and the first "Galaxy Fold 5G".
    ['JBL Flip 6 tặng dây', 'jbl:flip-6:unknown'],
    ['Samsung Galaxy Fold 12/512GB/5G', 'samsung:galaxy-fold:512gb'],
    ['Samsung Galaxy Fold 2 256GB', 'samsung:galaxy-fold-2:256gb'],
    ['Samsung Galaxy Flip 3 128GB', 'samsung:galaxy-flip-3:128gb'],
    ['Samsung Galaxy Fold 5G 512GB', 'samsung:galaxy-fold:512gb'],
    // The model ends after the number and an "Ultra" or "FE".
    ['Samsung Galaxy Z Fold 8 Xanh 256GB', 'samsung:galaxy-z-fold8:256gb'],
    ['Samsung Galaxy Z Fold 8 7.6 inch 256GB', 'samsung:galaxy-z-fold8:256gb'],
    ['Samsung Galaxy Z Flip 8 8 256GB', 'samsung:galaxy-z-flip8:256gb'],
    ['Samsung Galaxy Z Fold 8 2026 256GB', 'samsung:galaxy-z-fold8:256gb'],
    ['Samsung Galaxy Z Fold 8 Ultra Đen 512GB', 'samsung:galaxy-z-fold8-ultra:512gb'],
    ['Samsung Galaxy Z Fold6 Silver Shadow 12GB 256GB', 'samsung:galaxy-z-fold6:256gb'],
    ['Samsung Galaxy Z Fold 8, 256GB', 'samsung:galaxy-z-fold8:256gb'],
    ['Samsung Galaxy Z Fold8 Ultra/12GB/256GB', 'samsung:galaxy-z-fold8-ultra:256gb'],
    ['Samsung Galaxy Z Flip8 FE/8GB/256GB', 'samsung:galaxy-z-flip8-fe:256gb'],
    ['Apple iPad mini 2026k 64GB', 'apple:ipad-mini:64gb'],
    ['iPad mini (A17 Pro) Wi-Fi 128GB', 'apple:ipad-mini-7:128gb'],
    // The mini 8 by its chip, as FPT Shop and TGDD title it (DOS/Rate#1502).
    ['iPad mini A20 Pro WiFi 128GB', 'apple:ipad-mini-8:128gb'],
    ['iPad mini A20 Pro 5G 256GB', 'apple:ipad-mini-8:256gb'],
    ['Apple iPad mini (A20 Pro) Wi-Fi 512GB', 'apple:ipad-mini-8:512gb'],
    ['Máy tính bảng iPad mini A20 Pro Wi-Fi + Cellular 128GB', 'apple:ipad-mini-8:128gb'],
    ['iPad mini 8.3 inch A20 Pro Wi-Fi 128GB', 'apple:ipad-mini-8:128gb'],
    ['iPad mini A20Pro 128GB', 'apple:ipad-mini-8:128gb'],
    ['iPad mini A20 128GB', 'apple:ipad-mini-8:128gb'],
    ['Máy tính bảng iPad mini A20 Pro WiFi 128GB Chính hãng VN/A Tím', 'apple:ipad-mini-8:128gb'],
    ['iPad mini A20 Pro 256GB WiFi tặng ốp lưng', 'apple:ipad-mini-8:256gb'],
    ['iPad mini A20 Pro so sánh A17 Pro 128GB', 'apple:ipad-mini-8:128gb'],
    // A part number, or an A20 in a gift or bundle, is no chip of this iPad.
    ['iPad mini A2033 64GB', 'apple:ipad-mini:64gb'],
    ['iPad mini WiFi 64GB tặng ốp Galaxy A20', 'apple:ipad-mini:64gb'],
    ['iPad mini 64GB + Samsung Galaxy A20', 'apple:ipad-mini:64gb'],
    ['iPad mini 64GB tặng: ốp Galaxy A20', 'apple:ipad-mini:64gb'],
    ['iPad mini 64GB+Samsung Galaxy A20', 'apple:ipad-mini:64gb'],
    // A title in decomposed Unicode cuts at the gift like a composed one.
    ['iPad mini 64GB tặng ốp Galaxy A20'.normalize('NFD'), 'apple:ipad-mini:64gb'],
    // Who it is for is no other product: the chip after it still counts.
    ['iPad mini cho bé A20 Pro 128GB', 'apple:ipad-mini-8:128gb'],
    ['iPad mini for kids A20 Pro 128GB', 'apple:ipad-mini-8:128gb'],
    // A stated generation still wins, and a model without the chip keeps its key.
    ['iPad mini 7 A17 Pro 128GB', 'apple:ipad-mini-7:128gb'],
    ['Apple iPad mini 8.3 inch (A17 Pro) Wi-Fi 128GB', 'apple:ipad-mini-7:128gb'],
    ['Apple iPad mini 2024 128GB', 'apple:ipad-mini:128gb'],
    // A gift in brackets or without diacritics, a "|" bundle and a Galaxy model are no
    // chip; the first chip counts; "+ Cellular" is the iPad's own; a launch year
    // before the chip names an older mini; a chip only in a gift names none
    // (DOS/Rate#1510).
    ['iPad mini 64GB (Tặng ốp Galaxy A20)', 'apple:ipad-mini:64gb'],
    ['iPad mini 64GB tang op lung Galaxy A20', 'apple:ipad-mini:64gb'],
    ['iPad mini 128GB | Galaxy A20', 'apple:ipad-mini:128gb'],
    ['iPad mini A15/A20 Pro 64GB', 'apple:ipad-mini:64gb'],
    ['iPad mini Wi-Fi + Cellular 128GB (A20 Pro)', 'apple:ipad-mini-8:128gb'],
    ['iPad mini 2019 A20', 'apple:ipad-mini:unknown'],
    ['iPad mini 128GB kèm bút A17 Pro', 'apple:ipad-mini:128gb'],
    // The A17 Pro names the mini 7 whatever the year; a "|" separates specs; a lone
    // "Kem" is a colour, not a gift.
    ['iPad mini 2024 A17 Pro 128GB', 'apple:ipad-mini-7:128gb'],
    ['iPad mini (2024) A17 Pro 128GB', 'apple:ipad-mini-7:128gb'],
    ['iPad mini (2026) A17 Pro 128GB', 'apple:ipad-mini-7:128gb'],
    ['iPad mini | A17 Pro | 128GB', 'apple:ipad-mini-7:128gb'],
    ['iPad mini 128GB | A20 Pro', 'apple:ipad-mini-8:128gb'],
    ['iPad mini Kem A20 Pro 128GB', 'apple:ipad-mini-8:128gb'],
    ['iPad mini màu Vàng Kem chip A17 Pro 128GB', 'apple:ipad-mini-7:128gb'],
    ['iPad mini | A20 Pro | 128GB', 'apple:ipad-mini-8:128gb'],
    // "Dùng cho" names a use unless another product follows it.
    ['iPad mini dùng cho học tập, chip A17 Pro 128GB', 'apple:ipad-mini-7:128gb'],
    ['iPad mini 64GB dùng cho Galaxy A20', 'apple:ipad-mini:64gb'],
  ] as const) {
    assert.equal(keyOf(title), key, title);
  }
  // "Titanium" and "Titan" are laptop model words, not colours; "Jade", "Gem" and "Sky"
  // start two-word colours; Garmin's GPS prefixes and its "GPS 73" (DOS/Rate#1495).
  for (const [title, key] of [
    ['Lenovo ThinkPad X1 Titanium/16GB/512GB', 'lenovo:thinkpad-x1-titanium-16gb-ram:512gb'],
    ['Lenovo ThinkPad X1 Titanium 16GB/512GB', 'lenovo:thinkpad-x1-titanium-16gb-ram:512gb'],
    ['ThinkPad X1 Yoga Titanium Bạc/16GB/512GB', 'lenovo:thinkpad-x1-yoga-titanium-16gb-ram:512gb'],
    ['MSI GT77 Titan Đen/32GB/1TB', 'msi:gt77-titan:1024gb'],
    // A phone's "Titan" still starts its colour.
    ['Samsung Galaxy S24 Ultra Titan Đen/256GB', 'samsung:galaxy-s24-ultra:256gb'],
    ['Samsung Galaxy S24 Ultra Titan Gray/256GB', 'samsung:galaxy-s24-ultra:256gb'],
    ['iPhone 16 Pro Max Titan Đen/256GB', 'apple:iphone-16-pro-max:256gb'],
    ['Samsung Galaxy S24 Jade Green/256GB', 'samsung:galaxy-s24:256gb'],
    ['Samsung Galaxy A55 Gem Green/8GB/256GB', 'samsung:galaxy-a55:256gb'],
    ['Samsung Galaxy S24 Sky Blue/256GB', 'samsung:galaxy-s24:256gb'],
    ['Máy định vị GPS cầm tay Garmin GPSMAP 66i', 'garmin:gpsmap-66i:unknown'],
    ['Thiết bị định vị GPS Garmin GPS 73', 'garmin:gps-73:unknown'],
    ['Garmin GPS 73', 'garmin:gps-73:unknown'],
    // "Jade", "Gem" and "Sky" only start their own colour: "Galaxy Sky" and "Liquid Jade"
    // are models.
    ['Samsung Galaxy Sky Black/16GB', 'samsung:galaxy-sky:16gb'],
    ['Acer Liquid Jade Black/16GB', 'acer:liquid-jade:16gb'],
    // Phantom is a colour name at Samsung and Asus, a line at Tecno (DOS/Rate#1495).
    ['Samsung Galaxy S23 Phantom Black/256GB', 'samsung:galaxy-s23:256gb'],
    ['Samsung Galaxy S22 Ultra Phantom Đen/256GB', 'samsung:galaxy-s22-ultra:256gb'],
    ['Tecno Phantom Black/12GB/256GB', 'khac:tecno-phantom:256gb'],
    ['MSI Pulse GL66 Titanium Gray/16GB/512GB', 'msi:pulse-gl66:512gb'],
    // A laptop's "Titan Gray" or "Titanium Gray" is still its colour name.
    ['Laptop Dell Latitude 7440 Titan Gray/16GB/512GB', 'dell:latitude-7440-16gb-ram:512gb'],
    ['Laptop Lenovo Yoga Slim 7 Titanium Gray/16GB/512GB', 'lenovo:yoga-slim-7-16gb-ram:512gb'],
    ['MSI Prestige 14 Titan Gray/16GB/512GB', 'msi:prestige-14-16gb-ram:512gb'],
    // Nor is it a model word in other laptop lines, before a Vietnamese colour or after one.
    ['Laptop Dell Latitude 7440 Titan Xám/16GB/512GB', 'dell:latitude-7440-16gb-ram:512gb'],
    ['Laptop Dell Latitude 7440 Gray Titanium/16GB/512GB', 'dell:latitude-7440-16gb-ram:512gb'],
    ['Laptop Dell Latitude 7440 Black Titanium/16GB/512GB', 'dell:latitude-7440-16gb-ram:512gb'],
    // "chính hãng" between the GPS prefix and the brand.
    ['Thiết bị định vị GPS chính hãng Garmin GPSMAP 65s', 'garmin:gpsmap-65s:unknown'],
    // A GPS device title that names no model stays unkeyable.
    ['Máy định vị GPS Garmin', 'garmin:unkeyed:unknown'],
  ] as const) {
    assert.equal(keyOf(title), key, title);
  }
  // A long run of promo words costs linear time (CodeQL js/polynomial-redos).
  {
    keyOf('Hot Sale '.repeat(40) + 'Galaxy S26 Ultra 256GB');
    // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
    assertLinearTime(
      'leading promo words take linear time',
      count => {
        const title = 'Hot Sale '.repeat(count) + 'Galaxy S26 Ultra 256GB';
        return () => keyOf(title);
      },
      100,
      REDOS_LINEAR_OPTIONS
    );
  }
  // A brand or model that only starts like a promo word is kept.
  assert.equal(keyOf('Hotwav Cyber 15 8GB/256GB'), 'khac:hotwav-cyber-15:256gb');
  // Two sizes with no slash between stay unresolved, as before.
  assert.equal(keyOf('Samsung Galaxy S26 Ultra 256GB 12GB'), 'samsung:galaxy-s26-ultra:unknown');
  // A watch in a gift or bundle after another Apple product is not the product; the
  // category goes by the product's own part too (DOS/Rate#1407).
  assert.equal(
    keyOf('HomePod mini tặng dây Apple Watch Series 10 42mm'),
    'apple:homepod-mini:unknown'
  );
  assert.equal(
    keyOf('AirPods Pro 2 tặng dây Apple Watch Series 10'),
    'apple:airpods-pro-2:unknown'
  );
  assert.equal(keyOf('AirPods Pro 2 kèm Apple Watch Series 10'), 'apple:airpods-pro-2:unknown');
  assert.equal(keyOf('Apple TV 4K tặng Apple Watch SE'), 'apple:tv-4k:unknown');
  assert.equal(keyOf('MacBook Air M3 + Apple Watch Series 10'), 'apple:macbook-air-m3:unknown');
  assert.equal(keyOf('iPad Pro M4 tặng Apple Watch Series 10'), 'apple:ipad-pro-m4:unknown');
  assert.equal(keyOf('AirPods Pro 2 kèm sạc Apple Watch S10'), 'apple:airpods-pro-2:unknown');
  assert.equal(keyOf('HomePod 2 + Apple Watch Series 10 46mm'), 'apple:homepod-2:unknown');
  assert.equal(
    keyOf('HomePod mini (Tặng dây Apple Watch Series 10 42mm)'),
    'apple:homepod-mini:unknown'
  );
  assert.equal(
    keyOf('HomePod mini [Tặng dây Apple Watch Series 10]'),
    'apple:homepod-mini:unknown'
  );
  assert.equal(keyOf('HomePod mini TẶNG dây Apple Watch Series 10'), 'apple:homepod-mini:unknown');
  assert.equal(
    keyOf('HomePod mini tặng dây Apple Watch Series 10 42mm'.normalize('NFD')),
    'apple:homepod-mini:unknown'
  );
  // So are AirPods: "Apple TV 4K tặng AirPods Pro 2" is the Apple TV.
  assert.equal(keyOf('HomePod mini tặng AirPods 4'), 'apple:homepod-mini:unknown');
  assert.equal(keyOf('Apple TV 4K tặng AirPods Pro 2'), 'apple:tv-4k:unknown');
  assert.equal(keyOf('AirPods 4 tặng ốp'), 'apple:airpods-4:unknown');
  // A watch before the gift, or a gift marker that opens the title, keeps the watch.
  assert.equal(
    keyOf('Apple Watch Series 10 46mm tặng AirPods Pro 2'),
    'apple:watch-series-10-46mm:64gb'
  );
  assert.equal(
    keyOf('[Tặng dây đeo] Apple Watch Series 10 GPS 46mm'),
    'apple:watch-series-10-46mm:64gb'
  );
  assert.equal(keyOf('Sale sốc tặng quà Apple Watch S10 46mm'), 'apple:watch-series-10-46mm:64gb');
  assert.equal(keyOf('Quà tặng Apple Watch Series 10 46mm'), 'apple:watch-series-10-46mm:64gb');
  assert.equal(
    keyOf('Mua kèm iPhone giảm 500k Apple Watch Series 10 46mm'),
    'apple:watch-series-10-46mm:64gb'
  );
  assert.equal(keyOf('Apple Watch Series 10 46mm tặng ốp'), 'apple:watch-series-10-46mm:64gb');
  assert.equal(
    keyOf('Apple Watch Series 10 GPS + Cellular 46mm'),
    'apple:watch-series-10-46mm:64gb'
  );
  // A bundle inside a gift that opens the title is not the product's own part.
  assert.equal(
    keyOf('[Tặng ốp iPhone + dây đeo] Apple Watch Series 10 46mm'),
    'apple:watch-series-10-46mm:64gb'
  );
  assert.equal(keyOf('[Sạc Apple Watch tặng kèm] AirPods Pro 2'), 'apple:airpods-pro-2:unknown');
  assert.equal(
    keyOf('[Tặng ốp iPhone] AirPods Pro 2 tặng dây Apple Watch Series 10'),
    'apple:airpods-pro-2:unknown'
  );
  assert.equal(
    keyOf('(AirPods Pro 2 tặng dây Apple Watch Series 10) Chính hãng VN/A'),
    'apple:airpods-pro-2:unknown'
  );
  assert.equal(
    keyOf('[Apple Watch Series 10 46mm tặng AirPods] Chính hãng VN/A'),
    'apple:watch-series-10-46mm:64gb'
  );
  assert.equal(
    detectCategorySlug('[Apple Watch Series 10 46mm tặng AirPods] Chính hãng VN/A'),
    'smartwatches'
  );
  // An iPhone, iPad or MacBook in a gift is not the product either, nor is its size; a
  // "+" with a space on one side is a bundle; a non-Apple phone with a gift stays a phone
  // (DOS/Rate#1422).
  assert.equal(keyOf('AirPods Pro 2 tặng ốp iPhone 16'), 'apple:airpods-pro-2:unknown');
  assert.equal(
    keyOf('Apple Watch Series 10 46mm tặng ốp iPhone 16'),
    'apple:watch-series-10-46mm:64gb'
  );
  assert.equal(keyOf('MacBook Air M3 tặng ốp iPhone 15'), 'apple:macbook-air-m3:unknown');
  assert.equal(keyOf('MacBook Air M3 15 inch kèm ốp iPhone 13'), 'apple:macbook-air-m3-15:unknown');
  assert.equal(keyOf('MacBook Pro M4 14 inch tặng AirPods 4'), 'apple:macbook-pro-m4-14:unknown');
  assert.equal(keyOf('iPad Pro M4 13 inch tặng Apple Pencil Pro'), 'apple:ipad-pro-m4-13:unknown');
  assert.equal(keyOf('AirPods 4 tặng ốp iPhone'), 'apple:airpods-4:unknown');
  assert.equal(keyOf('HomePod mini +Apple Watch Series 10 42mm'), 'apple:homepod-mini:unknown');
  assert.equal(keyOf('iPhone 15+ 128GB'), 'apple:iphone-15-plus:128gb');
  assert.equal(keyOf('Combo iPhone 15 + AirPods'), 'apple:iphone-15:unknown');
  assert.equal(
    keyOf('Apple Watch Series 10 GPS +Cellular 46mm'),
    'apple:watch-series-10-46mm:64gb'
  );
  assert.equal(detectCategorySlug('HomePod mini +Apple Watch Series 10 42mm'), 'smartphones');
  assert.equal(detectCategorySlug('AirPods Pro 2 tặng ốp iPhone 16'), 'earbuds');
  assert.equal(detectCategorySlug('Samsung Galaxy S25 tặng tai nghe Galaxy Buds 3'), 'smartphones');
  assert.equal(detectCategorySlug('Xiaomi Redmi Note 13 tặng đồng hồ thông minh'), 'smartphones');
  assert.equal(
    detectCategorySlug('Samsung Galaxy S23 FE 128GB | Tặng Galaxy Buds FE'),
    'smartphones'
  );
  assert.equal(detectCategorySlug('Samsung Galaxy Watch 7 tặng sạc'), 'smartwatches');
  assert.equal(detectCategorySlug('Galaxy Buds 3 Pro tặng ốp'), 'earbuds');
  assert.equal(detectCategorySlug('Laptop Asus Vivobook 14 tặng chuột'), 'laptops');
  assert.equal(detectCategorySlug('Sale sốc tặng quà Galaxy Watch 7'), 'smartwatches');
  // Only the gifted product's phrase is dropped: a size before or after it, or after "+
  // Cellular", is the product's own (DOS/Rate#1422).
  for (const [title, key] of [
    [
      'Apple Watch Series 10 Nhôm GPS + Cellular 42mm | Tặng ốp iPhone',
      'apple:watch-series-10-42mm:64gb',
    ],
    [
      'Apple Watch Series 10 GPS + Cellular 46mm tặng ốp iPhone 16',
      'apple:watch-series-10-46mm:64gb',
    ],
    [
      'Apple Watch Series 10 GPS +Cellular 46mm tặng ốp iPhone 16',
      'apple:watch-series-10-46mm:64gb',
    ],
    ['Apple Watch Series 10 [Tặng ốp iPhone] 46mm', 'apple:watch-series-10-46mm:64gb'],
    ['Apple Watch SE 2 GPS + Cellular 44mm tặng AirPods 4', 'apple:watch-se-2-44mm:unknown'],
    ['MacBook Air M3 (Tặng AirPods) 15 inch 8GB 256GB', 'apple:macbook-air-m3-15:256gb'],
    ['MacBook Air M3 2024 - Tặng AirPods 4 - 15 inch 16GB 512GB', 'apple:macbook-air-m3-15:512gb'],
    ['MacBook Air M3 kèm sạc 15 inch tặng AirPods', 'apple:macbook-air-m3-15:unknown'],
    ['iPad Pro M4 (Tặng Apple Pencil Pro) 11 inch Wi-Fi 256GB', 'apple:ipad-pro-m4-11:256gb'],
    ['iPad Air M2 Wi-Fi + Cellular 13 inch tặng Apple Pencil Pro', 'apple:ipad-air-m2-13:unknown'],
    ['iPad Pro M4 Wi-Fi 256GB kèm bút 13 inch tặng AirPods', 'apple:ipad-pro-m4-13:256gb'],
    // A "+" written for "Plus" keeps it.
    ['Galaxy S24 + 256GB', 'samsung:galaxy-s24-plus:256gb'],
    ['Redmi Note 13 Pro +5G', 'xiaomi:redmi-note-13-pro-plus:unknown'],
  ] as const)
    assert.equal(keyOf(title), key, title);
  assert.equal(detectCategorySlug('Galaxy S24 + tặng Galaxy Buds 3'), 'smartphones');
  // Several gifts, a model range in a gift, "khi mua" and "+ 5 năm" (DOS/Rate#1422).
  for (const [title, key] of [
    ['AirPods 4 tặng kèm khi mua iPhone 16 Pro Max 256GB', 'apple:iphone-16-pro-max:256gb'],
    ['iPhone 16 256GB tặng kèm khi mua online: tai nghe AirPods 4', 'apple:iphone-16:256gb'],
    ['[Samsung tặng tai nghe] Galaxy Tab S9 8GB 128GB', 'samsung:galaxy-tab-s9:128gb'],
    ['MacBook Air M3 tặng ốp iPhone 13 - 15 Pro Max', 'apple:macbook-air-m3:unknown'],
    ['MacBook Air M3 tặng ốp iPhone 13 – 15 Pro Max', 'apple:macbook-air-m3:unknown'],
    ['MacBook Air M3 tặng AirPods, ốp iPhone 15', 'apple:macbook-air-m3:unknown'],
    [
      'MacBook Air M3 tặng hộp AirPods, tặng bao da iPad, tặng dây Apple Watch, tặng hộp Apple Pencil, tặng ốp iPhone 15',
      'apple:macbook-air-m3:unknown',
    ],
    ['MacBook Air M3 tặng AirPods, 15 inch 16GB 512GB', 'apple:macbook-air-m3-15:512gb'],
    ['MacBook Air M3 tặng AirPods - 15, RAM 16GB SSD 512GB', 'apple:macbook-air-m3-15:512gb'],
    [
      'MacBook Air M3 16GB 512GB tặng AirPods, bản 15 inch hỗ trợ iPhone Mirroring',
      'apple:macbook-air-m3-15:512gb',
    ],
    ['[iPhone 16 256GB] Điện thoại chính hãng tặng tai nghe Bluetooth', 'apple:iphone-16:256gb'],
    [
      'Apple Watch Series 10 GPS + 5 năm bảo hành 46mm tặng AirPods',
      'apple:watch-series-10-46mm:64gb',
    ],
  ] as const)
    assert.equal(keyOf(title), key, title);
  assert.equal(
    detectCategorySlug('AirPods 4 tặng kèm khi mua iPhone 16 Pro Max 256GB'),
    'smartphones'
  );
  assert.equal(
    detectCategorySlug('iPhone 16 256GB tặng kèm khi mua online: tai nghe AirPods 4'),
    'smartphones'
  );
  assert.equal(detectCategorySlug('[Samsung tặng tai nghe] Galaxy Tab S9 8GB 128GB'), 'tablets');
  assert.equal(
    detectCategorySlug('[iPhone 16 256GB] Điện thoại chính hãng tặng tai nghe Bluetooth'),
    'smartphones'
  );
  assert.equal(
    detectCategorySlug('[Samsung tặng bao da] Máy tính bảng Galaxy Tab S9 8GB 128GB'),
    'tablets'
  );
  assert.equal(
    detectCategorySlug('[Honor tặng chuột] Laptop Honor MagicBook X16 16GB 512GB'),
    'laptops'
  );
  assert.equal(
    keyOf('AirPods 4 tặng kèm khi mua iPhone 16 Pro Max'),
    'apple:iphone-16-pro-max:unknown'
  );
  assert.equal(
    keyOf('Apple Watch Series 10 GPS +Cellular 46mm tặng AirPods'),
    'apple:watch-series-10-46mm:64gb'
  );
  assert.equal(
    keyOf('iPad Pro M4 (Tặng Apple Pencil Pro) 13 inch 256GB'),
    'apple:ipad-pro-m4-13:256gb'
  );
  // The cut stays linear on a long run of separators.
  // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
  assertLinearTime(
    'gift cut is linear',
    count => {
      const titles = [
        `Apple Watch Series 10 46mm${','.repeat(count)}x`,
        `HomePod mini${' +'.repeat(count / 2)}x`,
        `[${'['.repeat(count)}x`,
      ];
      return () => {
        for (const title of titles) detectCategorySlug(title);
      };
    },
    64_000,
    REDOS_LINEAR_OPTIONS
  );
  // The gifted AirPods no longer make the watch earbuds, so it keys like the bare title.
  assert.equal(keyOf('Apple Watch Ultra 2 49mm tặng AirPods'), keyOf('Apple Watch Ultra 2 49mm'));
  assert.equal(
    detectCategorySlug('HomePod mini tặng dây Apple Watch Series 10 42mm'),
    'smartphones'
  );
  assert.equal(detectCategorySlug('AirPods Pro 2 tặng dây Apple Watch Series 10'), 'earbuds');
  assert.equal(detectCategorySlug('iPad Pro M4 tặng Apple Watch Series 10'), 'tablets');
  assert.equal(detectCategorySlug('MacBook Air M3 + Apple Watch Series 10'), 'laptops');
  assert.equal(
    detectCategorySlug('Apple iPhone 15 Plus 128GB tặng đồng hồ thông minh'),
    'smartphones'
  );
  assert.equal(detectCategorySlug('Apple Watch Series 10 46mm tặng AirPods Pro 2'), 'smartwatches');
  assert.equal(detectCategorySlug('Sale sốc tặng quà Apple Watch S10 46mm'), 'smartwatches');
  assert.equal(
    detectCategorySlug('AirPods Pro 2 kèm Apple Watch Series 10'.normalize('NFD')),
    'earbuds'
  );
  assert.equal(detectCategorySlug('HomePod mini (Tặng dây Apple Watch Series 10)'), 'smartphones');
  assert.equal(detectCategorySlug('[Tặng dây đeo] Apple Watch Series 10 GPS 46mm'), 'smartwatches');
  // Nothing is a brand of its own, CMF its line; a bracketed generation keys like a
  // plain one, so Phone (3), (3a) and (2a) Plus are three phones (DOS/Rate#1446).
  for (const [title, key] of [
    ['Nothing Phone (3) 256GB', 'nothing:phone-3:256gb'],
    ['Nothing Phone (3a) 256GB', 'nothing:phone-3a:256gb'],
    ['Nothing Phone (2a) Plus 256GB', 'nothing:phone-2a-plus:256gb'],
    ['Nothing - Phone (3) 256GB', 'nothing:phone-3:256gb'],
    ['Nothing Phone 3a Pro 12GB 256GB', 'nothing:phone-3a-pro:256gb'],
    ['Điện thoại Nothing Phone (3a) Pro 5G 12GB/256GB', 'nothing:phone-3a-pro:256gb'],
    ['CMF Phone 1 8GB 128GB', 'nothing:cmf-phone-1:128gb'],
    ['CMF by Nothing Phone 2 Pro 8GB 256GB', 'nothing:cmf-phone-2-pro:256gb'],
    ['Nothing Ear (a)', 'nothing:ear-a:unknown'],
    ['Nothing Headphone (1)', 'nothing:headphone-1:unknown'],
    ['Hot Sale CMF Phone 2 Pro 256GB', 'nothing:cmf-phone-2-pro:256gb'],
    ['Nothing Ear (open)', 'nothing:ear-open:unknown'],
    ['Nothing Ear (stick)', 'nothing:ear-stick:unknown'],
    // A Nothing product in a gift or bundle is not the brand.
    ['Honor X9c kèm tai nghe Nothing Ear (a)', 'honor:x9c:unknown'],
    ['Honor Magic 7 Pro tặng CMF Buds Pro 2', 'honor:magic-7-pro:unknown'],
    ['Mac mini M4 + Nothing Ear (a)', 'apple:mac-mini-m4:unknown'],
    ['Honor 200 256GB tặng Nothing Ear (2)', 'honor:200:256gb'],
    ['Nothing Phone (3) 256GB tặng CMF Buds Pro 2', 'nothing:phone-3:256gb'],
    ['Nothing Phone (3a) (Pro) 256GB', 'nothing:phone-3a-pro:256gb'],
    ['Nothing Phone (2a) + 256GB', 'nothing:phone-2a-plus:256gb'],
    ['NothingPhone (3) 256GB', 'nothing:phone-3:256gb'],
    ['NothingPhone (3a) Pro 256GB', 'nothing:phone-3a-pro:256gb'],
    ['Nothing - Phone (3) 256GB tặng CMF Buds Pro 2', 'nothing:phone-3:256gb'],
    ['[Nothing tặng ốp] Nothing - Phone (3) 256GB', 'nothing:phone-3:256gb'],
  ] as const)
    assert.equal(keyOf(title), key, title);
  // "nothing" as a word is no brand.
  for (const title of ['Tai nghe Bluetooth nothing compares 2 u', 'Áo thun nothing phone-related'])
    assert.ok(keyOf(title).startsWith('khac:'), title);
  for (const title of [
    'Nothing Phone 3 tặng CMF Watch Pro 2',
    'Nothing Phone 3 tặng Nothing Ear (a)',
    'CMF Phone 2 Pro tặng CMF Buds 2a',
  ])
    assert.equal(detectCategorySlug(title), 'smartphones', title);
  assert.equal(detectCategorySlug('CMF by Nothing Watch Pro 2'), 'smartwatches');
  assert.equal(detectCategorySlug('CMF by Nothing Buds Pro 2'), 'earbuds');
  assert.equal(detectCategorySlug('Nothing Ear (2)'), 'earbuds');
  assert.equal(detectCategorySlug('CMF Watch Pro 2'), 'smartwatches');
  assert.equal(detectCategorySlug('Nothing Phone (3) 256GB'), 'smartphones');
  // With no line matched, the family the title names first, else iPhone.
  assert.equal(keyOf('MacBook M4'), 'apple:macbook:unknown');
  assert.equal(keyOf('Apple "iPad" 256GB'), 'apple:ipad:256gb');
  assert.equal(keyOf('Đặt trước iPhone mới, ưu đãi MacBook'), 'apple:iphone:unknown');
  assert.equal(keyOf('Đặt trước MacBook mới, ưu đãi iPhone'), 'apple:macbook:unknown');
  assert.equal(keyOf('Túi MacBook, iPhone mới'), 'apple:unkeyed:unknown');
  assert.equal(keyOf('Apple Watch Band 45mm'), 'apple:watch:unknown');
  assert.equal(keyOf('Apple AirPods Case'), 'apple:airpods:unknown');
  assert.equal(keyOf('Apple Swatch band'), 'apple:iphone:unknown');
  assert.equal(keyOf('Apple watchOS 11 hướng dẫn'), 'apple:iphone:unknown');
  // Long whitespace stays linear in the Apple patterns (CodeQL js/polynomial-redos).
  const appleSpaceTitles = (spaces: string): string[] => [
    `Apple iPad${spaces}x`,
    `Apple iPad 11${spaces}x`,
    `Apple iPad 11 (${spaces}x`,
    `Apple Watch${spaces}(2nd generation)`,
    `Apple Watch SE${spaces}2`,
    `Apple iPad mini 7${spaces}inch`,
    `Apple Watch SE 2${spaces}mm`,
  ];
  for (const title of appleSpaceTitles(' '.repeat(50_000))) keyOf(title);
  // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
  assertLinearTime(
    'a 50k-space Apple title must not hang',
    count => {
      const titles = appleSpaceTitles(' '.repeat(count));
      return () => {
        for (const title of titles) keyOf(title);
      };
    },
    50_000,
    REDOS_LINEAR_OPTIONS
  );
  // "Omen" only as a word: Sennheiser "Momentum" is not HP.
  assert.equal(brandOf('Tai nghe Sennheiser Momentum 4 Wireless'), 'Sennheiser');
  assert.equal(brandOf('Laptop HP Omen 16 512GB'), 'HP');
  // A generation past the 4-token cap stays in the model, so generations key apart...
  assert.equal(
    keyOf(
      'Laptop Lenovo ThinkPad X1 Carbon Gen 13 - 21NS010BVN (Ultra 7-258V/ 32GB/ 512GB/ Win 11 Pro)'
    ),
    'lenovo:thinkpad-x1-carbon-gen-13-32gb-ram:512gb'
  );
  assert.equal(
    keyOf('Lenovo ThinkPad X1 Carbon Gen 11 512GB'),
    'lenovo:thinkpad-x1-carbon-gen-11:512gb'
  );
  assert.equal(
    keyOf('Lenovo ThinkPad X1 Carbon Gen 12 512GB'),
    'lenovo:thinkpad-x1-carbon-gen-12:512gb'
  );
  assert.equal(keyOf('Lenovo IdeaPad Slim 5 Gen 9 512GB'), 'lenovo:ideapad-slim-5-gen-9:512gb');
  assert.equal(keyOf('Lenovo Legion 5 Gen 9 512GB'), 'lenovo:legion-5-gen-9:512gb');
  // ...unless a product code in the model already names it: both titles are one laptop.
  for (const [withGen, plain] of [
    [
      'Laptop Lenovo IdeaPad Slim 3 15IAH8 Gen 8 i5 16GB 512GB',
      'Laptop Lenovo IdeaPad Slim 3 15IAH8 512GB',
    ],
    ['Laptop Lenovo Yoga 7 2-in-1 14AHP9 Gen 9 512GB', 'Laptop Lenovo Yoga 7 2-in-1 14AHP9 512GB'],
  ]) {
    assert.equal(keyOf(withGen), keyOf(plain), withGen);
  }
  assert.equal(
    keyOf('Laptop Lenovo IdeaPad Slim 3 15IAH8 512GB'),
    'lenovo:ideapad-slim-3-15iah8:512gb'
  );
  // A code before the 4-token cap names it too, with no "-gen" left over.
  assert.equal(keyOf('Laptop Lenovo Legion 5 15IRX9 Gen 9 512GB'), 'lenovo:legion-5-15irx9:512gb');
  assert.equal(
    keyOf('Laptop Lenovo IdeaPad 5 15IAH8 Gen 8 512GB'),
    keyOf('Laptop Lenovo IdeaPad 5 15IAH8 512GB')
  );
  // "2-in-1" and short model names ("T14s") are no product codes: generations key apart.
  assert.notEqual(
    keyOf('Laptop Lenovo Yoga 9i 2-in-1 Gen 8 1TB'),
    keyOf('Laptop Lenovo Yoga 9i 2-in-1 Gen 9 1TB')
  );
  assert.equal(
    keyOf('Laptop Lenovo ThinkPad X1 2-in-1 Gen 10 1TB'),
    'lenovo:thinkpad-x1-2-in-1-gen-10:1024gb'
  );
  assert.notEqual(
    keyOf('Lenovo ThinkPad T14s Gen 4 512GB'),
    keyOf('Lenovo ThinkPad T14s Gen 5 512GB')
  );
  // A bare "Đồng hồ" prefix is dropped like "Đồng hồ thông minh", and a comma ends the model.
  assert.equal(
    keyOf('Đồng hồ Garmin Epix Gen 2, Back,Gray Carbon DLC Titanium'),
    'garmin:epix-gen-2:unknown'
  );
  assert.equal(keyOf('Đồng hồ Garmin Fenix 8 47mm'), 'garmin:fenix-8:unknown');
  assert.equal(keyOf('Đồng hồ thông minh Garmin Venu 3'), 'garmin:venu-3:unknown');
  assert.equal(
    keyOf('Đồng hồ đeo tay thông minh Samsung Galaxy Watch FE 2024'),
    'samsung:galaxy-watch-fe-2024:unknown'
  );
  assert.equal(keyOf('Đồng hồ Garmin Forerunner 265'), 'garmin:forerunner-265:8gb');
  // The 265S (42mm) is its own model and never takes the 265's 46mm specs (DOS/Rate#1222).
  for (const title of [
    'Garmin Forerunner 265S 42mm',
    'Đồng hồ Garmin Forerunner 265S',
    'Garmin Forerunner 265 S Music',
    'Garmin Forerunner 265s Đen',
    'Garmin Forerunner 265S42mm',
    'Garmin Forerunner 265-S 42mm',
  ]) {
    const fr265s = normalizer.normalize(createDummyShopeeProduct(title));
    assert.equal(fr265s.model_key, 'garmin:forerunner-265s:unknown', title);
    assert.equal(fr265s.is_benchmark_enriched, false, title);
    assert.equal(fr265s.battery_mah, null, title);
  }
  // A word that starts with S is no 265S suffix, Vietnamese ones included (DOS/Rate#1262).
  for (const title of [
    'Garmin Forerunner 265 Sport',
    'Garmin Forerunner 265 Sạc nhanh',
    'Garmin Forerunner 265 sale',
    'Garmin Forerunner 265 Sạc',
    'Garmin Forerunner 265 Sắc nét',
    'Garmin Forerunner 265 S/M',
  ]) {
    assert.equal(keyOf(title), 'garmin:forerunner-265:8gb', title);
  }
  assert.equal(keyOf('Garmin Forerunner 265 S'), 'garmin:forerunner-265s:unknown');
  // A band size "S/M" after the 265 is no 265S.
  assert.equal(keyOf('Garmin Forerunner 265 S/M band'), 'garmin:forerunner-265:8gb');
  assert.equal(keyOf('Garmin Forerunner 265 S-M band'), 'garmin:forerunner-265:8gb');
  assert.equal(
    keyOf('Điện thoại Samsung Galaxy S25 Ultra, Điện thoại AI, Tìm kiếm thông minh'),
    'samsung:galaxy-s25-ultra:unknown'
  );
  // A comma right after the brand is not the end of the model; "Plus," still counts.
  assert.equal(keyOf('Samsung, Galaxy S25 Ultra 256GB'), keyOf('Samsung Galaxy S25 Ultra 256GB'));
  assert.equal(keyOf('Samsung, Galaxy A55 5G 256GB'), 'samsung:galaxy-a55:256gb');
  assert.equal(
    keyOf('Xiaomi Redmi Note 14 Pro Plus, 12GB/256GB'),
    'xiaomi:redmi-note-14-pro-plus:256gb'
  );
  assert.equal(
    keyOf('Xiaomi Redmi Note 14 Pro Plus 5G 256GB'),
    'xiaomi:redmi-note-14-pro-plus:256gb'
  );
  // A semicolon ends the model like a comma, and "Plus;" still counts.
  assert.equal(
    keyOf('Xiaomi Redmi Note 14 Pro Plus; 12GB/256GB'),
    'xiaomi:redmi-note-14-pro-plus:256gb'
  );
  assert.equal(keyOf('Đồng hồ Garmin Epix Gen 2; Titanium'), 'garmin:epix-gen-2:unknown');
  console.log('  ✅ [2/5] RAM/ROM Disambiguation & Identity Safety passed');

  // 3. Multi-Category Benchmark Enrichment (Tablets, Laptops, Smartwatches, Earbuds)
  const ipad = normalizer.normalize(
    createDummyShopeeProduct('Máy tính bảng Apple iPad Pro M4 256GB WiFi')
  );
  assert.equal(ipad.category_slug, 'tablets');
  assert.equal(ipad.model_key, 'apple:ipad-pro-m4:256gb');
  assert.equal(ipad.is_benchmark_enriched, true);
  assert.equal(ipad.specifications.hardware?.chipset, 'Apple M4 (3 nm)');
  // Retail titles put the chip after the screen size; it must still reach the key, and
  // the screen size keys the 11 and 13 inch models apart (DOS/Rate#1113).
  for (const title of [
    'Máy tính bảng Apple iPad Pro 11 inch M4 Wi-Fi 256GB',
    'Apple iPad Pro 11 inch M4 WiFi 256GB - Chính hãng',
  ]) {
    const sized = normalizer.normalize(createDummyShopeeProduct(title));
    assert.equal(sized.model_key, 'apple:ipad-pro-m4-11:256gb', title);
    // The registry has one entry per line, so a sized title is still enriched.
    assert.equal(sized.is_benchmark_enriched, true, title);
  }
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('MacBook Air 13 inch M3 8GB 256GB')).model_key,
    'apple:macbook-air-m3-13:256gb'
  );
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('Tai nghe Apple AirPods Pro 2 USB-C MTJV3'))
      .model_key,
    normalizer.normalize(createDummyShopeeProduct('Apple AirPods Pro 2 USB-C')).model_key,
    'part numbers such as MTJV3 must not read as a chip'
  );

  const tabS10Ultra = normalizer.normalize(
    createDummyShopeeProduct('Máy tính bảng Samsung Galaxy Tab S10 Ultra 5G 12GB RAM 256GB')
  );
  assert.equal(tabS10Ultra.category_slug, 'tablets');
  assert.equal(tabS10Ultra.model_key, 'samsung:galaxy-tab-s10-ultra:256gb');
  assert.equal(tabS10Ultra.is_benchmark_enriched, true);

  const xiaomiPad = normalizer.normalize(
    createDummyShopeeProduct('Máy tính bảng Xiaomi Pad 6S Pro 12.4 8GB RAM 256GB')
  );
  assert.equal(xiaomiPad.category_slug, 'tablets');
  assert.equal(xiaomiPad.model_key, 'xiaomi:pad-6s-pro:256gb');
  assert.equal(xiaomiPad.is_benchmark_enriched, true);

  const macbook = normalizer.normalize(
    createDummyShopeeProduct('Laptop Apple MacBook Air M3 16GB RAM 512GB SSD')
  );
  assert.equal(macbook.category_slug, 'laptops');
  assert.equal(macbook.model_key, 'apple:macbook-air-m3:512gb');
  assert.equal(macbook.is_benchmark_enriched, true);
  assert.equal(macbook.specifications.hardware?.chipset, 'Apple M3 (3 nm)');

  const zenbook = normalizer.normalize(
    createDummyShopeeProduct('Laptop ASUS Zenbook S 14 OLED UX5406 32GB RAM 1TB SSD')
  );
  assert.equal(zenbook.category_slug, 'laptops');
  assert.equal(zenbook.model_key, 'asus:zenbook-s-14:1024gb');
  assert.equal(zenbook.is_benchmark_enriched, true);

  const thinkpad = normalizer.normalize(
    createDummyShopeeProduct('Laptop Lenovo ThinkPad X1 Carbon Gen 12 32GB RAM 512GB')
  );
  assert.equal(thinkpad.category_slug, 'laptops');
  assert.equal(thinkpad.model_key, 'lenovo:thinkpad-x1-carbon-gen-12:512gb');
  assert.equal(thinkpad.is_benchmark_enriched, true);

  const watchUltra = normalizer.normalize(
    createDummyShopeeProduct('Đồng hồ thông minh Apple Watch Ultra 2 49mm')
  );
  assert.equal(watchUltra.category_slug, 'smartwatches');
  assert.equal(watchUltra.model_key, 'apple:watch-ultra-2:64gb');
  assert.equal(watchUltra.needs_review, false);
  assert.equal(watchUltra.is_benchmark_enriched, true);

  const galaxyWatchUltra = normalizer.normalize(
    createDummyShopeeProduct('Đồng hồ thông minh Samsung Galaxy Watch Ultra 47mm LTE')
  );
  assert.equal(galaxyWatchUltra.category_slug, 'smartwatches');
  assert.equal(galaxyWatchUltra.model_key, 'samsung:galaxy-watch-ultra:32gb');
  assert.equal(galaxyWatchUltra.is_benchmark_enriched, true);

  const garminFr265 = normalizer.normalize(
    createDummyShopeeProduct('Đồng hồ thông minh Garmin Forerunner 265 Music')
  );
  assert.equal(garminFr265.category_slug, 'smartwatches');
  assert.equal(garminFr265.model_key, 'garmin:forerunner-265:8gb');
  assert.equal(garminFr265.is_benchmark_enriched, true);

  // A storage-less title of a registry model sold in several storage sizes keys as
  // ':unknown', never at a guessed default size (DOS/Rate#1094). Labeled fixtures from
  // the Rate-Services audit run 40252379212.
  const storagelessRegistryTitles: Array<[string, string]> = [
    // A 16GB/512GB CellphoneS listing that used to key under the 1TB master.
    ['Laptop ASUS Zenbook S 14 UX5406AA-SU348W', 'asus:zenbook-s-14:unknown'],
    // "12GB" is RAM: the title names no storage.
    ['Samsung Galaxy S26 Ultra 5G 12GB', 'samsung:galaxy-s26-ultra:unknown'],
    ['Apple iPhone 18 Pro Max', 'apple:iphone-18-pro-max:unknown'],
    ['Apple iPhone 18 Pro', 'apple:iphone-18-pro:unknown'],
    ['Lenovo ThinkPad X1 Carbon Gen 12 Ultra 7 155U', 'lenovo:thinkpad-x1-carbon-gen-12:unknown'],
    // DOS/Rate#1189: CellphoneS SKU 21KC008PVN is the 1TB config; before #1094 this
    // title keyed at the registry default and logged "Storage: 512GB" on 2026-10-25.
    [
      'Laptop Lenovo ThinkPad X1 Carbon Gen 12 21KC008PVN',
      'lenovo:thinkpad-x1-carbon-gen-12:unknown',
    ],
    ['Máy tính bảng iPad Pro M5 11 inch WiFi', 'apple:ipad-pro-m5-11:unknown'],
    ['Máy tính bảng Xiaomi Pad 7 Pro', 'xiaomi:pad-7-pro:unknown'],
  ];
  for (const [title, expectedKey] of storagelessRegistryTitles) {
    const storageless = normalizer.normalize(createDummyShopeeProduct(title));
    assert.equal(storageless.model_key, expectedKey, title);
    assert.equal(storageless.storage_gb, null, title);
    assert.equal(storageless.needs_review, true, title);
    assert.equal(storageless.is_benchmark_enriched, true, title);
    assert.equal(storageless.specifications.hardware?.storage_gb, undefined, title);
  }
  // The same SKU with its configuration in the title keys at 1TB, never the 512GB master.
  assert.equal(
    keyOf(
      'Laptop Lenovo ThinkPad X1 Carbon Gen 12 21KC008PVN (Ultra 7 155H/ 32GB/ 1TB SSD/ 14 inch 2.8K OLED/ Win 11 Pro)'
    ),
    'lenovo:thinkpad-x1-carbon-gen-12:1024gb'
  );
  const storagelessZenbook = normalizer.normalize(
    createDummyShopeeProduct('Laptop ASUS Zenbook S 14 UX5406AA-SU348W')
  );
  assert.equal(storagelessZenbook.name, 'Asus Zenbook S 14');
  assert.equal(storagelessZenbook.slug, 'asus-zenbook-s-14');
  // A title that names its storage still keys at it.
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('Apple iPhone 18 Pro Max 512GB')).model_key,
    'apple:iphone-18-pro-max:512gb'
  );
  // A watch generation ships in one storage size, so its storage is known without the
  // title naming it (the single-storage watches above keep their keys).
  assert.equal(
    normalizer.normalize(createDummyShopeeProduct('Apple Watch Series 11 GPS 46mm')).model_key,
    'apple:watch-series-11-46mm:64gb'
  );

  const sonyBuds = normalizer.normalize(
    createDummyShopeeProduct('Tai nghe chống ồn Sony WF-1000XM5 Chính hãng')
  );
  assert.equal(sonyBuds.category_slug, 'earbuds');
  assert.equal(sonyBuds.brand, 'Sony');
  assert.equal(sonyBuds.model, 'WF-1000XM5');
  assert.equal(sonyBuds.needs_review, false);
  assert.equal(sonyBuds.is_benchmark_enriched, true);

  const galaxyBuds3Pro = normalizer.normalize(
    createDummyShopeeProduct('Tai nghe Bluetooth Samsung Galaxy Buds3 Pro Chính hãng')
  );
  assert.equal(galaxyBuds3Pro.category_slug, 'earbuds');
  assert.equal(galaxyBuds3Pro.model_key, 'samsung:galaxy-buds3-pro:unknown');
  assert.equal(galaxyBuds3Pro.is_benchmark_enriched, true);
  console.log('  ✅ [3/5] Multi-Category Benchmark Enrichment (5 Categories, 12 Flagships) passed');

  // 4. 10-Field-Groups Zod Schema Conformance
  for (const item of [
    s24,
    ipad,
    tabS10Ultra,
    xiaomiPad,
    macbook,
    zenbook,
    thinkpad,
    watchUltra,
    galaxyWatchUltra,
    garminFr265,
    sonyBuds,
    galaxyBuds3Pro,
  ]) {
    const parsed = ProductSpecificationsSchema.safeParse(item.specifications);
    assert.equal(parsed.success, true, `10-Group Zod validation failed for ${item.model_key}`);
  }
  console.log('  ✅ [4/5] 10-Field-Groups Zod Schema Conformance passed');

  // 5. Flagship Seed Dataset Multi-Category Coverage
  const countsByCat = new Map<string, number>();
  for (const dev of FLAGSHIP_DEVICES_TO_SEED) {
    countsByCat.set(dev.categorySlug, (countsByCat.get(dev.categorySlug) || 0) + 1);
    const parsed = ProductSpecificationsSchema.safeParse(dev.specifications);
    assert.equal(parsed.success, true, `Seed spec validation failed for ${dev.model_key}`);
  }
  for (const cat of ['smartphones', 'tablets', 'laptops', 'smartwatches', 'earbuds']) {
    assert.ok(
      (countsByCat.get(cat) || 0) >= 3,
      `Expected at least 3 flagship seed devices in category "${cat}", got ${countsByCat.get(cat) || 0}`
    );
  }
  console.log('  ✅ [5/6] Flagship Seed Dataset Multi-Brand Coverage (>=3 per Category) passed');

  // 6. Spec-only catalog: no fabricated listings, reviews, prices or expert scores
  for (const dev of FLAGSHIP_DEVICES_TO_SEED) {
    for (const field of [
      'listings',
      'expert_rating',
      'expert_review_summary',
      'expert_criteria_scores',
    ]) {
      assert.ok(
        !(field in dev),
        `Seed catalog entry ${dev.model_key} must not carry synthetic field "${field}"`
      );
    }
  }
  console.log('  ✅ [6/7] Spec-Only Catalog (no synthetic listings or expert scores) passed');

  // 7. ArenaSpecSyncer (GSMArena [data-spec] + PhoneArena Split Camera) & 14 2026 Multi-Category Flagships (36 Total Catalog)
  const {
    parseGsmArenaHtmlToSpecs,
    parseGsmArenaBrandCatalogHtml,
    parsePhoneArenaCatalogHtml,
    countPopulatedFieldGroups,
    UPSTREAM_2026_ARENA_REFERENCE_URLS,
  } = await import('../arena-spec-syncer.js');

  const sampleGsmHtml = `
    <h1 data-spec="modelname">Xiaomi 18 Pro Max</h1>
    <td data-spec="announced">2026, September 23</td>
    <td data-spec="status">Available. Released 2026, September</td>
    <td data-spec="dimensions">162.8 x 77.6 x 8.5 mm</td>
    <td data-spec="weight">228 g (8.04 oz)</td>
    <td data-spec="bodyother">IP69 dust tight and water resistant (high pressure water jets; immersible up to 2m for 30 min)</td>
    <td data-spec="displaytype">LTPO AMOLED, 68B colors, 120Hz, Dolby Vision, 3500 nits (peak)</td>
    <td data-spec="displaysize">6.9 inches, 114.5 cm2 (~91.2% screen-to-body ratio)</td>
    <td data-spec="displayresolution">1440 x 3200 pixels, 20:9 ratio (~510 ppi density)</td>
    <td data-spec="displayprotection">Xiaomi Dragon Crystal Glass 2</td>
    <td data-spec="os">Android 17, HyperOS 4</td>
    <td data-spec="chipset">Qualcomm Snapdragon 8 Elite Extreme Gen 6 (2 nm)</td>
    <td data-spec="cpu">Octa-core (2x4.75 GHz Oryon V3 + 6x3.80 GHz)</td>
    <td data-spec="gpu">Adreno 850</td>
    <td data-spec="internalmemory">256GB 12GB RAM, 512GB 16GB RAM, 1TB 16GB RAM</td>
    <td data-spec="memoryother">UFS 4.1</td>
    <td data-spec="cam1modules">200 MP, f/1.6, 23mm (wide), 1/1.28", OIS<br>50 MP, f/2.0, 14mm, 115˚ (ultrawide)<br>200 MP, f/2.5, 75mm (periscope telephoto), 3.2x optical zoom, OIS</td>
    <td data-spec="cam1video">8K@30fps, 4K@24/30/60/120fps, Dolby Vision HDR</td>
    <td data-spec="cam2modules">32 MP, f/2.0, 22mm (wide)</td>
    <td data-spec="batdescription1">Si/C Li-Ion 8500 mAh, non-removable</td>
    <td data-spec="batcharging">100W wired, PD3.0, 50W wireless, 27W reverse wireless</td>
    <td data-spec="wlan">Wi-Fi 802.11 a/b/g/n/ac/6e/7, tri-band</td>
    <td data-spec="bluetooth">6.0, A2DP, LE, aptX HD, LHDC 5.0</td>
    <td data-spec="usb">USB Type-C 3.2 Gen 2, DisplayPort, OTG</td>
    <td data-spec="nfc">Yes</td>
    <td data-spec="gps">GPS (L1+L5), GLONASS, BDS, GALILEO</td>
    <td data-spec="sensors">Fingerprint (under display, ultrasonic), accelerometer, gyro, proximity, compass</td>
  `;
  const synced = parseGsmArenaHtmlToSpecs(sampleGsmHtml, {
    gsmarenaUrl: 'https://www.gsmarena.com/xiaomi_18_pro_max-14288.php',
    phonearenaUrl: 'https://www.phonearena.com/phones/Xiaomi-18-Pro-Max_id12894',
  });
  assert.equal(synced.brand, 'Xiaomi');
  assert.equal(synced.model, '18 Pro Max');
  assert.equal(synced.ramGb, 16);
  assert.equal(synced.storageGb, 1024);
  assert.equal(synced.screenSizeInch, 6.9);
  assert.equal(synced.batteryMah, 8500);
  assert.ok(synced.specifications.camera?.main_camera?.startsWith('200 MP'));
  assert.ok(synced.specifications.camera?.second_camera?.startsWith('50 MP'));
  assert.ok(synced.specifications.camera?.third_camera?.startsWith('200 MP'));
  assert.equal(synced.specifications.battery?.fast_charging_w, 100);
  assert.equal(synced.specifications.battery?.reverse_charging, true);
  // The page states no network: 5G is unknown and no cellular group is invented (#1196).
  // It states no sound or SAR either: no multimedia or regulatory group is invented (#1754).
  assert.equal(synced.has5g, null);
  assert.equal(
    countPopulatedFieldGroups(synced.specifications as unknown as Record<string, unknown>),
    7
  );
  const syncedWithNetwork = parseGsmArenaHtmlToSpecs(
    `${sampleGsmHtml}<td data-spec="nettech">GSM / CDMA / HSPA / LTE / 5G</td>` +
      `<td data-spec="loudspeaker">Yes, with stereo speakers</td>` +
      `<td data-spec="sar-us">1.10 W/kg (head)</td>`
  );
  assert.equal(syncedWithNetwork.has5g, true);
  assert.equal(
    countPopulatedFieldGroups(
      syncedWithNetwork.specifications as unknown as Record<string, unknown>
    ),
    10
  );

  const gsmBrandItems = parseGsmArenaBrandCatalogHtml(
    `<div class="makers"><ul><li><a href="xiaomi_18_pro_max-14288.php"><strong><span>18 Pro Max</span></strong></a></li></ul></div>`,
    'Xiaomi'
  );
  assert.equal(gsmBrandItems.length, 1);
  assert.equal(gsmBrandItems[0]?.name, 'Xiaomi 18 Pro Max');

  const paCatalogItems = parsePhoneArenaCatalogHtml(
    `<a href="/phones/Samsung-Galaxy-S26-Ultra_id12621">Samsung Galaxy S26 Ultra</a>`
  );
  assert.equal(paCatalogItems.length, 1);
  assert.equal(paCatalogItems[0]?.name, 'Samsung Galaxy S26 Ultra');

  // Ensure all 14 canonical 2026 upstream devices across 5 categories are present in FLAGSHIP_DEVICES_TO_SEED (a floor of 36 seed entries: sourced Wave 1 seed files only add to it, DOS/Rate#1994)
  assert.equal(UPSTREAM_2026_ARENA_REFERENCE_URLS.length, 14);
  assert.ok(FLAGSHIP_DEVICES_TO_SEED.length >= 36);
  const seededModelKeys = new Set(FLAGSHIP_DEVICES_TO_SEED.map(d => d.model_key));
  for (const ref of UPSTREAM_2026_ARENA_REFERENCE_URLS) {
    assert.ok(
      seededModelKeys.has(ref.model_key),
      `Missing 2026 flagship ${ref.model_key} (${ref.name}) in FLAGSHIP_DEVICES_TO_SEED`
    );
  }

  // Verify ProductNormalizer recognizes 2026 multi-category flagships
  const normPad7 = normalizer.normalize(
    createDummyShopeeProduct(
      'Máy tính bảng Xiaomi Pad 7 Pro (12GB/256GB) Màn hình 3.2K 144Hz Chính Hãng',
      12490000
    )
  );
  assert.equal(normPad7.model_key, 'xiaomi:pad-7-pro:256gb');
  assert.equal(normPad7.category_slug, 'tablets');
  assert.equal(normPad7.is_benchmark_enriched, true);

  console.log(
    '  ✅ [7/8] ArenaSpecSyncer (GSMArena/PhoneArena 10-Group Parser), 14 2026 Multi-Category Flagships & >=36 Seeded Devices passed'
  );

  // 8. AiSpecEnricher Fail-Closed Validation & Provenance (K4, C8) (#164)
  const { AiSpecEnricher, sanitizeSpecifications } = await import('../ai-spec-enricher.js');
  const sanitizedValid = sanitizeSpecifications({
    display: { size_inch: '6.8 inches', refresh_rate_hz: '120Hz' },
    hardware: { ram_gb: '12GB', storage_gb: '256GB' },
  });
  assert.equal(sanitizedValid.display?.size_inch, 6.8);
  assert.equal(sanitizedValid.hardware?.ram_gb, 12);

  const enricher = new AiSpecEnricher({ apiKey: '' });
  const benchmarkCandidate = await enricher.enrichCandidate(s24);
  assert.equal(benchmarkCandidate.spec_source, 'benchmark_registry');
  console.log(
    '  ✅ [8/9] AiSpecEnricher Fail-Closed Validation, Provenance & Batch Retry Hardening (K4, C8) (#164) passed'
  );

  // 9. Data Contract Hardening: Numeric Bounds, MasterProduct Defaults & ScrapedProductSchema (Audit T15) (#171)
  const { MasterProductSchema, ScrapedProductSchema } = await import('@repo/shared-data');
  assert.equal(
    ProductSpecificationsSchema.safeParse({
      hardware: { ram_gb: -8 },
    }).success,
    false,
    'Negative ram_gb must fail ProductSpecificationsSchema'
  );
  assert.equal(
    ProductSpecificationsSchema.safeParse({
      battery: { capacity_mah: 9999999 },
    }).success,
    false,
    'Out-of-bounds capacity_mah must fail ProductSpecificationsSchema'
  );

  const defaultMaster = MasterProductSchema.parse({
    id: '00000000-0000-4000-8000-000000000001',
    brand: 'Apple',
    model: 'iPhone 18 Pro Max',
    model_key: 'apple:iphone-18-pro-max:256gb',
    name: 'Apple iPhone 18 Pro Max 256GB',
    slug: 'apple-iphone-18-pro-max-256gb',
  });
  assert.equal(defaultMaster.status, 'draft', 'MasterProductSchema must default to draft');
  assert.equal(
    defaultMaster.user_rating_weighted,
    undefined,
    'MasterProductSchema must not fabricate 0 for user_rating_weighted when omitted'
  );

  const validScraped = ScrapedProductSchema.safeParse(
    createDummyShopeeProduct('Điện thoại Apple iPhone 16 Pro Max 256GB')
  );
  assert.equal(
    validScraped.success,
    true,
    'Valid ShopeeProduct fixture must pass ScrapedProductSchema'
  );
  const invalidScraped = ScrapedProductSchema.safeParse({
    ...createDummyShopeeProduct('Invalid Product'),
    priceMin: -100,
  });
  assert.equal(invalidScraped.success, false, 'Negative priceMin must fail ScrapedProductSchema');
  console.log(
    '  ✅ [9/10] Data Contract Hardening: Numeric Bounds, Draft/Null Defaults & ScrapedProductSchema (Audit T15) (#171) passed'
  );

  // 10. Deep-Merge 10-Field-Group Specifications, Defensive Cache Cloning & Bounded Memory Cache (#496)
  const { MAX_SPEC_CACHE_ENTRIES, cloneAiEnrichmentResponse, mergeProductSpecifications } =
    await import('../ai-spec-enricher.js');
  const { EntityMatcher } = await import('../entity-matcher.js');

  assert.equal(MAX_SPEC_CACHE_ENTRIES, 250);

  const deepMergedSpecs = mergeProductSpecifications(
    {
      hardware: {
        ram_gb: 16,
        storage_gb: 512,
        os: 'Android 15',
      },
      display: {
        size_inch: 6.8,
        refresh_rate_hz: 120,
      },
      regulatory: {
        certifications: 'CE, RoHS',
      },
    },
    {
      hardware: {
        chipset: 'Qualcomm Snapdragon 8 Elite (3 nm)',
        cpu: 'Octa-core',
        os: '   ', // Empty string must not clobber existing 'Android 15'
      },
      camera: {
        main_camera: '200 MP, f/1.7, OIS',
      },
    },
    ['Titan Đen', '  Titan Trắng  ']
  );

  assert.equal(
    deepMergedSpecs.hardware?.ram_gb,
    16,
    'mergeProductSpecifications must preserve base hardware.ram_gb when incoming omits it (#496)'
  );
  assert.equal(
    deepMergedSpecs.hardware?.chipset,
    'Qualcomm Snapdragon 8 Elite (3 nm)',
    'mergeProductSpecifications must merge incoming hardware.chipset (#496)'
  );
  assert.equal(
    deepMergedSpecs.hardware?.os,
    'Android 15',
    'mergeProductSpecifications must not overwrite base string with whitespace-only incoming string (#496)'
  );
  assert.equal(
    deepMergedSpecs.display?.size_inch,
    6.8,
    'mergeProductSpecifications must preserve untouched base field groups (#496)'
  );
  assert.equal(
    deepMergedSpecs.regulatory?.certifications,
    'CE, RoHS',
    'mergeProductSpecifications must preserve base regulatory group (#496)'
  );
  assert.deepEqual(
    deepMergedSpecs.design?.colors,
    ['Titan Đen', 'Titan Trắng'],
    'mergeProductSpecifications must populate design.colors even when design group was absent (#496)'
  );

  const originalAiRes = {
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.7,
    battery_mah: 5000,
    has_5g: true,
    specifications: {
      hardware: { chipset: 'Apple A18 Pro', ram_gb: 12 },
      design: { colors: ['Black'] },
    },
    key_specs: { chip: 'Apple A18 Pro', ram: '12GB' },
  };
  const clonedAiRes = cloneAiEnrichmentResponse(originalAiRes);
  clonedAiRes.specifications.hardware!.chipset = 'Mutated Chip';
  clonedAiRes.specifications.design!.colors!.push('Gold');
  clonedAiRes.key_specs.chip = 'Mutated';
  assert.equal(
    originalAiRes.specifications.hardware?.chipset,
    'Apple A18 Pro',
    'cloneAiEnrichmentResponse must isolate nested specification objects (#496)'
  );
  assert.deepEqual(
    originalAiRes.specifications.design?.colors,
    ['Black'],
    'cloneAiEnrichmentResponse must isolate nested arrays (#496)'
  );
  assert.equal(
    originalAiRes.key_specs.chip,
    'Apple A18 Pro',
    'cloneAiEnrichmentResponse must isolate key_specs (#496)'
  );

  // Verify enrichMasterProductById selects existing specifications and deep-merges them
  let capturedSelectCols = '';
  let capturedUpdatePayload: Record<string, unknown> | null = null;
  const mockEnrichClient = {
    from(table: string) {
      assert.equal(table, 'master_products');
      return {
        select(cols: string) {
          capturedSelectCols = cols;
          return {
            eq(_col: string, _val: string) {
              return {
                async maybeSingle() {
                  return {
                    data: {
                      id: 'master-496',
                      brand: 'ASUS',
                      model: 'Zenbook S 14',
                      storage_gb: 1024,
                      ram_gb: 32,
                      screen_size_inch: 14,
                      battery_mah: null,
                      has_5g: false,
                      name: 'Laptop ASUS Zenbook S 14 OLED',
                      description: 'Intel Core Ultra 7',
                      colors: ['Zumaia Gray'],
                      specifications: {
                        display: { size_inch: 14, refresh_rate_hz: 120 },
                      },
                      key_specs: { screen: '14" 3K OLED 120Hz' },
                    },
                    error: null,
                  };
                },
              };
            },
          };
        },
        update(payload: Record<string, unknown>) {
          capturedUpdatePayload = payload;
          return {
            async eq(_col: string, _val: string) {
              return { data: null, error: null };
            },
          };
        },
      };
    },
  } as unknown as import('../types.js').RateSupabaseClient;

  const stubEnricher = new AiSpecEnricher({ apiKey: '' });
  let capturedCategorySlug: string | undefined;
  stubEnricher.fetchSpecsFromAi = async params => {
    capturedCategorySlug = params.categorySlug;
    return {
      ram_gb: 32,
      storage_gb: 1024,
      screen_size_inch: 14,
      battery_mah: 7200,
      has_5g: false,
      specifications: {
        hardware: { chipset: 'Intel Core Ultra 7 258V' },
      },
      key_specs: { chip: 'Core Ultra 7 258V', storage: '1TB' },
    };
  };

  const enrichMatcher = new EntityMatcher(mockEnrichClient, stubEnricher);
  const enrichedOk = await enrichMatcher.enrichMasterProductById('master-496');
  assert.equal(enrichedOk, true);
  assert.ok(
    capturedSelectCols.includes('specifications'),
    'enrichMasterProductById must select existing specifications from master_products (#496)'
  );
  assert.equal(
    capturedCategorySlug,
    'laptops',
    'enrichMasterProductById must pass inferred categorySlug to fetchSpecsFromAi (#496)'
  );
  const updatedSpecs = (
    capturedUpdatePayload as { specifications?: Record<string, unknown> } | null
  )?.specifications as {
    display?: { size_inch?: number; refresh_rate_hz?: number };
    hardware?: { chipset?: string };
    design?: { colors?: string[] };
  };
  assert.equal(updatedSpecs?.display?.refresh_rate_hz, 120);
  assert.equal(updatedSpecs?.hardware?.chipset, 'Intel Core Ultra 7 258V');
  assert.deepEqual(updatedSpecs?.design?.colors, ['Zumaia Gray']);
  console.log(
    '  ✅ [10/11] Deep-Merge 10-Field-Group Specifications, Defensive Cache Cloning & Bounded Memory Cache (#496) passed'
  );

  // =========================================================================
  // 11. Backfill KeySpecs Merge, Whitespace Field Group Audit & Arena PhoneArena Fallbacks (#503)
  // =========================================================================
  const { mergeKeySpecs, auditMasterSpecs } = await import('../jobs/backfill-specs.js');

  const mergedKeys = mergeKeySpecs(
    { screen: '6.9" LTPO OLED 120Hz', chip: 'Apple A18 Pro', camera: '48MP + 48MP + 12MP' },
    {
      screen: '6.9" Super Retina XDR 120Hz',
      chip: undefined,
      camera: '   ',
      battery: '4685mAh 45W',
    }
  );
  assert.deepEqual(mergedKeys, {
    screen: '6.9" Super Retina XDR 120Hz',
    chip: 'Apple A18 Pro',
    camera: '48MP + 48MP + 12MP',
    battery: '4685mAh 45W',
  });

  assert.equal(
    countPopulatedFieldGroups({
      display: { type: '   ' },
      design: { colors: ['   ', ''] },
      hardware: { chipset: 'Snapdragon 8 Elite' },
    }),
    1,
    'countPopulatedFieldGroups must ignore whitespace-only strings and empty-element arrays (#503)'
  );

  const phoneArenaFallbackSpec = parseGsmArenaHtmlToSpecs('<html></html>', {
    phonearenaHtml: `
      <table>
        <tr><th>Device name</th><td>Google Pixel 10 Pro XL</td></tr>
        <tr><th>Screen size</th><td>6.8"</td></tr>
        <tr><th>Refresh rate</th><td>120 Hz</td></tr>
        <tr><th>System chip</th><td>Google Tensor G5</td></tr>
        <tr><th>RAM</th><td>16 GB RAM</td></tr>
        <tr><th>Internal storage</th><td>256 GB</td></tr>
        <tr><th>Main camera</th><td>50 MP, f/1.7, OIS</td></tr>
        <tr><th>Ultra-wide camera</th><td>48 MP, f/1.9, 123-degree</td></tr>
        <tr><th>Capacity</th><td>5200 mAh</td></tr>
        <tr><th>Charging</th><td>45W USB-C PD 3.1, reverse wireless</td></tr>
        <tr><th>NFC</th><td>No</td></tr>
        <tr><th>Colors</th><td>Obsidian, Porcelain, Hazel</td></tr>
      </table>
    `,
  });
  assert.equal(phoneArenaFallbackSpec.screenSizeInch, 6.8);
  assert.equal(phoneArenaFallbackSpec.specifications.battery?.fast_charging_w, 45);
  assert.equal(phoneArenaFallbackSpec.specifications.connectivity?.nfc, false);
  assert.deepEqual(phoneArenaFallbackSpec.specifications.design?.colors, [
    'Obsidian',
    'Porcelain',
    'Hazel',
  ]);

  await assert.rejects(
    () =>
      auditMasterSpecs({
        from: () => {
          let after: string | null = null;
          const builder = {
            select: () => builder,
            gt: (_col: string, val: string) => {
              after = val;
              return builder;
            },
            order: () => builder,
            limit: async () => ({
              data:
                after === null
                  ? [
                      {
                        id: 'm-ws',
                        name: 'Whitespace Cam Device',
                        model_key: 'test:ws:128gb',
                        specifications: {
                          ...phoneArenaFallbackSpec.specifications,
                          camera: {
                            main_camera: '50 MP',
                            second_camera: '   ',
                          },
                        },
                      },
                    ]
                  : [],
              error: null,
            }),
          };
          return builder;
        },
      } as never),
    /missing camera\.second_camera/,
    'auditMasterSpecs must reject whitespace-only camera.second_camera (#503)'
  );

  console.log(
    '  ✅ [11/12] Backfill KeySpecs Merge, Whitespace Field Group Audit & Arena PhoneArena Fallbacks (#503) passed'
  );

  // =========================================================================
  // 12. ProductNormalizer Category-Aware Fallbacks, Earbud Storage & Title Screen Size (#505)
  // =========================================================================
  const unbenchmarkedEarbuds = normalizer.normalize(
    createDummyShopeeProduct(
      'Tai nghe Bluetooth Bose QuietComfort Ultra Earbuds Chính hãng',
      6990000
    )
  );
  assert.equal(unbenchmarkedEarbuds.category_slug, 'earbuds');
  assert.equal(unbenchmarkedEarbuds.specifications.category_slug, 'earbuds');
  assert.equal(unbenchmarkedEarbuds.storage_gb, null);
  assert.equal(unbenchmarkedEarbuds.variant_name, 'Standard');
  assert.equal(unbenchmarkedEarbuds.needs_review, false);
  assert.ok(unbenchmarkedEarbuds.model_key.endsWith(':unknown'));
  // No category OS or "No SIM" guess (DOS/Rate#1790).
  assert.equal(unbenchmarkedEarbuds.specifications.hardware?.os, undefined);
  assert.equal(unbenchmarkedEarbuds.specifications.cellular?.has_5g, false);
  assert.equal(unbenchmarkedEarbuds.specifications.cellular?.sim_type, undefined);
  // Earbuds have no camera: no category guess (DOS/Rate#1787).
  assert.equal(unbenchmarkedEarbuds.key_specs.camera, undefined);

  const unbenchmarkedLaptop = normalizer.normalize(
    createDummyShopeeProduct(
      'Laptop Dell XPS 14 14.5 inch OLED 16GB RAM 1TB SSD Chính hãng',
      48990000
    )
  );
  assert.equal(unbenchmarkedLaptop.category_slug, 'laptops');
  assert.equal(unbenchmarkedLaptop.specifications.category_slug, 'laptops');
  assert.equal(unbenchmarkedLaptop.screen_size_inch, 14.5);
  assert.equal(unbenchmarkedLaptop.specifications.display?.size_inch, 14.5);
  // No category OS, SIM or chip guess (DOS/Rate#1790).
  assert.equal(unbenchmarkedLaptop.specifications.hardware?.os, undefined);
  assert.equal(unbenchmarkedLaptop.specifications.cellular?.has_5g, false);
  assert.equal(unbenchmarkedLaptop.specifications.cellular?.sim_type, undefined);
  assert.equal(unbenchmarkedLaptop.key_specs.chip, undefined);
  // A laptop outside the registry gets no guessed webcam (DOS/Rate#1787).
  assert.equal(unbenchmarkedLaptop.key_specs.camera, undefined);

  const unbenchmarkedWatch = normalizer.normalize(
    createDummyShopeeProduct('Đồng hồ thông minh Huawei Watch GT 5 Pro 1,4 inch 32GB', 7490000)
  );
  assert.equal(unbenchmarkedWatch.category_slug, 'smartwatches');
  assert.equal(unbenchmarkedWatch.specifications.category_slug, 'smartwatches');
  assert.equal(unbenchmarkedWatch.screen_size_inch, 1.4);
  // A Huawei watch runs no Wear OS: no category OS guess (DOS/Rate#1790).
  assert.equal(unbenchmarkedWatch.specifications.hardware?.os, undefined);
  // A heart sensor is not a camera (DOS/Rate#1787).
  assert.equal(unbenchmarkedWatch.key_specs.camera, undefined);

  const mergedWithCategorySlug = mergeProductSpecifications(unbenchmarkedLaptop.specifications, {
    hardware: { chipset: 'Intel Core Ultra 7 155H' },
  });
  assert.equal(
    mergedWithCategorySlug.category_slug,
    'laptops',
    'mergeProductSpecifications must preserve category_slug after ProductSpecificationsSchema.safeParse (#505)'
  );

  console.log(
    '  ✅ [12/13] ProductNormalizer Category-Aware Fallbacks, Earbud Storage & Title Screen Size (#505) passed'
  );

  // =========================================================================
  // 13. AiReviewAnalyzer MerchantRiskBreakdown Schema Alignment (#521)
  // =========================================================================
  {
    const { AiReviewAnalyzer, merchantRiskBreakdown } = await import('../ai-review-analyzer.js');
    const analyzer521 = new AiReviewAnalyzer({ apiKey: '' });
    const sampleResults521 = [
      {
        review_id: 'r-1',
        verdict: 'authentic' as const,
        flag_category: 'authentic' as const,
        fake_probability: 0.05,
        include_in_rating: true,
        helpfulness_weight: 1.2,
        reason: 'Authentic review',
        signals: {
          burst_pattern_score: 0,
          duplicate_text_ratio: 0,
          account_age_bucket: 'high' as const,
          reviewer_history_score: 0.9,
          language_marker_score: 0.1,
        },
      },
      {
        review_id: 'r-2',
        verdict: 'suspicious' as const,
        flag_category: 'low_value_coin_spam' as const,
        fake_probability: 0.45,
        include_in_rating: false,
        helpfulness_weight: 0,
        reason: 'Coin spam',
        signals: {
          burst_pattern_score: 0.2,
          duplicate_text_ratio: 0.5,
          account_age_bucket: 'medium' as const,
          reviewer_history_score: 0.4,
          language_marker_score: 0.6,
        },
      },
      {
        review_id: 'r-3',
        verdict: 'fake' as const,
        flag_category: 'seeding_fake' as const,
        fake_probability: 0.9,
        include_in_rating: false,
        helpfulness_weight: 0,
        reason: 'Seeding fake',
        signals: {
          burst_pattern_score: 0.85,
          duplicate_text_ratio: 0.8,
          account_age_bucket: 'low' as const,
          reviewer_history_score: 0.1,
          language_marker_score: 0.85,
        },
      },
      {
        review_id: 'r-4',
        verdict: 'suspicious' as const,
        flag_category: 'competitor_sabotage' as const,
        fake_probability: 0.8,
        include_in_rating: false,
        helpfulness_weight: 0,
        reason: 'Sabotage',
        signals: {
          burst_pattern_score: 0.7,
          duplicate_text_ratio: 0.6,
          account_age_bucket: 'low' as const,
          reviewer_history_score: 0.2,
          language_marker_score: 0.7,
        },
      },
    ];

    const eval521 = analyzer521.evaluateMerchantRisk({
      merchantId: 'merch-521',
      platform: 'shopee',
      isOfficial: false,
      reviewResults: sampleResults521,
    });
    assert.equal(eval521.total_reviews, 4);
    assert.equal(eval521.authentic_count, 1);
    assert.equal(eval521.coin_spam_count, 1);
    assert.equal(eval521.seeding_fake_count, 1);
    assert.equal(eval521.sabotage_or_bombing_count, 1);
    assert.equal(eval521.suspicious_ratio_pct, 75);

    let capturedMerchPayload: Record<string, unknown> | null = null;
    const stub521 = {
      from: (table: string) => ({
        select: () => ({
          in: () => ({
            in: async () => ({ data: [], error: null }),
          }),
        }),
        upsert: async () => ({ error: null }),
        update: (payload: Record<string, unknown>) => ({
          eq: async () => {
            if (table === 'merchants') {
              capturedMerchPayload = payload;
            }
            return { error: null };
          },
        }),
      }),
      rpc: async () => ({ error: null }),
    };

    const out521 = await analyzer521.persistAnalysisToSupabase(stub521 as never, {
      productId: 'prod-521',
      masterId: 'master-521',
      merchantId: 'merch-521',
      platform: 'shopee',
      isOfficial: false,
      reviews: [
        {
          id: 'r-1',
          rating_star: 5,
          comment:
            'Máy dùng rất mượt, màn hình 120Hz sáng rõ ngoài trời, pin dùng trọn 1 ngày làm việc.',
        },
        {
          id: 'r-2',
          rating_star: 5,
          comment: 'Hình ảnh mang tính chất nhận xu',
        },
      ],
    });
    // The engine no longer writes the merchant risk; Rate Services' auditor
    // owns it (DOS/Rate#1341). The breakdown it computes keeps its schema.
    assert.equal(capturedMerchPayload, null, 'no merchants.update (#1341)');
    assert.ok(out521.merchantRisk);
    const brk521 = merchantRiskBreakdown(out521.merchantRisk!) as Record<string, unknown>;
    assert.equal(brk521.total_reviews, 2);
    assert.equal(brk521.authentic_count, 1);
    assert.equal(brk521.coin_spam_count, 1);
    assert.equal(brk521.seeding_fake_count, 0);
    assert.equal(brk521.sabotage_or_bombing_count, 0);
    assert.equal(brk521.suspicious_ratio_pct, 50);
  }

  console.log('  ✅ [13/14] AiReviewAnalyzer MerchantRiskBreakdown Schema Alignment (#521) passed');

  // =========================================================================
  // 14. Earbud :unknown Keys, AirPods Pro Years, iPad RAM & Non-Phone Spec Hygiene (#643, #657)
  // =========================================================================
  {
    // #643: Earbuds have no storage variant and must normalize to :unknown
    assert.equal(keyOf('Tai nghe Samsung Galaxy Buds3 Pro'), 'samsung:galaxy-buds3-pro:unknown');
    assert.equal(keyOf('AirPods Pro 2'), 'apple:airpods-pro-2:unknown');
    assert.equal(keyOf('Apple AirPods 4'), 'apple:airpods-4:unknown');

    // #643: FPT Shop AirPods Pro 2022 / 2023 map to AirPods Pro 2 (:unknown)
    assert.equal(keyOf('Tai nghe AirPods Pro 2022'), 'apple:airpods-pro-2:unknown');
    assert.equal(keyOf('Tai nghe AirPods Pro 2023'), 'apple:airpods-pro-2:unknown');
    assert.equal(keyOf('Tai nghe AirPods Pro (2023) USB-C'), 'apple:airpods-pro-2:unknown');

    // #643: FPT Shop names the iPad Pro M5 by its 12GB RAM, which the 256GB and 512GB
    // models share, so the storage stays unknown (#1094).
    const ipadProM5Ram = normalizer.normalize(
      createDummyShopeeProduct('iPad Pro 11 M5 2025 WiFi 12GB')
    );
    assert.equal(ipadProM5Ram.model_key, 'apple:ipad-pro-m5-11:unknown');
    assert.equal(ipadProM5Ram.ram_gb, 12);
    assert.equal(ipadProM5Ram.storage_gb, null);

    const ipadAirRamOnly = normalizer.normalize(
      createDummyShopeeProduct('iPad Air 11 M3 2025 WiFi 8GB')
    );
    assert.equal(ipadAirRamOnly.model_key, 'apple:ipad-air-m3-11:unknown');
    assert.equal(ipadAirRamOnly.ram_gb, 8);
    assert.equal(ipadAirRamOnly.storage_gb, null);

    // #643: Vietnamese diacritic translocation in slugify & Cloudflare challenge brand safety
    assert.equal(brandOf('Just a moment...'), 'Khác');
    assert.equal(brandOf('Please wait a moment'), 'Khác');
    assert.equal(keyOf('Just a moment...'), 'khac:just-a-moment:unknown');
    assert.equal(
      keyOf('Laptop Lenovo ThinkPad X1 dành cho doanh nhân'),
      'lenovo:thinkpad-x1-danh-cho:unknown'
    );
    assert.equal(keyOf('Đồng hồ Samsung Galaxy Watch7 44mm'), 'samsung:galaxy-watch7-44mm:unknown');

    // #657 Case 1: Title-stated RAM beats benchmark RAM. The benchmark (sourced, catalog
    // expansion A3) has the 256GB's 12GB; the 1TB title states its own 16GB.
    const s26Ultra16Gb = normalizer.normalize(
      createDummyShopeeProduct('Samsung Galaxy S26 Ultra - 16GB/1TB')
    );
    assert.equal(s26Ultra16Gb.model_key, 'samsung:galaxy-s26-ultra:1024gb');
    assert.equal(s26Ultra16Gb.ram_gb, 16);
    assert.equal(s26Ultra16Gb.specifications.hardware?.ram_gb, 16);
    assert.equal(s26Ultra16Gb.key_specs.ram, '16GB');

    const s26UltraBenchmarkRam = normalizer.normalize(
      createDummyShopeeProduct('Samsung Galaxy S26 Ultra 256GB')
    );
    assert.equal(s26UltraBenchmarkRam.ram_gb, 12);
    assert.equal(s26UltraBenchmarkRam.specifications.hardware?.ram_gb, 12);

    // #657 Case 2 & 3: Earbuds, watches, tablets, laptops get no phone-shaped storage/RAM/screen/SAR/Face ID
    const wf1000xm6 = normalizer.normalize(createDummyShopeeProduct('Tai nghe Sony WF-1000XM6'));
    assert.equal(wf1000xm6.model_key, 'sony:wf-1000xm6:unknown');
    assert.equal(wf1000xm6.ram_gb, null);
    assert.equal(wf1000xm6.storage_gb, null);
    assert.equal(wf1000xm6.screen_size_inch, null);
    assert.equal(wf1000xm6.specifications.hardware?.ram_gb, undefined);
    assert.equal(wf1000xm6.specifications.hardware?.storage_gb, undefined);
    assert.equal(wf1000xm6.specifications.display?.size_inch, undefined);
    assert.equal(wf1000xm6.specifications.display?.refresh_rate_hz, undefined);
    assert.equal(wf1000xm6.specifications.display?.ppi, undefined);
    assert.equal(wf1000xm6.specifications.regulatory?.sar_head, undefined);
    assert.equal(wf1000xm6.specifications.regulatory?.sar_body, undefined);
    assert.equal(wf1000xm6.specifications.design?.biometrics, undefined);

    const airpodsPro2 = normalizer.normalize(createDummyShopeeProduct('Tai nghe AirPods Pro 2'));
    assert.equal(airpodsPro2.model_key, 'apple:airpods-pro-2:unknown');
    assert.equal(airpodsPro2.ram_gb, null);
    assert.equal(airpodsPro2.storage_gb, null);
    assert.equal(airpodsPro2.screen_size_inch, null);
    assert.equal(airpodsPro2.specifications.design?.biometrics, undefined);
    assert.equal(airpodsPro2.specifications.regulatory?.sar_head, undefined);

    assert.equal(ipad.specifications.design?.biometrics, undefined);
    assert.equal(ipad.specifications.regulatory?.sar_head, undefined);
    assert.equal(macbook.specifications.design?.biometrics, undefined);
    assert.equal(macbook.specifications.regulatory?.sar_head, undefined);
    assert.equal(watchUltra.ram_gb, null);
    assert.equal(watchUltra.specifications.design?.biometrics, undefined);
    assert.equal(watchUltra.specifications.regulatory?.sar_head, undefined);

    // An iPhone keeps its biometrics; a non-Apple phone gets only sourced biometrics
    // (DOS/Rate#1787). A phone gets only a sourced SAR (DOS/Rate#1748, #1754): no template
    // value, inside the registry or outside it.
    assert.equal(s24.specifications.regulatory?.sar_head, undefined);
    assert.equal(s24.specifications.regulatory?.sar_body, undefined);
    assert.equal(s24.specifications.design?.biometrics, undefined);
    const iphone16 = normalizer.normalize(createDummyShopeeProduct('iPhone 16 Pro Max 256GB'));
    assert.equal(iphone16.specifications.design?.biometrics, 'Face ID');
    assert.equal(iphone16.specifications.regulatory?.sar_head, undefined);
    const offRegistry = normalizer.normalize(
      createDummyShopeeProduct('Xiaomi Redmi Note 99 Pro 256GB')
    );
    assert.equal(offRegistry.specifications.regulatory?.sar_head, undefined);
    assert.equal(offRegistry.specifications.regulatory?.sar_body, undefined);
  }
  console.log(
    '  ✅ [14/14] Earbud :unknown Keys, AirPods Pro Years, iPad RAM & Non-Phone Spec Hygiene (#643, #657) passed'
  );

  // =========================================================================
  // 15. ClusterPeerFloor, MerchantReviewRisk & ImporterLogger Numeric & ID Bounds (#1040)
  // =========================================================================
  {
    const { resolveClusterPeerFloorPrice } = await import('../cluster-peer-floor.js');
    const { normalizeSafeId, toValidPrice, mapStoredReview, scoreMerchants } =
      await import('../merchant-review-risk.js');
    const { AiReviewAnalyzer } = await import('../ai-review-analyzer.js');
    const { sanitizeImporterIdentifier, sanitizeLogMeta, ImporterStructuredLogger } =
      await import('../logger.js');

    assert.equal(
      resolveClusterPeerFloorPrice(
        [
          { id: '0', price_current: '0x100000' },
          { id: 'null', price_current: '\u000025000000 ' },
        ],
        'null',
        '0x200000' as unknown as number
      ),
      25_000_000,
      'resolveClusterPeerFloorPrice must not self-exclude sentinel IDs and must reject hex prices while stripping control chars (#1040)'
    );
    assert.equal(
      resolveClusterPeerFloorPrice([], 'prod-1', '\u000018500000 ' as unknown as number),
      18_500_000
    );
    assert.equal(
      resolveClusterPeerFloorPrice([], 'prod-1', '0x100000' as unknown as number),
      undefined
    );

    assert.equal(normalizeSafeId('0'), null);
    assert.equal(normalizeSafeId('0000'), null);
    assert.equal(normalizeSafeId('---'), null);
    assert.equal(normalizeSafeId('null'), null);
    assert.equal(normalizeSafeId('undefined'), null);
    assert.equal(normalizeSafeId('__proto__'), null);
    assert.equal(normalizeSafeId('constructor'), null);
    assert.equal(normalizeSafeId('prototype'), null);
    assert.equal(normalizeSafeId('m-1\u0000bad'), null);
    assert.equal(normalizeSafeId('  m-1040 '), 'm-1040');

    assert.equal(toValidPrice('0x100000'), 0);
    assert.equal(toValidPrice('\u000019990000 '), 19_990_000);

    const mappedRev1040 = mapStoredReview({
      id: '  rev-1040 ',
      product_id: 'p-1',
      rating_star: '0x4',
      comment: 'Good phone',
      review_flags: { verdict: 'authentic', flag_category: 'authentic', include_in_rating: true },
    });
    assert.equal(mappedRev1040?.raw.rating_star, 5);

    const analyzer1040 = new AiReviewAnalyzer({ apiKey: '' });
    const scored1040 = scoreMerchants(
      analyzer1040,
      [
        {
          id: '  merch-1040 ',
          platform: '__proto__',
          is_official: false,
          follower_count: '0x100',
          review_risk_score: '\u000042 ',
        },
      ],
      [
        {
          id: 'prod-1040',
          merchant_id: 'merch-1040',
          cluster_id: '0000',
          price_current: 20_000_000,
        },
      ],
      [
        {
          id: 'rev-1040',
          product_id: 'prod-1040',
          rating_star: '\u00004 ',
          comment: 'Tot',
          review_flags: {
            verdict: 'authentic',
            flag_category: 'authentic',
            include_in_rating: true,
          },
        },
      ],
      new Map()
    );
    assert.equal(scored1040.length, 1);
    assert.equal(scored1040[0]?.merchantId, 'merch-1040');
    assert.equal(scored1040[0]?.previousScore, 42);

    assert.equal(sanitizeImporterIdentifier('0000', 64), '');
    assert.equal(sanitizeImporterIdentifier('---', 64), '');
    assert.equal(sanitizeImporterIdentifier('__proto__', 64), '');
    assert.equal(sanitizeImporterIdentifier('\u0000algo-1 ', 64), 'algo-1');

    const meta1040 = sanitizeLogMeta({
      '__proto__\u0000': 'bad',
      '\u0000api_key ': 'secret',
      err: Object.assign(new Error('failed'), { name: '__proto__' }),
    }) as Record<string, unknown>;
    assert.equal(Object.hasOwn(meta1040, '__proto__'), false);
    assert.equal(meta1040.api_key, '[REDACTED]');
    assert.equal((meta1040.err as { name?: string })?.name, 'Error');

    const impLogger1040 = new ImporterStructuredLogger({
      component: '__proto__',
      runId: '0000',
      jobId: '---',
      platform: 'null',
    });
    const impEntry1040 = impLogger1040.formatEntry('info', 'constructor', 'ok');
    assert.equal(impEntry1040.component, 'Importer');
    assert.equal(impEntry1040.run_id, null);
    assert.equal(impEntry1040.job_id, null);
    assert.equal(impEntry1040.platform, null);
    assert.equal(impEntry1040.event, 'importer.event');

    console.log(
      '  ✅ [15/15] ClusterPeerFloor, MerchantReviewRisk & ImporterLogger Numeric & ID Bounds (#1040) passed'
    );
  }

  // =========================================================================
  // 16. Paging & ShopeeToSupabase URL, Review ID & Entity ID Bounds (#1046)
  // =========================================================================
  {
    const { fetchAllPages, parseShopeeEnqueueUrl, resolveBackfillSupabaseTarget } =
      await import('../paging.js');
    const { platformReviewIdFor, sanitizeIngestionEntityId } =
      await import('../shopee-to-supabase.js');

    // 1. fetchAllPages rejects hex/octal string pageSize/maxPages and clamps positive integers
    const ranges1046: Array<[number, number]> = [];
    await fetchAllPages(
      'hex_page',
      (from, to) => {
        ranges1046.push([from, to]);
        return Promise.resolve({ data: [], error: null });
      },
      '0x10' as unknown as number,
      '0x5' as unknown as number
    );
    assert.deepEqual(ranges1046, [[0, 999]]);

    // 2. parseShopeeEnqueueUrl rejects /verify, /buyer/login, and /search interstitial paths
    assert.equal(
      parseShopeeEnqueueUrl('https://shopee.vn/verify/captcha-i.88201679.27110898667'),
      null
    );
    assert.equal(
      parseShopeeEnqueueUrl('https://shopee.vn/buyer/login/i.88201679.27110898667'),
      null
    );
    assert.equal(parseShopeeEnqueueUrl('https://shopee.vn/search/i.88201679.27110898667'), null);

    // 3. resolveBackfillSupabaseTarget rejects 0.0.0.0 and single-label non-localhost hosts
    assert.throws(() => resolveBackfillSupabaseTarget('https://0.0.0.0:54321'), /invalid hostname/);
    assert.throws(
      () => resolveBackfillSupabaseTarget('https://internal-db:54321'),
      /invalid hostname/
    );
    assert.equal(resolveBackfillSupabaseTarget('http://localhost:54321').host, 'localhost:54321');

    // 4. sanitizeIngestionEntityId and platformReviewIdFor reject sentinels, multi-zero, and whitespace
    assert.equal(sanitizeIngestionEntityId('0000'), null);
    assert.equal(sanitizeIngestionEntityId('---'), null);
    assert.equal(sanitizeIngestionEntityId('__proto__'), null);
    assert.equal(sanitizeIngestionEntityId('rev id'), null);
    assert.equal(sanitizeIngestionEntityId('\u0000rev-1046 '), 'rev-1046');

    const baseRev1046 = {
      reviewId: '0000',
      author: 'User 1046',
      ratingStar: 5,
      comment: 'Solid phone',
      images: [],
    };
    const hashed1046 = platformReviewIdFor(baseRev1046);
    assert.ok(hashed1046.startsWith('rv-'));
    assert.equal(platformReviewIdFor({ ...baseRev1046, reviewId: '__proto__' }), hashed1046);
    assert.equal(platformReviewIdFor({ ...baseRev1046, reviewId: '---' }), hashed1046);
    assert.equal(platformReviewIdFor({ ...baseRev1046, reviewId: 'bad space' }), hashed1046);

    console.log(
      '  ✅ [16/16] Paging & ShopeeToSupabase URL, Review ID & Entity ID Bounds (#1046) passed'
    );
  }

  // =========================================================================
  // 17. EntityMatcher & ArenaSpecSyncer Numeric, Key & ID Bounds (#1053)
  // =========================================================================
  {
    const {
      EntityMatcher,
      sanitizeMatcherEntityId,
      toBoundedPositiveInt,
      toBoundedPositiveNumber,
    } = await import('../entity-matcher.js');
    const { ArenaSpecSyncer, extractGsmArenaDataSpecs } = await import('../arena-spec-syncer.js');

    // 1. toBoundedPositiveInt and toBoundedPositiveNumber strip control chars and reject hex/octal/binary prefixes
    assert.equal(toBoundedPositiveInt('0x10', 2048), null);
    assert.equal(toBoundedPositiveInt('0o20', 2048), null);
    assert.equal(toBoundedPositiveInt('0b1000', 2048), null);
    assert.equal(toBoundedPositiveInt('\u0000 16 \r\n', 2048), 16);
    assert.equal(toBoundedPositiveNumber('0x10', 120), null);
    assert.equal(toBoundedPositiveNumber('\u0000 6.8 \n', 120), 6.8);

    // 2. sanitizeMatcherEntityId and enrichMasterProductById reject multi-zero, pure-punctuation, internal whitespace, and prototype keys
    assert.equal(sanitizeMatcherEntityId('0000'), '');
    assert.equal(sanitizeMatcherEntityId('---'), '');
    assert.equal(sanitizeMatcherEntityId('__proto__'), '');
    assert.equal(sanitizeMatcherEntityId('constructor'), '');
    assert.equal(sanitizeMatcherEntityId('prototype'), '');
    assert.equal(sanitizeMatcherEntityId('id with space'), '');
    assert.equal(sanitizeMatcherEntityId('  master-1053  '), 'master-1053');

    const matcher1053 = new EntityMatcher({} as never);
    await assert.rejects(
      () => matcher1053.enrichMasterProductById('0000'),
      /masterId must be a non-empty string/
    );
    await assert.rejects(
      () => matcher1053.enrichMasterProductById('__proto__'),
      /masterId must be a non-empty string/
    );

    // 3. extractGsmArenaDataSpecs rejects prototype-pollution and pure-punctuation keys
    const specs1053 = extractGsmArenaDataSpecs(
      `<td data-spec="__proto__">polluted</td>
       <td data-spec="constructor">bad</td>
       <td data-spec="---">dash</td>
       <td data-spec="modelname">Samsung Galaxy S26 Ultra</td>`
    );
    assert.equal(Object.hasOwn(specs1053, '__proto__'), false);
    assert.equal(Object.hasOwn(specs1053, 'constructor'), false);
    assert.equal(Object.hasOwn(specs1053, '---'), false);
    assert.equal(specs1053.modelname, 'Samsung Galaxy S26 Ultra');

    // 4. auditCatalogAgainstArenaRegistry sanitizes id, model_key, and slug
    const syncer1053 = new ArenaSpecSyncer();
    const audit1053 = await syncer1053.auditCatalogAgainstArenaRegistry({
      from: () => ({
        select: () => ({
          order: () => ({
            range: async (from: number) => ({
              data:
                from === 0
                  ? [
                      {
                        id: '0000',
                        name: 'Bad Sentinel Master',
                        model_key: '__proto__',
                        slug: '---',
                        specifications: {},
                      },
                    ]
                  : [],
              error: null,
            }),
          }),
        }),
      }),
    } as never);
    assert.equal(audit1053.incompleteSpecMasters.length, 1);
    assert.equal(audit1053.incompleteSpecMasters[0]?.id, '');
    assert.equal(audit1053.incompleteSpecMasters[0]?.model_key, '');

    console.log(
      '  ✅ [17/17] EntityMatcher & ArenaSpecSyncer Numeric, Key & ID Bounds (#1053) passed'
    );
  }

  const { runAnalyzerRoundingAndPeerFloorTests } =
    await import('./analyzer-rounding-peer-floor.test.js');
  runAnalyzerRoundingAndPeerFloorTests();
  console.log(
    '  ✅ [18/18] AiReviewAnalyzer Decimal Half-Up Rounding & 50k Peer Floor (#1679) passed'
  );

  // 19. Earbud Prefix Stripping, Audio Brands, Full Model Names & Samsung Buds Normalization (#2030)
  {
    const earbudCases2030: ReadonlyArray<readonly [string, string, string]> = [
      // Prefix stripping ("True Wireless", "TWS", "Bluetooth") matching short titles
      ['Tai nghe Bluetooth True Wireless JBL Live Beam 4', 'JBL', 'jbl:live-beam-4:unknown'],
      ['JBL Live Beam 4', 'JBL', 'jbl:live-beam-4:unknown'],
      ['Tai nghe True Wireless JBL Live Beam 4', 'JBL', 'jbl:live-beam-4:unknown'],
      ['Tai nghe TWS JBL Live Beam 4', 'JBL', 'jbl:live-beam-4:unknown'],
      ['True Wireless JBL Live Beam 4', 'JBL', 'jbl:live-beam-4:unknown'],
      ['Sale Tai nghe Bluetooth True Wireless JBL Live Beam 4', 'JBL', 'jbl:live-beam-4:unknown'],
      ['Tai nghe JBL Live Beam 4 True Wireless', 'JBL', 'jbl:live-beam-4:unknown'],
      [
        'Tai nghe Bluetooth True Wireless Xiaomi Redmi Buds 6',
        'Xiaomi',
        'xiaomi:redmi-buds-6:unknown',
      ],
      ['Redmi Buds 6', 'Xiaomi', 'xiaomi:redmi-buds-6:unknown'],
      [
        'Tai nghe Bluetooth True Wireless Xiaomi Redmi Buds 6 Pro',
        'Xiaomi',
        'xiaomi:redmi-buds-6-pro:unknown',
      ],
      // Missing audio brands: never khac:
      ['Tai nghe Anker Soundcore Liberty 4 Pro', 'Anker', 'anker:soundcore-liberty-4-pro:unknown'],
      ['Tai nghe Soundcore Liberty 4 Pro', 'Anker', 'anker:soundcore-liberty-4-pro:unknown'],
      [
        'Tai nghe Soundcore by Anker Liberty 4 Pro',
        'Anker',
        'anker:soundcore-liberty-4-pro:unknown',
      ],
      ['Tai nghe Bluetooth Soundpeats Air5 Pro', 'Soundpeats', 'soundpeats:air5-pro:unknown'],
      ['Tai nghe Sound Peats Air5 Pro', 'Soundpeats', 'soundpeats:air5-pro:unknown'],
      ['Tai nghe Baseus Bowie M2s', 'Baseus', 'baseus:bowie-m2s:unknown'],
      ['Tai nghe Baseus Bowie Wave Flex', 'Baseus', 'baseus:bowie-wave-flex:unknown'],
      ['Tai nghe Soundpeats Live Pro', 'Soundpeats', 'soundpeats:live-pro:unknown'],
      ['Tai nghe Baseus IP5 IPX4', 'Baseus', 'baseus:ip5:unknown'],
      ['Tai nghe Baseus Bowie M2s Bluetooth 5.3', 'Baseus', 'baseus:bowie-m2s:unknown'],
      ['Tai nghe Marshall Motif II ANC', 'Marshall', 'marshall:motif-ii-anc:unknown'],
      ['Tai nghe Edifier NeoBuds Pro 2', 'Edifier', 'edifier:neobuds-pro-2:unknown'],
      ['Tai nghe Shokz OpenRun Pro 2', 'Shokz', 'shokz:openrun-pro-2:unknown'],
      ['Tai nghe Beats Studio Buds Plus', 'Beats', 'beats:studio-buds-plus:unknown'],
      ['Tai nghe Jabra Elite 10', 'Jabra', 'jabra:elite-10:unknown'],
      ['Tai nghe QCY T13 ANC', 'QCY', 'qcy:t13-anc:unknown'],
      ['Tai nghe Havit TW967', 'Havit', 'havit:tw967:unknown'],
      ['Tai nghe Ugreen HiTune T6', 'Ugreen', 'ugreen:hitune-t6:unknown'],
      ['Tai nghe Skullcandy Rail ANC', 'Skullcandy', 'skullcandy:rail-anc:unknown'],
      ['Tai nghe Audio-Technica ATH-TWX7', 'Audio-Technica', 'audio-technica:ath-twx7:unknown'],
      ['Tai nghe B&O Beoplay EX', 'Bang & Olufsen', 'bang-olufsen:beoplay-ex:unknown'],
      ['Tai nghe Bang & Olufsen Beoplay EX', 'Bang & Olufsen', 'bang-olufsen:beoplay-ex:unknown'],
      ['Tai nghe Technics EAH-AZ80', 'Technics', 'technics:eah-az80:unknown'],
      ['Tai nghe EarFun Air Pro 4', 'EarFun', 'earfun:air-pro-4:unknown'],
      ['Tai nghe 1MORE PistonBuds Pro Q30', '1MORE', '1more:pistonbuds-pro-q30:unknown'],
      ['Tai nghe Haylou MoriPods ANC', 'Haylou', 'haylou:moripods-anc:unknown'],
      // Sennheiser keeps "True Wireless" inside its own model name, but strips trailing colors
      [
        'Tai nghe Bluetooth Sennheiser Momentum True Wireless 4',
        'Sennheiser',
        'sennheiser:momentum-true-wireless-4:unknown',
      ],
      [
        'Tai nghe Bluetooth Sennheiser Momentum True Wireless 4 Black',
        'Sennheiser',
        'sennheiser:momentum-true-wireless-4:unknown',
      ],
      ['Tai nghe Bluetooth True Wireless JBL Live Beam 4 Đen', 'JBL', 'jbl:live-beam-4:unknown'],
      [
        'Tai nghe Anker Soundcore Liberty 4 Pro Sky Blue',
        'Anker',
        'anker:soundcore-liberty-4-pro:unknown',
      ],
      ['Tai nghe Marshall Minor IV Cream', 'Marshall', 'marshall:minor-iv:unknown'],
      // Samsung Galaxy Buds spaced vs unspaced normalization
      ['Samsung Galaxy Buds 4 Pro', 'Samsung', 'samsung:galaxy-buds4-pro:unknown'],
      ['Samsung Galaxy Buds4 Pro', 'Samsung', 'samsung:galaxy-buds4-pro:unknown'],
      ['Samsung Galaxy Buds4Pro', 'Samsung', 'samsung:galaxy-buds4-pro:unknown'],
      ['Samsung Galaxy Buds 4Pro', 'Samsung', 'samsung:galaxy-buds4-pro:unknown'],
      [
        'Tai nghe Bluetooth True Wireless Samsung Galaxy Buds 4 Pro',
        'Samsung',
        'samsung:galaxy-buds4-pro:unknown',
      ],
      ['Samsung Galaxy Buds 4', 'Samsung', 'samsung:galaxy-buds4:unknown'],
      ['Samsung Galaxy Buds4', 'Samsung', 'samsung:galaxy-buds4:unknown'],
      ['Tai nghe Samsung Galaxy Buds 4', 'Samsung', 'samsung:galaxy-buds4:unknown'],
      ['Samsung Galaxy Buds 3 Pro', 'Samsung', 'samsung:galaxy-buds3-pro:unknown'],
      ['Samsung Galaxy Buds 3', 'Samsung', 'samsung:galaxy-buds3:unknown'],
      ['Samsung Galaxy Buds 2 Pro', 'Samsung', 'samsung:galaxy-buds2-pro:unknown'],
      // Apple AirPods 5 spaced vs unspaced
      ['Apple AirPods 5', 'Apple', 'apple:airpods-5:unknown'],
      ['Apple AirPods5', 'Apple', 'apple:airpods-5:unknown'],
    ];

    for (const [title, expectedBrand, expectedKey] of earbudCases2030) {
      const normalized = normalizer.normalize(createDummyShopeeProduct(title));
      assert.equal(normalized.category_slug, 'earbuds', `${title}: category_slug`);
      assert.equal(normalized.brand, expectedBrand, `${title}: brand`);
      assert.equal(normalized.model_key, expectedKey, `${title}: model_key`);
      assert.equal(normalized.storage_gb, null, `${title}: storage_gb`);
    }

    // False boundary must not match B&O (requires non-word boundary under 'u' flag)
    const falseBo = normalizer.normalize(createDummyShopeeProduct('Tai nghe AB&O Studio'));
    assert.equal(falseBo.brand, 'Khác');
    assert.equal(falseBo.model_key, 'khac:abo-studio:unknown');

    // Non-earbud titles must not be attributed via AUDIO_BRAND_PATTERNS
    assert.equal(normalizer.normalize(createDummyShopeeProduct('Razer Blade 16')).brand, 'Khác');
    assert.equal(normalizer.normalize(createDummyShopeeProduct('Logitech MX Keys')).brand, 'Khác');

    // Word-boundary negative cases for short audio model lines
    for (const nonEarbudTitle of ['Olive Pro 128GB', 'Microwave Flex 20L', 'Detour Pro 256GB']) {
      assert.notEqual(
        detectCategorySlug(nonEarbudTitle),
        'earbuds',
        `${nonEarbudTitle} must not misclassify as earbuds`
      );
    }

    // Bare descriptor-only earbud title produces an unkeyable placeholder, never khac:bluetooth
    const bareEarbud = normalizer.normalize(
      createDummyShopeeProduct('Tai nghe Bluetooth True Wireless')
    );
    assert.equal(bareEarbud.keyable, false);
    assert.equal(bareEarbud.model_key, 'khac:unkeyed:unknown');

    // ReDoS safety: adversarial long prefixes and long whitespace/tokens run in linear time
    // The titles are `chars` long at most: normalize() cuts a title at 1000 characters, so the
    // large end of the growth check sits at the cut and a quadratic pass after it stays visible.
    const earbudTitles = (chars: number): string[] => [
      `Tai nghe ${'Bluetooth '.repeat(Math.floor(chars / 10))}JBL Live Beam 4`,
      `Tai nghe True Wireless ${'sound '.repeat(Math.floor(chars / 6))}peats Air5 Pro`,
      `Tai nghe ${'Anker '.repeat(Math.floor(chars / 10))}${'0'.repeat(Math.floor(chars / 3))}`,
    ];
    for (const title of [
      `Tai nghe ${'Bluetooth '.repeat(200)}JBL Live Beam 4`,
      `Tai nghe True Wireless ${'sound '.repeat(500)}peats Air5 Pro`,
      `Tai nghe ${'Anker '.repeat(200)}${'0'.repeat(2000)}`,
    ]) {
      normalizer.normalize(createDummyShopeeProduct(title));
    }
    // DOS/Rate#3510: judged by growth (n/16 against n), not a millisecond budget.
    for (const n of [1_000, 50_000]) {
      assertLinearTime(
        `earbud normalization ReDoS guard at ${n} chars`,
        count => {
          const titles = earbudTitles(count);
          return () => {
            for (const title of titles) normalizer.normalize(createDummyShopeeProduct(title));
          };
        },
        n,
        REDOS_LINEAR_OPTIONS
      );
    }

    console.log(
      '  ✅ [19/19] Earbud Prefix Stripping, Audio Brands, Full Model Names & Galaxy Buds Normalization (#2030) passed'
    );
  }

  // =========================================================================
  // 20. Wave 2 Watch, Unspaced Earbuds & Honor Pad Normalization (#2048)
  // =========================================================================
  {
    const cases2048: ReadonlyArray<readonly [string, string, string, string]> = [
      // Bare Huawei Watch titles must classify as smartwatches, not smartphones
      ['Huawei Watch 5', 'smartwatches', 'Huawei', 'huawei:watch-5:unknown'],
      ['Huawei Watch 6', 'smartwatches', 'Huawei', 'huawei:watch-6:unknown'],
      ['Huawei Watch 6 Pro', 'smartwatches', 'Huawei', 'huawei:watch-6-pro:unknown'],
      // Watch Fit 5 strap/material words and decimal mm case sizes must not leak into key
      ['Huawei Watch Fit 5 dây Fluoro', 'smartwatches', 'Huawei', 'huawei:watch-fit-5:unknown'],
      ['Huawei Watch Fit 5 - dây Fluoro', 'smartwatches', 'Huawei', 'huawei:watch-fit-5:unknown'],
      [
        'Huawei Watch Fit 5 Xanh dây Fluoro',
        'smartwatches',
        'Huawei',
        'huawei:watch-fit-5:unknown',
      ],
      [
        'Huawei Watch Fit 5 Đen dây Fluoroelastomer',
        'smartwatches',
        'Huawei',
        'huawei:watch-fit-5:unknown',
      ],
      [
        'Huawei Watch Fit 5 Nhôm dây Fluoro',
        'smartwatches',
        'Huawei',
        'huawei:watch-fit-5:unknown',
      ],
      [
        'Huawei Watch Fit 5 Nhom day Fluoro',
        'smartwatches',
        'Huawei',
        'huawei:watch-fit-5:unknown',
      ],
      ['Huawei Watch Fit 5 Pro Nhôm', 'smartwatches', 'Huawei', 'huawei:watch-fit-5-pro:unknown'],
      ['Huawei Watch Fit 5 day Fluoro', 'smartwatches', 'Huawei', 'huawei:watch-fit-5:unknown'],
      ['Huawei Watch Fit 5 Sport Band', 'smartwatches', 'Huawei', 'huawei:watch-fit-5:unknown'],
      ['Huawei Watch Fit 5 42.9mm', 'smartwatches', 'Huawei', 'huawei:watch-fit-5:unknown'],
      ['Huawei Watch Fit 5 42.9 mm', 'smartwatches', 'Huawei', 'huawei:watch-fit-5:unknown'],
      ['Huawei Watch Fit 5 Pro 44.5mm', 'smartwatches', 'Huawei', 'huawei:watch-fit-5-pro:unknown'],
      // Samsung Galaxy Watch9 / Watch8 resolve to single 32GB storage; the case size a title names
      // is part of the key, connectivity words are not unless LTE (DOS/Rate#3026)
      ['Samsung Galaxy Watch9 Bluetooth', 'smartwatches', 'Samsung', 'samsung:galaxy-watch9:32gb'],
      [
        'Samsung Galaxy Watch9 40mm Bluetooth',
        'smartwatches',
        'Samsung',
        'samsung:galaxy-watch9-40mm:32gb',
      ],
      ['Samsung Galaxy Watch 9 Bluetooth', 'smartwatches', 'Samsung', 'samsung:galaxy-watch9:32gb'],
      ['Samsung Galaxy Watch8 Bluetooth', 'smartwatches', 'Samsung', 'samsung:galaxy-watch8:32gb'],
      // Non-Samsung unspaced Buds<N> normalizes to spaced Buds <N>
      ['OPPO Enco Buds2', 'earbuds', 'OPPO', 'oppo:enco-buds-2:unknown'],
      ['Tai nghe OPPO Enco Buds2', 'earbuds', 'OPPO', 'oppo:enco-buds-2:unknown'],
      ['OPPO Enco Buds2 Pro', 'earbuds', 'OPPO', 'oppo:enco-buds-2-pro:unknown'],
      ['OPPO Enco Buds3', 'earbuds', 'OPPO', 'oppo:enco-buds-3:unknown'],
      ['Xiaomi Redmi Buds8 Lite', 'earbuds', 'Xiaomi', 'xiaomi:redmi-buds-8-lite:unknown'],
      // Honor Pad titles classify as tablets instead of smartphones
      ['Honor Pad 9 256GB', 'tablets', 'Honor', 'honor:pad-9:256gb'],
      ['Honor Pad X9 128GB', 'tablets', 'Honor', 'honor:pad-x9:128gb'],
      ['Honor Pad X8a 4GB/128GB', 'tablets', 'Honor', 'honor:pad-x8a:128gb'],
      ['Honor MagicPad 2 256GB', 'tablets', 'Honor', 'honor:magicpad-2:256gb'],
      ['Honor Magic Pad 2 256GB', 'tablets', 'Honor', 'honor:magicpad-2:256gb'],
    ];

    for (const [title, expectedCat, expectedBrand, expectedKey] of cases2048) {
      const normalized = normalizer.normalize(createDummyShopeeProduct(title));
      assert.equal(normalized.category_slug, expectedCat, `${title}: category_slug`);
      assert.equal(normalized.brand, expectedBrand, `${title}: brand`);
      assert.equal(normalized.model_key, expectedKey, `${title}: model_key`);
      assert.equal(normalized.keyable, true, `${title}: keyable`);
    }

    // Regression guards: existing models, Honor smartphones, and accessory guards stay unchanged
    const regressionGuards: ReadonlyArray<readonly [string, string, string]> = [
      ['Honor 600 256GB', 'smartphones', 'honor:600:256gb'],
      ['Honor X9d 256GB', 'smartphones', 'honor:x9d:256gb'],
      ['Honor Magic7 Pro 512GB', 'smartphones', 'honor:magic7-pro:512gb'],
      ['Samsung Galaxy Buds4', 'earbuds', 'samsung:galaxy-buds4:unknown'],
      ['Samsung Galaxy Buds4 Pro', 'earbuds', 'samsung:galaxy-buds4-pro:unknown'],
      ['Huawei FreeBuds 5i', 'earbuds', 'huawei:freebuds-5i:unknown'],
      ['Edifier NeoBuds Pro 2', 'earbuds', 'edifier:neobuds-pro-2:unknown'],
      ['Sony WH1000XM6 Bluetooth', 'earbuds', 'sony:wh-1000xm6:unknown'],
      ['Vòng tay thông minh Xiaomi Mi Band 8', 'smartwatches', 'xiaomi:mi-band-8:unknown'],
      ['Garmin Forerunner 265 S/M band', 'smartwatches', 'garmin:forerunner-265:8gb'],
      ['Apple Watch Series 11 46mm GPS 64GB', 'smartwatches', 'apple:watch-series-11-46mm:64gb'],
      ['iPad Air M4 11 inch Wi-Fi 1TB', 'tablets', 'apple:ipad-air-m4-11:1024gb'],
      ['Samsung Galaxy S26 Ultra 256GB', 'smartphones', 'samsung:galaxy-s26-ultra:256gb'],
    ];
    for (const [title, expectedCat, expectedKey] of regressionGuards) {
      const normalized = normalizer.normalize(createDummyShopeeProduct(title));
      assert.equal(normalized.category_slug, expectedCat, `${title}: regression category`);
      assert.equal(normalized.model_key, expectedKey, `${title}: regression model_key`);
    }

    for (const accessory of [
      'Ốp lưng Honor Pad 9',
      'Dây đeo Huawei Watch Fit 5 42.9mm',
      'Bao da Honor Pad X9',
    ]) {
      assert.equal(
        normalizer.normalize(createDummyShopeeProduct(accessory)).keyable,
        false,
        `${accessory}: must stay unkeyable accessory`
      );
    }

    console.log(
      '  ✅ [20/20] Wave 2 Watch, Unspaced Buds & Honor Pad Normalization (#2048) passed'
    );
  }

  // =========================================================================
  // 21. Pipe/Slash Separator Termination & Samsung Earbud SKU Stripping (#2054)
  // =========================================================================
  {
    const cases2054: ReadonlyArray<readonly [string, string, string, string, string?]> = [
      // Exact #2054 pipe-leak titles
      [
        'Tai nghe Xiaomi Redmi Buds 6 Pro | Giảm giá sốc',
        'earbuds',
        'Xiaomi',
        'xiaomi:redmi-buds-6-pro:unknown',
      ],
      ['Tai nghe JBL Live Beam 3 | ABC', 'earbuds', 'JBL', 'jbl:live-beam-3:unknown'],
      [
        'Tai nghe Xiaomi Redmi Buds 6 | `x` <b>',
        'earbuds',
        'Xiaomi',
        'xiaomi:redmi-buds-6:unknown',
      ],
      // Glued and leading pipe cases
      [
        'Tai nghe Xiaomi Redmi Buds 6 Pro|Giảm giá sốc',
        'earbuds',
        'Xiaomi',
        'xiaomi:redmi-buds-6-pro:unknown',
      ],
      [
        'Tai nghe Xiaomi | Redmi Buds 6 Pro | Giảm giá',
        'earbuds',
        'Xiaomi',
        'xiaomi:redmi-buds-6-pro:unknown',
      ],
      // Stop-word tails after pipe must still stop cleanly
      [
        'Tai nghe Xiaomi Redmi Buds 6 Pro | Chính hãng',
        'earbuds',
        'Xiaomi',
        'xiaomi:redmi-buds-6-pro:unknown',
      ],
      [
        'Tai nghe Xiaomi Redmi Buds 6 Pro | Đen',
        'earbuds',
        'Xiaomi',
        'xiaomi:redmi-buds-6-pro:unknown',
      ],
      [
        'Tai nghe Xiaomi Redmi Buds 6 Pro | Mới 100%',
        'earbuds',
        'Xiaomi',
        'xiaomi:redmi-buds-6-pro:unknown',
      ],
      // Standalone "/" separator ends model once modelTokens.length > 0
      ['Tai nghe JBL Live Beam 3 / ABC', 'earbuds', 'JBL', 'jbl:live-beam-3:unknown'],
      ['Tai nghe Sony WF-1000XM5 / Chính hãng', 'earbuds', 'Sony', 'sony:wf-1000xm5:unknown'],
      ['Tai nghe JBL Tour Pro 2 / Đen', 'earbuds', 'JBL', 'jbl:tour-pro-2:unknown'],
      ['Tai nghe JBL Live Beam 3/ ABC', 'earbuds', 'JBL', 'jbl:live-beam-3:unknown'],
      ['Tai nghe JBL Live Beam 3 Bluetooth/ ABC', 'earbuds', 'JBL', 'jbl:live-beam-3:unknown'],
      ['Samsung Galaxy Buds 3 / R530N', 'earbuds', 'Samsung', 'samsung:galaxy-buds3:unknown'],
      ['Samsung Galaxy Buds 3/ ABC', 'earbuds', 'Samsung', 'samsung:galaxy-buds3:unknown'],
      [
        'Xiaomi Redmi Note 17 Pro Max/ ABC 256GB',
        'smartphones',
        'Xiaomi',
        'xiaomi:redmi-note-17-pro-max:256gb',
      ],
      [
        'Xiaomi Redmi Note 17 Pro Max | ABC 256GB',
        'smartphones',
        'Xiaomi',
        'xiaomi:redmi-note-17-pro-max:256gb',
      ],
      // Intra-token "/" in specs and model tokens must remain intact
      [
        'Xiaomi Redmi Note 13 Pro 8GB/256GB',
        'smartphones',
        'Xiaomi',
        'xiaomi:redmi-note-13-pro:256gb',
      ],
      ['Samsung Galaxy S25 5G/Wi-Fi', 'smartphones', 'Samsung', 'samsung:galaxy-s25:unknown'],
      [
        'Tai nghe Audio-Technica ATH-M50x/BT',
        'earbuds',
        'Audio-Technica',
        'audio-technica:ath-m50xbt:unknown',
        'ATH-M50x/BT',
      ],
      // Trailing Samsung earbud SKU codes (R\d{3}[A-Z]? / SM-R\d{3}...)
      ['TWS Samsung Galaxy Buds3 R530N', 'earbuds', 'Samsung', 'samsung:galaxy-buds3:unknown'],
      [
        'TWS Tai nghe Bluetooth Samsung Galaxy Buds3 R530N',
        'earbuds',
        'Samsung',
        'samsung:galaxy-buds3:unknown',
      ],
      ['Samsung Galaxy Buds 3 R530N', 'earbuds', 'Samsung', 'samsung:galaxy-buds3:unknown'],
      ['Samsung Galaxy Buds3 Pro R630N', 'earbuds', 'Samsung', 'samsung:galaxy-buds3-pro:unknown'],
      [
        'Tai nghe Bluetooth Samsung Galaxy Buds3 SM-R530N',
        'earbuds',
        'Samsung',
        'samsung:galaxy-buds3:unknown',
      ],
      [
        'Samsung Galaxy Buds3 R530N/Chính hãng',
        'earbuds',
        'Samsung',
        'samsung:galaxy-buds3:unknown',
      ],
      [
        'Samsung Galaxy Buds3 SM-R530N/Chính hãng',
        'earbuds',
        'Samsung',
        'samsung:galaxy-buds3:unknown',
      ],
      ['Samsung Galaxy Buds3 SM-R530N/Đen', 'earbuds', 'Samsung', 'samsung:galaxy-buds3:unknown'],
      ['Tai nghe Samsung Galaxy Buds4 R540N', 'earbuds', 'Samsung', 'samsung:galaxy-buds4:unknown'],
      [
        'Tai nghe Samsung Galaxy Buds4 Pro R640N',
        'earbuds',
        'Samsung',
        'samsung:galaxy-buds4-pro:unknown',
      ],
      ['Samsung Galaxy Buds2 Pro R510N', 'earbuds', 'Samsung', 'samsung:galaxy-buds2-pro:unknown'],
      ['Samsung Galaxy Buds FE R400N', 'earbuds', 'Samsung', 'samsung:galaxy-buds-fe:unknown'],
      ['Samsung Galaxy Buds2 R177N', 'earbuds', 'Samsung', 'samsung:galaxy-buds2:unknown'],
      // Non-earbud and non-Samsung SKU guards must stay untouched
      [
        'Samsung Galaxy Watch7 R860',
        'smartwatches',
        'Samsung',
        'samsung:galaxy-watch7-r860:unknown',
      ],
      ['Tai nghe Edifier R100', 'earbuds', 'Edifier', 'edifier:r100:unknown'],
      // Regression checks across #2035 and #2052 with pipe tails
      [
        'Tai nghe Soundcore Liberty 4 Pro | Chính hãng',
        'earbuds',
        'Anker',
        'anker:soundcore-liberty-4-pro:unknown',
      ],
      ['OPPO Enco Buds2 | Đen', 'earbuds', 'OPPO', 'oppo:enco-buds-2:unknown'],
      [
        'Huawei Watch Fit 5 42.9mm | Chính hãng',
        'smartwatches',
        'Huawei',
        'huawei:watch-fit-5:unknown',
      ],
      ['Honor Magic Pad 2 256GB | Chính hãng', 'tablets', 'Honor', 'honor:magicpad-2:256gb'],
    ];

    for (const [title, expectedCat, expectedBrand, expectedKey, expectedModel] of cases2054) {
      const normalized = normalizer.normalize(createDummyShopeeProduct(title));
      assert.equal(normalized.category_slug, expectedCat, `${title}: category_slug`);
      assert.equal(normalized.brand, expectedBrand, `${title}: brand`);
      assert.equal(normalized.model_key, expectedKey, `${title}: model_key`);
      if (expectedModel !== undefined) {
        assert.equal(normalized.model, expectedModel, `${title}: model`);
      }
      assert.equal(normalized.keyable, true, `${title}: keyable`);
    }

    // FLAGSHIP_DEVICES_TO_SEED regression check: all non-Apple-variant seeds keep exact itemKey alignment
    const itemKeyOf = (key: string): string => key.split(':').slice(0, 2).join(':');
    const knownVariantSeedExceptions = new Set([
      // DOS/Rate#2432: Production masters keyed before the normalizer's Samsung size-first and
      // region-code rules. The seed fills the master that still carries the legacy key.
      'samsung:55m77h',
      'samsung:ua65m8xha',
      'samsung:qa43q5faakxxv',
    ]);
    for (const seed of FLAGSHIP_DEVICES_TO_SEED) {
      const normalized = normalizer.normalize({
        ...createDummyShopeeProduct(seed.name),
        categorySlug: seed.categorySlug,
      });
      assert.equal(normalized.category_slug, seed.categorySlug, `${seed.model_key}: category_slug`);
      assert.equal(normalized.keyable, true, `${seed.model_key}: keyable`);
      const seedItemKey = itemKeyOf(seed.model_key);
      if (!knownVariantSeedExceptions.has(seedItemKey)) {
        assert.equal(
          itemKeyOf(normalized.model_key),
          seedItemKey,
          `${seed.name}: itemKey drifted to ${normalized.model_key}`
        );
      }
    }

    console.log(
      '  ✅ [21/21] Pipe/Slash Separator Termination & Samsung Earbud SKU Stripping (#2054) passed'
    );
  }

  console.log('🎉 All @repo/crawlers Open-Core Intelligence tests passed!');
}

runSuite().catch(err => {
  console.error(err);
  process.exit(1);
});
