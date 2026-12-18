import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planCustomFieldGapFill } from '../custom-field-gap.js';
import {
  extractConsumableAttributeCustomFields,
  extractMarketplaceAttributeCustomFields,
  originCountryFromMarketplaceValue,
  parseTvScreenSizeFromKeySpec,
} from '../marketplace-attribute-custom-fields.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

function makeShopeeProduct(over: Partial<ShopeeProduct>): ShopeeProduct {
  return {
    platform: 'shopee',
    itemId: 'test-4240-1',
    shopId: 'shop-4240',
    url: 'https://tiki.vn/p/4240',
    title: 'Sản phẩm kiểm thử',
    priceMin: 1_000_000,
    priceMax: 1_000_000,
    currency: 'VND',
    historicalSold: 12,
    ratingStar: 4.8,
    ratingCount: 10,
    images: ['https://cf.shopee.vn/file/sample.jpg'],
    models: [],
    attributes: [],
    shop: { shopId: 'shop-4240', name: 'Official Store', isMall: true },
    reviews: [],
    categorySlug: 'air-conditioners',
    ...over,
  };
}

describe('extractMarketplaceAttributeCustomFields - Wave E categories (DOS/Rate#4240)', () => {
  describe('air-conditioners', () => {
    it('extracts two_way, inverter, hp_rating, and capacity_btu from Vietnamese attributes', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Loại máy', value: 'Điều hòa 1 chiều (chỉ làm lạnh)' },
          { name: 'Công nghệ Inverter', value: 'Có Inverter' },
          { name: 'Công suất làm lạnh', value: '1.5 HP - 12.000 BTU (dưới 20 m²)' },
        ]),
        {
          two_way: false,
          inverter: true,
          hp_rating: 1.5,
          capacity_btu: 12000,
        }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Chiều làm lạnh', value: '2 chiều (làm lạnh & sưởi)' },
          { name: 'Loại Inverter', value: 'Không' },
          { name: 'Công suất', value: '9.000 BTU/h (1 ngựa)' },
        ]),
        {
          two_way: true,
          inverter: false,
          hp_rating: 1,
          capacity_btu: 9000,
        }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Loại điều hòa', value: 'Máy lạnh 2 chiều nóng lạnh Inverter' },
        ]),
        {
          two_way: true,
          inverter: true,
        }
      );
    });

    it('checks negative inverter phrases before positive and ignores generic Eco or power draw', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Công nghệ Inverter', value: 'Non-inverter' },
          { name: 'Công suất tiêu thụ', value: '1.5 HP / 9000 BTU' },
        ]),
        { inverter: false }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Loại Inverter', value: 'Máy thường (Mono)' },
        ]),
        { inverter: false }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Loại Inverter', value: 'No' },
        ]),
        { inverter: false }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Công nghệ tiết kiệm điện', value: 'Chế độ Eco, hẹn giờ ngủ' },
        ]),
        {}
      );

      // Self-contradictory value fails closed.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Loại Inverter', value: 'Có Inverter / Không Inverter' },
        ]),
        {}
      );

      // Bucketed ranges and out-of-bounds values are rejected.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Công suất làm lạnh', value: '1 - 1.5 HP (9.000 - 12.000 BTU)' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Công suất làm lạnh', value: 'Dưới 1 HP' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Công suất làm lạnh', value: '0.2 HP - 2000 BTU' },
        ]),
        {}
      );
    });
  });

  describe('refrigerators', () => {
    it('maps all canonical door_style enum values, inverter, and capacity_liters', () => {
      const cases: ReadonlyArray<readonly [string, string]> = [
        ['Ngăn đá trên', 'top_freezer'],
        ['Ngăn đá dưới (Bottom Freezer)', 'bottom_freezer'],
        ['Tủ lớn - Side by side', 'side_by_side'],
        ['Multi Door - 4 cánh', 'multi_door'],
        ['French Door (Cửa Pháp)', 'french_door'],
        ['Tủ lạnh Mini', 'mini'],
      ];
      for (const [raw, expected] of cases) {
        assert.deepEqual(
          extractMarketplaceAttributeCustomFields('refrigerators', [
            { name: 'Kiểu tủ', value: raw },
          ]),
          { door_style: expected }
        );
      }

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('refrigerators', [
          { name: 'Loại tủ lạnh', value: 'Ngăn đá trên' },
          { name: 'Tủ lạnh Inverter - tiết kiệm điện', value: 'Có' },
          { name: 'Dung tích sử dụng', value: '322 lít' },
        ]),
        {
          door_style: 'top_freezer',
          inverter: true,
          capacity_liters: 322,
        }
      );
    });

    it('prefers Dung tích sử dụng over Dung tích tổng without self-conflict and ignores Eco-only', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('refrigerators', [
          { name: 'Dung tích tổng', value: '350 lít' },
          { name: 'Dung tích sử dụng', value: '322 lít' },
          { name: 'Dung tích ngăn đá', value: '80 lít' },
          { name: 'Công nghệ tiết kiệm điện', value: 'Chế độ Eco' },
        ]),
        { capacity_liters: 322 }
      );

      // Falls back to Dung tích tổng when usable capacity is absent.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('refrigerators', [
          { name: 'Tổng dung tích', value: '450 L' },
          { name: 'Công nghệ tiết kiệm điện', value: 'Digital Inverter' },
        ]),
        { capacity_liters: 450, inverter: true }
      );

      // Out-of-bounds or range capacities fail closed.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('refrigerators', [
          { name: 'Dung tích sử dụng', value: '300 - 400 lít' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('refrigerators', [
          { name: 'Dung tích sử dụng', value: '12 lít' },
        ]),
        {}
      );
    });
  });

  describe('washing-machines', () => {
    it('extracts drum_type, inverter, and capacity_kg while ignoring drum material and dry weight', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('washing-machines', [
          { name: 'Loại máy giặt', value: 'Cửa trước - Lồng ngang' },
          { name: 'Lồng giặt', value: 'Thép không gỉ' },
          { name: 'Công nghệ Inverter', value: 'EcoInverter' },
          { name: 'Khối lượng giặt', value: '10 kg' },
          { name: 'Khối lượng sấy', value: '6 kg' },
          { name: 'Khối lượng sản phẩm', value: '68 kg' },
        ]),
        {
          drum_type: 'front_load',
          inverter: true,
          capacity_kg: 10,
        }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('washing-machines', [
          { name: 'Kiểu máy giặt', value: 'Lồng đứng (Cửa trên)' },
          { name: 'Lồng giặt', value: 'Lồng giặt kim cương inox' },
          { name: 'Công nghệ Inverter', value: 'Inverter' },
          { name: 'Khối lượng giặt', value: 'Giặt 10.5 kg - Sấy 7 kg' },
        ]),
        {
          drum_type: 'top_load',
          inverter: true,
          capacity_kg: 10.5,
        }
      );

      // washer_dryer is emitted ONLY when no front/top/mini orientation is specified.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('washing-machines', [
          { name: 'Loại máy giặt', value: 'Máy giặt sấy' },
        ]),
        { drum_type: 'washer_dryer' }
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('washing-machines', [
          { name: 'Loại máy giặt', value: 'Máy giặt sấy' },
          { name: 'Lồng giặt', value: 'Lồng ngang' },
        ]),
        { drum_type: 'front_load' }
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('washing-machines', [
          { name: 'Loại máy giặt', value: 'Máy giặt Mini' },
          { name: 'Loại Inverter', value: 'Không có Inverter' },
        ]),
        { drum_type: 'mini', inverter: false }
      );
    });

    it('rejects drum-material-only attributes and out-of-bounds wash loads', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('washing-machines', [
          { name: 'Lồng giặt', value: 'Thép không gỉ' },
          { name: 'Khối lượng giặt', value: 'Trên 10 kg' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('washing-machines', [
          { name: 'Khối lượng giặt', value: '8 - 9 kg' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('washing-machines', [
          { name: 'Khối lượng giặt', value: '45 kg' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('washing-machines', [
          { name: 'Khối lượng giặt', value: 'Từ 10 kg' },
        ]),
        {}
      );
    });
  });

  describe('air-purifiers', () => {
    it('extracts max multi-speed cadr_m3h, upper-bound room_area_m2, and has_pm25_sensor', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-purifiers', [
          { name: 'Lưu lượng gió', value: '180/120/60 m³/h' },
          { name: 'Phạm vi sử dụng', value: '20 - 30m²' },
          { name: 'Cảm biến', value: 'Cảm biến bụi mịn PM2.5, mùi và ánh sáng' },
        ]),
        {
          cadr_m3h: 180,
          room_area_m2: 30,
          has_pm25_sensor: true,
        }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-purifiers', [
          { name: 'Lưu lượng gió cao nhất', value: 'Cao 380 / Trung bình 240 / Thấp 90' },
          { name: 'Phạm vi lọc hiệu quả', value: 'Dưới 42m²' },
        ]),
        {
          cadr_m3h: 380,
          room_area_m2: 42,
        }
      );

      // Real Prod Vietnamese speed-label format + NFD decomposed attribute name.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-purifiers', [
          {
            name: 'Lưu lượng gió',
            value: '- Lưu Lượng khí (Cao/Trung Bình/Thấp)(m3/giờ) 180/120/60',
          },
          { name: 'Diện tích pho\u0300ng sử dụng', value: '20 - 30m²' },
        ]),
        {
          cadr_m3h: 180,
          room_area_m2: 30,
        }
      );
    });

    it('rejects incompatible CADR/area units and never emits sensor_format on air purifiers', () => {
      for (const badCadr of [
        '200 cfm',
        '5.5 m³/phút',
        '4.2 m3/min',
        '4.2 m³/min',
        '150 l/phút',
        '80 l/s',
        '3.5 m/s',
        '45 W',
        '52 dB',
        '15 m³/h',
        '4000 m³/h',
      ]) {
        assert.deepEqual(
          extractMarketplaceAttributeCustomFields('air-purifiers', [
            { name: 'Lưu lượng gió', value: badCadr },
          ]),
          {},
          `CADR should reject: ${badCadr}`
        );
      }

      for (const badArea of ['30 x 40 cm', '250 mm', '50 W', '45 dB', '60 m³', 'Trên 50m²', '400m²']) {
        assert.deepEqual(
          extractMarketplaceAttributeCustomFields('air-purifiers', [
            { name: 'Diện tích sử dụng', value: badArea },
          ]),
          {},
          `Room area should reject: ${badArea}`
        );
      }

      // Sensor without PM2.5 or with camera-like text must never emit sensor_format.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-purifiers', [
          { name: 'Cảm biến', value: 'Full-Frame CMOS, cảm biến ánh sáng' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-purifiers', [
          { name: 'Cảm biến', value: 'Không có cảm biến PM2.5' },
        ]),
        {}
      );
    });
  });

  describe('cameras', () => {
    it('extracts sensor_format and megapixels (explicit MP and explicit still W x H)', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [
          { name: 'Cảm biến', value: 'Exmor R CMOS Full-frame 33MP' },
          { name: 'Độ phân giải ảnh tối đa', value: '7008 x 4672' },
        ]),
        {
          sensor_format: 'full_frame',
          megapixels: 33,
        }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [
          { name: 'Loại cảm biến', value: 'APS-C CMOS' },
          { name: 'Độ phân giải ảnh', value: '6000 x 4000' },
        ]),
        {
          sensor_format: 'aps_c',
          megapixels: 24,
        }
      );

      const sensorCases: ReadonlyArray<readonly [string, string]> = [
        ['Micro Four Thirds (MFT)', 'micro_four_thirds'],
        ['Medium Format 43.8 x 32.9mm', 'medium_format'],
        ['CMOS 23.5 x 15.6mm', 'aps_c'],
        ['1 inch Exmor RS', '1_inch'],
        ['1/1.3 inch CMOS', '1_1_3_inch'],
        ['Super 35mm CMOS', 'aps_c'],
      ];
      for (const [raw, expected] of sensorCases) {
        assert.deepEqual(
          extractMarketplaceAttributeCustomFields('cameras', [
            { name: 'Kích thước cảm biến', value: raw },
          ]),
          { sensor_format: expected }
        );
      }

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [
          { name: 'Điểm ảnh hiệu dụng', value: '45.7 Megapixel' },
        ]),
        { megapixels: 45.7 }
      );

      // Real Prod quoted still-photo dimensions must not be skipped by trailing quote.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [
          { name: 'Độ phân giải ảnh tối đa', value: '16:9 - 7680×4320, 1:1 - 6144×6144"' },
        ]),
        { megapixels: 37.7 }
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [
          { name: 'Độ phân giải ảnh', value: '"6000×4000"' },
        ]),
        { megapixels: 24 }
      );
    });

    it('ignores video/generic resolution, unsupported fractional sensors, and out-of-bounds W x H', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [
          { name: 'Độ phân giải', value: '3840 x 2160' },
          { name: 'Độ phân giải video', value: '3840 x 2160 (4K 60fps)' },
          { name: 'Quay phim', value: '6000 x 4000' },
          { name: 'Cảm biến', value: 'CMOS 1/3.2 inch' },
        ]),
        {}
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [
          { name: 'Độ phân giải ảnh', value: '640 x 480' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [
          { name: 'Độ phân giải ảnh tối đa', value: '20000 x 20000' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [
          { name: 'Độ phân giải ảnh', value: '1200 x 800 x 500 mm' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [
          { name: 'Độ phân giải ảnh', value: '6000 x 400000' },
        ]),
        {}
      );
    });
  });

  describe('tvs', () => {
    it('extracts screen_size_inch, resolution, panel_tech, and refresh_rate_hz', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('tvs', [
          { name: 'Kích thước màn hình', value: '55 inch' },
          { name: 'Độ phân giải', value: '4K (Ultra HD)' },
          { name: 'Loại Tivi', value: 'Smart Tivi QLED' },
          { name: 'Công nghệ màn hình', value: 'LED nền Direct LED' },
          { name: 'Tần số quét', value: '120Hz (50/60Hz)' },
        ]),
        {
          screen_size_inch: 55,
          resolution: '4K',
          panel_tech: 'QLED',
          refresh_rate_hz: 120,
        }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('tvs', [
          { name: 'Màn hình', value: '65"' },
          { name: 'Độ phân giải', value: '8K (7680 x 4320)' },
          { name: 'Loại màn hình', value: 'Neo QLED' },
          { name: 'Tần số quét', value: 'Thực 144Hz / 240Hz' },
        ]),
        {
          screen_size_inch: 65,
          resolution: '8K',
          panel_tech: 'Neo QLED',
          refresh_rate_hz: 144,
        }
      );
    });

    it('rejects cm/mm dimensions, panel sentinels, AC-only 50/60Hz, and conflicting panel tech', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('tvs', [
          { name: 'Màn hình', value: '55' },
          { name: 'Kích thước màn hình', value: '123.2 x 70.8 cm' },
          { name: 'Loại màn hình', value: 'Không' },
          { name: 'Tấm nền', value: '--' },
          { name: 'Tần số quét', value: '50/60Hz' },
        ]),
        {}
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('tvs', [
          { name: 'Tần số quét', value: '120 Hz (Hertz)' },
        ]),
        { refresh_rate_hz: 120 }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('tvs', [
          { name: 'Loại Tivi', value: 'OLED' },
          { name: 'Công nghệ màn hình', value: 'QLED' },
        ]),
        {}
      );

      for (const badRefresh of [
        '60/120 Hz',
        '100/120Hz',
        '100 Hz/120 Hz',
        'Native 120Hz / Native 144Hz',
      ]) {
        assert.deepEqual(
          extractMarketplaceAttributeCustomFields('tvs', [
            { name: 'Tần số quét', value: badRefresh },
          ]),
          {},
          `Refresh rate should reject: ${badRefresh}`
        );
      }
    });
  });

  describe('monitors', () => {
    it('extracts size_inch, resolution, refresh_rate_hz, and panel_type', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('monitors', [
          { name: 'Kích thước màn hình', value: '27 inch' },
          { name: 'Độ phân giải', value: 'QHD (2560 x 1440)' },
          { name: 'Tần số quét màn', value: 'Tối đa 165Hz' },
          { name: 'Tấm nền màn hình', value: 'Fast IPS' },
        ]),
        {
          size_inch: 27,
          resolution: 'QHD',
          refresh_rate_hz: 165,
          panel_type: 'IPS',
        }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('monitors', [
          { name: 'Kích thước', value: '23.8"' },
          { name: 'Độ phân giải', value: '1920 x 1080' },
          { name: 'Tần Số', value: '100Hz' },
          { name: 'Loại tấm nền', value: 'QD-OLED' },
        ]),
        {
          size_inch: 23.8,
          resolution: 'Full HD',
          refresh_rate_hz: 100,
          panel_type: 'QD-OLED',
        }
      );
    });

    it('rejects < 20 inch filter buckets, cm/mm box dimensions, bare Tần Số, and AC 50/60Hz', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('monitors', [
          { name: 'Kích thước màn hình', value: '< 20 inch' },
          { name: 'Tần Số', value: '75' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('monitors', [
          { name: 'Kích thước', value: '61.2 x 36.4 x 4.5 cm' },
          { name: 'Tần số quét', value: '50/60Hz' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('monitors', [
          { name: 'Kích thước', value: '27' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('monitors', [
          { name: 'Kích thước mặc định', value: '24 - 27 inch' },
        ]),
        {}
      );

      // Vietnamese "và" ("and") must never fold to "va" and match VA panel type.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('monitors', [
          { name: 'Tấm nền', value: 'Chống chói và bảo vệ mắt' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('monitors', [
          { name: 'Tấm nền màn hình', value: 'IPS chống lóa và góc nhìn rộng' },
        ]),
        { panel_type: 'IPS' }
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('monitors', [
          { name: 'Tấm nền', value: 'Tấm nền VA' },
        ]),
        { panel_type: 'VA' }
      );
    });
  });

  describe('cosmetics, mother-baby, and supplements', () => {
    it('extracts single origin_country and rejects brand origin, multi-country, and sentinels', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cosmetics', [
          { name: 'Xuất xứ thương hiệu', value: 'Pháp' },
          { name: 'Xuất xứ (Made in)', value: 'Việt Nam / Vietnam' },
          { name: 'Dung tích', value: '500 ml' },
          { name: 'Khối lượng đóng gói', value: '650g' },
        ]),
        {
          origin_country: 'Vietnam',
          volume_ml_g: '500ml',
        }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cosmetics', [
          { name: 'Brand origin', value: 'Japan' },
          { name: 'Xuất xứ thương hiệu', value: 'Hàn Quốc' },
          { name: 'Nước sản xuất', value: 'Hàn Quốc (Korea)' },
          { name: 'Khối lượng tịnh', value: '50g' },
        ]),
        {
          origin_country: 'South Korea',
          volume_ml_g: '50g',
        }
      );

      for (const badOrigin of [
        'Anh, Việt Nam',
        'Pháp / Đức',
        'Nhật Bản hoặc Trung Quốc',
        'Việt Nam và Thái Lan',
        'Japan & Korea',
        'Việt Nam - Trung Quốc',
        'Việt Nam, Unknownland',
        'Nhiều nước',
        'Tùy lô hàng',
        'Đang cập nhật',
        'Khác',
        'Châu Âu',
        'North Korea',
        'Triều Tiên',
        'No',
        'NO',
      ]) {
        assert.equal(
          originCountryFromMarketplaceValue(badOrigin),
          undefined,
          `Origin should reject: ${badOrigin}`
        );
      }

      // Brand-origin attributes alone must never emit origin_country.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cosmetics', [
          { name: 'Xuất xứ thương hiệu', value: 'Nhật Bản' },
          { name: 'Thương hiệu', value: 'Pháp' },
          { name: 'Brand Country', value: 'USA' },
        ]),
        {}
      );
    });

    it('extracts mother-baby weight_or_size while rejecting shipping weight, baby-weight ranges, and 5G', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('mother-baby', [
          { name: 'Nơi sản xuất', value: 'Úc' },
          { name: 'Khối lượng', value: '850g' },
          { name: 'Khối lượng đóng gói', value: '1.1kg' },
        ]),
        {
          origin_country: 'Australia',
          weight_or_size: '850g',
        }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('mother-baby', [
          { name: 'Kích cỡ', value: 'XL (12 - 17kg)' },
        ]),
        { weight_or_size: 'Size XL' }
      );

      // Rejects baby-weight range, shipping weight, 5G product line, and ambiguous multi-size.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('mother-baby', [
          { name: 'Khối lượng', value: '9 - 14kg' },
          { name: 'Khối lượng đóng gói', value: '900g' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('mother-baby', [
          { name: 'Khối lượng', value: 'Similac 5G' },
          { name: 'Size', value: 'M, L' },
        ]),
        {}
      );
    });

    it('extracts strict supplements serving_size while ignoring Quy cách pack count and split dosages', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('supplements', [
          { name: 'Made in', value: 'USA' },
          { name: 'Quy cách', value: 'Hộp 60 viên' },
          { name: 'Liều dùng', value: 'Uống 2 viên/ngày sau ăn' },
        ]),
        {
          origin_country: 'USA',
          serving_size: '2 viên/ngày',
        }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('supplements', [
          { name: 'Cách dùng', value: 'Ngày uống 1-2 viên sau bữa ăn' },
        ]),
        { serving_size: '1-2 viên/ngày' }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('supplements', [
          { name: 'Hướng dẫn sử dụng', value: 'Take 2 capsules daily with water' },
        ]),
        { serving_size: '2 capsules daily' }
      );

      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('supplements', [
          { name: 'Liều dùng', value: 'Uống 1-2 viên/lần sau bữa ăn' },
        ]),
        { serving_size: '1-2 viên/lần' }
      );

      // Pack count under Cách dùng or child-vs-adult split fails closed.
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('supplements', [
          { name: 'Cách dùng', value: 'Hộp 60 viên nang mềm' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('supplements', [
          { name: 'Liều dùng', value: 'Trẻ em 1 viên/ngày, người lớn 2 viên/ngày' },
        ]),
        {}
      );
    });
  });

  describe('within-listing conflict & category scoping', () => {
    it('drops only the conflicting key within a single listing while preserving clean keys', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-conditioners', [
          { name: 'Loại máy', value: '1 chiều' },
          { name: 'Chiều làm lạnh', value: '2 chiều' },
          { name: 'Công nghệ Inverter', value: 'Inverter' },
          { name: 'Công suất làm lạnh', value: '1.5 HP' },
        ]),
        {
          inverter: true,
          hp_rating: 1.5,
        }
      );
    });

    it('returns empty object for unknown or non-Wave-E categories', () => {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('smartphones', [
          { name: 'Kích thước màn hình', value: '6.7 inch' },
          { name: 'Xuất xứ', value: 'Việt Nam' },
        ]),
        {}
      );
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('__proto__', [
          { name: 'Xuất xứ', value: 'Việt Nam' },
        ]),
        {}
      );
    });
  });
});

