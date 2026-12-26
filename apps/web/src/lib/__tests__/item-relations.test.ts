import assert from 'node:assert/strict';
import {
  EMPTY_ITEM_RELATIONS,
  ITEM_RELATIONS_MISSING_SCHEMA_CODES,
  getCachedCategoryRelationFacets,
  getCachedItemRelations,
  getItemIdsByRelationFilters,
  isItemRelationsMissingSchemaError,
  normalizeCategoryRelationFacets,
  normalizeItemRelationsPayload,
  parseActiveRelationFilters,
  sanitizeRelationSourceUrl,
} from '../item-relations';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const PROJECT_ITEM_A = '11111111-1111-4111-8111-111111112082';
const PROJECT_ITEM_B = '11111111-1111-4111-8111-111111112083';
const DEV_ITEM_ID = '22222222-2222-4222-8222-222222222082';
const CONTRACTOR_ITEM_ID = '33333333-3333-4333-8333-333333332082';
const ORG_MASTER_ID = '44444444-4444-4444-8444-444444442082';
const ORG_ITEM_ID = '55555555-5555-4555-8555-555555552082';
const PROD_MASTER_ID = '66666666-6666-4666-8666-666666662082';
const PROD_LISTING_ID = '77777777-7777-4777-8777-777777772082';
const ARRAY_PAYLOAD_ITEM_ID = '88888888-8888-4888-8888-888888882789';

