import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';
import {
  SERVICE_DISPLAY_CATEGORIES,
  buildLocalizedDisplayNames,
  formatProductDisplayTitle,
  isDisplayTitleCategory,
  isServiceDisplayCategory,
  resolveDisplayTitleCategorySlug,
  withFormattedDisplayName,
} from '../product-display-title';
import { assertLinearTime } from './timing';

function runTests() {
  // 1. Exports and category resolution
  assert.deepEqual(Array.from(SERVICE_DISPLAY_CATEGORIES).sort(), [
    'bank-savings',
    'credit-cards',
    'internet-telecom',
    'vps-hosting',
  ]);
  for (const slug of [
    'bank-savings',
    'internet-telecom',
    'credit-cards',
    'vps-hosting',
  ] as const) {
    assert.equal(isServiceDisplayCategory(slug), true);
    assert.equal(isDisplayTitleCategory(slug), true);
    assert.equal(
      resolveDisplayTitleCategorySlug({ category_slug: slug }),
      slug
    );
  }
  assert.equal(isServiceDisplayCategory('smartphones'), false);
  assert.equal(isServiceDisplayCategory('cosmetics'), false);

  // 2. Bank savings across vi/en/cs + channel & term_months aliases + pluralization
  const vcbSavings = {
    name: 'Vietcombank Tiết kiệm Phát Lộc',
    brand: 'Vietcombank',
    model: 'Phát Lộc',
    category_slug: 'bank-savings',
    specifications: {
      category_slug: 'bank-savings',
      custom_fields: {
        tenor_months: 12,
        account_type: 'online',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(vcbSavings, 'vi'),
    'Vietcombank Tiết kiệm Phát Lộc 12 tháng Online'
  );
  assert.equal(
    formatProductDisplayTitle(vcbSavings, 'en'),
    'Vietcombank Tiết kiệm Phát Lộc 12 months Online'
  );
  assert.equal(
    formatProductDisplayTitle(vcbSavings, 'cs'),
    'Vietcombank Tiết kiệm Phát Lộc 12 měsíců Online'
  );
  assert.deepEqual(buildLocalizedDisplayNames(vcbSavings), {
    vi: 'Vietcombank Tiết kiệm Phát Lộc 12 tháng Online',
    en: 'Vietcombank Tiết kiệm Phát Lộc 12 months Online',
    cs: 'Vietcombank Tiết kiệm Phát Lộc 12 měsíců Online',
  });

  // Counter channel + term_months alias + Czech singular/few pluralization
  const bidvCounter1m = {
    name: 'Tiết kiệm An Sinh',
    brand: 'BIDV',
    category_slug: 'bank-savings',
    specifications: {
      category_slug: 'bank-savings',
      custom_fields: {
        term_months: 1,
        channel: 'counter',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(bidvCounter1m, 'vi'),
    'BIDV Tiết kiệm An Sinh 1 tháng Tại quầy'
  );
  assert.equal(
    formatProductDisplayTitle(bidvCounter1m, 'en'),
    'BIDV Tiết kiệm An Sinh 1 month Over-the-counter'
  );
  assert.equal(
    formatProductDisplayTitle(bidvCounter1m, 'cs'),
    'BIDV Tiết kiệm An Sinh 1 měsíc Na pobočce'
  );

  const acbCounter3m = {
    name: 'ACB Tiết kiệm',
    brand: 'ACB',
    category_slug: 'bank-savings',
    specifications: {
      category_slug: 'bank-savings',
      custom_fields: {
        tenor_months: 3,
        account_type: 'counter',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(acbCounter3m, 'cs'),
    'ACB Spoření 3 měsíce Na pobočce'
  );

  // Bank savings: brand dedup (leading duplicate + mid-title + NFD/NFC) and NFD term dedup
  const bankDupNfd = {
    name: 'Vietcombank Vietcombank Tiết kiệm Trực tuyến 12 tháng'.normalize(
      'NFD'
    ),
    brand: 'Vietcombank',
    category_slug: 'bank-savings',
    specifications: {
      category_slug: 'bank-savings',
      custom_fields: {
        tenor_months: 12,
        account_type: 'online',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(bankDupNfd, 'vi'),
    'Vietcombank Tiết kiệm Trực tuyến 12 tháng'
  );
  // en and cs read the stored Vietnamese words in the page language (#2635).
  assert.equal(
    formatProductDisplayTitle(bankDupNfd, 'en'),
    'Vietcombank Online savings 12 months'
  );
  assert.equal(
    formatProductDisplayTitle(bankDupNfd, 'cs'),
    'Vietcombank Online spoření 12 měsíců'
  );

  // Bank savings: shorthand 12M, 1 năm, and Counter / Over-the-counter dedup
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Techcombank 12M Online Savings',
        brand: 'Techcombank',
        category_slug: 'bank-savings',
        specifications: {
          category_slug: 'bank-savings',
          custom_fields: { tenor_months: 12, account_type: 'online' },
        },
      },
      'en'
    ),
    'Techcombank 12M Online Savings'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'ACB Tiết kiệm 1 năm tại quầy'.normalize('NFD'),
        brand: 'ACB',
        category_slug: 'bank-savings',
        specifications: {
          category_slug: 'bank-savings',
          custom_fields: { tenor_months: 12, account_type: 'counter' },
        },
      },
      'vi'
    ),
    'ACB Tiết kiệm 1 năm tại quầy'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Tiết kiệm Phát Lộc Techcombank',
        brand: 'Techcombank',
        category_slug: 'bank-savings',
        specifications: {
          category_slug: 'bank-savings',
          custom_fields: { tenor_months: 6 },
        },
      },
      'vi'
    ),
    'Tiết kiệm Phát Lộc Techcombank 6 tháng'
  );

  // 3. Internet & telecom across vi/en/cs + speed formatting & dedup
  const fptGiga = {
    name: 'FPT Telecom Internet Giga',
    brand: 'FPT Telecom',
    model: 'Internet Giga',
    category_slug: 'internet-telecom',
    specifications: {
      category_slug: 'internet-telecom',
      custom_fields: {
        download_mbps: 1000,
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(fptGiga), {
    vi: 'FPT Telecom Internet Giga 1Gbps',
    en: 'FPT Telecom Internet Giga 1Gbps',
    cs: 'FPT Telecom Internet Giga 1Gbps',
  });

  const vnptHome = {
    name: 'Home Net 3',
    brand: 'VNPT',
    category_slug: 'internet-telecom',
    specifications: {
      category_slug: 'internet-telecom',
      custom_fields: {
        download_mbps: 300,
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(vnptHome), {
    vi: 'VNPT Home Net 3 300Mbps',
    en: 'VNPT Home Net 3 300Mbps',
    cs: 'VNPT Home Net 3 300Mbps',
  });

  // Real stored custom_fields.speed string ('500 Mbps', '1 Gbps', '1.5 Gbps') + dedup
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Viettel SuperNet 5',
        brand: 'Viettel',
        category_slug: 'internet-telecom',
        specifications: {
          category_slug: 'internet-telecom',
          custom_fields: { speed: '500 Mbps' },
        },
      },
      'vi'
    ),
    'Viettel SuperNet 5 500Mbps'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'FPT Telecom FPT Telecom Internet Giga 1 Gbps',
        brand: 'FPT Telecom',
        category_slug: 'internet-telecom',
        specifications: {
          category_slug: 'internet-telecom',
          custom_fields: { download_mbps: 1000 },
        },
      },
      'en'
    ),
    'FPT Telecom Internet Giga 1 Gbps'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'VNPT Home Net 1000 Mbps',
        brand: 'VNPT',
        category_slug: 'internet-telecom',
        specifications: {
          category_slug: 'internet-telecom',
          custom_fields: { download_mbps: 1000 },
        },
      },
      'cs'
    ),
    'VNPT Home Net 1000 Mbps'
  );

  // 4. Credit cards across vi/en/cs + network/tier formatting & dedup
  const vpbankCard = {
    name: 'VPBank StepUp',
    brand: 'VPBank',
    model: 'StepUp',
    category_slug: 'credit-cards',
    specifications: {
      category_slug: 'credit-cards',
      custom_fields: {
        card_network: 'Mastercard',
        card_tier: 'Platinum',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(vpbankCard), {
    vi: 'VPBank StepUp Mastercard Platinum',
    en: 'VPBank StepUp Mastercard Platinum',
    cs: 'VPBank StepUp Mastercard Platinum',
  });

  // Network/tier synonym dedup (NFD Hạng Vàng, American Express, Master Card, NAPAS)
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Sacombank Thẻ Tín Dụng Hạng Vàng'.normalize('NFD'),
        brand: 'Sacombank',
        category_slug: 'credit-cards',
        specifications: {
          category_slug: 'credit-cards',
          custom_fields: { card_network: 'JCB', card_tier: 'Gold' },
        },
      },
      'vi'
    ),
    'Sacombank Thẻ Tín Dụng Hạng Vàng JCB'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'HSBC American Express',
        brand: 'HSBC',
        category_slug: 'credit-cards',
        specifications: {
          category_slug: 'credit-cards',
          custom_fields: { card_network: 'Amex', card_tier: 'Infinite' },
        },
      },
      'en'
    ),
    'HSBC American Express Infinite'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Thẻ tín dụng Vietcombank Visa Signature',
        brand: 'Vietcombank',
        category_slug: 'credit-cards',
        specifications: {
          category_slug: 'credit-cards',
          custom_fields: { card_network: 'Visa', card_tier: 'Signature' },
        },
      },
      'cs'
    ),
    'Thẻ tín dụng Vietcombank Visa Signature'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'TPBank Cashback',
        brand: 'TPBank',
        category_slug: 'credit-cards',
        specifications: {
          category_slug: 'credit-cards',
          custom_fields: { card_network: 'Napas', card_tier: 'World' },
        },
      },
      'vi'
    ),
    'TPBank Cashback NAPAS World'
  );

  // 5. VPS & hosting across vi/en/cs + infra token formatting & dedup
  const nhanHoaVps = {
    name: 'Cloud VPS Pro',
    brand: 'Nhân Hòa',
    model: 'Cloud VPS Pro',
    category_slug: 'vps-hosting',
    specifications: {
      category_slug: 'vps-hosting',
      custom_fields: {
        vcpu: 2,
        ram_gb: 4,
        storage_gb: 80,
        storage_type: 'NVMe',
      },
    },
  };
  assert.deepEqual(buildLocalizedDisplayNames(nhanHoaVps), {
    vi: 'Nhân Hòa Cloud VPS Pro 2 vCPU 4GB RAM 80GB NVMe',
    en: 'Nhân Hòa Cloud VPS Pro 2 vCPU 4GB RAM 80GB NVMe',
    cs: 'Nhân Hòa Cloud VPS Pro 2 vCPU 4GB RAM 80GB NVMe',
  });

  // Decimal RAM localization on cs + TB storage formatting
  const fractionalVps = {
    name: 'Mini VPS',
    brand: 'HOSTVN',
    category_slug: 'vps-hosting',
    specifications: {
      category_slug: 'vps-hosting',
      custom_fields: {
        vcpu: 1,
        ram_gb: 0.5,
        storage_gb: 1024,
        storage_type: 'SSD',
      },
    },
  };
  assert.equal(
    formatProductDisplayTitle(fractionalVps, 'vi'),
    'HOSTVN Mini VPS 1 vCPU 0.5GB RAM 1TB SSD'
  );
  assert.equal(
    formatProductDisplayTitle(fractionalVps, 'cs'),
    'HOSTVN Mini VPS 1 vCPU 0,5GB RAM 1TB SSD'
  );

  // VPS dedup: NFD accented brand, Core/nhân, shorthand 4GB 80GB, 1TB SSD
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Cloud VPS NVMe Nhân Hòa 2 vCPU 4GB RAM 80GB NVMe'.normalize(
          'NFD'
        ),
        brand: 'Nhân Hòa'.normalize('NFC'),
        category_slug: 'vps-hosting',
        specifications: {
          category_slug: 'vps-hosting',
          custom_fields: {
            vcpu: 2,
            ram_gb: 4,
            storage_gb: 80,
            storage_type: 'NVMe',
          },
        },
      },
      'vi'
    ),
    'Cloud VPS NVMe Nhân Hòa 2 vCPU 4GB RAM 80GB NVMe'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Cloud Server BKNS 4 Core 8 GB RAM 1TB SSD',
        brand: 'BKNS',
        category_slug: 'vps-hosting',
        specifications: {
          category_slug: 'vps-hosting',
          custom_fields: {
            vcpu: 4,
            ram_gb: 8,
            storage_gb: 1024,
            storage_type: 'SSD',
          },
        },
      },
      'en'
    ),
    'Cloud Server BKNS 4 Core 8 GB RAM 1TB SSD'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'VPS NVMe 4GB 80GB',
        brand: 'HOSTVN',
        category_slug: 'vps-hosting',
        specifications: {
          category_slug: 'vps-hosting',
          custom_fields: {
            ram_gb: 4,
            storage_gb: 80,
            storage_type: 'NVMe',
          },
        },
      },
      'vi'
    ),
    'HOSTVN VPS NVMe 4GB 80GB'
  );

  // 6. Idempotency across all service fixtures
  const serviceFixtures = [
    vcbSavings,
    bidvCounter1m,
    acbCounter3m,
    fptGiga,
    vnptHome,
    vpbankCard,
    nhanHoaVps,
    fractionalVps,
  ];
  for (const fixture of serviceFixtures) {
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const first = formatProductDisplayTitle(fixture, locale);
      assert.equal(
        formatProductDisplayTitle({ ...fixture, name: first }, locale),
        first,
        `idempotent (${locale}): ${first}`
      );
      assert.equal(
        formatProductDisplayTitle(
          { ...fixture, model: '', name: first },
          locale
        ),
        first,
        `idempotent without model (${locale}): ${first}`
      );
      assert.equal(
        formatProductDisplayTitle(
          {
            name: first,
            brand: fixture.brand,
            category_slug: fixture.category_slug,
          },
          locale
        ),
        first,
        `idempotent without custom_fields (${locale}): ${first}`
      );
    }
  }

  // 7. withFormattedDisplayName keeps slug & model_key untouched
  const masterBank = {
    id: 'svc-1',
    slug: 'vietcombank-phat-loc-12m',
    model_key: 'vietcombank:bank-savings:phat-loc-12m',
    name: 'Vietcombank Phát Lộc',
    brand: 'Vietcombank',
    model: 'Phát Lộc',
    specifications: {
      category_slug: 'bank-savings',
      custom_fields: { tenor_months: 12, account_type: 'online' },
    },
  } as unknown as MasterProduct;
  const formattedBank = withFormattedDisplayName(masterBank, 'vi');
  assert.equal(formattedBank.slug, 'vietcombank-phat-loc-12m');
  assert.equal(
    formattedBank.model_key,
    'vietcombank:bank-savings:phat-loc-12m'
  );
  assert.equal(formattedBank.name, 'Vietcombank Phát Lộc 12 tháng Online');

  // 8. Graceful fallback when custom_fields are absent, null, or out of bounds
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Vietcombank Tiết kiệm',
        brand: 'Vietcombank',
        category_slug: 'bank-savings',
        specifications: {
          category_slug: 'bank-savings',
          custom_fields: {
            tenor_months: 121,
            term_months: 0,
            account_type: 'invalid_channel',
          },
        },
      },
      'vi'
    ),
    'Vietcombank Tiết kiệm'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'VNPT Home Net',
        brand: 'VNPT',
        category_slug: 'internet-telecom',
        specifications: {
          category_slug: 'internet-telecom',
          custom_fields: {
            download_mbps: -50,
            speed: 'unknown',
          },
        },
      },
      'en'
    ),
    'VNPT Home Net'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'VPBank Card',
        brand: 'VPBank',
        category_slug: 'credit-cards',
        specifications: {
          category_slug: 'credit-cards',
          custom_fields: {
            card_network: '<script>alert(1)</script>',
            card_tier: 'x'.repeat(200),
          },
        },
      },
      'en'
    ),
    'VPBank Card'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'AZDIGI VPS',
        brand: 'AZDIGI',
        category_slug: 'vps-hosting',
        specifications: {
          category_slug: 'vps-hosting',
          custom_fields: {
            vcpu: 999,
            ram_gb: -4,
            storage_gb: 0,
            storage_type: 'tape',
          },
        },
      },
      'cs'
    ),
    'AZDIGI VPS'
  );
  assert.equal(
    formatProductDisplayTitle(
      {
        name: 'Vietcombank Tiết kiệm',
        category_slug: 'bank-savings',
        specifications: null,
        metadata: null,
      },
      'vi'
    ),
    'Vietcombank Tiết kiệm'
  );

  // Prototype-property lookup guards (no TypeError on constructor/toString/valueOf/hasOwnProperty/__proto__)
  for (const protoKey of [
    'constructor',
    'toString',
    'valueOf',
    'hasOwnProperty',
    '__proto__',
  ] as const) {
    assert.equal(
      formatProductDisplayTitle(
        {
          name: 'VPBank Card',
          brand: 'VPBank',
          category_slug: 'credit-cards',
          specifications: {
            category_slug: 'credit-cards',
            custom_fields: {
              card_network: protoKey,
              card_tier: protoKey,
            },
          },
        },
        'vi'
      ),
      'VPBank Card'
    );
    assert.equal(
      formatProductDisplayTitle(
        {
          name: 'Vietcombank Tiết kiệm',
          brand: 'Vietcombank',
          category_slug: 'bank-savings',
          specifications: {
            category_slug: 'bank-savings',
            custom_fields: {
              channel: protoKey,
              account_type: protoKey,
            },
          },
        },
        'en'
      ),
      'Vietcombank Savings'
    );
  }

  // Code-point-safe output clipping (<= 260 chars, never splits surrogate pairs)
  const emojiLongOut = formatProductDisplayTitle(
    {
      name: `${'😀'.repeat(160)}`,
      brand: 'VPBank',
      category_slug: 'credit-cards',
      specifications: {
        category_slug: 'credit-cards',
        custom_fields: { card_network: 'Visa', card_tier: 'Signature' },
      },
    },
    'vi'
  );
  assert.ok(emojiLongOut.length <= 260, `clipped len: ${emojiLongOut.length}`);
  assert.doesNotMatch(emojiLongOut, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);

  // 9. Bounded linear-time ReDoS check on ~5,000-char adversarial payloads (growth ratio,
  // DOS/Rate#3117): [payload for `count` repeats, the repeat count of the 5,000-char payload].
  const adversarialPayloads: Array<[(count: number) => string, number]> = [
    [(count) => `${'-\t\t'.repeat(count)}`, 1670],
    [(count) => `(${'-'.repeat(count)}`, 4998],
    [(count) => `${'Vietcombank '.repeat(count)}Tiết kiệm 12 tháng`, 420],
    [(count) => `${'FPT '.repeat(count)}Giga 1Gbps`, 1200],
    [(count) => `${'Mastercard Platinum '.repeat(count)}`, 250],
    [(count) => `${'4 vCPU 8GB RAM 80GB NVMe '.repeat(count)}`, 200],
  ];

  // Warm up regex compilation before timing
  formatProductDisplayTitle(vcbSavings, 'vi');
  formatProductDisplayTitle(fptGiga, 'en');
  formatProductDisplayTitle(vpbankCard, 'cs');
  formatProductDisplayTitle(nhanHoaVps, 'vi');

  let slowestLinearRatio = 0;
  for (const [i, [makePayload, n]] of adversarialPayloads.entries()) {
    const { ratio } = assertLinearTime(
      `service formatting on adversarial payload ${i}`,
      (count) => {
        const payload = makePayload(count);
        return () => {
          for (const cat of [
            'bank-savings',
            'internet-telecom',
            'credit-cards',
            'vps-hosting',
          ] as const) {
            for (const locale of ['vi', 'en', 'cs'] as const) {
              const res = formatProductDisplayTitle(
                {
                  name: payload,
                  brand: 'Vietcombank',
                  category_slug: cat,
                },
                locale
              );
              assert.ok(
                res.length <= 260,
                `bounded output length: ${res.length}`
              );
            }
          }
        };
      },
      n
    );
    slowestLinearRatio = Math.max(slowestLinearRatio, ratio);
  }

  console.warn(
    `✅ service-display-title suite passed (ReDoS growth ratio: ${slowestLinearRatio.toFixed(1)}x per 4x input)`
  );
}

runTests();
