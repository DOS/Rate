import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  EXPERT_CITATION_PUBLIC_SELECT,
  EXPERT_CITATIONS_MISSING_SCHEMA_CODES,
  formatCitationMonthYear,
  formatCitationRawScore,
  isExpertCitationsMissingSchemaError,
  normalizeExpertCitationRows,
  sanitizeCitationUrl,
  toApiExpertCitation,
} from '../expert-citations';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const ITEM_ID = '11111111-1111-4111-8111-111111112031';
const MASTER_ID = '22222222-2222-4222-8222-222222222031';

async function main() {
  console.warn('🧪 Expert citations unit & integration suite (#2031)');

  // 1. Explicit column projection: never `*`, never internal `verified_by` or `metadata`.
  assert.equal(
    EXPERT_CITATION_PUBLIC_SELECT.includes('*'),
    false,
    'EXPERT_CITATION_PUBLIC_SELECT must never use select("*")'
  );
  assert.equal(
    /\bverified_by\b|\bmetadata\b/.test(EXPERT_CITATION_PUBLIC_SELECT),
    false,
    'EXPERT_CITATION_PUBLIC_SELECT must omit internal verified_by and metadata columns'
  );
  for (const col of [
    'id',
    'item_id',
    'master_product_id',
    'source_id',
    'source_url',
    'raw_score',
    'raw_scale_max',
    'normalized_score_5',
    'tested_variant_note',
    'published_at',
    'expert_sources',
  ]) {
    assert.ok(
      EXPERT_CITATION_PUBLIC_SELECT.includes(col),
      `EXPERT_CITATION_PUBLIC_SELECT should include ${col}`
    );
  }

  // 2. URL protocol hardening.
  assert.equal(
    sanitizeCitationUrl(
      'https://www.rtings.com/phone/reviews/apple/iphone-16-pro'
    ),
    'https://www.rtings.com/phone/reviews/apple/iphone-16-pro'
  );
  assert.equal(
    sanitizeCitationUrl('  http://www.notebookcheck.net/review.html  '),
    'http://www.notebookcheck.net/review.html'
  );
  // DOS/Rate#2380: a stored own-site URL drops its locale prefix; other
  // hosts and paths are left alone.
  assert.equal(
    sanitizeCitationUrl('https://rate.vn/vi/cafes/the-coffee-house#places'),
    'https://rate.vn/cafes/the-coffee-house#places'
  );
  assert.equal(
    sanitizeCitationUrl('https://www.rate.vn/en/leaderboard?cat=tvs'),
    'https://www.rate.vn/leaderboard?cat=tvs'
  );
  assert.equal(sanitizeCitationUrl('https://rate.vn/cs'), 'https://rate.vn/');
  // The locale prefix is matched case-insensitively (DOS/Rate#2389).
  assert.equal(
    sanitizeCitationUrl('https://rate.vn/VI/cafes/x'),
    'https://rate.vn/cafes/x'
  );
  assert.equal(
    sanitizeCitationUrl('https://www.rate.vn/En/leaderboard'),
    'https://www.rate.vn/leaderboard'
  );
  // A doubled slash after the prefix collapses to one.
  assert.equal(
    sanitizeCitationUrl('https://rate.vn/vi//cafes/x'),
    'https://rate.vn/cafes/x'
  );
  assert.equal(
    sanitizeCitationUrl('https://rate.vn/vi///'),
    'https://rate.vn/'
  );
  assert.equal(
    sanitizeCitationUrl('https://rate.vn/vietnam/reviews'),
    'https://rate.vn/vietnam/reviews'
  );
  assert.equal(
    sanitizeCitationUrl('https://vinhomes.vn/vi/vinhomes-central-park'),
    'https://vinhomes.vn/vi/vinhomes-central-park'
  );
  for (const badUrl of [
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'mailto:test@example.com',
    'https://user:pass@example.com/review',
    'https://example.com/\nnewline',
    'not a url',
    '',
    '   ',
    null,
    undefined,
    42,
  ]) {
    assert.equal(
      sanitizeCitationUrl(badUrl),
      null,
      `sanitizeCitationUrl must reject ${JSON.stringify(badUrl)}`
    );
  }

  // 3. Raw score formatting across locales and scales.
  assert.equal(formatCitationRawScore(8.2, 10, 'vi'), '8.2/10');
  assert.equal(formatCitationRawScore(8.2, 10.0, 'en'), '8.2/10');
  assert.equal(formatCitationRawScore(8.2, 10, 'cs'), '8,2/10');
  assert.equal(formatCitationRawScore(86, 100, 'vi'), '86%');
  assert.equal(formatCitationRawScore(86, 100, 'en'), '86%');
  assert.equal(formatCitationRawScore(86.5, 100, 'en'), '86.5%');
  assert.equal(formatCitationRawScore(86, 100, 'cs'), '86\u00a0%');
  assert.equal(formatCitationRawScore(86.5, 100, 'cs'), '86,5\u00a0%');
  assert.equal(formatCitationRawScore(4.5, 5.0, 'en'), '4.5/5');
  assert.equal(formatCitationRawScore(4.5, 5.0, 'cs'), '4,5/5');
  assert.equal(formatCitationRawScore(Number.NaN, 10, 'en'), '');
  assert.equal(formatCitationRawScore(8, 0, 'en'), '');

  // 4. Deterministic UTC MM/YYYY publication date formatting.
  assert.equal(formatCitationMonthYear('2026-08-15T12:00:00Z'), '08/2026');
  assert.equal(formatCitationMonthYear('2026-12-01T00:00:00Z'), '12/2026');
  assert.equal(formatCitationMonthYear('not-a-date'), '');

  // 5. Row normalization: dedup by sourceSlug keeping newest publishedAt,
  //    drop invalid URLs/inactive/draft rows, compute normalizedScore10, sort desc.
  const rawRows = [
    {
      id: 'cit-rtings-old',
      source_url:
        'https://www.rtings.com/phone/reviews/apple/iphone-16-pro-old',
      raw_score: 8.0,
      raw_scale_max: 10,
      normalized_score_5: 4.0,
      tested_variant_note: '256GB',
      published_at: '2026-07-01T00:00:00Z',
      status: 'published',
      expert_sources: {
        id: 'src-rtings',
        slug: 'rtings',
        name: 'RTINGS.com',
        domain: 'rtings.com',
        source_kind: 'lab_benchmark',
        is_active: true,
      },
    },
    {
      id: 'cit-rtings-new',
      source_url: 'https://www.rtings.com/phone/reviews/apple/iphone-16-pro',
      raw_score: 8.2,
      raw_scale_max: 10,
      normalized_score_5: 4.1,
      tested_variant_note: '  256GB Global  ',
      published_at: '2026-09-10T00:00:00Z',
      status: 'published',
      expert_sources: {
        id: 'src-rtings',
        slug: 'rtings',
        name: 'RTINGS.com',
        domain: 'rtings.com',
        source_kind: 'lab_benchmark',
        is_active: true,
      },
    },
    {
      id: 'cit-nbc',
      source_url:
        'https://www.notebookcheck.net/Apple-iPhone-16-Pro.123.0.html',
      raw_score: 86,
      raw_scale_max: 100,
      normalized_score_5: 4.3,
      tested_variant_note: null,
      published_at: '2026-08-20T00:00:00Z',
      status: 'published',
      expert_sources: [
        {
          id: 'src-nbc',
          slug: 'notebookcheck',
          name: 'Notebookcheck',
          domain: 'notebookcheck.net',
          source_kind: 'lab_benchmark',
          is_active: true,
        },
      ],
    },
    {
      id: 'cit-bad-url',
      source_url: 'javascript:alert(1)',
      raw_score: 9,
      raw_scale_max: 10,
      normalized_score_5: 4.5,
      published_at: '2026-10-01T00:00:00Z',
      status: 'published',
      expert_sources: {
        id: 'src-bad',
        slug: 'bad-url',
        name: 'Bad URL',
        domain: 'bad.example',
        source_kind: 'editorial_publication',
        is_active: true,
      },
    },
    {
      id: 'cit-inactive',
      source_url: 'https://inactive.example/review',
      raw_score: 8,
      raw_scale_max: 10,
      normalized_score_5: 4.0,
      published_at: '2026-10-02T00:00:00Z',
      status: 'published',
      expert_sources: {
        id: 'src-inactive',
        slug: 'inactive-pub',
        name: 'Inactive Pub',
        domain: 'inactive.example',
        source_kind: 'editorial_publication',
        is_active: false,
      },
    },
    {
      id: 'cit-draft',
      source_url: 'https://draft.example/review',
      raw_score: 8,
      raw_scale_max: 10,
      normalized_score_5: 4.0,
      published_at: '2026-10-03T00:00:00Z',
      status: 'draft',
      expert_sources: {
        id: 'src-draft',
        slug: 'draft-pub',
        name: 'Draft Pub',
        domain: 'draft.example',
        source_kind: 'editorial_publication',
        is_active: true,
      },
    },
    {
      id: 'cit-null-raw-score',
      source_url: 'https://null-score.example/review',
      raw_score: null,
      raw_scale_max: 10,
      normalized_score_5: 4.1,
      published_at: '2026-10-04T00:00:00Z',
      status: 'published',
      expert_sources: {
        id: 'src-null-raw',
        slug: 'null-raw',
        name: 'Null Raw',
        domain: 'null-score.example',
        source_kind: 'editorial_publication',
        is_active: true,
      },
    },
    {
      id: 'cit-bool-raw-score',
      source_url: 'https://bool-score.example/review',
      raw_score: true,
      raw_scale_max: 10,
      normalized_score_5: 4.1,
      published_at: '2026-10-05T00:00:00Z',
      status: 'published',
      expert_sources: {
        id: 'src-bool-raw',
        slug: 'bool-raw',
        name: 'Bool Raw',
        domain: 'bool-score.example',
        source_kind: 'editorial_publication',
        is_active: true,
      },
    },
    {
      id: 'cit-missing-active',
      source_url: 'https://missing-active.example/review',
      raw_score: 8.5,
      raw_scale_max: 10,
      normalized_score_5: 4.25,
      published_at: '2026-10-06T00:00:00Z',
      status: 'published',
      expert_sources: {
        id: 'src-missing-active',
        slug: 'missing-active',
        name: 'Missing Active',
        domain: 'missing-active.example',
        source_kind: 'editorial_publication',
      },
    },
    {
      id: 'cit-missing-status',
      source_url: 'https://missing-status.example/review',
      raw_score: 8.5,
      raw_scale_max: 10,
      normalized_score_5: 4.25,
      published_at: '2026-10-07T00:00:00Z',
      status: null,
      expert_sources: {
        id: 'src-missing-status',
        slug: 'missing-status',
        name: 'Missing Status',
        domain: 'missing-status.example',
        source_kind: 'editorial_publication',
        is_active: true,
      },
    },
  ];

  const normalized = normalizeExpertCitationRows(rawRows);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0]!.id, 'cit-rtings-new');
  assert.equal(normalized[0]!.sourceSlug, 'rtings');
  assert.equal(normalized[0]!.normalizedScore10, 8.2);
  assert.equal(normalized[0]!.testedVariantNote, '256GB Global');
  assert.equal(normalized[1]!.id, 'cit-nbc');
  assert.equal(normalized[1]!.sourceSlug, 'notebookcheck');
  assert.equal(normalized[1]!.normalizedScore10, 8.6);
  assert.equal(normalized[1]!.testedVariantNote, null);

  const apiRow = toApiExpertCitation(normalized[0]!);
  assert.equal(apiRow.source_slug, 'rtings');
  assert.equal(apiRow.normalized_score_10, 8.2);
  assert.equal('verified_by' in apiRow, false);
  assert.equal('metadata' in apiRow, false);

  // 5b. Plain-record and own-property guards (#2753).
  const baseValidSource = () => ({
    id: 'src-guard',
    slug: 'guard-pub',
    name: 'Guard Pub',
    domain: 'guard.example',
    source_kind: 'lab_benchmark' as const,
    is_active: true,
  });
  const baseValidRow = () => ({
    id: 'cit-guard',
    source_url: 'https://guard.example/review',
    raw_score: 8.4,
    raw_scale_max: 10,
    normalized_score_5: 4.2,
    published_at: '2026-10-10T00:00:00Z',
    status: 'published',
    expert_sources: baseValidSource(),
  });

  // Array-shaped rows and array-of-array expert_sources are dropped cleanly.
  const arrayWithProps = Object.assign([], baseValidRow());
  const rowWithNestedSourceArray = {
    ...baseValidRow(),
    expert_sources: [[baseValidSource()]],
  };
  assert.deepEqual(
    normalizeExpertCitationRows([
      arrayWithProps,
      ['published', 'cit-tuple'],
      rowWithNestedSourceArray,
    ]),
    [],
    'array-shaped rows and array-of-array expert_sources must be dropped'
  );

  // Rows inheriting fields from prototype are dropped cleanly.
  const fullProtoRow = Object.create(baseValidRow());
  const inheritedFieldRows: unknown[] = [fullProtoRow];
  for (const field of [
    'status',
    'expert_sources',
    'id',
    'source_url',
    'raw_score',
    'raw_scale_max',
    'normalized_score_5',
    'published_at',
  ] as const) {
    const valid = baseValidRow();
    const proto = { [field]: valid[field] };
    const partial = Object.create(proto) as Record<string, unknown>;
    for (const [k, v] of Object.entries(valid)) {
      if (k !== field) partial[k] = v;
    }
    inheritedFieldRows.push(partial);
  }
  assert.deepEqual(
    normalizeExpertCitationRows(inheritedFieldRows),
    [],
    'rows inheriting status, expert_sources, score, url, or id from prototype must be dropped'
  );

  // Inherited tested_variant_note is ignored rather than leaking from prototype.
  const rowWithProtoNote = Object.assign(
    Object.create({ tested_variant_note: 'Prototype note' }),
    baseValidRow()
  );
  const parsedProtoNote = normalizeExpertCitationRows([rowWithProtoNote]);
  assert.equal(parsedProtoNote.length, 1);
  assert.equal(parsedProtoNote[0]!.testedVariantNote, null);

  // Embedded sources inheriting fields from prototype are dropped cleanly.
  const inheritedSourceRows: unknown[] = [];
  for (const field of [
    'is_active',
    'slug',
    'name',
    'domain',
    'source_kind',
  ] as const) {
    const validSrc = baseValidSource();
    const protoSrc = { [field]: validSrc[field] };
    const partialSrc = Object.create(protoSrc) as Record<string, unknown>;
    for (const [k, v] of Object.entries(validSrc)) {
      if (k !== field) partialSrc[k] = v;
    }
    inheritedSourceRows.push({
      ...baseValidRow(),
      expert_sources: partialSrc,
    });
    inheritedSourceRows.push({
      ...baseValidRow(),
      expert_sources: [partialSrc],
    });
  }
  assert.deepEqual(
    normalizeExpertCitationRows(inheritedSourceRows),
    [],
    'embedded sources inheriting fields from prototype must be dropped'
  );

  // Valid Object.create(null) rows and Object.create(null) embedded sources parse accurately.
  const nullProtoSource = Object.assign(Object.create(null), {
    id: 'src-null-proto',
    slug: 'null-proto',
    name: 'Null Proto Lab',
    domain: 'nullproto.example',
    source_kind: 'editorial_publication',
    is_active: true,
  });
  const nullProtoRow = Object.assign(Object.create(null), {
    id: 'cit-null-proto',
    source_url: 'https://nullproto.example/review',
    raw_score: 9,
    raw_scale_max: 10,
    normalized_score_5: 4.5,
    tested_variant_note: '  Null-proto variant  ',
    published_at: '2026-10-12T00:00:00Z',
    status: 'published',
    expert_sources: nullProtoSource,
  });
  const nullProtoArraySourceRow = Object.assign(Object.create(null), {
    id: 'cit-null-proto-arr',
    source_url: 'https://nullproto-arr.example/review',
    raw_score: 88,
    raw_scale_max: 100,
    normalized_score_5: 4.4,
    tested_variant_note: null,
    published_at: '2026-10-11T00:00:00Z',
    status: 'published',
    expert_sources: [
      Object.assign(Object.create(null), {
        id: 'src-null-proto-arr',
        slug: 'null-proto-arr',
        name: 'Null Proto Array',
        domain: 'nullproto-arr.example',
        source_kind: 'public_telemetry',
        is_active: true,
      }),
    ],
  });
  const parsedNullProto = normalizeExpertCitationRows([
    nullProtoArraySourceRow,
    nullProtoRow,
  ]);
  assert.equal(parsedNullProto.length, 2);
  assert.deepEqual(parsedNullProto[0], {
    id: 'cit-null-proto',
    sourceSlug: 'null-proto',
    sourceName: 'Null Proto Lab',
    sourceDomain: 'nullproto.example',
    sourceKind: 'editorial_publication',
    sourceUrl: 'https://nullproto.example/review',
    rawScore: 9,
    rawScaleMax: 10,
    normalizedScore5: 4.5,
    normalizedScore10: 9,
    testedVariantNote: 'Null-proto variant',
    publishedAt: '2026-10-12T00:00:00Z',
  });
  assert.deepEqual(parsedNullProto[1], {
    id: 'cit-null-proto-arr',
    sourceSlug: 'null-proto-arr',
    sourceName: 'Null Proto Array',
    sourceDomain: 'nullproto-arr.example',
    sourceKind: 'public_telemetry',
    sourceUrl: 'https://nullproto-arr.example/review',
    rawScore: 88,
    rawScaleMax: 100,
    normalizedScore5: 4.4,
    normalizedScore10: 8.8,
    testedVariantNote: null,
    publishedAt: '2026-10-11T00:00:00Z',
  });

  // 6. Missing-schema error codes helper.
  for (const code of ['42P01', '42703', 'PGRST200', 'PGRST204', 'PGRST205']) {
    assert.ok(EXPERT_CITATIONS_MISSING_SCHEMA_CODES.has(code), code);
    assert.equal(isExpertCitationsMissingSchemaError({ code }), true, code);
  }
  for (const outageCode of ['42501', '08006', '57P01', 'PGRST301', undefined]) {
    assert.equal(
      isExpertCitationsMissingSchemaError({ code: outageCode }),
      false,
      String(outageCode)
    );
  }

  // 7. Live reader + public API route tests with stubbed PostgREST fetch.
  const { RateDataUnavailableError, getMasterProductExpertCitations } =
    await import('../rate-api');

  let citationFetchMode:
    | { kind: 'rows'; rows: unknown[] }
    | { kind: 'error'; status: number; code?: string; message: string } = {
    kind: 'rows',
    rows: rawRows,
  };
  const capturedUrls: string[] = [];

  const stubProduct = {
    id: MASTER_ID,
    item_id: ITEM_ID,
    slug: 'apple-iphone-16-pro-256gb',
    name: 'Apple iPhone 16 Pro 256GB',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    status: 'published',
    min_price: 28_990_000,
    max_price: 30_990_000,
    merchant_count: 2,
    expert_rating: 4.2,
    specifications: { category_slug: 'smartphones' },
    key_specs: {},
  };

  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    capturedUrls.push(urlStr);
    const parsed = new URL(urlStr);
    const okJson = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    if (parsed.pathname === '/rest/v1/expert_citations') {
      if (citationFetchMode.kind === 'error') {
        return new Response(
          JSON.stringify({
            code: citationFetchMode.code,
            message: citationFetchMode.message,
          }),
          {
            status: citationFetchMode.status,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      return okJson(citationFetchMode.rows);
    }
    if (parsed.pathname === '/rest/v1/master_products') {
      if (decodeURIComponent(parsed.search).includes(stubProduct.slug)) {
        return okJson([stubProduct]);
      }
      return okJson([]);
    }
    if (parsed.pathname === '/rest/v1/items') {
      return new Response(
        JSON.stringify({ code: 'PGRST205', message: 'missing items table' }),
        { status: 404, headers: { 'content-type': 'application/json' } }
      );
    }
    return okJson([]);
  }) as typeof fetch;

  try {
    // 7a. Normal query uses explicit columns and .or(item_id, master_product_id).
    capturedUrls.length = 0;
    const loaded = await getMasterProductExpertCitations({
      itemId: ITEM_ID,
      masterProductId: MASTER_ID,
    });
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0]!.sourceSlug, 'rtings');
    assert.equal(loaded[1]!.sourceSlug, 'notebookcheck');
    const citCall = capturedUrls.find((u) =>
      u.includes('/rest/v1/expert_citations')
    );
    assert.ok(citCall, 'must query /rest/v1/expert_citations');
    const decodedCitUrl = decodeURIComponent(citCall);
    assert.equal(decodedCitUrl.includes('select=*'), false);
    assert.equal(/verified_by|metadata/.test(decodedCitUrl), false);
    assert.ok(
      decodedCitUrl.includes(
        `or=(item_id.eq.${ITEM_ID},master_product_id.eq.${MASTER_ID})`
      ),
      `expected validated UUID or() filter, got ${decodedCitUrl}`
    );

    // 7b. PostgREST filter-injection input is rejected before reaching .or().
    capturedUrls.length = 0;
    const injected = await getMasterProductExpertCitations({
      itemId: 'bad,status.eq.draft',
      masterProductId: MASTER_ID,
    });
    assert.equal(injected.length, 2);
    const injCall = decodeURIComponent(
      capturedUrls.find((u) => u.includes('/rest/v1/expert_citations'))!
    );
    assert.equal(injCall.includes('or='), false);
    assert.ok(injCall.includes(`master_product_id=eq.${MASTER_ID}`));

    capturedUrls.length = 0;
    const bothInvalid = await getMasterProductExpertCitations({
      itemId: 'not-a-uuid',
      masterProductId: '00000000-0000-0000-0000-000000000000',
    });
    assert.deepEqual(bothInvalid, []);
    assert.equal(capturedUrls.length, 0);

    // 7c. Missing-schema codes return [] gracefully (never 500).
    for (const code of ['42P01', '42703', 'PGRST200', 'PGRST204', 'PGRST205']) {
      citationFetchMode = {
        kind: 'error',
        status: 404,
        code,
        message: `missing schema ${code}`,
      };
      const empty = await getMasterProductExpertCitations({
        itemId: ITEM_ID,
        masterProductId: MASTER_ID,
      });
      assert.deepEqual(empty, [], `missing schema ${code} must return []`);
    }

    // 7d. Genuine DB outages and permission errors propagate RateDataUnavailableError.
    for (const errCase of [
      { status: 500, code: '08006', message: 'connection failure' },
      { status: 403, code: '42501', message: 'permission denied' },
    ]) {
      citationFetchMode = { kind: 'error', ...errCase };
      await assert.rejects(
        () =>
          getMasterProductExpertCitations({
            itemId: ITEM_ID,
            masterProductId: MASTER_ID,
          }),
        (err: unknown) => err instanceof RateDataUnavailableError,
        `error ${errCase.code} must throw RateDataUnavailableError`
      );
    }

    // 7e. Public API route exposes expert_score_10 and expert_citations cleanly.
    citationFetchMode = { kind: 'rows', rows: rawRows };
    const productRoute =
      await import('../../app/api/v1/rate/products/[slug]/route');
    const res = await productRoute.GET(
      new NextRequest(
        `http://localhost/api/v1/rate/products/${stubProduct.slug}`
      ),
      { params: Promise.resolve({ slug: stubProduct.slug }) } as never
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.data.expert_score_10, 8.4);
    assert.equal(body.data.expert_citations.length, 2);
    assert.equal(body.data.expert_citations[0].source_slug, 'rtings');
    assert.equal(body.data.expert_citations[0].normalized_score_10, 8.2);
    assert.equal(body.data.expert_citations[1].source_slug, 'notebookcheck');
    assert.equal(body.data.expert_citations[1].raw_score, 86);
    assert.equal(body.data.expert_citations[1].raw_scale_max, 100);
  } finally {
    globalThis.fetch = prevFetch;
  }

  console.warn('✅ Expert citations unit & integration suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