function toNullProtoRecord<T extends Record<string, unknown>>(obj: T): T {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? toNullProtoRecord(item as Record<string, unknown>)
          : item
      );
    } else if (v && typeof v === 'object') {
      out[k] = toNullProtoRecord(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

async function main() {
  console.warn(
    '🧪 Item relations & item-direct community reviews suite (#2082)'
  );

  // 1. Missing-schema error codes helper.
  for (const code of [
    '42883',
    '42P01',
    '42703',
    'PGRST200',
    'PGRST202',
    'PGRST204',
    'PGRST205',
  ]) {
    assert.ok(ITEM_RELATIONS_MISSING_SCHEMA_CODES.has(code), code);
    assert.equal(isItemRelationsMissingSchemaError({ code }), true, code);
  }
  for (const outageCode of ['42501', '08006', '57P01', 'PGRST301', undefined]) {
    assert.equal(
      isItemRelationsMissingSchemaError({ code: outageCode }),
      false,
      String(outageCode)
    );
  }

  // 2. Source URL hardening.
  assert.equal(
    sanitizeRelationSourceUrl('https://vinhomes.vn/vi/vinhomes-grand-park'),
    'https://vinhomes.vn/vi/vinhomes-grand-park'
  );
  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://user:pass@example.com',
    'ftp://example.com',
    '',
    null,
  ]) {
    assert.equal(sanitizeRelationSourceUrl(bad), null);
  }

  // 3. Relation URL query filter parsing.
  const parsedFilters = parseActiveRelationFilters({
    rel_developed_by: 'vinhomes,masterise-homes,bad/slug',
    rel_built_by: [CONTRACTOR_ITEM_ID, 'coteccons'],
    rel_unknown_type: 'ignored',
    q: 'grand park',
  });
  assert.deepEqual(parsedFilters, {
    developed_by: ['vinhomes', 'masterise-homes'],
    built_by: [CONTRACTOR_ITEM_ID, 'coteccons'],
  });

  // 4. Payload & facet normalizers (exact DOS/DOS.Me#2075 SQL JSONB shapes,
  //    sorting, multi-role dedup, rating bounds <= 5, unsafe URL stripping).
  const rawPayload = {
    forward: [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        relation_type: 'built_by',
        forward_label_vi: 'Nhà thầu xây dựng',
        forward_label_en: 'Contractor',
        is_clickable_field: true,
        display_order: 2,
        role_label: 'Tổng thầu phần thân',
        phase_or_scope: 'Phân khu Rainbow',
        is_primary: true,
        sort_order: 1,
        confidence: 0.95,
        source_url: 'javascript:alert(1)',
        item: {
          id: CONTRACTOR_ITEM_ID,
          item_key: 'real-estate-contractors:coteccons',
          slug: 'coteccons',
          name: 'Coteccons',
          brand: 'Coteccons',
          category_slug: 'real-estate-contractors',
          category_name: 'Nhà thầu xây dựng',
          entity_type: 'organization',
          thumbnail: null,
          expert_rating: 4.3,
          user_rating_weighted: 4.1,
          rating_score: 4.18,
          authentic_review_count: 14,
        },
      },
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        relation_type: 'built_by',
        forward_label_vi: 'Nhà thầu xây dựng',
        forward_label_en: 'Contractor',
        is_clickable_field: true,
        display_order: 2,
        role_label: 'Tổng thầu phần móng',
        phase_or_scope: 'Phân khu Rainbow',
        is_primary: false,
        sort_order: 2,
        confidence: 0.9,
        source_url: null,
        item: {
          id: CONTRACTOR_ITEM_ID,
          item_key: 'real-estate-contractors:coteccons',
          slug: 'coteccons',
          name: 'Coteccons',
          brand: 'Coteccons',
          category_slug: 'real-estate-contractors',
          category_name: 'Nhà thầu xây dựng',
          entity_type: 'organization',
          thumbnail: null,
          expert_rating: 4.3,
          user_rating_weighted: 4.1,
          rating_score: 4.18,
          authentic_review_count: 14,
        },
      },
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        relation_type: 'developed_by',
        forward_label_vi: 'Chủ đầu tư',
        forward_label_en: 'Developer',
        is_clickable_field: true,
        display_order: 1,
        role_label: null,
        phase_or_scope: null,
        is_primary: true,
        sort_order: 0,
        confidence: 1,
        source_url: 'https://vinhomes.vn/vi/vinhomes-grand-park',
        item: {
          id: DEV_ITEM_ID,
          item_key: 'real-estate-developers:vinhomes',
          slug: 'vinhomes',
          name: 'Vinhomes',
          brand: 'Vinhomes',
          category_slug: 'real-estate-developers',
          category_name: 'Chủ đầu tư bất động sản',
          entity_type: 'organization',
          thumbnail: 'https://cdn.example.com/vinhomes.png',
          expert_rating: 4.5,
          user_rating_weighted: 4.2,
          rating_score: 4.31,
          authentic_review_count: 42,
        },
      },
    ],
    reverse: [
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        relation_type: 'developed_by',
        reverse_label_vi: 'Dự án đã phát triển',
        reverse_label_en: 'Developed Projects',
        display_order: 1,
        role_label: null,
        phase_or_scope: 'Toàn khu',
        is_primary: true,
        sort_order: 0,
        confidence: 1,
        source_url: null,
        item: {
          id: PROJECT_ITEM_A,
          item_key: 'real-estate-projects:vinhomes-grand-park',
          slug: 'vinhomes-grand-park',
          name: 'Vinhomes Grand Park',
          brand: 'Vinhomes',
          category_slug: 'real-estate-projects',
          category_name: 'Dự án bất động sản',
          entity_type: 'place',
          thumbnail: null,
          expert_rating: 4.2,
          user_rating_weighted: 4.0,
          rating_score: 4.08,
          authentic_review_count: 19,
          min_price: 2_400_000_000,
          max_price: 6_500_000_000,
        },
      },
    ],
    reverse_stats: [
      {
        relation_type: 'developed_by',
        reverse_label_vi: 'Dự án đã phát triển',
        reverse_label_en: 'Developed Projects',
        display_order: 1,
        item_count: 3,
        relation_count: 4,
        avg_expert_rating: 4.3,
        avg_user_rating: 4.1,
        total_authentic_reviews: 57,
      },
    ],
  };

  const normalized = normalizeItemRelationsPayload(rawPayload);
  assert.equal(normalized.forward.length, 3);
  assert.equal(normalized.forward[0]!.relation_type, 'developed_by');
  assert.equal(normalized.forward[0]!.item.slug, 'vinhomes');
  assert.equal(normalized.forward[0]!.item.brand, 'Vinhomes');
  assert.equal(normalized.forward[0]!.confidence, 1);
  assert.equal(
    normalized.forward[0]!.source_url,
    'https://vinhomes.vn/vi/vinhomes-grand-park'
  );
  assert.equal(normalized.forward[1]!.relation_type, 'built_by');
  assert.equal(normalized.forward[1]!.role_label, 'Tổng thầu phần thân');
  assert.equal(normalized.forward[1]!.source_url, null);
  assert.equal(normalized.forward[2]!.role_label, 'Tổng thầu phần móng');
  assert.equal(normalized.reverse.length, 1);
  assert.equal(normalized.reverse[0]!.item.slug, 'vinhomes-grand-park');
  assert.equal(normalized.reverse[0]!.item.min_price, 2_400_000_000);
  assert.equal(normalized.reverse_stats.length, 1);
  assert.equal(normalized.reverse_stats[0]!.item_count, 3);
  assert.equal(normalized.reverse_stats[0]!.relation_count, 4);
  assert.equal(normalized.reverse_stats[0]!.display_order, 1);

  // Rating bounds (P3-2): values > 5 (e.g. mistakenly passed 0-10) must drop to null.
  const outOfRange = normalizeItemRelationsPayload({
    forward: [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
        relation_type: 'developed_by',
        forward_label_vi: 'Chủ đầu tư',
        forward_label_en: 'Developer',
        is_clickable_field: true,
        display_order: 1,
        item: {
          id: DEV_ITEM_ID,
          slug: 'vinhomes',
          name: 'Vinhomes',
          expert_rating: 8.5,
          user_rating_weighted: 5.5,
          rating_score: 0,
          authentic_review_count: 10,
        },
      },
    ],
    reverse: [],
    reverse_stats: [],
  });
  assert.equal(outOfRange.forward[0]!.item.expert_rating, null);
  assert.equal(outOfRange.forward[0]!.item.user_rating_weighted, null);
  assert.equal(outOfRange.forward[0]!.item.rating_score, null);

  const rawFacetsInput = [
    {
      relation_type: 'built_by',
      forward_label_vi: 'Nhà thầu xây dựng',
      forward_label_en: 'Contractor',
      display_order: 2,
      targets: [
        {
          item_id: CONTRACTOR_ITEM_ID,
          slug: 'coteccons',
          name: 'Coteccons',
          category_slug: 'real-estate-contractors',
          expert_rating: 4.3,
          rating_score: 4.2,
          count: 5,
        },
      ],
    },
    {
      relation_type: 'developed_by',
      forward_label_vi: 'Chủ đầu tư',
      forward_label_en: 'Developer',
      display_order: 1,
      targets: [
        {
          item_id: DEV_ITEM_ID,
          slug: 'vinhomes',
          name: 'Vinhomes',
          category_slug: 'real-estate-developers',
          expert_rating: 4.5,
          rating_score: 4.3,
          count: 8,
        },
      ],
    },
  ];
  const normalizedFacets = normalizeCategoryRelationFacets(rawFacetsInput);
  assert.equal(normalizedFacets.length, 2);
  assert.equal(normalizedFacets[0]!.relation_type, 'developed_by');
  assert.equal(normalizedFacets[0]!.targets[0]!.item_id, DEV_ITEM_ID);
  assert.equal(normalizedFacets[0]!.targets[0]!.count, 8);
  assert.equal(normalizedFacets[0]!.targets[0]!.rating_score, 4.3);
  assert.equal(normalizedFacets[1]!.relation_type, 'built_by');

  // 4b. Plain-record and own-property hardening (#2789).
  assert.equal(isItemRelationsMissingSchemaError([]), false);
  assert.equal(
    isItemRelationsMissingSchemaError(Object.assign([], { code: 'PGRST202' })),
    false
  );
  assert.equal(isItemRelationsMissingSchemaError(null), false);
  assert.equal(isItemRelationsMissingSchemaError(undefined), false);
  assert.equal(isItemRelationsMissingSchemaError('PGRST202'), false);
  assert.equal(
    isItemRelationsMissingSchemaError(Object.create({ code: 'PGRST202' })),
    false
  );
  assert.equal(
    isItemRelationsMissingSchemaError(
      Object.assign(Object.create({ code: 'PGRST202' }), { code: undefined })
    ),
    false
  );
  for (const code of ITEM_RELATIONS_MISSING_SCHEMA_CODES) {
    assert.equal(
      isItemRelationsMissingSchemaError(
        Object.assign(Object.create(null), { code })
      ),
      true,
      `null-prototype error with ${code} must be recognized`
    );
  }

  // Array-shaped & prototype-inherited payloads/entries/summaries are rejected.
  assert.deepEqual(normalizeItemRelationsPayload([]), EMPTY_ITEM_RELATIONS);
  assert.deepEqual(
    normalizeItemRelationsPayload(Object.assign([], rawPayload)),
    EMPTY_ITEM_RELATIONS
  );
  assert.deepEqual(
    normalizeItemRelationsPayload(Object.create(rawPayload)),
    EMPTY_ITEM_RELATIONS
  );

  const validForwardEntry = rawPayload.forward[2]!;
  const validReverseEntry = rawPayload.reverse[0]!;
  const validStatsEntry = rawPayload.reverse_stats[0]!;

  assert.deepEqual(
    normalizeItemRelationsPayload({
      forward: [
        Object.assign([], validForwardEntry),
        Object.create(validForwardEntry),
        {
          ...validForwardEntry,
          item: Object.assign([], validForwardEntry.item),
        },
        {
          ...validForwardEntry,
          item: Object.create(validForwardEntry.item),
        },
      ],
      reverse: [
        Object.assign([], validReverseEntry),
        Object.create(validReverseEntry),
        {
          ...validReverseEntry,
          item: Object.assign([], validReverseEntry.item),
        },
        {
          ...validReverseEntry,
          item: Object.create(validReverseEntry.item),
        },
      ],
      reverse_stats: [
        Object.assign([], validStatsEntry),
        Object.create(validStatsEntry),
      ],
    }),
    EMPTY_ITEM_RELATIONS
  );

  // Custom-prototype objects (even with own fields) are rejected as non-plain records (#3078).
  const customProtoForward = Object.assign(
    Object.create({ role_label: 'Inherited Role' }),
    {
      relation_type: 'developed_by',
      item: {
        id: DEV_ITEM_ID,
        slug: 'vinhomes',
        name: 'Vinhomes',
      },
    }
  );
  assert.deepEqual(
    normalizeItemRelationsPayload({
      forward: [customProtoForward],
      reverse: [],
      reverse_stats: [],
    }),
    EMPTY_ITEM_RELATIONS
  );

  // Own plain-object entries ignore Object.prototype-inherited optional fields and fall back cleanly.
  const protoOptionalProps: Record<string, unknown> = {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa8',
    role_label: 'Inherited Role',
    phase_or_scope: 'Inherited Scope',
    forward_label_vi: 'Inherited VI',
    forward_label_en: 'Inherited EN',
    reverse_label_vi: 'Inherited Rev VI',
    reverse_label_en: 'Inherited Rev EN',
    is_clickable_field: false,
    display_order: 99,
    is_primary: true,
    sort_order: 77,
    confidence: 0.4,
    source_url: 'https://inherited.example/forward',
    item_key: 'inherited:key',
    brand: 'Inherited Brand',
    category_slug: 'banks',
    category_name: 'Inherited Cat',
    entity_type: 'place',
    thumbnail: 'https://inherited.example/thumb.png',
    expert_rating: 4.9,
    user_rating_weighted: 4.8,
    rating_score: 4.7,
    authentic_review_count: 99,
    min_price: 1_000_000,
    max_price: 2_000_000,
    relation_count: 99,
    avg_expert_rating: 4.6,
    avg_user_rating: 4.4,
    total_authentic_reviews: 500,
  };
  const objProto = Object.prototype as Record<string, unknown>;
  const savedProtoDescs = Object.keys(protoOptionalProps).map(
    (k) => [k, Object.getOwnPropertyDescriptor(objProto, k)] as const
  );

  let ownOnlyNormalized: ReturnType<typeof normalizeItemRelationsPayload>;
  try {
    for (const [k, v] of Object.entries(protoOptionalProps)) {
      Object.defineProperty(objProto, k, {
        value: v,
        writable: true,
        configurable: true,
      });
    }
    ownOnlyNormalized = normalizeItemRelationsPayload({
      forward: [
        {
          relation_type: 'developed_by',
          item: {
            id: DEV_ITEM_ID,
            slug: 'vinhomes',
            name: 'Vinhomes',
          },
        },
      ],
      reverse: [
        {
          relation_type: 'developed_by',
          item: {
            id: PROJECT_ITEM_A,
            slug: 'vinhomes-grand-park',
            name: 'Vinhomes Grand Park',
          },
        },
      ],
      reverse_stats: [
        {
          relation_type: 'developed_by',
          item_count: 2,
        },
      ],
    });
  } finally {
    for (const [k, desc] of savedProtoDescs) {
      if (desc) {
        Object.defineProperty(objProto, k, desc);
      } else {
        delete objProto[k];
      }
    }
  }
  assert.equal(ownOnlyNormalized.forward.length, 1);
  assert.equal(ownOnlyNormalized.forward[0]!.role_label, null);
  assert.equal(ownOnlyNormalized.forward[0]!.phase_or_scope, null);
  assert.equal(ownOnlyNormalized.forward[0]!.is_primary, false);
  assert.equal(ownOnlyNormalized.forward[0]!.sort_order, 0);
  assert.equal(ownOnlyNormalized.forward[0]!.confidence, null);
  assert.equal(ownOnlyNormalized.forward[0]!.source_url, null);
  assert.equal(ownOnlyNormalized.forward[0]!.item.brand, null);
  assert.equal(ownOnlyNormalized.forward[0]!.item.category_slug, null);
  assert.equal(ownOnlyNormalized.forward[0]!.item.entity_type, 'product');
  assert.equal(ownOnlyNormalized.forward[0]!.item.expert_rating, null);
  assert.equal(ownOnlyNormalized.forward[0]!.item.authentic_review_count, 0);

  assert.equal(ownOnlyNormalized.reverse.length, 1);
  assert.equal(ownOnlyNormalized.reverse[0]!.role_label, null);
  assert.equal(ownOnlyNormalized.reverse[0]!.source_url, null);
  assert.equal(ownOnlyNormalized.reverse[0]!.item.min_price, null);
  assert.equal(ownOnlyNormalized.reverse[0]!.item.max_price, null);

  assert.equal(ownOnlyNormalized.reverse_stats.length, 1);
  assert.equal(ownOnlyNormalized.reverse_stats[0]!.relation_count, 2);
  assert.equal(ownOnlyNormalized.reverse_stats[0]!.avg_expert_rating, null);
  assert.equal(ownOnlyNormalized.reverse_stats[0]!.avg_user_rating, null);
  assert.equal(ownOnlyNormalized.reverse_stats[0]!.total_authentic_reviews, 0);

  // Null-prototype payload, entries, and summaries normalize with exact parity.
  const nullProtoPayload = toNullProtoRecord(rawPayload);
  assert.deepEqual(normalizeItemRelationsPayload(nullProtoPayload), normalized);

  // Facets: array-shaped, prototype-inherited, and null-prototype parity.
  assert.deepEqual(
    normalizeCategoryRelationFacets([
      Object.assign([], rawFacetsInput[0]!),
      Object.create(rawFacetsInput[0]!),
      {
        ...rawFacetsInput[0]!,
        targets: [
          Object.assign([], rawFacetsInput[0]!.targets[0]!),
          Object.create(rawFacetsInput[0]!.targets[0]!),
        ],
      },
    ]),
    []
  );
  const nullProtoFacets = rawFacetsInput.map((entry) =>
    toNullProtoRecord(entry)
  );
  assert.deepEqual(
    normalizeCategoryRelationFacets(nullProtoFacets),
    normalizedFacets
  );

  // Search/filter record guards.
  assert.deepEqual(
    parseActiveRelationFilters(
      Object.assign([], {
        rel_developed_by: 'vinhomes',
      }) as unknown as Record<string, string | string[] | undefined>
    ),
    {}
  );
  assert.deepEqual(
    parseActiveRelationFilters(
      Object.create({ rel_developed_by: 'vinhomes' }) as Record<
        string,
        string | string[] | undefined
      >
    ),
    {}
  );
  assert.deepEqual(
    parseActiveRelationFilters(
      Object.assign(Object.create(null), {
        rel_developed_by: 'vinhomes,masterise-homes,bad/slug',
        rel_built_by: [CONTRACTOR_ITEM_ID, 'coteccons'],
      }) as Record<string, string | string[] | undefined>
    ),
    parsedFilters
  );

  // 5. Live RPC + relation filter + item-direct community reviews via stubbed fetch.
  const {
    RateDataUnavailableError,
    getMasterProductReviewsPage,
    getMasterProductReviewStarCounts,
  } = await import('../rate-api');

  let rpcErrorMode: { status: number; code: string; message: string } | null =
    null;
  let rpcArrayErrorMode = false;
  let rpcArrayPayloadMode = false;
  let itemRelationsTableError: {
    status: number;
    code: string;
    message: string;
  } | null = null;
  let itemRelationsArrayErrorMode = false;
  let mixedArrayRowsMode = false;
  let reviewsItemIdMissingSchema = false;
  let masterProductsOutage = false;

  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const parsed = new URL(urlStr);
    const method = (init?.method ?? 'GET').toUpperCase();
    const okJson = (body: unknown, extraHeaders: Record<string, string> = {}) =>
      new Response(body === null ? null : JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json', ...extraHeaders },
      });

    if (parsed.pathname === '/rest/v1/rpc/get_item_relations') {
      if (rpcArrayErrorMode) {
        return new Response(
          JSON.stringify([{ code: 'PGRST202', message: 'array error' }]),
          {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      if (rpcArrayPayloadMode) {
        return okJson([]);
      }
      if (rpcErrorMode) {
        return new Response(
          JSON.stringify({
            code: rpcErrorMode.code,
            message: rpcErrorMode.message,
          }),
          {
            status: rpcErrorMode.status,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      return okJson(rawPayload);
    }

    if (parsed.pathname === '/rest/v1/rpc/get_category_relation_facets') {
      if (rpcArrayErrorMode) {
        return new Response(
          JSON.stringify([{ code: 'PGRST202', message: 'array error' }]),
          {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      if (rpcErrorMode) {
        return new Response(
          JSON.stringify({
            code: rpcErrorMode.code,
            message: rpcErrorMode.message,
          }),
          {
            status: rpcErrorMode.status,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      if (mixedArrayRowsMode) {
        return okJson([
          ['bad-facet-row'],
          {
            relation_type: 'developed_by',
            forward_label_vi: 'Chủ đầu tư',
            forward_label_en: 'Developer',
            display_order: 1,
            targets: [
              ['bad-target-row'],
              {
                item_id: DEV_ITEM_ID,
                slug: 'vinhomes',
                name: 'Vinhomes',
                category_slug: 'real-estate-developers',
                expert_rating: 4.5,
                rating_score: 4.3,
                count: 8,
              },
            ],
          },
        ]);
      }
      return okJson([
        {
          relation_type: 'developed_by',
          forward_label_vi: 'Chủ đầu tư',
          forward_label_en: 'Developer',
          display_order: 1,
          targets: [
            {
              item_id: DEV_ITEM_ID,
              slug: 'vinhomes',
              name: 'Vinhomes',
              category_slug: 'real-estate-developers',
              expert_rating: 4.5,
              rating_score: 4.3,
              count: 8,
            },
          ],
        },
      ]);
    }

    if (parsed.pathname === '/rest/v1/items') {
      const idFilter = parsed.searchParams.get('id');
      if (idFilter === `eq.${ORG_ITEM_ID}`) {
        return okJson({ id: ORG_ITEM_ID, slug: 'vinhomes' });
      }
      if (mixedArrayRowsMode) {
        return okJson([
          ['bad-item-row'],
          { id: DEV_ITEM_ID, slug: 'vinhomes' },
          { id: CONTRACTOR_ITEM_ID, slug: 'coteccons' },
        ]);
      }
      return okJson([
        { id: DEV_ITEM_ID, slug: 'vinhomes' },
        { id: CONTRACTOR_ITEM_ID, slug: 'coteccons' },
      ]);
    }

    if (parsed.pathname === '/rest/v1/item_relations') {
      if (itemRelationsArrayErrorMode) {
        return new Response(
          JSON.stringify([{ code: 'PGRST202', message: 'array error' }]),
          {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      if (itemRelationsTableError) {
        return new Response(
          JSON.stringify({
            code: itemRelationsTableError.code,
            message: itemRelationsTableError.message,
          }),
          {
            status: itemRelationsTableError.status,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      const relType = parsed.searchParams.get('relation_type');
      if (relType === 'eq.developed_by') {
        if (mixedArrayRowsMode) {
          return okJson([
            ['bad-rel-row'],
            { source_item_id: PROJECT_ITEM_A },
            { source_item_id: PROJECT_ITEM_B },
          ]);
        }
        return okJson([
          { source_item_id: PROJECT_ITEM_A },
          { source_item_id: PROJECT_ITEM_B },
        ]);
      }
      if (relType === 'eq.built_by') {
        if (mixedArrayRowsMode) {
          return okJson([['bad-rel-row'], { source_item_id: PROJECT_ITEM_A }]);
        }
        return okJson([{ source_item_id: PROJECT_ITEM_A }]);
      }
      return okJson([]);
    }

    if (parsed.pathname === '/rest/v1/master_products') {
      if (masterProductsOutage) {
        return new Response(
          JSON.stringify({
            code: '08006',
            message: 'connection failure',
          }),
          { status: 500, headers: { 'content-type': 'application/json' } }
        );
      }
      const itemIdFilter = parsed.searchParams.get('item_id');
      if (itemIdFilter === `eq.${ORG_ITEM_ID}`) {
        return okJson([
          { id: ORG_MASTER_ID, slug: 'vinhomes-master' },
          { id: PROD_MASTER_ID, slug: 'vinhomes-variant' },
        ]);
      }
      const idFilter = parsed.searchParams.get('id');
      if (idFilter === `eq.${ORG_MASTER_ID}`) {
        return okJson({ item_id: ORG_ITEM_ID, slug: 'vinhomes-master' });
      }
      if (idFilter === `eq.${PROD_MASTER_ID}`) {
        return okJson({ item_id: ORG_ITEM_ID, slug: 'vinhomes-variant' });
      }
      return okJson(null);
    }

    if (parsed.pathname === '/rest/v1/products') {
      const clusterFilter = parsed.searchParams.get('cluster_id');
      if (clusterFilter === `eq.${PROD_MASTER_ID}`) {
        return okJson([{ id: PROD_LISTING_ID }], {
          'content-range': '0-0/1',
        });
      }
      return okJson([], { 'content-range': '*/0' });
    }

    if (parsed.pathname === '/rest/v1/product_points') {
      return okJson(
        [
          {
            id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
            master_id: ORG_MASTER_ID,
            method: 'ai',
            kind: 'pro',
            criterion_key: 'legal_track_record',
            label: 'Pháp lý minh bạch, bàn giao sổ hồng đúng tiến độ',
            support: 1.5,
            reviewer_count: 2,
            has_expert: false,
            first_seen: '2026-11-29T10:00:00Z',
            last_seen: '2026-11-30T10:00:00Z',
            updated_at: '2026-12-01T00:00:00Z',
          },
        ],
        { 'content-range': '0-0/1' }
      );
    }

    if (parsed.pathname === '/rest/v1/reviews') {
      const itemIdFilter = parsed.searchParams.get('item_id');
      const starFilter = parsed.searchParams.get('rating_star');
      const selectParam = parsed.searchParams.get('select') ?? '';
      if (itemIdFilter) {
        if (reviewsItemIdMissingSchema) {
          return new Response(
            JSON.stringify({
              code: '42703',
              message: 'column reviews.item_id does not exist',
            }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          );
        }
        if (selectParam.includes('review_points!inner')) {
          const itemPointReviews = [
            {
              id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
              reviewer_type: 'user',
              helpfulness_weight: 1.4,
              created_at: '2026-11-30T10:00:00Z',
              review_points: [
                {
                  id: 'rp-org-1',
                  kind: 'pro',
                  criterion_key: 'legal_track_record',
                  body: 'Pháp lý minh bạch, nhận sổ hồng đúng hẹn',
                  method: 'writer',
                  created_at: '2026-11-30T10:00:00Z',
                },
              ],
              review_flags: { include_in_rating: true, verdict: 'authentic' },
            },
          ];
          return okJson(itemPointReviews, { 'content-range': '0-0/1' });
        }
        const orgReviews = [
          {
            id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
            product_id: null,
            item_id: ORG_ITEM_ID,
            author_name: 'Resident A',
            rating_star: 5,
            comment: 'On-time handover and clean legal paperwork.',
            variation: null,
            images: [],
            created_at: '2026-11-30T10:00:00Z',
            origin: 'community',
            reviewer_type: 'user',
            upvotes: 3,
            downvotes: 0,
            report_count: 0,
            helpfulness_weight: 1.4,
            criteria_ratings: { legal_track_record: 5 },
            criteria_version: 8,
            review_flags: {
              verdict: 'authentic',
              flag_category: 'authentic',
              include_in_rating: true,
            },
          },
          {
            id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
            product_id: null,
            item_id: ORG_ITEM_ID,
            author_name: 'Resident B',
            rating_star: 4,
            comment: 'Good amenities and steady management quality.',
            variation: null,
            images: [],
            created_at: '2026-11-29T10:00:00Z',
            origin: 'community',
            reviewer_type: 'user',
            upvotes: 1,
            downvotes: 0,
            report_count: 0,
            helpfulness_weight: 1.2,
            criteria_ratings: { legal_track_record: 4 },
            criteria_version: 8,
            review_flags: {
              verdict: 'authentic',
              flag_category: 'authentic',
              include_in_rating: true,
            },
          },
          {
            id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
            product_id: null,
            item_id: ORG_ITEM_ID,
            author_name: 'Fake Seeder C',
            rating_star: 5,
            comment: 'Copy-pasted promotional spam review.',
            variation: null,
            images: [],
            created_at: '2026-11-28T10:00:00Z',
            origin: 'community',
            reviewer_type: 'user',
            upvotes: 0,
            downvotes: 0,
            report_count: 0,
            helpfulness_weight: 0,
            criteria_ratings: {},
            criteria_version: 8,
            review_flags: {
              verdict: 'fake',
              flag_category: 'seeding_fake',
              include_in_rating: false,
            },
          },
        ].filter((r) => !starFilter || starFilter === `eq.${r.rating_star}`);

        const offset = Number(parsed.searchParams.get('offset') ?? 0);
        const limit = Number(
          parsed.searchParams.get('limit') ?? orgReviews.length
        );
        const slicedOrgReviews = orgReviews.slice(offset, offset + limit);
        const rangeHeader =
          slicedOrgReviews.length > 0
            ? `${offset}-${offset + slicedOrgReviews.length - 1}/${orgReviews.length}`
            : `*/${orgReviews.length}`;
        return okJson(method === 'HEAD' ? null : slicedOrgReviews, {
          'content-range': rangeHeader,
        });
      }

      // Product-linked review fallback
      if (
        selectParam.includes('review_points') &&
        parsed.searchParams.get('products.cluster_id') === `eq.${ORG_MASTER_ID}`
      ) {
        return okJson([], { 'content-range': '*/0' });
      }
      const prodReviews = [
        {
          id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
          product_id: PROD_LISTING_ID,
          author_name: 'Buyer 1',
          rating_star: 5,
          comment: 'Great listing review.',
          variation: null,
          images: [],
          created_at: '2026-11-28T10:00:00Z',
          origin: 'crawl',
          reviewer_type: 'user',
          upvotes: 1,
          downvotes: 0,
          report_count: 0,
          helpfulness_weight: 1.1,
          criteria_ratings: {},
          review_flags: {
            verdict: 'authentic',
            flag_category: 'authentic',
            include_in_rating: true,
          },
        },
      ].filter((r) => !starFilter || starFilter === `eq.${r.rating_star}`);

      const rangeHeader =
        prodReviews.length > 0
          ? `0-${prodReviews.length - 1}/${prodReviews.length}`
          : '*/0';
      return okJson(method === 'HEAD' ? null : prodReviews, {
        'content-range': rangeHeader,
      });
    }

    return okJson([]);
  }) as typeof fetch;

  try {
    // 5a. Normal RPC reads succeed.
    const rels = await getCachedItemRelations(PROJECT_ITEM_A);
    assert.equal(rels.forward.length, 3);
    assert.equal(rels.reverse.length, 1);
    assert.equal(rels.reverse_stats[0]!.item_count, 3);
    assert.equal(rels.reverse_stats[0]!.relation_count, 4);

    const facets = await getCachedCategoryRelationFacets(
      'real-estate-projects'
    );
    assert.equal(facets.length, 1);
    assert.equal(facets[0]!.targets[0]!.slug, 'vinhomes');

    // 5b. Multi-relation filter intersects across relation types (AND).
    const matchedItems = await getItemIdsByRelationFilters({
      developed_by: ['vinhomes'],
      built_by: ['coteccons'],
    });
    assert.deepEqual(matchedItems, [PROJECT_ITEM_A]);

    // 5c. Missing-schema RPC & table errors degrade cleanly to empty structures.
    for (const code of ['42883', '42P01', 'PGRST202', 'PGRST205']) {
      rpcErrorMode = { status: 404, code, message: `missing ${code}` };
      assert.deepEqual(
        await getCachedItemRelations(PROJECT_ITEM_A),
        EMPTY_ITEM_RELATIONS,
        `getCachedItemRelations must degrade on ${code}`
      );
      assert.deepEqual(
        await getCachedCategoryRelationFacets('real-estate-projects'),
        [],
        `getCachedCategoryRelationFacets must degrade on ${code}`
      );

      itemRelationsTableError = {
        status: 404,
        code,
        message: `missing ${code}`,
      };
      assert.deepEqual(
        await getItemIdsByRelationFilters({ developed_by: ['vinhomes'] }),
        [],
        `getItemIdsByRelationFilters must degrade on ${code}`
      );
    }

    // 5d. Genuine DB outages throw RateDataUnavailableError.
    rpcErrorMode = {
      status: 500,
      code: '08006',
      message: 'connection failure',
    };
    await assert.rejects(
      () => getCachedItemRelations(PROJECT_ITEM_A),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    await assert.rejects(
      () => getCachedCategoryRelationFacets('real-estate-projects'),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    itemRelationsTableError = {
      status: 500,
      code: '08006',
      message: 'connection failure',
    };
    await assert.rejects(
      () => getItemIdsByRelationFilters({ developed_by: ['vinhomes'] }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    rpcErrorMode = null;
    itemRelationsTableError = null;

    // 5e. Item-direct community reviews load & count cleanly even with 0 retail listings,
    //     and excluded fake item-direct reviews are omitted from star histogram counts (#4708).
    reviewsItemIdMissingSchema = false;
    const orgPage = await getMasterProductReviewsPage(ORG_MASTER_ID, {
      limit: 10,
    });
    assert.equal(orgPage.reviews.length, 3);
    assert.equal(orgPage.totalCount, 3);
    assert.equal(orgPage.reviews[0]!.author_name, 'Resident A');

    const orgStarCounts = await getMasterProductReviewStarCounts(ORG_MASTER_ID);
    assert.equal(orgStarCounts[5], 1);
    assert.equal(orgStarCounts[4], 1);
    assert.equal(orgStarCounts.total, 2);

    // 5f. Missing `reviews.item_id` degrades cleanly to product_id-only behavior.
    reviewsItemIdMissingSchema = true;
    const degradedPage = await getMasterProductReviewsPage(PROD_MASTER_ID, {
      limit: 10,
    });
    assert.equal(degradedPage.reviews.length, 1);
    assert.equal(degradedPage.reviews[0]!.author_name, 'Buyer 1');

    const degradedStars =
      await getMasterProductReviewStarCounts(PROD_MASTER_ID);
    assert.equal(degradedStars[5], 1);
    assert.equal(degradedStars.total, 1);

    // 5g. Product points count item-direct community reviews and degrade cleanly on missing reviews.item_id.
    const { getMasterProductPoints } =
      await import('../../server/rate/product-points');
    reviewsItemIdMissingSchema = false;
    const orgPointsExplicit = await getMasterProductPoints(
      ORG_MASTER_ID,
      'real-estate-developers',
      ORG_ITEM_ID
    );
    assert.equal(orgPointsExplicit.rows.length, 1);
    assert.equal(orgPointsExplicit.reviewCount, 1);

    const orgPointsFallbackLookup = await getMasterProductPoints(
      ORG_MASTER_ID,
      'real-estate-developers'
    );
    assert.equal(orgPointsFallbackLookup.rows.length, 1);
    assert.equal(orgPointsFallbackLookup.reviewCount, 1);

    reviewsItemIdMissingSchema = true;
    const orgPointsDegraded = await getMasterProductPoints(
      ORG_MASTER_ID,
      'real-estate-developers',
      ORG_ITEM_ID
    );
    assert.equal(orgPointsDegraded.rows.length, 1);
    assert.equal(orgPointsDegraded.reviewCount, 0);

    // 5h. Genuine DB outage on master_products.item_id lookup throws RateDataUnavailableError (P1-4).
    reviewsItemIdMissingSchema = false;
    masterProductsOutage = true;
    await assert.rejects(
      () => getMasterProductPoints(ORG_MASTER_ID, 'real-estate-developers'),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    masterProductsOutage = false;

    // 5i. Item-direct review cache invalidation resolves item slug + all sibling master tags (P1-1).
    const { masterReviewCacheTags } =
      await import('../../server/rate/review-revalidation');
    const { masterReviewsCacheTag, productCacheTag } =
      await import('../../server/rate/cache-tags');
    const { getRateClient } = await import('../rate-api');
    const rateClient = getRateClient() as unknown as Parameters<
      typeof masterReviewCacheTags
    >[0];
    const itemOnlyTags = await masterReviewCacheTags(
      rateClient,
      null,
      ORG_ITEM_ID
    );
    assert.ok(
      itemOnlyTags.includes(productCacheTag('vinhomes')),
      'must flush parent item slug tag'
    );
    assert.ok(
      itemOnlyTags.includes(masterReviewsCacheTag(ORG_MASTER_ID)),
      'must flush sibling master review cache tag'
    );
    assert.ok(
      itemOnlyTags.includes(productCacheTag('vinhomes-master')),
      'must flush sibling master page cache tag'
    );
    assert.ok(
      itemOnlyTags.includes(masterReviewsCacheTag(PROD_MASTER_ID)),
      'must flush second sibling master review cache tag'
    );

    // 5j. Array-shaped RPC/DB errors & rows, prototype-inherited filter objects,
    //     and null-prototype filter objects (#2789).
    assert.deepEqual(
      await getItemIdsByRelationFilters(
        Object.assign([], { developed_by: ['vinhomes'] }) as unknown as Record<
          string,
          readonly string[]
        >
      ),
      []
    );
    assert.deepEqual(
      await getItemIdsByRelationFilters(
        Object.create({ developed_by: ['vinhomes'] }) as Record<
          string,
          readonly string[]
        >
      ),
      []
    );
    assert.deepEqual(
      await getItemIdsByRelationFilters(
        Object.assign(Object.create(null), {
          developed_by: ['vinhomes'],
          built_by: ['coteccons'],
        }) as Record<string, readonly string[]>
      ),
      [PROJECT_ITEM_A]
    );

    rpcArrayErrorMode = true;
    await assert.rejects(
      () => getCachedItemRelations(ARRAY_PAYLOAD_ITEM_ID),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    await assert.rejects(
      () => getCachedCategoryRelationFacets('real-estate-developers'),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    rpcArrayErrorMode = false;

    itemRelationsArrayErrorMode = true;
    await assert.rejects(
      () => getItemIdsByRelationFilters({ developed_by: ['vinhomes'] }),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    itemRelationsArrayErrorMode = false;

    rpcArrayPayloadMode = true;
    await assert.rejects(
      () => getCachedItemRelations(ARRAY_PAYLOAD_ITEM_ID),
      (err: unknown) => err instanceof RateDataUnavailableError
    );
    rpcArrayPayloadMode = false;

    mixedArrayRowsMode = true;
    assert.deepEqual(
      await getItemIdsByRelationFilters({
        developed_by: ['vinhomes'],
        built_by: ['coteccons'],
      }),
      [PROJECT_ITEM_A]
    );
    const mixedFacets = await getCachedCategoryRelationFacets(
      'real-estate-contractors'
    );
    assert.equal(mixedFacets.length, 1);
    assert.equal(mixedFacets[0]!.targets.length, 1);
    assert.equal(mixedFacets[0]!.targets[0]!.slug, 'vinhomes');
    mixedArrayRowsMode = false;
  } finally {
    globalThis.fetch = prevFetch;
  }

  console.warn(
    '✅ Item relations & item-direct community reviews suite passed'
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
