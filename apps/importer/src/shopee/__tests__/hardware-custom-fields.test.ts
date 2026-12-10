import assert from 'node:assert/strict';
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import { describe, it } from 'node:test';
import { CustomFieldsSchema, ProductSpecificationsSchema } from '@repo/shared-data';
import { ProductNormalizer, extractHardwareCustomFields } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

function makeProduct(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    platform: 'tiki',
    itemId: 'hardware-2268-1',
    shopId: 'shop-2268',
    url: 'https://tiki.vn/product-p2268.html',
    title: 'Sample Hardware Product',
    priceMin: 9_990_000,
    priceMax: 9_990_000,
    currency: 'VND',
    historicalSold: 10,
    ratingStar: 4.9,
    ratingCount: 5,
    images: ['https://cdn.example.com/hardware.jpg'],
    models: [],
    attributes: [],
    shop: {
      shopId: 'shop-2268',
      name: 'Official Store',
      isMall: true,
    },
    reviews: [],
    ...overrides,
  };
}

describe('extractHardwareCustomFields (DOS/Rate#2268)', () => {
  it('extracts deterministic monitors custom_fields from Vietnamese and English titles', () => {
    const cases: Array<[string, Record<string, string | number | boolean>]> = [
      [
        'Màn hình Dell UltraSharp U2723QE 27 inch 4K IPS 60Hz USB-C PD 90W',
        {
          size_inch: 27,
          panel_type: 'IPS',
          resolution: '4K',
          refresh_rate_hz: 60,
          usb_c_pd_w: 90,
        },
      ],
      [
        'Màn hình gaming ASUS ROG Strix XG27ACDNG 27-inch QHD QD-OLED 360Hz 0.03ms Type-C PD 65W',
        {
          size_inch: 27,
          panel_type: 'QD-OLED',
          resolution: 'QHD',
          refresh_rate_hz: 360,
          response_time_ms: 0.03,
          usb_c_pd_w: 65,
        },
      ],
      [
        'Màn hình cong Samsung Odyssey G5 32 inch 1000R WQHD VA 165Hz 1ms MPRT',
        {
          size_inch: 32,
          panel_type: 'VA',
          resolution: 'WQHD',
          refresh_rate_hz: 165,
          response_time_ms: 1,
          curved: true,
        },
      ],
      [
        'LG UltraWide 40WP95C-W 40 inch Curved 5K2K WUHD Nano IPS 72Hz Thunderbolt Type-C 96W',
        {
          size_inch: 40,
          panel_type: 'IPS',
          resolution: 'WUHD',
          refresh_rate_hz: 72,
          curved: true,
          usb_c_pd_w: 96,
        },
      ],
      [
        'Màn hình Dell U2724D 27 inch 2K IPS 120Hz 5ms phẳng',
        {
          size_inch: 27,
          panel_type: 'IPS',
          resolution: '2K',
          refresh_rate_hz: 120,
          response_time_ms: 5,
        },
      ],
      [
        'Màn hình phẳng ASUS TUF Gaming VG27AQ3A 27 inch QHD Fast IPS 180Hz 1ms GTG',
        {
          size_inch: 27,
          panel_type: 'IPS',
          resolution: 'QHD',
          refresh_rate_hz: 180,
          response_time_ms: 1,
          curved: false,
        },
      ],
      [
        'MSI MPG 321URX 31.5 inch OLED 4K 240Hz 0.03ms GTG Power Delivery 90W',
        {
          size_inch: 31.5,
          panel_type: 'OLED',
          resolution: '4K',
          refresh_rate_hz: 240,
          response_time_ms: 0.03,
          usb_c_pd_w: 90,
        },
      ],
      [
        'Màn hình LG UltraGear 27GS95QE 27 inch WOLED 1440p 240Hz 0.03ms',
        {
          size_inch: 27,
          panel_type: 'WOLED',
          resolution: 'QHD',
          refresh_rate_hz: 240,
          response_time_ms: 0.03,
        },
      ],
      [
        'AOC CU34G2X 34 inch 1500R UWQHD VA 144Hz 1ms',
        {
          size_inch: 34,
          panel_type: 'VA',
          resolution: 'UWQHD',
          refresh_rate_hz: 144,
          response_time_ms: 1,
          curved: true,
        },
      ],
      [
        'Màn hình văn phòng Dell P2425HE 24 inch FHD IPS 100Hz 90W USB-C PD',
        {
          size_inch: 24,
          panel_type: 'IPS',
          resolution: 'Full HD',
          refresh_rate_hz: 100,
          usb_c_pd_w: 90,
        },
      ],
      [
        'Màn hình gaming BenQ ZOWIE XL2546K 24.5 inch TN Full HD 240Hz 0.5ms GTG',
        {
          size_inch: 24.5,
          panel_type: 'TN',
          resolution: 'Full HD',
          refresh_rate_hz: 240,
          response_time_ms: 0.5,
        },
      ],
      [
        'Màn hình Dell U2723QE 27 inch 4K IPS USB-C (PD) 90W',
        {
          size_inch: 27,
          panel_type: 'IPS',
          resolution: '4K',
          usb_c_pd_w: 90,
        },
      ],
      [
        'Màn hình AC 100-240V 50/60Hz 120Hz 27 inch IPS',
        {
          size_inch: 27,
          panel_type: 'IPS',
          refresh_rate_hz: 120,
        },
      ],
    ];

    for (const [title, expected] of cases) {
      assert.deepEqual(extractHardwareCustomFields('monitors', title), expected, title);
      assert.deepEqual(
        extractHardwareCustomFields('monitors', title.normalize('NFD')),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }

    // Explicit screenSize overrides title size, and null suppresses size_inch to match extractMonitorDisplaySpecs.
    assert.deepEqual(
      extractHardwareCustomFields('monitors', 'Màn hình Dell U2724D 27 inch 2K IPS 120Hz', null),
      {
        panel_type: 'IPS',
        resolution: '2K',
        refresh_rate_hz: 120,
      }
    );
    assert.deepEqual(
      extractHardwareCustomFields('monitors', 'Màn hình Dell U2724D 2K IPS 120Hz', 27),
      {
        size_inch: 27,
        panel_type: 'IPS',
        resolution: '2K',
        refresh_rate_hz: 120,
      }
    );
  });

  it('extracts deterministic cameras custom_fields across mirrorless, DSLR, action, compact, and mounts', () => {
    const cases: Array<[string, Record<string, string | number | boolean>]> = [
      [
        'Máy ảnh Mirrorless Sony Alpha A6700 APS-C 26MP quay 4K 120fps ngàm E chống rung thân máy',
        {
          camera_type: 'mirrorless',
          sensor_format: 'aps_c',
          megapixels: 26,
          video_resolution: '4K 120fps',
          lens_mount: 'E-mount',
          ibis: true,
        },
      ],
      [
        'Máy ảnh không gương lật Sony A7 IV Full-Frame 33MP 4K60 E-mount 5-axis stabilization',
        {
          camera_type: 'mirrorless',
          sensor_format: 'full_frame',
          megapixels: 33,
          video_resolution: '4K 60fps',
          lens_mount: 'E-mount',
          ibis: true,
        },
      ],
      [
        'Máy ảnh Mirrorless Canon EOS R50 APS-C 24.2MP 4K30p Kit RF-S 18-45mm',
        {
          camera_type: 'mirrorless',
          sensor_format: 'aps_c',
          megapixels: 24.2,
          video_resolution: '4K 30fps',
          lens_mount: 'RF',
        },
      ],
      [
        'Nikon Z6 III Mirrorless Full Frame 24.5MP 6K Z-mount IBIS',
        {
          camera_type: 'mirrorless',
          sensor_format: 'full_frame',
          megapixels: 24.5,
          video_resolution: '6K',
          lens_mount: 'Z-mount',
          ibis: true,
        },
      ],
      [
        'Máy ảnh Fujifilm X-T5 APS-C 40.2MP 6.2K X-mount chống rung 5 trục',
        {
          sensor_format: 'aps_c',
          megapixels: 40.2,
          video_resolution: '6.2K',
          lens_mount: 'X-mount',
          ibis: true,
        },
      ],
      [
        'Panasonic Lumix S5 II Full-Frame 24.2MP 6K L-mount IBIS',
        {
          sensor_format: 'full_frame',
          megapixels: 24.2,
          video_resolution: '6K',
          lens_mount: 'L-mount',
          ibis: true,
        },
      ],
      [
        'OM System OM-1 Micro Four Thirds 20.4MP 4K 60fps MFT IBIS',
        {
          sensor_format: 'micro_four_thirds',
          megapixels: 20.4,
          video_resolution: '4K 60fps',
          lens_mount: 'MFT',
          ibis: true,
        },
      ],
      [
        'Máy ảnh DSLR Canon EOS 5D Mark IV Full-Frame 30.4MP 4K EF-mount',
        {
          camera_type: 'dslr',
          sensor_format: 'full_frame',
          megapixels: 30.4,
          video_resolution: '4K',
          lens_mount: 'EF',
        },
      ],
      [
        'Camera hành động GoPro Hero 13 Black 27MP 5.3K60',
        {
          camera_type: 'action_cam',
          megapixels: 27,
          video_resolution: '5.3K 60fps',
        },
      ],
      [
        'DJI Osmo Action 5 Pro cảm biến 1/1.3-inch 40MP 4K 120fps',
        {
          camera_type: 'action_cam',
          sensor_format: '1_1_3_inch',
          megapixels: 40,
          video_resolution: '4K 120fps',
        },
      ],
      [
        'Máy ảnh Compact Sony RX100 VII 1-inch 20.1MP 4K',
        {
          camera_type: 'compact',
          sensor_format: '1_inch',
          megapixels: 20.1,
          video_resolution: '4K',
        },
      ],
      [
        'Canon EOS R5 Mark II Mirrorless Full Frame 45MP quay 8K 60fps / 4K 120fps RF-mount IBIS',
        {
          camera_type: 'mirrorless',
          sensor_format: 'full_frame',
          megapixels: 45,
          video_resolution: '8K 60fps',
          lens_mount: 'RF',
          ibis: true,
        },
      ],
      [
        'Máy ảnh Sony ZV-E10 Mirrorless APS-C 24.2MP 4K không IBIS ngàm E',
        {
          camera_type: 'mirrorless',
          sensor_format: 'aps_c',
          megapixels: 24.2,
          video_resolution: '4K',
          lens_mount: 'E-mount',
          ibis: false,
        },
      ],
      [
        'Sony A7C II non-IBIS body',
        {
          ibis: false,
        },
      ],
      [
        'Sony A7C II non IBIS body',
        {
          ibis: false,
        },
      ],
      [
        'Máy ảnh Canon EOS M50 Mark II Mirrorless EF-M 15-45mm',
        {
          camera_type: 'mirrorless',
          lens_mount: 'EF-M',
        },
      ],
      [
        'Canon EOS 90D Kit EF-S 18-135mm',
        {
          lens_mount: 'EF',
        },
      ],
    ];

    for (const [title, expected] of cases) {
      assert.deepEqual(extractHardwareCustomFields('cameras', title), expected, title);
      assert.deepEqual(
        extractHardwareCustomFields('cameras', title.normalize('NFD')),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }
  });

  it('guards against false positives, promo gifts, and absent attribute inference', () => {
    // Never infer absent attributes from brand/model alone.
    assert.deepEqual(
      extractHardwareCustomFields('monitors', 'Màn hình Dell UltraSharp U2724D'),
      {}
    );
    assert.deepEqual(
      extractHardwareCustomFields('cameras', 'Máy ảnh Sony Alpha A6700 Body Chính hãng'),
      {}
    );

    // Monitor guards: wall power / speaker watts, model codes (PD2705U, MSI), ergonomic/port "công/cổng", 50Hz AC.
    assert.deepEqual(
      extractHardwareCustomFields(
        'monitors',
        'Màn hình công thái học BenQ PD2705U cổng USB-C Hub công suất 45W loa 10W 50Hz'
      ),
      {}
    );
    assert.deepEqual(
      extractHardwareCustomFields(
        'monitors',
        'Man hinh van phong MSI cong thai hoc cong ket noi HDMI 100ms 0ms'
      ),
      {}
    );
    assert.deepEqual(extractHardwareCustomFields('monitors', 'Man hinh cong nghiep 27 inch'), {
      size_inch: 27,
    });
    assert.deepEqual(extractHardwareCustomFields('monitors', 'Màn hình AC 100-240V 50/60Hz'), {});
    assert.deepEqual(
      extractHardwareCustomFields(
        'monitors',
        'Màn hình Dell U2724D tặng kèm màn phụ 15.6 inch OLED 60Hz (Tặng cáp USB-C PD 100W)'
      ),
      {}
    );

    // Camera guards: focal length, Hz, weight, wattage, bitrate, MP4, optical lens IS, model names, gifted adapters.
    assert.deepEqual(
      extractHardwareCustomFields(
        'cameras',
        'Máy ảnh Sony FX30 Kit 24-70mm 240Hz 493g 100W quay MP4 100Mbps chống rung ống kính OIS'
      ),
      {}
    );
    assert.deepEqual(
      extractHardwareCustomFields(
        'cameras',
        'Canon EOS R50 + Lens 18-45mm Chính hãng tặng ngàm chuyển EF-EOS R 3000K'
      ),
      {}
    );
    assert.deepEqual(
      extractHardwareCustomFields('cameras', 'Nikon Z6 III Kit 24-70mm f/4 Size L 4K 24-70mm'),
      {
        video_resolution: '4K',
      }
    );
    assert.deepEqual(
      extractHardwareCustomFields(
        'cameras',
        'GoPro Hero 13 chống rung HyperSmooth tặng thẻ nhớ 64GB'
      ),
      {
        camera_type: 'action_cam',
      }
    );

    // Unsupported categories and invalid inputs.
    assert.deepEqual(extractHardwareCustomFields('smartphones', 'iPhone 16 Pro Max 48MP 4K'), {});
    assert.deepEqual(extractHardwareCustomFields('tvs', 'Smart Tivi LG OLED 55 inch 4K 120Hz'), {});
    assert.deepEqual(extractHardwareCustomFields('monitors', '   '), {});
    assert.deepEqual(extractHardwareCustomFields('monitors', null as unknown as string), {});
    assert.deepEqual(extractHardwareCustomFields(null as unknown as string, 'Dell 27 inch'), {});
  });

  it('integrates into ProductNormalizer.normalize with display agreement and caller metadata precedence', () => {
    const normalizer = new ProductNormalizer();

    const monitorCandidate = normalizer.normalize(
      makeProduct({
        categorySlug: 'monitors',
        title: 'Màn hình Samsung Odyssey G5 32 inch Cong 1500R WQHD VA 165Hz 1ms USB-C PD 65W',
      })
    );
    assert.deepEqual(monitorCandidate.specifications.display, {
      size_inch: 32,
      type: 'VA',
      resolution: 'WQHD',
      refresh_rate_hz: 165,
    });
    assert.deepEqual(monitorCandidate.specifications.custom_fields, {
      size_inch: 32,
      panel_type: 'VA',
      resolution: 'WQHD',
      refresh_rate_hz: 165,
      response_time_ms: 1,
      curved: true,
      usb_c_pd_w: 65,
    });
    assert.equal(
      ProductSpecificationsSchema.safeParse(monitorCandidate.specifications).success,
      true
    );

    const monitorCallerPrecedence = normalizer.normalize(
      makeProduct({
        categorySlug: 'monitors',
        title: 'Màn hình LG UltraGear 27GS95QE 27 inch WOLED QHD 240Hz 0.03ms Type-C 90W',
        metadata: {
          custom_fields: {
            panel_type: 'OLED',
            usb_c_pd_w: '   ',
            hdr_rating: 'DisplayHDR True Black 400',
          },
        },
      })
    );
    assert.deepEqual(monitorCallerPrecedence.specifications.custom_fields, {
      panel_type: 'OLED',
      hdr_rating: 'DisplayHDR True Black 400',
      size_inch: 27,
      resolution: 'QHD',
      refresh_rate_hz: 240,
      response_time_ms: 0.03,
      usb_c_pd_w: 90,
    });
    assert.equal(
      CustomFieldsSchema.safeParse(monitorCallerPrecedence.specifications.custom_fields).success,
      true
    );

    const cameraCallerPrecedence = normalizer.normalize(
      makeProduct({
        categorySlug: 'cameras',
        title: 'Máy ảnh Mirrorless Sony A7 IV Full-Frame 33MP 4K60 ngàm E chống rung thân máy',
        metadata: {
          custom_fields: {
            megapixels: 33,
            video_resolution: '4K 60fps 10-bit',
            card_slots: 2,
          },
        },
      })
    );
    assert.deepEqual(cameraCallerPrecedence.specifications.custom_fields, {
      megapixels: 33,
      video_resolution: '4K 60fps 10-bit',
      card_slots: 2,
      camera_type: 'mirrorless',
      sensor_format: 'full_frame',
      lens_mount: 'E-mount',
      ibis: true,
    });
    assert.equal(
      ProductSpecificationsSchema.safeParse(cameraCallerPrecedence.specifications).success,
      true
    );
  });

  it('runs in linear time on adversarial 2,000+ character payloads', () => {
    const adversarialPayloads = [
      ' '.repeat(5000),
      '0'.repeat(5000),
      'USB-C Type-C PD Power Delivery '.repeat(150),
      'cong thai hoc cong nghe cong '.repeat(150),
      '4K 60fps 8K 120fps 24.2MP Full-Frame '.repeat(120),
      '(tặng '.repeat(600),
      'ngàm E-mount RF-mount Z-mount X-mount '.repeat(150),
    ];

    for (const slug of ['monitors', 'cameras'] as const) {
      extractHardwareCustomFields(slug, 'warmup');
    }

    // DOS/Rate#3510: judged by growth (payloads shrink with count), not a millisecond budget.
    assertLinearTime(
      'extractHardwareCustomFields',
      count => {
        const payloads = adversarialPayloads.map(payload => shrink(payload, count, 1000));
        return () => {
          for (const payload of payloads) {
            for (const slug of ['monitors', 'cameras'] as const) {
              extractHardwareCustomFields(slug, payload);
            }
          }
        };
      },
      1000,
      REDOS_LINEAR_OPTIONS
    );
    // The extractor cuts its input at 256 characters, so a payload longer than that is
    // judged only up to the cut: a second check at the cut itself keeps a quadratic pass after it visible.
    assertLinearTime(
      'extractHardwareCustomFields at the input cut',
      count => {
        const payloads = adversarialPayloads.map(payload => payload.slice(0, count));
        return () => {
          for (const payload of payloads) {
            for (const slug of ['monitors', 'cameras'] as const) {
              extractHardwareCustomFields(slug, payload);
            }
          }
        };
      },
      256,
      REDOS_LINEAR_OPTIONS
    );
  });
});