describe('planCustomFieldGapFill - marketplace-attribute consensus & precedence', () => {
  it('emits marketplace-attribute keys when all stating listings agree and drops disagreed keys', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'air-conditioners',
      name: 'Điều hòa Daikin FTKB35',
      listings: [
        {
          title: 'Điều hòa Daikin FTKB35 chính hãng',
          attributes: [
            { name: 'Loại máy', value: '1 chiều' },
            { name: 'Công nghệ Inverter', value: 'Có Inverter' },
            { name: 'Công suất làm lạnh', value: '1.5 HP - 12.000 BTU' },
          ],
        },
        {
          title: 'Máy lạnh Daikin FTKB35',
          attributes: [
            { name: 'Chiều làm lạnh', value: '2 chiều' },
            { name: 'Loại Inverter', value: 'Inverter' },
          ],
        },
        {
          // Listing without attributes does not block consensus on agreed keys.
          title: 'Daikin FTKB35',
          attributes: [],
        },
      ],
    });

    assert.equal(plan.add.two_way, undefined, 'disagreed key across listings must be dropped');
    assert.equal(plan.add.inverter, true);
    assert.equal(plan.add.hp_rating, 1.5);
    assert.equal(plan.add.capacity_btu, 12000);
    assert.equal(plan.sources.inverter, 'marketplace-attribute');
    assert.equal(plan.sources.hp_rating, 'marketplace-attribute');
    assert.equal(plan.sources.capacity_btu, 'marketplace-attribute');
  });

  it('keeps custom:* above marketplace-attribute and marketplace-attribute above title', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'air-purifiers',
      name: 'Máy lọc không khí Sharp diện tích 25m2 CADR 180 m3/h',
      listings: [
        {
          title: 'Máy lọc không khí Sharp diện tích 25m2 CADR 180 m3/h',
          attributes: [
            { name: 'custom:cadr_m3h', value: '350' },
            { name: 'Lưu lượng gió', value: '260 m³/h' },
            { name: 'Phạm vi sử dụng', value: '30 - 40m²' },
            { name: 'Cảm biến', value: 'Cảm biến bụi mịn PM2.5' },
          ],
        },
      ],
    });

    assert.equal(plan.add.cadr_m3h, 350);
    assert.equal(plan.sources.cadr_m3h, 'listing-attribute');
    assert.equal(plan.add.room_area_m2, 40);
    assert.equal(plan.sources.room_area_m2, 'marketplace-attribute');
    assert.equal(plan.add.coverage_m2, undefined, 'title alias must not duplicate marketplace-attribute');
    assert.equal(plan.add.has_pm25_sensor, true);
    assert.equal(plan.sources.has_pm25_sensor, 'marketplace-attribute');
  });

  it('never replaces stored values or stored aliases with marketplace attributes', () => {
    const plan = planCustomFieldGapFill({
      categorySlug: 'refrigerators',
      name: 'Tủ lạnh Samsung RT32',
      storedCustomFields: { fridge_style: 'bottom_freezer' },
      listings: [
        {
          attributes: [
            { name: 'Kiểu tủ', value: 'Ngăn đá trên' },
            { name: 'Dung tích sử dụng', value: '322 lít' },
          ],
        },
      ],
    });

    assert.equal(plan.add.door_style, undefined);
    assert.equal(plan.add.fridge_style, undefined);
    assert.equal(plan.add.capacity_liters, 322);
    assert.equal(plan.sources.capacity_liters, 'marketplace-attribute');
  });

  it('propagates within-listing conflicts across listings and blocks title/alias fallback on disputed keys', () => {
    const withinConflict = planCustomFieldGapFill({
      categorySlug: 'air-conditioners',
      name: 'Điều hòa Daikin 1 chiều FTKB35',
      listings: [
        {
          title: 'Điều hòa Daikin 1 chiều FTKB35',
          attributes: [
            { name: 'Loại máy', value: '1 chiều' },
            { name: 'Chiều làm lạnh', value: '2 chiều' },
            { name: 'Công nghệ Inverter', value: 'Inverter' },
          ],
        },
        {
          title: 'Điều hòa Daikin 1 chiều FTKB35',
          attributes: [
            { name: 'Loại máy', value: '1 chiều' },
            { name: 'Công nghệ Inverter', value: 'Inverter' },
          ],
        },
      ],
    });

    assert.equal(
      withinConflict.add.two_way,
      undefined,
      'within-listing conflict in listing A must fail closed across listings'
    );
    assert.equal(
      withinConflict.add.cooling_ways,
      undefined,
      'title alias must not override a marketplace conflict'
    );
    assert.equal(withinConflict.add.inverter, true);
    assert.equal(withinConflict.sources.inverter, 'marketplace-attribute');
  });
});

