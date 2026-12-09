import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveEntityMetaDescription,
  type EntityMetaDescriptionOptions,
  type MetaDescriptionTranslator,
} from '../entity-meta-description';

/**
 * DOS/Rate#3473: a product or brand page with 0 reviews never carries a meta or og description
 * that promises reviews (honest-data rule). The `*NoReviews` copy replaces the review-promise
 * copy for 0 reviews, in vi, en and cs; the page picks it from `authentic_review_count`.
 */
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..'
);
const REVIEW_WORDS = /đánh giá|review|recenz|hodnocen|rating/i;
const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['metaDesc', 'metaDescNoReviews'],
  ['metaDescNoStock', 'metaDescNoStockNoReviews'],
  ['metaDescOrganization', 'metaDescOrganizationNoReviews'],
  ['ogDescOrganization', 'ogDescOrganizationNoReviews'],
];

for (const locale of ['vi', 'en', 'cs']) {
  const messages = JSON.parse(
    readFileSync(path.join(root, 'locales', `${locale}.json`), 'utf8')
  ) as {
    productDetail: Record<string, string>;
  };
  const copy = messages.productDetail;
  for (const [withReviews, noReviews] of PAIRS) {
    assert.equal(
      typeof copy[withReviews],
      'string',
      `${locale}.${withReviews}`
    );
    const neutral = copy[noReviews];
    assert.equal(typeof neutral, 'string', `${locale}.${noReviews} is missing`);
    assert.ok(
      !REVIEW_WORDS.test(neutral!),
      `${locale}.${noReviews} promises reviews: ${neutral}`
    );
    assert.ok(
      !/[–—]/.test(neutral!),
      `${locale}.${noReviews} has an em or en dash`
    );
    // The same placeholders as the copy it replaces, so the page passes one parameter set.
    const placeholders = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const name of placeholders(neutral!)) {
      assert.ok(
        placeholders(copy[withReviews]!).includes(name),
        `${locale}.${noReviews} uses {${name}} that ${withReviews} does not`
      );
    }
  }
  // The review copy itself still exists for pages that have reviews.
  assert.ok(
    REVIEW_WORDS.test(copy.metaDescOrganization!),
    `${locale}: reviews copy stays`
  );
}

// The helper the page calls, run against the real locale copy: every branch picks the review
// copy with reviews and the neutral copy without, in every locale.
for (const locale of ['vi', 'en', 'cs']) {
  const copy = (
    JSON.parse(
      readFileSync(path.join(root, 'locales', `${locale}.json`), 'utf8')
    ) as { productDetail: Record<string, string> }
  ).productDetail;
  const t: MetaDescriptionTranslator = (key, values) =>
    copy[key]!.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
  const base = { name: 'Daikin X', brand: 'Daikin', merchantCount: 3 };
  const cases: ReadonlyArray<
    readonly [string, Partial<EntityMetaDescriptionOptions>, string, string]
  > = [
    [
      'priced product',
      { isOrganization: false, hasPrice: true },
      'metaDesc',
      'metaDescNoReviews',
    ],
    [
      'product with no stock',
      { isOrganization: false, hasPrice: false },
      'metaDescNoStock',
      'metaDescNoStockNoReviews',
    ],
    [
      'organization',
      { isOrganization: true, hasPrice: true },
      'metaDescOrganization',
      'metaDescOrganizationNoReviews',
    ],
  ];
  for (const [label, options, withKey, withoutKey] of cases) {
    const full = { ...base, ...options } as EntityMetaDescriptionOptions;
    const reviewed = resolveEntityMetaDescription(t, {
      ...full,
      hasReviews: true,
    });
    const empty = resolveEntityMetaDescription(t, {
      ...full,
      hasReviews: false,
    });
    assert.equal(
      reviewed,
      t(withKey as never, base),
      `${locale} ${label} with reviews`
    );
    assert.equal(
      empty,
      t(withoutKey as never, base),
      `${locale} ${label} with 0 reviews`
    );
    assert.ok(
      !REVIEW_WORDS.test(empty),
      `${locale} ${label}: 0 reviews promises reviews: ${empty}`
    );
    assert.ok(
      !empty.includes('{'),
      `${locale} ${label}: a placeholder is left: ${empty}`
    );
  }
  // A place's own description wins and is never swapped for store copy.
  assert.equal(
    resolveEntityMetaDescription(t, {
      ...base,
      isOrganization: false,
      hasPrice: true,
      hasReviews: false,
      placeDescription: 'Bệnh viện A',
    }),
    'Bệnh viện A'
  );
}

// The page feeds the helper the review count it renders.
const page = readFileSync(
  path.join(root, 'src/app/[locale]/smartphones/[slug]/page.tsx'),
  'utf8'
);
assert.match(
  page,
  /metaHasReviews = \(product\.authentic_review_count \?\? 0\) > 0/
);
assert.match(page, /ogDescOrganizationNoReviews/);

console.log('✅ meta description no-reviews suite passed (#3473)');
