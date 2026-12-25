import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SITE_URL,
  buildCompareVersusWebPageNode,
  buildDatasetJsonLd,
  buildMerchantDetailJsonLd,
  buildProductDetailJsonLd,
  buildRateOrganizationRef,
  buildRateWebSiteRef,
  buildReviewerProfileJsonLd,
  developersWebApiJsonLd,
  staticPageJsonLd,
} from '../seo';
import { buildInspectWebApplicationNode } from '../inspect-seo';
import { buildBusinessDetailJsonLd } from '../business-seo';

const webSrcDir = fileURLToPath(new URL('../..', import.meta.url));

const EXPECTED_ORG_REF = {
  '@type': 'Organization',
  '@id': `${SITE_URL}/#organization`,
  name: 'Rate',
  url: SITE_URL,
} as const;

const EXPECTED_WEBSITE_REF = {
  '@type': 'WebSite',
  '@id': `${SITE_URL}/#website`,
  name: 'Rate',
  url: SITE_URL,
} as const;

function assertNoBareSiteRefs(value: unknown, path: string): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoBareSiteRefs(value[i], `${path}[${i}]`);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  const id = record['@id'];
  if (id === `${SITE_URL}/#organization`) {
    assert.deepEqual(
      record,
      EXPECTED_ORG_REF,
      `${path}: #organization ref must include @type, @id, name, and url`
    );
    return;
  }
  if (id === `${SITE_URL}/#website`) {
    assert.deepEqual(
      record,
      EXPECTED_WEBSITE_REF,
      `${path}: #website ref must include @type, @id, name, and url`
    );
    return;
  }
  for (const [key, nested] of Object.entries(record)) {
    assertNoBareSiteRefs(nested, `${path}.${key}`);
  }
}

function walkNonTestSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkNonTestSourceFiles(full, out);
    } else if (
      (entry.endsWith('.ts') || entry.endsWith('.tsx')) &&
      !entry.endsWith('.test.ts') &&
      !entry.endsWith('.test.tsx') &&
      !entry.endsWith('.spec.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

describe('Typed Organization and WebSite JSON-LD refs (DOS/Rate#4841)', () => {
  it('buildRateOrganizationRef and buildRateWebSiteRef return fresh plain typed refs per call', () => {
    const orgA = buildRateOrganizationRef();
    const orgB = buildRateOrganizationRef();
    assert.deepEqual(orgA, EXPECTED_ORG_REF);
    assert.deepEqual(orgB, EXPECTED_ORG_REF);
    assert.notEqual(orgA, orgB, 'Organization refs must be fresh objects');
    assert.equal(Object.getPrototypeOf(orgA), Object.prototype);
    (orgA as Record<string, unknown>).name = 'Mutated';
    assert.equal(
      buildRateOrganizationRef().name,
      'Rate',
      'mutating a returned Organization ref must not affect subsequent calls'
    );

    const webA = buildRateWebSiteRef();
    const webB = buildRateWebSiteRef();
    assert.deepEqual(webA, EXPECTED_WEBSITE_REF);
    assert.deepEqual(webB, EXPECTED_WEBSITE_REF);
    assert.notEqual(webA, webB, 'WebSite refs must be fresh objects');
    assert.equal(Object.getPrototypeOf(webA), Object.prototype);
    (webA as Record<string, unknown>).name = 'Mutated';
    assert.equal(
      buildRateWebSiteRef().name,
      'Rate',
      'mutating a returned WebSite ref must not affect subsequent calls'
    );
  });

  it('upgrades #organization and #website mainEntityId refs while preserving same-graph @id refs', () => {
    const aboutOrg = staticPageJsonLd({
      type: 'AboutPage',
      path: '/about-us',
      name: 'About Rate',
      description: 'Independent reviews in Vietnam.',
      locale: 'en',
      mainEntityId: `${SITE_URL}/#organization`,
    });
    assert.deepEqual(aboutOrg.isPartOf, EXPECTED_WEBSITE_REF);
    assert.deepEqual(aboutOrg.publisher, EXPECTED_ORG_REF);
    assert.deepEqual(aboutOrg.mainEntity, EXPECTED_ORG_REF);
    assert.notEqual(aboutOrg.publisher, aboutOrg.mainEntity);

    const localePrefixedOrg = staticPageJsonLd({
      type: 'ContactPage',
      path: '/contact-us',
      name: 'Contact Rate',
      description: 'Reach the Rate team.',
      locale: 'en',
      mainEntityId: `${SITE_URL}/en/#organization`,
    });
    assert.deepEqual(localePrefixedOrg.mainEntity, EXPECTED_ORG_REF);

    const siteMainEntity = staticPageJsonLd({
      type: 'WebPage',
      path: '/about-us',
      name: 'Rate Site',
      description: 'Rate platform overview.',
      locale: 'vi',
      mainEntityId: `${SITE_URL}/en/#website`,
    });
    assert.deepEqual(siteMainEntity.mainEntity, EXPECTED_WEBSITE_REF);
    assert.notEqual(siteMainEntity.isPartOf, siteMainEntity.mainEntity);

    const nonRootOrgFragment = staticPageJsonLd({
      type: 'WebPage',
      path: '/businesses/cellphones-com-vn',
      name: 'CellphoneS',
      description: 'Verified business profile.',
      locale: 'en',
      mainEntityId: `${SITE_URL}/businesses/cellphones-com-vn#organization`,
    });
    assert.deepEqual(nonRootOrgFragment.mainEntity, {
      '@id': `${SITE_URL}/businesses/cellphones-com-vn#organization`,
    });

    const externalOrgMainEntity = staticPageJsonLd({
      type: 'WebPage',
      path: '/about-us',
      name: 'External',
      description: 'External mainEntity must be ignored.',
      locale: 'en',
      mainEntityId: 'https://example.com/#organization',
    });
    assert.equal('mainEntity' in externalOrgMainEntity, false);

    const inheritedMainEntityInput = Object.assign(
      Object.create({ mainEntityId: `${SITE_URL}/#organization` }),
      {
        type: 'AboutPage' as const,
        path: '/about-us',
        name: 'About Rate',
        description: 'Prototype-inherited mainEntityId must be ignored.',
        locale: 'en',
      }
    );
    assert.equal(
      'mainEntity' in staticPageJsonLd(inheritedMainEntityInput),
      false
    );

    const inspectWebApp = staticPageJsonLd({
      type: 'WebPage',
      path: '/inspect',
      name: 'Inspect',
      description: 'Deep Inspect tool.',
      locale: 'en',
      mainEntityId: `${SITE_URL}/inspect#webapp`,
    });
    assert.deepEqual(inspectWebApp.mainEntity, {
      '@id': `${SITE_URL}/inspect#webapp`,
    });

    const versusWithOrg = buildCompareVersusWebPageNode({
      canonicalPath: '/compare/a-vs-b',
      name: 'A vs B',
      description: 'Side-by-side comparison.',
      locale: 'en',
      mainEntityId: `${SITE_URL}/#organization`,
    });
    assert.deepEqual(versusWithOrg.isPartOf, EXPECTED_WEBSITE_REF);
    assert.deepEqual(versusWithOrg.publisher, EXPECTED_ORG_REF);
    assert.deepEqual(versusWithOrg.mainEntity, EXPECTED_ORG_REF);
    assert.notEqual(versusWithOrg.publisher, versusWithOrg.mainEntity);
  });

  it('emits zero bare #organization or #website stubs across all non-homepage JSON-LD builders', () => {
    const dataset = buildDatasetJsonLd({
      path: '/leaderboard',
      name: 'Rate Leaderboard',
      description: 'Verified product rankings in Vietnam.',
      locale: 'en',
    });
    assert.ok(dataset);
    assertNoBareSiteRefs(dataset, 'buildDatasetJsonLd');

    const staticDoc = staticPageJsonLd({
      type: 'AboutPage',
      path: '/about-us',
      name: 'About Rate',
      description: 'Independent reviews.',
      locale: 'en',
      mainEntityId: `${SITE_URL}/#organization`,
    });
    assertNoBareSiteRefs(staticDoc, 'staticPageJsonLd');

    const devDoc = developersWebApiJsonLd({
      locale: 'en',
      name: 'Rate API',
      description: 'Public OpenAPI docs.',
      homeLabel: 'Home',
      developersLabel: 'API',
    });
    assertNoBareSiteRefs(devDoc, 'developersWebApiJsonLd');

    const merchantDoc = buildMerchantDetailJsonLd({
      id: 'tiki-trading',
      locale: 'vi',
      name: 'Tiki Trading',
      homeLabel: 'Trang chu',
      merchantsLabel: 'Nha ban',
    });
    assertNoBareSiteRefs(merchantDoc, 'buildMerchantDetailJsonLd');

    const versusNode = buildCompareVersusWebPageNode({
      canonicalPath: '/compare/iphone-16-vs-galaxy-s25',
      name: 'iPhone 16 vs Galaxy S25',
      description: 'Comparison.',
      locale: 'en',
      mainEntityId: `${SITE_URL}/compare/iphone-16-vs-galaxy-s25#itemlist`,
    });
    assertNoBareSiteRefs(versusNode, 'buildCompareVersusWebPageNode');

    const productDoc = buildProductDetailJsonLd({
      canonicalUrl: `${SITE_URL}/smartphones/iphone-16-pro`,
      locale: 'en',
      name: 'iPhone 16 Pro',
      description: 'Verified review and price history.',
      breadcrumbs: [
        { name: 'Home', item: SITE_URL },
        { name: 'Smartphones', item: `${SITE_URL}/smartphones` },
        {
          name: 'iPhone 16 Pro',
          item: `${SITE_URL}/smartphones/iphone-16-pro`,
        },
      ],
    });
    assertNoBareSiteRefs(productDoc, 'buildProductDetailJsonLd');

    const reviewerDoc = buildReviewerProfileJsonLd({
      slug: 'rtings',
      displayName: 'RTINGS.com',
      hasExpertSource: true,
      expertSourceName: 'RTINGS.com',
      expertSourceDomain: 'rtings.com',
      locale: 'en',
      pageTitle: 'RTINGS.com | Rate',
    });
    assertNoBareSiteRefs(reviewerDoc, 'buildReviewerProfileJsonLd');

    const inspectApp = buildInspectWebApplicationNode({
      locale: 'en',
      metaTitle: 'Deep Inspect | Rate',
      metaDescription: 'Check real prices and review authenticity.',
    });
    assertNoBareSiteRefs(inspectApp, 'buildInspectWebApplicationNode');
    assert.notEqual(
      inspectApp.provider,
      inspectApp.publisher,
      'Inspect WebApplication provider and publisher must be separate fresh objects'
    );

    const businessDoc = buildBusinessDetailJsonLd({
      locale: 'en',
      business: {
        id: 'biz-1',
        slug: 'cellphones-com-vn',
        name: 'CellphoneS',
        legal_name: null,
        primary_type: 'seller',
        business_roles: ['seller'],
        country_code: 'VN',
        website_url: 'https://cellphones.com.vn',
        primary_domain: 'cellphones.com.vn',
        additional_domains: [],
        logo_url: null,
        description: 'Authorized retailer in Vietnam.',
        verification_status: 'verified',
        domain_verified_at: '2026-12-01T00:00:00.000Z',
        verified_at: '2026-12-01T00:00:00.000Z',
        approved_listing_count: 1,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-10T00:00:00.000Z',
      },
      homeLabel: 'Home',
      directoryLabel: 'Businesses',
    });
    assertNoBareSiteRefs(businessDoc, 'buildBusinessDetailJsonLd');
  });

  it('guards all non-homepage source files against bare #organization or #website @id stubs', () => {
    const bareStubRe =
      /\{\s*['"]@id['"]\s*:\s*(?:`[^`]*\/#(?:organization|website)`|['"][^'"]*\/#(?:organization|website)['"])(?:\s+as\s+const)?\s*,?\s*\}/g;

    const files = walkNonTestSourceFiles(webSrcDir);
    assert.ok(
      files.length > 0,
      'must discover source files under apps/web/src'
    );

    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(webSrcDir, file).replace(/\\/g, '/');
      // Homepage `/` renders siteJsonLd() with full Organization and WebSite nodes in the same @graph.
      if (rel === 'app/[locale]/page.tsx') continue;

      const src = readFileSync(file, 'utf8');
      const matches = src.match(bareStubRe);
      if (matches && matches.length > 0) {
        violations.push(`${rel}: ${matches.join(', ')}`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Non-homepage JSON-LD source files must use buildRateOrganizationRef()/buildRateWebSiteRef() instead of bare @id stubs:\n${violations.join('\n')}`
    );
  });
});
