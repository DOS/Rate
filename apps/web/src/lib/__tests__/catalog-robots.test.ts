import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { createTranslator } from 'next-intl';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import {
  CATALOG_PAGE_SIZE,
  catalogPaginatedMetadata,
  catalogRobotsMetadata,
  formatCatalogPageLabel,
  formatPaginatedCatalogDescription,
  formatPaginatedCatalogTitle,
  getCleanCatalogPageNumber,
  hasNonIndexableQueryParams,
} from '../catalog-listing';
import { MAX_DESCRIPTION_LENGTH, MAX_TITLE_LENGTH } from '../seo';
import { assertLinearTime } from './timing';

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
  'hospitals-clinics',
  'schools',
] as const;

function extractCatalogPaginatedArg(src: string): string | null {
  const marker = 'catalogPaginatedMetadata({';
  const start = src.indexOf(marker);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start + marker.length - 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start + marker.length - 1, i + 1);
    }
  }
  return null;
}

for (const slug of categorySlugs) {
  const src = fs.readFileSync(path.join(localeDir, slug, 'page.tsx'), 'utf8');
  assert.match(
    src,
    /catalogRobotsMetadata\(/,
    `app/[locale]/${slug}/page.tsx must call catalogRobotsMetadata in generateMetadata`
  );
  assert.match(
    src,
    /catalogPaginatedMetadata\(/,
    `app/[locale]/${slug}/page.tsx must call catalogPaginatedMetadata in generateMetadata`
  );
  const paginatedArg = extractCatalogPaginatedArg(src);
  assert.ok(
    paginatedArg !== null && /\bcanonicalUrl\b/.test(paginatedArg),
    `app/[locale]/${slug}/page.tsx must pass canonicalUrl inside catalogPaginatedMetadata({ ... })`
  );
  assert.match(
    src,
    /openGraph:\s*paginatedMeta\.openGraph/,
    `app/[locale]/${slug}/page.tsx must wire openGraph: paginatedMeta.openGraph`
  );
  assert.match(
    src,
    /twitter:\s*paginatedMeta\.twitter/,
    `app/[locale]/${slug}/page.tsx must wire twitter: paginatedMeta.twitter`
  );
  assert.match(
    src,
    /totalItems:\s*totalModels/,
    `app/[locale]/${slug}/page.tsx must pass totalItems: totalModels to catalogRobotsMetadata`
  );
  assert.match(
    src,
    /\.\.\.\(robots\s*\?\s*\{\s*robots\s*\}\s*:\s*\{\s*\}\)/,
    `app/[locale]/${slug}/page.tsx must wire conditional robots metadata`
  );
}

// 7. Distinct paginated catalog metadata & out-of-range bounds (DOS/Rate#2995).
assert.equal(CATALOG_PAGE_SIZE, 200);
assert.equal(getCleanCatalogPageNumber(undefined), 1);
assert.equal(getCleanCatalogPageNumber({}), 1);
assert.equal(getCleanCatalogPageNumber({ page: '2' }), 2);
assert.equal(getCleanCatalogPageNumber({ page: ' 3 ' }), 3);
assert.equal(getCleanCatalogPageNumber({ page: '2', brand: 'Apple' }), 1);
assert.equal(getCleanCatalogPageNumber({ page: '999' }), 1);

assert.equal(formatCatalogPageLabel(2, 'vi'), 'Trang 2');
assert.equal(formatCatalogPageLabel(2, 'en'), 'Page 2');
assert.equal(formatCatalogPageLabel(2, 'cs'), 'Strana 2');
assert.equal(formatCatalogPageLabel(3, 'unknown'), 'Trang 3');

// Out-of-range clean pagination returns noindex, follow when totalItems is provided.
assert.equal(
  catalogRobotsMetadata({ page: '2' }, ['page'], { totalItems: 201 }),
  undefined
);
assert.equal(
  catalogRobotsMetadata({ page: '3' }, ['page'], { totalItems: 420 }),
  undefined
);
assert.deepEqual(
  catalogRobotsMetadata({ page: '4' }, ['page'], { totalItems: 420 }),
  { index: false, follow: true }
);
assert.deepEqual(
  catalogRobotsMetadata({ page: '2' }, ['page'], { totalItems: 200 }),
  { index: false, follow: true }
);
assert.deepEqual(
  catalogRobotsMetadata({ page: '2' }, ['page'], { totalItems: 0 }),
  { index: false, follow: true }
);
// DOS/Rate#3166: a category with no published item is noindex, follow, and becomes
// indexable by itself as soon as it has one.
assert.deepEqual(
  catalogRobotsMetadata({}, ['page'], { totalItems: 0 }),
  { index: false, follow: true },
  'page 1 with 0 items is noindex'
);
assert.equal(
  catalogRobotsMetadata({}, ['page'], { totalItems: 1 }),
  undefined,
  'page 1 with one item is indexable'
);
assert.deepEqual(
  catalogRobotsMetadata({ page: '1' }, ['page'], { totalItems: 0 }),
  { index: false, follow: true },
  'an explicit page=1 with 0 items is noindex'
);
// An unknown total (no option) never flips a page to noindex.
assert.equal(catalogRobotsMetadata({}, ['page'], {}), undefined);
assert.deepEqual(
  catalogRobotsMetadata({ page: '999' }, ['page'], { totalItems: 420 }),
  { index: false, follow: true }
);

const messagesByLocale = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
} as const;

for (const locale of ['vi', 'en', 'cs'] as const) {
  const translator = createTranslator({
    locale,
    messages: messagesByLocale[locale] as unknown as Record<string, unknown>,
    namespace: 'catalog',
  });

  for (const slug of categorySlugs) {
    const baseCountTitle = translator(
      `meta.${slug}.titleCount` as never,
      { count: 420 } as never
    );
    const baseDefaultTitle = translator(`meta.${slug}.titleDefault` as never);
    const baseDescription = translator(`meta.${slug}.description` as never);

    const p1 = catalogPaginatedMetadata({
      locale,
      baseTitle: baseCountTitle,
      baseDescription,
      rawSearch: {},
      canonicalUrl: `https://rate.vn/${slug}`,
      totalItems: 420,
    });
    assert.equal(p1.page, 1);
    assert.equal(p1.isPaginated, false);
    assert.equal(p1.title, baseCountTitle);
    assert.equal(p1.description, baseDescription);
    assert.equal(p1.robots, undefined);
    assert.equal(p1.openGraph?.title, p1.title);
    assert.equal(p1.openGraph?.description, p1.description);
    assert.equal(p1.openGraph?.url, `https://rate.vn/${slug}`);
    assert.equal(p1.twitter?.card, 'summary_large_image');
    assert.equal(p1.twitter?.site, '@rate_vn');
    assert.equal(p1.twitter?.title, p1.title);
    assert.equal(p1.twitter?.description, p1.description);
    assert.deepEqual(p1.twitter?.images, p1.openGraph?.images);

    for (const pageNum of [2, 500] as const) {
      const expectedLabel = formatCatalogPageLabel(pageNum, locale);
      for (const baseTitle of [baseCountTitle, baseDefaultTitle]) {
        const pN = catalogPaginatedMetadata({
          locale,
          baseTitle,
          baseDescription,
          rawSearch: { page: String(pageNum) },
          canonicalUrl: `https://rate.vn/${slug}?page=${pageNum}`,
          totalItems: 100_000,
        });
        assert.equal(pN.page, pageNum);
        assert.equal(pN.isPaginated, true);
        assert.notEqual(pN.title, baseTitle);
        assert.ok(
          pN.title.length <= MAX_TITLE_LENGTH,
          `${locale} ${slug} page ${pageNum} title exceeds ${MAX_TITLE_LENGTH} chars: ${pN.title}`
        );
        assert.ok(
          pN.title.includes(expectedLabel),
          `${locale} ${slug} page ${pageNum} title must retain "${expectedLabel}": ${pN.title}`
        );
        assert.notEqual(pN.description, baseDescription);
        assert.ok(
          pN.description.length <= MAX_DESCRIPTION_LENGTH,
          `${locale} ${slug} page ${pageNum} description exceeds ${MAX_DESCRIPTION_LENGTH} chars`
        );
        assert.ok(
          pN.description.startsWith(`${expectedLabel}: `),
          `${locale} ${slug} page ${pageNum} description must start with "${expectedLabel}: "`
        );
        assert.equal(pN.openGraph?.title, pN.title);
        assert.equal(pN.openGraph?.description, pN.description);
        assert.equal(
          pN.openGraph?.url,
          `https://rate.vn/${slug}?page=${pageNum}`
        );
        assert.equal(pN.twitter?.card, 'summary_large_image');
        assert.equal(pN.twitter?.site, '@rate_vn');
        assert.equal(pN.twitter?.title, pN.title);
        assert.equal(pN.twitter?.description, pN.description);
        assert.deepEqual(pN.twitter?.images, pN.openGraph?.images);
      }
    }

    // Filtered ?brand=Apple&page=2 keeps noindex, follow and does not paginate title.
    const filteredP2 = catalogPaginatedMetadata({
      locale,
      baseTitle: baseCountTitle,
      baseDescription,
      rawSearch: { brand: 'Apple', page: '2' },
      canonicalUrl: `https://rate.vn/${slug}?page=2`,
      totalItems: 420,
    });
    assert.equal(filteredP2.isPaginated, false);
    assert.equal(filteredP2.title, baseCountTitle);
    assert.deepEqual(filteredP2.robots, { index: false, follow: true });

    // Out-of-range page returns noindex, follow while keeping distinct page title.
    const outOfRange = catalogPaginatedMetadata({
      locale,
      baseTitle: baseCountTitle,
      baseDescription,
      rawSearch: { page: '4' },
      canonicalUrl: `https://rate.vn/${slug}?page=4`,
      totalItems: 420,
    });
    assert.equal(outOfRange.isPaginated, true);
    assert.deepEqual(outOfRange.robots, { index: false, follow: true });
  }
}

// Extreme long title without "| Rate.vn" still fits <= 65 chars without cutting page label.
const extremeTitle = formatPaginatedCatalogTitle(
  'Very Long Category Name That Keeps Going Well Past The Limit',
  12,
  'en'
);
assert.ok(extremeTitle.length <= MAX_TITLE_LENGTH);
assert.ok(extremeTitle.endsWith(' - Page 12'));
assert.equal(
  formatPaginatedCatalogDescription('Short desc.', 2, 'vi'),
  'Trang 2: Short desc.'
);

// 8. Hardening guards: NaN, floats, huge integers, prototype pollution, throwing getters, and ReDoS.
for (const invalidPageNum of [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -1,
  0,
  1,
  2.5,
  1e20,
] as const) {
  assert.equal(
    formatPaginatedCatalogTitle('Smartphones | Rate.vn', invalidPageNum, 'en'),
    'Smartphones | Rate.vn',
    `invalid page ${String(invalidPageNum)} must not alter title`
  );
  assert.equal(
    formatPaginatedCatalogDescription('Compare phones.', invalidPageNum, 'en'),
    'Compare phones.',
    `invalid page ${String(invalidPageNum)} must not alter description`
  );
  if (invalidPageNum < 1 || !Number.isSafeInteger(invalidPageNum)) {
    assert.equal(formatCatalogPageLabel(invalidPageNum, 'en'), '');
  }
}

const hugeSafeTitle = formatPaginatedCatalogTitle(
  'Smartphones (420 models) | Rate.vn',
  Number.MAX_SAFE_INTEGER,
  'cs'
);
assert.ok(hugeSafeTitle.length <= MAX_TITLE_LENGTH);
assert.ok(hugeSafeTitle.includes(`Strana ${Number.MAX_SAFE_INTEGER}`));

// Prototype pollution (Object.prototype.page) and inherited properties must be ignored.
Object.defineProperty(Object.prototype, 'page', {
  value: '2',
  configurable: true,
  writable: true,
});
try {
  assert.equal(getCleanCatalogPageNumber({}), 1);
  assert.deepEqual(catalogRobotsMetadata({}, ['page'], { totalItems: 0 }), {
    index: false,
    follow: true,
  });
  const protoPollutedMeta = catalogPaginatedMetadata({
    locale: 'vi',
    baseTitle: 'Smartphones | Rate.vn',
    baseDescription: 'Desc',
    rawSearch: {},
    totalItems: 0,
  });
  assert.equal(protoPollutedMeta.page, 1);
  assert.equal(protoPollutedMeta.isPaginated, false);
  // Empty category: noindex comes from the 0 total, never from the polluted page.
  assert.deepEqual(protoPollutedMeta.robots, { index: false, follow: true });
} finally {
  delete (Object.prototype as Record<string, unknown>).page;
}

const inheritedSearch = Object.create({ page: '2', brand: 'Apple' }) as Record<
  string,
  string
>;
assert.equal(hasNonIndexableQueryParams(inheritedSearch), false);
assert.equal(getCleanCatalogPageNumber(inheritedSearch), 1);

const inheritedOptions = Object.create({ totalItems: 100 });
assert.equal(
  catalogRobotsMetadata({ page: '2' }, ['page'], inheritedOptions),
  undefined
);

// Throwing getters on rawSearch, array elements, allowedKeys, and options never throw.
const throwingSearch: Record<string, string | string[] | undefined> = {};
Object.defineProperty(throwingSearch, 'page', {
  enumerable: true,
  get() {
    throw new Error('boom-page');
  },
});
assert.equal(hasNonIndexableQueryParams(throwingSearch), false);
assert.equal(getCleanCatalogPageNumber(throwingSearch), 1);

const throwingArray: string[] = ['2'];
Object.defineProperty(throwingArray, 1, {
  enumerable: true,
  get() {
    throw new Error('boom-array-index');
  },
});
assert.equal(hasNonIndexableQueryParams({ page: throwingArray }), true);
assert.equal(getCleanCatalogPageNumber({ page: throwingArray }), 1);

const throwingOptions = {} as { totalItems?: number; pageSize?: number };
Object.defineProperty(throwingOptions, 'totalItems', {
  enumerable: true,
  get() {
    throw new Error('boom-totalItems');
  },
});
assert.equal(
  catalogRobotsMetadata({ page: '2' }, ['page'], throwingOptions),
  undefined
);
assert.equal(hasNonIndexableQueryParams({ page: '2' }, 123 as never), true);
assert.deepEqual(catalogPaginatedMetadata(null as never), {
  page: 1,
  isPaginated: false,
  title: '',
  description: '',
});
const blankCanonicalMeta = catalogPaginatedMetadata({
  locale: 'en',
  baseTitle: '   ',
  baseDescription: '   ',
  rawSearch: {},
  canonicalUrl: '   ',
});
assert.equal(blankCanonicalMeta.openGraph, undefined);
assert.equal(blankCanonicalMeta.twitter, undefined);
const blankSocialMeta = catalogPaginatedMetadata({
  locale: 'en',
  baseTitle: '   ',
  baseDescription: '   ',
  rawSearch: {},
  canonicalUrl: 'https://rate.vn/smartphones',
});
assert.equal(blankSocialMeta.openGraph?.url, 'https://rate.vn/smartphones');
assert.equal('title' in (blankSocialMeta.openGraph ?? {}), false);
assert.equal('description' in (blankSocialMeta.openGraph ?? {}), false);
assert.equal('title' in (blankSocialMeta.twitter ?? {}), false);
assert.equal('description' in (blankSocialMeta.twitter ?? {}), false);

// Linear-growth ReDoS check (DOS/Rate#3117) for title/description/search helpers on 50k spaces.
const adversarialCatalogInputs: Array<(spaces: string) => string> = [
  (spaces) => spaces,
  (spaces) => `Category${spaces}| Rate.vn`,
  (spaces) => `Category${spaces}(420 items)${spaces}| Rate.vn`,
  (spaces) => `(${spaces}`,
];
for (const [i, makeInput] of adversarialCatalogInputs.entries()) {
  assertLinearTime(
    `catalog helpers on adversarial input ${i}`,
    (count) => {
      const adversarialInput = makeInput(' '.repeat(count));
      return () => {
        const t = formatPaginatedCatalogTitle(adversarialInput, 2, 'en');
        assert.ok(t.length <= MAX_TITLE_LENGTH);
        const d = formatPaginatedCatalogDescription(adversarialInput, 2, 'cs');
        assert.ok(d.length <= MAX_DESCRIPTION_LENGTH);
        hasNonIndexableQueryParams({ page: adversarialInput });
        getCleanCatalogPageNumber({ page: adversarialInput });
      };
    },
    50_000
  );
}

async function runCategoryGenerateMetadataSuite() {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  const origCssExt = extMap?.['.css'];
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = { bar: 'bar' };
    };
  }
  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;
  let mockTotal = 420;
  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === 'next-intl/server') {
      return {
        setRequestLocale: () => {},
        getTranslations: async (opts?: {
          locale?: string;
          namespace?: string;
        }) => {
          const loc: 'vi' | 'en' | 'cs' =
            opts?.locale === 'en' || opts?.locale === 'cs' ? opts.locale : 'vi';
          return createTranslator({
            locale: loc,
            messages: messagesByLocale[loc] as unknown as Record<
              string,
              unknown
            >,
            namespace: opts?.namespace,
          });
        },
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedCategoryDirectoryFacets: async () => ({
          totalUnfiltered: mockTotal,
          categories: [],
          brands: [],
        }),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const [
      { generateMetadata: smartphonesMeta },
      { generateMetadata: laptopsMeta },
    ] = await Promise.all([
      import('../../app/[locale]/smartphones/page'),
      import('../../app/[locale]/laptops/page'),
    ]);

    const p1 = await smartphonesMeta({
      params: Promise.resolve({ locale: 'vi' }),
      searchParams: Promise.resolve({}),
    });
    const p2 = await smartphonesMeta({
      params: Promise.resolve({ locale: 'vi' }),
      searchParams: Promise.resolve({ page: '2' }),
    });
    const pOutOfRange = await smartphonesMeta({
      params: Promise.resolve({ locale: 'en' }),
      searchParams: Promise.resolve({ page: '4' }),
    });
    const pFiltered = await laptopsMeta({
      params: Promise.resolve({ locale: 'cs' }),
      searchParams: Promise.resolve({ brand: 'Apple', page: '2' }),
    });
    mockTotal = 0;
    const pEmptyPage2 = await laptopsMeta({
      params: Promise.resolve({ locale: 'en' }),
      searchParams: Promise.resolve({ page: '2' }),
    });

    assert.notEqual(p1.title, p2.title);
    assert.notEqual(p1.description, p2.description);
    assert.equal(
      (p1.twitter as Record<string, unknown> | undefined)?.card,
      'summary_large_image'
    );
    assert.equal(
      (p1.twitter as Record<string, unknown> | undefined)?.title,
      p1.title
    );
    assert.equal(
      (p1.twitter as Record<string, unknown> | undefined)?.description,
      p1.description
    );
    assert.deepEqual(
      (p1.twitter as Record<string, unknown> | undefined)?.images,
      (p1.openGraph as Record<string, unknown> | undefined)?.images
    );
    assert.equal(
      (p2.twitter as Record<string, unknown> | undefined)?.card,
      'summary_large_image'
    );
    assert.equal(
      (p2.twitter as Record<string, unknown> | undefined)?.title,
      p2.title
    );
    assert.equal(
      (p2.twitter as Record<string, unknown> | undefined)?.description,
      p2.description
    );
    assert.deepEqual(
      (p2.twitter as Record<string, unknown> | undefined)?.images,
      (p2.openGraph as Record<string, unknown> | undefined)?.images
    );
    assert.ok(String(p2.title).includes('Trang 2'));
    assert.ok(String(p2.description).startsWith('Trang 2: '));
    assert.equal(
      p2.alternates?.canonical,
      'https://rate.vn/smartphones?page=2'
    );
    assert.equal(p2.robots, undefined);

    assert.ok(String(pOutOfRange.title).includes('Page 4'));
    assert.deepEqual(pOutOfRange.robots, { index: false, follow: true });

    assert.deepEqual(pFiltered.robots, { index: false, follow: true });
    assert.equal(String(pFiltered.title).includes('Strana 2'), false);

    assert.deepEqual(pEmptyPage2.robots, { index: false, follow: true });
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
    if (extMap && origCssExt === undefined) {
      delete extMap['.css'];
    }
  }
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

void runCategoryGenerateMetadataSuite()
  .then(() => {
    console.warn('✅ Catalogue faceted robots & metadata guard suite passed');
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