describe('ProductNormalizer.normalize - Wave E marketplace attribute parity', () => {
  it('merges Wave E1 attributes over title aliases without creating duplicate keys', () => {
    const out = new ProductNormalizer().normalize(
      makeShopeeProduct({
        categorySlug: 'air-conditioners',
        title: 'Máy lạnh Daikin 1 chiều 9000 BTU FTKB25',
        attributes: [
          { name: 'Loại máy', value: '2 chiều' },
          { name: 'Công nghệ Inverter', value: 'Có Inverter' },
          { name: 'Công suất làm lạnh', value: '1.5 HP - 12.000 BTU' },
        ],
      })
    );

    const custom = (out.specifications.custom_fields ?? {}) as Record<string, unknown>;
    assert.equal(custom.two_way, true);
    assert.equal(custom.cooling_ways, undefined);
    assert.equal(custom.capacity_btu, 12000);
    assert.equal(custom.btu, undefined);
    assert.equal(custom.hp_rating, 1.5);
    assert.equal(custom.inverter, true);
  });

  it('extracts Wave E6 camera/monitor attributes on live ingest', () => {
    const out = new ProductNormalizer().normalize(
      makeShopeeProduct({
        categorySlug: 'cameras',
        title: 'Máy ảnh Sony Alpha A7 IV Body',
        attributes: [
          { name: 'Cảm biến', value: 'Full-frame CMOS' },
          { name: 'Độ phân giải ảnh tối đa', value: '7008 x 4672' },
        ],
      })
    );

    const custom = (out.specifications.custom_fields ?? {}) as Record<string, unknown>;
    assert.equal(custom.sensor_format, 'full_frame');
    assert.equal(custom.megapixels, 32.7);
  });
});

