import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  catalogRobotsMetadata,
  hasNonIndexableQueryParams,
} from '../catalog-listing';

console.warn('🧪 Catalogue faceted robots & metadata guard suite');

// 1. Clean or empty query parameters remain indexable.
assert.equal(hasNonIndexableQueryParams(undefined), false);
assert.equal(catalogRobotsMetadata(undefined), undefined);
assert.equal(hasNonIndexableQueryParams({}), false);
assert.equal(catalogRobotsMetadata({}), undefined);
assert.equal(hasNonIndexableQueryParams({ q: '' }), false);
assert.equal(hasNonIndexableQueryParams({ q: '   ', sort: '' }), false);
assert.equal(hasNonIndexableQueryParams({ brands: ['', '  '] }), false);
assert.equal(hasNonIndexableQueryParams({ page: '' }), false);

// 2. Valid paginated catalog pages (?page=2..500) remain indexable.
for (const validPage of ['2', '3', '10', '500', ' 2 ']) {
  assert.equal(
    hasNonIndexableQueryParams({ page: validPage }),
    false,
    `?page=${validPage} should remain indexable`
  );
  assert.equal(catalogRobotsMetadata({ page: validPage }), undefined);
}
assert.equal(
  hasNonIndexableQueryParams({ page: '2', q: '', sort: ' ' }),
  false,
  'empty non-allowed params alongside ?page=2 must not trigger noindex'
);

// 3. Duplicate or out-of-range page params trigger noindex, follow.
for (const invalidPage of ['1', '0', '-1', '501', 'abc', '2.5', '02']) {
  assert.equal(
    hasNonIndexableQueryParams({ page: invalidPage }),
    true,
    `?page=${invalidPage} must trigger noindex`
  );
  assert.deepEqual(catalogRobotsMetadata({ page: invalidPage }), {
    index: false,
    follow: true,
  });
}
assert.equal(
  hasNonIndexableQueryParams({ page: ['2', '3'] }),
  true,
  'multi-value ?page=2&page=3 must trigger noindex'
);
assert.deepEqual(
  catalogRobotsMetadata({ page: ['', '2'] }),
  { index: false, follow: true },
  'multi-value ?page=&page=2 must trigger noindex consistently with getSingleParam'
);

// 4. Faceted, search, sort, location, relation, and compare query params trigger noindex, follow.
for (const query of [
  { q: 'iphone' },
  { sort: 'price_asc' },
  { brands: 'Apple' },
  { brands: ['Apple', 'Samsung'] },
  { price: '10-20' },
  { minPrice: '5000000' },
  { tier: 'flagship' },
  { platform: 'shopee' },
  { province: 'ha-noi' },
  { rel_bank: 'vietcombank' },
  { slugs: 'iphone-16,galaxy-s25' },
  { page: '2', sort: 'rating_desc' },
] as Record<string, string | string[] | undefined>[]) {
  assert.equal(
    hasNonIndexableQueryParams(query),
    true,
    `${JSON.stringify(query)} must trigger noindex`
  );
  assert.deepEqual(catalogRobotsMetadata(query), {
    index: false,
    follow: true,
  });
}

// 5. Compare and Deals routes pass allowedKeys=[] so any non-empty param (including ?page=2) gets noindex, follow.
assert.equal(catalogRobotsMetadata({}, []), undefined);
assert.equal(
  catalogRobotsMetadata({ slugs: '', category: ' ' }, []),
  undefined
);
for (const nonCanonicalQuery of [
  { slugs: 'iphone-16,galaxy-s25' },
  { category: 'laptops' },
  { page: '2' },
] as const) {
  assert.deepEqual(
    catalogRobotsMetadata(nonCanonicalQuery, []),
    { index: false, follow: true },
    `/compare and /deals with ${JSON.stringify(nonCanonicalQuery)} must be noindex, follow`
  );
}

// 6. Repo-structure guard: all 36 category pages, deals, and compare wire catalogRobotsMetadata.
const localeDir = path.resolve(import.meta.dirname, '../../app/[locale]');
const categorySlugs = [
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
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
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
] as const;

for (const slug of categorySlugs) {
  const src = fs.readFileSync(path.join(localeDir, slug, 'page.tsx'), 'utf8');
  assert.match(
    src,
    /catalogRobotsMetadata\(/,
    `app/[locale]/${slug}/page.tsx must call catalogRobotsMetadata in generateMetadata`
  );
  assert.match(
    src,
    /\.\.\.\(robots\s*\?\s*\{\s*robots\s*\}\s*:\s*\{\s*\}\)/,
    `app/[locale]/${slug}/page.tsx must wire conditional robots metadata`
  );
}

const dealsSrc = fs.readFileSync(
  path.join(localeDir, 'deals', 'page.tsx'),
  'utf8'
);
assert.match(
  dealsSrc,
  /export async function generateMetadata\(\{\s*params,\s*searchParams,?\s*\}/,
  'deals/page.tsx generateMetadata must accept searchParams'
);
assert.match(
  dealsSrc,
  /catalogRobotsMetadata\(resolvedSearch,\s*\[\]\)/,
  'deals/page.tsx must call catalogRobotsMetadata(resolvedSearch, [])'
);
assert.match(
  dealsSrc,
  /\.\.\.\(robots\s*\?\s*\{\s*robots\s*\}\s*:\s*\{\s*\}\)/,
  'deals/page.tsx must wire conditional robots metadata'
);

const compareSrc = fs.readFileSync(
  path.join(localeDir, 'compare', 'page.tsx'),
  'utf8'
);
assert.match(
  compareSrc,
  /catalogRobotsMetadata\(query,\s*\[\]\)/,
  'compare/page.tsx must call catalogRobotsMetadata(query, [])'
);
const compareRobotsMatches = compareSrc.match(
  /\.\.\.\(robots\s*\?\s*\{\s*robots\s*\}\s*:\s*\{\s*\}\)/g
);
assert.equal(
  compareRobotsMatches?.length,
  2,
  'compare/page.tsx must wire robots on both metadata return paths'
);

console.warn('✅ Catalogue faceted robots & metadata guard suite passed');
