import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTranslator } from 'next-intl';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { getCategoryFilterSchema } from '../category-filters';
import {
  resolveSidebarBrandHeaderKey,
  resolveSidebarKeywordHeaderKey,
} from '../sidebar-copy';

function main() {
  console.warn('🧪 Sidebar & multi-category copy suite');

  const computeSlugs = [
    'smartphones',
    'tablets',
    'laptops',
    'smartwatches',
    'earbuds',
  ];
  for (const slug of computeSlugs) {
    assert.equal(
      resolveSidebarKeywordHeaderKey(slug),
      'sidebar.keywordChipsetHeader',
      `${slug} should use keywordChipsetHeader`
    );
  }

  assert.equal(
    resolveSidebarKeywordHeaderKey('  SmartPhones\u0000 '),
    'sidebar.keywordChipsetHeader'
  );

  const nonChipsetSlugs = [
    'tvs',
    'air-conditioners',
    'refrigerators',
    'washing-machines',
    'air-purifiers',
    'vps-hosting',
    'bank-savings',
    'internet-telecom',
    'cosmetics',
    'supplements',
    'mother-baby',
    'restaurants',
    'cafes',
    'hotels',
    'homestays',
    'dental-clinics',
    'gyms-fitness',
    'spas-aesthetics',
    'english-centers',
    'credit-cards',
    'monitors',
    'cameras',
    '',
    null,
    undefined,
  ];
  for (const slug of nonChipsetSlugs) {
    assert.equal(
      resolveSidebarKeywordHeaderKey(slug),
      'sidebar.keywordHeader',
      `${String(slug)} should use generic keywordHeader`
    );
  }

  assert.equal(
    resolveSidebarBrandHeaderKey('tech_electronics'),
    'sidebar.brandHeader'
  );
  assert.equal(
    resolveSidebarBrandHeaderKey('services'),
    'sidebar.providerHeader'
  );
  assert.equal(
    resolveSidebarBrandHeaderKey('retail'),
    'sidebar.retailBrandHeader'
  );
  assert.equal(
    resolveSidebarBrandHeaderKey('places'),
    'sidebar.placeBrandHeader'
  );
  assert.equal(
    resolveSidebarBrandHeaderKey('constructor'),
    'sidebar.brandHeader'
  );
  assert.equal(resolveSidebarBrandHeaderKey(null), 'sidebar.brandHeader');

  const translators = {
    vi: createTranslator({
      locale: 'vi',
      messages: viMessages,
      namespace: 'catalog',
    }),
    en: createTranslator({
      locale: 'en',
      messages: enMessages,
      namespace: 'catalog',
    }),
    cs: createTranslator({
      locale: 'cs',
      messages: csMessages,
      namespace: 'catalog',
    }),
  } as const;

  // Verify category -> directory -> localized header across locales
  assert.equal(
    translators.vi(resolveSidebarKeywordHeaderKey('smartphones') as never),
    'Từ khóa & chipset'
  );
  assert.equal(
    translators.vi(resolveSidebarKeywordHeaderKey('tvs') as never),
    'Từ khóa tìm kiếm'
  );
  assert.equal(
    translators.en(resolveSidebarKeywordHeaderKey('vps-hosting') as never),
    'Search keyword'
  );
  assert.equal(
    translators.cs(resolveSidebarKeywordHeaderKey('restaurants') as never),
    'Hledané slovo'
  );

  assert.equal(
    translators.vi(
      resolveSidebarBrandHeaderKey(
        getCategoryFilterSchema('smartphones').directorySlug
      ) as never
    ),
    'Hãng sản xuất'
  );
  assert.equal(
    translators.vi(
      resolveSidebarBrandHeaderKey(
        getCategoryFilterSchema('vps-hosting').directorySlug
      ) as never
    ),
    'Nhà cung cấp'
  );
  assert.equal(
    translators.en(
      resolveSidebarBrandHeaderKey(
        getCategoryFilterSchema('bank-savings').directorySlug
      ) as never
    ),
    'Provider'
  );
  assert.equal(
    translators.cs(
      resolveSidebarBrandHeaderKey(
        getCategoryFilterSchema('credit-cards').directorySlug
      ) as never
    ),
    'Poskytovatel'
  );
  assert.equal(
    translators.vi(
      resolveSidebarBrandHeaderKey(
        getCategoryFilterSchema('cosmetics').directorySlug
      ) as never
    ),
    'Thương hiệu'
  );
  assert.equal(
    translators.en(
      resolveSidebarBrandHeaderKey(
        getCategoryFilterSchema('supplements').directorySlug
      ) as never
    ),
    'Brand'
  );
  assert.equal(
    translators.cs(
      resolveSidebarBrandHeaderKey(
        getCategoryFilterSchema('mother-baby').directorySlug
      ) as never
    ),
    'Značka'
  );
  assert.equal(
    translators.vi(
      resolveSidebarBrandHeaderKey(
        getCategoryFilterSchema('hotels').directorySlug
      ) as never
    ),
    'Thương hiệu / Chuỗi'
  );
  assert.equal(
    translators.en(
      resolveSidebarBrandHeaderKey(
        getCategoryFilterSchema('restaurants').directorySlug
      ) as never
    ),
    'Brand / Chain'
  );
  assert.equal(
    translators.cs(
      resolveSidebarBrandHeaderKey(
        getCategoryFilterSchema('dental-clinics').directorySlug
      ) as never
    ),
    'Značka / Řetězec'
  );

  assert.equal(translators.vi('sidebar.categoryHeader'), 'Danh mục ngành hàng');
  assert.equal(translators.en('sidebar.categoryHeader'), 'Category');
  assert.equal(translators.cs('sidebar.categoryHeader'), 'Kategorie');

  // Verify ListSidebarOne delegates both headings to the helper
  const sidebarSrc = readFileSync(
    join(__dirname, '../../app/[locale]/components/list-sidebar-one.tsx'),
    'utf8'
  );
  assert.ok(
    sidebarSrc.includes('resolveSidebarKeywordHeaderKey(categorySlug)')
  );
  assert.ok(
    sidebarSrc.includes('resolveSidebarBrandHeaderKey(schema.directorySlug)')
  );

  // Verify category-neutral homepage, compare, catalog, heroSearch, leaderboard, deals copy
  for (const [locale, msg] of [
    ['vi', viMessages],
    ['en', enMessages],
    ['cs', csMessages],
  ] as const) {
    assert.ok(msg.rate.home.catBadge.length > 0, `${locale} catBadge`);
    assert.ok(
      msg.compare.breadcrumbCatalog.length > 0,
      `${locale} breadcrumbCatalog`
    );
    assert.ok(
      msg.heroSearch.searchPlaceholder.includes('iPhone 16'),
      `${locale} heroSearch.searchPlaceholder retains iPhone 16 for E2E`
    );
    assert.ok(
      msg.heroSearch.searchPlaceholder.includes('VPS'),
      `${locale} heroSearch.searchPlaceholder includes multi-vertical example`
    );
  }
  assert.equal(viMessages.rate.home.catBadge, 'Danh mục ngành hàng');
  assert.equal(viMessages.compare.breadcrumbCatalog, 'Danh mục ngành hàng');
  assert.equal(viMessages.catalog.page.searchLabel, 'Từ khóa');

  console.warn('✅ Sidebar & multi-category copy suite passed');
}

main();
