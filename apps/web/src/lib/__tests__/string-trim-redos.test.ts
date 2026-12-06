import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ForwardItemRelation } from '@repo/shared-data/rules';
import {
  buildComboTruthCardFilename,
  sanitizeSlugFileToken,
} from '../combo-cart-links';
import { formatCustomFieldEntry } from '../custom-fields-display';
import { resolveVariantLabelKind } from '../item-directory';
import { resolveOgEntityType } from '../og-truth-card';
import { buildItemRelationStructuredDataLinks } from '../place-details';
import { formatProductDisplayTitle } from '../product-display-title';
import { slugifyUrlKeyword } from '../rate-api';
import { trimOuterChars, trimTrailingChars } from '../string-trim';
import { assertLinearTime } from './timing';

const LIB_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

function makeChainRelation(
  id: string,
  slug: string,
  name: string,
  categorySlug: string
): ForwardItemRelation {
  return {
    id: `rel-${id}`,
    relation_type: 'part_of_chain',
    forward_label_vi: 'Thuộc chuỗi',
    forward_label_en: 'Part of chain',
    is_clickable_field: true,
    display_order: 1,
    role_label: null,
    phase_or_scope: null,
    is_primary: true,
    sort_order: 0,
    confidence: 1,
    source_url: null,
    item: {
      id,
      item_key: slug,
      slug,
      name,
      brand: null,
      category_slug: categorySlug,
      category_name: null,
      entity_type: null,
      thumbnail: null,
      expert_rating: null,
      user_rating_weighted: null,
      rating_score: null,
      authentic_review_count: 0,
    },
  };
}

