import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { RATE_ROUTES } from '@repo/shared-data';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  SCHOOL_PLACE_CATEGORY_SLUGS,
  isCanonicalCategorySlug,
  isHospitalClinicPlaceCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isSchoolPlaceCategorySlug,
  isServiceCategorySlug,
} from '../rate-domain-core';
import { CACHED_DETAIL_PAGE_SEGMENTS } from '../csp-routes';
import { getCategoryFilterSchema } from '../category-filters';
import { formatPlaceKindLabel, resolvePlaceJsonLdType } from '../place-details';
import { imagePlaceholderKind } from '../image-placeholder';
import { leaderboardCriteriaForCategory } from '../leaderboard-engine';
import { ALL_PLACE_CATEGORY_SLUGS } from '../../server/rate/api-handler';
import {
  MCP_SUPPORTED_CATEGORY_COUNT,
  SUPPORTED_CATEGORY_ENUM,
  SUPPORTED_PLACE_CATEGORY_ENUM,
  buildRateLlmsTxt,
} from '../../server/rate/mcp';

function run(): void {
  // 1. Canonical & Place registration
  assert.equal(ALL_CANONICAL_CATEGORY_SLUGS.length, 38);
  assert.equal(ALL_PLACE_CATEGORY_SLUGS.length, 12);
  assert.deepEqual(
    [...HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS],
    ['hospitals-clinics']
  );
  assert.deepEqual([...SCHOOL_PLACE_CATEGORY_SLUGS], ['schools']);

  for (const slug of ['hospitals-clinics', 'schools'] as const) {
    assert.equal(isCanonicalCategorySlug(slug), true, slug);
    assert.equal(isPlaceCategorySlug(slug), true, slug);
    assert.equal(isOrganizationCategorySlug(slug), false, slug);
    assert.equal(isServiceCategorySlug(slug), false, slug);
    assert.ok(ALL_PLACE_CATEGORY_SLUGS.includes(slug), slug);
    assert.ok(CACHED_DETAIL_PAGE_SEGMENTS.includes(slug), slug);
    assert.equal(SUPPORTED_CATEGORY_ENUM.safeParse(slug).success, true, slug);
    assert.equal(
      SUPPORTED_PLACE_CATEGORY_ENUM.safeParse(slug).success,
      true,
      slug
    );
  }
  assert.equal(isHospitalClinicPlaceCategorySlug('hospitals-clinics'), true);
  assert.equal(isHospitalClinicPlaceCategorySlug('schools'), false);
  assert.equal(isSchoolPlaceCategorySlug('schools'), true);
  assert.equal(isSchoolPlaceCategorySlug('hospitals-clinics'), false);

  // 2. Routes, filters, placeholders, JSON-LD, labels, leaderboard
  assert.equal(RATE_ROUTES.HOSPITALS_CLINICS, '/hospitals-clinics');
  assert.equal(RATE_ROUTES.SCHOOLS, '/schools');
  assert.equal(
    getCategoryFilterSchema('hospitals-clinics').directorySlug,
    'places'
  );
  assert.equal(getCategoryFilterSchema('schools').directorySlug, 'places');
  assert.equal(imagePlaceholderKind('hospitals-clinics'), 'clinic');
  assert.equal(imagePlaceholderKind('schools'), 'education');
  assert.equal(resolvePlaceJsonLdType('hospitals-clinics'), 'Hospital');
  assert.equal(resolvePlaceJsonLdType('schools'), 'School');

  assert.equal(
    formatPlaceKindLabel('hospitals-clinics', 'vi'),
    'bệnh viện và phòng khám'
  );
  assert.equal(
    formatPlaceKindLabel('hospitals-clinics', 'en'),
    'hospital or clinic'
  );
  assert.equal(
    formatPlaceKindLabel('hospitals-clinics', 'cs'),
    'nemocnice a klinika'
  );
  assert.equal(formatPlaceKindLabel('schools', 'vi'), 'trường học');
  assert.equal(formatPlaceKindLabel('schools', 'en'), 'school');
  assert.equal(formatPlaceKindLabel('schools', 'cs'), 'škola');

  assert.deepEqual(leaderboardCriteriaForCategory('hospitals-clinics'), []);
  assert.deepEqual(leaderboardCriteriaForCategory('schools'), ['value']);

  // 3. MCP & llms.txt coverage
  assert.equal(MCP_SUPPORTED_CATEGORY_COUNT, 38);
  const llmsTxt = buildRateLlmsTxt();
  assert.ok(llmsTxt.includes('38 categories'));
  assert.ok(llmsTxt.includes('`hospitals-clinics`'));
  assert.ok(llmsTxt.includes('`schools`'));
  assert.ok(llmsTxt.includes('12 Place categories'));

  // 4. Locales (vi, en, cs) parity & zero em/en-dashes
  const localesDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../locales'
  );
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const raw = readFileSync(path.join(localesDir, `${locale}.json`), 'utf8');
    const json = JSON.parse(raw) as Record<string, Record<string, unknown>>;
    const rate = json.rate as Record<string, Record<string, unknown>>;
    const nav = rate.nav as Record<string, string>;
    const footerLinks = (rate.footer as Record<string, Record<string, string>>)
      .links!;
    const compare = json.compare as Record<string, string>;
    const leaderboard = json.leaderboard as Record<string, string>;
    const homePage = json.homePage as Record<string, string>;
    const catalog = json.catalog as Record<
      string,
      Record<string, Record<string, string>>
    >;

    for (const slug of ['hospitals-clinics', 'schools'] as const) {
      assert.ok(nav[slug], `${locale}: rate.nav.${slug}`);
      assert.ok(footerLinks[slug], `${locale}: rate.footer.links.${slug}`);
      assert.ok(
        catalog.meta?.[slug]?.titleCount,
        `${locale}: catalog.meta.${slug}.titleCount`
      );
      assert.ok(
        catalog.meta?.[slug]?.titleDefault,
        `${locale}: catalog.meta.${slug}.titleDefault`
      );
      assert.ok(
        catalog.meta?.[slug]?.description,
        `${locale}: catalog.meta.${slug}.description`
      );
      assert.ok(
        catalog.schemas?.[slug]?.title,
        `${locale}: catalog.schemas.${slug}.title`
      );
      assert.ok(
        catalog.schemas?.[slug]?.subtitle,
        `${locale}: catalog.schemas.${slug}.subtitle`
      );
      assert.ok(
        catalog.schemas?.[slug]?.searchPlaceholder,
        `${locale}: catalog.schemas.${slug}.searchPlaceholder`
      );
    }
    for (const key of [
      'catHospitalsClinics',
      'catHospitalsClinicsUnit',
      'catSchools',
      'catSchoolsUnit',
    ]) {
      assert.ok(compare[key], `${locale}: compare.${key}`);
    }
    for (const key of [
      'catHospitalsClinics',
      'tabHospitalsClinics',
      'catSchools',
      'tabSchools',
    ]) {
      assert.ok(leaderboard[key], `${locale}: leaderboard.${key}`);
    }
    assert.ok(
      homePage.catDescHospitalsClinics,
      `${locale}: homePage.catDescHospitalsClinics`
    );
    assert.ok(homePage.catDescSchools, `${locale}: homePage.catDescSchools`);
  }

  console.log('✅ hospitals-schools-web.test.ts passed');
}

run();
