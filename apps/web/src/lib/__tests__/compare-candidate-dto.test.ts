import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterProduct } from '@repo/shared-data';
import {
  COMPARE_CANDIDATE_STRIPPED_KEYS,
  toCompareCandidateDto,
  withCompareCandidateDto,
} from '../compare-candidate-dto';
import { withScoringSpecs } from '../hero-products';
import {
  buildPopular1v1BattlesForCategory,
  rankMasterProductsForLeaderboard,
  scoreMasterProductForLeaderboard,
} from '../leaderboard-engine';
import { pickClientMessages } from '../client-messages';
import {
  COMPARE_SERVER_ONLY_KEYS,
  COMPARE_VERSUS_ONLY_KEYS,
  pickCompareClientMessages,
} from '../../components/compare/CompareMessages';
import { mergeCompareMessages } from '../../components/compare/CompareMessagesProvider';
import {
  pickCompareCategoryDefaults,
  resolveCompareTrayRestore,
  resolveVersusCategorySwitchHref,
} from '../../components/compare/CompareWorkspace';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../..');
const localesDir = resolve(here, '../../../locales');

const RAW_MESSAGES = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
} as const;

function makeFullLaptop(
  slug: string,
  name: string,
  brand: string,
  price: number,
  userRating: number,
  expertRating: number,
  overrides: Partial<Record<string, unknown>> = {}
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    item_slug: slug.replace(/-\d+gb$/, ''),
    name,
    brand,
    model: name,
    model_key: `${brand.toLowerCase()}:${slug}`,
    category_id: 'cat-laptops',
    entity_type: 'product',
    thumbnail: `https://cdn.rate.vn/products/${slug}-thumb.webp`,
    images: [
      `https://cdn.rate.vn/products/${slug}-1.webp`,
      `https://cdn.rate.vn/products/${slug}-2.webp`,
      `https://cdn.rate.vn/products/${slug}-3.webp`,
      `https://cdn.rate.vn/products/${slug}-4.webp`,
    ],
    colors: ['Silver', 'Space Black', 'Starlight'],
    min_price: price,
    max_price: price + 3_000_000,
    merchant_count: 8,
    rating_score: userRating,
    user_rating_weighted: userRating,
    average_rating: userRating,
    total_reviews: 64,
    authentic_review_count: 58,
    expert_rating: expertRating,
    expert_score_origin: 'external_expert',
    expert_criteria_scores: {
      performance: 4.7,
      display: 4.8,
      battery: 4.9,
      value: 4.3,
    },
    criteria_scores: {
      performance: { score: 4.6, writers: 24 },
      display: { score: 4.7, writers: 21 },
      battery: { score: 4.8, writers: 19 },
    },
    description:
      'Long marketing description with extensive prose that should never be serialized in compare candidate lists.',
    expert_review_summary:
      'Detailed multi-paragraph expert summary that belongs only on the product detail page.',
    spec_provenance: {
      display: { source: 'notebookcheck', verified_at: '2026-10-01' },
      hardware: { source: 'official', verified_at: '2026-10-02' },
    },
    key_specs: {
      chip: 'Apple M4 Pro 14-core',
      screen: '14.2 inch Liquid Retina XDR 120Hz',
      ram: '24 GB Unified Memory',
      storage: '1 TB NVMe SSD',
      price_spread_audit: { spread_pct: 12.4, sample_count: 8 },
    },
    item_variants: [
      { id: 'v1', variant_key: '512gb', storage_gb: 512, min_price: price },
      {
        id: 'v2',
        variant_key: '1tb',
        storage_gb: 1024,
        min_price: price + 5_000_000,
      },
    ],
    specifications: {
      category_slug: 'laptops',
      display: {
        size: '14.2 inch',
        type: 'Liquid Retina XDR mini-LED',
        refresh_rate_hz: 120,
        protection: 'Anti-reflective coating',
      },
      hardware: {
        chipset: 'Apple M4 Pro',
        cpu: '14-core CPU',
        gpu: '20-core GPU',
        ram_gb: 24,
        storage_gb: 1024,
      },
      battery: {
        capacity_mah: 6200,
        charging: '96W USB-C MagSafe 3',
        fast_charging_w: 96,
      },
      design: {
        weight_g: 1600,
        resistance: 'Unibody recycled aluminum chassis',
      },
      connectivity: {
        bluetooth: '5.3',
        location: 'Wi-Fi 6E',
        sensors: 'Touch ID, Ambient light sensor',
      },
    },
    metadata: {
      category_slug: 'laptops',
      custom_fields: {
        ram_gb: 24,
        storage_gb: 1024,
        long_notes: 'Unused custom field prose that bloats candidate payloads.',
      },
    },
    created_at: '2026-01-15T00:00:00Z',
    updated_at: '2026-12-01T12:34:56Z',
    ...overrides,
  } as unknown as MasterProduct;
}

