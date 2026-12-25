import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  RATE_OPEN_CORE_LICENSE_URL,
  RATE_OPENAPI_SPEC_URL,
  SITE_URL,
  buildCompareVersusWebPageNode,
  buildDatasetJsonLd,
  buildProductDetailJsonLd,
  buildSpeakableSpecification,
  resolveJsonLdDateModified,
  resolveProductJsonLdIdentifiers,
  resolveProductOriginJsonLd,
  siteJsonLd,
  staticPageJsonLd,
  validateGtinMod10,
} from '../seo';
import { buildItemProductGroupNode } from '../item-page';
import {
  resolveCanonicalDisplayOrigin,
  type ProductIdentifierRecord,
  type ProductOriginProfile,
} from '../product-origin-profile';
import { STATIC_PAGE_LAST_MODIFIED } from '../static-page-lastmod';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..');

function extractJsonLdScripts(html: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  const regex = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;
  let match = regex.exec(html);
  while (match !== null) {
    results.push(JSON.parse(match[1]!) as Record<string, unknown>);
    match = regex.exec(html);
  }
  return results;
}

function assertNoNestedContext(node: unknown, label: string): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      assertNoNestedContext(node[i], `${label}[${i}]`);
    }
    return;
  }
  const rec = node as Record<string, unknown>;
  assert.equal('@context' in rec, false, `${label} must not nest @context`);
  for (const [k, v] of Object.entries(rec)) {
    assertNoNestedContext(v, `${label}.${k}`);
  }
}

function makeIdentifier(
  overrides: Partial<ProductIdentifierRecord>
): ProductIdentifierRecord {
  return {
    id: '10000000-0000-4000-8000-000000000001',
    masterProductId: '22222222-2222-4222-8222-222222220001',
    itemId: null,
    identifierType: 'ean13',
    identifierValue: '8934563138165',
    normalizedValue: '8934563138165',
    marketCode: null,
    gs1PrefixCountry: null,
    countryOfOrigin: null,
    authorizedDistributor: null,
    provenance: 'open_catalog',
    sourceUrl: null,
    verifiedAt: null,
    ...overrides,
  };
}