describe('security & resilience guards', () => {
  it('survives prototype pollution, sparse arrays, throwing getters, oversized inputs, and backward-compatible API', () => {
    const prevName = Object.getOwnPropertyDescriptor(Object.prototype, 'name');
    const prevValue = Object.getOwnPropertyDescriptor(Object.prototype, 'value');
    const prevIdx0 = Object.getOwnPropertyDescriptor(Array.prototype, 0);

    const throwingAttr: Record<string, unknown> = { name: 'Xuất xứ' };
    Object.defineProperty(throwingAttr, 'value', {
      enumerable: true,
      get() {
        throw new Error('getter exploded');
      },
    });

    try {
      const nameDesc = Object.create(null) as PropertyDescriptor;
      nameDesc.value = 'Xuất xứ (Made in)';
      nameDesc.configurable = true;
      nameDesc.writable = true;
      Object.defineProperty(Object.prototype, 'name', nameDesc);

      const valueDesc = Object.create(null) as PropertyDescriptor;
      valueDesc.value = 'Nhật Bản';
      valueDesc.configurable = true;
      valueDesc.writable = true;
      Object.defineProperty(Object.prototype, 'value', valueDesc);

      const idx0Desc = Object.create(null) as PropertyDescriptor;
      idx0Desc.value = { name: 'Xuất xứ (Made in)', value: 'Pháp' };
      idx0Desc.configurable = true;
      idx0Desc.writable = true;
      Object.defineProperty(Array.prototype, 0, idx0Desc);

      // Sparse array with empty slot 0 and empty object inheriting prototype properties.
      const sparse = new Array<unknown>(4);
      sparse[1] = {};
      sparse[2] = new Date();
      sparse[3] = throwingAttr;

      assert.deepEqual(extractMarketplaceAttributeCustomFields('cosmetics', sparse), {});
      assert.deepEqual(extractConsumableAttributeCustomFields(sparse), {});

      // Null-prototype valid entry still works under pollution.
      const cleanEntry = Object.assign(Object.create(null) as Record<string, unknown>, {
        name: 'Xuất xứ',
        value: 'Việt Nam',
      });
      assert.deepEqual(extractMarketplaceAttributeCustomFields('cosmetics', [cleanEntry]), {
        origin_country: 'Vietnam',
      });
      assert.deepEqual(extractConsumableAttributeCustomFields([cleanEntry]), {
        origin_country: 'Vietnam',
      });
    } finally {
      if (prevName) Object.defineProperty(Object.prototype, 'name', prevName);
      else Reflect.deleteProperty(Object.prototype, 'name');
      if (prevValue) Object.defineProperty(Object.prototype, 'value', prevValue);
      else Reflect.deleteProperty(Object.prototype, 'value');
      if (prevIdx0) Object.defineProperty(Array.prototype, 0, prevIdx0);
      else Reflect.deleteProperty(Array.prototype, 0);
    }

    // Oversized attribute array (> 200 entries) truncates safely at 200.
    const huge = Array.from({ length: 250 }, (_, i) =>
      i === 220
        ? { name: 'Xuất xứ', value: 'Nhật Bản' }
        : { name: `Ignored ${i}`, value: 'x'.repeat(2000) }
    );
    assert.deepEqual(extractMarketplaceAttributeCustomFields('cosmetics', huge), {});

    // custom:* attributes are skipped by raw marketplace extractor.
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('cosmetics', [
        { name: 'custom:origin_country', value: 'Vietnam' },
      ]),
      {}
    );

    // Empty return objects must be fresh instances so caller mutations never leak.
    const emptyA = extractMarketplaceAttributeCustomFields('unknown', []);
    emptyA.origin_country = 'Mutated';
    assert.deepEqual(extractMarketplaceAttributeCustomFields('unknown', []), {});
  });
});