function runTests() {
  // 1. Exact behavioral parity for trimOuterChars and trimTrailingChars.
  const outerCases: readonly [string, string, string][] = [
    ['', '/', ''],
    ['/', '/', ''],
    ['///', '/', ''],
    ['abc', '/', 'abc'],
    ['///abc///', '/', 'abc'],
    ['///a/b/c///', '/', 'a/b/c'],
    [' /abc/ ', '/', ' /abc/ '],
    ['__a_b__', '_', 'a_b'],
    ['___', '_', ''],
    [' _a_ ', '_', ' _a_ '],
    ['---foo-bar---', '-', 'foo-bar'],
    ['---', '-', ''],
    [' -foo- ', '-', ' -foo- '],
    ['abc', '', 'abc'],
    ['abc', '--', 'abc'],
  ];
  for (const [input, ch, expected] of outerCases) {
    assert.equal(
      trimOuterChars(input, ch),
      expected,
      `trimOuterChars(${JSON.stringify(input)}, ${JSON.stringify(ch)})`
    );
  }

  const trailingCases: readonly [string, string, string][] = [
    ['', '/', ''],
    ['/', '/', ''],
    ['///', '/', ''],
    ['https://rate.vn', '/', 'https://rate.vn'],
    ['https://rate.vn///', '/', 'https://rate.vn'],
    ['///a/b///', '/', '///a/b'],
    ['https://rate.vn/ ', '/', 'https://rate.vn/ '],
    ['combo-a---', '-', 'combo-a'],
    ['---', '-', ''],
    ['-a-', '-', '-a'],
    ['abc', '', 'abc'],
    ['abc', '//', 'abc'],
  ];
  for (const [input, ch, expected] of trailingCases) {
    assert.equal(
      trimTrailingChars(input, ch),
      expected,
      `trimTrailingChars(${JSON.stringify(input)}, ${JSON.stringify(ch)})`
    );
  }

  // 2. Exported helpers from the 6 modified lib modules preserve behavior.
  assert.equal(resolveVariantLabelKind('///vps-hosting/plan///'), 'plans');
  assert.equal(resolveVariantLabelKind('///smartphones///'), 'storage');
  assert.equal(resolveVariantLabelKind('///cafes///'), 'options');
  assert.equal(resolveVariantLabelKind('///'), 'storage');

  assert.equal(
    buildComboTruthCardFilename(['---iphone-16---', 'airpods---'], 'social'),
    'rate-truth-card-combo-iphone-16-airpods-4x5.png'
  );
  assert.equal(
    buildComboTruthCardFilename(['---'], 'og'),
    'rate-truth-card-combo.png'
  );
  assert.equal(
    sanitizeSlugFileToken('---hello---world---', 'rate-card'),
    'hello-world'
  );
  assert.equal(sanitizeSlugFileToken('---', 'rate-card'), 'rate-card');
  assert.equal(
    sanitizeSlugFileToken(`${'a'.repeat(79)}-b`, 'rate-card'),
    'a'.repeat(79)
  );
  assert.equal(
    resolveOgEntityType(undefined, '///banks/savings///'),
    'organization'
  );

  const twoWayRow = formatCustomFieldEntry('two_way', '___2_way___', 'en');
  assert.ok(twoWayRow);
  assert.equal(twoWayRow.value, '2-way (cooling & heating)');

  const relationLinks = buildItemRelationStructuredDataLinks({
    schemaType: 'LocalBusiness',
    baseUrl: 'https://rate.vn///',
    selfUrl: 'https://rate.vn/restaurants/pho-thin///',
    itemRelations: [
      makeChainRelation(
        '11111111-1111-4111-8111-111111111111',
        'pho-thin',
        'Pho Thin',
        'restaurants'
      ),
      makeChainRelation(
        '22222222-2222-4222-8222-222222222222',
        'golden-gate',
        'Golden Gate',
        'chains'
      ),
    ],
  });
  assert.deepEqual(relationLinks, {
    branchOf: {
      '@type': 'Organization',
      name: 'Golden Gate',
      url: 'https://rate.vn/chains/golden-gate',
    },
    parentOrganization: {
      '@type': 'Organization',
      name: 'Golden Gate',
      url: 'https://rate.vn/chains/golden-gate',
    },
  });

  const fridgeTitle = formatProductDisplayTitle(
    {
      name: 'Samsung RT38CG6584B1SV',
      brand: 'Samsung',
      model: 'RT38CG6584B1SV',
      category_slug: '///refrigerators///',
      specifications: {
        custom_fields: {
          door_style: '__top_freezer__',
        },
      },
    },
    'en'
  );
  assert.equal(fridgeTitle, 'Samsung Top-Freezer Refrigerator RT38CG6584B1SV');

  const washerTitle = formatProductDisplayTitle(
    {
      name: 'LG FV1410S4P',
      brand: 'LG',
      model: 'FV1410S4P',
      category_slug: '///washing-machines///',
      specifications: {
        custom_fields: {
          drum_type: '__front_load__',
        },
      },
    },
    'en'
  );
  assert.equal(washerTitle, 'LG Front-Load Washing Machine FV1410S4P');

  const cosmeticTitle = formatProductDisplayTitle(
    {
      name: 'La Roche-Posay Anthelios',
      brand: 'La Roche-Posay',
      model: 'Anthelios',
      category_slug: '///cosmetics///',
      specifications: {
        custom_fields: {
          product_form: '__sunscreen__',
        },
      },
    },
    'en'
  );
  assert.equal(cosmeticTitle, 'La Roche-Posay Anthelios Sunscreen');

  assert.equal(slugifyUrlKeyword(''), '');
  assert.equal(slugifyUrlKeyword('---'), '');
  assert.equal(
    slugifyUrlKeyword('  ---Điện thoại iPhone 16 Pro!---  '),
    'dien-thoai-iphone-16-pro'
  );
  assert.equal(
    slugifyUrlKeyword('---đồng-hồ-thông-minh---'),
    'dong-ho-thong-minh'
  );

  // 3. 50,000-char adversarial ReDoS inputs must scale linearly (growth ratio, DOS/Rate#3117).
  const N = 50_000;
  for (const ch of ['/', '_', '-']) {
    assertLinearTime(
      `trim helpers on '${ch}' inputs`,
      (count) => {
        const prefix = `${ch.repeat(count)}a`;
        const suffix = `a${ch.repeat(count)}`;
        const mid = `a${ch.repeat(count)}a`;
        const all = ch.repeat(count);
        return () => {
          assert.equal(trimOuterChars(prefix, ch), 'a');
          assert.equal(trimOuterChars(suffix, ch), 'a');
          assert.equal(trimOuterChars(mid, ch), mid);
          assert.equal(trimOuterChars(all, ch), '');
          assert.equal(trimTrailingChars(prefix, ch), prefix);
          assert.equal(trimTrailingChars(suffix, ch), 'a');
          assert.equal(trimTrailingChars(mid, ch), mid);
          assert.equal(trimTrailingChars(all, ch), '');
        };
      },
      N
    );
  }

  assertLinearTime(
    'module helpers on adversarial inputs',
    (count) => {
      const slashAdversarial = `a${'/'.repeat(count)}a`;
      const dashAdversarial = `${'-'.repeat(count)}a`;
      const underscoreAdversarial = `a${'_'.repeat(count)}a`;
      const hugeBaseUrl = `https://rate.vn${'/'.repeat(count)}`;
      const hugeSelfUrl = `https://rate.vn/restaurants/pho-thin${'/'.repeat(count)}`;
      return () => {
        assert.equal(resolveVariantLabelKind(slashAdversarial), 'options');
        assert.equal(sanitizeSlugFileToken(dashAdversarial, 'rate-card'), 'a');
        assert.equal(
          buildComboTruthCardFilename([dashAdversarial], 'og'),
          'rate-truth-card-combo-a.png'
        );
        assert.equal(
          formatCustomFieldEntry('two_way', underscoreAdversarial, 'en')?.value,
          underscoreAdversarial
        );
        assert.equal(
          formatProductDisplayTitle(
            {
              name: 'Test Item',
              brand: 'Brand',
              model: 'M1',
              category_slug: slashAdversarial,
              specifications: {
                custom_fields: {
                  door_style: underscoreAdversarial,
                  drum_type: underscoreAdversarial,
                  product_form: underscoreAdversarial,
                },
              },
            },
            'en'
          ),
          'Test Item'
        );
        assert.deepEqual(
          buildItemRelationStructuredDataLinks({
            schemaType: 'LocalBusiness',
            baseUrl: hugeBaseUrl,
            selfUrl: hugeSelfUrl,
            itemRelations: [
              makeChainRelation(
                '33333333-3333-4333-8333-333333333333',
                'golden-gate',
                'Golden Gate',
                'chains'
              ),
            ],
          }),
          {
            branchOf: {
              '@type': 'Organization',
              name: 'Golden Gate',
              url: 'https://rate.vn/chains/golden-gate',
            },
            parentOrganization: {
              '@type': 'Organization',
              name: 'Golden Gate',
              url: 'https://rate.vn/chains/golden-gate',
            },
          }
        );
      };
    },
    N
  );

  assertLinearTime(
    'slugifyUrlKeyword on dash inputs',
    (count) => {
      const dashAdversarial = `${'-'.repeat(count)}a`;
      const both = `${'-'.repeat(count / 2)}iphone${'-'.repeat(count / 2)}`;
      const allDashes = '-'.repeat(count);
      return () => {
        assert.equal(slugifyUrlKeyword(dashAdversarial), 'a');
        assert.equal(slugifyUrlKeyword(both), 'iphone');
        assert.equal(slugifyUrlKeyword(allDashes), '');
      };
    },
    N
  );

  // 4. Regression guard: the modified files must not contain vulnerable trim
  // regexes, and no non-test file under src/lib contains /^-+|-+$/g.
  const modifiedFiles = [
    'place-details.ts',
    'custom-fields-display.ts',
    'item-directory.ts',
    'combo-cart-links.ts',
    'og-truth-card.tsx',
    'product-display-title.ts',
    'rate-api.ts',
  ];
  const forbiddenSnippets = [
    '/^-+|-+$/g',
    '/-+$/g',
    '/^\\/+|\\/+$/g',
    '/^_+|_+$/g',
    '/\\/+$/',
  ];
  for (const filename of modifiedFiles) {
    const source = readFileSync(join(LIB_DIR, filename), 'utf8');
    for (const snippet of forbiddenSnippets) {
      assert.equal(
        source.includes(snippet),
        false,
        `${filename} must not contain vulnerable trim regex ${snippet}`
      );
    }
  }

  const nonTestLibFiles: string[] = [];
  const collectNonTestFiles = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') {
          continue;
        }
        collectNonTestFiles(join(dir, entry.name));
      } else if (
        entry.isFile() &&
        /\.(ts|tsx)$/.test(entry.name) &&
        !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)
      ) {
        nonTestLibFiles.push(join(dir, entry.name));
      }
    }
  };
  collectNonTestFiles(LIB_DIR);
  assert.ok(
    nonTestLibFiles.length > 0,
    'expected non-test .ts/.tsx files under LIB_DIR'
  );

  for (const absPath of nonTestLibFiles) {
    const source = readFileSync(absPath, 'utf8');
    const rel = relative(LIB_DIR, absPath);
    assert.equal(
      source.includes('/^-+|-+$/g'),
      false,
      `${rel} must not contain vulnerable dash-trim regex /^-+|-+$/g`
    );
  }

  console.warn('string-trim-redos tests passed');
}

runTests();