describe('Wave 63B SEO JSON-LD & origin enrichment (DOS/Rate#4504)', () => {
  it('enriches Organization JSON-LD with description, PostalAddress(VN), contactPoint, sameAs, knowsAbout, and keywords', () => {
    const doc = siteJsonLd('en', '');
    assert.equal(doc['@context'], 'https://schema.org');
    const org = doc['@graph'].find(
      (n) => n['@type'] === 'Organization'
    ) as Record<string, unknown>;
    assert.ok(org, 'Organization node must exist');
    assert.equal(org['@id'], `${SITE_URL}/#organization`);
    assert.equal(org.name, 'Rate');
    assert.equal(org.alternateName, 'Rate Vietnam');
    assert.equal(typeof org.description, 'string');
    assert.ok((org.description as string).includes('5-star'));
    assert.ok((org.description as string).includes('origin'));
    assert.deepEqual(org.address, {
      '@type': 'PostalAddress',
      addressCountry: 'VN',
    });
    assert.deepEqual(org.contactPoint, {
      '@type': 'ContactPoint',
      contactType: 'customer support',
      email: 'hi@rate.vn',
      url: `${SITE_URL}/contact-us`,
    });
    assert.deepEqual(org.sameAs, [
      'https://github.com/DOS/Rate',
      'https://glama.ai/mcp/connectors/io.github.DOS/Rate',
      'https://claude.ai/directory/rate-vn',
    ]);
    assert.ok(Array.isArray(org.knowsAbout));
    assert.ok((org.knowsAbout as string[]).length >= 8);
    assert.ok(
      (org.knowsAbout as string[]).some((topic) =>
        topic.toLowerCase().includes('gtin')
      )
    );
    assert.equal(typeof org.keywords, 'string');
    assert.ok((org.keywords as string).includes('fake-sale detection'));
    assert.ok((org.keywords as string).includes('GTIN'));
    assert.doesNotMatch(JSON.stringify(doc), /security@/);
    assert.doesNotMatch(JSON.stringify(doc), /\/10\b/);
    assert.doesNotMatch(JSON.stringify(doc), /[\u2013\u2014]/);
  });

  it('validates Mod-10 gtin8/12/13/14 and rejects bad checksums, IMEI, IMEISV, and serials', () => {
    assert.deepEqual(validateGtinMod10('96385074'), {
      key: 'gtin8',
      value: '96385074',
    });
    assert.deepEqual(validateGtinMod10('036000291452'), {
      key: 'gtin12',
      value: '036000291452',
    });
    assert.deepEqual(validateGtinMod10(' 893-4563-13816-5 '), {
      key: 'gtin13',
      value: '8934563138165',
    });
    assert.deepEqual(validateGtinMod10('10012345678902'), {
      key: 'gtin14',
      value: '10012345678902',
    });

    // Reject invalid check digit, 15-digit IMEI, 16-digit IMEISV, IMEI prefix, serials
    assert.equal(validateGtinMod10('8934563138166'), null);
    assert.equal(validateGtinMod10('356938035643809'), null);
    assert.equal(validateGtinMod10('3569380356438091'), null);
    assert.equal(validateGtinMod10('IMEI:8934563138165'), null);
    assert.equal(validateGtinMod10('SN-ABC12345678'), null);
    assert.equal(validateGtinMod10('1234567'), null);
    assert.equal(validateGtinMod10('8934563138165\u0000'), null);
    assert.equal(validateGtinMod10('8934563138165\uD800'), null);
  });

  it('resolves highest-provenance Mod-10 GTIN, brand_mpn fallback, and fail-closed countryOfOrigin without using gs1PrefixCountry', () => {
    const masterId = '22222222-2222-4222-8222-222222220001';
    const resolvedProfile: ProductOriginProfile = {
      schemaReady: true,
      certifications: [],
      identifiers: [
        makeIdentifier({
          id: 'id-low',
          masterProductId: masterId,
          identifierType: 'ean13',
          identifierValue: '8934563138165',
          normalizedValue: '8934563138165',
          provenance: 'open_catalog',
          gs1PrefixCountry: 'VN',
          countryOfOrigin: null,
        }),
        makeIdentifier({
          id: 'id-bad-checksum',
          masterProductId: masterId,
          identifierType: 'ean13',
          identifierValue: '8934563138166',
          normalizedValue: '8934563138166',
          provenance: 'brand_official',
        }),
        makeIdentifier({
          id: 'id-high',
          masterProductId: masterId,
          identifierType: 'gtin14',
          identifierValue: '10012345678902',
          normalizedValue: '10012345678902',
          provenance: 'regulatory_registry',
          gs1PrefixCountry: 'US',
          countryOfOrigin: null,
        }),
        makeIdentifier({
          id: 'id-mpn',
          masterProductId: masterId,
          identifierType: 'brand_mpn',
          identifierValue: 'SM-S938B/DS',
          normalizedValue: 'SM-S938B/DS',
          provenance: 'brand_official',
        }),
      ],
      originProfile: {
        masterProductId: masterId,
        countryOfOrigin: 'VN',
        originStatus: 'resolved',
        conflictingCountries: [],
        provenance: 'authorized_distributor',
        sourceUrl: null,
        sourceListingCount: 4,
        verifiedAt: '2026-12-01T00:00:00Z',
      },
    };

    const canonicalResolved = resolveCanonicalDisplayOrigin(resolvedProfile);
    assert.equal(canonicalResolved?.status, 'resolved');

    const ids = resolveProductJsonLdIdentifiers({
      entityType: 'product',
      slug: 'samsung-galaxy-s25-ultra',
      originProfile: {
        identifiers: resolvedProfile.identifiers,
        originProfile: resolvedProfile.originProfile,
        canonicalOrigin: canonicalResolved,
      },
      masterProductId: masterId,
    });
    assert.equal(ids.gtin14, '10012345678902');
    assert.equal(ids.gtin13, undefined);
    assert.equal(ids.mpn, 'SM-S938B/DS');
    assert.deepEqual(ids.countryOfOrigin, {
      '@type': 'Country',
      name: 'VN',
    });

    // Metadata MPN takes precedence over brand_mpn fallback.
    const withMetaMpn = resolveProductJsonLdIdentifiers({
      entityType: 'product',
      slug: 'samsung-galaxy-s25-ultra',
      metadata: { mpn: 'MYWY3VN/A' },
      originProfile: {
        identifiers: resolvedProfile.identifiers,
        originProfile: resolvedProfile.originProfile,
        canonicalOrigin: canonicalResolved,
      },
      masterProductId: masterId,
    });
    assert.equal(withMetaMpn.mpn, 'MYWY3VN/A');

    // Fail-closed on conflicted originProfile: never leaks countryOfOrigin or gs1PrefixCountry.
    const conflictedProfile: ProductOriginProfile = {
      schemaReady: true,
      certifications: [],
      identifiers: [
        makeIdentifier({
          masterProductId: masterId,
          identifierType: 'ean13',
          identifierValue: '8934563138165',
          normalizedValue: '8934563138165',
          gs1PrefixCountry: 'VN',
          countryOfOrigin: 'CN',
          provenance: 'open_catalog',
        }),
      ],
      originProfile: {
        masterProductId: masterId,
        countryOfOrigin: null,
        originStatus: 'conflicted',
        conflictingCountries: ['CN', 'VN'],
        provenance: 'authorized_distributor',
        sourceUrl: null,
        sourceListingCount: 5,
        verifiedAt: null,
      },
    };
    const canonicalConflicted =
      resolveCanonicalDisplayOrigin(conflictedProfile);
    assert.equal(canonicalConflicted?.status, 'conflicted');

    const conflictedIds = resolveProductJsonLdIdentifiers({
      entityType: 'product',
      slug: 'conflicted-phone',
      originProfile: {
        identifiers: conflictedProfile.identifiers,
        originProfile: conflictedProfile.originProfile,
        canonicalOrigin: canonicalConflicted,
      },
      masterProductId: masterId,
    });
    assert.equal(conflictedIds.gtin13, '8934563138165');
    assert.equal(conflictedIds.countryOfOrigin, undefined);

    // Unknown origin + only gs1PrefixCountry: strictly omits countryOfOrigin.
    const gs1OnlyFields = resolveProductOriginJsonLd({
      identifiers: [
        makeIdentifier({
          masterProductId: masterId,
          gs1PrefixCountry: 'JP',
          countryOfOrigin: null,
          provenance: 'brand_official',
        }),
      ],
      originProfile: {
        originStatus: 'unknown',
        countryOfOrigin: null,
        provenance: 'open_catalog',
      },
    });
    assert.equal(gs1OnlyFields.gtin13, '8934563138165');
    assert.equal(gs1OnlyFields.countryOfOrigin, undefined);

    // Non-product entity never emits GTIN/MPN/countryOfOrigin.
    const placeIds = resolveProductJsonLdIdentifiers({
      entityType: 'place',
      slug: 'pho-thin',
      originProfile: {
        identifiers: resolvedProfile.identifiers,
        originProfile: resolvedProfile.originProfile,
        canonicalOrigin: canonicalResolved,
      },
    });
    assert.deepEqual(placeIds, {});
  });

  it('wires ProductGroup countryOfOrigin and variant-scoped GTIN/MPN through buildItemProductGroupNode and buildProductDetailJsonLd', () => {
    const v128Id = '22222222-2222-4222-8222-222222220128';
    const v256Id = '22222222-2222-4222-8222-222222220256';
    const groupOriginProfile: ProductOriginProfile = {
      schemaReady: true,
      certifications: [],
      identifiers: [
        makeIdentifier({
          id: 'id-128-gtin',
          masterProductId: v128Id,
          identifierType: 'ean13',
          identifierValue: '8934563138165',
          normalizedValue: '8934563138165',
          provenance: 'brand_official',
        }),
        makeIdentifier({
          id: 'id-128-mpn',
          masterProductId: v128Id,
          identifierType: 'brand_mpn',
          identifierValue: 'MYWY3VN/A',
          normalizedValue: 'MYWY3VN/A',
          provenance: 'brand_official',
        }),
        makeIdentifier({
          id: 'id-256-imei-bad',
          masterProductId: v256Id,
          identifierType: 'ean13',
          identifierValue: '356938035643809',
          normalizedValue: '356938035643809',
          provenance: 'brand_official',
        }),
        makeIdentifier({
          id: 'id-256-upc',
          masterProductId: v256Id,
          identifierType: 'upc_a',
          identifierValue: '036000291452',
          normalizedValue: '036000291452',
          provenance: 'authorized_distributor',
        }),
      ],
      originProfile: {
        masterProductId: v128Id,
        countryOfOrigin: 'IN',
        originStatus: 'resolved',
        conflictingCountries: [],
        provenance: 'regulatory_registry',
        sourceUrl: null,
        sourceListingCount: 3,
        verifiedAt: '2026-12-01T00:00:00Z',
      },
    };
    const canonicalOrigin = resolveCanonicalDisplayOrigin(groupOriginProfile);

    const groupNode = buildItemProductGroupNode({
      itemKey: 'apple:iphone-16-pro',
      name: 'Apple iPhone 16 Pro',
      brand: 'Apple',
      canonicalUrl: `${SITE_URL}/smartphones/apple-iphone-16-pro`,
      description: 'Flagship smartphone',
      images: [`${SITE_URL}/img/devices/iphone-16-pro.webp`],
      categorySlug: 'smartphones',
      isPhysicalProduct: true,
      originProfile: {
        identifiers: groupOriginProfile.identifiers,
        originProfile: groupOriginProfile.originProfile,
        canonicalOrigin,
      },
      variants: [
        {
          variantKey: '128gb',
          label: '128GB',
          minPrice: 24_990_000,
          maxPrice: 26_990_000,
          sellerCount: 4,
          masterProductId: v128Id,
        },
        {
          variantKey: '256gb',
          label: '256GB',
          minPrice: 27_990_000,
          maxPrice: 29_990_000,
          sellerCount: 5,
          masterProductId: v256Id,
        },
      ],
    });

    const graphDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/apple-iphone-16-pro`,
      locale: 'en',
      name: 'Apple iPhone 16 Pro',
      description: 'Flagship smartphone',
      dateModified: '2026-12-15T00:00:00Z',
      entityNode: groupNode,
    });
    const emittedGroup = graphDoc['@graph'].find(
      (n) => (n as Record<string, unknown>)['@type'] === 'ProductGroup'
    ) as Record<string, unknown>;
    assert.ok(emittedGroup);
    assert.equal(emittedGroup.sku, undefined);
    assert.equal(emittedGroup.mpn, undefined);
    assert.equal(emittedGroup.gtin13, undefined);
    assert.deepEqual(emittedGroup.countryOfOrigin, {
      '@type': 'Country',
      name: 'IN',
    });

    const variants = emittedGroup.hasVariant as Array<Record<string, unknown>>;
    assert.equal(variants.length, 2);
    assert.equal(variants[0]!.gtin13, '8934563138165');
    assert.equal(variants[0]!.mpn, 'MYWY3VN/A');
    assert.equal(variants[1]!.gtin12, '036000291452');
    assert.equal(variants[1]!.gtin13, undefined);

    // buildProductDetailJsonLd sanitizes mismatched GTINs and strips retail IDs from Place/Service/Org.
    const badProductDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/test-phone`,
      locale: 'en',
      name: 'Test Phone',
      entityNode: {
        '@type': 'Product',
        name: 'Test Phone',
        gtin13: '96385074', // 8-digit code in gtin13 key -> stripped
        gtin8: '96385074', // valid 8-digit code in gtin8 key -> preserved
        gtin14: '356938035643809', // 15-digit IMEI -> stripped
        countryOfOrigin: { '@type': 'Country', name: 'unknown' }, // placeholder -> stripped
      },
    });
    const badProd = badProductDoc['@graph'].find(
      (n) => (n as Record<string, unknown>)['@type'] === 'Product'
    ) as Record<string, unknown>;
    assert.equal(badProd.gtin13, undefined);
    assert.equal(badProd.gtin8, '96385074');
    assert.equal(badProd.gtin14, undefined);
    assert.equal(badProd.countryOfOrigin, undefined);

    const placeLeakDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/restaurants/test-place`,
      locale: 'vi',
      name: 'Test Restaurant',
      entityNode: {
        '@type': 'Restaurant',
        name: 'Test Restaurant',
        gtin13: '8934563138165',
        countryOfOrigin: { '@type': 'Country', name: 'VN' },
      },
    });
    const leakedPlace = placeLeakDoc['@graph'].find(
      (n) => (n as Record<string, unknown>)['@type'] === 'Restaurant'
    ) as Record<string, unknown>;
    assert.equal(leakedPlace.gtin13, undefined);
    assert.equal(leakedPlace.countryOfOrigin, undefined);
  });

  it('builds validated Dataset, SpeakableSpecification, and dateModified nodes without nested @context', async () => {
    const dataset = buildDatasetJsonLd({
      path: '/en/leaderboard/',
      name: 'Rate Product Leaderboard',
      description: 'Independent 5-star product rankings in Vietnam.',
      locale: 'en',
      dateModified: '2026-12-16',
      keywords: [
        'Vietnam leaderboard',
        'vietnam leaderboard',
        '  5-star ratings  ',
      ],
      variableMeasured: ['5-star buyer rating', 'VND retail price'],
    });
    assert.ok(dataset);
    assert.equal('@context' in dataset, false);
    assert.equal(dataset['@type'], 'Dataset');
    assert.equal(dataset['@id'], `${SITE_URL}/leaderboard#dataset`);
    assert.equal(dataset.url, `${SITE_URL}/leaderboard`);
    assert.equal(dataset.inLanguage, 'en');
    assert.equal(dataset.dateModified, '2026-12-16T00:00:00.000Z');
    assert.equal(dataset.isAccessibleForFree, true);
    const expectedOrg = {
      '@type': 'Organization',
      '@id': `${SITE_URL}/#organization`,
      name: 'Rate',
      url: SITE_URL,
    };
    assert.deepEqual(dataset.creator, expectedOrg);
    assert.deepEqual(dataset.publisher, expectedOrg);
    assert.notEqual(
      dataset.creator,
      dataset.publisher,
      'creator and publisher must be separate fresh plain objects'
    );
    assert.equal(dataset.license, RATE_OPEN_CORE_LICENSE_URL);
    assert.deepEqual(dataset.distribution, [
      {
        '@type': 'DataDownload',
        encodingFormat: 'application/json',
        contentUrl: RATE_OPENAPI_SPEC_URL,
      },
    ]);
    assert.deepEqual(dataset.keywords, [
      'Vietnam leaderboard',
      '5-star ratings',
    ]);
    assert.deepEqual(dataset.variableMeasured, [
      '5-star buyer rating',
      'VND retail price',
    ]);

    // Empty name or description fails closed to null.
    assert.equal(
      buildDatasetJsonLd({
        path: '/leaderboard',
        name: '',
        description: 'desc',
      }),
      null
    );
    assert.equal(
      buildDatasetJsonLd({
        path: '/leaderboard',
        name: 'name',
        description: '   ',
      }),
      null
    );
    assert.equal(buildDatasetJsonLd(null as never), null);

    // Speakable helper & dateModified helper
    assert.deepEqual(
      buildSpeakableSpecification(['h1', '.hero-banner p', '<script>']),
      {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1', '.hero-banner p'],
      }
    );
    assert.equal(buildSpeakableSpecification(['<bad>']), undefined);
    assert.equal(
      resolveJsonLdDateModified(null, [
        '2026-11-01T00:00:00Z',
        '2026-12-10T12:30:00Z',
        '1970-01-01T00:00:00Z',
        '2099-01-01T00:00:00Z',
      ]),
      '2026-12-10T12:30:00.000Z'
    );

    // staticPageJsonLd supports dateModified + mainEntityId (Organization link on AboutPage)
    const aboutSchema = staticPageJsonLd({
      type: 'AboutPage',
      path: '/about-us',
      name: 'About Rate',
      description: 'Independent reviews and price history.',
      locale: 'en',
      dateModified: STATIC_PAGE_LAST_MODIFIED['/about-us'],
      speakableSelectors: ['h1', '.hero-banner p'],
      mainEntityId: `${SITE_URL}/#organization`,
    });
    assert.equal(aboutSchema.dateModified, '2026-12-04T00:00:00.000Z');
    assert.deepEqual(aboutSchema.mainEntity, expectedOrg);
    assert.notEqual(
      aboutSchema.mainEntity,
      aboutSchema.publisher,
      'mainEntity and publisher must be separate fresh plain objects'
    );
    assert.deepEqual(aboutSchema.speakable, {
      '@type': 'SpeakableSpecification',
      cssSelector: ['h1', '.hero-banner p'],
    });

    // buildCompareVersusWebPageNode emits dateModified and speakable only when supplied
    const versusPageNode = buildCompareVersusWebPageNode({
      canonicalPath: '/compare/a-vs-b',
      name: 'A vs B',
      description: 'Compare A and B',
      locale: 'en',
      dateModified: '2026-12-12T00:00:00Z',
      speakableSelectors: ['h1', '[data-testid="versus-verdict"]'],
    });
    assert.equal(versusPageNode.dateModified, '2026-12-12T00:00:00.000Z');
    assert.deepEqual(versusPageNode.speakable, {
      '@type': 'SpeakableSpecification',
      cssSelector: ['h1', '[data-testid="versus-verdict"]'],
    });

    // StaticPageJsonLd renders BreadcrumbList + WebPage + Dataset with zero nested @context
    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;
    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'next-intl/server') {
        return {
          getTranslations: async () => (key: string) =>
            key === 'home'
              ? 'Home'
              : key === 'title'
                ? 'Methodology | Rate'
                : 'Independent scoring methodology for Vietnam.',
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };
    try {
      const { default: StaticPageJsonLd } =
        await import('../../components/seo/StaticPageJsonLd');
      const html = renderToStaticMarkup(
        await StaticPageJsonLd({
          locale: 'en',
          type: 'AboutPage',
          path: '/about-us',
          namespace: 'staticPages',
          titleKey: 'title',
          descriptionKey: 'desc',
          breadcrumb: true,
          dateModified: STATIC_PAGE_LAST_MODIFIED['/about-us'],
          speakableSelectors: ['h1', '.hero-banner p'],
          mainEntityId: `${SITE_URL}/#organization`,
          dataset: {
            keywords: ['Vietnam reviews'],
          },
        })
      );
      const scripts = extractJsonLdScripts(html);
      assert.equal(scripts.length, 1);
      const graph = scripts[0]!['@graph'] as Array<Record<string, unknown>>;
      assert.equal(graph.length, 3);
      for (let i = 0; i < graph.length; i += 1) {
        assertNoNestedContext(graph[i], `StaticPageJsonLd @graph[${i}]`);
      }
      assert.equal(graph[0]!['@type'], 'BreadcrumbList');
      assert.equal(graph[1]!['@type'], 'AboutPage');
      assert.equal(graph[1]!.dateModified, '2026-12-04T00:00:00.000Z');
      assert.deepEqual(graph[1]!.mainEntity, expectedOrg);
      assert.deepEqual(graph[1]!.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1', '.hero-banner p'],
      });
      assert.equal(graph[2]!['@type'], 'Dataset');
      assert.equal(graph[2]!['@id'], `${SITE_URL}/about-us#dataset`);
      assert.equal(graph[2]!.dateModified, '2026-12-04T00:00:00.000Z');
      assert.deepEqual(graph[2]!.creator, expectedOrg);
      assert.deepEqual(graph[2]!.publisher, expectedOrg);
    } finally {
      mod._load = origLoad;
    }
  });

  it('verifies page wiring and zero em-dashes / en-dashes / /10 across all #4504 touched files', () => {
    const touchedRelPaths = [
      'lib/seo.ts',
      'lib/item-page.ts',
      'lib/product-origin-profile.ts',
      'components/seo/StaticPageJsonLd.tsx',
      'app/[locale]/smartphones/[slug]/page.tsx',
      'app/[locale]/methodology/page.tsx',
      'app/[locale]/leaderboard/page.tsx',
      'app/[locale]/compare/page.tsx',
      'app/[locale]/compare/[versus]/page.tsx',
      'app/[locale]/about-us/page.tsx',
    ];
    for (const rel of touchedRelPaths) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must contain zero em-dashes or en-dashes`
      );
    }

    const pdvSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx'),
      'utf8'
    );
    assert.ok(pdvSrc.includes('resolveCanonicalDisplayOrigin(originProfile)'));
    assert.ok(pdvSrc.includes('originProfile: originJsonLdInput'));

    const methodologySrc = readFileSync(
      join(webSrcDir, 'app/[locale]/methodology/page.tsx'),
      'utf8'
    );
    assert.ok(methodologySrc.includes('speakableSelectors='));
    assert.ok(
      methodologySrc.includes("STATIC_PAGE_LAST_MODIFIED['/methodology']")
    );

    const aboutSrc = readFileSync(
      join(webSrcDir, 'app/[locale]/about-us/page.tsx'),
      'utf8'
    );
    assert.ok(aboutSrc.includes('speakableSelectors='));
    assert.ok(aboutSrc.includes("STATIC_PAGE_LAST_MODIFIED['/about-us']"));
    assert.ok(aboutSrc.includes('mainEntityId={`${SITE_URL}/#organization`}'));
  });
});