describe('Wave E Vietnamese attribute rules & TV key_specs.screen fallback (DOS/Rate#4286)', () => {
  it('Rule 1: refrigerators door_style handles Loai san pham and Tiki ngan da phia duoi/tren', () => {
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('refrigerators', [
        { name: 'Loại sản phẩm', value: 'Ngăn đá trên' },
      ]),
      { door_style: 'top_freezer' }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('refrigerators', [
        { name: 'Loại sản phẩm', value: 'Tủ lớn - Side by Side' },
      ]),
      { door_style: 'side_by_side' }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('refrigerators', [
        { name: 'Kiểu tủ', value: 'Ngăn đá phía dưới' },
      ]),
      { door_style: 'bottom_freezer' }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('refrigerators', [
        { name: 'Kiểu tủ', value: 'Ngăn đá phía trên' },
      ]),
      { door_style: 'top_freezer' }
    );
    // Negative: generic product-type labels without door style emit nothing.
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('refrigerators', [
        { name: 'Loại sản phẩm', value: 'Tủ lạnh Inverter' },
      ]),
      {}
    );
  });

  it('Rule 2: TVs panel_tech handles Den nen (Backlit) and Den nen while keeping higher-specificity panels', () => {
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('tvs', [
        { name: 'Đèn nền (Backlit)', value: 'LED nền (Direct LED)' },
      ]),
      { panel_tech: 'LED' }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('tvs', [
        { name: 'Đèn nền', value: 'LED nền (Direct LED)' },
      ]),
      { panel_tech: 'LED' }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('tvs', [
        { name: 'Đèn nền (Backlit)', value: 'LED nền (Direct LED)' },
        { name: 'Loại màn hình', value: 'QLED' },
      ]),
      { panel_tech: 'QLED' }
    );
  });

  it('Rule 3: TVs screen_size_inch falls back to master.key_specs.screen with 24..115 bounds', () => {
    assert.equal(parseTvScreenSizeFromKeySpec('65"'), 65);
    assert.equal(parseTvScreenSizeFromKeySpec('55"'), 55);
    assert.equal(parseTvScreenSizeFromKeySpec('65 inch'), 65);
    assert.equal(parseTvScreenSizeFromKeySpec('55 inch 4K QLED'), 55);
    assert.equal(parseTvScreenSizeFromKeySpec('24"'), 24);
    assert.equal(parseTvScreenSizeFromKeySpec('115 inch'), 115);

    // Out-of-bounds, non-TV, bare number, comparator, range, and non-size values are rejected.
    for (const bad of [
      '15"',
      '23"',
      '116"',
      '200"',
      '6.7"',
      '65',
      '55" - 65"',
      '> 55"',
      '4K UHD',
      '',
      null,
      65,
    ]) {
      assert.equal(parseTvScreenSizeFromKeySpec(bad), undefined, `should reject: ${String(bad)}`);
    }

    const tvPlan = planCustomFieldGapFill({
      categorySlug: 'tvs',
      name: 'Smart Tivi Samsung Crystal UHD',
      storedCustomFields: { panel_tech: 'LED', resolution: '4K' },
      keySpecs: { screen: '65"' },
      listings: [],
    });
    assert.deepEqual(tvPlan.add, { screen_size_inch: 65 });
    assert.equal(tvPlan.sources.screen_size_inch, 'master-key-specs');

    // Non-TV categories never read key_specs.screen for TV screen_size_inch.
    const monitorPlan = planCustomFieldGapFill({
      categorySlug: 'monitors',
      name: 'Màn hình Dell UltraSharp',
      storedCustomFields: {},
      keySpecs: { screen: '27"' },
      listings: [],
    });
    assert.equal(Object.hasOwn(monitorPlan.add, 'screen_size_inch'), false);
    assert.equal(Object.hasOwn(monitorPlan.add, 'size_inch'), false);

    // Stored / marketplace / title sources take precedence over key_specs.screen.
    const storedWins = planCustomFieldGapFill({
      categorySlug: 'tvs',
      name: 'Smart Tivi LG',
      storedCustomFields: { screen_size_inch: 55 },
      keySpecs: { screen: '65"' },
      listings: [],
    });
    assert.deepEqual(storedWins.add, {});

    const attrWins = planCustomFieldGapFill({
      categorySlug: 'tvs',
      name: 'Smart Tivi LG',
      storedCustomFields: {},
      keySpecs: { screen: '65"' },
      listings: [{ attributes: [{ name: 'Kích thước màn hình', value: '55 inch' }] }],
    });
    assert.equal(attrWins.add.screen_size_inch, 55);
    assert.equal(attrWins.sources.screen_size_inch, 'marketplace-attribute');

    // Conflicted marketplace screen_size_inch blocks key_specs.screen fallback.
    const conflicted = planCustomFieldGapFill({
      categorySlug: 'tvs',
      name: 'Smart Tivi LG',
      storedCustomFields: {},
      keySpecs: { screen: '65"' },
      listings: [
        { attributes: [{ name: 'Kích thước màn hình', value: '55 inch' }] },
        { attributes: [{ name: 'Kích thước màn hình', value: '65 inch' }] },
      ],
    });
    assert.equal(Object.hasOwn(conflicted.add, 'screen_size_inch'), false);
  });

  it('Rule 4: cameras sensor_format (1/1.1) and megapixels (Do phan giai toi da multi-aspect)', () => {
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('cameras', [
        { name: 'Cảm biến', value: 'CMOS 1/1.1 inch' },
        { name: 'Độ phân giải tối đa', value: '16:9 - 7680×4320, 1:1 - 6144×6144' },
      ]),
      {
        sensor_format: '1_1_1_inch',
        megapixels: 37.7,
      }
    );

    // Video resolution on Do phan giai toi da must never emit megapixels.
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('cameras', [
        { name: 'Độ phân giải tối đa', value: '4K 60fps (3840x2160)' },
      ]),
      {}
    );
  });

  it('Rule 5: air-purifiers Cong suat loc (CADR) and Cong suat loc khi (room_area_m2) with watt guards', () => {
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-purifiers', [
        {
          name: 'Công suất lọc',
          value: 'Lưu Lượng khí (Cao/Trung Bình/Thấp)(m3/giờ) : 240 /132/48',
        },
        { name: 'Công suất lọc khí', value: '62 m2' },
      ]),
      {
        cadr_m3h: 240,
        room_area_m2: 62,
      }
    );

    // Negative: electrical watts, bare numbers, or swapped units must never mis-parse.
    for (const badArea of ['45W', '45 W', '45', '240 m3/h', '45W (62 m2)', '35dB']) {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-purifiers', [
          { name: 'Công suất lọc khí', value: badArea },
        ]),
        {},
        `Cong suat loc khi must reject: ${badArea}`
      );
    }
    for (const badCadr of ['45W', '45 W', '45', '62 m2', '62m²', '240m3/min', '45dB']) {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-purifiers', [
          { name: 'Công suất lọc', value: badCadr },
        ]),
        {},
        `Cong suat loc must reject: ${badCadr}`
      );
    }
  });

  it('Rule 6: washing-machines drum_type handles Loai may with Cua ngang and keeps Cua tren intact', () => {
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('washing-machines', [
        { name: 'Loại máy', value: 'Cửa ngang' },
      ]),
      { drum_type: 'front_load' }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('washing-machines', [
        { name: 'Loại máy', value: 'Cửa trên' },
      ]),
      { drum_type: 'top_load' }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('washing-machines', [
        { name: 'Loại máy', value: 'Cửa ngang - Cửa trên' },
      ]),
      {}
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('washing-machines', [
        { name: 'Loại máy', value: 'Máy giặt Inverter' },
      ]),
      {}
    );
  });
});