describe('compare-candidate-dto & CompareMessages delta (DOS/Rate#4625)', () => {
  it('strips heavy fields while keeping switcher, picker, and ranking fields', () => {
    const full = makeFullLaptop(
      'macbook-pro-14-m4-pro-1tb',
      'MacBook Pro 14 M4 Pro (24GB / 1TB)',
      'Apple',
      54_990_000,
      4.8,
      9.2
    );

    const dto = toCompareCandidateDto(full);

    for (const strippedKey of COMPARE_CANDIDATE_STRIPPED_KEYS) {
      assert.equal(
        Object.hasOwn(dto, strippedKey),
        false,
        `DTO must strip "${strippedKey}"`
      );
    }
    assert.equal(dto.id, 'id-macbook-pro-14-m4-pro-1tb');
    assert.equal(dto.slug, 'macbook-pro-14-m4-pro-1tb');
    assert.equal(dto.item_slug, 'macbook-pro-14-m4-pro-1tb');
    assert.equal(dto.name, 'MacBook Pro 14 M4 Pro (24GB / 1TB)');
    assert.equal(dto.brand, 'Apple');
    assert.equal(dto.model, 'MacBook Pro 14 M4 Pro (24GB / 1TB)');
    assert.equal(dto.model_key, 'apple:macbook-pro-14-m4-pro-1tb');
    assert.equal(dto.category_id, 'cat-laptops');
    assert.equal(
      dto.thumbnail,
      'https://cdn.rate.vn/products/macbook-pro-14-m4-pro-1tb-thumb.webp'
    );
    assert.equal(dto.min_price, 54_990_000);
    assert.equal(dto.max_price, 57_990_000);
    assert.equal(dto.merchant_count, 8);
    assert.equal(dto.rating_score, 4.8);
    assert.equal(dto.user_rating_weighted, 4.8);
    assert.equal(dto.average_rating, 4.8);
    assert.equal(dto.total_reviews, 64);
    assert.equal(dto.authentic_review_count, 58);
    assert.equal(dto.expert_rating, 9.2);
    assert.equal(dto.expert_score_origin, 'external_expert');
    assert.deepEqual(dto.metadata, { category_slug: 'laptops' });
    assert.equal(
      Object.hasOwn(dto.metadata, 'custom_fields'),
      false,
      'DTO metadata must not carry custom_fields'
    );

    const fullBytes = Buffer.byteLength(JSON.stringify(full), 'utf8');
    const scoringBytes = Buffer.byteLength(
      JSON.stringify(withScoringSpecs(full)),
      'utf8'
    );
    const dtoBytes = Buffer.byteLength(JSON.stringify(dto), 'utf8');
    assert.ok(
      dtoBytes < scoringBytes && dtoBytes < fullBytes * 0.5,
      `DTO (${dtoBytes}B) must be smaller than withScoringSpecs (${scoringBytes}B) and <50% of full row (${fullBytes}B)`
    );
  });

  it('promotes the first usable image from images[] to thumbnail when thumbnail is missing', () => {
    const row = makeFullLaptop(
      'thinkpad-x1-carbon-g12',
      'ThinkPad X1 Carbon Gen 12',
      'Lenovo',
      46_990_000,
      4.6,
      8.8,
      {
        thumbnail: null,
        images: [
          '[object Object]',
          'https://cdn.rate.vn/products/thinkpad-x1-g12-1.webp',
          'https://cdn.rate.vn/products/thinkpad-x1-g12-2.webp',
        ],
      }
    );

    const dto = toCompareCandidateDto(row);
    assert.equal(
      dto.thumbnail,
      'https://cdn.rate.vn/products/thinkpad-x1-g12-1.webp'
    );
    assert.equal(Object.hasOwn(dto, 'images'), false);
  });

  it('preserves non-product entity_type and currency metadata when present', () => {
    const savings = makeFullLaptop(
      'vcb-savings-12m',
      'Vietcombank 12M',
      'Vietcombank',
      4.7,
      4.5,
      8.2,
      {
        entity_type: 'service',
        currency: 'PCT',
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
      }
    );
    const dto = toCompareCandidateDto(savings);
    assert.equal(dto.entity_type, 'service');
    assert.equal(dto.currency, 'PCT');
    assert.deepEqual(dto.metadata, {
      category_slug: 'bank-savings',
      currency: 'PCT',
    });
  });

  it('preserves exact leaderboard scoring and popular 1v1 battle parity vs full rows', () => {
    const fullCandidates = [
      makeFullLaptop(
        'macbook-pro-14-m4-pro',
        'MacBook Pro 14 M4 Pro',
        'Apple',
        54_990_000,
        4.8,
        9.2
      ),
      makeFullLaptop(
        'asus-rog-zephyrus-g14-2026',
        'ASUS ROG Zephyrus G14',
        'ASUS',
        49_990_000,
        4.7,
        9.0
      ),
      makeFullLaptop(
        'dell-xps-14-oled',
        'Dell XPS 14 OLED',
        'Dell',
        45_990_000,
        4.5,
        8.6
      ),
    ];
    const slimCandidates = fullCandidates.map(withCompareCandidateDto);

    for (let i = 0; i < fullCandidates.length; i += 1) {
      const fullScore = scoreMasterProductForLeaderboard(
        fullCandidates[i]!,
        'combined'
      );
      const slimScore = scoreMasterProductForLeaderboard(
        slimCandidates[i]!,
        'combined'
      );
      assert.equal(slimScore.combinedScore5, fullScore.combinedScore5);
      assert.equal(slimScore.userScore5, fullScore.userScore5);
      assert.equal(slimScore.expertScore10, fullScore.expertScore10);
      assert.equal(slimScore.thumbnail, fullScore.thumbnail);
      assert.equal(slimScore.productHref, fullScore.productHref);
      assert.deepEqual(slimScore.criteria, fullScore.criteria);
      assert.deepEqual(slimScore.categoryCriteria, fullScore.categoryCriteria);
      assert.ok(
        (slimScore.criteria.performance ?? 0) > 0 &&
          (slimScore.criteria.battery ?? 0) > 0 &&
          (slimScore.criteria.screen ?? 0) > 0,
        'community and expert criteria scores must be exercised on slim DTO'
      );
    }

    const fullRanked = rankMasterProductsForLeaderboard(fullCandidates, {
      category: 'laptops',
      criterion: 'combined',
    });
    const slimRanked = rankMasterProductsForLeaderboard(slimCandidates, {
      category: 'laptops',
      criterion: 'combined',
    });
    assert.deepEqual(
      slimRanked.map((r) => [r.slug, r.rank, r.combinedScore5]),
      fullRanked.map((r) => [r.slug, r.rank, r.combinedScore5])
    );

    const fullBattles = buildPopular1v1BattlesForCategory(
      fullCandidates,
      'laptops',
      5
    );
    const slimBattles = buildPopular1v1BattlesForCategory(
      slimCandidates,
      'laptops',
      5
    );
    assert.deepEqual(
      slimBattles.map((b) => [b.versusSlug, b.scoreDelta5]),
      fullBattles.map((b) => [b.versusSlug, b.scoreDelta5])
    );
  });

  it('omits shared + server-only keys on versus mode and also prunes versus-only keys on hub mode across vi/en (DOS/Rate#4625, #4804)', () => {
    const hubClientSources = [
      'components/compare/CompareWorkspace.tsx',
      'components/compare/CompareHubSsrFacade.tsx',
      'components/compare/UseCaseWeightBar.tsx',
    ].map((rel) => readFileSync(join(webSrcDir, rel), 'utf8'));
    const versusClientSources = [
      ...hubClientSources,
      'components/compare/VersusInteractiveScoreboard.tsx',
      'components/compare/VersusScoreboardSsrFacade.tsx',
      'components/compare/VersusMatchupSwitcher.tsx',
      'lib/versus-verdict.ts',
    ].map((rel) =>
      typeof rel === 'string' && !rel.includes('\n')
        ? readFileSync(join(webSrcDir, rel), 'utf8')
        : rel
    );

    // Static scan: zero pruned key may be read by any client component on its route.
    for (const key of COMPARE_SERVER_ONLY_KEYS) {
      const re = new RegExp(`['"\`]${key}['"\`]`);
      for (const src of versusClientSources) {
        assert.equal(
          re.test(src),
          false,
          `COMPARE_SERVER_ONLY_KEYS contains ${key} which is referenced by a compare client component`
        );
      }
    }
    for (const key of COMPARE_VERSUS_ONLY_KEYS) {
      const re = new RegExp(`['"\`]${key}['"\`]`);
      for (const src of hubClientSources) {
        assert.equal(
          re.test(src),
          false,
          `COMPARE_VERSUS_ONLY_KEYS contains ${key} which is referenced by a /compare hub component`
        );
      }
    }

    for (const locale of ['vi', 'en'] as const) {
      const fullLocaleMessages = RAW_MESSAGES[locale];
      const sharedMsgs = pickClientMessages(fullLocaleMessages, 'shared');
      const legacyCompareMsgs = pickClientMessages(
        fullLocaleMessages,
        'compare'
      );
      const legacyCompareNs = legacyCompareMsgs.compare as Record<
        string,
        unknown
      >;
      const versusDelta = pickCompareClientMessages(fullLocaleMessages);
      const hubDelta = pickCompareClientMessages(fullLocaleMessages, {
        mode: 'hub',
      });

      for (const [modeName, delta] of [
        ['versus', versusDelta],
        ['hub', hubDelta],
      ] as const) {
        for (const sharedNs of [
          'rate',
          'errors',
          'watchlist',
          'deals',
          'starRating',
        ]) {
          assert.equal(
            Object.hasOwn(delta, sharedNs),
            false,
            `pickCompareClientMessages(${modeName}) must omit shared "${sharedNs}" namespace (${locale})`
          );
        }

        const deltaCompare = delta.compare as Record<string, unknown>;
        assert.ok(deltaCompare && Object.keys(deltaCompare).length > 50);
        for (const key of Object.keys(deltaCompare)) {
          assert.equal(
            key.startsWith('tray') || key.startsWith('quickToggle'),
            false,
            `pickCompareClientMessages(${modeName}) must omit shared compare.${key} (${locale})`
          );
          assert.equal(
            COMPARE_SERVER_ONLY_KEYS.has(key),
            false,
            `pickCompareClientMessages(${modeName}) must omit server-only compare.${key} (${locale})`
          );
          if (modeName === 'hub') {
            assert.equal(
              COMPARE_VERSUS_ONLY_KEYS.has(key),
              false,
              `pickCompareClientMessages(hub) must omit versus-only compare.${key} (${locale})`
            );
          }
        }

        const merged = mergeCompareMessages(sharedMsgs, delta);
        const mergedCompare = merged.compare as Record<string, unknown>;
        const omittedSet =
          modeName === 'hub'
            ? new Set([
                ...COMPARE_SERVER_ONLY_KEYS,
                ...COMPARE_VERSUS_ONLY_KEYS,
              ])
            : COMPARE_SERVER_ONLY_KEYS;
        for (const [k, v] of Object.entries(legacyCompareNs)) {
          if (omittedSet.has(k)) {
            assert.equal(
              Object.hasOwn(mergedCompare, k),
              false,
              `${locale}/${modeName}: omitted compare.${k} must stay off client`
            );
          } else {
            assert.deepEqual(
              mergedCompare[k],
              v,
              `${locale}/${modeName}: active client key compare.${k} must match legacy`
            );
          }
        }
      }

      const legacyBytes = Buffer.byteLength(
        JSON.stringify(legacyCompareMsgs),
        'utf8'
      );
      const versusBytes = Buffer.byteLength(
        JSON.stringify(versusDelta),
        'utf8'
      );
      const hubBytes = Buffer.byteLength(JSON.stringify(hubDelta), 'utf8');
      assert.ok(
        legacyBytes - versusBytes >= (locale === 'vi' ? 8_000 : 7_500),
        `CompareMessages versus delta (${versusBytes}B) must save >= ${locale === 'vi' ? '8' : '7.5'} KB vs legacy (${legacyBytes}B) (${locale})`
      );
      // Threshold reflects pruning unused price60dStable/radarRowTitle (#7063).
      assert.ok(
        versusBytes - hubBytes >= (locale === 'vi' ? 3_400 : 3_000),
        `CompareMessages hub delta (${hubBytes}B) must save >= ${locale === 'vi' ? '3.4' : '3.0'} KB vs versus delta (${versusBytes}B) (${locale})`
      );
    }
  });

  it('enforces category-scoped candidate fetch, slim DTO, delta CompareMessages, and ASCII hyphen hygiene on compare routes', () => {
    const versusPageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/compare/[versus]/page.tsx'),
      'utf8'
    );
    const comparePageSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/compare/page.tsx'),
      'utf8'
    );
    const dtoSrc = readFileSync(
      join(webSrcDir, 'lib/compare-candidate-dto.ts'),
      'utf8'
    );
    const compareMessagesSrc = readFileSync(
      join(webSrcDir, 'components/compare/CompareMessages.tsx'),
      'utf8'
    );
    const compareMessagesProviderSrc = readFileSync(
      join(webSrcDir, 'components/compare/CompareMessagesProvider.tsx'),
      'utf8'
    );

    assert.doesNotMatch(
      versusPageSrc,
      /categorySlug:\s*['"]all['"]/,
      'compare/[versus]/page.tsx must not fetch categorySlug: "all"'
    );
    assert.match(
      versusPageSrc,
      /categorySlug:\s*catSlug/,
      'compare/[versus]/page.tsx must scope candidate fetch to categorySlug: catSlug'
    );
    assert.match(
      versusPageSrc,
      /withCompareCandidateDto\(/,
      'compare/[versus]/page.tsx must project candidates through withCompareCandidateDto'
    );
    assert.match(
      versusPageSrc,
      /<CompareMessages>/,
      'compare/[versus]/page.tsx must wrap content in delta <CompareMessages>'
    );
    assert.doesNotMatch(
      versusPageSrc,
      /<ClientMessages\b/,
      'compare/[versus]/page.tsx must not use duplicating <ClientMessages>'
    );

    assert.match(
      comparePageSrc,
      /withCompareCandidateDto\(/,
      'compare/page.tsx must project candidates through withCompareCandidateDto'
    );
    assert.match(
      comparePageSrc,
      /<CompareMessages\s+mode="hub">/,
      'compare/page.tsx must wrap content in hub-scoped delta <CompareMessages mode="hub">'
    );
    assert.doesNotMatch(
      comparePageSrc,
      /<ClientMessages\b/,
      'compare/page.tsx must not use duplicating <ClientMessages>'
    );

    for (const [label, src] of [
      ['compare/[versus]/page.tsx', versusPageSrc],
      ['compare/page.tsx', comparePageSrc],
      ['compare-candidate-dto.ts', dtoSrc],
      ['CompareMessages.tsx', compareMessagesSrc],
      ['CompareMessagesProvider.tsx', compareMessagesProviderSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });

  it('navigates to /compare?category=<slug> without empty=1 when switching category from a category-scoped versus page', () => {
    const laptopCandidates = [
      withCompareCandidateDto(
        makeFullLaptop(
          'macbook-pro-14-m4-pro',
          'MacBook Pro 14 M4 Pro',
          'Apple',
          54_990_000,
          4.8,
          9.2
        )
      ),
      withCompareCandidateDto(
        makeFullLaptop(
          'asus-rog-zephyrus-g14',
          'ASUS ROG Zephyrus G14',
          'ASUS',
          49_990_000,
          4.7,
          9.0
        )
      ),
    ];

    const smartphoneDefaults = pickCompareCategoryDefaults(
      laptopCandidates,
      'smartphones',
      null,
      3
    );
    assert.equal(smartphoneDefaults.length, 0);
    assert.equal(
      resolveVersusCategorySwitchHref(
        'versus',
        'smartphones',
        smartphoneDefaults.length
      ),
      '/compare?category=smartphones'
    );

    const laptopDefaults = pickCompareCategoryDefaults(
      laptopCandidates,
      'laptops',
      null,
      3
    );
    assert.equal(laptopDefaults.length, 2);
    assert.equal(
      resolveVersusCategorySwitchHref(
        'versus',
        'laptops',
        laptopDefaults.length
      ),
      null
    );
    assert.equal(
      resolveVersusCategorySwitchHref('compare', 'smartphones', 0),
      null
    );

    const workspaceSrc = readFileSync(
      join(webSrcDir, 'components/compare/CompareWorkspace.tsx'),
      'utf8'
    );
    assert.match(
      workspaceSrc,
      /const versusCategoryHref = resolveVersusCategorySwitchHref\(\s*layout,\s*nextCat,\s*nextDefaults\.length\s*\);\s*if \(versusCategoryHref\) \{\s*router\.push\(versusCategoryHref\);\s*return;\s*\}/,
      'handleSwitchCategoryTab must navigate to /compare?category=<slug> without calling syncSelection when versus candidates lack the target category'
    );

    const savedSmartphone = withCompareCandidateDto(
      makeFullLaptop(
        'iphone-16-pro-max',
        'iPhone 16 Pro Max',
        'Apple',
        32_990_000,
        4.8,
        9.2,
        {
          category_id: 'cat-smartphones',
          metadata: { category_slug: 'smartphones' },
        }
      )
    );
    const mixedHubCandidates = [savedSmartphone, ...laptopCandidates];
    const savedTray = [
      {
        slug: savedSmartphone.slug,
        name: savedSmartphone.name,
        brand: savedSmartphone.brand,
        thumbnail: savedSmartphone.thumbnail ?? '',
        min_price: savedSmartphone.min_price,
        categorySlug: 'smartphones' as const,
      },
    ];

    // On /compare?category=laptops (hasExplicitCategory = true), a saved
    // smartphones tray must NOT override the requested laptops category.
    assert.equal(
      resolveCompareTrayRestore(savedTray, mixedHubCandidates, null, 'laptops'),
      null,
      'explicit ?category=laptops must skip restoring a saved smartphones tray'
    );

    // On bare /compare (no explicit category), the saved smartphones tray still restores.
    const bareRestore = resolveCompareTrayRestore(
      savedTray,
      mixedHubCandidates,
      null,
      null
    );
    assert.equal(bareRestore?.activeCategory, 'smartphones');
    assert.equal(bareRestore?.slugsCsv, 'iphone-16-pro-max');
  });
});
