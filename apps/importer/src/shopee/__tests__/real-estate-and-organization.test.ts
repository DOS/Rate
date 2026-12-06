/**
 * Real Estate categories & organization entity_type suite (DOS/Rate#2082):
 * - ProductNormalizer supports `entity_type = 'organization'` and the 4 Real Estate categories
 *   (`real-estate-projects` as `place`, and `real-estate-developers`, `real-estate-contractors`,
 *   `property-management` as `organization`).
 * - Explicit Item/Variant keys work cleanly for Real Estate project unit types (e.g. Studio / 2PN).
 * - EntityMatcher persists `entity_type = 'organization'` and `entity_type = 'place'` accurately.
 * - Publish gate accepts organization drafts without retail listings or place_details.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  CANONICAL_CATEGORY_SLUGS,
  EXPLICIT_KEY_CATEGORY_SLUGS,
  HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ORGANIZATION_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
  ProductNormalizer,
  REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  SIZELESS_CATEGORY_SLUGS,
  TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  detectCategorySlug,
  isAccessoryTitle,
} from '../product-normalizer.js';
import { EntityMatcher } from '../entity-matcher.js';
import { crawledPublishBlockers, WAVE_E_CATEGORY_SLUGS } from '../jobs/publish-masters.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string; code?: string } | null };

interface DbCall {
  table: string;
  op: 'select' | 'upsert' | 'insert' | 'update' | 'rpc';
  payload?: Row;
}

const normalizer = new ProductNormalizer();

function makeRealEstateInput(
  overrides: Partial<ShopeeProduct> & { title: string; categorySlug: string }
): ShopeeProduct {
  return {
    itemId: 're-item-1',
    shopId: 'official-directory',
    url: 'https://vinhomes.vn/vi/vinhomes-grand-park',
    brand: 'Vinhomes',
    priceMin: 0,
    priceMax: 0,
    currency: 'VND',
    historicalSold: 0,
    ratingStar: 0,
    ratingCount: 0,
    images: [],
    models: [],
    attributes: [],
    shop: {
      shopId: 'official-directory',
      name: 'Official Directory',
      isMall: true,
    },
    reviews: [],
    pricesOnly: true,
    ...overrides,
  };
}

function createMockDb(handler: (call: DbCall) => Result | undefined) {
  const calls: DbCall[] = [];
  const run = (call: DbCall): Result => handler(call) ?? { data: null, error: null };
  const builder = (call: DbCall) => {
    const b: Record<string, unknown> = {};
    for (const name of ['eq', 'neq', 'gt', 'gte', 'lte', 'lt', 'in', 'order', 'limit', 'is']) {
      b[name] = () => b;
    }
    b.select = () => b;
    b.maybeSingle = () => Promise.resolve(run(call));
    b.single = () => Promise.resolve(run(call));
    b.then = (resolve: (r: Result) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(run(call)).then(resolve, reject);
    return b;
  };
  const client = {
    from(table: string) {
      const start = (op: DbCall['op'], extra: Partial<DbCall> = {}) => {
        const call: DbCall = { table, op, ...extra };
        calls.push(call);
        return builder(call);
      };
      return {
        select: () => start('select'),
        upsert: (payload: Row) => start('upsert', { payload }),
        insert: (payload: Row) => start('insert', { payload }),
        update: (payload: Row) => start('update', { payload }),
      };
    },
    rpc(fn: string, args: Row) {
      const call: DbCall = { table: fn, op: 'rpc', payload: args };
      calls.push(call);
      return Promise.resolve(run(call));
    },
  } as unknown as RateSupabaseClient;
  return { client, calls };
}

describe('Real Estate categories & organization entity_type (DOS/Rate#2082)', () => {
  it('registers all 4 Real Estate slugs, chains, banks, bank-branches, hosting-providers, and telecom-providers in canonical, place, organization, and sizeless sets', () => {
    assert.equal(CANONICAL_CATEGORY_SLUGS.size, 38);
    assert.deepEqual([...REAL_ESTATE_PLACE_CATEGORY_SLUGS], ['real-estate-projects']);
    assert.deepEqual([...BANK_BRANCH_PLACE_CATEGORY_SLUGS], ['bank-branches']);
    assert.deepEqual([...HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS], ['hosting-providers']);
    assert.deepEqual([...TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS], ['telecom-providers']);
    assert.deepEqual([...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS].sort(), [
      'property-management',
      'real-estate-contractors',
      'real-estate-developers',
    ]);
    assert.equal(PLACE_CATEGORY_SLUGS.has('real-estate-projects'), true);
    assert.equal(PLACE_CATEGORY_SLUGS.has('bank-branches'), true);
    assert.equal(CANONICAL_CATEGORY_SLUGS.has('bank-branches'), true);
    assert.equal(SIZELESS_CATEGORY_SLUGS.has('bank-branches'), true);
    assert.equal(EXPLICIT_KEY_CATEGORY_SLUGS.has('bank-branches'), true);
    assert.equal(WAVE_E_CATEGORY_SLUGS.has('bank-branches'), true);
    assert.equal(ORGANIZATION_CATEGORY_SLUGS.has('bank-branches'), false);
    assert.equal(detectCategorySlug('Sample Branch', 'bank-branches'), 'bank-branches');
    assert.equal(isAccessoryTitle('Ốp lưng chi nhánh', 'bank-branches'), false);
    for (const slug of [
      'real-estate-projects',
      'real-estate-developers',
      'real-estate-contractors',
      'property-management',
    ] as const) {
      assert.equal(CANONICAL_CATEGORY_SLUGS.has(slug), true, slug);
      assert.equal(SIZELESS_CATEGORY_SLUGS.has(slug), true, slug);
      assert.equal(EXPLICIT_KEY_CATEGORY_SLUGS.has(slug), true, slug);
      assert.equal(WAVE_E_CATEGORY_SLUGS.has(slug), true, slug);
      assert.equal(detectCategorySlug('Sample', slug), slug);
      assert.equal(isAccessoryTitle('Ốp lưng dự án', slug), false);
    }
    assert.equal(ORGANIZATION_CATEGORY_SLUGS.has('real-estate-projects'), false);
    assert.equal(ORGANIZATION_CATEGORY_SLUGS.has('real-estate-developers'), true);
    assert.equal(ORGANIZATION_CATEGORY_SLUGS.has('real-estate-contractors'), true);
    assert.equal(ORGANIZATION_CATEGORY_SLUGS.has('property-management'), true);
    assert.equal(ORGANIZATION_CATEGORY_SLUGS.has('chains'), true);
    assert.equal(CANONICAL_CATEGORY_SLUGS.has('chains'), true);
    assert.equal(SIZELESS_CATEGORY_SLUGS.has('chains'), true);
    assert.equal(EXPLICIT_KEY_CATEGORY_SLUGS.has('chains'), true);
    assert.equal(WAVE_E_CATEGORY_SLUGS.has('chains'), true);
    assert.equal(ORGANIZATION_CATEGORY_SLUGS.has('banks'), true);
    assert.equal(CANONICAL_CATEGORY_SLUGS.has('banks'), true);
    assert.equal(SIZELESS_CATEGORY_SLUGS.has('banks'), true);
    assert.equal(EXPLICIT_KEY_CATEGORY_SLUGS.has('banks'), true);
    assert.equal(WAVE_E_CATEGORY_SLUGS.has('banks'), true);
    const normalizedBank = normalizer.normalize(
      makeRealEstateInput({
        categorySlug: 'banks',
        title: 'Vietcombank',
        brand: 'Vietcombank',
        explicitModelKey: 'bank:vietcombank:standard',
        explicitItemName: 'Ngân hàng TMCP Ngoại thương Việt Nam (Vietcombank)',
        explicitVariantName: 'Ngân hàng',
      })
    );
    assert.equal(normalizedBank.category_slug, 'banks');
    assert.equal(normalizedBank.entity_type, 'organization');
  });

  it('normalizes real-estate-projects as entity_type=place and supports explicit unit variants', () => {
    const candidate = normalizer.normalize(
      makeRealEstateInput({
        categorySlug: 'real-estate-projects',
        title: 'Vinhomes Grand Park - Căn hộ 2PN',
        brand: 'Vinhomes',
        explicitModelKey: 'vinhomes:grand-park:2pn',
        explicitVariantName: 'Căn hộ 2PN',
        explicitItemName: 'Vinhomes Grand Park',
        explicitSortOrder: 20,
        metadata: {
          custom_fields: {
            legal_status: 'pink_book_ready',
            total_area_ha: 271,
          },
        },
      })
    );
    assert.equal(candidate.category_slug, 'real-estate-projects');
    assert.equal(candidate.entity_type, 'place');
    assert.equal(candidate.model_key, 'vinhomes:grand-park:2pn');
    assert.equal(candidate.item_key, 'vinhomes:grand-park');
    assert.equal(candidate.variant_key, '2pn');
    assert.equal(candidate.explicit_item_name, 'Vinhomes Grand Park');
    assert.equal(candidate.explicit_variant_name, 'Căn hộ 2PN');
    assert.equal(candidate.sort_order, 20);
    assert.equal(candidate.keyable, true);
    assert.equal(candidate.ram_gb, null);
    assert.equal(candidate.storage_gb, null);
    assert.deepEqual(candidate.specifications.custom_fields, {
      legal_status: 'pink_book_ready',
      total_area_ha: 271,
    });
  });

  it('normalizes real-estate-developers, contractors, and property-management as entity_type=organization', () => {
    const dev = normalizer.normalize(
      makeRealEstateInput({
        categorySlug: 'real-estate-developers',
        title: 'Vinhomes',
        brand: 'Vinhomes',
      })
    );
    assert.equal(dev.entity_type, 'organization');
    assert.equal(dev.brand, 'Vinhomes');
    assert.equal(dev.keyable, true);

    const contractor = normalizer.normalize(
      makeRealEstateInput({
        categorySlug: 'real-estate-contractors',
        title: 'Coteccons',
        brand: 'Coteccons',
        entityType: 'organization',
      })
    );
    assert.equal(contractor.entity_type, 'organization');
    assert.equal(contractor.brand, 'Coteccons');
    assert.equal(contractor.keyable, true);

    const pm = normalizer.normalize(
      makeRealEstateInput({
        categorySlug: 'property-management',
        title: 'Savills Việt Nam',
        brand: 'Savills Việt Nam',
      })
    );
    assert.equal(pm.entity_type, 'organization');
    assert.equal(pm.brand, 'Savills Việt Nam');
    assert.equal(pm.keyable, true);
  });

  it('persists entity_type=organization when EntityMatcher creates a new master_products row', async () => {
    const { client, calls } = createMockDb(call => {
      if (call.table === 'master_products' && call.op === 'select') {
        return { data: null, error: null };
      }
      if (call.table === 'match_master_product' && call.op === 'rpc') {
        return { data: [], error: null };
      }
      if (call.table === 'master_products' && (call.op === 'upsert' || call.op === 'insert')) {
        return { data: [{ id: '11111111-1111-4111-8111-111111111111' }], error: null };
      }
      return { data: null, error: null };
    });

    const matcher = new EntityMatcher(client);
    const candidate = normalizer.normalize(
      makeRealEstateInput({
        categorySlug: 'real-estate-contractors',
        title: 'Coteccons',
        brand: 'Coteccons',
      })
    );
    assert.equal(candidate.name, 'Coteccons');
    const matched = await matcher.resolveOrCreateMasterProduct(
      candidate,
      '22222222-2222-4222-8222-222222222222'
    );
    assert.equal(matched.isNew, true);
    const writeCall = calls.find(
      c => c.table === 'master_products' && (c.op === 'upsert' || c.op === 'insert')
    );
    assert.ok(writeCall?.payload, 'Expected master_products insert/upsert call');
    assert.equal(writeCall.payload.entity_type, 'organization');
  });

  it('allows organization drafts to pass crawledPublishBlockers without retail listings and rejects wrong entity_type', () => {
    const orgBlockers = crawledPublishBlockers(
      {
        id: '33333333-3333-4333-8333-333333333333',
        model_key: 'coteccons:coteccons:unknown',
        slug: 'coteccons',
        name: 'Coteccons',
        brand: 'Coteccons',
        status: 'draft',
        category_id: '44444444-4444-4444-8444-444444444444',
        entity_type: 'organization',
        images: [],
        thumbnail: null,
        specifications: {
          category_slug: 'real-estate-contractors',
          availability: { status: 'Available' },
        },
      },
      {
        categorySlug: 'real-estate-contractors',
        activeListingCount: 0,
        listings: [],
        placeDetail: null,
      }
    );
    assert.deepEqual(orgBlockers, []);

    const wrongEntityBlockers = crawledPublishBlockers(
      {
        id: '33333333-3333-4333-8333-333333333334',
        model_key: 'coteccons:coteccons-bad:unknown',
        slug: 'coteccons-bad',
        name: 'Coteccons',
        brand: 'Coteccons',
        status: 'draft',
        category_id: '44444444-4444-4444-8444-444444444444',
        entity_type: 'product',
        images: [],
        thumbnail: null,
        specifications: {
          category_slug: 'real-estate-contractors',
          availability: { status: 'Available' },
        },
      },
      {
        categorySlug: 'real-estate-contractors',
        activeListingCount: 0,
        listings: [],
        placeDetail: null,
      }
    );
    assert.ok(
      wrongEntityBlockers.some(b => b.includes('must be "organization"')),
      `Expected organization entity_type blocker, got ${JSON.stringify(wrongEntityBlockers)}`
    );

    const projectMissingPlace = crawledPublishBlockers(
      {
        id: '33333333-3333-4333-8333-333333333335',
        model_key: 'vinhomes:vinhomes-grand-park:unknown',
        slug: 'vinhomes-grand-park',
        name: 'Vinhomes Grand Park',
        brand: 'Vinhomes',
        status: 'draft',
        category_id: '44444444-4444-4444-8444-444444444444',
        entity_type: 'place',
        images: [],
        thumbnail: null,
        specifications: {
          category_slug: 'real-estate-projects',
          availability: { status: 'Available' },
        },
      },
      {
        categorySlug: 'real-estate-projects',
        activeListingCount: 0,
        listings: [],
        placeDetail: null,
      }
    );
    assert.ok(
      projectMissingPlace.some(b => b.includes('place_details')),
      `Expected place_details blocker for real-estate-projects, got ${JSON.stringify(projectMissingPlace)}`
    );
  });

  it('normalizes bank-branches as entity_type=place and validates place_details publish gate', () => {
    const branch = normalizer.normalize(
      makeRealEstateInput({
        categorySlug: 'bank-branches',
        title: 'Vietcombank - Chi nhánh Bến Thành',
        brand: '',
        explicitModelKey: 'vietcombank:chi-nhanh-ben-thanh:branch',
        explicitItemName: 'Vietcombank - Chi nhánh Bến Thành',
        explicitVariantName: 'Chi nhánh',
        metadata: {
          custom_fields: {
            branch_type: 'branch',
            atm_24_7: true,
            cdm_deposit: true,
          },
        },
      })
    );
    assert.equal(branch.category_slug, 'bank-branches');
    assert.equal(branch.entity_type, 'place');
    assert.equal(branch.brand, 'Vietcombank');
    assert.equal(branch.model_key, 'vietcombank:chi-nhanh-ben-thanh:branch');
    assert.equal(branch.keyable, true);
    assert.deepEqual(branch.specifications.custom_fields, {
      branch_type: 'branch',
      atm_24_7: true,
      cdm_deposit: true,
    });

    const branchDraftRow = {
      id: '33333333-3333-4333-8333-333333333336',
      model_key: 'vietcombank:chi-nhanh-ben-thanh:branch',
      slug: 'vietcombank-chi-nhanh-ben-thanh-branch',
      name: 'Vietcombank - Chi nhánh Bến Thành',
      brand: 'Vietcombank',
      status: 'draft',
      category_id: '44444444-4444-4444-8444-444444444444',
      entity_type: 'place',
      images: [],
      thumbnail: null,
      specifications: {
        category_slug: 'bank-branches',
        availability: { status: 'Available' },
      },
    };
    const missingPlace = crawledPublishBlockers(branchDraftRow, {
      categorySlug: 'bank-branches',
      activeListingCount: 0,
      listings: [],
      placeDetail: null,
    });
    assert.ok(missingPlace.some(b => b.includes('place_details')));

    const validPlaceBlockers = crawledPublishBlockers(branchDraftRow, {
      categorySlug: 'bank-branches',
      activeListingCount: 0,
      listings: [],
      placeDetail: {
        master_id: '33333333-3333-4333-8333-333333333336',
        place_key: 'vn-ho-chi-minh-vietcombank-ben-thanh',
        branch_group_key: 'vietcombank-ben-thanh',
        province_code: 'ho-chi-minh',
      },
    });
    assert.deepEqual(validPlaceBlockers, []);
  });

  it('normalizes hosting-providers and telecom-providers as organization with explicitModelKey and publish readiness', () => {
    for (const slug of ['hosting-providers', 'telecom-providers'] as const) {
      assert.equal(ORGANIZATION_CATEGORY_SLUGS.has(slug), true, slug);
      assert.equal(CANONICAL_CATEGORY_SLUGS.has(slug), true, slug);
      assert.equal(SIZELESS_CATEGORY_SLUGS.has(slug), true, slug);
      assert.equal(EXPLICIT_KEY_CATEGORY_SLUGS.has(slug), true, slug);
      assert.equal(WAVE_E_CATEGORY_SLUGS.has(slug), true, slug);
      assert.equal(detectCategorySlug('Provider', slug), slug);
      assert.equal(isAccessoryTitle('Ốp lưng nhà cung cấp', slug), false);
    }

    const hostingOrg = normalizer.normalize(
      makeRealEstateInput({
        categorySlug: 'hosting-providers',
        title: 'VinaHost vn_hosting_vps Thành lập 2008 Trụ sở TP.HCM SLA 99.9% Tier-3 IPv6 24/7',
        brand: 'VinaHost',
        explicitModelKey: 'provider:vinahost:hosting',
        explicitItemName: 'VinaHost',
        explicitVariantName: 'Nhà cung cấp',
      })
    );
    assert.equal(hostingOrg.category_slug, 'hosting-providers');
    assert.equal(hostingOrg.entity_type, 'organization');
    assert.equal(hostingOrg.model_key, 'provider:vinahost:hosting');
    assert.equal(hostingOrg.specifications.custom_fields?.hosting_provider_type, 'vn_hosting_vps');
    assert.equal(hostingOrg.specifications.custom_fields?.founded_year, 2008);
    assert.equal(hostingOrg.specifications.custom_fields?.sla_uptime_pct, 99.9);
    assert.equal(hostingOrg.specifications.custom_fields?.tier3_datacenter, true);
    assert.equal(hostingOrg.specifications.custom_fields?.ipv6_support, true);
    assert.equal(hostingOrg.specifications.custom_fields?.support_24_7, true);

    const telecomOrg = normalizer.normalize(
      makeRealEstateInput({
        categorySlug: 'telecom-providers',
        title:
          'Viettel Telecom full_service_carrier Thành lập 1989 Trụ sở Hà Nội Hotline 18008168 AS7552',
        brand: 'Viettel Telecom',
        explicitModelKey: 'provider:viettel-telecom:telecom',
        explicitItemName: 'Viettel Telecom',
        explicitVariantName: 'Nhà mạng',
      })
    );
    assert.equal(telecomOrg.category_slug, 'telecom-providers');
    assert.equal(telecomOrg.entity_type, 'organization');
    assert.equal(telecomOrg.model_key, 'provider:viettel-telecom:telecom');
    assert.equal(
      telecomOrg.specifications.custom_fields?.telecom_provider_type,
      'full_service_carrier'
    );
    assert.equal(telecomOrg.specifications.custom_fields?.founded_year, 1989);
    assert.equal(telecomOrg.specifications.custom_fields?.hotline, '18008168');
    assert.equal(telecomOrg.specifications.custom_fields?.asn_number, 'AS7552');

    const orgDraft = {
      id: '33333333-3333-4333-8333-333333333339',
      model_key: 'provider:vinahost:hosting',
      slug: 'vinahost',
      name: 'VinaHost',
      brand: 'VinaHost',
      status: 'draft',
      category_id: '44444444-4444-4444-8444-444444444449',
      entity_type: 'organization',
      images: [],
      thumbnail: null,
      specifications: {
        category_slug: 'hosting-providers',
        availability: { status: 'Available' },
      },
    };
    assert.deepEqual(
      crawledPublishBlockers(orgDraft, {
        categorySlug: 'hosting-providers',
        activeListingCount: 0,
        listings: [],
        placeDetail: null,
      }),
      []
    );
  });
});