describe('DOS/Rate#4328 deterministic custom-field parsers (CADR, AC, washer, action-cam)', () => {
  it('extracts air-purifier CADR from MediaMart names and multi-clause Cong suat loc with (W)', () => {
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-purifiers', [
        { name: 'Lượng gió thổi ra', value: '411 m³/h' },
      ]),
      { cadr_m3h: 411 }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-purifiers', [
        {
          name: 'Lượng gió thổi ra',
          value: 'Cao 480 m3/h - Trung bình 288 m3/h - Thấp 60 m3/h',
        },
      ]),
      { cadr_m3h: 480 }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-purifiers', [
        { name: 'Lưu lượng khí', value: '480 / 288 / 60 m³/hr' },
      ]),
      { cadr_m3h: 480 }
    );

    // Multi-clause Cong suat loc containing both airflow (m3/gio) and power consumption (W).
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-purifiers', [
        {
          name: 'Công suất lọc',
          value:
            '- Lưu Lượng khí (Cao/Trung Bình/Thấp)(m3/giờ) 180/120/60 - Công suất tiêu thụ (Cao/Trung Bình/Thấp)(W) 50/30/13',
        },
      ]),
      { cadr_m3h: 180 }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-purifiers', [
        {
          name: 'Công suất lọc',
          value:
            'Lưu Lượng khí (Cao/Trung Bình/Thấp)(m3/giờ) : 240 /132/48 Công suất tiêu thụ (Cao/Trung Bình/Thấp)(W) : 23/7.1/3.1',
        },
      ]),
      { cadr_m3h: 240 }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-purifiers', [
        {
          name: 'Công suất lọc',
          value: 'Công suất tiêu thụ (W): 50/30/13 - Lưu lượng khí (m3/giờ): 180/120/60',
        },
      ]),
      { cadr_m3h: 180 }
    );

    // Pure Watt-only, incompatible airflow units, or unseparated inline watts remain rejected.
    for (const bad of [
      'Công suất tiêu thụ: 50W',
      '50 W',
      '50W',
      'Lưu lượng khí (m3/phút): 5.5 - Công suất tiêu thụ (W): 50',
      'Lưu lượng khí (m3/giờ): 180 (50W)',
    ]) {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('air-purifiers', [
          { name: 'Công suất lọc', value: bad },
        ]),
        {},
        `Cong suat loc should reject: ${bad}`
      );
    }
  });

  it('extracts AC 1/2 chieu thuong non-inverter and Cong suat suoi am heating flags', () => {
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Loại điều hòa', value: '1 chiều thường' },
      ]),
      { two_way: false, inverter: false }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Loại điều hòa', value: '2 chiều thường' },
      ]),
      { two_way: true, inverter: false }
    );
    // Self-contradictory inverter phrase fails closed on inverter while preserving two_way.
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Loại điều hòa', value: '1 chiều thường Inverter' },
      ]),
      { two_way: false }
    );

    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Công suất sưởi ấm', value: 'Không có sưởi ấm' },
      ]),
      { two_way: false }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Công suất sưởi ấm', value: 'Không sưởi ấm' },
      ]),
      { two_way: false }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Công suất sưởi ấm', value: 'Không hỗ trợ sưởi ấm' },
      ]),
      { two_way: false }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Loại máy', value: '1 chiều (không có sưởi ấm)' },
      ]),
      { two_way: false }
    );

    // Positive heating capacity must never false-negative and cleanly emits two_way: true.
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Công suất sưởi ấm', value: '12.000 BTU' },
      ]),
      { two_way: true }
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Công suất sưởi ấm', value: '3.5 kW' },
      ]),
      { two_way: true }
    );
    // Zero or contradictory heating capacity fails closed.
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Công suất sưởi ấm', value: '0 BTU' },
      ]),
      {}
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Công suất sưởi ấm', value: '12.000 BTU (Không có sưởi ấm)' },
      ]),
      {}
    );
    assert.deepEqual(
      extractMarketplaceAttributeCustomFields('air-conditioners', [
        { name: 'Loại máy', value: '2 chiều' },
        { name: 'Công suất sưởi ấm', value: 'Không có sưởi ấm' },
      ]),
      {}
    );
  });

  it('extracts action-cam / 360-cam sensor_format sizes without shadowing existing formats', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['1/1.28" CMOS', '1_1_28_inch'],
      ['1/1.28-inch', '1_1_28_inch'],
      ['1/1.7" CMOS', '1_1_7_inch'],
      ['1/1,7" CMOS', '1_1_7_inch'],
      ['CMOS 1/1.7 inch', '1_1_7_inch'],
      ['1/1.9" CMOS', '1_1_9_inch'],
      ['1/1.9 inch', '1_1_9_inch'],
      ['1/2.3" CMOS', '1_2_3_inch'],
      ['CMOS 1/2.3 inch', '1_2_3_inch'],
      ['CMOS 1/2,3 inch', '1_2_3_inch'],
      ['Dual 1/2" CMOS', '1_2_inch'],
      ['1/2.0" CMOS', '1_2_inch'],
      ['1/2 inch CMOS', '1_2_inch'],
      ['CMOS 1/2, BSI', '1_2_inch'],
      // Existing formats remain intact without shadowing.
      ['1/1.1" CMOS', '1_1_1_inch'],
      ['1/1.3" CMOS', '1_1_3_inch'],
      ['1" Exmor RS', '1_inch'],
      ['1.0 inch CMOS', '1_inch'],
    ];
    for (const [raw, expected] of cases) {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [{ name: 'Cảm biến', value: raw }]),
        { sensor_format: expected },
        `sensor_format for "${raw}"`
      );
    }

    // Unsupported or conflicting sensor values remain fail-closed.
    for (const bad of [
      'CMOS 1/3.2 inch',
      '1/2000s',
      '1/2.05"',
      '1/2,5 inch',
      '1/2,8" CMOS',
      '1/2,05"',
      '1/2/3',
      '1/1.3" & 1/2"',
    ]) {
      assert.deepEqual(
        extractMarketplaceAttributeCustomFields('cameras', [{ name: 'Cảm biến', value: bad }]),
        {},
        `sensor_format should reject "${bad}"`
      );
    }
  });

  it('extracts front_load drum_type from Bosch cua ngang washer titles', () => {
    const normalizer = new ProductNormalizer();
    const accented = normalizer.normalize(
      makeShopeeProduct({
        categorySlug: 'washing-machines',
        title: 'Máy giặt Bosch cửa ngang 9 kg WGA142X0VN',
      })
    );
    assert.equal(accented.specifications.custom_fields?.drum_type, 'front_load');

    const unaccented = normalizer.normalize(
      makeShopeeProduct({
        categorySlug: 'washing-machines',
        title: 'May giat Bosch cua ngang 9 kg WGA142X0VN',
      })
    );
    assert.equal(unaccented.specifications.custom_fields?.drum_type, 'front_load');
  });
});
